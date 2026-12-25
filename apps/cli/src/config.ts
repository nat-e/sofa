import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {CliError} from './cli-error.ts';

const ConfigSchema = z.object({apiUrl: z.string()});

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

  const path = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'sofa', 'config.json');
  return normalizeApiUrl(await readConfigApiUrl(path), path);
}

/** Returns the directory of the files that can be deleted at any time. */
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sofa');
}

async function readConfigApiUrl(path: string): Promise<string> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    throw new CliError(`Set SOFA_API_URL, or write {"apiUrl": "https://…"} to ${path}`);
  }

  try {
    return ConfigSchema.parse(JSON.parse(content)).apiUrl;
  } catch {
    throw new CliError(`${path} is invalid: it must contain {"apiUrl": "https://…"}`);
  }
}

function normalizeApiUrl(value: string, source: string): string {
  const url = URL.parse(value);
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    throw new CliError(`${source} is invalid: "${value}" is not an http:// or https:// URL`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
