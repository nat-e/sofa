import {ProjectConfigSchema} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createProject} from './project-store.ts';
import {
  authenticateWorkspace,
  createWorkspace,
  type FailableWorkspace,
  fillSlots,
  findWorkspace,
  findWorkspaceByPreviewToken,
  findWorkspacePreviews,
  issueToken,
  markWorkspaceFailed,
  type OnWorkspaceFailed,
  recordReport,
  retryWorkspace,
} from './workspace-store.ts';

let database: Database;
let onWorkspaceFailed: ReturnType<typeof vi.fn<OnWorkspaceFailed>>;
/** The workspace `taxes`, in the version in which it is `starting`. */
let starting: FailableWorkspace;
let token: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  onWorkspaceFailed = vi.fn<OnWorkspaceFailed>();
  await createProject(
    database,
    ProjectConfigSchema.parse({name: 'life', previews: [{name: 'web', port: 5173}]}),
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

/** Reports as the pod of the workspace, which is then `running`. */
async function run(): Promise<FailableWorkspace> {
  const workspace = await authenticateWorkspace(database, token);
  if (!workspace) {
    throw new Error('The token does not work');
  }
  await recordReport(database, workspace, {
    ready: true,
    agentState: 'waiting',
    waitingFor: 'Which year?',
  });
  return {id: starting.id, version: starting.version + 1, state: 'running'};
}

it('fails a running workspace, resets its agent and revokes its token', async () => {
  const workspace = await run();

  const isFailed = await markWorkspaceFailed(
    database,
    workspace,
    'Out of memory',
    onWorkspaceFailed,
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

  await markWorkspaceFailed(database, running, 'Out of memory', onWorkspaceFailed);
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
      markWorkspaceFailed(database, starting, 'Pod disappeared', onWorkspaceFailed),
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
    expect(await markWorkspaceFailed(database, workspace, 'Too late', onWorkspaceFailed)).toBe(
      false,
    );
  }

  expect(await findWorkspace(database, 'taxes')).toMatchObject({
    state: 'running',
    failureReason: null,
  });
  expect(onWorkspaceFailed).not.toHaveBeenCalled();
});

it('keeps the reason to a short line without control characters', async () => {
  const failureReason = ` Pod\r\n\tevicted:\u0000\u001b[31m ${'x'.repeat(600)}`;

  await markWorkspaceFailed(database, starting, failureReason, onWorkspaceFailed);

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
  const isFailed = await markWorkspaceFailed(database, starting, 'Pod disappeared', alert);

  expect(isFailed).toBe(true);
  expect((await findWorkspace(database, 'taxes'))?.state).toBe('failed');
});
