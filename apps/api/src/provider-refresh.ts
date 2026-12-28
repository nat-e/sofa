import type {ProviderId} from '@sofa/contract';
import {
  ANTHROPIC_CLIENT_ID,
  accessTokenExpiry,
  GOOGLE_CLIENT,
  OPENAI_DIRECT_SCOPE,
  OPENAI_RESOURCE,
  TOKEN_URLS,
} from '@sofa/contract/oauth';
import {z} from 'zod';
import {describeError} from './log.ts';

const REQUEST_TIMEOUT_MS = 15_000;

/** The secrets of a login, as `ProviderToken` has them. */
export const StoredProviderCredentialSchema = z.object({
  access: z.string(),
  /** The refresh token alone, without the projects of `google`. */
  refresh: z.string(),
  /** The client that `openai` issued for this login. */
  clientId: z.string().optional(),
  /** The rights that `openai` gave. */
  scopes: z.array(z.string()).optional(),
  /** The projects of `google`, always as `<projectId>|<managedProjectId>`. */
  projectSegments: z.string().optional(),
});
/** The secrets of a login, and what a refresh or a pod needs with them. */
export type StoredProviderCredential = z.infer<typeof StoredProviderCredentialSchema>;

/** The codes that make a 403 a refusal of the login, and not of the request by a firewall. */
const REFUSAL_CODES: readonly string[] = [
  'invalid_grant',
  'invalid_token',
  'unauthorized_client',
  'invalid_client',
  'access_denied',
  'refresh_token_reused',
  'refresh_token_expired',
  'refresh_token_revoked',
];

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  /** The new refresh token, missing if the old one stays valid, as with `google`. */
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  /** The rights of the new token, missing if they have not changed. */
  scope: z.string().optional(),
});

/** A code in an error, only if it cannot be a part of a token. */
const ErrorCodeSchema = z.string().regex(/^[a-z_]{1,40}$/);

/** The errors of OAuth, and those of the APIs of `anthropic` and `openai`. */
const ErrorResponseSchema = z.object({
  error: z.union([
    ErrorCodeSchema,
    z.object({code: ErrorCodeSchema}).transform(({code}) => code),
    z.object({type: ErrorCodeSchema}).transform(({type}) => type),
  ]),
});

/** The result of asking a provider for a new access token. The reasons never have a secret. */
export type RefreshOutcome =
  | {status: 'refreshed'; credential: StoredProviderCredential; expiresAt: Date}
  /** The login no longer works, until the user signs in again. */
  | {status: 'refused'; reason: string}
  /** Another try can succeed. */
  | {status: 'failed'; reason: string};

/**
 * Asks a provider for a new access token. Never rejects, and cannot be stopped: once the provider has
 * replaced the refresh token, only the outcome has the new one.
 */
export async function refreshCredential(
  provider: ProviderId,
  credential: StoredProviderCredential,
): Promise<RefreshOutcome> {
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch(TOKEN_URLS[provider], {
      method: 'POST',
      ...refreshRequest(provider, credential),
      // Another server must not get the refresh token
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    answer = parseJson(await response.text());
  } catch (error) {
    // Without the error's message, which nothing guarantees to have no secret
    const {errorName, errorCode} = describeError(error);
    return {status: 'failed', reason: `No answer (${errorCode ?? errorName})`};
  }

  if (!response.ok) {
    const code = ErrorResponseSchema.safeParse(answer).data?.error;
    const {status} = response;
    const isRefusal =
      status === 400 ||
      status === 401 ||
      (status === 403 && code !== undefined && REFUSAL_CODES.includes(code));
    return {
      status: isRefusal ? 'refused' : 'failed',
      reason: `HTTP ${status}${code === undefined ? '' : `, ${code}`}`,
    };
  }

  const tokens = TokenResponseSchema.safeParse(answer).data;
  if (!tokens) {
    return {status: 'failed', reason: 'An answer without valid tokens'};
  }
  const scopes = tokens.scope?.split(/\s+/).filter(scope => scope !== '') ?? credential.scopes;
  if (provider === 'openai' && !scopes?.includes(OPENAI_DIRECT_SCOPE)) {
    return {status: 'failed', reason: `An answer without the scope ${OPENAI_DIRECT_SCOPE}`};
  }
  return {
    status: 'refreshed',
    credential: {
      ...credential,
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? credential.refresh,
      ...(provider === 'openai' ? {scopes} : {}),
    },
    expiresAt: accessTokenExpiry(tokens.expires_in),
  };
}

/** Returns the body that a provider expects, with the headers for it. */
function refreshRequest(
  provider: ProviderId,
  {refresh, clientId = ''}: StoredProviderCredential,
): {headers: Record<string, string>; body: string | URLSearchParams} {
  const accept = 'application/json';
  const grant = {grant_type: 'refresh_token', refresh_token: refresh};
  switch (provider) {
    case 'anthropic':
      return {
        headers: {'accept': accept, 'content-type': 'application/json'},
        body: JSON.stringify({...grant, client_id: ANTHROPIC_CLIENT_ID}),
      };
    // `fetch` sets the content type of a form
    case 'openai':
      return {
        headers: {accept},
        body: new URLSearchParams({...grant, client_id: clientId, resource: OPENAI_RESOURCE}),
      };
    case 'google': {
      const {id, secret} = GOOGLE_CLIENT;
      return {
        headers: {accept},
        body: new URLSearchParams({...grant, client_id: id, client_secret: secret}),
      };
    }
  }
}

/** Returns the value of a text, or undefined if it is not JSON: an error could quote a token. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
