import type {WorkspaceState} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  containerStatus,
  createTestManager,
  FakeCluster,
  type TestManager,
} from '../test/fake-cluster.ts';
import {PREVIEW_TOKEN, PROJECT, projectConfig, RUNTIME, WORKSPACE} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import type {ClusterContainerStatus, ClusterPod, ClusterPvc} from './k8s.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createProject, deleteProject} from './project-store.ts';
import {classifyPodFailure, Reconciler} from './reconciler.ts';
import {buildPod, buildPvc} from './workspace-manifests.ts';
import {
  createWorkspace,
  findWorkspace,
  type OnWorkspaceFailed,
  retryWorkspace,
} from './workspace-store.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';
/** The version of a workspace that was queued, then started, while it is `starting`. */
const START_VERSION = 2;

let database: Database;
let sql: Client;
let cluster: FakeCluster;
let onWorkspaceFailed: ReturnType<typeof vi.fn<OnWorkspaceFailed>>;
let onSlotsFreed: ReturnType<typeof vi.fn<() => Promise<void>>>;
let reconciler: Reconciler;
let manager: TestManager;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  cluster = new FakeCluster();
  onWorkspaceFailed = vi.fn<OnWorkspaceFailed>();
  onSlotsFreed = vi.fn(async () => undefined);
  manager = createTestManager(database, cluster, {onWorkspaceFailed});
  reconciler = createReconciler();
  await createProject(database, projectConfig({name: 'life'}));
  await createProject(database, projectConfig({name: 'watch_club'}));
});

afterEach(async () => {
  await reconciler.stop();
  await manager.stop();
  await database.close();
  await sql.end();
});

function createReconciler(intervalMs = 30 * SECOND): Reconciler {
  return new Reconciler({
    database,
    cluster,
    onWorkspaceFailed,
    onTriggerPaused: () => undefined,
    onWorkspaceRevoked: () => undefined,
    onPrepareRevoked: () => undefined,
    onPrepareFailed: () => undefined,
    onSlotsFreed,
    intervalMs,
    idleSleepMs: 30 * MINUTE,
    jobTimeoutMs: 120 * MINUTE,
  });
}

function ago(milliseconds: number): Date {
  return new Date(Date.now() - milliseconds);
}

function addPod(id: string, startVersion: number, changes?: Partial<ClusterPod>): ClusterPod {
  const start = {
    version: startVersion,
    token: `token-${id}`,
    previewToken: PREVIEW_TOKEN,
    preparedRunId: null,
    settings: null,
  };
  return cluster.addPod(buildPod({...WORKSPACE, id}, PROJECT, start, RUNTIME), changes);
}

function addPvc(id: string, changes?: Partial<ClusterPvc>): ClusterPvc {
  return cluster.addPvc(buildPvc({...WORKSPACE, id}, PROJECT, RUNTIME), changes);
}

/** Changes the time at which a workspace last changed. */
async function setUpdatedAt(id: string, updatedAt: Date): Promise<void> {
  await sql.query('UPDATE "Workspace" SET "updatedAt" = $2 WHERE id = $1', [id, updatedAt]);
}

/**
 * Stores a workspace that has been in this state for an hour, with a volume and, unless `podChanges`
 * is null, a pod. Returns its ID.
 */
async function addWorkspace(
  name: string,
  state: WorkspaceState,
  podChanges: Partial<ClusterPod> | null = {},
): Promise<string> {
  const workspace = await createWorkspace(database, {project: 'life', name});
  const id = workspace?.id ?? '';
  const version = state === 'running' ? START_VERSION + 1 : START_VERSION;
  await sql.query(
    `UPDATE "Workspace"
     SET state = $2, version = $3, "tokenHash" = $4, "agentState" = 'waiting',
       "waitingFor" = 'Which year?', "updatedAt" = $5
     WHERE id = $1`,
    [id, state, version, `hash-${name}`, ago(60 * MINUTE)],
  );
  addPvc(id);
  if (podChanges) {
    addPod(id, START_VERSION, podChanges);
  }
  return id;
}

async function stateOf(id: string): Promise<WorkspaceState | undefined> {
  return (await findWorkspace(database, id))?.state;
}

/** Returns the containers of a pod that all run, except for these changes to one of them. */
function withContainer(name: string, changes: Partial<ClusterContainerStatus>) {
  const status = (container: string) =>
    containerStatus(container, container === name ? changes : {});
  return {
    initContainers: [
      name === 'init-workspace'
        ? status(name)
        : containerStatus('init-workspace', {terminatedReason: 'Completed', terminatedExitCode: 0}),
    ],
    containers: [status('workspace'), status('db')],
  };
}

const OOM_KILLED = {terminatedReason: 'OOMKilled', terminatedExitCode: 137};
const LAST_OOM_KILLED = {
  restartCount: 1,
  lastTerminatedReason: 'OOMKilled',
  lastTerminatedExitCode: 137,
};
const POD: ClusterPod = {
  uid: 'uid-1',
  name: `ws-${WORKSPACE.id}`,
  workspaceId: WORKSPACE.id,
  startVersion: START_VERSION,
  createdAt: new Date(),
  deletionTimestamp: null,
  phase: 'Running',
  podIp: '10.0.0.1',
  reason: null,
  message: null,
  unschedulableMessage: null,
  pvcClaimNames: [],
  ...withContainer('none', {}),
};

describe('classifyPodFailure', () => {
  const states = ['starting', 'running'] as const;
  const terminating = {deletionTimestamp: new Date()};

  it.each<[string, Partial<ClusterPod>, string]>([
    [
      'the workspace runs out of memory',
      withContainer('workspace', OOM_KILLED),
      'Out of memory (container: workspace)',
    ],
    [
      'a service ran out of memory, and restarted',
      withContainer('db', LAST_OOM_KILLED),
      'Out of memory (container: db)',
    ],
    [
      'the init container runs out of memory',
      withContainer('init-workspace', OOM_KILLED),
      'Out of memory (container: init-workspace)',
    ],
    [
      'the pod failed after it ran out of memory',
      {...withContainer('workspace', OOM_KILLED), phase: 'Failed'},
      'Out of memory (container: workspace)',
    ],
    [
      'the pod is evicted',
      {phase: 'Failed', reason: 'Evicted', message: 'Low on memory'},
      'Pod evicted: Low on memory',
    ],
    ['the pod is evicted without a message', {phase: 'Failed', reason: 'Evicted'}, 'Pod evicted'],
    ['the pod fails', {phase: 'Failed'}, 'Pod failed (Failed)'],
    [
      'the pod fails with a reason',
      {phase: 'Failed', reason: 'NodeLost', message: 'No heartbeat'},
      'Pod failed (NodeLost): No heartbeat',
    ],
    ['the pod succeeds', {phase: 'Succeeded'}, 'Pod exited unexpectedly'],
    [
      'the workspace crashes repeatedly',
      withContainer('workspace', {
        restartCount: 3,
        waitingReason: 'CrashLoopBackOff',
        lastTerminatedReason: 'Error',
        lastTerminatedExitCode: 1,
      }),
      'Container workspace crashed repeatedly (CrashLoopBackOff)',
    ],
    [
      'the init container crashes repeatedly',
      withContainer('init-workspace', {waitingReason: 'CrashLoopBackOff'}),
      'Container init-workspace crashed repeatedly (CrashLoopBackOff)',
    ],
    [
      'the init container fails',
      withContainer('init-workspace', {terminatedReason: 'Error', terminatedExitCode: 2}),
      'Container init-workspace failed (exit code 2)',
    ],
    [
      'the init container failed, and restarted',
      withContainer('init-workspace', {restartCount: 1, lastTerminatedExitCode: 3}),
      'Container init-workspace failed (exit code 3)',
    ],
    [
      'the workspace exits',
      withContainer('workspace', {terminatedReason: 'Completed', terminatedExitCode: 0}),
      'Workspace container exited (Completed, exit code 0)',
    ],
    [
      'the workspace restarted',
      withContainer('workspace', {
        restartCount: 1,
        lastTerminatedReason: 'Error',
        lastTerminatedExitCode: 1,
      }),
      'Workspace container exited (Error, exit code 1)',
    ],
    [
      'the workspace restarted, and Kubernetes does not know why',
      withContainer('workspace', {restartCount: 1}),
      'Workspace container exited (unknown, exit code unknown)',
    ],
  ])('fails in both states when %s', (_name, changes, reason) => {
    for (const state of states) {
      expect(classifyPodFailure({...POD, ...changes}, state)).toBe(reason);
    }
  });

  it.each([
    'ImagePullBackOff',
    'InvalidImageName',
    'CreateContainerConfigError',
    'CreateContainerError',
    'RunContainerError',
  ])('fails a start on %s, but not a workspace that ran', waitingReason => {
    const pod = {...POD, ...withContainer('db', {waitingReason})};

    expect(classifyPodFailure(pod, 'starting')).toBe(
      `Container db failed to start (${waitingReason})`,
    );
    expect(classifyPodFailure(pod, 'running')).toBeNull();
  });

  it('fails a running workspace whose pod is being deleted, and never a start', () => {
    expect(classifyPodFailure({...POD, ...terminating}, 'running')).toBe('Pod was deleted');
    for (const changes of [
      {},
      withContainer('workspace', OOM_KILLED),
      {phase: 'Failed'} as const,
    ]) {
      const pod = {...POD, ...changes, ...terminating};
      expect(classifyPodFailure(pod, 'starting')).toBeNull();
    }
  });

  it.each<[string, Partial<ClusterPod>]>([
    ['everything runs', {}],
    ['nothing has started', {phase: 'Pending', initContainers: [], containers: []}],
    ['the image is pulled again', withContainer('workspace', {waitingReason: 'ErrImagePull'})],
    ['containers are created', withContainer('workspace', {waitingReason: 'ContainerCreating'})],
    [
      'a service crashes',
      withContainer('db', {
        restartCount: 4,
        waitingReason: 'CrashLoopBackOff',
        lastTerminatedReason: 'Error',
        lastTerminatedExitCode: 1,
      }),
    ],
  ])('does not fail when %s', (_name, changes) => {
    for (const state of states) {
      expect(classifyPodFailure({...POD, ...changes}, state)).toBeNull();
    }
  });
});

describe('a workspace whose pod fails', () => {
  it.each<[string, Partial<ClusterPod>, string]>([
    [
      'runs out of memory',
      withContainer('workspace', OOM_KILLED),
      'Out of memory (container: workspace)',
    ],
    [
      'is evicted',
      {phase: 'Failed', reason: 'Evicted', message: 'Low on\n\tmemory\u001b[31m'},
      'Pod evicted: Low on memory [31m',
    ],
    ['is deleted', {deletionTimestamp: new Date()}, 'Pod was deleted'],
    [
      'restarts',
      withContainer('workspace', {restartCount: 1}),
      'Workspace container exited (unknown, exit code unknown)',
    ],
  ])('fails once when it %s, and only keeps its volume', async (_name, changes, reason) => {
    const id = await addWorkspace('taxes', 'running');
    cluster.changePod(`ws-${id}`, changes);
    const {uid} = (await cluster.getPod(`ws-${id}`)) ?? {};

    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({
      state: 'failed',
      failureReason: reason,
      agentState: 'idle',
      waitingFor: null,
    });
    const {rows} = await sql.query('SELECT version, "tokenHash" FROM "Workspace"');
    expect(rows).toEqual([{version: 4, tokenHash: null}]);
    expect(cluster.deletions).toEqual([{method: 'deletePod', name: `ws-${id}`, uid}]);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
    expect(onWorkspaceFailed).toHaveBeenCalledTimes(1);
    expect(onWorkspaceFailed.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: id,
      workspaceName: 'taxes',
      projectName: 'life',
      failureReason: reason,
    });
    expect(onSlotsFreed).toHaveBeenCalledTimes(1);
  });

  it('leaves healthy workspaces alone', async () => {
    const running = await addWorkspace('running', 'running');
    const starting = await addWorkspace('starting', 'starting', {
      createdAt: ago(4 * MINUTE),
      ...withContainer('workspace', {waitingReason: 'ErrImagePull'}),
    });
    const degraded = await addWorkspace(
      'degraded',
      'running',
      withContainer('db', {restartCount: 2, lastTerminatedReason: 'Error'}),
    );

    await reconciler.reconcileOnce();

    expect(await stateOf(running)).toBe('running');
    expect(await stateOf(starting)).toBe('starting');
    expect(await stateOf(degraded)).toBe('running');
    expect(cluster.deletions).toEqual([]);
    expect(onSlotsFreed).not.toHaveBeenCalled();
  });

  it('frees the slot and deletes orphans although the alert fails', async () => {
    onWorkspaceFailed.mockRejectedValue(new Error('No network'));
    const first = await addWorkspace('first', 'running', {phase: 'Failed'});
    const second = await addWorkspace('second', 'running', {phase: 'Failed'});
    addPod(UNKNOWN_ID, START_VERSION, {createdAt: ago(MINUTE)});

    await reconciler.reconcileOnce();

    expect(await stateOf(first)).toBe('failed');
    expect(await stateOf(second)).toBe('failed');
    expect(cluster.pods.size).toBe(0);
    expect(onSlotsFreed).toHaveBeenCalledTimes(1);
  });

  it('deletes the pod in the next pass when Kubernetes does not answer', async () => {
    const id = await addWorkspace('taxes', 'running', {phase: 'Failed'});
    cluster.before = method => {
      if (method === 'deletePod') {
        throw new Error('No answer');
      }
    };
    await reconciler.reconcileOnce();
    expect(await stateOf(id)).toBe('failed');
    expect(cluster.pods.size).toBe(1);

    cluster.before = () => undefined;
    await reconciler.reconcileOnce();

    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(1);
    expect(onWorkspaceFailed).toHaveBeenCalledTimes(1);
  });
});

describe('a triage', () => {
  async function addTriage(podChanges: Partial<ClusterPod>): Promise<string> {
    const id = await addWorkspace('look', 'running', podChanges);
    await sql.query(
      `UPDATE "Workspace" SET kind = 'triage', "agentState" = 'idle', "lastActiveAt" = $1`,
      [ago(60 * MINUTE)],
    );
    return id;
  }

  it.each<[string, Partial<ClusterPod>]>([
    ['is stopped by Kubernetes at the limit', {phase: 'Failed', reason: 'DeadlineExceeded'}],
    ['takes longer than the limit', {createdAt: ago(121 * MINUTE)}],
  ])('fails when it %s', async (_name, podChanges) => {
    const id = await addTriage(podChanges);
    const {uid} = (await cluster.getPod(`ws-${id}`)) ?? {};

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({
      state: 'failed',
      failureReason: 'Triage timed out after 2 hours',
    });
    expect(cluster.deletions).toEqual([{method: 'deletePod', name: `ws-${id}`, uid}]);
  });

  it('that failed is archived after 7 days, and its volume deleted', async () => {
    const id = await addWorkspace('look', 'failed', null);
    const setEndedAt = (endedAt: Date) =>
      sql.query(`UPDATE "Workspace" SET kind = 'triage', "endedAt" = $1`, [endedAt]);
    await setEndedAt(ago(7 * DAY - MINUTE));
    await reconciler.reconcileOnce();
    expect(await stateOf(id)).toBe('failed');
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);

    await setEndedAt(ago(7 * DAY));
    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe('archived');
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(false);
  });

  it('never falls asleep, although it seems idle', async () => {
    const id = await addTriage({createdAt: ago(119 * MINUTE)});

    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe('running');
  });
});

describe('a workspace without a pod', () => {
  it.each<[WorkspaceState, number, string | null]>([
    ['running', 4 * SECOND, null],
    ['running', 10 * SECOND, 'Pod disappeared'],
    ['starting', 170 * SECOND, null],
    ['starting', 190 * SECOND, 'Workspace pod was not created'],
  ])('that has been %s for %i ms has the failure %j', async (state, age, failureReason) => {
    const id = await addWorkspace('taxes', state, null);
    await setUpdatedAt(id, ago(age));

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({
      state: failureReason === null ? state : 'failed',
      failureReason,
    });
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
    expect(cluster.deletions).toEqual([]);
  });

  it('stays when its pod became ready after the pods were listed', async () => {
    const id = await addWorkspace('taxes', 'starting', null);
    cluster.before = async method => {
      if (method === 'listPvcs') {
        cluster.before = () => undefined;
        // Leaves `listPods` the time to answer
        await database.ping();
        addPod(id, START_VERSION);
        await sql.query(
          `UPDATE "Workspace" SET state = 'running', version = version + 1, "updatedAt" = now()`,
        );
      }
    };

    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe('running');
    expect(cluster.pods.size).toBe(1);
  });
});

it.each([
  [290 * SECOND, 'starting'],
  [310 * SECOND, 'failed'],
])('gives a pod that is %i ms old the state %s until it is ready', async (age, state) => {
  const id = await addWorkspace('taxes', 'starting', {createdAt: ago(age)});
  // As a report of the pod does, which must not extend the time it has
  await setUpdatedAt(id, new Date());

  await reconciler.reconcileOnce();

  expect(await stateOf(id)).toBe(state);
  expect(cluster.pods.has(`ws-${id}`)).toBe(state === 'starting');
  expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  if (state === 'failed') {
    expect((await findWorkspace(database, id))?.failureReason).toBe(
      'Workspace did not become ready within 5 minutes',
    );
  }
});

it.each([
  [290 * SECOND, 'starting', null],
  [
    310 * SECOND,
    'failed',
    'Not scheduled within 5 minutes: 0/3 nodes are available: 1 Insufficient memory.',
  ],
])(
  'gives a pod without a server that is %i ms old the state %s',
  async (age, state, failureReason) => {
    const id = await addWorkspace('taxes', 'starting', {
      createdAt: ago(age),
      phase: 'Pending',
      unschedulableMessage: '0/3 nodes are available: 1 Insufficient memory.',
      initContainers: [],
      containers: [],
    });

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({state, failureReason});
    expect(cluster.pods.has(`ws-${id}`)).toBe(state === 'starting');
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
  },
);

describe('a retried workspace', () => {
  /** Retries a workspace, and gives it a slot. */
  async function restart(id: string): Promise<void> {
    await retryWorkspace(database, id);
    await sql.query(
      `UPDATE "Workspace" SET state = 'starting', version = version + 1 WHERE id = $1`,
      [id],
    );
  }

  it('does not fail because of its old pod, which is deleted', async () => {
    const id = await addWorkspace('taxes', 'failed', {
      phase: 'Failed',
      createdAt: ago(60 * MINUTE),
    });
    const {uid} = (await cluster.getPod(`ws-${id}`)) ?? {};
    await restart(id);

    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe('starting');
    expect(cluster.deletions).toEqual([{method: 'deletePod', name: `ws-${id}`, uid}]);
    expect(onWorkspaceFailed).not.toHaveBeenCalled();
  });

  it.each([null, START_VERSION, START_VERSION + 2])(
    'waits for a pod of version %j that is still stopping',
    async startVersion => {
      const id = await addWorkspace('taxes', 'failed', {
        startVersion,
        phase: 'Failed',
        createdAt: ago(60 * MINUTE),
        deletionTimestamp: ago(10 * SECOND),
      });
      await restart(id);

      await reconciler.reconcileOnce();

      expect(await stateOf(id)).toBe('starting');
      expect(cluster.deletions).toEqual([]);
    },
  );

  it.each([
    [290 * SECOND, 'starting', null],
    [310 * SECOND, 'failed', 'Workspace did not become ready within 5 minutes'],
  ])(
    'whose old pod has been stopping for %i ms is %s',
    async (stoppingMs, state, failureReason) => {
      const id = await addWorkspace('taxes', 'starting', {
        createdAt: ago(60 * MINUTE),
        deletionTimestamp: ago(stoppingMs),
      });

      await reconciler.reconcileOnce();

      expect(await findWorkspace(database, id)).toMatchObject({state, failureReason});
      expect(cluster.pvcs.has(`ws-${id}`)).toBe(true);
    },
  );

  it('fails in the end when only its old pod is left', async () => {
    const id = await addWorkspace('taxes', 'starting', {startVersion: 1});

    await reconciler.reconcileOnce();

    expect(await findWorkspace(database, id)).toMatchObject({
      state: 'failed',
      failureReason: 'Workspace pod was not created',
    });
    expect(cluster.pods.size).toBe(0);
  });

  it('keeps a new pod that replaces the listed one', async () => {
    const id = await addWorkspace('taxes', 'running', {phase: 'Failed'});
    let newPod: ClusterPod | undefined;
    cluster.before = async method => {
      if (method === 'deletePod' && !newPod) {
        cluster.losePod(`ws-${id}`);
        await restart(id);
        newPod = addPod(id, START_VERSION + 4);
      }
    };

    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();

    expect(await cluster.getPod(`ws-${id}`)).toBe(newPod);
    expect(await stateOf(id)).toBe('starting');
  });

  it('is not failed by a pass that saw it before', async () => {
    const id = await addWorkspace('first', 'running', {phase: 'Failed'});
    const other = await addWorkspace('second', 'running', {phase: 'Failed'});
    onWorkspaceFailed.mockImplementation(async ({workspaceId}) => {
      // While the pass handles one, the other fails for another reason and is retried
      const next = workspaceId === id ? other : id;
      await sql.query(`UPDATE "Workspace" SET state = 'failed' WHERE id = $1`, [next]);
      cluster.losePod(`ws-${next}`);
      await restart(next);
      addPod(next, START_VERSION + 3);
    });

    await reconciler.reconcileOnce();

    expect(onWorkspaceFailed).toHaveBeenCalledTimes(1);
    expect([await stateOf(id), await stateOf(other)].toSorted()).toEqual(['failed', 'starting']);
    expect(cluster.pods.size).toBe(1);
  });
});

describe('orphans', () => {
  it.each<[WorkspaceState, boolean, boolean]>([
    ['queued', false, true],
    // The next pass ends its sleep
    ['sleeping', false, true],
    ['asleep', false, true],
    ['failed', false, true],
    ['archived', false, false],
    ['proposed', false, false],
    ['starting', true, true],
    ['running', true, true],
  ])('of a workspace that is %s: keeps its pod %s, its volume %s', async (...expected) => {
    const [state, keepsItsPod, keepsItsVolume] = expected;
    const id = await addWorkspace('taxes', state);

    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe(state);
    expect(cluster.pods.has(`ws-${id}`)).toBe(keepsItsPod);
    expect(cluster.pvcs.has(`ws-${id}`)).toBe(keepsItsVolume);
    expect(cluster.deletions.every(({uid}) => uid !== undefined)).toBe(true);
  });

  it.each([
    [50 * SECOND, 1],
    [70 * SECOND, 0],
  ])('without a workspace that are %i ms old: keeps %i', async (age, count) => {
    addPod(UNKNOWN_ID, START_VERSION, {createdAt: ago(age)});
    addPvc(UNKNOWN_ID, {createdAt: ago(age)});

    await reconciler.reconcileOnce();

    expect(cluster.pods.size).toBe(count);
    expect(cluster.pvcs.size).toBe(count);
  });

  it('of a removed workspace are deleted although its project is gone', async () => {
    const id = await addWorkspace('taxes', 'archived', {createdAt: ago(70 * SECOND)});
    addPvc(id, {createdAt: ago(70 * SECOND)});
    await deleteProject(database, 'life');

    await reconciler.reconcileOnce();

    expect([cluster.pods.size, cluster.pvcs.size]).toEqual([0, 0]);
  });

  it('are not deleted twice', async () => {
    const deletionTimestamp = new Date();
    const id = await addWorkspace('taxes', 'archived', {deletionTimestamp});
    addPvc(id, {deletionTimestamp});

    await reconciler.reconcileOnce();

    expect(cluster.deletions).toEqual([]);
  });

  it('do not hold up each other when Kubernetes refuses to delete one', async () => {
    const id = await addWorkspace('taxes', 'archived');
    await addWorkspace('other', 'archived');
    cluster.before = method => {
      if (method === 'deletePod') {
        cluster.before = () => undefined;
        throw new Error('No answer');
      }
    };

    await reconciler.reconcileOnce();
    expect([...cluster.pods.keys()]).toEqual([`ws-${id}`]);
    expect(cluster.pvcs.size).toBe(0);

    await reconciler.reconcileOnce();
    expect(cluster.pods.size).toBe(0);
  });
});

it.each(['listPods', 'listPvcs'] as const)('changes nothing when %s fails', async failing => {
  const lost = await addWorkspace('lost', 'running', null);
  await addWorkspace('crashed', 'running', {phase: 'Failed'});
  await addWorkspace('archived', 'archived');
  const before = await sql.query('SELECT * FROM "Workspace" ORDER BY id');
  cluster.before = method => {
    if (method === failing) {
      throw new Error('HTTP 410');
    }
  };

  await expect(reconciler.reconcileOnce()).rejects.toThrow('HTTP 410');

  expect((await sql.query('SELECT * FROM "Workspace" ORDER BY id')).rows).toEqual(before.rows);
  expect(cluster.deletions).toEqual([]);
  expect(onSlotsFreed).not.toHaveBeenCalled();

  cluster.before = () => undefined;
  await reconciler.reconcileOnce();
  expect(await stateOf(lost)).toBe('failed');
});

it('deletes the cooldowns that have ended, with a look once an hour', async () => {
  const addCooldown = (externalId: string, expiresAt: Date) =>
    sql.query(
      `INSERT INTO "EventCooldown"
         (id, "projectId", source, "externalId", "expiresAt", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), id, 'sentry', $1, $2, now(), now() FROM "Project"
       WHERE name = 'life'`,
      [externalId, expiresAt],
    );
  const list = async () => {
    const {rows} = await sql.query('SELECT "externalId" FROM "EventCooldown"');
    return rows.map(({externalId}) => externalId);
  };
  await addCooldown('ended', ago(SECOND));
  await addCooldown('active', ago(-MINUTE));

  await reconciler.reconcileOnce();
  expect(await list()).toEqual(['active']);

  await addCooldown('ended', ago(SECOND));
  await reconciler.reconcileOnce();
  expect(await list()).toHaveLength(2);
});

describe('the received events', () => {
  async function addEvent(dedupKey: string, receivedAt: Date): Promise<void> {
    await sql.query(
      `INSERT INTO "ReceivedEvent" (id, "dedupKey", source, "eventType", "receivedAt")
       VALUES (gen_random_uuid(), $1, 'custom', 'a', $2)`,
      [dedupKey, receivedAt],
    );
  }

  async function listEvents(): Promise<string[]> {
    const {rows} = await sql.query<{dedupKey: string}>(
      'SELECT "dedupKey" FROM "ReceivedEvent" ORDER BY "dedupKey"',
    );
    return rows.map(({dedupKey}) => dedupKey);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('are deleted after 30 days, with a look once an hour', async () => {
    await addEvent('old', ago(30 * DAY + MINUTE));
    await addEvent('recent', ago(30 * DAY - MINUTE));

    await reconciler.reconcileOnce();
    expect(await listEvents()).toEqual(['recent']);

    await addEvent('old', ago(31 * DAY));
    vi.useFakeTimers({now: Date.now() + 59 * MINUTE, toFake: ['Date']});
    await reconciler.reconcileOnce();
    expect(await listEvents()).toEqual(['old', 'recent']);

    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await reconciler.reconcileOnce();
    expect(await listEvents()).toEqual([]);
  });

  it('do not end a pass when they cannot be deleted, which the next one tries again', async () => {
    await addEvent('old', ago(31 * DAY));
    await sql.query('ALTER TABLE "ReceivedEvent" RENAME TO "Renamed"');
    try {
      await reconciler.reconcileOnce();
    } finally {
      await sql.query('ALTER TABLE "Renamed" RENAME TO "ReceivedEvent"');
    }

    await reconciler.reconcileOnce();

    expect(await listEvents()).toEqual([]);
  });
});

describe('passes', () => {
  /** Makes the next pass wait after it began, until `finish` is called. */
  function holdPass(): {begun: Promise<void>; finish: () => void} {
    const begun = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    cluster.before = async method => {
      if (method === 'listPods') {
        begun.resolve();
        await finished.promise;
      }
    };
    return {
      begun: begun.promise,
      finish() {
        finished.resolve();
      },
    };
  }

  function countPasses(): number {
    return cluster.calls.filter(method => method === 'listPods').length;
  }

  it('never run at the same time, even in two APIs', async () => {
    const {begun, finish} = holdPass();
    const pass = reconciler.reconcileOnce();
    await begun;

    await createReconciler().reconcileOnce();

    expect(countPasses()).toBe(1);
    finish();
    await pass;
    await reconciler.reconcileOnce();
    expect(countPasses()).toBe(2);
  });

  it('start at once and repeat, even after a failure', async () => {
    const id = await addWorkspace('taxes', 'running', {phase: 'Failed'});
    cluster.before = () => {
      if (countPasses() <= 2) {
        throw new Error('No answer');
      }
    };
    reconciler = createReconciler(/* intervalMs= */ 20);

    reconciler.start();

    await expect.poll(() => stateOf(id)).toBe('failed');
    await expect.poll(countPasses).toBeGreaterThan(4);
  });

  it('end with `stop`, which waits for the one that runs but not for its changes', async () => {
    await addWorkspace('archived', 'archived');
    const id = await addWorkspace('crashed', 'running', {phase: 'Failed'});
    const {begun, finish} = holdPass();
    reconciler = createReconciler(/* intervalMs= */ 1);
    reconciler.start();
    await begun;

    let isStopped = false;
    const stopping = reconciler.stop().then(() => {
      isStopped = true;
    });
    await database.ping();
    expect(isStopped).toBe(false);
    finish();
    await stopping;

    expect(await stateOf(id)).toBe('running');
    expect(cluster.deletions).toEqual([]);
    await new Promise(resolve => {
      setTimeout(resolve, 50);
    });
    expect(countPasses()).toBe(1);
  });

  it('do not start again with a second `start`', async () => {
    await addWorkspace('taxes', 'running', {phase: 'Failed'});
    reconciler.start();
    await expect.poll(() => onSlotsFreed.mock.calls.length).toBe(1);
    await database.ping();

    reconciler.start();
    await reconciler.stop();

    expect(countPasses()).toBe(1);
  });

  it('do not start after `stop`', async () => {
    await reconciler.stop();

    reconciler.start();
    await database.ping();

    expect(cluster.calls).toEqual([]);
  });
});

describe('with the jobs', () => {
  beforeEach(() => {
    onSlotsFreed.mockImplementation(() => manager.requestSchedule());
  });

  async function create(name: string, project = 'life'): Promise<string> {
    return (await manager.create({project, name}))?.id ?? '';
  }

  /** Waits until the pod of a workspace exists, and returns its token. */
  async function waitForToken(id: string): Promise<string> {
    await expect.poll(() => cluster.pods.has(`ws-${id}`)).toBe(true);
    const env = cluster.pods.get(`ws-${id}`)?.spec.containers[0]?.env ?? [];
    return env.find(({name}) => name === 'SOFA_WORKSPACE_TOKEN')?.value ?? '';
  }

  async function report(token: string): Promise<number> {
    const response = await createInternalApp({
      database,
      workspaces: manager,
      podCommands: new PodCommandCoordinator(),
      github: null,
    }).request('/internal/report', {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`},
      body: JSON.stringify({ready: true, agentState: 'idle'}),
    });
    return response.status;
  }

  /** Makes jobs that wait to try again run now. */
  async function hurry(): Promise<void> {
    await sql.query(`UPDATE pgboss.job SET start_after = now() WHERE state = 'retry'`);
  }

  it('starts a workspace that waits once another one crashes, then retries that one', async () => {
    await sql.query('UPDATE "Project" SET "maxWorkspaces" = 1');
    await manager.start();
    const first = await create('first', 'watch_club');
    const second = await create('second', 'watch_club');
    const token = await waitForToken(first);
    expect(await report(token)).toBe(200);
    expect(await stateOf(second)).toBe('queued');
    const pvc = cluster.pvcs.get(`ws-${first}`);
    cluster.changePod(`ws-${first}`, withContainer('workspace', OOM_KILLED));

    await reconciler.reconcileOnce();

    expect(await stateOf(first)).toBe('failed');
    expect(await report(token)).toBe(401);
    await waitForToken(second);

    await manager.retry('first');
    await manager.remove('second');
    expect(await report(await waitForToken(first))).toBe(200);
    await reconciler.reconcileOnce();
    expect(await stateOf(first)).toBe('running');
    expect(cluster.pvcs.get(`ws-${first}`)).toBe(pvc);
  });

  it('recovers from a crash of the API during a start', async () => {
    // The API got as far as the volume, and its job is lost
    const id = await create('taxes');
    await sql.query(`UPDATE "Workspace" SET state = 'starting', version = 2`);
    await setUpdatedAt(id, ago(10 * MINUTE));
    addPvc(id);

    await manager.start();
    await reconciler.reconcileOnce();

    expect(await stateOf(id)).toBe('failed');
    await manager.retry('taxes');
    expect(await report(await waitForToken(id))).toBe(200);
    await reconciler.reconcileOnce();
    expect(await stateOf(id)).toBe('running');
  });

  it('lets the job of a start that a crash interrupted finish', async () => {
    cluster.before = method => {
      if (method === 'createPod') {
        throw new Error('The API crashed');
      }
    };
    await manager.start();
    const id = await create('taxes');
    await expect.poll(() => cluster.calls).toContain('createPod');
    await manager.stop();
    cluster.before = () => undefined;

    manager = createTestManager(database, cluster, {onWorkspaceFailed});
    await manager.start();
    await reconciler.reconcileOnce();
    expect(await stateOf(id)).toBe('starting');
    await expect
      .poll(async () => {
        await hurry();
        return cluster.pods.has(`ws-${id}`);
      })
      .toBe(true);

    expect(await report(await waitForToken(id))).toBe(200);
    expect(onWorkspaceFailed).not.toHaveBeenCalled();
  });

  it('recovers from a crash of the API during a removal', async () => {
    // The workspace is archived, but the API stopped before it asked Kubernetes for anything
    await addWorkspace('taxes', 'archived');

    await manager.start();
    await reconciler.reconcileOnce();

    expect(cluster.deletions.map(({method}) => method)).toEqual(['deletePod', 'deletePvc']);
    expect(cluster.pods.size).toBe(0);
    expect(cluster.pvcs.size).toBe(0);
  });
});
