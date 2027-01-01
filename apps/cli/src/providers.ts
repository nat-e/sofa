import {
  type LoginStatus,
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  type ProviderStatus,
  type Workspace,
} from '@sofa/contract';
import {ApiError, fetchLogins, fetchProviders, saveProviderLogin, type UserService} from './api.ts';
import {CliError} from './cli-error.ts';
import {openBrowser, signIn} from './oauth-login.ts';
import {formatTable, stripControls} from './table.ts';
import type {Terminal} from './terminal.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Something to sign in to: a model subscription, which all users share, or a service for each user. */
type LoginTarget =
  {kind: 'subscription'; provider: ProviderId} | {kind: 'service'; service: UserService};

/**
 * Returns what the arguments of a command name to sign in to.
 *
 * @throws {CliError} If there is none with this name, or there are more arguments.
 */
export function parseLoginTarget([name, ...others]: string[]): LoginTarget {
  if (name === 'metorial') {
    const [project, ...rest] = others;
    if (!project) {
      throw new CliError('Give the name of a project: metorial <project>');
    }
    rejectMore(rest);
    return {kind: 'service', service: {service: 'metorial', project}};
  }

  rejectMore(others);
  if (name === 'github') {
    return {kind: 'service', service: {service: 'github'}};
  }
  const provider = ProviderIdSchema.safeParse(name).data;
  if (!provider) {
    const problem = name ? `Unknown provider: ${name}` : 'Give the name of a provider';
    const options = [...ProviderIdSchema.options, 'github', 'metorial <project>'];
    throw new CliError(`${problem}. Choose one of ${options.join(', ')}`);
  }
  return {kind: 'subscription', provider};
}

function rejectMore(args: string[]): void {
  if (args.length > 0) {
    throw new CliError(`Too many arguments: ${args.join(' ')}. See sofa --help`);
  }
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
  target: UserService,
  {opensBrowser}: {opensBrowser: boolean},
): Promise<LoginStatus> {
  const {logins} = await fetchLogins(apiUrl);
  return openPageOf(target, logins, {opensBrowser});
}

/**
 * Opens the page of one of these logins, unless the user wants to do it themselves, and returns the login.
 *
 * @throws {CliError} If it is not among them.
 */
function openPageOf(
  target: UserService,
  logins: LoginStatus[],
  {opensBrowser}: {opensBrowser: boolean},
): LoginStatus {
  const login = logins.find(
    ({service, project}) =>
      service === target.service && (target.service === 'github' || project === target.project),
  );
  if (!login) {
    throw new CliError(
      target.service === 'github'
        ? 'Sofa has no GitHub App to sign in to'
        : `There is no project ${target.project} with Metorial`,
    );
  }
  if (opensBrowser) {
    openBrowser(login.loginUrl);
  }
  return login;
}

/**
 * Opens the page where the user signs in to the Metorial that their workspace waits for, unless they want
 * to do it themselves. Returns the text that says so, or whose login another user's workspace waits for.
 * Never fails, as the workspace is queued all the same.
 */
export async function openAwaitedLoginPage(
  apiUrl: string,
  {name, project, user}: Workspace,
  options: {opensBrowser: boolean},
): Promise<string> {
  const waiting = `Workspace ${name} only starts once`;
  try {
    const {user: caller, logins} = await fetchLogins(apiUrl);
    if (caller.login !== user.login) {
      const userName = stripControls(user.name);
      return `${waiting} ${userName} has signed in to Metorial, with "sofa login metorial ${project}".`;
    }
    const login = openPageOf({service: 'metorial', project}, logins, options);
    return `${waiting} you have signed in to Metorial.\n${formatLoginPage(login)}`;
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    const command = `"sofa login metorial ${project}"`;
    return `${waiting} its user has signed in to Metorial, with ${command}.\n${error.message}`;
  }
}

/**
 * Returns what the user can sign in to with accounts of their own, which is nothing if nobody knows who
 * they are.
 *
 * @throws {CliError} If the API is unreachable, refuses the request otherwise or answers something else.
 */
export async function findLogins(apiUrl: string): Promise<LoginStatus[]> {
  try {
    return (await fetchLogins(apiUrl)).logins;
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      return [];
    }
    throw error;
  }
}

/** Returns a table of the logins to the model subscriptions, and of the user's own. */
export function formatProviders({providers}: ProviderListResponse, logins: LoginStatus[]): string {
  return formatTable([
    ['PROVIDER', 'STATUS', 'EXPIRES', 'DETAIL'],
    ...providers.map(({provider, status, expiresAt, lastError}) => [
      provider,
      status,
      formatExpiry(expiresAt),
      lastError ?? '-',
    ]),
    ...logins.map(({service, project, account, status}) => [
      service === 'github' ? service : `${service} ${project}`,
      status,
      '-',
      account ?? '-',
    ]),
  ]);
}

/** Returns the text that sends the user to the page where they sign in. */
export function formatLoginPage({service, project, loginUrl}: LoginStatus): string {
  const label =
    service === 'github'
      ? 'github'
      : `Metorial for ${project}, and for all projects with the same Metorial URL,`;
  return `Sign in to ${label} in a browser, which shows the result:\n\n${loginUrl}`;
}

/** Returns the line that confirms the end of a user's own login. */
export function formatLogout({service, project}: LoginStatus): string {
  return service === 'github'
    ? 'Logged out of github. Your workspaces act as the GitHub App of Sofa.'
    : `Logged out of Metorial for ${project}, and for all projects with the same Metorial URL.`;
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
