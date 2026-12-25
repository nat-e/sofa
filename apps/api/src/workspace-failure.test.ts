import {ProjectConfigSchema} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createProject} from './project-store.ts';
import {markWorkspaceFailed, type OnWorkspaceFailed} from './workspace-failure.ts';
import {
  authenticateWorkspace,
  createWorkspace,
  fillSlots,
  findWorkspace,
  issueToken,
  recordReport,
  type WorkspaceVersion,
} from './workspace-store.ts';

let database: Database;
let onWorkspaceFailed: ReturnType<typeof vi.fn<OnWorkspaceFailed>>;
/** The version in which the workspace `taxes` is `starting`. */
let starting: WorkspaceVersion;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  onWorkspaceFailed = vi.fn<OnWorkspaceFailed>();
  await createProject(database, ProjectConfigSchema.parse({name: 'life'}));
  await createWorkspace(database, {project: 'life', name: 'taxes'});
  await fillSlots(database, async (_transaction, workspace) => {
    starting = workspace;
  });
  token = (await issueToken(database, starting)) ?? '';
});

afterEach(async () => {
  await database.close();
});

/** Reports as the pod of the workspace, which is then `running`. */
async function run(): Promise<WorkspaceVersion> {
  const workspace = await authenticateWorkspace(database, token);
  if (!workspace) {
    throw new Error('The token does not work');
  }
  await recordReport(database, workspace, {
    ready: true,
    agentState: 'waiting',
    waitingFor: 'Which year?',
  });
  return {id: starting.id, version: starting.version + 1};
}

it('fails a running workspace, resets its agent and revokes its token', async () => {
  const workspace = await run();

  const isFailed = await markWorkspaceFailed(
    {database, onWorkspaceFailed},
    {workspace, expectedState: 'running', failureReason: 'Out of memory'},
  );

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

it('fails a workspace once, however many notice', async () => {
  const failure = {
    workspace: starting,
    expectedState: 'starting',
    failureReason: 'Pod disappeared',
  } as const;

  const results = await Promise.all(
    Array.from({length: 5}, () => markWorkspaceFailed({database, onWorkspaceFailed}, failure)),
  );

  expect(results.filter(isFailed => isFailed)).toHaveLength(1);
  expect(onWorkspaceFailed).toHaveBeenCalledTimes(1);
});

it('leaves a workspace that has changed since alone', async () => {
  const running = await run();
  const dependencies = {database, onWorkspaceFailed};
  const failureReason = 'Too late';

  for (const failure of [
    {workspace: starting, expectedState: 'starting', failureReason},
    {workspace: starting, expectedState: 'running', failureReason},
    {workspace: running, expectedState: 'starting', failureReason},
  ] as const) {
    expect(await markWorkspaceFailed(dependencies, failure)).toBe(false);
  }

  expect(await findWorkspace(database, 'taxes')).toMatchObject({
    state: 'running',
    failureReason: null,
  });
  expect(onWorkspaceFailed).not.toHaveBeenCalled();
});

it('keeps the reason to a short line without control characters', async () => {
  const failureReason = ` Pod\r\n\tevicted:\u0000\u001b[31m ${'x'.repeat(600)}`;

  await markWorkspaceFailed(
    {database, onWorkspaceFailed},
    {workspace: starting, expectedState: 'starting', failureReason},
  );

  const reason = (await findWorkspace(database, 'taxes'))?.failureReason;
  expect(reason).toBe(`Pod evicted: [31m ${'x'.repeat(600)}`.slice(0, 500));
});

it.each([
  () => {
    throw new Error('No network');
  },
  () => Promise.reject(new Error('No network')),
])('fails the workspace although the alert fails', async alert => {
  const isFailed = await markWorkspaceFailed(
    {database, onWorkspaceFailed: alert},
    {workspace: starting, expectedState: 'starting', failureReason: 'Pod disappeared'},
  );

  expect(isFailed).toBe(true);
  expect((await findWorkspace(database, 'taxes'))?.state).toBe('failed');
});
