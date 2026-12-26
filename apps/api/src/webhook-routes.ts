import {createHmac, timingSafeEqual} from 'node:crypto';
import type {IngestEventResponse} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
import {normalizeMetorialEvent} from './event-normalizer.ts';
import type {EventRouter} from './event-router.ts';
import {log} from './log.ts';

const MAX_WEBHOOK_BODY_BYTES = 1_048_576;

/** The time that the whole body can take, so that a slow sender does not keep its connection. */
const WEBHOOK_BODY_TIMEOUT_MS = 10_000;

/** The oldest a signature can be, or the furthest in the future, so that nobody can use it again later. */
const MAX_SIGNATURE_AGE_SECONDS = 300;

/** The most signatures of a webhook. It has two while Metorial replaces the secret. */
const MAX_SIGNATURES = 8;

/**
 * Returns the secret in `SOFA_METORIAL_WEBHOOK_SECRET`, or null without one. With it and a GitHub App,
 * `SOFA_GITHUB_APP_SLUG` must be there too: without the name of its bot, Sofa would react to itself.
 *
 * @throws {Error} If a variable is missing or not valid. The message never contains the secret.
 */
export function parseWebhookSecret(env: NodeJS.ProcessEnv): string | null {
  const secret = env.SOFA_METORIAL_WEBHOOK_SECRET;
  if (secret === undefined) {
    return null;
  }
  if (!/^[!-~]+$/.test(secret)) {
    throw new Error(
      'Invalid SOFA_METORIAL_WEBHOOK_SECRET: it must be printable ASCII without spaces',
    );
  }
  if (env.SOFA_GITHUB_APP_ID && !env.SOFA_GITHUB_APP_SLUG) {
    throw new Error('SOFA_METORIAL_WEBHOOK_SECRET and the GitHub App need SOFA_GITHUB_APP_SLUG');
  }
  return secret;
}

interface WebhookRoutesOptions {
  /** The secret that Metorial signs with. Without it, all webhooks are refused. */
  secret: string | null;
  events: EventRouter;
}

/**
 * Returns the route that takes the events of GitHub, Linear and Sentry from Metorial. Anyone on the
 * internet can call it, so it does nothing with a body before its signature is checked, and never logs
 * one.
 */
export function createWebhookRoutes({secret, events}: WebhookRoutesOptions): Hono {
  const app = new Hono();

  app.post('/metorial', async c => {
    if (secret === null) {
      return refuse(c, 503, 'WEBHOOK_NOT_CONFIGURED', 'Sofa has no Metorial webhook secret');
    }
    const read = await readRawBody(c.req.raw);
    if (!read.ok) {
      // The server then drops the rest of the body for a moment, so that the sender can read this
      return read.problem === 'too_large'
        ? refuse(c, 413, 'PAYLOAD_TOO_LARGE', 'The body is larger than 1 MiB')
        : refuse(c, 408, 'REQUEST_TIMEOUT', 'The body did not arrive in time');
    }
    if (!isSigned(read.body, c.req.header('metorial-signature') ?? '', secret)) {
      return refuse(c, 401, 'UNAUTHORIZED', 'Invalid signature');
    }

    if (c.req.header('metorial-event-type') === 'ping') {
      return ignore(c, 'ping');
    }
    const body = parseObject(read.body);
    if (!body) {
      return refuse(c, 400, 'VALIDATION_ERROR', 'The body must be a JSON object');
    }
    if ('type' in body && body.type === 'ping') {
      return ignore(c, 'ping');
    }
    const eventId = c.req.header('metorial-event-id') ?? '';
    if (!/^[^\s\p{Cc}]{1,200}$/u.test(eventId)) {
      return refuse(c, 400, 'VALIDATION_ERROR', 'Invalid metorial-event-id');
    }

    const normalized = normalizeMetorialEvent(eventId, body);
    if (!normalized.ok) {
      const reason = normalized.ignoredReason;
      log.info('Event', {eventId: `metorial:${eventId}`, outcome: 'ignored', reason});
      return ignore(c, reason);
    }
    return c.json(await events.handle(normalized.event));
  });

  return app;
}

function refuse(
  c: Context,
  status: 400 | 401 | 408 | 413 | 503,
  code: ApiErrorCode,
  message: string,
) {
  return c.json(errorEnvelope(code, message), status);
}

/** Answers a webhook that needs nothing else. An error would make Metorial send it again. */
function ignore(c: Context, reason: string) {
  return c.json({
    ok: true,
    outcome: 'ignored',
    workspaceId: null,
    ruleId: null,
    reason,
  } satisfies IngestEventResponse);
}

type RawBody = {ok: true; body: Buffer} | {ok: false; problem: 'too_large' | 'timeout'};

/** Reads the bytes of a body, but gives up on one that is too large or too slow. */
async function readRawBody({headers, body}: Request): Promise<RawBody> {
  const declaredLength = headers.get('content-length') ?? '';
  if (/^\d+$/.test(declaredLength) && Number(declaredLength) > MAX_WEBHOOK_BODY_BYTES) {
    return {ok: false, problem: 'too_large'};
  }
  if (!body) {
    return {ok: true, body: Buffer.alloc(0)};
  }

  const reader = body.getReader();
  const timeout = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => {
    timeout.resolve('timeout');
  }, WEBHOOK_BODY_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await Promise.race([reader.read(), timeout.promise]);
      if (result === 'timeout') {
        await reader.cancel();
        return {ok: false, problem: 'timeout'};
      }
      if (result.done) {
        return {ok: true, body: Buffer.concat(chunks)};
      }
      size += result.value.length;
      if (size > MAX_WEBHOOK_BODY_BYTES) {
        await reader.cancel();
        return {ok: false, problem: 'too_large'};
      }
      chunks.push(result.value);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns whether Metorial signed a body with the secret in the last 5 minutes. The header is
 * `t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<body>` and can repeat.
 */
function isSigned(body: Buffer, header: string, secret: string): boolean {
  const fields = header.split(',').map(field => {
    const [, name, value] = /^([^=]*)=(.*)$/.exec(field.trim()) ?? [];
    return {name, value: value ?? ''};
  });
  const valuesOf = (key: string) => fields.filter(({name}) => name === key).map(({value}) => value);

  const [time = '', ...otherTimes] = valuesOf('t');
  const signatures = valuesOf('v1');
  if (otherTimes.length > 0 || !/^\d{1,12}$/.test(time) || signatures.length > MAX_SIGNATURES) {
    return false;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > MAX_SIGNATURE_AGE_SECONDS) {
    return false;
  }

  const expected = createHmac('sha256', secret).update(`${time}.`).update(body).digest();
  return signatures
    .filter(signature => /^[0-9a-f]{64}$/i.test(signature))
    .some(signature => timingSafeEqual(Buffer.from(signature, 'hex'), expected));
}

/** Returns the JSON object that a body is, or null if it is anything else. */
function parseObject(body: Buffer): object | null {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    // The error quotes the body, which must not be logged
    return null;
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : null;
}
