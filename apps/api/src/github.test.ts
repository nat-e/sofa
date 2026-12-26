import {generateKeyPairSync, verify} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import type {GitCredentialRequest, RepoAccess} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {
  createGitHubApp,
  GitHubApiError,
  type GitHubApp,
  type GitHubUser,
  InvalidRepoPathError,
  RepoForbiddenError,
} from './github.ts';

type RepoSpec = [name: string, access: RepoAccess];

const NOW = new Date('2026-12-25T10:00:00.500Z');
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const PEM = privateKey.export({type: 'pkcs1', format: 'pem'}).toString();
const ENV = {
  SOFA_GITHUB_APP_ID: '123',
  SOFA_GITHUB_INSTALLATION_ID: '456',
  SOFA_GITHUB_OWNER: 'nat-e',
  SOFA_GITHUB_APP_PRIVATE_KEY: PEM,
};

const WORKSPACE: GitHubUser = {
  id: 'w1',
  kind: 'task',
  repos: [{url: 'https://github.com/nat-e/Watch_Club.git', access: 'branches'}],
};

const fetchMock = vi.fn<typeof fetch>();

let app: GitHubApp;

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date'], now: NOW});
  let count = 0;
  fetchMock.mockReset().mockImplementation(async () => {
    count++;
    return tokenResponse(`ghs_${count}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  app = createApp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createApp(env: NodeJS.ProcessEnv = {}): GitHubApp {
  const created = createGitHubApp({...ENV, ...env});
  if (!created) {
    throw new Error('The GitHub App is not configured');
  }
  return created;
}

function tokenResponse(token: string): Response {
  const expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
  return Response.json({token, expires_at: expiresAt, permissions: {}}, {status: 201});
}

/** Returns the token for a path, or for all the repos without one. */
async function getToken(path?: string, workspace = WORKSPACE): Promise<string> {
  return (await app.getCredential(workspace, {host: 'github.com', path})).password;
}

/** Returns what the last request asked GitHub for. */
function requestedScope(): unknown {
  return JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
}

function scope(repositories: string[], permission: 'read' | 'write') {
  return {
    repositories,
    permissions: {contents: permission, pull_requests: permission, metadata: 'read'},
  };
}

function withRepos(repos: RepoSpec[], kind: GitHubUser['kind'] = 'task'): GitHubUser {
  return {
    id: 'w1',
    kind,
    repos: repos.map(([name, access]) => ({url: `https://github.com/nat-e/${name}`, access})),
  };
}

describe('createGitHubApp', () => {
  it('returns null without variables, even with denied repos', () => {
    expect(createGitHubApp({})).toBeNull();
    expect(createGitHubApp({SOFA_GITHUB_DENIED_REPOS: 'secret'})).toBeNull();
    expect(createGitHubApp({SOFA_CHEZMOI_REPO: 'https://github.com/nat-e/dotfiles'})).toBeNull();
  });

  it.each(Object.keys(ENV))('refuses to work without %s', name => {
    expect(() => createApp({[name]: undefined})).toThrow(`${name} missing`);
  });

  it.each([
    ['SOFA_GITHUB_APP_ID', '0'],
    ['SOFA_GITHUB_APP_ID', 'Iv1.abc'],
    ['SOFA_GITHUB_INSTALLATION_ID', '012'],
    ['SOFA_GITHUB_INSTALLATION_ID', '1/../2'],
    ['SOFA_GITHUB_INSTALLATION_ID', '1\n'],
    ['SOFA_GITHUB_OWNER', '-nat'],
    ['SOFA_GITHUB_OWNER', 'nat/e'],
    ['SOFA_GITHUB_OWNER', 'a'.repeat(40)],
    ['SOFA_GITHUB_DENIED_REPOS', 'secret,nat-e/other'],
  ])('refuses %s=%j', (name, value) => {
    expect(() => createApp({[name]: value})).toThrow(`Invalid ${name}`);
  });

  it('refuses a key that is not an RSA private key, without showing it', () => {
    const ec = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey;
    const pems = [
      ec.export({type: 'pkcs8', format: 'pem'}).toString(),
      publicKey.export({type: 'spki', format: 'pem'}).toString(),
      PEM.slice(0, 200),
      'secret',
    ];

    for (const pem of pems) {
      expect(() => createApp({SOFA_GITHUB_APP_PRIVATE_KEY: pem})).toThrow(
        /^Invalid SOFA_GITHUB_APP_PRIVATE_KEY: it must be an RSA private key, as PEM$/,
      );
    }
  });
});

describe('the dotfiles repo', () => {
  const dotfiles = {SOFA_CHEZMOI_REPO: 'https://github.com/nat-e/Dotfiles.git'};
  const dotfilesScope = {
    repositories: ['Dotfiles'],
    permissions: {contents: 'read', metadata: 'read'},
  };

  beforeEach(() => {
    app = createApp(dotfiles);
  });

  it.each(['nat-e/dotfiles', 'NAT-E/DOTFILES.git', 'nat-e/dotfiles.git/info/lfs'])(
    'can be read by every workspace, as %s',
    async path => {
      for (const workspace of [WORKSPACE, withRepos([]), withRepos([['app', 'read']], 'triage')]) {
        app = createApp(dotfiles);
        await getToken(path, workspace);
        expect(requestedScope()).toEqual(dotfilesScope);
      }
    },
  );

  it('is never part of a request without a path', async () => {
    await getToken();
    expect(requestedScope()).toEqual(scope(['Watch_Club'], 'write'));
    await getToken(undefined, withRepos([['app', 'read']]));
    expect(requestedScope()).toEqual(scope(['app'], 'read'));

    await expect(getToken(undefined, withRepos([]))).rejects.toThrow(RepoForbiddenError);
  });

  it.each([
    ['branches', 'write'],
    ['read', 'read'],
  ] as const)('has the rights of a project that lists it with %s', async (access, permission) => {
    const workspace = withRepos([['dotfiles', access]]);

    await getToken('nat-e/dotfiles', workspace);

    expect(requestedScope()).toEqual(scope(['dotfiles'], permission));
  });

  it('shares its tokens with no other request', async () => {
    const listed = withRepos([['dotfiles', 'read']]);

    const tokens = [
      await getToken('nat-e/dotfiles', withRepos([])),
      await getToken('nat-e/dotfiles', listed),
      await getToken(undefined, listed),
      await getToken('nat-e/dotfiles', withRepos([])),
    ];

    expect(tokens).toEqual(['ghs_1', 'ghs_2', 'ghs_2', 'ghs_1']);
    app.clearCredentials('w1');
    expect(await getToken('nat-e/dotfiles', withRepos([]))).toBe('ghs_3');
  });

  it.each(['nat-e/dotfiles-2', 'nat-e/klabs', 'someone/dotfiles'])(
    'gives no access to %s',
    async path => {
      await expect(getToken(path)).rejects.toThrow(RepoForbiddenError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['https://github.com/nat-e/klabs.git', undefined],
    ['https://github.com/NAT-E/KLABS', undefined],
    ['https://github.com/nat-e/dotfiles', 'other, Dotfiles'],
  ])('cannot be %s when %s is denied', (repo, denied) => {
    expect(() => createApp({SOFA_CHEZMOI_REPO: repo, SOFA_GITHUB_DENIED_REPOS: denied})).toThrow(
      'Invalid SOFA_CHEZMOI_REPO',
    );
  });

  it.each([
    '',
    'nat-e/dotfiles',
    'git@github.com:nat-e/dotfiles.git',
    'https://gitlab.com/nat-e/dotfiles',
    'https://github.com/someone/dotfiles',
    'https://github.com/nat-e/dotfiles/tree/main',
  ])('gives no access when it is %j', async repo => {
    app = createApp({SOFA_CHEZMOI_REPO: repo});

    await expect(getToken('nat-e/dotfiles')).rejects.toThrow(RepoForbiddenError);
  });
});

describe('the request to GitHub', () => {
  it('asks for a token of the repo', async () => {
    const credential = await app.getCredential(WORKSPACE, {
      host: 'GitHub.com',
      path: 'nat-e/watch_club.git',
    });

    expect(credential).toEqual({
      username: 'x-access-token',
      password: 'ghs_1',
      expiresAt: '2026-12-25T11:00:00.500Z',
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/app/installations/456/access_tokens',
      {
        method: 'POST',
        headers: {
          'accept': 'application/vnd.github+json',
          'authorization': expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/),
          'content-type': 'application/json',
          'user-agent': 'sofa-api',
          'x-github-api-version': '2022-11-28',
        },
        body: expect.any(String),
        redirect: 'error',
        signal: expect.any(AbortSignal),
      },
    );
    // The name as the project has it, and never as the request does
    expect(requestedScope()).toEqual(scope(['Watch_Club'], 'write'));
  });

  it('signs in as the app, for 5 minutes', async () => {
    await getToken();

    const authorization = new Headers(fetchMock.mock.lastCall?.[1]?.headers).get('authorization');
    const [header = '', payload = '', signature = ''] =
      authorization?.replace('Bearer ', '').split('.') ?? [];
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
    const now = Math.floor(NOW.getTime() / 1000);
    expect(decode(header)).toEqual({alg: 'RS256', typ: 'JWT'});
    expect(decode(payload)).toEqual({iss: '123', iat: now - 60, exp: now + 300});
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it.each([404, 422])('takes HTTP %i for a refusal', async status => {
    fetchMock.mockResolvedValue(Response.json({message: 'No'}, {status}));

    await expect(getToken()).rejects.toThrow(RepoForbiddenError);
  });

  it.each([200, 204, 304, 400, 401, 403, 429, 500, 503])(
    'takes HTTP %i for a failure of GitHub',
    async status => {
      fetchMock.mockResolvedValue(new Response(null, {status}));

      await expect(getToken()).rejects.toThrow(
        new GitHubApiError(`GitHub answered HTTP ${status}`),
      );
    },
  );

  it.each([
    'not json ghs_secret',
    'null',
    '{}',
    '{"token": "", "expires_at": "2026-12-25T11:00:00Z"}',
    '{"token": "ghs_secret", "expires_at": "later"}',
    '{"token": "ghs_secret"}',
    '{"token": "ghs_secret\\npassword=x", "expires_at": "2026-12-25T11:00:00Z"}',
    '{"token": "ghs_secret\\r", "expires_at": "2026-12-25T11:00:00Z"}',
    '{"token": "ghs_secret\\u0000", "expires_at": "2026-12-25T11:00:00Z"}',
  ])('takes the answer %j for a failure, without showing it', async body => {
    fetchMock.mockResolvedValue(new Response(body, {status: 201}));

    const error = await getToken().catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).not.toHaveProperty('cause', expect.anything());
    expect(String(error)).not.toContain('ghs_secret');
  });

  it('fails when GitHub does not answer in time', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    onTestFinished(() => {
      timeout.mockRestore();
    });
    vi.unstubAllGlobals();

    await expect(getToken()).rejects.toThrow(GitHubApiError);
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it('never follows a redirect', async () => {
    vi.unstubAllGlobals();
    const realFetch = fetch;
    const paths: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      response.writeHead(307, {location: '/elsewhere'}).end();
    });
    server.listen(0, 'localhost');
    onTestFinished(() => {
      server.close();
    });
    await once(server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    const {port} = server.address() as AddressInfo;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
      realFetch(`http://localhost:${port}/tokens`, init),
    );

    await expect(getToken()).rejects.toThrow(GitHubApiError);
    expect(paths).toEqual(['/tokens']);
  });
});

describe('the scope of a token', () => {
  it.each([
    ['task', 'branches', 'write'],
    ['task', 'direct', 'write'],
    ['task', 'read', 'read'],
    ['desk', 'branches', 'write'],
    ['desk', 'read', 'read'],
    ['job', 'direct', 'write'],
    ['job', 'read', 'read'],
    ['triage', 'read', 'read'],
    ['triage', 'branches', 'read'],
    ['triage', 'direct', 'read'],
  ] as const)('lets a %s with the access %s %s', async (kind, access, permission) => {
    const workspace = withRepos([['app', access]], kind);

    await getToken('nat-e/app', workspace);
    expect(requestedScope()).toEqual(scope(['app'], permission));

    app = createApp();
    await getToken(undefined, workspace);
    expect(requestedScope()).toEqual(scope(['app'], permission));
  });

  it.each(['read', 'branches', 'direct'] as const)(
    'only lets a prepare read files with the access %s',
    async access => {
      const prepare = withRepos([['app', access]], 'prepare');
      const readFiles = {
        repositories: ['app'],
        permissions: {contents: 'read', metadata: 'read'},
      };

      await getToken('nat-e/app', prepare);
      expect(requestedScope()).toEqual(readFiles);

      app = createApp();
      await getToken(undefined, prepare);
      expect(requestedScope()).toEqual(readFiles);
    },
  );

  it('only has the writable repos when no path is given', async () => {
    const repos: RepoSpec[] = [
      ['app', 'branches'],
      ['docs', 'read'],
      ['site', 'direct'],
    ];

    await getToken(undefined, withRepos(repos));
    expect(requestedScope()).toEqual(scope(['app', 'site'], 'write'));

    await getToken(undefined, withRepos(repos, 'triage'));
    expect(requestedScope()).toEqual(scope(['app', 'docs', 'site'], 'read'));
  });

  it.each([
    [
      ['app', 'read'],
      ['APP.git', 'direct'],
    ],
    [
      ['app', 'direct'],
      ['APP.git', 'read'],
    ],
    [
      ['app', 'branches'],
      ['APP/', 'read'],
    ],
  ] satisfies RepoSpec[][])(
    'has the least access of a repo listed as %j and %j',
    async (...repos) => {
      const workspace = withRepos(repos);

      await getToken('nat-e/app', workspace);
      expect(requestedScope()).toEqual(scope(['app'], 'read'));
      await getToken(undefined, withRepos([...repos, ['site', 'branches']]));
      expect(requestedScope()).toEqual(scope(['site'], 'write'));
    },
  );

  it.each([
    'nat-e/watch_club',
    'NAT-E/WATCH_CLUB.GIT',
    '/nat-e/watch_club/',
    'nat-e/watch_club.git/info/lfs',
    'nat-e/watch_club/info/lfs',
    'nat-e/watch_club.git/info/lfs/objects/batch',
  ])('accepts the path %j', async path => {
    await expect(getToken(path)).resolves.toBe('ghs_1');
  });

  it.each([
    'nat-e',
    'nat-e/',
    '/',
    'nat-e//watch_club',
    'nat-e/watch_club/pulls',
    'nat-e/watch_club/info/lfs/locks',
    'nat-e/watch_club/info/lfs/info/lfs',
    'nat-e/watch_club/../../klabs',
    'nat-e/watch_club/../klabs',
    'nat-e/..',
    'nat-e/.',
    'nat-e/.git',
    'nat-e/klabs.git.git',
    'nat-e/a..b',
    'nat-e/watch_club?x',
    'nat-e/watch_club#x',
    'nat-e\\watch_club',
    'nat-e/%6blabs',
    'nat-e/watch club',
    'nat-e/watch_club\n',
    'nat-e/watch_club\0',
    'nat-e/\u212Alabs',
    '-nat/watch_club',
    'nat_e/watch_club',
    'https://github.com/nat-e/watch_club',
  ])('refuses the malformed path %j', async path => {
    await expect(getToken(path)).rejects.toThrow(InvalidRepoPathError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'nat-e/klabs',
    'nat-e/KLabs.git',
    'nat-e/klabs/info/lfs',
    'nat-e/klabs.git/info/lfs/objects/batch',
    'nat-e/secret',
    'nat-e/unlisted',
    'someone/watch_club',
  ])('refuses %s', async path => {
    app = createApp({SOFA_GITHUB_DENIED_REPOS: ' Secret , ,other'});
    const workspace = withRepos([
      ['klabs', 'direct'],
      ['KLABS.git', 'branches'],
      ['secret', 'read'],
      ['watch_club', 'branches'],
    ]);

    await expect(getToken(path, workspace)).rejects.toThrow(RepoForbiddenError);
    expect(fetchMock).not.toHaveBeenCalled();
    await getToken(undefined, workspace);
    expect(requestedScope()).toEqual(scope(['watch_club'], 'write'));
  });

  it.each([
    'https://github.com/nat-e/klabs',
    'https://github.com/nat-e/Klabs.git',
    'https://github.com/nat-e/klabs.git.git',
    'https://github.com/nat-e/app/../klabs',
    'https://github.com/nat-e/%6blabs',
    'https://github.com/nat-e/app?x',
    'https://github.com:8443/nat-e/app',
    'https://github.com.evil.com/nat-e/app',
    'https://evil.com/github.com/nat-e/app',
    'https://gitlab.com/nat-e/app',
    'https://github.com/someone/app',
    'https://github.com/nat-e',
  ])('ignores the repo %s of a project', async url => {
    const workspace: GitHubUser = {...WORKSPACE, repos: [{url, access: 'direct'}]};

    await expect(getToken(undefined, workspace)).rejects.toThrow(RepoForbiddenError);
    await expect(getToken('nat-e/app', workspace)).rejects.toThrow(RepoForbiddenError);
    await expect(getToken('nat-e/klabs', workspace)).rejects.toThrow(RepoForbiddenError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a project without repos', async () => {
    await expect(getToken(undefined, withRepos([]))).rejects.toThrow(RepoForbiddenError);
  });

  it.each(['gitlab.com', 'github.com.evil.com', 'api.github.com', 'github.com:443'])(
    'refuses the host %s',
    async host => {
      const request: GitCredentialRequest = {host, path: 'nat-e/watch_club'};

      await expect(app.getCredential(WORKSPACE, request)).rejects.toThrow(RepoForbiddenError);
    },
  );
});

describe('the cache', () => {
  it('reuses a token until 5 minutes before it expires', async () => {
    expect(await getToken('nat-e/watch_club')).toBe('ghs_1');
    vi.setSystemTime(NOW.getTime() + 55 * MINUTE_MS - 1);
    expect(await getToken('nat-e/watch_club')).toBe('ghs_1');

    vi.setSystemTime(NOW.getTime() + 55 * MINUTE_MS);
    expect(await getToken('nat-e/watch_club')).toBe('ghs_2');
  });

  it('shares a token between spellings of a repo, and with requests without a path', async () => {
    await getToken('nat-e/Watch_Club');
    await getToken('nat-e/watch_club.git');
    await getToken('nat-e/WATCH_CLUB/info/lfs');
    await getToken();
    await getToken(undefined, withRepos([['WATCH_club', 'direct']]));

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not share tokens between workspaces, rights and repos', async () => {
    const repos: RepoSpec[] = [['a', 'direct']];
    const tokens = [
      await getToken(undefined, withRepos(repos)),
      await getToken(undefined, {...withRepos(repos), id: 'w2'}),
      await getToken(undefined, withRepos([['a', 'read']])),
      await getToken(undefined, withRepos([...repos, ['b', 'direct']])),
    ];

    expect(new Set(tokens).size).toBe(4);
  });

  it('asks GitHub once for concurrent requests', async () => {
    const tokens = await Promise.all([getToken(), getToken('nat-e/watch_club'), getToken()]);

    expect(tokens).toEqual(['ghs_1', 'ghs_1', 'ghs_1']);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('asks again after a failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    const results = await Promise.allSettled([getToken(), getToken()]);

    expect(results.map(({status}) => status)).toEqual(['rejected', 'rejected']);
    expect(await getToken()).toBe('ghs_1');
  });

  it('forgets the tokens of one workspace', async () => {
    const other = {...WORKSPACE, id: 'w10'};
    await getToken();
    await getToken(undefined, other);

    app.clearCredentials('w1');

    expect(await getToken()).toBe('ghs_3');
    expect(await getToken(undefined, other)).toBe('ghs_2');
  });

  it('tells a workspace and a prepare with the same ID apart', async () => {
    const prepare = withRepos([['Watch_Club', 'read']], 'prepare');
    await getToken();
    await getToken(undefined, prepare);

    app.clearPrepareCredentials('w1');

    expect(await getToken()).toBe('ghs_1');
    expect(await getToken(undefined, prepare)).toBe('ghs_3');
    app.clearCredentials('w1');
    expect(await getToken(undefined, prepare)).toBe('ghs_3');
    expect(await getToken()).toBe('ghs_4');
  });

  it('does not keep a token that arrives after its workspace was cleared', async () => {
    const answer = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(answer.promise);
    const late = getToken();

    app.clearCredentials('w1');
    const next = getToken();
    answer.resolve(tokenResponse('ghs_late'));

    expect(await late).toBe('ghs_late');
    expect(await next).toBe('ghs_1');
    expect(await getToken()).toBe('ghs_1');
  });

  it('keeps 256 tokens, and drops the oldest ones', async () => {
    const workspace = (index: number) => ({...WORKSPACE, id: `n${index}`});
    for (let index = 0; index <= 256; index++) {
      await getToken(undefined, workspace(index));
    }
    fetchMock.mockClear();

    await getToken(undefined, workspace(1));
    await getToken(undefined, workspace(256));
    expect(fetchMock).not.toHaveBeenCalled();
    await getToken(undefined, workspace(0));
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
