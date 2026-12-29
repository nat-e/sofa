import type {ErrorEnvelope, ValidationDetail} from '@sofa/contract';
import {Hono} from 'hono';
import {DatabaseUnavailableError} from './database.ts';
import {log} from './log.ts';
import type {ToolsError} from './metorial-tools.ts';
import type {WorkspaceRefusalCode} from './refusal.ts';

/** The codes of the API's errors. */
export type ApiErrorCode =
  | ToolsError['code']
  | WorkspaceRefusalCode
  | 'CLI_UPGRADE_REQUIRED'
  | 'DATABASE_UNAVAILABLE'
  | 'FORBIDDEN'
  | 'GITHUB_API_ERROR'
  | 'GITHUB_NOT_CONFIGURED'
  | 'INTERNAL_ERROR'
  | 'METORIAL_NOT_CONFIGURED'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'PREVIEW_NOT_CONFIGURED'
  | 'PROJECT_ALREADY_EXISTS'
  | 'PROJECT_HAS_WORKSPACES'
  | 'PROJECT_NOT_PREPARABLE'
  | 'PROJECT_PREPARING'
  | 'REQUEST_TIMEOUT'
  | 'SECRET_UNREADABLE'
  | 'TOOLS_NOT_CONFIGURED'
  | 'UNAUTHORIZED'
  | 'USER_REQUIRED'
  | 'VALIDATION_ERROR'
  | 'WEBHOOK_NOT_CONFIGURED'
  | 'WORKSPACE_UNREACHABLE';

interface ErrorFields {
  /** The oldest CLI version that would be accepted. */
  minVersion?: string;
  /** The invalid fields of the request. */
  details?: ValidationDetail[];
}

/** Returns the body of an error response. */
export function errorEnvelope(
  code: ApiErrorCode,
  message: string,
  fields: ErrorFields = {},
): ErrorEnvelope {
  return {error: {code, message, ...fields}};
}

interface AppOptions {
  /** The paths, such as frequent probes, whose requests are only logged when they fail. */
  quietPaths?: ReadonlyArray<string | RegExp>;
}

/**
 * Returns an app without routes for the listener named `listener`. It logs requests, and answers
 * unknown paths and errors with an `ErrorEnvelope`.
 */
export function createApp(listener: string, {quietPaths = []}: AppOptions = {}): Hono {
  const app = new Hono();

  app.use(async (c, next) => {
    const startedAt = performance.now();
    await next();
    const {path} = c.req;
    const isQuiet = quietPaths.some(quiet =>
      typeof quiet === 'string' ? quiet === path : quiet.test(path),
    );
    if (c.res.status < 400 && isQuiet) {
      return;
    }
    log.info('Request', {
      listener,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    });
  });

  app.notFound(c => c.json(errorEnvelope('NOT_FOUND', 'Not found'), 404));

  app.onError((error, c) => {
    log.error('Request failed', {listener, method: c.req.method, path: c.req.path, error});
    if (error instanceof DatabaseUnavailableError) {
      return c.json(errorEnvelope('DATABASE_UNAVAILABLE', 'The database is unavailable'), 503);
    }
    return c.json(errorEnvelope('INTERNAL_ERROR', 'Internal error'), 500);
  });

  return app;
}
