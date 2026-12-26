import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fakeCommand} from '../test/fake-command.ts';
import {bootDotfiles, syncDotfiles} from './dotfiles.ts';

const PI_BRIDGE = '/opt/sofa/pi-bridge/index.js';
const OPTIONS = ['--force', '--exclude=encrypted,scripts'];
const MCP_URL = 'http://127.0.0.1:4000/mcp';
/** The packages of the image. */
const PACKAGES = [
  'npm:@gotgenes/pi-subagents@26.0.2',
  'npm:pi-tidy@0.13.1',
  'npm:@plannotator/pi-extension@0.29.27',
  '/opt/pi/pi-extensions/packages/pi-usage',
];

let directory: string;
let home: string;
let source: string;
let origin: string;
let repoUrl: string;
let bakedPiPath: string;
let chezmoiCalls: () => string[][];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-dotfiles-'));
  home = join(directory, 'home');
  source = join(home, '.local/share/chezmoi');
  origin = join(directory, 'origin');
  repoUrl = `file://${origin}`;
  mkdirSync(home);
  mkdirSync(origin);
  bakedPiPath = join(directory, 'pi');
  mkdirSync(join(bakedPiPath, 'npm'), {recursive: true});
  writeFileSync(join(bakedPiPath, 'npm/package.json'), '{}');
  writeFileSync(
    join(bakedPiPath, 'packages.json'),
    JSON.stringify({
      piVersion: '1.11.0',
      piExtensionsSha: 'a',
      packages: PACKAGES,
      uiOnlyPackages: ['npm:pi-tidy', 'npm:@plannotator/pi-extension'],
    }),
  );
  mkdirSync(join(directory, 'bin'));
  vi.stubEnv('PATH', `${join(directory, 'bin')}${delimiter}${process.env.PATH}`);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.spyOn(console, 'error').mockReturnValue();

  git(origin, 'init', '--quiet', '--initial-branch=main');
  commit('first');
  commit('second');
  // Clones like the real one, and copies one file
  chezmoiCalls = fakeChezmoi();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, {recursive: true});
});

function fakeChezmoi(script = ''): () => string[][] {
  return fakeCommand(
    join(directory, 'bin'),
    'chezmoi',
    `if [ "$1" = init ]; then
      git clone --quiet --depth=1 -- '${repoUrl}' "$HOME/.local/share/chezmoi" || exit 1
    fi
    cp "$HOME/.local/share/chezmoi/dotfile" "$HOME/.dotfile"
    ${script}`,
  );
}

function git(path: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  return execFileSync('git', [...identity, ...args], {cwd: path, encoding: 'utf8'}).trim();
}

function commit(content: string): void {
  writeFileSync(join(origin, 'dotfile'), content);
  git(origin, 'add', '--all');
  git(origin, 'commit', '--quiet', `--message=${content}`);
}

function applied(): string {
  return readFileSync(join(home, '.dotfile'), 'utf8');
}

function readMcpConfig(): unknown {
  return JSON.parse(readFileSync(join(home, '.pi/agent/mcp.json'), 'utf8'));
}

/** Returns the path of the extension that Pi loads. */
function linkedBridge(): string {
  return readlinkSync(join(home, '.pi/agent/extensions/sofa-bridge.js'));
}

describe.each([
  ['bootDotfiles', bootDotfiles],
  ['syncDotfiles', syncDotfiles],
])('%s', (_name, apply) => {
  it('clones the dotfiles without their history, secrets and scripts', async () => {
    await apply({home, repoUrl, bakedPiPath});

    expect(chezmoiCalls()).toEqual([['init', '--depth=1', '--apply', ...OPTIONS, '--', repoUrl]]);
    expect(applied()).toBe('second');
    expect(git(source, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(linkedBridge()).toBe(PI_BRIDGE);
  });

  it('then fetches only the latest version', async () => {
    await apply({home, repoUrl, bakedPiPath});
    commit('third');
    commit('fourth');

    await apply({home, repoUrl, bakedPiPath});

    expect(chezmoiCalls()).toEqual([expect.arrayContaining(['init']), ['apply', ...OPTIONS]]);
    expect(applied()).toBe('fourth');
    expect(git(source, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('replaces changes made here and a history that was rewritten', async () => {
    await apply({home, repoUrl, bakedPiPath});
    writeFileSync(join(source, 'dotfile'), 'mine');
    git(source, 'commit', '--quiet', '--all', '--message=mine');
    writeFileSync(join(source, 'dotfile'), 'dirty');
    git(origin, 'reset', '--quiet', '--hard', 'HEAD~1');
    commit('rewritten');

    await apply({home, repoUrl, bakedPiPath});

    expect(applied()).toBe('rewritten');
    expect(git(source, 'status', '--porcelain')).toBe('');
  });

  it('clones again after a clone that stopped halfway', async () => {
    mkdirSync(source, {recursive: true});
    git(source, 'init', '--quiet');
    writeFileSync(join(source, 'partial'), '');

    await apply({home, repoUrl, bakedPiPath});

    expect(applied()).toBe('second');
    expect(existsSync(join(source, 'partial'))).toBe(false);
  });

  it('clones again when the repo is another one', async () => {
    const other = join(directory, 'other');
    git(directory, 'clone', '--quiet', `file://${origin}`, other);
    mkdirSync(dirname(source), {recursive: true});
    git(directory, 'clone', '--quiet', '--depth=1', `file://${other}`, source);
    writeFileSync(join(source, 'untracked'), '');

    await apply({home, repoUrl, bakedPiPath});

    expect(chezmoiCalls()).toEqual([expect.arrayContaining(['init', repoUrl])]);
    expect(git(source, 'config', 'remote.origin.url')).toBe(repoUrl);
    expect(existsSync(join(source, 'untracked'))).toBe(false);
  });

  it('does not clone again when Git replaces the URL', async () => {
    await apply({home, repoUrl, bakedPiPath});
    symlinkSync(origin, join(directory, 'mirror'));
    git(source, 'config', `url.file://${directory}/mirror.insteadOf`, repoUrl);
    expect(git(source, 'remote', 'get-url', 'origin')).not.toBe(repoUrl);

    await apply({home, repoUrl, bakedPiPath});

    expect(chezmoiCalls().at(-1)).toEqual(['apply', ...OPTIONS]);
  });

  it('does not clone again when chezmoi adds .git to the URL', async () => {
    fakeChezmoi(
      `[ "$1" != init ] || git -C "$HOME/.local/share/chezmoi" config remote.origin.url '${repoUrl}.git'`,
    );
    symlinkSync(origin, `${origin}.git`);
    await apply({home, repoUrl, bakedPiPath});
    expect(git(source, 'config', 'remote.origin.url')).toBe(`${repoUrl}.git`);
    commit('third');

    await apply({home, repoUrl, bakedPiPath});

    expect(chezmoiCalls()).toEqual([expect.arrayContaining(['init']), ['apply', ...OPTIONS]]);
    expect(applied()).toBe('third');
  });

  it("gives Pi the project's tools, over what the dotfiles have", async () => {
    fakeChezmoi(`mkdir -p "$HOME/.pi/agent"
      echo '{"a": 1, "mcpServers": {"other": {"url": "x"}, "sofa": {"url": "old"}}}' > "$HOME/.pi/agent/mcp.json"`);

    await apply({home, repoUrl, bakedPiPath, mcpUrl: MCP_URL});

    expect(readMcpConfig()).toEqual({
      a: 1,
      mcpServers: {other: {url: 'x'}, sofa: {url: MCP_URL}},
    });
  });

  it('gives Pi the tools in a home without its folder', async () => {
    await apply({home, repoUrl, bakedPiPath, mcpUrl: MCP_URL});
    expect(readMcpConfig()).toEqual({mcpServers: {sofa: {url: MCP_URL}}});
  });

  it('takes the tools away once the project has none, and only them', async () => {
    await apply({home, repoUrl, bakedPiPath, mcpUrl: MCP_URL});
    const path = join(home, '.pi/agent/mcp.json');
    writeFileSync(path, '{"mcpServers": {"other": {"url": "x"}, "sofa": {"url": "old"}}}');

    await apply({home, repoUrl, bakedPiPath, mcpUrl: null});

    expect(readMcpConfig()).toEqual({mcpServers: {other: {url: 'x'}}});
  });

  it('leaves the config alone without tools', async () => {
    await apply({home, repoUrl, bakedPiPath});
    const path = join(home, '.pi/agent/mcp.json');
    expect(existsSync(path)).toBe(false);

    for (const config of ['{"mcpServers":{"other":{}}}', '{}']) {
      writeFileSync(path, config);
      await apply({home, repoUrl, bakedPiPath, mcpUrl: null});
      expect(readFileSync(path, 'utf8')).toBe(config);
    }
  });

  it.each([null, MCP_URL])('keeps a config that is not valid, with the tools %s', async mcpUrl => {
    await apply({home, repoUrl, bakedPiPath});
    const path = join(home, '.pi/agent/mcp.json');
    writeFileSync(path, '{"mcpServers": ');

    await apply({home, repoUrl, bakedPiPath, mcpUrl});

    expect(readFileSync(path, 'utf8')).toBe('{"mcpServers": ');
    expect(console.error).toHaveBeenCalledOnce();
  });

  it('restores the extension that the dotfiles delete', async () => {
    fakeChezmoi('rm -rf "$HOME/.pi/agent/extensions"');

    await apply({home, repoUrl, bakedPiPath});

    expect(linkedBridge()).toBe(PI_BRIDGE);
  });
});

describe('bootDotfiles', () => {
  it('only makes Pi load the extension without a repo', async () => {
    await bootDotfiles({home, bakedPiPath});

    expect(chezmoiCalls()).toEqual([]);
    expect(linkedBridge()).toBe(PI_BRIDGE);
  });

  it('keeps the last dotfiles when the latest cannot be fetched', async () => {
    await bootDotfiles({home, repoUrl, bakedPiPath});
    rmSync(origin, {recursive: true});

    await bootDotfiles({home, repoUrl, bakedPiPath});

    expect(applied()).toBe('second');
    expect(console.error).toHaveBeenCalledOnce();
    expect(linkedBridge()).toBe(PI_BRIDGE);
  });

  it('gives up after a while', async () => {
    fakeChezmoi('exec sleep 10');

    await bootDotfiles({home, repoUrl, bakedPiPath, timeoutMs: 500});

    expect(console.error).toHaveBeenCalledOnce();
    expect(linkedBridge()).toBe(PI_BRIDGE);
  });
});

describe('syncDotfiles', () => {
  it('says whether there was something to apply', async () => {
    expect(await syncDotfiles({home})).toBe('skipped');
    expect(chezmoiCalls()).toEqual([]);

    expect(await syncDotfiles({home, repoUrl})).toBe('applied');
  });

  it('fails when the dotfiles cannot be fetched', async () => {
    await syncDotfiles({home, repoUrl});
    rmSync(origin, {recursive: true});

    await expect(syncDotfiles({home, repoUrl})).rejects.toThrow('fatal:');
  });

  it('fails when they cannot be applied, and keeps the extension', async () => {
    fakeChezmoi('rm -rf "$HOME/.pi/agent/extensions"; echo "bad template" >&2; exit 1');

    await expect(syncDotfiles({home, repoUrl})).rejects.toThrow('bad template');
    expect(linkedBridge()).toBe(PI_BRIDGE);
  });

  it('keeps the tools of Pi when the dotfiles cannot be applied', async () => {
    fakeChezmoi('rm -rf "$HOME/.pi/agent"; exit 1');

    await expect(syncDotfiles({home, repoUrl, mcpUrl: MCP_URL})).rejects.toThrow();
    expect(readMcpConfig()).toEqual({mcpServers: {sofa: {url: MCP_URL}}});
  });

  it('fails when they take too long', async () => {
    fakeChezmoi('exec sleep 10');

    await expect(syncDotfiles({home, repoUrl, timeoutMs: 500})).rejects.toThrow(
      'The dotfiles took more than 0.5 seconds',
    );
  });

  it('leaves the packages of Pi alone', async () => {
    const agent = join(home, '.pi/agent');
    mkdirSync(agent, {recursive: true});
    symlinkSync('/opt/pi/npm', join(agent, 'npm'));
    const files = ['settings.json', 'subagents.json'].map(name => join(agent, name));
    for (const file of files) {
      writeFileSync(file, '{"packages":["npm:mine@1"],"excludedExtensionPackages":["npm:mine@1"]}');
    }
    const before = files.map(file => readFileSync(file, 'utf8'));

    await syncDotfiles({home, repoUrl});

    expect(files.map(file => readFileSync(file, 'utf8'))).toEqual(before);
    expect(readlinkSync(join(agent, 'npm'))).toBe('/opt/pi/npm');
  });
});

describe('the packages of Pi at boot', () => {
  let agent: string;

  beforeEach(() => {
    agent = join(home, '.pi/agent');
    mkdirSync(agent, {recursive: true});
  });

  function read(name: string): unknown {
    return JSON.parse(readFileSync(join(agent, name), 'utf8'));
  }

  it('sets up a home without settings', async () => {
    await bootDotfiles({home, bakedPiPath});

    expect(readlinkSync(join(agent, 'npm'))).toBe(join(bakedPiPath, 'npm'));
    expect(read('settings.json')).toEqual({packages: PACKAGES});
    expect(read('subagents.json')).toEqual({
      excludedExtensionPackages: ['npm:pi-tidy@0.13.1', 'npm:@plannotator/pi-extension@0.29.27'],
    });
  });

  it('replaces the packages of an earlier image, and keeps other settings', async () => {
    mkdirSync(join(agent, 'npm/node_modules'), {recursive: true});
    writeFileSync(
      join(agent, 'settings.json'),
      '{"defaultThinkingLevel": "high", "packages": ["npm:pi-tidy@0.1.0", "~/dev/pi-usage"]}',
    );
    writeFileSync(
      join(agent, 'subagents.json'),
      '{"other": 1, "excludedExtensionPackages": ["npm:pi-tidy", "npm:pi-tidy@0.1.0", "npm:pi-tidy-2"]}',
    );

    await bootDotfiles({home, bakedPiPath});
    await bootDotfiles({home, bakedPiPath});

    expect(readlinkSync(join(agent, 'npm'))).toBe(join(bakedPiPath, 'npm'));
    // The link was replaced, and not what it leads to
    expect(existsSync(join(bakedPiPath, 'npm/package.json'))).toBe(true);
    expect(read('settings.json')).toEqual({defaultThinkingLevel: 'high', packages: PACKAGES});
    expect(read('subagents.json')).toEqual({
      other: 1,
      excludedExtensionPackages: [
        'npm:pi-tidy-2',
        'npm:pi-tidy@0.13.1',
        'npm:@plannotator/pi-extension@0.29.27',
      ],
    });
  });

  it('changes nothing without the packages of the image', async () => {
    rmSync(join(bakedPiPath, 'packages.json'));

    await bootDotfiles({home, bakedPiPath});

    expect(existsSync(join(agent, 'npm'))).toBe(false);
    expect(existsSync(join(agent, 'settings.json'))).toBe(false);
  });

  it('keeps settings that are not valid JSON', async () => {
    writeFileSync(join(agent, 'settings.json'), '{"a": ');

    await bootDotfiles({home, bakedPiPath});

    expect(readFileSync(join(agent, 'settings.json'), 'utf8')).toBe('{"a": ');
    expect(console.error).toHaveBeenCalledOnce();
  });
});
