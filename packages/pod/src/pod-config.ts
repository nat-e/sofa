import {setTimeout as sleep} from 'node:timers/promises';
import {ErrorEnvelopeSchema} from '@sofa/contract';
import type {z} from 'zod';
import {fetchAsWorkspace} from './agent.ts';
import {parseJson} from './protocol.ts';

interface FetchOptions {
  apiUrl: string;
  /** The token of the workspace or prepare. */
  token: string;
  /** The signal to stop, whose reason is then thrown. */
  signal?: AbortSignal;
  /** The time after which no other try begins. */
  timeoutMs?: number;
  /** The time to wait after a failure. */
  retryMs?: number;
}

/**
 * Returns the config of this pod, which `schema` describes. The control plane can be restarting, so it
 * tries again whatever fails.
 *
 * @throws {Error} If there is none in time. Never has any part of an invalid answer, which can have
 *     secrets.
 */
export async function fetchPodConfig<Schema extends z.ZodType>(
  schema: Schema,
  {apiUrl, token, signal, timeoutMs = 120_000, retryMs = 1_000}: FetchOptions,
): Promise<z.infer<Schema>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await requestConfig(schema, apiUrl, token, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (Date.now() > deadline) {
        throw new Error('The control plane gave no config in time', {cause: error});
      }
    }
    // The next try fails at once if the signal ends this
    await sleep(retryMs, undefined, {signal}).catch(() => undefined);
  }
}

async function requestConfig<Schema extends z.ZodType>(
  schema: Schema,
  apiUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<z.infer<Schema>> {
  const response = await fetchAsWorkspace(`${apiUrl}/internal/config`, token, {
    method: 'GET',
    signal,
  });
  const answer = parseJson(await response.text());
  if (!response.ok) {
    const message = ErrorEnvelopeSchema.safeParse(answer).data?.error.message;
    throw new Error(message ?? `The control plane answered HTTP ${response.status}`);
  }
  const config = schema.safeParse(answer);
  if (!config.success) {
    throw new Error('The control plane answered without a valid config');
  }
  return config.data;
}

/**
 * Adds variables to those of this process, which its commands inherit, but keeps those that it has. Then
 * removes the one with its token, so that no command gets that, nor a secret with the same name.
 */
export function prepareEnvironment(variables: Record<string, string>, tokenName: string): void {
  const {env} = process;
  Object.assign(env, {...variables, ...env});
  delete env[tokenName];
}
