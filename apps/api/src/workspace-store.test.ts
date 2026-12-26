import type {WorkspaceReport} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createProject} from './project-store.ts';
import {
  authenticateWorkspace,
  createWorkspace,
  type FailableWorkspace,
  type FailureListeners,
  fillSlots,
  findProjectWorkspaceDetail,
  findWorkspace,
  findWorkspaceByPreviewToken,
  findWorkspacePreviews,
  issueToken,
  markWorkspaceFailed,
  type OnWorkspaceFailed,
  type OnWorkspaceWaiting,
  recordReport,
  retryWorkspace,
  sleepWorkspace,
} from './workspace-store.ts';

let database: Database;
let onWorkspaceFailed: ReturnType<typeof vi.fn<OnWorkspaceFailed>>;
let listeners: FailureListeners;
let onWorkspaceWaiting: ReturnType<typeof vi.fn<OnWorkspaceWaiting>>;
/** The workspace `taxes`, in the version in which it is `starting`. */
let starting: FailableWorkspace;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  onWorkspaceFailed = vi.fn<OnWorkspaceFailed>();
  listeners = {onWorkspaceFailed, onSchedulePaused: () => undefined};
  onWorkspaceWaiting = vi.fn<OnWorkspaceWaiting>();
  await createProject(
    database,
    projectConfig({name: 'life', previews: [{name: 'web', port: 5173}]}),
  );
  await createWorkspace(database, {project: 'life', name: 'taxes'});
  await fillSlots(database, async (_transaction, workspace) => {
    starting = {...workspace, state: 'starting'};
  });
  token = (await issueToken(database, starting)) ?? '';
});

afterEach(async () => {
  await database.close();
});

/** Reports as the pod of the workspace. */
async function report(fields: WorkspaceReport): Promise<boolean> {
  const workspace = await authenticateWorkspace(database, token);
  if (!workspace) {
    throw new Error('The token does not work');
  }
  return recordReport(database, workspace, fields, onWorkspaceWaiting);
}

/** Makes the workspace `running`. */
async function run(): Promise<FailableWorkspace> {
  await report({ready: true, agentState: 'waiting', waitingFor: 'Which year?'});
  return {id: starting.id, version: starting.version + 1, state: 'running'};
}

it('fails a running workspace, resets its agent and revokes its token', async () => {
  const workspace = await run();

  const isFailed = await markWorkspaceFailed(database, workspace, 'Out of memory', listeners);

  expect(isFailed).toBe(true);
  expect(await findWorkspace(database, 'taxes')).toMatchObject({
    state: 'failed',
    failureReason: 'Out of memory',
    agentState: 'idle',
    waitingFor: null,
  });
  expect(await authenticateWorkspace(database, token)).toBeNull();
  expect(onWorkspaceFailed.mock.calls).toEqual([
    [
      {
        workspaceId: workspace.id,
        workspaceName: 'taxes',
        projectName: 'life',
        failureReason: 'Out of memory',
        occurredAt: expect.any(Date),
      },
    ],
  ]);
});

it('keeps the time of the first start only', async () => {
  const readFirstStart = async () => {
    const workspace = await database.run(client =>
      client.orm.public.Workspace.select('firstStartedAt').first(),
    );
    return workspace?.firstStartedAt;
  };
  expect(await readFirstStart()).toBeNull();

  const running = await run();
  const firstStartedAt = await readFirstStart();
  expect(firstStartedAt).toBeInstanceOf(Date);

  await markWorkspaceFailed(database, running, 'Out of memory', listeners);
  await retryWorkspace(database, 'taxes');
  await fillSlots(database, async (_transaction, workspace) => {
    starting = {...workspace, state: 'starting'};
  });
  token = (await issueToken(database, starting)) ?? '';
  await run();
  expect(await readFirstStart()).toEqual(firstStartedAt);
});

it('fails a workspace once, however many notice', async () => {
  const results = await Promise.all(
    Array.from({length: 5}, () =>
      markWorkspaceFailed(database, starting, 'Pod disappeared', listeners),
    ),
  );

  expect(results.filter(isFailed => isFailed)).toHaveLength(1);
  expect(onWorkspaceFailed).toHaveBeenCalledTimes(1);
});

it('leaves a workspace that has changed since alone', async () => {
  const running = await run();
  const outdated: FailableWorkspace[] = [
    starting,
    {...starting, state: 'running'},
    {...running, state: 'starting'},
  ];

  for (const workspace of outdated) {
    expect(await markWorkspaceFailed(database, workspace, 'Too late', listeners)).toBe(false);
  }

  expect(await findWorkspace(database, 'taxes')).toMatchObject({
    state: 'running',
    failureReason: null,
  });
  expect(onWorkspaceFailed).not.toHaveBeenCalled();
});

it('keeps the reason to a short line without control characters', async () => {
  const failureReason = ` Pod\r\n\tevicted:\u0000\u001b[31m ${'x'.repeat(600)}`;

  await markWorkspaceFailed(database, starting, failureReason, listeners);

  const reason = (await findWorkspace(database, 'taxes'))?.failureReason;
  expect(reason).toBe(`Pod evicted: [31m ${'x'.repeat(600)}`.slice(0, 500));
});

it('finds a workspace and its previews by its preview token only', async () => {
  const previewToken = (await findWorkspacePreviews(database, 'taxes'))?.previewToken ?? '';
  expect(previewToken).toMatch(/^[0-9a-f]{32}$/);

  expect(await findWorkspaceByPreviewToken(database, previewToken)).toEqual({
    id: starting.id,
    name: 'taxes',
    state: 'starting',
    version: starting.version,
    previews: [{name: 'web', port: 5173}],
  });
  for (const other of ['', previewToken.slice(1), `${previewToken}0`, '0'.repeat(32)]) {
    expect(await findWorkspaceByPreviewToken(database, other)).toBeNull();
  }
});

it.each([
  () => {
    throw new Error('No network');
  },
  () => Promise.reject(new Error('No network')),
])('fails the workspace although the alert fails', async alert => {
  const isFailed = await markWorkspaceFailed(database, starting, 'Pod disappeared', {
    ...listeners,
    onWorkspaceFailed: alert,
  });

  expect(isFailed).toBe(true);
  expect((await findWorkspace(database, 'taxes'))?.state).toBe('failed');
});

describe('recordReport', () => {
  it('announces a wait once, however often it is reported, and again after more work', async () => {
    await report({ready: true, agentState: 'working'});
    expect(onWorkspaceWaiting).not.toHaveBeenCalled();

    await report({agentState: 'waiting', waitingFor: 'Which year?'});
    await report({agentState: 'waiting', waitingFor: 'Which year?'});
    await report({agentState: 'waiting', waitingFor: 'Which month?', activity: true});
    await report({ready: true, agentState: 'waiting'});
    // Without the question
    expect(onWorkspaceWaiting.mock.calls).toEqual([
      [{workspaceId: starting.id, workspaceName: 'taxes', projectName: 'life'}],
    ]);

    await report({agentState: 'working'});
    await report({agentState: 'waiting', waitingFor: 'Which year?'});
    expect(onWorkspaceWaiting).toHaveBeenCalledTimes(2);
  });

  it('announces a wait from before the workspace ran once it does', async () => {
    await report({ready: false, agentState: 'waiting', waitingFor: 'Which year?'});
    await report({agentState: 'waiting', waitingFor: 'Which year?'});
    expect(onWorkspaceWaiting).not.toHaveBeenCalled();
    expect((await findWorkspace(database, 'taxes'))?.state).toBe('starting');

    await report({ready: true, agentState: 'waiting', waitingFor: 'Which year?'});
    expect(onWorkspaceWaiting).toHaveBeenCalledTimes(1);
    expect((await findWorkspace(database, 'taxes'))?.state).toBe('running');
  });

  it('starts the workspace and announces its wait once with concurrent reports', async () => {
    const results = await Promise.all(
      Array.from({length: 5}, () => report({ready: true, agentState: 'waiting'})),
    );

    expect(results).toEqual(Array.from({length: 5}, () => true));
    expect(onWorkspaceWaiting).toHaveBeenCalledTimes(1);
    // Fails if the version is another one
    const running: FailableWorkspace = {
      ...starting,
      version: starting.version + 1,
      state: 'running',
    };
    expect(await markWorkspaceFailed(database, running, 'Lost', listeners)).toBe(true);
  });

  it.each([
    () => {
      throw new Error('No network');
    },
    () => Promise.reject(new Error('No network')),
  ])('stores the report although the alert fails', async alert => {
    onWorkspaceWaiting.mockImplementation(alert);

    expect(await report({ready: true, agentState: 'waiting', waitingFor: 'Which year?'})).toBe(
      true,
    );

    expect(await findWorkspace(database, 'taxes')).toMatchObject({
      state: 'running',
      agentState: 'waiting',
      waitingFor: 'Which year?',
    });
  });

  it("keeps Pi's last output through later reports and sleep", async () => {
    await run();
    const projectId = (await authenticateWorkspace(database, token))?.projectId ?? '';
    const readOutput = async () => {
      const detail = await findProjectWorkspaceDetail(database, projectId, 'taxes');
      return [detail?.workspace.state, detail?.lastOutput];
    };
    await report({agentState: 'done', lastOutput: 'It works'});
    await report({agentState: 'idle'});
    expect(await readOutput()).toEqual(['running', 'It works']);

    await sleepWorkspace(database, 'taxes');
    expect(await readOutput()).toEqual(['sleeping', 'It works']);
  });

  it('changes nothing if the workspace stopped since its pod authenticated', async () => {
    const running = await run();
    const workspace = await authenticateWorkspace(database, token);
    onWorkspaceWaiting.mockClear();
    await markWorkspaceFailed(database, running, 'Pod disappeared', listeners);

    const isRecorded =
      workspace &&
      (await recordReport(database, workspace, {agentState: 'waiting'}, onWorkspaceWaiting));

    expect(isRecorded).toBe(false);
    expect(onWorkspaceWaiting).not.toHaveBeenCalled();
    expect((await findWorkspace(database, 'taxes'))?.agentState).toBe('idle');
  });

  it('does not wait for a transaction that locks its project', async () => {
    const sql = new Client({connectionString: databaseUrl()});
    await sql.connect();
    try {
      await sql.query('BEGIN');
      await sql.query('SELECT FROM "Project" FOR UPDATE');

      expect(await report({ready: true, agentState: 'waiting'})).toBe(true);
      expect(onWorkspaceWaiting).toHaveBeenCalledTimes(1);
    } finally {
      await sql.end();
    }
  });
});
