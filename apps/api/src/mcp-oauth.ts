import {createHash} from 'node:crypto';
import * as oauth from 'oauth4webapi';
import {z} from 'zod';
import {describeError} from './log.ts';
import {
  LoginRefusedError,
  type LoginSecrets,
  type LoginService,
  LoginUnavailableError,
  type RenewableSecrets,
  type SignIn,
} from './user-logins.ts';

const REQUEST_TIMEOUT_MS = 10_000;

/** The ways in which Sofa can prove which client it is, the best first. */
const AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'none'] as const;

/** The errors of OAuth after which only a new sign-in helps. */
const FINAL_ERRORS = ['access_denied', 'invalid_client', 'invalid_grant', 'unauthorized_client'];

const ServerErrorSchema = z.object({error: z.string()});

const ClientSchema = z.discriminatedUnion('token_endpoint_auth_method', [
  z.object({
    token_endpoint_auth_method: z.enum(['client_secret_basic', 'client_secret_post']),
    client_id: z.string(),
    client_secret: z.string().min(1),
  }),
  z.object({token_endpoint_auth_method: z.literal('none'), client_id: z.string()}),
]);
/** A client that Sofa registered for one login. */
type RegisteredClient = z.infer<typeof ClientSchema>;

/** The data of a login that only its service reads: all that a refresh needs besides its token. */
const ServiceDataSchema = z.object({
  /** The name of the MCP server in requests for tokens, exactly as the server writes it. */
  resource: z.string(),
  server: z.object({
    issuer: z.string(),
    token_endpoint: z.string(),
    revocation_endpoint: z.string().optional(),
  }),
  client: ClientSchema,
});
type ServiceData = z.infer<typeof ServiceDataSchema>;

/**
 * The login of users to the MCP server at a URL, with the OAuth that MCP describes. The server must
 * describe its sign-in at the standard addresses, and let Sofa register itself as a client.
 */
export class McpOAuth implements LoginService {
  readonly key: string;
  readonly refreshLeadMs = 60_000;
  private readonly url: URL;
  /** The options of all requests. */
  private readonly http;

  constructor(url: string) {
    // A server gets a callback address of its own, which must not show its URL
    this.key = createHash('sha256').update(url).digest('hex').slice(0, 32);
    this.url = new URL(url);
    this.http = {
      headers: {'user-agent': 'sofa-api'},
      signal: () => AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Another server must not get a code, a token or a secret
      [oauth.customFetch]: (address: string, init: RequestInit) =>
        fetch(address, {...init, redirect: 'error'}),
      // Only in tests, as a project only takes an `https` URL
      [oauth.allowInsecureRequests]: this.url.protocol === 'http:',
    };
  }

  startSignIn(redirectUri: string, state: string): Promise<SignIn> {
    return withLoginErrors(async () => {
      const {resource, server} = await this.discover();
      const client = await this.register(server, redirectUri);
      const verifier = oauth.generateRandomCodeVerifier();
      const url = new URL(server.authorization_endpoint ?? '');
      // The browser opens it, so it must not be a script or a file either
      if (url.protocol !== 'https:' && url.protocol !== this.url.protocol) {
        throw new LoginUnavailableError('The page to sign in does not use https');
      }
      const params = {
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state,
        code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        resource,
      };
      for (const [name, value] of Object.entries(params)) {
        url.searchParams.set(name, value);
      }

      return {
        url: url.href,
        finish: answer =>
          withLoginErrors(async () => {
            const response = await oauth.authorizationCodeGrantRequest(
              server,
              client,
              authentication(client),
              // Also checks that the answer is not of another server, if this one says who it is
              oauth.validateAuthResponse(server, client, answer, state),
              redirectUri,
              verifier,
              {...this.http, additionalParameters: {resource}},
            );
            const tokens = await oauth.processAuthorizationCodeResponse(server, client, response);
            const data = ServiceDataSchema.parse({resource, server, client});
            return {secrets: toSecrets(tokens, data, /* oldRefreshToken= */ null), account: null};
          }),
      };
    });
  }

  refresh({refreshToken, serviceData}: RenewableSecrets): Promise<LoginSecrets> {
    return withLoginErrors(async () => {
      const data = ServiceDataSchema.parse(serviceData);
      const {resource, server, client} = data;
      const response = await oauth.refreshTokenGrantRequest(
        server,
        client,
        authentication(client),
        refreshToken,
        {...this.http, additionalParameters: {resource}},
      );
      const tokens = await oauth.processRefreshTokenResponse(server, client, response);
      return toSecrets(tokens, data, refreshToken);
    });
  }

  /** Ends the login if the server has an address for that. */
  end({accessToken, refreshToken, serviceData}: LoginSecrets): Promise<void> {
    return withLoginErrors(async () => {
      const {server, client} = ServiceDataSchema.parse(serviceData);
      if (server.revocation_endpoint === undefined) {
        return;
      }
      const response = await oauth.revocationRequest(
        server,
        client,
        authentication(client),
        refreshToken ?? accessToken,
        this.http,
      );
      await oauth.processRevocationResponse(response);
    });
  }

  /** Finds out where users sign in to the MCP server. */
  private async discover(): Promise<{resource: string; server: oauth.AuthorizationServer}> {
    const {resource, authorization_servers: issuers} = await oauth.processResourceDiscoveryResponse(
      this.url,
      await oauth.resourceDiscoveryRequest(this.url, this.http),
    );
    const issuer = new URL(issuers?.[0] ?? '');
    const server = await oauth.processDiscoveryResponse(
      issuer,
      await oauth.discoveryRequest(issuer, {...this.http, algorithm: 'oauth2'}),
    );
    if (!server.code_challenge_methods_supported?.includes('S256')) {
      throw new LoginUnavailableError('The server does not support PKCE with S256');
    }
    return {resource, server};
  }

  /** Registers a client for one login, which has a secret if it needs one. */
  private async register(
    server: oauth.AuthorizationServer,
    redirectUri: string,
  ): Promise<RegisteredClient> {
    // The default of RFC 8414
    const supported = server.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const authMethod = AUTH_METHODS.find(method => supported.includes(method));
    if (!authMethod) {
      throw new LoginUnavailableError('The server supports no way for Sofa to say who it is');
    }
    const response = await oauth.dynamicClientRegistrationRequest(
      server,
      {
        // Always the same, as servers can show the clients with one name as one app
        client_name: 'Sofa',
        application_type: 'web',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
      },
      this.http,
    );
    return ClientSchema.parse({
      token_endpoint_auth_method: authMethod,
      ...(await oauth.processDynamicClientRegistrationResponse(response)),
    });
  }
}

/** Returns what proves to a server that a request is from this client. */
function authentication(client: RegisteredClient): oauth.ClientAuth {
  switch (client.token_endpoint_auth_method) {
    case 'client_secret_basic':
      return oauth.ClientSecretBasic(client.client_secret);
    case 'client_secret_post':
      return oauth.ClientSecretPost(client.client_secret);
    case 'none':
      return oauth.None();
  }
}

/** Returns a login with new tokens, which keeps the old refresh token if there is no new one. */
function toSecrets(
  {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: expiresInSec,
  }: oauth.TokenEndpointResponse,
  serviceData: ServiceData,
  oldRefreshToken: string | null,
): LoginSecrets {
  // An error about a header would show it
  if (!/^[\x21-\x7e]+$/.test(accessToken)) {
    throw new LoginUnavailableError('The access token is not printable ASCII');
  }
  return {
    accessToken,
    refreshToken: refreshToken ?? oldRefreshToken,
    expiresAt:
      expiresInSec === undefined ? null : new Date(Date.now() + expiresInSec * 1000).toISOString(),
    serviceData,
  };
}

/** Runs a task, and throws the errors of `LoginService` for all that can go wrong with its requests. */
async function withLoginErrors<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof LoginUnavailableError) {
      throw error;
    }
    const oauthError = await readErrorCode(error);
    if (oauthError !== null && FINAL_ERRORS.includes(oauthError)) {
      throw new LoginRefusedError(`The server answered ${oauthError}`);
    }
    // Nothing else of the error, which can have a URL, a token or an answer
    const {errorName, errorCode} = describeError(error);
    throw new LoginUnavailableError(`No valid answer from the server (${errorCode ?? errorName})`);
  }
}

/** Returns the error of OAuth that a server answered with, or null if it is another error. */
async function readErrorCode(error: unknown): Promise<string | null> {
  if (error instanceof oauth.AuthorizationResponseError) {
    return error.error;
  }
  const isAnswer =
    error instanceof oauth.ResponseBodyError ||
    error instanceof oauth.WWWAuthenticateChallengeError;
  // A server that is down or busy can refuse for now
  if (!isAnswer || error.status >= 500 || error.status === 429) {
    return null;
  }
  // The library does not read the body next to a challenge, which is usual for an unknown client
  const body: unknown =
    error instanceof oauth.ResponseBodyError
      ? error.cause
      : await error.response.json().catch(() => null);
  return ServerErrorSchema.safeParse(body).data?.error ?? null;
}
