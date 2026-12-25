import {readFile} from 'node:fs/promises';
import {isIPv6} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {CliError} from './cli-error.ts';

const CONFIG_VARIABLES = [
  'XDG_CONFIG_HOME',
  'SOFA_API_URL',
  'SOFA_SSH_HOST',
  'SOFA_SSH_PORT',
  'SOFA_SSH_USER',
  'SOFA_SSH_IDENTITY_FILE',
] as const;

const ConfigSchema = z.object({apiUrl: z.string()});

const HostSchema = z
  .string()
  // As in a URL
  .transform(host => host.replace(/^\[(.*)\]$/, '$1'))
  .refine(
    host => isIPv6(host) || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host),
    'must be a hostname or an IP address',
  );

/** The settings of the gateway's SSH server. The environment has its port as text. */
const SshConfigSchema = z.object({
  sshHost: HostSchema,
  sshPort: z.coerce
    .number('must be a port')
    .int('must be a port')
    .min(1, 'must be a port')
    .max(65_535, 'must be a port')
    .default(2222),
  sshUser: z
    .string()
    .regex(/^[a-z_][a-z0-9_-]{0,31}$/, 'must be a user name')
    .default('sofa'),
  sshIdentityFile: z
    .string()
    .regex(/^\P{Cc}+$/u, 'must be a path')
    .optional(),
});

/** The gateway's SSH server, and how to log in there. */
export interface SshTarget {
  host: string;
  port: number;
  user: string;
  /** The private key to use. Without it, ssh finds one itself. */
  identityFile?: string;
}

/** The settings that attaching to a workspace needs. */
export interface AttachConfig {
  /** The API's URL, without a trailing slash. */
  apiUrl: string;
  ssh: SshTarget;
}

/** Returns the variables of the environment that change the config, and their values. */
export function configEnvironment(env: NodeJS.ProcessEnv = process.env): Array<[string, string]> {
  return CONFIG_VARIABLES.flatMap((name): Array<[string, string]> => {
    const value = env[name];
    return value ? [[name, value]] : [];
  });
}

/**
 * Returns the API's URL, without a trailing slash: `SOFA_API_URL`, or else the config file's
 * `apiUrl`.
 *
 * @throws {CliError} If neither is set, or the one used is not an HTTP URL.
 */
export async function loadApiUrl(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const filePath = configPath(env);
  // Not read when the environment has the URL, as an invalid file does not matter then
  const content = env.SOFA_API_URL ? undefined : await readConfig(filePath);
  return findApiUrl(env, filePath, content);
}

/**
 * Returns the API's URL, and the SSH server of the gateway, which is on the API's host by default.
 * Each `SOFA_…` variable overrides a setting of the config file.
 *
 * @throws {CliError} If a setting is invalid, or the API's URL is missing.
 */
export async function loadAttachConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AttachConfig> {
  const filePath = configPath(env);
  const content = await readConfig(filePath);
  const file = z.looseObject({}).safeParse(content === undefined ? {} : content).data;
  if (!file) {
    throw invalidConfig(filePath);
  }
  const apiUrl = findApiUrl(env, filePath, content);
  const config = SshConfigSchema.safeParse({
    sshHost: env.SOFA_SSH_HOST || (file.sshHost ?? new URL(apiUrl).hostname),
    sshPort: env.SOFA_SSH_PORT || file.sshPort,
    sshUser: env.SOFA_SSH_USER || file.sshUser,
    sshIdentityFile: env.SOFA_SSH_IDENTITY_FILE || file.sshIdentityFile,
  });
  if (!config.success) {
    const problems = config.error.issues.map(({path, message}) => `${path.join('.')}: ${message}`);
    throw new CliError(
      `Invalid SSH settings, in ${filePath} or SOFA_SSH_…: ${problems.join(', ')}`,
    );
  }

  const {sshHost: host, sshPort: port, sshUser: user, sshIdentityFile: identityFile} = config.data;
  return {apiUrl, ssh: {host, port, user, identityFile}};
}

/** Returns the API's URL, given the value in the config file, or undefined if there is no file. */
function findApiUrl(env: NodeJS.ProcessEnv, filePath: string, content: unknown): string {
  if (env.SOFA_API_URL) {
    return normalizeApiUrl(env.SOFA_API_URL, 'SOFA_API_URL');
  }
  if (content === undefined) {
    throw new CliError(`Set SOFA_API_URL, or write {"apiUrl": "https://…"} to ${filePath}`);
  }
  const config = ConfigSchema.safeParse(content);
  if (!config.success) {
    throw invalidConfig(filePath);
  }
  return normalizeApiUrl(config.data.apiUrl, filePath);
}

/** Returns the directory of the files that can be deleted at any time. */
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sofa');
}

function configPath(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'sofa', 'config.json');
}

/** Returns the value in the config file, or undefined if there is no file. */
async function readConfig(path: string): Promise<unknown> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(content);
  } catch {
    throw invalidConfig(path);
  }
}

function invalidConfig(path: string): CliError {
  return new CliError(`${path} is invalid: it must contain {"apiUrl": "https://…"}`);
}

function normalizeApiUrl(value: string, source: string): string {
  const url = URL.parse(value);
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    throw new CliError(`${source} is invalid: "${value}" is not an http:// or https:// URL`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
