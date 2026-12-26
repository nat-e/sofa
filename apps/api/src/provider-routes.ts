import {
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  type UpsertProviderCredentialsRequest,
  UpsertProviderCredentialsRequestSchema,
  type ValidationDetail,
} from '@sofa/contract';
import {OPENAI_DIRECT_SCOPE} from '@sofa/contract/oauth';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {StoredProviderCredential} from './provider-crypto.ts';
import type {ProviderTokenManager} from './provider-tokens.ts';
import {invalidBody, readBody} from './request-body.ts';

/** The start of what the extension for `google` stores in place of a token that it gave away. */
const TOMBSTONE_PREFIX = 'claustrum-tombstone:v1:';

/** Returns the routes that list, store and delete the logins of the model subscriptions. */
export function createProviderRoutes(providerTokens: ProviderTokenManager | null): Hono {
  const app = new Hono();
  if (!providerTokens) {
    app.all('*', c => providerTokensNotConfigured(c));
    return app;
  }

  app.get('/', async c => {
    const list: ProviderListResponse = {providers: await providerTokens.listStatuses()};
    return c.json(list);
  });

  app.put('/:provider', async c => {
    const provider = ProviderIdSchema.safeParse(c.req.param('provider')).data;
    if (!provider) {
      return unknownProvider(c);
    }
    const body = await readBody(c, UpsertProviderCredentialsRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid credentials', body.errors);
    }
    const credential = toStoredCredential(provider, body.value);
    if (!credential.ok) {
      return invalidBody(c, 'Invalid credentials', [credential.error]);
    }
    const expiresAt = new Date(body.value.expiresAt);
    return c.json(await providerTokens.save(provider, credential.value, expiresAt));
  });

  app.delete('/:provider', async c => {
    const provider = ProviderIdSchema.safeParse(c.req.param('provider')).data;
    if (!provider) {
      return unknownProvider(c);
    }
    const status = await providerTokens.remove(provider);
    return status
      ? c.json(status)
      : c.json(errorEnvelope('NOT_FOUND', `There is no login for ${provider}`), 404);
  });

  return app;
}

/** Answers a request for logins that the API cannot store, as it has no key to encrypt them. */
export function providerTokensNotConfigured(c: Context) {
  const message = 'Sofa has no key for provider logins (SOFA_TOKEN_ENCRYPTION_KEY)';
  return c.json(errorEnvelope('PROVIDER_TOKENS_NOT_CONFIGURED', message), 503);
}

function unknownProvider(c: Context) {
  const message = `Must be one of ${ProviderIdSchema.options.join(', ')}`;
  return invalidBody(c, 'Unknown provider', [{path: 'provider', message}]);
}

type CredentialResult =
  {ok: true; value: StoredProviderCredential} | {ok: false; error: ValidationDetail};

/** Returns the parts of a login to store, or what its provider's rules do not allow. */
function toStoredCredential(
  provider: ProviderId,
  {access, refresh, expiresAt, clientId, scopes, projectSegments}: UpsertProviderCredentialsRequest,
): CredentialResult {
  if (Date.parse(expiresAt) <= Date.now()) {
    return refuse('expiresAt', 'Must be in the future');
  }
  // Pods get the one, and never the other
  if (access === refresh) {
    return refuse('access', 'Must not be the refresh token');
  }

  switch (provider) {
    case 'anthropic':
      return {ok: true, value: {access, refresh}};
    case 'openai':
      if (clientId === undefined) {
        return refuse('clientId', 'Required for openai');
      }
      if (!scopes?.includes(OPENAI_DIRECT_SCOPE)) {
        return refuse('scopes', `Must include ${OPENAI_DIRECT_SCOPE}`);
      }
      return {ok: true, value: {access, refresh, clientId, scopes}};
    case 'google': {
      // The extension for Pi packs its projects into the refresh token
      const [bareRefresh = '', ...embeddedSegments] = refresh.split('|');
      if (bareRefresh === '' || refresh.startsWith(TOMBSTONE_PREFIX)) {
        return refuse('refresh', 'Must have a refresh token');
      }
      const segments = projectSegments || embeddedSegments.join('|');
      if (segments === '') {
        return {ok: true, value: {access, refresh: bareRefresh}};
      }
      const [projectId, managedProjectId = projectId, ...others] = segments.split('|');
      if (!projectId || !managedProjectId || others.length > 0) {
        return refuse('projectSegments', 'Must be one or two project IDs, separated by |');
      }
      // Without the second one, each pod would ask Google for it
      const value = {access, refresh: bareRefresh};
      return {ok: true, value: {...value, projectSegments: `${projectId}|${managedProjectId}`}};
    }
  }
}

function refuse(path: string, message: string): CredentialResult {
  return {ok: false, error: {path, message}};
}
