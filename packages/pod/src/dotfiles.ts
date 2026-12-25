import {type ExecFileOptions, execFile} from 'node:child_process';
import {mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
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

/** The npm packages of Pi that subagents load without. They are for the user's own chat. */
const UI_ONLY_PACKAGES = ['npm:pi-tidy', 'npm:@plannotator/pi-extension'];

/** The part of the image's `packages.json` that Pi's settings need. */
const BakedPackagesSchema = z.object({packages: z.array(z.string())});

const JsonObjectSchema = z.record(z.string(), z.unknown());

const execFileAsync = promisify(execFile);

interface DotfilesOptions {
  home: string;
  /** The URL of the dotfiles repo. Without it, there is nothing to apply. */
  repoUrl?: string;
  timeoutMs?: number;
}

/**
 * Applies the latest dotfiles, and makes Pi load `pi-bridge`. Only logs an error of the dotfiles, as
 * the workspace works without.
 */
export async function bootDotfiles({
  home,
  repoUrl,
  timeoutMs = BOOT_TIMEOUT_MS,
}: DotfilesOptions): Promise<void> {
  if (repoUrl) {
    try {
      await applyLatest(home, repoUrl, timeoutMs);
    } catch (error) {
      console.error('Could not apply the dotfiles', error);
    }
  }
  linkPiBridge(home);
}

/**
 * Applies the latest dotfiles to a workspace that runs. Leaves alone what `wireBakedPiRuntime` sets.
 *
 * @throws {Error} If they cannot be fetched or applied in time.
 */
export async function syncDotfiles({
  home,
  repoUrl,
  timeoutMs = SYNC_TIMEOUT_MS,
}: DotfilesOptions): Promise<'applied' | 'skipped'> {
  if (!repoUrl) {
    return 'skipped';
  }
  try {
    await applyLatest(home, repoUrl, timeoutMs);
  } finally {
    // The dotfiles can own the folder of the extensions, and delete what they do not know
    linkPiBridge(home);
  }
  return 'applied';
}

/** Fetches the dotfiles without their history, and applies them over any change made here. */
async function applyLatest(home: string, repoUrl: string, timeoutMs: number): Promise<void> {
  const source = join(home, '.local/share/chezmoi');
  // Asynchronous, as Git asks `sofa-agent` for its credential, which can be this process
  const options = {
    env: {...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0'},
    signal: AbortSignal.timeout(timeoutMs),
  };
  const git = (...args: string[]) => run('git', ['-C', source, ...args], options);

  try {
    const hasCommit = await git('rev-parse', '--verify', '--quiet', 'HEAD').then(
      () => true,
      () => false,
    );
    if (hasCommit) {
      await git('fetch', '--depth=1', 'origin');
      await git('reset', '--hard', 'FETCH_HEAD');
      await run('chezmoi', ['apply', ...CHEZMOI_OPTIONS], options);
    } else {
      // Left by a clone that stopped halfway, which chezmoi would take for the dotfiles
      rmSync(source, {recursive: true, force: true});
      const args = ['init', '--depth=1', '--apply', ...CHEZMOI_OPTIONS, '--', repoUrl];
      await run('chezmoi', args, options);
    }
  } catch (error) {
    if (options.signal.aborted) {
      throw new Error(`The dotfiles took more than ${timeoutMs / 1000} seconds`, {cause: error});
    }
    throw error;
  }
}

/** Runs a program that nobody can answer. */
function run(file: string, args: string[], options: ExecFileOptions): Promise<unknown> {
  const running = execFileAsync(file, args, options);
  running.child.stdin?.end();
  return running;
}

/** Makes Pi load `pi-bridge`. */
function linkPiBridge(home: string): void {
  replaceWithLink(join(home, '.pi/agent/extensions/sofa-bridge.js'), PI_BRIDGE_PATH);
}

interface BakedPiOptions {
  home: string;
  /** The folder with Pi's packages and their list, `packages.json`. */
  bakedPath: string;
}

/**
 * Makes Pi use the packages of the image, in place of those of an earlier image or of the dotfiles.
 * Only for boot, as a Pi that runs must keep its packages. Only logs an error, as Pi works without.
 */
export function wireBakedPiRuntime({home, bakedPath}: BakedPiOptions): void {
  const agentPath = join(home, '.pi/agent');
  try {
    const {packages} = BakedPackagesSchema.parse(readJson(join(bakedPath, 'packages.json')));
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

function isUiOnly(source: string): boolean {
  return UI_ONLY_PACKAGES.some(name => source === name || source.startsWith(`${name}@`));
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Changes the object in a JSON file, which is empty if there is no file. */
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
  writeFileSync(path, `${JSON.stringify(change(value), null, 2)}\n`);
}

/** Creates a link, in place of what is at its path. */
function replaceWithLink(path: string, target: string): void {
  mkdirSync(dirname(path), {recursive: true});
  rmSync(path, {recursive: true, force: true});
  symlinkSync(target, path);
}
