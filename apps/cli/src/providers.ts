import {
  type LoginListResponse,
  type LoginStatus,
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  type ProviderStatus,
} from '@sofa/contract';
import {ApiError, fetchLogins, fetchProviders, saveProviderLogin} from './api.ts';
import {CliError} from './cli-error.ts';
import {openBrowser, signIn} from './oauth-login.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Something to sign in to: a model subscription, or GitHub, which each user has a login of their own to. */
type LoginTarget = ProviderId | 'github';

const LOGIN_TARGETS: readonly LoginTarget[] = [...ProviderIdSchema.options, 'github'];

/**
 * Returns what the user named to sign in to.
 *
 * @throws {CliError} If there is none with this name.
 */
export function parseLoginTarget(name?: string): LoginTarget {
  const target = LOGIN_TARGETS.find(option => option === name);
  if (!target) {
    const problem = name ? `Unknown provider: ${name}` : 'Give the name of a provider';
    throw new CliError(`${problem}. Choose one of ${LOGIN_TARGETS.join(', ')}`);
  }
  return target;
}

/**
 * Lets the user sign in to a provider, and gives the login to the control plane, which returns its
 * state.
 *
 * @throws {CliError} If there is no terminal, the user cancels, or the provider or the API refuses.
 */
export async function logInToProvider(
  apiUrl: string,
  provider: ProviderId,
  {opensBrowser}: {opensBrowser: boolean},
  terminal: Terminal,
): Promise<ProviderStatus> {
  if (!terminal.canPrompt) {
    throw new CliError('Signing in needs a terminal');
  }
  // Fails now if the API could not store the login
  await fetchProviders(apiUrl);
  const credentials = await signIn(provider, {opensBrowser}, terminal);
  return saveProviderLogin(apiUrl, provider, credentials);
}

/**
 * Opens the page where the user signs in to GitHub, unless they want to do it themselves, and returns their
 * login as it is now. The page shows the result.
 *
 * @throws {CliError} If they cannot sign in, or the API is unreachable or refuses.
 */
export async function openGitHubLogin(
  apiUrl: string,
  {opensBrowser}: {opensBrowser: boolean},
): Promise<LoginStatus> {
  const {logins} = await fetchLogins(apiUrl);
  const login = logins.find(({service}) => service === 'github');
  if (!login) {
    throw new CliError('Sofa has no GitHub App to sign in to');
  }
  if (opensBrowser) {
    openBrowser(login.loginUrl);
  }
  return login;
}

/**
 * Returns what the user can sign in to with accounts of their own, which is nothing if nobody knows who
 * they are.
 *
 * @throws {CliError} If the API is unreachable, refuses the request otherwise or answers something else.
 */
export async function findLogins(apiUrl: string): Promise<LoginListResponse> {
  try {
    return await fetchLogins(apiUrl);
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      return {logins: []};
    }
    throw error;
  }
}

/** Returns a table of the logins to the model subscriptions, and of the user's own. */
export function formatProviders(
  {providers}: ProviderListResponse,
  {logins}: LoginListResponse,
): string {
  return formatTable([
    ['PROVIDER', 'STATUS', 'EXPIRES', 'DETAIL'],
    ...providers.map(({provider, status, expiresAt, lastError}) => [
      provider,
      status,
      formatExpiry(expiresAt),
      lastError ?? '-',
    ]),
    ...logins.map(({service, project, account, status}) => [
      project === null ? service : `${service} ${project}`,
      status,
      '-',
      account ?? '-',
    ]),
  ]);
}

/** Returns the line that confirms a login. */
export function formatLogin({provider, expiresAt}: ProviderStatus): string {
  const lifeMs = expiresAt === null ? 0 : Date.parse(expiresAt) - Date.now();
  // A token of 8 hours has a little less left
  const life =
    lifeMs < HOUR_MS ? `${Math.round(lifeMs / MINUTE_MS)}m` : `${Math.round(lifeMs / HOUR_MS)}h`;
  return `Logged in to ${provider} (expires in ~${life}). Running workspaces updated.`;
}

/** Returns the time that an access token has left. */
function formatExpiry(expiresAt: string | null): string {
  if (expiresAt === null) {
    return '-';
  }
  const lifeMs = Date.parse(expiresAt) - Date.now();
  if (lifeMs <= 0) {
    return 'expired';
  }
  return lifeMs < HOUR_MS
    ? `in ${Math.floor(lifeMs / MINUTE_MS)}m`
    : `in ${Math.floor(lifeMs / HOUR_MS)}h`;
}
