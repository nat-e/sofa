import {createServer, type Server} from 'node:http';
import {getRequestListener} from '@hono/node-server';
import type {Hono} from 'hono';
import type {Database} from './database.ts';
import type {WorkspaceCluster} from './k8s.ts';
import {type PreviewLimits, PreviewProxy} from './preview-proxy.ts';

/** The time running requests get to end when the server closes. */
const DRAIN_TIMEOUT_MS = 5_000;

interface PublicServerOptions {
  database: Database;
  cluster: WorkspaceCluster;
  /** The domain that previews are under. Without it, all requests go to `fallbackApp`. */
  previewDomain?: string;
  /** The app that answers on the hosts that are not for previews. */
  fallbackApp: Hono;
  /** The limits of previews to change, in tests. */
  previewLimits?: Partial<PreviewLimits>;
  drainTimeoutMs?: number;
}

/** The server that the internet reaches. */
export interface PublicServer {
  /** The server to listen with. */
  readonly server: Server;
  /** Closes the WebSockets of a workspace's previews at once, and forgets where its pod is. */
  revokeWorkspace(workspaceId: string): void;
  /** Closes all WebSockets, then waits for running requests, but only for a few seconds. */
  close(): Promise<void>;
}

/** Returns a server for the previews of workspaces, and an app on all other hosts. */
export function createPublicServer({
  database,
  cluster,
  previewDomain,
  fallbackApp,
  previewLimits,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
}: PublicServerOptions): PublicServer {
  const proxy = new PreviewProxy({
    database,
    cluster,
    previewDomain,
    limits: previewLimits,
  });
  const handleFallback = getRequestListener(fallbackApp.fetch);

  // An upload can take any time, but not its headers
  const server = createServer({requestTimeout: 0, headersTimeout: 15_000});
  server.on('request', (request, response) => {
    void (proxy.ownsHost(request.headers.host)
      ? proxy.handleRequest(request, response)
      : handleFallback(request, response));
  });
  // Only previews have WebSockets
  server.on('upgrade', (request, _socket, head) => {
    void proxy.handleUpgrade(request, head);
  });

  return {
    server,
    revokeWorkspace(workspaceId) {
      proxy.revokeWorkspace(workspaceId);
    },
    async close() {
      const closed = new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
      });
      proxy.closeWebSockets();
      const timer = setTimeout(() => {
        // Those that opened meanwhile, on connections that were already there
        proxy.closeWebSockets();
        server.closeAllConnections();
      }, drainTimeoutMs);
      await closed;
      clearTimeout(timer);
    },
  };
}
