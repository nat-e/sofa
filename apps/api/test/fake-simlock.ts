import {once} from 'node:events';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';
import {type WebSocket, WebSocketServer} from 'ws';
import {z} from 'zod';

/** The keys of Sofa and of one phone. */
const AGENT_KEY = 'slk_agent';
const PHONE_KEY = 'slk_phone';
const LEASE_ID = 'mac-1.lse_1';
const PICTURE = Buffer.from('a picture');

interface Command {
  command: string;
  positionals: string[];
  flags: Record<string, unknown>;
  /** The input of a command that has more than words, such as a swipe. */
  input?: Record<string, unknown>;
}

/** An error of agent-device, as its JSON-RPC answers have it. */
interface CommandFailure {
  failure: {code?: string; message: string; [detail: string]: unknown};
}

type Reply = Record<string, unknown> | CommandFailure;

interface FakeTunnel {
  socket: WebSocket;
  ports: number[];
  /** The frames that Sofa has sent, after the first. */
  frames: Buffer[];
}

const CommandRequestSchema = z.object({tool: z.string(), args: z.array(z.string())});

/** A gateway of Simlock with a Mac that has one phone, and the agent-device behind it. */
export class FakeSimlock {
  /** The requests to Simlock itself, such as `GET /v1/leases`, with their JSON bodies. */
  readonly requests: Array<{request: string; body?: Record<string, unknown>}> = [];
  /** The commands that agent-device got. */
  readonly commands: Command[] = [];
  /** The `simctl` and `adb` commands on the Mac. */
  readonly executed: Array<{tool: string; args: string[]}> = [];
  /** The leases that Sofa has, with the ID of their loan. */
  readonly leases = new Map<string, string | null>();

  isMacConnected = true;
  /** The phones of the Mac, as the status has them. */
  devices: Array<Record<string, unknown>> = [];
  /** The model and the version of the system of the phone. */
  model = {device: 'iPhone 17', os: '26.2'};
  /** The answers to the requests for a phone, in order. The last one stays. */
  leaseRequests: Array<Record<string, unknown>> = [{state: 'granted'}];
  /** The refusals to give instead of an answer, by request. One without a code is that of a proxy. */
  readonly refusals = new Map<string, {status: number; code: string | null; message?: string}>();
  /** Returns the answer of agent-device to a command. */
  reply: (command: Command) => Reply = () => ({});
  /** Returns the result of a command on the Mac. */
  execute: (args: string[]) => {exitCode?: number; stdout?: string; stderr?: string} = () => ({});
  /** The refusal of all tunnels, or null. */
  tunnelRefusal: {code: string; message: string} | null = null;
  /** The open tunnels, with the ports that each has asked for. */
  readonly tunnels: FakeTunnel[] = [];

  private readonly server: Server;
  private readonly webSockets = new WebSocketServer({noServer: true});

  private constructor() {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server.on('upgrade', (request, socket, head) => {
      const isAllowed = request.headers.authorization === `Bearer ${PHONE_KEY}`;
      if (!isAllowed || request.url !== `/v1/leases/${LEASE_ID}/tunnel` || !this.isMacConnected) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        return;
      }
      this.webSockets.handleUpgrade(request, socket, head, webSocket => {
        this.serveTunnel(webSocket);
      });
    });
  }

  static async start(): Promise<FakeSimlock> {
    const simlock = new FakeSimlock();
    simlock.server.listen(0, '127.0.0.1');
    await once(simlock.server, 'listening');
    return simlock;
  }

  get env(): NodeJS.ProcessEnv {
    return {SOFA_SIMLOCK_URL: this.origin, SOFA_SIMLOCK_TOKEN: AGENT_KEY};
  }

  get origin(): string {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    this.closeTunnels();
  }

  /** Breaks all tunnels, as when the gateway restarts. */
  closeTunnels(): void {
    for (const {socket} of this.tunnels.splice(0)) {
      socket.terminate();
    }
  }

  private serveTunnel(socket: WebSocket): void {
    const tunnel: FakeTunnel = {socket, ports: [], frames: []};
    socket.on('message', (data: Buffer) => {
      if (data[0] !== 0x01) {
        tunnel.frames.push(data);
        return;
      }
      if (this.tunnelRefusal) {
        socket.send(frame(0x82, 0, JSON.stringify(this.tunnelRefusal)));
        socket.close(4003);
        return;
      }
      const {tunnels} = JSON.parse(data.subarray(5).toString());
      tunnel.ports = tunnels.map(({devicePort}: {devicePort: number}) => devicePort);
      this.tunnels.push(tunnel);
      socket.send(frame(0x81, 0, JSON.stringify({tunnels})));
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const {method, url = '', headers} = request;
    const [path = ''] = url.split('?');
    const body = await text(request);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(value));
    };
    if (path.startsWith('/v1/agent-device/')) {
      if (headers.authorization !== `Bearer ${PHONE_KEY}` || this.leases.size === 0) {
        send(401, {error: {code: 'UNAUTHENTICATED', message: 'Unknown bearer token'}});
        return;
      }
      this.handleAgentDevice(path, body, response, send);
      return;
    }

    const name = `${method} ${path}`;
    const json = body === '' ? undefined : JSON.parse(body);
    this.requests.push({request: name, ...(json ? {body: json} : {})});
    if (headers.authorization !== `Bearer ${AGENT_KEY}`) {
      send(401, {error: {code: 'UNAUTHENTICATED', message: 'Unknown bearer token'}});
      return;
    }
    const refusal = this.refusals.get(name);
    if (refusal) {
      const {status, code, message = code} = refusal;
      if (code === null) {
        response.writeHead(status).end('Bad gateway');
        return;
      }
      send(status, {error: {code, message}});
      return;
    }
    this.handleSimlock(name, json, response, send);
  }

  private handleSimlock(
    name: string,
    body: Record<string, unknown> | undefined,
    response: ServerResponse,
    send: (status: number, value: unknown) => void,
  ): void {
    const lease = {
      id: LEASE_ID,
      platform: 'ios',
      ...this.model,
      address: 'UDID-1',
      workerId: 'mac-1',
    };
    const unknownLease = {error: {code: 'UNKNOWN_LEASE', message: 'Unknown lease'}};
    const isLent = this.leases.has(LEASE_ID);
    switch (name) {
      case 'GET /v1/status':
        send(200, {
          workers: [
            {
              id: 'mac-1',
              connection: this.isMacConnected ? 'connected' : 'disconnected',
              host: {arch: 'x64'},
              drained: false,
              devices: this.devices,
            },
          ],
        });
        break;
      case 'GET /v1/leases':
        send(200, {
          leases: [...this.leases].map(([id, runId]) => ({
            id,
            ...(runId === null ? {} : {runId}),
          })),
        });
        break;
      case 'POST /v1/lease-requests':
      case 'GET /v1/lease-requests/req_1': {
        const [next = {}] = this.leaseRequests;
        if (this.leaseRequests.length > 1) {
          this.leaseRequests.shift();
        }
        const runId = this.requests.findLast(({request}) => request === 'POST /v1/lease-requests')
          ?.body?.runId;
        const isGranted = next.state === 'granted';
        if (isGranted) {
          this.leases.set(LEASE_ID, String(runId));
        }
        send(body ? 201 : 200, {request: {id: 'req_1', ...next, ...(isGranted ? {lease} : {})}});
        break;
      }
      case 'DELETE /v1/lease-requests/req_1':
        response.writeHead(204).end();
        break;
      case `GET /v1/leases/${LEASE_ID}`:
        send(isLent ? 200 : 404, isLent ? {lease} : unknownLease);
        break;
      case `POST /v1/leases/${LEASE_ID}/handovers`:
        send(201, {secret: PHONE_KEY, handover: {id: 'hov_1'}});
        break;
      case `POST /v1/leases/${LEASE_ID}/renew`:
        send(isLent ? 200 : 404, isLent ? {expiresAt: '2026-12-27T00:00:00.000Z'} : unknownLease);
        break;
      case `DELETE /v1/leases/${LEASE_ID}`:
        this.leases.delete(LEASE_ID);
        send(isLent ? 202 : 404, isLent ? {released: true} : unknownLease);
        break;
      case `POST /v1/leases/${LEASE_ID}/exec`: {
        const {tool, args} = CommandRequestSchema.parse(body);
        this.executed.push({tool, args});
        const {exitCode = 0, stdout = '', stderr = ''} = this.execute(args);
        const events = [
          ['output', {stream: 'stdout', chunk: stdout}],
          ['output', {stream: 'stderr', chunk: stderr}],
          ['exit', {exitCode}],
        ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        response.writeHead(200, {'content-type': 'text/event-stream'});
        response.end(`: open\n\n${events.join('')}`);
        break;
      }
      default:
        send(404, {error: {code: 'NOT_FOUND', message: name}});
    }
  }

  private handleAgentDevice(
    path: string,
    body: string,
    response: ServerResponse,
    send: (status: number, value: unknown) => void,
  ): void {
    if (path === '/v1/agent-device/health') {
      const service = {ok: true, version: '0.22.15', rpcProtocolVersion: 3, instanceId: 'a'};
      send(200, {
        ...service,
        service: 'agent-device-proxy',
        capabilities: ['checked-rpc'],
        upstream: {
          ...service,
          service: 'agent-device-daemon',
          capabilities: ['checked-rpc', 'session-lease-id'],
          leaseBackends: ['ios-instance', 'android-instance'],
        },
      });
      return;
    }
    if (path.startsWith('/v1/agent-device/artifacts/')) {
      response.writeHead(200, {'content-type': 'application/octet-stream'}).end(PICTURE);
      return;
    }
    const {id, method, params} = JSON.parse(body);
    const answer = (data: unknown) => {
      send(200, {jsonrpc: '2.0', id, result: {ok: true, data}});
    };
    if (method === 'agent_device.lease.allocate') {
      const {runId, backend, clientId} = params;
      this.commands.push({command: 'allocate', positionals: [], flags: params});
      answer({
        lease: {
          ...{leaseId: 'ad-lease', tenantId: 'tenant', runId, backend, clientId},
          ...{leaseProvider: 'proxy', deviceKey: 'ios:mobile:UDID-1', retainOnClose: true},
        },
      });
      return;
    }
    const {command, positionals, flags, input} = params;
    this.commands.push({command, positionals, flags, input});
    const reply = this.reply({command, positionals, flags});
    if (isFailure(reply)) {
      const {code = 'COMMAND_FAILED', message, ...details} = reply.failure;
      const data = {code, message, details};
      send(500, {jsonrpc: '2.0', id, error: {code: -32_000, message, data}});
      return;
    }
    answer(reply);
  }
}

function isFailure(reply: Reply): reply is CommandFailure {
  return 'failure' in reply;
}

/** Returns a frame of a tunnel. */
export function frame(kind: number, connection: number, payload: string | Buffer = ''): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(connection, 1);
  return Buffer.concat([header, Buffer.from(payload)]);
}
