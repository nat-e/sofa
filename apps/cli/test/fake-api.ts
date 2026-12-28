import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import type {Workspace, WorkspaceConnectResponse} from '@sofa/contract';

/** An answer of the API: its status and JSON. */
export type Answer = [status: number, body: unknown];

/** A control plane that answers with what a test sets. */
export interface FakeApi {
  url: string;
  /** The method and path of each request so far. */
  requests: string[];
  /** The JSON of each request that had any, so far. */
  bodies: unknown[];
  /** Answers a request, given its method and path. */
  answer: (request: string) => Answer;
  close(): void;
}

/** Starts a control plane that knows no workspace. */
export async function startFakeApi(): Promise<FakeApi> {
  const server = createServer(async (message, response) => {
    const request = `${message.method} ${message.url}`;
    api.requests.push(request);
    const sent = await text(message);
    if (sent !== '') {
      api.bodies.push(JSON.parse(sent));
    }
    const [status, body] = api.answer(request);
    response.writeHead(status).end(JSON.stringify(body));
  });
  const api: FakeApi = {
    url: '',
    requests: [],
    bodies: [],
    answer: () => refusal(404, 'Not found'),
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  api.url = `http://localhost:${port}`;
  return api;
}

/** Returns the answer to a request that the API refuses. */
export function refusal(status: number, message: string): Answer {
  return [status, {error: {code: 'REFUSED', message}}];
}

/** A workspace that runs. */
export const WORKSPACE: Workspace = {
  id: '0197f3a0-0000-7000-8000-000000000000',
  name: 'taxes',
  project: 'life',
  user: null,
  kind: 'task',
  state: 'running',
  agentState: 'working',
  waitingFor: null,
  prompt: null,
  proposalSummary: null,
  failureReason: null,
  branches: [{repo: 'notes', branch: 'sofa/taxes'}],
  scheduleId: null,
  eventRuleId: null,
  links: [],
  endedAt: null,
  autoWakesInARow: 0,
  autoWakeLimitedAt: null,
  lastActiveAt: '2026-12-25T10:00:00.000Z',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

/** The answer to how the gateway connects to `WORKSPACE`. */
export const CONNECTION: WorkspaceConnectResponse = {
  workspaceId: WORKSPACE.id,
  name: WORKSPACE.name,
  state: 'running',
  podIp: '10.42.0.17',
  sshPort: 2222,
  sshHostPublicKey:
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+',
};
