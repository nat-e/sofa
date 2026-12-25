import {readFile} from 'node:fs/promises';
import {isIPv6} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {CliError} from './cli-error.ts';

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

/**
 * Returns the API's URL, without a trailing slash: `SOFA_API_URL`, or else the config file's
 * `apiUrl`.
 *
 * @throws {CliError} If neither is set, or the one used is not an HTTP URL.
 */
export async function loadApiUrl(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.SOFA_API_URL) {
    return normalizeApiUrl(env.SOFA_API_URL, 'SOFA_API_URL');
  }

  const path = configPath(env);
  const content = await readConfig(path);
  if (content === undefined) {
    throw new CliError(`Set SOFA_API_URL, or write {"apiUrl": "https://…"} to ${path}`);
  }
  const config = ConfigSchema.safeParse(content);
  if (!config.success) {
    throw invalidConfig(path);
  }
  return normalizeApiUrl(config.data.apiUrl, path);
}

/**
 * Returns the SSH server of the gateway, which is on the API's host by default. Each `SOFA_SSH_…`
 * variable overrides a setting of the config file.
 *
 * @throws {CliError} If a setting is invalid, or the API's URL is missing.
 */
export async function loadSshTarget(env: NodeJS.ProcessEnv = process.env): Promise<SshTarget> {
  const path = configPath(env);
  const content = await readConfig(path);
  const file = z.looseObject({}).safeParse(content === undefined ? {} : content).data;
  if (!file) {
    throw invalidConfig(path);
  }
  const config = SshConfigSchema.safeParse({
    sshHost: env.SOFA_SSH_HOST || (file.sshHost ?? new URL(await loadApiUrl(env)).hostname),
    sshPort: env.SOFA_SSH_PORT || file.sshPort,
    sshUser: env.SOFA_SSH_USER || file.sshUser,
    sshIdentityFile: env.SOFA_SSH_IDENTITY_FILE || file.sshIdentityFile,
  });
  if (!config.success) {
    const problems = config.error.issues.map(
      ({path: [name], message}) => `${String(name)}: ${message}`,
    );
    throw new CliError(`Invalid SSH settings, in ${path} or SOFA_SSH_…: ${problems.join(', ')}`);
  }

  const {sshHost: host, sshPort: port, sshUser: user, sshIdentityFile: identityFile} = config.data;
  return {host, port, user, identityFile};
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
