import {spawn} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer, type ServerResponse} from 'node:http';
import type {ProviderId, UpsertProviderCredentialsRequest} from '@sofa/contract';
import {
  ANTHROPIC_CLIENT_ID,
  accessTokenExpiry,
  GOOGLE_CLIENT,
  OPENAI_DIRECT_SCOPE,
  OPENAI_RESOURCE,
  TOKEN_URLS,
} from '@sofa/contract/oauth';
import {z} from 'zod';
import {CliError} from './cli-error.ts';
import {stripControls} from './table.ts';
import type {Terminal} from './terminal.ts';

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 30_000;
const PROJECT_TIMEOUT_MS = 5_000;

/** The servers that know the project of a Google account, in the order to ask them. */
const PROJECT_ORIGINS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
];

const TokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const OpenAiTokensSchema = TokensSchema.extend({
  // Not used, but its absence means that this is not the answer to a login
  id_token: z.string().min(1),
  scope: z.string(),
});

/** The ID of a project, which cannot have the `|` that separates two. */
const ProjectIdSchema = z.string().regex(/^[^|]+$/);
const ProjectResponseSchema = z.object({
  cloudaicompanionProject: z.union([
    ProjectIdSchema,
    z.object({id: ProjectIdSchema}).transform(({id}) => id),
  ]),
});

/** The secrets of one login. */
interface LoginSecrets {
  /** The random text that the provider gives back, which proves that an answer is to this login. */
  state: string;
  /** The PKCE verifier, which proves to the provider that the code is for this process. */
  verifier: string;
}

/** The provider's permission to ask for tokens. */
interface Authorization extends LoginSecrets {
  code: string;
  /** All parameters of the provider's answer to this login. */
  params: URLSearchParams;
  redirectUri: string;
}

/** The parts of the login that differ between providers. */
interface LoginFlow {
  /** The page where the user signs in, and its parameters besides those of all providers. */
  authorizeUrl: string;
  authorizeParams(): Record<string, string>;
  /** The host in the address that the browser comes back to, as the provider knows it. */
  redirectHost: 'localhost' | '127.0.0.1';
  callbackPath: string;
  /** The ports to listen on, of which the first free one is used. 0 is any free port. */
  ports: readonly number[];
  /** The things that the user can paste, for the prompt. */
  pasteHint: string;
  /**
   * Returns the parameters in what the user pasted. Only a code alone can come without a state.
   *
   * @throws {CliError} If it is something else.
   */
  parsePaste(text: string, redirectUri: string): URLSearchParams;
  /** Asks the provider for tokens. */
  exchange(
    authorization: Authorization,
    signal: AbortSignal,
  ): Promise<UpsertProviderCredentialsRequest>;
}

const FLOWS: Record<ProviderId, LoginFlow> = {
  anthropic: {
    authorizeUrl: 'https://claude.ai/oauth/authorize',
    authorizeParams: () => ({
      code: 'true',
      client_id: ANTHROPIC_CLIENT_ID,
      scope:
        'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
    }),
    redirectHost: 'localhost',
    callbackPath: '/callback',
    ports: [53_692, 0],
    pasteHint: 'the address it ends at, or the code',
    parsePaste(text) {
      if (URL.canParse(text)) {
        return new URL(text).searchParams;
      }
      if (text.includes('code=')) {
        return new URLSearchParams(text);
      }
      const [code = '', state] = text.split('#');
      return new URLSearchParams({code, ...(state === undefined ? {} : {state})});
    },
    async exchange({code, state, verifier, redirectUri}, signal) {
      const body = JSON.stringify({
        grant_type: 'authorization_code',
        client_id: ANTHROPIC_CLIENT_ID,
        code,
        state,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      return toCredentials(await requestTokens('anthropic', TokensSchema, body, signal));
    },
  },

  openai: {
    authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
    authorizeParams: () => ({
      // The provider issues another client for this login, which comes with the code
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'Sofa',
      ext_agent_host_id: `urn:uuid:${randomUUID()}`,
      resource: OPENAI_RESOURCE,
      scope: `openid profile email offline_access resource.invoke ${OPENAI_DIRECT_SCOPE}`,
      nonce: randomText(),
    }),
    redirectHost: '127.0.0.1',
    callbackPath: '/auth/callback',
    ports: [1455],
    pasteHint: 'the address it ends at',
    parsePaste: parseRedirect,
    async exchange({code, params, verifier, redirectUri}, signal) {
      const clientId = params.get('client_id');
      if (!clientId) {
        throw new CliError('openai did not issue a client for this login. Try again');
      }
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: OPENAI_RESOURCE,
      });
      const tokens = await requestTokens('openai', OpenAiTokensSchema, body, signal);
      const scopes = tokens.scope.split(/\s+/).filter(scope => scope !== '');
      if (!scopes.includes(OPENAI_DIRECT_SCOPE)) {
        throw new CliError(`openai did not give the right ${OPENAI_DIRECT_SCOPE}`);
      }
      return {...toCredentials(tokens), clientId, scopes};
    },
  },

  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    authorizeParams: () => ({
      client_id: GOOGLE_CLIENT.id,
      scope: [
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/cclog',
        'https://www.googleapis.com/auth/experimentsandconfigs',
      ].join(' '),
      access_type: 'offline',
      prompt: 'consent',
    }),
    redirectHost: 'localhost',
    callbackPath: '/oauth-callback',
    ports: [51_121],
    pasteHint: 'the address it ends at, or the code',
    parsePaste(text, redirectUri) {
      // A part of an address must not pass for a code
      const isCode = !text.startsWith('//') && !/[\s:?#&\\]/.test(text);
      return isCode ? new URLSearchParams({code: text}) : parseRedirect(text, redirectUri);
    },
    async exchange({code, verifier, redirectUri}, signal) {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: GOOGLE_CLIENT.id,
        client_secret: GOOGLE_CLIENT.secret,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });
      const credentials = toCredentials(await requestTokens('google', TokensSchema, body, signal));
      const projectId = await findGoogleProject(credentials.access, signal);
      return projectId === null
        ? credentials
        : {...credentials, projectSegments: `${projectId}|${projectId}`};
    },
  },
};

interface SignInOptions {
  /** Whether to open the page in this machine's browser, besides showing its address. */
  opensBrowser: boolean;
}

/**
 * Lets the user sign in to a provider in a browser, and returns the credentials, which are never
 * written to a file. The browser gives the result to this process, or the user pastes it if the browser
 * is on another machine.
 *
 * @throws {CliError} If the user cancels or takes too long, or the provider refuses.
 */
export async function signIn(
  provider: ProviderId,
  {opensBrowser}: SignInOptions,
  terminal: Terminal,
): Promise<UpsertProviderCredentialsRequest> {
  const flow = FLOWS[provider];
  const secrets: LoginSecrets = {state: randomText(), verifier: randomText()};
  const ending = new AbortController();
  const cancel = () => {
    ending.abort(new CliError('Login cancelled'));
  };
  const timer = setTimeout(() => {
    ending.abort(new CliError('The login took too long. Try again'));
  }, LOGIN_TIMEOUT_MS);
  process.once('SIGINT', cancel);

  const answered = new AbortController();
  let server: CallbackServer | undefined;
  try {
    server = await startCallbackServer(provider, flow, secrets.state);
    const {redirectUri} = server;
    const url = authorizeUrl(flow, secrets, redirectUri);
    terminal.notify(`Sign in to ${provider} in a browser:\n\n${url}\n`);
    if (opensBrowser) {
      openBrowser(url);
    }

    const params = await Promise.race([
      server.callback,
      readPaste(flow, redirectUri, terminal, AbortSignal.any([ending.signal, answered.signal])),
    ]);
    // Ends the prompt if the browser was faster
    answered.abort();
    const code = readCode(provider, params, secrets.state);
    terminal.notify('Getting the tokens…');
    return await flow.exchange({...secrets, code, params, redirectUri}, ending.signal);
  } catch (error) {
    // Whatever failed because of it, such as a request
    ending.signal.throwIfAborted();
    throw error;
  } finally {
    answered.abort();
    clearTimeout(timer);
    process.off('SIGINT', cancel);
    server?.close();
  }
}

/** Returns the address of the page where the user signs in. */
function authorizeUrl(
  {authorizeUrl: page, authorizeParams}: LoginFlow,
  {state, verifier}: LoginSecrets,
  redirectUri: string,
): string {
  const url = new URL(page);
  url.search = new URLSearchParams({
    ...authorizeParams(),
    response_type: 'code',
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
  }).toString();
  return url.href;
}

/**
 * Returns the code in the provider's answer.
 *
 * @throws {CliError} If the answer is to another login, or a refusal.
 */
function readCode(provider: ProviderId, params: URLSearchParams, state: string): string {
  const givenState = params.get('state');
  if (givenState !== null && givenState !== state) {
    throw new CliError('This is the result of another login. Try again');
  }
  const error = params.get('error');
  if (error !== null) {
    throw new CliError(`${provider} refused the login: ${stripControls(error)}`);
  }
  const code = params.get('code');
  if (!code) {
    throw new CliError(`${provider} gave no code. Try again`);
  }
  return code;
}

/** Returns the parameters of the address that the browser ended at. */
function parseRedirect(text: string, redirectUri: string): URLSearchParams {
  const url = URL.parse(text);
  const expected = new URL(redirectUri);
  if (
    url?.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    !url.searchParams.has('state')
  ) {
    throw new CliError(`Paste the whole address, which starts with ${redirectUri}`);
  }
  return url.searchParams;
}

/** Waits for the user to paste the provider's answer, and returns its parameters. */
async function readPaste(
  {pasteHint, parsePaste}: LoginFlow,
  redirectUri: string,
  terminal: Terminal,
  signal: AbortSignal,
): Promise<URLSearchParams> {
  const question = `If the browser cannot come back here, paste ${pasteHint}: `;
  let text = '';
  while (text === '') {
    const line = await terminal.promptLine(question, signal);
    if (line === null) {
      throw new CliError('Login cancelled');
    }
    text = line.trim();
  }
  return parsePaste(text, redirectUri);
}

/** The local server that the browser comes back to. */
interface CallbackServer {
  /** The address that the provider sends the browser to. */
  redirectUri: string;
  /** The parameters of the provider's answer to this login. */
  callback: Promise<URLSearchParams>;
  /** Stops at once, so that the next login gets the port and its own connections. */
  close(): void;
}

/** Starts a server that only this machine can reach, on the first port of the flow that is free. */
async function startCallbackServer(
  provider: ProviderId,
  {ports, redirectHost, callbackPath}: LoginFlow,
  state: string,
): Promise<CallbackServer> {
  const {promise: callback, resolve} = Promise.withResolvers<URLSearchParams>();
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? '', 'http://localhost');
    if (request.method !== 'GET' || url?.pathname !== callbackPath) {
      sendPage(response, 404, 'There is nothing here.');
    } else if (url.searchParams.get('state') !== state) {
      sendPage(response, 400, 'This is not the login that sofa waits for.');
    } else {
      sendPage(response, 200, 'You can close this page and go back to the terminal.');
      resolve(url.searchParams);
    }
  });
  const close = () => {
    server.close();
    server.closeAllConnections();
  };

  for (const [index, port] of ports.entries()) {
    server.listen(port, '127.0.0.1');
    try {
      await once(server, 'listening');
      break;
    } catch (error) {
      if (index < ports.length - 1) {
        continue;
      }
      const isInUse = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
      throw new CliError(
        isInUse
          ? `Port ${port} is in use, probably by a login to ${provider} in pi or another program. End it and try again`
          : `Cannot listen on port ${port} for the login to ${provider}`,
        {cause: error},
      );
    }
  }
  const address = server.address();
  if (address === null || typeof address === 'string') {
    close();
    throw new CliError('The local server for the login has no port');
  }
  return {
    redirectUri: `http://${redirectHost}:${address.port}${callbackPath}`,
    callback,
    close,
  };
}

/** Answers the browser with a page that has nothing of the request. */
function sendPage(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(`<!doctype html><title>Sofa</title><p>${message}</p>`);
}

/** Opens a page in the browser. Does nothing if that fails, as the user also has the address. */
export function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const browser = spawn(command, [url], {detached: true, stdio: 'ignore'});
  browser.on('error', () => undefined);
  browser.unref();
}

/**
 * Exchanges a code for tokens. A text is sent as JSON, and parameters as a form.
 *
 * @throws {CliError} If the provider does not give them. The message has nothing of its answer.
 */
async function requestTokens<Schema extends z.ZodType>(
  provider: ProviderId,
  schema: Schema,
  body: string | URLSearchParams,
  signal: AbortSignal,
): Promise<z.infer<Schema>> {
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch(TOKEN_URLS[provider], {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type':
          typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
    });
    answer = await response.json().catch(() => undefined);
  } catch (error) {
    throw new CliError(`Cannot reach ${provider} for the tokens`, {cause: error});
  }
  if (!response.ok) {
    throw new CliError(`${provider} refused to give the tokens: HTTP ${response.status}`);
  }
  const tokens = schema.safeParse(answer);
  if (!tokens.success) {
    throw new CliError(`${provider} answered without valid tokens`);
  }
  return tokens.data;
}

function toCredentials(tokens: z.infer<typeof TokensSchema>): UpsertProviderCredentialsRequest {
  return {
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expiresAt: accessTokenExpiry(tokens.expires_in).toISOString(),
  };
}

/**
 * Returns the ID of the project that Gemini uses for this account, or null if Google does not say. Each
 * workspace then asks for it.
 */
async function findGoogleProject(access: string, signal: AbortSignal): Promise<string | null> {
  for (const origin of PROJECT_ORIGINS) {
    try {
      const response = await fetch(`${origin}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: {'authorization': `Bearer ${access}`, 'content-type': 'application/json'},
        body: JSON.stringify({metadata: {ideType: 'ANTIGRAVITY'}}),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROJECT_TIMEOUT_MS)]),
      });
      const project = ProjectResponseSchema.safeParse(await response.json());
      if (response.ok && project.success) {
        return project.data.cloudaicompanionProject;
      }
    } catch {
      // The other server may know, and the login works without
      signal.throwIfAborted();
    }
  }
  return null;
}

/** Returns a text that nobody can guess. */
function randomText(): string {
  return randomBytes(32).toString('base64url');
}
