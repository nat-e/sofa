import {setTimeout as sleep} from 'node:timers/promises';
import type {GitHubLoginResponse, SaveGitHubLoginRequest} from '@sofa/contract';
import {accessTokenExpiry, GITHUB_TOKEN_URL} from '@sofa/contract/oauth';
import {z} from 'zod';
import {ApiError, fetchGitHubLogin, saveGitHubLogin} from './api.ts';
import {CliError} from './cli-error.ts';
import {openBrowser} from './oauth-login.ts';
import {stripControls} from './table.ts';
import type {Terminal} from './terminal.ts';

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const REQUEST_TIMEOUT_MS = 10_000;

/** The time that GitHub wants between two questions to grow by when it answers `slow_down`. */
const SLOW_DOWN_SEC = 5;

const DeviceCodeSchema = z.object({
  device_code: z.string().min(1),
  /** The code that the user types on the page. */
  user_code: z.string().min(1),
  verification_uri: z.url({protocol: /^https$/}),
  /** The seconds between two questions whether the user has signed in. */
  interval: z.number().nonnegative(),
});

const TokenAnswerSchema = z.union([
  z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    expires_in: z.number().positive(),
  }),
  z.object({error: z.string()}),
]);

/**
 * Lets the user sign in to GitHub, and gives the login to the control plane, which returns it.
 *
 * @throws {CliError} If the user or the API refuses, or the user takes too long.
 */
export async function logInToGitHub(
  apiUrl: string,
  {opensBrowser}: {opensBrowser: boolean},
  terminal: Terminal,
): Promise<GitHubLoginResponse> {
  // Fails now if the API could not store the login
  const {clientId} = await fetchGitHubLogin(apiUrl);
  return saveGitHubLogin(apiUrl, await signIn(clientId, opensBrowser, terminal));
}

/** Lets the user sign in to GitHub's app with a code, on this machine or another. */
async function signIn(
  clientId: string,
  opensBrowser: boolean,
  terminal: Terminal,
): Promise<SaveGitHubLoginRequest> {
  const device = await askGitHub(DeviceCodeSchema, DEVICE_CODE_URL, {client_id: clientId});
  const code = stripControls(device.user_code);
  terminal.notify(
    `Sign in to GitHub in a browser, with the code ${code}:\n\n${device.verification_uri}\n`,
  );
  if (opensBrowser) {
    openBrowser(device.verification_uri);
  }

  let intervalSec = device.interval;
  for (;;) {
    await sleep(intervalSec * 1000);
    const answer = await askGitHub(TokenAnswerSchema, GITHUB_TOKEN_URL, {
      client_id: clientId,
      device_code: device.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (!('error' in answer)) {
      return {
        accessToken: answer.access_token,
        refreshToken: answer.refresh_token,
        expiresAt: accessTokenExpiry(answer.expires_in).toISOString(),
      };
    }
    switch (answer.error) {
      case 'authorization_pending':
        break;
      case 'slow_down':
        intervalSec += SLOW_DOWN_SEC;
        break;
      case 'expired_token':
        throw new CliError('The code has expired. Try again');
      case 'access_denied':
        throw new CliError('Login cancelled');
      default:
        throw new CliError(`GitHub refused the login: ${stripControls(answer.error)}`);
    }
  }
}

/**
 * Sends a form to GitHub, and returns the answer that `schema` describes.
 *
 * @throws {CliError} If GitHub does not give it. The message has nothing of its answer.
 */
async function askGitHub<Schema extends z.ZodType>(
  schema: Schema,
  url: string,
  fields: Record<string, string>,
): Promise<z.infer<Schema>> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {accept: 'application/json'},
      body: new URLSearchParams(fields),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.json().catch(() => undefined);
  } catch (error) {
    throw new CliError('Cannot reach GitHub', {cause: error});
  }
  const answer = schema.safeParse(body);
  if (!answer.success) {
    throw new CliError(`GitHub did not answer as expected: HTTP ${response.status}`);
  }
  return answer.data;
}

/**
 * Returns the login of the user to GitHub, or undefined if they cannot have one: nobody knows who they
 * are, or Sofa has no GitHub App.
 *
 * @throws {CliError} If the API is unreachable, refuses the request otherwise or answers something else.
 */
export async function findGitHubLogin(
  apiUrl: string,
): Promise<GitHubLoginResponse['login'] | undefined> {
  try {
    return (await fetchGitHubLogin(apiUrl)).login;
  } catch (error) {
    if (error instanceof ApiError && [403, 503].includes(error.status)) {
      return undefined;
    }
    throw error;
  }
}
