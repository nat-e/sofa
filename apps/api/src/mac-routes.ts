import {
  BuildIdSchema,
  type BuildLogAnswer,
  BuildLogPartSchema,
  BuildResultSchema,
  MacCpuSchema,
  validationDetails,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {z} from 'zod';
import {errorEnvelope} from './app.ts';
import type {BuildManager} from './build-manager.ts';
import {invalidBody, readBody} from './request-body.ts';

const NextQuerySchema = z.object({
  cpu: MacCpuSchema,
  /** The seconds to wait for a build. */
  wait: z.coerce.number().int().min(0).max(25).default(0),
});

/** Returns the routes for `sofa-mac`, which asks for builds and says how they go. */
export function createMacRoutes(builds: BuildManager): Hono {
  const app = new Hono();

  app.get('/next', async c => {
    const query = NextQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      return invalidBody(c, 'Invalid request for a build', validationDetails(query.error));
    }
    const {cpu, wait} = query.data;
    const next = await builds.nextBuild(cpu, wait * 1_000, c.req.raw.signal);
    if (builds.isClosed) {
      c.header('Connection', 'close');
    }
    return next ? c.json(next) : c.body(null, 204);
  });

  app.get('/keep', async c => c.json(await builds.listKept()));

  app.get('/builds/:id/source', async c => {
    const id = parseBuildId(c);
    const source = id === null ? null : await builds.openSource(id);
    if (!source) {
      return buildNotFound(c);
    }
    return c.body(toStream(source), 200, {'Content-Type': 'application/gzip'});
  });

  app.post('/builds/:id/log', async c => {
    const id = parseBuildId(c);
    if (id === null) {
      return buildNotFound(c);
    }
    const body = await readBody(c, BuildLogPartSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid log', body.errors);
    }
    const isRunning = await builds.appendLog(id, body.value);
    return c.json({cancelled: !isRunning} satisfies BuildLogAnswer);
  });

  app.post('/builds/:id/result', async c => {
    const id = parseBuildId(c);
    if (id === null) {
      return buildNotFound(c);
    }
    const body = await readBody(c, BuildResultSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid result', body.errors);
    }
    await builds.finish(id, body.value);
    return c.json({ok: true});
  });

  return app;
}

function parseBuildId(c: Context): string | null {
  return BuildIdSchema.safeParse(c.req.param('id')).data ?? null;
}

function buildNotFound(c: Context) {
  return c.json(errorEnvelope('NOT_FOUND', 'No such build is in line'), 404);
}

/** Returns the body of an answer that breaks off if `source` fails, so that the Mac can tell. */
function toStream(
  source: AsyncIterable<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const chunks = source[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) {
        controller.close();
      } else {
        controller.enqueue(chunk.value);
      }
    },
    async cancel() {
      await chunks.return?.();
    },
  });
}
