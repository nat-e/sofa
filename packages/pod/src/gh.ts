import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {constants} from 'node:os';
import type {GitCredentialRequest} from '@sofa/contract';
import {requestGitCredential} from './agent-connection.ts';

const GITHUB_HOST = 'github.com';
const ORIGIN_TIMEOUT_MS = 5_000;

interface GhOptions {
  args: readonly string[];
  /** The environment of `gh`. */
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The socket of `sofa-agent`. */
  socketPath: string;
  /** The real `gh`. */
  ghPath: string;
}

/**
 * Runs `gh` with a token for the repo it is about, which only its own process gets. Returns its exit
 * code.
 *
 * @throws {Error} If there is no token, or `gh` does not start. The message is for the user.
 */
export async function runGh({args, env, cwd, socketPath, ghPath}: GhOptions): Promise<number> {
  let ghEnv = env;
  if (needsToken(args, env)) {
    const {password} = await requestGitCredential(socketPath, findTarget(args, env, cwd));
    ghEnv = {...env, GH_TOKEN: password};
  }

  const signals = ['SIGINT', 'SIGTERM'] as const;
  let gh: ChildProcess | undefined;
  const forward = (signal: NodeJS.Signals) => {
    gh?.kill(signal);
  };
  // Before `gh` starts, as a signal would otherwise end only this process and leave `gh` behind
  for (const signal of signals) {
    process.on(signal, forward);
  }
  try {
    gh = spawn(ghPath, args, {env: ghEnv, cwd, stdio: 'inherit'});
    await once(gh, 'close');
    const {exitCode, signalCode} = gh;
    // Like a shell does
    return exitCode ?? 128 + (signalCode ? constants.signals[signalCode] : 0);
  } finally {
    for (const signal of signals) {
      process.off(signal, forward);
    }
  }
}

function needsToken(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  const [command, subcommand = ''] = args;
  if (env.GH_TOKEN || env.GITHUB_TOKEN || command === undefined) {
    return false;
  }
  // These have an option `-h` with a value, such as a host
  const hasOwnH =
    command === 'auth' ||
    command === 'config' ||
    (command === 'repo' && ['create', 'new', 'edit'].includes(subcommand));
  return (
    !['help', 'version', '--version'].includes(command) &&
    !optionsOf(args).some(arg => arg === '--help' || (arg === '-h' && !hasOwnH))
  );
}

/** Returns the arguments before `--`, after which nothing is an option. */
function optionsOf(args: readonly string[]): readonly string[] {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

/** Returns what `gh` needs a token for. Without a path, it is all the project's repos. */
function findTarget(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): GitCredentialRequest {
  const defaultHost = env.GH_HOST || GITHUB_HOST;
  const repo = findRepoOption(args) || env.GH_REPO;
  if (repo) {
    // `gh` itself explains what is wrong with a repo it does not understand
    return parseRepo(repo, defaultHost) ?? {host: defaultHost};
  }

  const origin = parseRepo(readOrigin(cwd, env), defaultHost);
  // The origin can be on another host than `gh` works with
  return origin && isSameHost(origin.host, defaultHost) ? origin : {host: defaultHost};
}

/** Returns the value of the last `-R` or `--repo`, as `gh` does. */
function findRepoOption(args: readonly string[]): string | undefined {
  const options = optionsOf(args);
  let repo: string | undefined;
  for (let index = 0; index < options.length; index++) {
    const option = options[index] ?? '';
    if (option === '-R' || option === '--repo') {
      index++;
      repo = options[index];
    } else {
      repo = /^(?:--repo=|-R=?)(.+)$/.exec(option)?.[1] ?? repo;
    }
  }
  return repo;
}

/** Parses `[HOST/]OWNER/REPO` or the URL of a repo, or returns null if it is neither. */
function parseRepo(value: string, defaultHost: string): GitCredentialRequest | null {
  const url =
    /^(?:https?|ssh|git):\/\/(?:[^/@]*@)?(?<host>[^/:]+)(?::\d+)?\/(?<path>.+)$/i.exec(value) ??
    /^(?:[^/@]+@)?(?<host>[^/:]+):(?<path>.+)$/.exec(value);
  const host = url?.groups?.host;
  const segments = (url?.groups?.path ?? value).replaceAll(/^\/+|\/+$/g, '').split('/');
  // Only without a URL can the host be a segment
  const explicitHost = host ?? (segments.length === 3 ? segments.shift() : defaultHost);
  return explicitHost && segments.length === 2 && segments.every(segment => segment !== '')
    ? {host: explicitHost, path: segments.join('/')}
    : null;
}

function isSameHost(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Returns the URL of the repo in a folder, or '' if there is none. */
function readOrigin(cwd: string, env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: ORIGIN_TIMEOUT_MS,
    }).trim();
  } catch {
    return '';
  }
}
