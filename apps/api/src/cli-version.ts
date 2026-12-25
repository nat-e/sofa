import {API_VERSION_HEADER, MIN_CLI_VERSION} from '@sofa/contract';
import {defineMiddleware} from 'hono/handler';
import {errorEnvelope} from './app.ts';

/** Returns whether `version` is a plain `major.minor.patch` that is at least `minimum`. */
export function isSupportedVersion(version: string, minimum: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return false;
  }

  const minimumParts = minimum.split('.').map(part => Number(part));
  const parts = version.split('.').map(part => Number(part));
  for (const [index, part] of parts.entries()) {
    const minimumPart = minimumParts[index] ?? 0;
    if (part !== minimumPart) {
      return part > minimumPart;
    }
  }
  return true;
}

/** Rejects requests that do not come from a recent enough CLI with `426 Upgrade Required`. */
export const requireSupportedCli = defineMiddleware(async (c, next) => {
  if (!isSupportedVersion(c.req.header(API_VERSION_HEADER) ?? '', MIN_CLI_VERSION)) {
    const message = `sofa CLI >= ${MIN_CLI_VERSION} required`;
    return c.json(
      errorEnvelope('CLI_UPGRADE_REQUIRED', message, {minVersion: MIN_CLI_VERSION}),
      426,
    );
  }
  return next();
});
