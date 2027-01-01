import {
  type LoginListResponse,
  type LoginStatus,
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  type ProviderStatus,
} from '@sofa/contract';
import {
  ApiError,
  fetchLogins,
  fetchProviders,
  type LoginService,
  saveProviderLogin,
} from './api.ts';
import {CliError} from './cli-error.ts';
import {openBrowser, signIn} from './oauth-login.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Something to sign in to: a model subscription, which all users share, or a service for each user. */
type LoginTarget = ProviderId | LoginService;

/**
 * Returns what the arguments of a command name to sign in to.
 *
 * @throws {CliError} If there is none with this name, or there are more arguments.
 */
export function parseLoginTarget([name, ...others]: string[]): LoginTarget {
  const project = name === 'tools' ? others.shift() : null;
  if (project === undefined || project === '') {
    throw new CliError('Give the name of a project: tools <project>');
  }
  if (others.length > 0) {
    throw new CliError(`Too many arguments: ${others.join(' ')}. See sofa --help`);
  }
  if (project !== null) {
    return {service: 'tools', project};
  }
  if (name === 'github') {
    return {service: 'github', project};
  }
  const provider = ProviderIdSchema.safeParse(name).data;
  if (!provider) {
    const problem = name ? `Unknown provider: ${name}` : 'Give the name of a provider';
    const options = [...ProviderIdSchema.options, 'github', 'tools <project>'];
    throw new CliError(`${problem}. Choose one of ${options.join(', ')}`);
  }
  return provider;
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
 * Opens the page where the user signs in to a service, unless they want to do it themselves, and returns
 * their login as it is now. The page shows the result.
 *
 * @throws {CliError} If they cannot sign in, or the API is unreachable or refuses.
 */
export async function openLoginPage(
  apiUrl: string,
  {service, project}: LoginService,
  {opensBrowser}: {opensBrowser: boolean},
): Promise<LoginStatus> {
  const {logins} = await fetchLogins(apiUrl);
  const login = logins.find(other => other.service === service && other.project === project);
  if (!login) {
    throw new CliError(
      project === null
        ? 'Sofa has no GitHub App to sign in to'
        : `There is no project ${project} with tools`,
    );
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

/** Returns the text that sends the user to the page where they sign in. */
export function formatLoginPage({project, loginUrl}: LoginStatus): string {
  const service =
    project === null
      ? 'github'
      : `the tools of ${project}, and of all projects with the same tools URL,`;
  return `Sign in to ${service} in a browser, which shows the result:\n\n${loginUrl}`;
}

/** Returns the line that confirms the end of a user's own login. */
export function formatLogout({project}: LoginStatus): string {
  return project === null
    ? 'Logged out of github. Your workspaces act as the GitHub App of Sofa.'
    : `Logged out of the tools of ${project}, and of all projects with the same tools URL.`;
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
