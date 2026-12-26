import {type ValidationDetail, validationDetails} from '@sofa/contract';
import type {Context} from 'hono';
import type {z} from 'zod';
import {errorEnvelope} from './app.ts';

type Body<T> = {ok: true; value: T} | {ok: false; errors: ValidationDetail[]};

interface ReadOptions {
  /** The value that an empty body stands for. Without it, an empty body is malformed. */
  emptyValue?: unknown;
}

/** Reads the JSON that `schema` describes from a request's body, or everything wrong with it. */
export async function readBody<Schema extends z.ZodType>(
  c: Context,
  schema: Schema,
  {emptyValue}: ReadOptions = {},
): Promise<Body<z.infer<Schema>>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text.trim() === '' && emptyValue !== undefined ? emptyValue : JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {ok: false, errors: [{path: '', message: 'Malformed JSON'}]};
  }

  const result = schema.safeParse(body);
  return result.success
    ? {ok: true, value: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/** Answers a request that has invalid fields. */
export function invalidBody(c: Context, message: string, details: ValidationDetail[]) {
  return c.json(errorEnvelope('VALIDATION_ERROR', message, {details}), 400);
}
