import type {ErrorEnvelope} from '@sofa/contract';
import {Hono} from 'hono';
import {defineMiddleware} from 'hono/handler';
import {DatabaseUnavailableError} from './database.ts';
import {log} from './log.ts';

type ApiErrorCode =
  'CLI_UPGRADE_REQUIRED' | 'DATABASE_UNAVAILABLE' | 'INTERNAL_ERROR' | 'NOT_FOUND';

/** Returns the body of an error response. */
export function errorEnvelope(
  code: ApiErrorCode,
  message: string,
  details: {minVersion?: string} = {},
): ErrorEnvelope {
  return {error: {code, message, ...details}};
}

/** Returns an app without routes, whose unknown paths and errors answer with an `ErrorEnvelope`. */
export function createApp(): Hono {
  const app = new Hono();

  app.notFound(c => c.json(errorEnvelope('NOT_FOUND', 'Not found'), 404));

  app.onError((error, c) => {
    log.error('Request failed', {method: c.req.method, path: c.req.path, error});
    if (error instanceof DatabaseUnavailableError) {
      return c.json(errorEnvelope('DATABASE_UNAVAILABLE', 'The database is unavailable'), 503);
    }
    return c.json(errorEnvelope('INTERNAL_ERROR', 'Internal error'), 500);
  });

  return app;
}

/** Returns a middleware that logs each request, with the name of the listener that got it. */
export function logRequests(listener: string) {
  return defineMiddleware(async (c, next) => {
    const startedAt = performance.now();
    await next();
    log.info('Request', {
      listener,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    });
  });
}
