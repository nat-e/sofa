import {type ExecFileOptionsWithStringEncoding, execFile} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';

/** The time the dotfiles have at boot, after which the workspace starts without the latest ones. */
const BOOT_TIMEOUT_MS = 120_000;
/** The time they have in a sync. With tmux and Pi's tabs, a sync must take less than the API's 30 s. */
const SYNC_TIMEOUT_MS = 20_000;

/** The options that leave out what needs a key or installs programs. */
const CHEZMOI_OPTIONS = ['--force', '--exclude=encrypted,scripts'];

/** The bundled Pi extension, in the image. */
const PI_BRIDGE_PATH = '/opt/sofa/pi-bridge/index.js';

/** The name of the project's tools among Pi's MCP servers. */
const MCP_SERVER_NAME = 'sofa';

/** The part of the image's `packages.json` that Pi's settings need. */
const BakedPackagesSchema = z.object({
  packages: z.array(z.string()),
  /** The packages, without their versions, that subagents load without. */
  uiOnlyPackages: z.array(z.string()),
});

/** The key in the clone's Git config with the URL it was made from, as chezmoi can change `origin`'s. */
const REPO_URL_KEY = 'sofa.repoUrl';

const JsonObjectSchema = z.record(z.string(), z.unknown());

const execFileAsync = promisify(execFile);

interface DotfilesOptions {
  home: string;
  /** The URL of the dotfiles repo. Without it, there is nothing to apply. */
  repoUrl?: string;
  /** The URL of the MCP server to give Pi, or null for none, which is the default. */
  mcpUrl?: string | null;
  timeoutMs?: number;
}

interface BootDotfilesOptions extends DotfilesOptions {
  /** The folder of the image with Pi's packages and their list, `packages.json`. */
  bakedPiPath: string;
}

/**
 * Applies the latest dotfiles, and makes Pi load `pi-bridge`, the packages of the image and the tools at
 * `mcpUrl`. Only logs errors, as the workspace works without.
 */
export async function bootDotfiles({
  home,
  repoUrl,
  bakedPiPath,
  mcpUrl = null,
  timeoutMs = BOOT_TIMEOUT_MS,
}: BootDotfilesOptions): Promise<void> {
  if (repoUrl) {
    try {
      await applyLatest(home, repoUrl, timeoutMs);
    } catch (error) {
      console.error('Could not apply the dotfiles', error);
    }
  }
  linkPiBridge(home);
  wireMcpConfig(home, mcpUrl);
  // Last, as the dotfiles' own settings of Pi can list packages too
  wireBakedPiRuntime(home, bakedPiPath);
}

/**
 * Applies the latest dotfiles to a workspace that runs. Leaves Pi's packages alone, as a Pi that runs
 * must keep them.
 *
 * @throws {Error} If they cannot be fetched or applied in time.
 */
export async function syncDotfiles({
  home,
  repoUrl,
  mcpUrl = null,
  timeoutMs = SYNC_TIMEOUT_MS,
}: DotfilesOptions): Promise<'applied' | 'skipped'> {
  if (!repoUrl) {
    return 'skipped';
  }
  try {
    await applyLatest(home, repoUrl, timeoutMs);
  } finally {
    // The dotfiles can own these files, and delete what they do not know
    linkPiBridge(home);
    wireMcpConfig(home, mcpUrl);
  }
  return 'applied';
}

/** Fetches the dotfiles without their history, and applies them over any change made here. */
async function applyLatest(home: string, repoUrl: string, timeoutMs: number): Promise<void> {
  const source = join(home, '.local/share/chezmoi');
  const timeout = AbortSignal.timeout(timeoutMs);
  // Asynchronous, as Git asks `sofa-agent` for its credential, which can be this process
  const options: ExecFileOptionsWithStringEncoding = {
    encoding: 'utf8',
    env: {...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0'},
    signal: timeout,
  };
  const git = (...args: string[]) => run('git', ['-C', source, ...args], options);

  try {
    if (await isCloneOf(repoUrl, git)) {
      await git('fetch', '--depth=1', 'origin');
      await git('reset', '--hard', 'FETCH_HEAD');
      await run('chezmoi', ['apply', ...CHEZMOI_OPTIONS], options);
    } else {
      // A clone that stopped halfway or of another repo, which chezmoi would take for the dotfiles
      rmSync(source, {recursive: true, force: true});
      const args = ['init', '--depth=1', '--apply', ...CHEZMOI_OPTIONS, '--', repoUrl];
      await run('chezmoi', args, options);
      await git('config', '--local', REPO_URL_KEY, repoUrl);
    }
  } catch (error) {
    if (timeout.aborted) {
      throw new Error(`The dotfiles took more than ${timeoutMs / 1000} seconds`, {cause: error});
    }
    throw error;
  }
}

/** Returns whether the folder that `git` runs in has a commit of this repo. */
async function isCloneOf(
  repoUrl: string,
  git: (...args: string[]) => Promise<string>,
): Promise<boolean> {
  try {
    await git('rev-parse', '--verify', '--quiet', 'HEAD');
    const recordedUrl = await git('config', '--local', '--default', '', '--get', REPO_URL_KEY);
    if (recordedUrl.trim() === repoUrl) {
      return true;
    }
    // Not `git remote get-url`, which gives the URL that `insteadOf` makes of it
    return (await git('config', '--get', 'remote.origin.url')).trim() === repoUrl;
  } catch {
    return false;
  }
}

/** Runs a program that nobody can answer, and returns its output. */
async function run(
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
): Promise<string> {
  const running = execFileAsync(file, args, options);
  running.child.stdin?.end();
  return (await running).stdout;
}

/** Makes Pi load `pi-bridge`. */
function linkPiBridge(home: string): void {
  replaceWithLink(join(home, '.pi/agent/extensions/sofa-bridge.js'), PI_BRIDGE_PATH);
}

/**
 * Makes Pi use the MCP server at `mcpUrl` for the project's tools, or none if it is null. Leaves the
 * other servers alone. Only logs an error, as Pi works without.
 */
function wireMcpConfig(home: string, mcpUrl: string | null): void {
  const path = join(home, '.pi/agent/mcp.json');
  try {
    // Creates no file only to say that there is no server
    if (mcpUrl === null && !existsSync(path)) {
      return;
    }
    updateJson(path, config => {
      const {[MCP_SERVER_NAME]: previous, ...others} = JsonObjectSchema.parse(
        config.mcpServers ?? {},
      );
      if (mcpUrl !== null) {
        return {...config, mcpServers: {...others, [MCP_SERVER_NAME]: {url: mcpUrl}}};
      }
      return previous === undefined ? config : {...config, mcpServers: others};
    });
  } catch (error) {
    console.error("Could not set up Pi's tools", error);
  }
}

/**
 * Makes Pi use the packages of the image, in place of those of an earlier image or of the dotfiles.
 * Only logs an error, as Pi works without.
 */
function wireBakedPiRuntime(home: string, bakedPath: string): void {
  const agentPath = join(home, '.pi/agent');
  try {
    const {packages, uiOnlyPackages} = BakedPackagesSchema.parse(
      readJson(join(bakedPath, 'packages.json')),
    );
    const isUiOnly = (source: string) =>
      uiOnlyPackages.some(name => source === name || source.startsWith(`${name}@`));
    replaceWithLink(join(agentPath, 'npm'), join(bakedPath, 'npm'));

    updateJson(join(agentPath, 'settings.json'), settings => ({...settings, packages}));
    updateJson(join(agentPath, 'subagents.json'), settings => {
      const excluded = z.array(z.string()).catch([]).parse(settings.excludedExtensionPackages);
      return {
        ...settings,
        // They must match the sources in `packages` exactly
        excludedExtensionPackages: [
          ...excluded.filter(source => !isUiOnly(source)),
          ...packages.filter(source => isUiOnly(source)),
        ],
      };
    });
  } catch (error) {
    console.error("Could not set up Pi's packages", error);
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Changes the object in a JSON file, which is empty if there is no file. Returning it changes nothing. */
function updateJson(
  path: string,
  change: (value: Record<string, unknown>) => Record<string, unknown>,
): void {
  let value: Record<string, unknown> = {};
  try {
    value = JsonObjectSchema.parse(readJson(path));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
  const changed = change(value);
  if (changed !== value) {
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, `${JSON.stringify(changed, null, 2)}\n`);
  }
}

/** Creates a link, in place of what is at its path. */
function replaceWithLink(path: string, target: string): void {
  mkdirSync(dirname(path), {recursive: true});
  rmSync(path, {recursive: true, force: true});
  symlinkSync(target, path);
}
