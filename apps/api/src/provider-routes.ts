import {
  ProviderIdSchema,
  type ProviderListResponse,
  UpsertProviderCredentialsRequestSchema,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import {InvalidProviderCredentialError, type ProviderTokenManager} from './provider-tokens.ts';
import {invalidBody, readBody} from './request-body.ts';

/** Returns the routes that list, store and delete the logins of the model subscriptions. */
export function createProviderRoutes(providerTokens: ProviderTokenManager | null): Hono {
  const app = new Hono();
  if (!providerTokens) {
    app.all('*', c => {
      const message = 'Sofa has no key for provider logins (SOFA_TOKEN_ENCRYPTION_KEY)';
      return c.json(errorEnvelope('PROVIDER_TOKENS_NOT_CONFIGURED', message), 503);
    });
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
    try {
      return c.json(await providerTokens.save(provider, body.value));
    } catch (error) {
      if (error instanceof InvalidProviderCredentialError) {
        return invalidBody(c, 'Invalid credentials', [error.detail]);
      }
      throw error;
    }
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

function unknownProvider(c: Context) {
  const message = `Must be one of ${ProviderIdSchema.options.join(', ')}`;
  return invalidBody(c, 'Unknown provider', [{path: 'provider', message}]);
}
