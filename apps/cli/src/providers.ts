import {
  type GitHubLoginResponse,
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  type ProviderStatus,
} from '@sofa/contract';
import {fetchProviders, saveProviderLogin} from './api.ts';
import {CliError} from './cli-error.ts';
import {signIn} from './oauth-login.ts';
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
 * Returns a table of the logins to the model subscriptions, and of the user's to GitHub, which is
 * undefined if they cannot have one.
 */
export function formatProviders(
  {providers}: ProviderListResponse,
  github?: GitHubLoginResponse['login'],
): string {
  return formatTable([
    ['PROVIDER', 'STATUS', 'EXPIRES', 'DETAIL'],
    ...providers.map(({provider, status, expiresAt, lastError}) => [
      provider,
      status,
      formatExpiry(expiresAt),
      lastError ?? '-',
    ]),
    ...(github === undefined ? [] : [gitHubRow(github)]),
  ]);
}

/** Returns the row of the table for the user's login to GitHub. */
function gitHubRow(login: GitHubLoginResponse['login']): string[] {
  return login
    ? ['github', login.needsLogin ? 'needs_login' : 'ready', '-', login.name]
    : ['github', 'not_configured', '-', '-'];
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
