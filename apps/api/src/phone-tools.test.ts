import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PHONE_TOOLS} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {FakePhoneDriver} from '../test/fake-phones.ts';
import {adaId, projectConfig} from '../test/fixtures.ts';
import {BuildManager} from './build-manager.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PhoneError} from './phone-driver.ts';
import {PhoneManager} from './phone-manager.ts';
import {createPhoneTools} from './phone-tools.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createProject} from './project-store.ts';
import type {Tool, ToolResult} from './tool-answers.ts';
import {createWorkspace} from './workspace-store.ts';

/** The arguments of a valid call of each tool that uses a phone. */
const USES = [
  {
    tool: 'phone_open',
    args: {app: 'com.example.app'},
    call: 'open {"app":"com.example.app","restart":false}',
  },
  {
    tool: 'phone_look',
    args: {waitFor: 'Welcome'},
    call: 'look {"waitFor":"Welcome","waitMs":20000,"picture":false}',
  },
  {tool: 'phone_tap', args: {element: '@e7'}, call: 'tap "@e7"'},
  {
    tool: 'phone_type',
    args: {text: 'Hi', element: '@e2', submit: true},
    call: 'type {"text":"Hi","element":"@e2","clear":false,"submit":true}',
  },
  {tool: 'phone_scroll', args: {direction: 'down'}, call: 'scroll "down" none'},
  {tool: 'phone_back', args: {}, call: 'back'},
  {tool: 'phone_logs', args: {}, call: 'readLogs'},
];

let database: Database;
let sql: Client;
let workspaces: TestManager;
let driver: FakePhoneDriver;
let phones: PhoneManager;
let tools: Tool[];
let builds: BuildManager;
let sourcesFolder: string;
let workspaceId: string;
let projectId: string;
let logs: string[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const project = await createProject(
    database,
    projectConfig({name: 'life', repos: [{name: 'app', url: 'https://github.com/nat-e/app.git'}]}),
  );
  projectId = project.id;
  const workspace = await createWorkspace(
    database,
    {project: 'life', name: 'a'},
    await adaId(database),
  );
  workspaceId = workspace?.id ?? '';
  await sql.query(`UPDATE "Workspace" SET state = 'running'`);
  workspaces = createTestManager(database, new FakeCluster());
  driver = new FakePhoneDriver();
  phones = new PhoneManager({
    database,
    driver,
    workspaces,
    onMacAway: () => undefined,
    onRealPhoneUnavailable: () => undefined,
    timings: {passIntervalMs: 20, borrowWaitMs: 200},
  });
  await phones.start();
  sourcesFolder = await mkdtemp(join(tmpdir(), 'sofa-sources-'));
  builds = new BuildManager({
    database,
    commands: new PodCommandCoordinator(),
    sourcesFolder,
    onWorkspaceQueued: () => workspaces.requestSchedule(),
    onMacAway: () => undefined,
    timings: {statusWaitMs: 200},
  });
  await builds.start();
  tools = createPhoneTools({phones, builds});
});

afterEach(async () => {
  await phones.stop();
  await builds.stop();
  await rm(sourcesFolder, {recursive: true});
  await workspaces.stop();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();
});

/** Calls a tool as the workspace, and returns the result. */
async function callTool(name: string, args: object): Promise<ToolResult> {
  const platform = name === 'app_build_status' ? {} : {platform: 'ios'};
  const result = await tools
    .find(tool => tool.name === name)
    ?.execute(
      {...platform, ...args},
      {
        ...{workspaceId, workspaceName: 'a', userId: 'u', projectId, projectName: 'life'},
        signal: new AbortController().signal,
      },
    );
  if (!result) {
    throw new Error(`There is no tool ${name}`);
  }
  return result;
}

/** Calls a tool, and returns its text. That of a refusal starts with `!`. */
async function call(name: string, args: object = {}): Promise<string> {
  const {content, isError} = await callTool(name, args);
  const text = content.map(block => (block.type === 'text' ? block.text : '')).join('');
  return `${isError ? '!' : ''}${text}`;
}

it('has all the tools of the contract', () => {
  expect(tools).toMatchObject(Object.values(PHONE_TOOLS));
});

it('refuses all calls without phones', async () => {
  tools = createPhoneTools({phones: null, builds});

  for (const {tool, args} of [{tool: 'phone_borrow', args: {}}, ...USES]) {
    expect(await call(tool, args)).toBe('!PHONES_NOT_CONFIGURED: Sofa has no phones to lend');
  }
});

describe('phone_borrow', () => {
  it('lends a phone, and says which ports it reaches', async () => {
    expect(await call('phone_borrow', {ports: [8081]})).toBe(
      'The phone is ready: iPhone 17, iOS 26.2. It has none of your apps yet.\n' +
        'localhost on the phone reaches these ports of this workspace: 8081.',
    );
  });

  it('says which ports it does not reach', async () => {
    driver.prepare = phone => {
      phone.before = () => {
        throw new PhoneError('PORT_UNAVAILABLE', 'port 8081 is in use');
      };
    };

    expect(await call('phone_borrow', {ports: [8081]})).toContain(
      'The phone does not reach the ports 8081: port 8081 is in use.',
    );
  });

  it('promises a message', async () => {
    driver.onStart = (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('Aborted'));
        });
      });

    const text = await call('phone_borrow');
    expect(text).toContain('The phone is starting');
    expect(text).toContain('You are number 1 in line');
    expect(text).toContain('You get a message once the phone is ready');
  });

  it('says that there is no Mac', async () => {
    driver.macState = 'disconnected';

    expect(await call('phone_borrow')).toContain('No Mac is connected');
  });

  it.each([
    ['unplugged', 'The real Android phone is not plugged in.'],
    ['untrusted', 'The real Android phone needs USB debugging approval on its screen.'],
    ['reclaiming', 'The real Android phone is cleaning up after the last workspace.'],
    [
      'quarantined',
      'The real Android phone could not finish cleaning up and needs attention on the Mac.',
    ],
  ] as const)('says that the real phone is %s', async (state, expected) => {
    driver.realAndroid = state;

    expect(await call('phone_borrow', {platform: 'android', real: true})).toContain(
      `${expected} You are number 1 in line, and keep that place.`,
    );
  });

  it('refuses invalid arguments', async () => {
    expect(await call('phone_borrow', {ports: [80]})).toMatch(/^!VALIDATION_ERROR: ports/);
    expect(driver.requests).toEqual([]);
  });
});

it('returns a phone, once', async () => {
  await call('phone_borrow');

  expect(await call('phone_return')).toBe('Returned the phone.');
  expect(await call('phone_return')).toBe('There was no phone to return.');
  expect(driver.returned).toEqual(['lease-1']);
});

it.each(USES)(
  'uses the phone of the workspace with $tool',
  async ({tool, args, call: expected}) => {
    expect(await call(tool, args)).toMatch(/^!NO_PHONE: This workspace has no iPhone/);
    await call('phone_borrow');

    expect(await call(tool, args)).not.toMatch(/^!/);
    expect(driver.phones[0]?.calls).toEqual([expected]);
    // It has borrowed only the iPhone
    expect(await call(tool, {...args, platform: 'android'})).toMatch(/^!NO_PHONE/);
  },
);

it.each(USES)('uses the real phone with $tool', async ({tool, args, call: expected}) => {
  const real = {platform: 'android', real: true};
  await call('phone_borrow', {platform: 'android'});
  await call('phone_borrow', real);

  expect(await call(tool, {...args, ...real})).not.toMatch(/^!/);

  expect(driver.phones.map(({calls}) => calls)).toEqual([[], [expected]]);
  expect(await call('phone_return', real)).toBe('Returned the phone.');
  expect(driver.returned).toEqual(['lease-2']);
});

it("does not reach another workspace's phone", async () => {
  await call('phone_borrow');
  const other = await createWorkspace(
    database,
    {project: 'life', name: 'b'},
    await adaId(database),
  );
  await sql.query(`UPDATE "Workspace" SET state = 'running'`);
  workspaceId = other?.id ?? '';

  expect(await call('phone_look')).toMatch(/^!NO_PHONE/);
  expect(await call('phone_return')).toBe('There was no phone to return.');
  expect(driver.returned).toEqual([]);
});

it('adds a picture to the elements of the screen', async () => {
  await call('phone_borrow');

  expect((await callTool('phone_look', {picture: true})).content).toEqual([
    {type: 'text', text: expect.any(String)},
    {type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/png'},
  ]);
});

describe('builds', () => {
  const WISH = {command: 'make', output: 'build/*.app'};

  /** Stores a build of the workspace, and returns its ID. */
  async function addBuild(fields: {state?: string; platform?: string; cpu?: string} = {}) {
    const {state = 'succeeded', platform = 'ios', cpu = 'x86_64'} = fields;
    const {rows} = await sql.query(
      `INSERT INTO "Build" (id, "projectId", "workspaceId", platform, cpu, repo, command, "outputGlob",
         state, "outputPath", "logTail", "lastUsedAt", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'app', 'make', '*.app',
         $5, '/builds/7/app.app', $6, now(), now(), now())
       RETURNING id`,
      [projectId, workspaceId, platform, cpu, state, '\u001b[31msecret-log\u001b[0m'],
    );
    return rows[0].id;
  }

  it('installs a finished one', async () => {
    const build = await addBuild();
    expect(await call('phone_install', {build})).toMatch(/^!NO_PHONE/);
    await call('phone_borrow');

    expect(await call('phone_install', {build})).toContain(`Installed the build ${build}`);
    expect(driver.phones[0]?.calls).toEqual(['install "/builds/7/app.app"']);
  });

  it.each([
    [{state: 'running'}, 'BUILD_NOT_FINISHED'],
    [{state: 'failed'}, 'BUILD_NOT_FOUND'],
    [{platform: 'android'}, 'BUILD_NOT_FOUND'],
    [{cpu: 'arm64'}, 'BUILD_NOT_FOUND'],
  ])('does not install one with %j', async (fields, code) => {
    const build = await addBuild(fields);
    await call('phone_borrow');

    expect(await call('phone_install', {build})).toMatch(new RegExp(`^!${code}`));
    expect(driver.phones[0]?.calls).toEqual([]);
  });

  it.each([
    {cpu: 'x86_64', real: true, reason: 'x86_64, not arm64. Rebuild with real: true'},
    {cpu: 'arm64', real: false, reason: 'arm64, not x86_64. Rebuild with real: false'},
  ])('says how to build again for Android with real: $real', async ({cpu, real, reason}) => {
    const build = await addBuild({platform: 'android', cpu});
    await call('phone_borrow', {platform: 'android', real});

    expect(await call('phone_install', {platform: 'android', real, build})).toBe(
      `!BUILD_NOT_FOUND: The build ${build} is for android on ${reason}`,
    );
  });

  it('installs one for arm64 on the real phone', async () => {
    const build = await addBuild({platform: 'android', cpu: 'arm64'});
    const real = {platform: 'android', real: true};
    await call('phone_borrow', real);

    expect(await call('phone_install', {...real, build})).toContain(`Installed the build ${build}`);
  });

  it("does not see another project's", async () => {
    const build = await addBuild();
    await call('phone_borrow');
    projectId = '0197f3a0-0000-7000-8000-000000000009';

    expect(await call('phone_install', {build})).toMatch(/^!BUILD_NOT_FOUND/);
    expect(await call('app_build_status', {build})).toMatch(/^!BUILD_NOT_FOUND/);
  });

  it('forgets one that the Mac no longer has', async () => {
    const build = await addBuild();
    driver.prepare = phone => {
      phone.before = method => {
        if (method === 'install') {
          throw new PhoneError('BUILD_NOT_FOUND', 'The Mac does not have this build');
        }
      };
    };
    await call('phone_borrow');

    expect(await call('phone_install', {build})).toContain('Build it again with app_build');
    expect(await call('app_build_status', {build})).toContain('is expired');
  });

  it('says where a new one is, and promises a message', async () => {
    expect(await call('app_build', WISH)).toMatch(/^!NO_MAC/);
    await builds.nextBuild('x86_64', 0, new AbortController().signal);

    const text = await call('app_build', WISH);
    expect(text).toContain('is number 1 in line, and its files are on the way');
    expect(text).toContain('You get a message once it ends');
  });

  it('returns the end of the log without colors, but does not log it', async () => {
    const build = await addBuild({state: 'failed'});

    expect(await call('app_build_status', {build})).toMatch(/The end of its log:\nsecret-log$/);
    const {logFields} = await callTool('app_build_status', {build});
    expect(logFields).toEqual({buildId: build, outcome: 'OK'});
    expect(logs.join('')).not.toContain('secret-log');
  });
});

it('tells the agent why a phone failed, but not the log', async () => {
  driver.prepare = phone => {
    phone.before = method => {
      if (method === 'tap') {
        throw new PhoneError('PHONE_FAILED', 'secret-screen is covered');
      }
    };
  };
  await call('phone_borrow');
  await call('phone_type', {text: 'secret-text'});
  await call('phone_open', {url: 'app://secret-link'});

  expect(await call('phone_tap', {element: '@e1'})).toBe('!PHONE_FAILED: secret-screen is covered');

  const {logFields} = await callTool('phone_tap', {element: '@e1'});
  expect(logFields).toEqual({outcome: 'PHONE_FAILED'});
  expect(logs.join('')).not.toContain('secret-');
});
