import {
  BuildIdSchema,
  GitCredentialRequestSchema,
  PodCommandResultSchema,
  type WorkspaceMessageListResponse,
  WorkspaceReportSchema,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {defineMiddleware} from 'hono/handler';
import {createApp, errorEnvelope} from './app.ts';
import type {BuildManager} from './build-manager.ts';
import type {Database} from './database.ts';
import {
  GitHubApiError,
  type GitHubApp,
  type GitHubCaller,
  InvalidRepoPathError,
  RepoForbiddenError,
} from './github.ts';
import {log} from './log.ts';
import {type Outpost, type ToolsRefusalCode, ToolsRefusalError} from './outpost.ts';
import type {PodCommandCoordinator} from './pod-commands.ts';
import {findPrepareConfig, findWorkspaceConfig} from './pod-config.ts';
import {type AuthenticatedPrepare, authenticatePrepare} from './prepare-store.ts';
import {SecretUnreadableError} from './project-secrets.ts';
import type {ProviderTokenManager} from './provider-tokens.ts';
import {invalidBody, readBody} from './request-body.ts';
import {
  type AuthenticatedWorkspace,
  ackMessage,
  authenticateWorkspace,
  listPendingMessages,
  type OnWorkspaceWaiting,
  recordReport,
} from './workspace-store.ts';

interface WorkspaceEnv {
  Variables: {
    /** The workspace whose pod sent the request. */
    workspace: AuthenticatedWorkspace;
  };
}

/** The workspace or the prepare whose pod sent a request. */
type AuthenticatedPod =
  | {kind: 'workspace'; workspace: AuthenticatedWorkspace}
  | {kind: 'prepare'; prepare: AuthenticatedPrepare};

/** The HTTP status of each refusal of a request for tools. */
const TOOLS_REFUSAL_STATUS = {
  FORBIDDEN: 403,
  INVALID_TOOLS_URL: 422,
  METORIAL_NOT_CONFIGURED: 503,
  NOT_FOUND: 404,
  TOOLS_NOT_CONFIGURED: 404,
  TOOLS_UNAVAILABLE: 503,
  TOOLS_UPSTREAM_ERROR: 502,
  VALIDATION_ERROR: 400,
} as const satisfies Record<ToolsRefusalCode, number>;

interface InternalAppOptions {
  database: Database;
  /** The manager that takes the source of builds. Without it, the default, there are none. */
  builds?: BuildManager | null;
  /** The app that gives workspaces their GitHub credentials, or null if there is none. */
  github: GitHubApp | null;
  /** The Outpost that gives workspaces the tools of Metorial. There is none by default. */
  outpost?: Outpost | null;
  /** The key that the secrets of projects are encrypted with. */
  encryptionKey: Buffer;
  /** The logins of the model subscriptions. */
  providerTokens: ProviderTokenManager;
  podCommands: PodCommandCoordinator;
  /** The key the gateway connects to pods with. Without it, pods run no SSH server. */
  gatewaySshPublicKey?: string;
  /** The domain that previews are under. Without it, pods do not know their previews' URLs. */
  previewDomain?: string;
  /** Does nothing by default. */
  onWorkspaceWaiting?: OnWorkspaceWaiting;
}

/** Returns the app that only the pods of workspaces and prepares reach, each with its own token. */
export function createInternalApp({
  database,
  builds = null,
  github,
  outpost = null,
  encryptionKey,
  providerTokens,
  podCommands,
  gatewaySshPublicKey,
  previewDomain,
  onWorkspaceWaiting = () => undefined,
}: InternalAppOptions): Hono {
  const routes = new Hono<WorkspaceEnv>();

  // These two come before the check of all other routes, which only workspaces pass
  routes.get('/config', async c => {
    const pod = await authenticatePod(database, c);
    if (!pod) {
      return unauthorized(c);
    }
    try {
      const config =
        pod.kind === 'workspace'
          ? await findWorkspaceConfig(database, pod.workspace, {
              encryptionKey,
              gatewaySshPublicKey,
              previewDomain,
              hasOutpost: outpost !== null,
            })
          : await findPrepareConfig(database, pod.prepare, encryptionKey);
      c.header('Cache-Control', 'no-store');
      return config ? c.json(config) : unauthorized(c);
    } catch (error) {
      if (!(error instanceof SecretUnreadableError)) {
        throw error;
      }
      log.error('No config for a pod', {podKind: pod.kind, reason: error.message});
      return c.json(errorEnvelope('SECRET_UNREADABLE', error.message), 500);
    }
  });

  routes.post('/git-credential', async c => {
    const pod = await authenticatePod(database, c);
    if (!pod) {
      return unauthorized(c);
    }
    const caller = toGitHubCaller(pod);
    if (!github) {
      return c.json(errorEnvelope('GITHUB_NOT_CONFIGURED', 'Sofa has no GitHub App'), 503);
    }
    const body = await readBody(c, GitCredentialRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid credential request', body.errors);
    }

    try {
      return c.json(await github.getCredential(caller, body.value));
    } catch (error) {
      if (error instanceof InvalidRepoPathError) {
        const details = [{path: 'path', message: error.message}];
        return invalidBody(c, 'Invalid credential request', details);
      }
      if (error instanceof RepoForbiddenError) {
        return c.json(errorEnvelope('FORBIDDEN', error.message), 403);
      }
      if (error instanceof GitHubApiError) {
        log.error('No token from GitHub', {callerKind: caller.kind, callerId: caller.id, error});
        return c.json(errorEnvelope('GITHUB_API_ERROR', error.message), 502);
      }
      throw error;
    }
  });

  routes.use(
    defineMiddleware<WorkspaceEnv>(async (c, next) => {
      const token = bearerToken(c);
      const workspace = token === null ? null : await authenticateWorkspace(database, token);
      if (!workspace) {
        return unauthorized(c);
      }
      c.set('workspace', workspace);
      return next();
    }),
  );

  routes.post('/report', async c => {
    const body = await readBody(c, WorkspaceReportSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid report', body.errors);
    }
    const isRecorded = await recordReport(
      database,
      c.get('workspace'),
      body.value,
      onWorkspaceWaiting,
    );
    return isRecorded ? c.json({ok: true}) : unauthorized(c);
  });

  routes.get('/messages', async c => {
    const messages: WorkspaceMessageListResponse = {
      messages: await listPendingMessages(database, c.get('workspace').id),
    };
    return c.json(messages);
  });

  routes.post('/messages/:messageId/ack', async c => {
    const messageId = c.req.param('messageId');
    switch (await ackMessage(database, c.get('workspace'), messageId)) {
      case 'acknowledged':
        return c.json({ok: true});
      case 'revoked':
        return unauthorized(c);
      case 'missing':
        return c.json(errorEnvelope('NOT_FOUND', `Message ${messageId} not found`), 404);
    }
  });

  routes.get('/commands', async c => {
    const workspace = c.get('workspace');
    const command = await podCommands.nextCommand(workspace.id, c.req.raw.signal);
    if (command) {
      return c.json(command);
    }
    if (podCommands.isClosed) {
      c.header('Connection', 'close');
    }
    return c.body(null, 204);
  });

  routes.post('/commands/:id/result', async c => {
    const workspace = c.get('workspace');
    const body = await readBody(c, PodCommandResultSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid command result', body.errors);
    }
    const isSettled = podCommands.settle(workspace.id, c.req.param('id'), body.value);
    return isSettled
      ? c.json({ok: true})
      : c.json(errorEnvelope('NOT_FOUND', 'No such command waits for a result'), 404);
  });

  routes.post('/builds/:id/source', async c => {
    const buildId = BuildIdSchema.safeParse(c.req.param('id')).data;
    const {body} = c.req.raw;
    if (!body) {
      const details = [{path: '', message: 'Must have the files'}];
      return invalidBody(c, 'Invalid source', details);
    }
    const outcome =
      builds && buildId !== undefined
        ? await builds.receiveSource(c.get('workspace').id, buildId, body)
        : 'refused';
    switch (outcome) {
      case 'received':
        return c.json({ok: true});
      case 'too-large':
        return c.json(errorEnvelope('PAYLOAD_TOO_LARGE', 'The files are too large'), 413);
      case 'refused':
        return c.json(errorEnvelope('NOT_FOUND', 'No such build waits for its files'), 404);
    }
  });

  routes.get('/provider-tokens', async c => {
    const answer = await providerTokens.getPodTokens(c.get('workspace').id, {
      knownEtag: c.req.header('if-none-match'),
      wait: c.req.query('wait') === '1',
      signal: c.req.raw.signal,
    });
    if (providerTokens.isClosed) {
      c.header('Connection', 'close');
    }
    c.header('Cache-Control', 'no-store');
    switch (answer.status) {
      case 'tokens':
        c.header('ETag', answer.etag);
        return c.json(answer.tokens);
      case 'unchanged':
        return c.body(null, 304);
      case 'revoked':
        return unauthorized(c);
    }
  });

  routes.on(['GET', 'POST', 'DELETE'], '/mcp', async c => {
    if (!outpost) {
      return c.json(errorEnvelope('METORIAL_NOT_CONFIGURED', 'Sofa has no Metorial Outpost'), 503);
    }
    try {
      return await outpost.handleRequest(c.get('workspace'), c.req.raw);
    } catch (error) {
      if (!(error instanceof ToolsRefusalError)) {
        throw error;
      }
      if (outpost.isClosed) {
        c.header('Connection', 'close');
      }
      return c.json(errorEnvelope(error.code, error.message), TOOLS_REFUSAL_STATUS[error.code]);
    }
  });

  const app = createApp('internal', {
    quietPaths: ['/internal/commands', '/internal/provider-tokens'],
  });
  app.route('/internal', routes);
  return app;
}

function bearerToken(c: Context): string | null {
  return /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? null;
}

/** Returns the workspace or else the prepare that the request's token belongs to, or null for neither. */
async function authenticatePod(database: Database, c: Context): Promise<AuthenticatedPod | null> {
  const token = bearerToken(c);
  if (token === null) {
    return null;
  }
  const workspace = await authenticateWorkspace(database, token);
  if (workspace) {
    return {kind: 'workspace', workspace};
  }
  const prepare = await authenticatePrepare(database, token);
  return prepare && {kind: 'prepare', prepare};
}

function toGitHubCaller(pod: AuthenticatedPod): GitHubCaller {
  if (pod.kind === 'prepare') {
    const {runId, repos} = pod.prepare;
    return {kind: 'prepare', id: runId, repos};
  }
  const {id, userId, repos} = pod.workspace;
  return {kind: 'workspace', id, userId, repos};
}

function unauthorized(c: Context) {
  return c.json(errorEnvelope('UNAUTHORIZED', 'Unknown or revoked token'), 401);
}
