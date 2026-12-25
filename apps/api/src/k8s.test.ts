import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {createServer, type Server} from 'node:https';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {PROJECT, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {
  type ClusterPod,
  ClusterRefusedError,
  createKubernetesCluster,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from './k8s.ts';
import {buildPod, buildPvc} from './workspace-manifests.ts';

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  body: string;
}

const POD = buildPod(WORKSPACE, PROJECT, 'secret-token', RUNTIME);
const PVC = buildPvc(WORKSPACE, RUNTIME);
const NAME = `ws-${WORKSPACE.id}`;

let directory: string;
let server: Server;
let requests: RecordedRequest[];
let answer: (response: ServerResponse) => void;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-k8s-'));
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=kubernetes'],
      ...['-addext', 'subjectAltName=IP:127.0.0.1,IP:::1'],
      ...['-keyout', join(directory, 'key.pem'), '-out', join(directory, 'ca.crt')],
    ],
    {stdio: 'ignore'},
  );
});

afterAll(() => {
  rmSync(directory, {recursive: true});
});

beforeEach(() => {
  requests = [];
  answer = response => {
    response.writeHead(201).end('{}');
  };
  writeFileSync(join(directory, 'token'), 'token-1\n');
  server = createServer(
    {
      key: readFileSync(join(directory, 'key.pem')),
      cert: readFileSync(join(directory, 'ca.crt')),
    },
    async (request: IncomingMessage, response) => {
      const {method, url, headers} = request;
      requests.push({
        method,
        url,
        authorization: headers.authorization,
        body: await text(request),
      });
      answer(response);
    },
  );
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

async function connect(host = '127.0.0.1'): Promise<WorkspaceCluster> {
  server.listen(0, host);
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  return createKubernetesCluster({
    namespace: 'sofa-workspaces',
    host,
    port: `${port}`,
    serviceAccountPath: directory,
  });
}

function answerStatus(status: number, body: unknown = {}) {
  answer = response => {
    response.writeHead(status).end(JSON.stringify(body));
  };
}

it('creates and deletes the volume and the pod in the namespace', async () => {
  const cluster = await connect();

  await cluster.createPvc(PVC);
  await cluster.createPod(POD);
  answerStatus(200);
  await cluster.deletePod(NAME);
  await cluster.deletePvc(NAME);

  const root = '/api/v1/namespaces/sofa-workspaces';
  expect(requests.map(({method, url, body}) => ({method, url, body: JSON.parse(body)}))).toEqual([
    {method: 'POST', url: `${root}/persistentvolumeclaims`, body: PVC},
    {method: 'POST', url: `${root}/pods`, body: JSON.parse(JSON.stringify(POD))},
    {method: 'DELETE', url: `${root}/pods/${NAME}`, body: {}},
    {method: 'DELETE', url: `${root}/persistentvolumeclaims/${NAME}`, body: {}},
  ]);
});

it('reads the service account token again for each request', async () => {
  const cluster = await connect();

  await cluster.createPvc(PVC);
  writeFileSync(join(directory, 'token'), 'token-2\n');
  await cluster.createPvc(PVC);

  expect(requests.map(({authorization}) => authorization)).toEqual([
    'Bearer token-1',
    'Bearer token-2',
  ]);
});

it('reaches an API server on an IPv6 address', async () => {
  const cluster = await connect('::1');

  await cluster.createPvc(PVC);

  expect(requests).toHaveLength(1);
});

it('accepts a volume that already exists, and what is already gone', async () => {
  const cluster = await connect();

  answerStatus(409);
  await cluster.createPvc(PVC);
  answerStatus(404);
  await cluster.deletePvc(NAME);
  await cluster.deletePod(NAME);

  expect(requests).toHaveLength(3);
});

it('reports a pod that already exists, as it may still be stopping', async () => {
  const cluster = await connect();
  answerStatus(409);

  await expect(cluster.createPod(POD)).rejects.toThrow(PodAlreadyExistsError);
});

describe('getPod', () => {
  const status = {
    phase: 'Running',
    podIP: '10.42.0.17',
    containerStatuses: [
      {name: 'db', state: {waiting: {reason: 'CrashLoopBackOff'}}},
      {name: 'workspace', state: {running: {startedAt: '2026-12-25T10:00:00Z'}}},
    ],
  };
  const running: ClusterPod = {
    phase: 'Running',
    podIp: '10.42.0.17',
    deletionTimestamp: null,
    workspaceRunning: true,
  };

  it('returns the status of the pod', async () => {
    const cluster = await connect();
    answerStatus(200, {metadata: {name: NAME}, status});

    expect(await cluster.getPod(NAME)).toEqual(running);
    expect(requests).toEqual([
      {
        method: 'GET',
        url: `/api/v1/namespaces/sofa-workspaces/pods/${NAME}`,
        authorization: 'Bearer token-1',
        body: '',
      },
    ]);
  });

  it.each([
    [
      'is being deleted',
      {metadata: {deletionTimestamp: '2026-12-25T10:00:00Z'}, status},
      {...running, deletionTimestamp: '2026-12-25T10:00:00Z'},
    ],
    [
      'has no node yet',
      {metadata: {}, status: {phase: 'Pending'}},
      {phase: 'Pending', podIp: null, deletionTimestamp: null, workspaceRunning: false},
    ],
    [
      'has a workspace that crashed',
      {
        metadata: {},
        status: {
          ...status,
          containerStatuses: [
            {name: 'db', state: {running: {}}},
            {name: 'workspace', state: {terminated: {reason: 'OOMKilled'}}},
          ],
        },
      },
      {...running, workspaceRunning: false},
    ],
  ])('describes a pod that %s', async (_name, answered, expected) => {
    const cluster = await connect();
    answerStatus(200, answered);

    expect(await cluster.getPod(NAME)).toEqual(expected);
  });

  it('returns null when there is no pod', async () => {
    const cluster = await connect();
    answerStatus(404);

    expect(await cluster.getPod(NAME)).toBeNull();
  });

  it('fails when Kubernetes does', async () => {
    const cluster = await connect();
    answerStatus(500);

    await expect(cluster.getPod(NAME)).rejects.toThrow('HTTP 500');
  });
});

describe('when Kubernetes fails', () => {
  it.each([403, 404, 422])('reports the refusal %i, with its message', async status => {
    const cluster = await connect();
    answerStatus(status, {kind: 'Status', message: 'pods "ws" is forbidden'});

    const creation = cluster.createPod(POD);

    await expect(creation).rejects.toThrow(ClusterRefusedError);
    await expect(creation).rejects.toThrow('pods "ws" is forbidden');
  });

  it('leaves out the message of a 400, which can quote the token', async () => {
    const cluster = await connect();
    answerStatus(400, {kind: 'Status', message: 'cannot decode "secret-token"'});

    const creation = cluster.createPod(POD);

    await expect(creation).rejects.toThrow(ClusterRefusedError);
    await expect(creation).rejects.toThrow(/: HTTP 400$/);
  });

  it.each([401, 429, 500, 503])('does not call the answer %i a refusal', async status => {
    const cluster = await connect();
    answerStatus(status);

    const creation = cluster.createPod(POD);

    await expect(creation).rejects.toThrow(`HTTP ${status}`);
    await expect(creation).rejects.not.toThrow(ClusterRefusedError);
  });

  it('gives up on a server that does not answer', async () => {
    const cluster = await connect();
    answer = () => undefined;

    await expect(cluster.deletePod(NAME, {timeoutMs: 100})).rejects.toThrow(/abort/);
  });

  it('gives up on an answer that does not end', async () => {
    const cluster = await connect();
    answer = response => {
      response.writeHead(500).write('{');
    };

    await expect(cluster.deletePod(NAME, {timeoutMs: 100})).rejects.toThrow('HTTP 500');
  });

  it('refuses a server that the service account does not trust', async () => {
    const cluster = await connect();
    const untrusting = mkdtempSync(join(tmpdir(), 'sofa-k8s-'));
    writeFileSync(join(untrusting, 'token'), 'token');
    writeFileSync(join(untrusting, 'ca.crt'), '');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    const {port} = server.address() as AddressInfo;

    const untrusted = createKubernetesCluster({
      namespace: 'sofa-workspaces',
      host: '127.0.0.1',
      port: `${port}`,
      serviceAccountPath: untrusting,
    });

    await expect(untrusted.createPvc(PVC)).rejects.toThrow(/self-signed/);
    await cluster.createPvc(PVC);
    expect(requests).toHaveLength(1);
    rmSync(untrusting, {recursive: true});
  });

  it('says that it does not run in Kubernetes', async () => {
    const cluster = createKubernetesCluster({
      namespace: 'sofa-workspaces',
      serviceAccountPath: directory,
    });

    await expect(cluster.createPvc(PVC)).rejects.toThrow('does not run in Kubernetes');
  });
});
