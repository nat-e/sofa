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
import {containerStatus} from '../test/fake-cluster.ts';
import {PREVIEW_TOKEN, PROJECT, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {
  type ClusterPod,
  type ClusterPreparePod,
  type ClusterPreparePvc,
  type ClusterPvc,
  ClusterRefusedError,
  createKubernetesCluster,
  PodAlreadyExistsError,
  type WorkspaceCluster,
} from './k8s.ts';
import {buildPod, buildPreparePod, buildPreparePvc, buildPvc} from './workspace-manifests.ts';

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  body: string;
}

const POD = buildPod(
  WORKSPACE,
  PROJECT,
  {
    version: 2,
    token: 'secret-token',
    previewToken: PREVIEW_TOKEN,
    preparedRunId: null,
    settings: null,
  },
  RUNTIME,
);
const PVC = buildPvc(WORKSPACE, PROJECT, RUNTIME);
const NAME = `ws-${WORKSPACE.id}`;
const RUN_ID = '0197f3a0-0000-7000-8000-000000000003';
const PREPARE_NAME = `prep-${RUN_ID}`;

let directory: string;
let server: Server;
let requests: RecordedRequest[];
let answer: (response: ServerResponse, url: string) => void;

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
      answer(response, url ?? '');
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

it('creates and deletes the volume and the pod of a prepare', async () => {
  const cluster = await connect();
  const pvc = buildPreparePvc(PROJECT, RUN_ID, RUNTIME);
  const start = {runId: RUN_ID, token: 'secret-token', preparedRunId: null, devTools: []};
  const pod = buildPreparePod(PROJECT, start, RUNTIME);

  await cluster.createPvc(pvc);
  await cluster.createPod(pod);
  answerStatus(200);
  await cluster.deletePreparePod(RUN_ID, {uid: 'uid-1'});
  await cluster.deletePreparePvc(RUN_ID, {uid: 'uid-2'});

  const root = '/api/v1/namespaces/sofa-workspaces';
  expect(requests.map(({method, url, body}) => ({method, url, body: JSON.parse(body)}))).toEqual([
    {method: 'POST', url: `${root}/persistentvolumeclaims`, body: pvc},
    {method: 'POST', url: `${root}/pods`, body: JSON.parse(JSON.stringify(pod))},
    {
      method: 'DELETE',
      url: `${root}/pods/${PREPARE_NAME}`,
      body: {preconditions: {uid: 'uid-1'}},
    },
    {
      method: 'DELETE',
      url: `${root}/persistentvolumeclaims/${PREPARE_NAME}`,
      body: {preconditions: {uid: 'uid-2'}},
    },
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

describe('deleting only the resource with a uid', () => {
  it('sends the uid as a precondition', async () => {
    const cluster = await connect();
    answerStatus(200);

    await cluster.deletePod(NAME, {uid: 'uid-1'});
    await cluster.deletePvc(NAME, {uid: 'uid-2'});

    expect(requests.map(({body}) => JSON.parse(body))).toEqual([
      {preconditions: {uid: 'uid-1'}},
      {preconditions: {uid: 'uid-2'}},
    ]);
  });

  it.each([404, 409])('accepts that it is gone or replaced, with %i', async status => {
    const cluster = await connect();
    answerStatus(status);

    await cluster.deletePod(NAME, {uid: 'uid-1'});
    await cluster.deletePvc(NAME, {uid: 'uid-1'});

    expect(requests).toHaveLength(2);
  });

  it('reports a conflict without a uid', async () => {
    const cluster = await connect();
    answerStatus(409);

    await expect(cluster.deletePod(NAME)).rejects.toThrow('HTTP 409');
  });
});

describe('reading', () => {
  const metadata = {
    uid: 'uid-1',
    name: NAME,
    labels: POD.metadata.labels,
    creationTimestamp: '2026-12-25T10:00:00Z',
  };
  const resource: ClusterPvc = {
    uid: 'uid-1',
    name: NAME,
    workspaceId: WORKSPACE.id,
    createdAt: new Date('2026-12-25T10:00:00Z'),
    deletionTimestamp: null,
  };
  const emptyPod: ClusterPod = {
    ...resource,
    startVersion: 2,
    phase: 'Pending',
    podIp: null,
    reason: null,
    message: null,
    unschedulableMessage: null,
    initContainers: [],
    containers: [],
    pvcClaimNames: [],
  };

  it('returns a pod with the state of its containers', async () => {
    const cluster = await connect();
    answerStatus(200, {
      metadata: {...metadata, deletionTimestamp: '2026-12-25T11:00:00Z'},
      spec: {
        volumes: [
          {name: 'workspace', persistentVolumeClaim: {claimName: NAME}},
          {name: 'prepared', persistentVolumeClaim: {claimName: PREPARE_NAME, readOnly: true}},
          {name: 'runtime', emptyDir: {medium: 'Memory'}},
        ],
      },
      status: {
        phase: 'Running',
        podIP: '10.0.0.7',
        reason: 'Evicted',
        message: 'Low on memory',
        initContainerStatuses: [
          {
            name: 'init-workspace',
            restartCount: 0,
            state: {terminated: {reason: 'Completed', exitCode: 0}},
            lastState: {},
          },
        ],
        containerStatuses: [
          {
            name: 'workspace',
            restartCount: 1,
            state: {waiting: {reason: 'CrashLoopBackOff', message: 'back-off 10s'}},
            lastState: {terminated: {exitCode: 137, reason: 'OOMKilled'}},
          },
          {name: 'db', restartCount: 0, state: {running: {startedAt: '2026-12-25T10:00:05Z'}}},
        ],
      },
    });

    expect(await cluster.getPod(NAME)).toEqual({
      ...emptyPod,
      deletionTimestamp: new Date('2026-12-25T11:00:00Z'),
      phase: 'Running',
      podIp: '10.0.0.7',
      reason: 'Evicted',
      message: 'Low on memory',
      initContainers: [
        containerStatus('init-workspace', {terminatedReason: 'Completed', terminatedExitCode: 0}),
      ],
      containers: [
        containerStatus('workspace', {
          restartCount: 1,
          waitingReason: 'CrashLoopBackOff',
          waitingMessage: 'back-off 10s',
          lastTerminatedReason: 'OOMKilled',
          lastTerminatedExitCode: 137,
        }),
        containerStatus('db'),
      ],
      pvcClaimNames: [NAME, PREPARE_NAME],
    });
    expect(requests).toMatchObject([
      {method: 'GET', url: `/api/v1/namespaces/sofa-workspaces/pods/${NAME}`, body: ''},
    ]);
  });

  it.each<[string, string, object, string | null]>([
    ['fits on no server', 'Pending', {}, '0/3 nodes are available'],
    ['fits on no server, without a message', 'Pending', {message: undefined}, 'Unschedulable'],
    ['is on a server', 'Pending', {status: 'True', reason: undefined}, null],
    ['waits for something else', 'Pending', {reason: 'SchedulingGated'}, null],
    ['has another condition', 'Pending', {type: 'Ready'}, null],
    ['has failed since', 'Failed', {}, null],
  ])('tells whether a pod %s', async (_name, phase, changes, unschedulableMessage) => {
    const cluster = await connect();
    const condition = {
      type: 'PodScheduled',
      status: 'False',
      reason: 'Unschedulable',
      message: '0/3 nodes are available',
      ...changes,
    };
    const conditions = [{type: 'PodReadyToStartContainers', status: 'False'}, condition];
    answerStatus(200, {metadata, spec: {}, status: {phase, conditions}});

    expect(await cluster.getPod(NAME)).toEqual({...emptyPod, phase, unschedulableMessage});
  });

  it('returns null for a pod that is missing', async () => {
    const cluster = await connect();
    answerStatus(404);

    expect(await cluster.getPod(NAME)).toBeNull();
  });

  it.each([undefined, '', 'v2', '-1'])('has no start version when the label is %j', async label => {
    const cluster = await connect();
    const labels = {...metadata.labels, 'sofa.k-labs.io/start-version': label};
    answerStatus(200, {metadata: {...metadata, labels}, spec: {}, status: {phase: 'Pending'}});

    expect(await cluster.getPod(NAME)).toEqual({...emptyPod, startVersion: null});
  });

  it('lists every page, and only what belongs to a workspace', async () => {
    const cluster = await connect();
    const {'sofa.k-labs.io/workspace-id': _id, ...otherLabels} = metadata.labels;
    const rest = {spec: {}, status: {phase: 'Pending'}};
    answer = (response, url) => {
      const token = new URL(url, 'https://localhost').searchParams.get('continue');
      const page = token
        ? {metadata: {}, items: [{metadata: {...metadata, uid: 'uid-2'}, ...rest}]}
        : {
            metadata: {continue: 'a+b/c=&d'},
            items: [
              {metadata, ...rest},
              {metadata: {...metadata, name: 'prepared-watch-club'}, ...rest},
              {metadata: {...metadata, labels: otherLabels}, ...rest},
            ],
          };
      response.writeHead(200).end(JSON.stringify(page));
    };

    expect(await cluster.listPods()).toEqual([emptyPod, {...emptyPod, uid: 'uid-2'}]);
    expect(await cluster.listPvcs()).toEqual([resource, {...resource, uid: 'uid-2'}]);

    const queries = requests.map(({url = ''}) => {
      const {pathname, searchParams} = new URL(url, 'https://localhost');
      return [pathname.split('/').at(-1), Object.fromEntries(searchParams)];
    });
    const query = {
      labelSelector: 'app.kubernetes.io/managed-by=sofa,sofa.k-labs.io/workspace-id',
      limit: '500',
    };
    expect(queries).toEqual([
      ['pods', query],
      ['pods', {...query, continue: 'a+b/c=&d'}],
      ['persistentvolumeclaims', query],
      ['persistentvolumeclaims', {...query, continue: 'a+b/c=&d'}],
    ]);
  });

  it('returns the pods and volumes of prepares, and never those of workspaces', async () => {
    const cluster = await connect();
    const prepareMetadata = {
      ...metadata,
      name: PREPARE_NAME,
      labels: buildPreparePvc(PROJECT, RUN_ID, RUNTIME).metadata.labels,
    };
    const rest = {spec: {}, status: {phase: 'Pending'}};
    answer = response => {
      const items = [
        {metadata: prepareMetadata, ...rest},
        // Whatever its labels say
        {metadata: {...prepareMetadata, name: NAME}, ...rest},
        {metadata, ...rest},
      ];
      response.writeHead(200).end(JSON.stringify({metadata: {}, items}));
    };
    const {workspaceId: _workspaceId, startVersion: _startVersion, ...podStatus} = emptyPod;
    const pod: ClusterPreparePod = {...podStatus, name: PREPARE_NAME, runId: RUN_ID};
    const pvc: ClusterPreparePvc = {
      uid: 'uid-1',
      name: PREPARE_NAME,
      runId: RUN_ID,
      createdAt: resource.createdAt,
      deletionTimestamp: null,
    };

    expect(await cluster.listPreparePods()).toEqual([pod]);
    expect(await cluster.listPreparePvcs()).toEqual([pvc]);
    expect(await cluster.listPods()).toEqual([emptyPod]);
    expect(await cluster.listPvcs()).toEqual([resource]);
    const selectors = requests.map(({url = ''}) =>
      new URL(url, 'https://localhost').searchParams.get('labelSelector'),
    );
    expect(selectors.slice(0, 2)).toEqual(
      Array.from(
        {length: 2},
        () => 'app.kubernetes.io/managed-by=sofa,sofa.k-labs.io/prepare-run-id',
      ),
    );

    answerStatus(200, {metadata: prepareMetadata, ...rest});
    expect(await cluster.getPreparePod(RUN_ID)).toEqual(pod);
    expect(requests.at(-1)?.url).toMatch(new RegExp(`/pods/${PREPARE_NAME}$`));
    answerStatus(404);
    expect(await cluster.getPreparePod(RUN_ID)).toBeNull();
  });

  it('fails on a pod that does not say which volumes it uses', async () => {
    const cluster = await connect();
    answerStatus(200, {metadata: {}, items: [{metadata, status: {phase: 'Pending'}}]});

    await expect(cluster.listPods()).rejects.toThrow('spec');
    await expect(cluster.listPreparePods()).rejects.toThrow('spec');
  });

  it('fails when a page is missing, rather than return the others', async () => {
    const cluster = await connect();
    answer = (response, url) => {
      const page = {metadata: {continue: 'next'}, items: []};
      response.writeHead(url.includes('continue') ? 410 : 200).end(JSON.stringify(page));
    };

    await expect(cluster.listPods()).rejects.toThrow('HTTP 410');
    await expect(cluster.listPvcs()).rejects.toThrow('HTTP 410');
  });

  it.each(['', '{', '{}', '{"metadata": {}, "items": [{}]}'])(
    'fails on the unexpected list %j',
    async list => {
      const cluster = await connect();
      answer = response => {
        response.writeHead(200).end(list);
      };

      await expect(cluster.listPods()).rejects.toThrow();
      await expect(cluster.listPvcs()).rejects.toThrow();
    },
  );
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
    await expect(cluster.getPod(NAME, {timeoutMs: 100})).rejects.toThrow(/abort/);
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
