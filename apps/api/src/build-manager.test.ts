import {existsSync} from 'node:fs';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {serve} from '@hono/node-server';
import type {PodCommand, WorkspaceKind, WorkspaceState} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {projectConfig} from '../test/fixtures.ts';
import {BuildManager, type BuildStatus, type BuildTimings} from './build-manager.ts';
import type {BuildWish} from './build-store.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject, deleteProject} from './project-store.ts';
import {hashToken} from './token.ts';
import {createWorkspace, findWorkspace, listPendingMessages} from './workspace-store.ts';

const NEVER = new AbortController().signal;
const WISH = {
  platform: 'ios',
  real: false,
  command: 'make',
  output: 'build/*.app',
} satisfies BuildWish;
const APK_WISH = {...WISH, platform: 'android', output: 'build/*.apk'} satisfies BuildWish;
const REAL_WISH = {...APK_WISH, real: true} satisfies BuildWish;
const APP = '/builds/1/app.app';

/** A workspace that runs, with the token of its pod. */
interface TestWorkspace {
  workspaceId: string;
  workspaceName: string;
  projectId: string;
  token: string;
}

let database: Database;
let sql: Client;
let workspaces: TestManager;
let commands: PodCommandCoordinator;
let builds: BuildManager;
let privateApp: Hono;
let internalApp: Hono;
let sourcesFolder: string;
let projectId: string;
let macAlerts: number;

beforeEach(async () => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  sourcesFolder = join(await mkdtemp(join(tmpdir(), 'sofa-builds-')), 'sources');
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  projectId = await addProject('life');
  workspaces = createTestManager(database, new FakeCluster(), {
    onWorkspaceRevoked(id) {
      commands.revokeWorkspace(id);
      builds.onWorkspaceStopped();
    },
  });
  macAlerts = 0;
  await startBuilds();
  await builds.nextBuild('x86_64', 0, NEVER);
});

afterEach(async () => {
  commands.close();
  await builds.stop();
  await workspaces.stop();
  await database.close();
  await sql.end();
  await rm(join(sourcesFolder, '..'), {recursive: true});
  vi.restoreAllMocks();
});

/** Starts the manager and the apps, as when the API starts. */
async function startBuilds(timings: Partial<BuildTimings> = {}): Promise<void> {
  commands = new PodCommandCoordinator();
  builds = new BuildManager({
    database,
    workspaces,
    commands,
    sourcesFolder,
    onMacAway() {
      macAlerts++;
    },
    timings: {passIntervalMs: 20, statusWaitMs: 200, ...timings},
  });
  await builds.start();
  const {schedules, events} = workspaces;
  privateApp = createPrivateApp({
    ...{database, workspaces, schedules, events, podCommands: commands, builds},
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    workspaces,
    podCommands: commands,
    github: null,
    builds,
  });
}

async function restartBuilds(timings: Partial<BuildTimings> = {}): Promise<void> {
  commands.close();
  await builds.stop();
  await startBuilds(timings);
}

async function addProject(name: string): Promise<string> {
  const repos = ['app', 'docs'].map(repo => ({
    name: repo,
    url: `https://github.com/a/${repo}.git`,
  }));
  return (await createProject(database, projectConfig({name, repos}))).id;
}

/** Creates a workspace that runs. */
async function add(
  name: string,
  {project = 'life', kind = 'task'}: {project?: string; kind?: WorkspaceKind} = {},
): Promise<TestWorkspace> {
  const workspace = await createWorkspace(database, {project, name, prompt: 'Test'});
  const workspaceId = workspace?.id ?? '';
  const token = `token-${name}`;
  const {rows} = await sql.query(
    `UPDATE "Workspace" SET kind = $2, state = 'running', "tokenHash" = $3 WHERE id = $1
     RETURNING "projectId"`,
    [workspaceId, kind, hashToken(token)],
  );
  return {workspaceId, workspaceName: name, projectId: rows[0].projectId, token};
}

async function setState({workspaceId}: TestWorkspace, state: WorkspaceState): Promise<void> {
  const endedAt = state === 'failed' || state === 'archived' ? new Date() : null;
  await sql.query('UPDATE "Workspace" SET state = $2, "endedAt" = $3 WHERE id = $1', [
    ...[workspaceId, state, endedAt],
  ]);
}

/** Sends the source of a build as the pod of a workspace, and returns the HTTP status. */
async function upload({token}: TestWorkspace, id: string, body = 'files'): Promise<number> {
  const response = await internalApp.request(`/internal/builds/${id}/source`, {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`},
    body,
  });
  return response.status;
}

/** Requests a build and sends its source. Returns its ID. */
async function queue(workspace: TestWorkspace, fields: Partial<BuildWish> = {}): Promise<string> {
  const {build} = await builds.request(workspace, {...WISH, ...fields});
  expect(await upload(workspace, build.id)).toBe(200);
  return build.id;
}

async function mac(path: string, body?: object): Promise<Response> {
  const response = await privateApp.request(`/mac/${path}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  return response;
}

/** Takes the next build as the Mac, with its source, and returns its ID. */
async function run(): Promise<string> {
  const {id} = await (await mac('next?cpu=x86_64')).json();
  expect(await (await mac(`builds/${id}/source`)).text()).toBe('files');
  return id;
}

async function succeed(id: string): Promise<void> {
  expect((await mac(`builds/${id}/result`, {ok: true, outputPath: APP})).status).toBe(200);
}

function look(workspace: TestWorkspace, id: string, signal = NEVER): Promise<BuildStatus> {
  return builds.waitForChange(workspace, id, signal);
}

async function stateOf(id: string): Promise<{state: string; error: string | null}> {
  const {rows} = await sql.query('SELECT state, error FROM "Build" WHERE id = $1', [id]);
  return rows[0];
}

/** Returns the texts of the messages that wait for a workspace. */
async function messagesOf({workspaceId}: TestWorkspace): Promise<string[]> {
  return (await listPendingMessages(database, workspaceId)).map(({text}) => text);
}

/** Waits until a workspace has one message, and returns it. */
async function messageOf(workspace: TestWorkspace): Promise<string> {
  await expect.poll(() => messagesOf(workspace)).toHaveLength(1);
  return (await messagesOf(workspace))[0] ?? '';
}

/** Lets a few passes go by. */
async function pass(): Promise<void> {
  await new Promise(resolve => {
    setTimeout(resolve, 150);
  });
}

describe('a build', () => {
  it('goes from the files of the workspace to an app, and tells the workspace', async () => {
    const a = await add('a');
    const command = commands.nextCommand(a.workspaceId, NEVER);

    const {build, position} = await builds.request(a, {...WISH, repo: 'docs', folder: 'ios'});
    const {id} = build;
    expect(position).toBe(1);
    expect(await command).toMatchObject({type: 'send-source', buildId: id, repo: 'docs'});
    expect(await stateOf(id)).toMatchObject({state: 'uploading'});
    expect((await mac('next?cpu=x86_64')).status).toBe(204);

    expect(await upload(a, id)).toBe(200);
    expect(await stateOf(id)).toMatchObject({state: 'queued'});
    expect(await (await mac('next?cpu=x86_64')).json()).toEqual({
      ...{id, workspaceId: a.workspaceId, platform: 'ios', cpu: 'x86_64'},
      ...{repo: 'docs', folder: 'ios', command: 'make', output: 'build/*.app'},
    });

    expect(await (await mac(`builds/${id}/source`)).text()).toBe('files');
    expect(await stateOf(id)).toMatchObject({state: 'running'});
    await expect.poll(() => readdir(sourcesFolder)).toEqual([]);

    await succeed(id);
    expect(await messageOf(a)).toBe(
      `The build ${id} for ios has succeeded. Install it with phone_install.`,
    );
    const phone = {platform: 'ios', real: false, cpu: 'x86_64'} as const;
    expect(await builds.findApp(a, id, phone)).toBe(APP);
    await pass();
    expect(await messagesOf(a)).toHaveLength(1);
  });

  it('uses the first repo by default', async () => {
    const a = await add('a');
    const command = commands.nextCommand(a.workspaceId, NEVER);
    await builds.request(a, WISH);

    expect(await command).toMatchObject({repo: 'app'});
  });

  it('is refused without a Mac, for an unknown repo, and once too many wait', async () => {
    const a = await add('a');
    await expect(builds.request(a, {...WISH, repo: 'other'})).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
    });
    for (let count = 0; count < 4; count++) {
      await builds.request(a, WISH);
    }
    await expect(builds.request(a, WISH)).rejects.toMatchObject({code: 'BUILD_LIMIT_REACHED'});

    await sql.query('DELETE FROM "LastMac"');
    await expect(builds.request(await add('b'), WISH)).rejects.toMatchObject({code: 'NO_MAC'});
  });

  it('is refused to a workspace that does not run', async () => {
    const a = await add('a');
    await setState(a, 'sleeping');

    await expect(builds.request(a, WISH)).rejects.toMatchObject({code: 'WORKSPACE_NOT_RUNNING'});
  });

  it('can be asked for while the Mac is off, for the processor that it had', async () => {
    await restartBuilds({macTimeoutMs: 0});

    const {build, isMacAway} = await builds.request(await add('a'), WISH);

    expect(isMacAway).toBe(true);
    expect(build).toMatchObject({cpu: 'x86_64', state: 'uploading'});
  });

  it('only goes to a Mac with its processor', async () => {
    const id = await queue(await add('a'));

    expect((await mac('next?cpu=arm64')).status).toBe(204);
    expect(await (await mac('next?cpu=x86_64')).json()).toMatchObject({id});
  });

  it('is served in order, and says its place', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const first = await queue(a);
    const second = await queue(b);

    expect(await look(b, second)).toMatchObject({position: 2});
    expect(await run()).toBe(first);
    expect(await look(b, second)).toMatchObject({position: 2});
    await succeed(first);
    expect(await look(b, second)).toMatchObject({position: 1});
  });
});

describe('a build for the real Android phone', () => {
  it('runs on an Intel Mac, for arm64, next to one for the emulator with the same label', async () => {
    const a = await add('a');
    const emulator = await queue(a, {...APK_WISH, label: 'abc'});
    const real = await queue(a, {...REAL_WISH, label: 'abc'});
    expect(real).not.toBe(emulator);
    expect((await builds.request(a, {...REAL_WISH, label: 'abc'})).build.id).toBe(real);

    expect(await (await mac('next?cpu=x86_64')).json()).toMatchObject({
      id: emulator,
      cpu: 'x86_64',
    });
    await succeed(await run());
    expect(await (await mac('next?cpu=x86_64')).json()).toMatchObject({
      ...{id: real, platform: 'android', cpu: 'arm64'},
    });
    await succeed(await run());

    const phone = {platform: 'android', real: true, cpu: 'arm64'} as const;
    expect(await builds.findApp(a, real, phone)).toBe(APP);
    await expect(builds.findApp(a, emulator, phone)).rejects.toMatchObject({
      code: 'BUILD_NOT_FOUND',
      message: expect.stringContaining('Rebuild with real: true'),
    });
  });

  it('waits in one line with the others that the Mac can run', async () => {
    const [a, b] = [await add('a'), await add('b')];
    // For simulators of another Mac, which this one leaves alone
    const id = await queue(b);
    await sql.query(`UPDATE "Build" SET cpu = 'arm64' WHERE id = $1`, [id]);
    const first = await queue(a);
    const second = await queue(a, REAL_WISH);
    const third = await queue(b);

    expect(await look(a, first)).toMatchObject({position: 1});
    expect(await look(a, second)).toMatchObject({position: 2});
    expect(await look(b, third)).toMatchObject({position: 3});
    for (const next of [first, second, third]) {
      expect(await run()).toBe(next);
      await succeed(next);
    }
    expect((await mac('next?cpu=x86_64')).status).toBe(204);
  });

  it('fails if the Mac restarts, but not one for simulators of another Mac', async () => {
    const a = await add('a');
    const real = await queue(a, REAL_WISH);
    await run();
    const other = await queue(a);
    await sql.query(`UPDATE "Build" SET cpu = 'arm64', state = 'running' WHERE id = $1`, [other]);

    await mac('next?cpu=x86_64');

    expect(await stateOf(real)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('The Mac restarted during the build'),
    });
    expect(await stateOf(other)).toMatchObject({state: 'running'});
  });

  it('is refused if no Mac was ever connected', async () => {
    await sql.query('DELETE FROM "LastMac"');

    await expect(builds.request(await add('a'), REAL_WISH)).rejects.toMatchObject({code: 'NO_MAC'});
  });
});

describe('the source', () => {
  it('is refused from another workspace, twice, or for an unknown build', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const {build} = await builds.request(a, WISH);

    expect(await upload(b, build.id)).toBe(404);
    expect(await upload(a, 'other')).toBe(404);
    expect(await upload({...a, token: 'other'}, build.id)).toBe(401);
    expect(await upload(a, build.id)).toBe(200);
    expect(await upload(a, build.id, 'other files')).toBe(404);
    expect(await readdir(sourcesFolder)).toHaveLength(1);
    await run();
  });

  it('is refused if it is too large, and leaves no file', async () => {
    const a = await add('a');
    const {build} = await builds.request(a, WISH);
    const chunk = Buffer.alloc(50 * 1024 * 1024);
    async function* endless() {
      while (true) {
        yield chunk;
      }
    }

    expect(await builds.receiveSource(a.workspaceId, build.id, endless())).toBe('too-large');
    expect(await readdir(sourcesFolder)).toEqual([]);
  });

  it('must come in time', async () => {
    await restartBuilds({uploadMs: 100});
    const a = await add('a');
    const {build} = await builds.request(a, WISH);

    expect(await messageOf(a)).toContain('did not send its files in time');
    expect(await stateOf(build.id)).toMatchObject({state: 'failed'});
    expect(await upload(a, build.id)).toBe(404);
  });

  it('fails the build if the workspace cannot send it, with its reason', async () => {
    const a = await add('a');
    const pod = commands.nextCommand(a.workspaceId, NEVER);
    await builds.request(a, WISH);
    const command: PodCommand | null = await pod;
    commands.settle(a.workspaceId, command?.id ?? '', {ok: false, error: 'No\nfiles'});

    expect(await messageOf(a)).toContain('has failed: No files.');
  });

  it('breaks off for the Mac if the build is cancelled meanwhile', async () => {
    const a = await add('a');
    const id = await queue(a);
    const server = serve({fetch: privateApp.fetch, port: 0});
    onTestFinished(() => {
      server.close();
    });
    await vi.waitFor(() => {
      expect(server.listening).toBe(true);
    });
    const address = server.address();
    const port = typeof address === 'object' ? address?.port : 0;
    // Before a pass can delete the files
    await builds.stop();
    await sql.query(`UPDATE "Build" SET state = 'cancelled'`);

    const response = await fetch(`http://localhost:${port}/mac/builds/${id}/source`);
    await expect(response.arrayBuffer()).rejects.toThrow();
  });
});

describe('a label', () => {
  const LABELLED = {...WISH, label: 'abc'};

  it('is built once for two workspaces that ask at the same time, and tells both', async () => {
    const [a, b, c] = [await add('a'), await add('b'), await add('c')];
    const both = await Promise.all([builds.request(a, LABELLED), builds.request(b, LABELLED)]);
    const [id] = both.map(({build}) => build.id);
    expect(both[1].build.id).toBe(id);
    const {rows} = await sql.query('SELECT "workspaceId" FROM "Build"');
    expect(rows).toHaveLength(1);
    const owner = rows[0].workspaceId === a.workspaceId ? a : b;

    expect(await upload(owner, id ?? '')).toBe(200);
    await succeed(await run());

    expect(await messageOf(a)).toContain('has succeeded');
    expect(await messageOf(b)).toContain('has succeeded');
    // A third one gets it at once
    expect((await builds.request(c, LABELLED)).build).toMatchObject({id, state: 'succeeded'});
    await pass();
    expect(await messagesOf(c)).toEqual([]);
  });

  it('goes on when the workspace that asked first is removed', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const id = await queue(a, LABELLED);
    await builds.request(b, LABELLED);
    await run();

    await workspaces.remove('a');
    await pass();

    expect(await (await mac(`builds/${id}/log`, {offset: 0, text: ''})).json()).toEqual({
      cancelled: false,
    });
    await succeed(id);
    expect(await messageOf(b)).toContain('has succeeded');
    await pass();
    expect(await stateOf(id)).toMatchObject({state: 'succeeded'});
  });

  it('tells the others to ask again when the first is removed before it sent its files', async () => {
    const [a, b] = [await add('a'), await add('b')];
    await builds.request(a, LABELLED);
    await builds.request(b, LABELLED);

    await workspaces.remove('a');

    expect(await messageOf(b)).toMatch(/was cancelled|has failed/);
    expect((await builds.request(b, LABELLED)).build.state).toBe('uploading');
  });

  it('is not shared with another project, platform or processor', async () => {
    const a = await add('a');
    await addProject('work');
    const other = await add('b', {project: 'work'});
    const id = await queue(a, LABELLED);

    expect((await builds.request(other, LABELLED)).build.id).not.toBe(id);
    await expect(look(other, id)).rejects.toMatchObject({code: 'BUILD_NOT_FOUND'});
    expect((await builds.request(a, {...LABELLED, platform: 'android'})).build.id).not.toBe(id);
    await builds.nextBuild('arm64', 0, NEVER);
    expect((await builds.request(a, LABELLED)).build.id).not.toBe(id);
  });

  it('is built again once it failed or expired', async () => {
    const a = await add('a');
    const id = await queue(a, LABELLED);
    await run();
    await mac(`builds/${id}/result`, {ok: false, error: 'exit code 1'});
    const next = await queue(a, LABELLED);
    expect(next).not.toBe(id);
    await succeed(await run());

    await sql.query(`UPDATE "Build" SET "lastUsedAt" = now() - interval '31 days'`);
    await expect.poll(() => stateOf(next)).toMatchObject({state: 'expired'});
    expect((await builds.request(a, LABELLED)).build.id).not.toBe(next);
  });

  it('has at most one open build, whatever the code does', async () => {
    const a = await add('a');
    await builds.request(a, LABELLED);

    await expect(
      sql.query(
        `INSERT INTO "Build" (id, "projectId", "workspaceId", platform, cpu, label, repo, command,
           "outputGlob", "lastUsedAt", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, $2, 'ios', 'x86_64', 'abc', 'app', 'make', '*',
           now(), now(), now())`,
        [projectId, a.workspaceId],
      ),
    ).rejects.toMatchObject({constraint: expect.stringMatching(/^build_label_open_/)});
  });
});

describe('without a label', () => {
  it('is seen by its workspace only', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const id = await queue(a);

    await expect(look(b, id)).rejects.toMatchObject({code: 'BUILD_NOT_FOUND'});
    expect((await builds.request(b, WISH)).build.id).not.toBe(id);
  });

  it('is cancelled when its workspace sleeps, which is told once it runs again', async () => {
    const a = await add('a');
    const id = await queue(a);
    await run();

    await workspaces.sleep('a');
    await expect.poll(() => stateOf(id)).toMatchObject({state: 'cancelled'});
    await pass();

    // Or it could not sleep
    expect(await messagesOf(a)).toEqual([]);
    expect(await findWorkspace(database, 'a')).toMatchObject({state: 'sleeping'});
    expect(await (await mac(`builds/${id}/log`, {offset: 0, text: 'x'})).json()).toEqual({
      cancelled: true,
    });
    await setState(a, 'running');
    expect(await messageOf(a)).toContain('was cancelled: The workspace stopped');
  });

  it.each(['failed', 'archived'] as const)('expires once its workspace is %s', async state => {
    const a = await add('a');
    const id = await queue(a);
    await succeed(await run());
    await messageOf(a);

    await setState(a, state);

    await expect.poll(() => stateOf(id)).toMatchObject({state: 'expired'});
    // A phone may still install it
    expect(await (await mac('keep')).json()).toEqual({workspaces: [a.workspaceId], builds: [id]});
    await sql.query(`UPDATE "Workspace" SET "endedAt" = now() - interval '2 hours'`);
    await sql.query(`UPDATE "Build" SET "updatedAt" = now() - interval '2 hours'`);
    expect(await (await mac('keep')).json()).toEqual({workspaces: [], builds: []});
  });

  it('wakes a workspace that sleeps with the news of a build of another one', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const id = await queue(a, {label: 'abc'});
    await builds.request(b, {...WISH, label: 'abc'});
    await setState(b, 'asleep');

    await succeed(await run());

    expect(await messageOf(b)).toContain(id);
    expect(await findWorkspace(database, 'b')).toMatchObject({state: 'queued'});
  });
});

describe('waiting for a build', () => {
  it('returns once it ends, without a message', async () => {
    await restartBuilds({statusWaitMs: 10_000});
    const a = await add('a');
    const id = await queue(a);
    await run();
    const answer = look(a, id);

    await pass();
    await succeed(id);

    expect((await answer).build.state).toBe('succeeded');
    await pass();
    expect(await messagesOf(a)).toEqual([]);
  });

  it('sends the message after all if nobody gets the answer', async () => {
    await restartBuilds({statusWaitMs: 10_000});
    const a = await add('a');
    const id = await queue(a);
    await run();
    const call = new AbortController();
    const answer = look(a, id, call.signal);
    await pass();

    call.abort();
    await answer;
    await succeed(id);

    expect(await messageOf(a)).toContain('has succeeded');
  });

  it('sends a message to a workspace that only looked at a build of its project', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const id = await queue(a, {label: 'abc'});
    await look(b, id);
    await succeed(await run());

    expect(await messageOf(b)).toContain('has succeeded');
  });

  it('sends none to a job', async () => {
    const a = await add('a', {kind: 'job'});
    await queue(a);
    await succeed(await run());
    await pass();

    expect(await messagesOf(a)).toEqual([]);
    expect((await sql.query('SELECT 1 FROM "BuildWaiter"')).rows).toEqual([]);
  });
});

describe('the Mac', () => {
  it('gets a build as soon as there is one', async () => {
    const a = await add('a');
    const next = mac('next?cpu=x86_64&wait=25');
    await pass();

    const id = await queue(a);

    expect(await (await next).json()).toMatchObject({id});
  });

  it('is told to go when the API stops', async () => {
    const next = mac('next?cpu=x86_64&wait=25');
    await pass();
    builds.close();

    const response = await next;
    expect(response.status).toBe(204);
    expect(response.headers.get('connection')).toBe('close');
  });

  it('fails the build that it ran before it restarted', async () => {
    const a = await add('a');
    const id = await queue(a);
    await run();

    await mac('next?cpu=x86_64');

    expect(await messageOf(a)).toContain('The Mac restarted during the build');
    await succeed(id);
    expect(await stateOf(id)).toMatchObject({state: 'failed'});
  });

  it('fails the build that it ran if it does not come back', async () => {
    await restartBuilds({macLostMs: 300});
    const a = await add('a');
    await queue(a);
    await run();

    expect(await messageOf(a)).toContain('The Mac went away');
  });

  it('adds each part of the log once', async () => {
    const a = await add('a');
    const id = await queue(a);
    await run();
    const parts = [
      {offset: 0, text: 'one '},
      {offset: 0, text: 'one '},
      {offset: 0, text: 'one two '},
      {offset: 4, text: 'two '},
      // Some was left out
      {offset: 100, text: 'th\0ree'},
      {offset: 106, text: ''},
    ];

    for (const part of parts) {
      expect(await (await mac(`builds/${id}/log`, part)).json()).toEqual({cancelled: false});
    }

    expect((await look(a, id)).build.logTail).toBe('one two th\uFFFDree');
    await mac(`builds/${id}/log`, {offset: 106, text: 'x'.repeat(20_000)});
    expect((await look(a, id)).build.logTail).toHaveLength(12_000);
  });

  it('can send a result twice, which only counts once', async () => {
    const a = await add('a');
    const id = await queue(a);
    await run();
    await succeed(id);
    await succeed(id);
    await mac(`builds/${id}/result`, {ok: false, error: 'late'});

    expect(await stateOf(id)).toEqual({state: 'succeeded', error: null});
    await messageOf(a);
  });

  it.each([
    ['next', undefined],
    ['next?cpu=mips', undefined],
    ['next?cpu=arm64&wait=60', undefined],
    ['builds/ID/log', {offset: -1, text: ''}],
    ['builds/ID/log', {offset: 0, text: 'x'.repeat(65_537)}],
    ['builds/ID/result', {ok: true}],
    ['builds/ID/result', {ok: true, outputPath: 'app.app'}],
    ['builds/ID/result', {ok: true, outputPath: '/builds/../etc/a.app'}],
    ['builds/ID/result', {ok: true, outputPath: '/etc/passwd'}],
  ])('is refused %s with %j', async (path, body) => {
    const url = path.replace('ID', '0197f3a0-0000-7000-8000-000000000009');
    expect((await mac(url, body)).status).toBe(400);
  });

  it('is told that an unknown build is not in line', async () => {
    expect((await mac('builds/other/source')).status).toBe(404);
    expect((await mac('builds/other/log', {offset: 0, text: ''})).status).toBe(404);
    expect((await mac('builds/other/result', {ok: false, error: 'a'})).status).toBe(404);
  });

  it('keeps the source of workspaces and the apps that are needed', async () => {
    const [a, b] = [await add('a'), await add('b')];
    await add('c');
    const done = await queue(a);
    await succeed(await run());
    const failed = await queue(b);
    await run();
    await mac(`builds/${failed}/result`, {ok: false, error: 'exit code 1'});
    const running = await queue(b);
    await run();

    const kept = await (await mac('keep')).json();

    expect(kept.workspaces.toSorted()).toEqual([a.workspaceId, b.workspaceId].toSorted());
    expect(kept.builds.toSorted()).toEqual([done, running].toSorted());
  });

  it('is told to stop the build of a deleted project, and to keep none of its files', async () => {
    const a = await add('a');
    await queue(a);
    await succeed(await run());
    // Goes on after its workspace, unlike one without a label
    const running = await queue(a, {label: 'abc'});
    await run();
    await queue(a, {label: 'def'});
    await workspaces.remove('a');
    await pass();
    expect(await stateOf(running)).toMatchObject({state: 'running'});
    expect(await readdir(sourcesFolder)).toHaveLength(1);

    await deleteProject(database, 'life');

    expect(await (await mac(`builds/${running}/log`, {offset: 0, text: ''})).json()).toEqual({
      cancelled: true,
    });
    const result = {ok: false, error: 'The build was cancelled'};
    expect((await mac(`builds/${running}/result`, result)).status).toBe(200);
    expect(await (await mac('keep')).json()).toEqual({workspaces: [], builds: []});
    expect((await mac('next?cpu=x86_64')).status).toBe(204);
    await expect.poll(() => readdir(sourcesFolder)).toEqual([]);
  });

  it('is missed once, if a build waits for it', async () => {
    await restartBuilds({macAlertMs: 100});
    await pass();
    expect(macAlerts).toBe(0);

    const a = await add('a');
    await builds.request(a, WISH);
    await expect.poll(() => macAlerts).toBe(1);
    await pass();
    expect(macAlerts).toBe(1);
  });
});

describe('a restart of the API', () => {
  it('fails the builds whose files the Mac does not have, and deletes those', async () => {
    const a = await add('a');
    await queue(a);
    expect(await readdir(sourcesFolder)).toHaveLength(1);

    await restartBuilds();

    expect(await messageOf(a)).toContain('Sofa restarted before the Mac had the files');
    expect(existsSync(sourcesFolder)).toBe(true);
    expect(await readdir(sourcesFolder)).toEqual([]);
  });

  it('lets the build that the Mac runs go on', async () => {
    const a = await add('a');
    const id = await queue(a);
    await run();

    await restartBuilds();
    await succeed(id);

    expect(await messageOf(a)).toContain('has succeeded');
  });
});
