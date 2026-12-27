import {PHONE_TOOLS, type WorkspaceKind} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {FakePhoneDriver} from '../test/fake-phones.ts';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PhoneError} from './phone-driver.ts';
import {PhoneManager} from './phone-manager.ts';
import {registerPhoneTools} from './phone-tools.ts';
import {type MetorialLink, PrivateToolRegistry, type ToolSession} from './private-tools.ts';
import {createProject} from './project-store.ts';
import {createWorkspace} from './workspace-store.ts';

/** The start of the names that Metorial gives to the tools of the provider. */
const PREFIX = 'sofa_phones_';
const TOOL_NAMES = Object.values(PHONE_TOOLS).map(({name}) => name);
/** The arguments of a valid call of each tool that uses a phone. */
const USES = [
  {tool: 'phone_install', args: {build: 'b-7'}, call: 'install "/builds/b-7.app"'},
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

const ResultSchema = z.object({
  content: z.array(z.object({text: z.string().optional()})),
  isError: z.boolean().optional(),
});

let database: Database;
let sql: Client;
let workspaces: TestManager;
let driver: FakePhoneDriver;
let phones: PhoneManager;
let registry: PrivateToolRegistry;
let workspaceId: string;
let kind: WorkspaceKind;
let logs: string[];
/** The messages that Metorial got. */
let forwarded: unknown[];

beforeEach(async () => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await createProject(database, projectConfig({name: 'life'}));
  const workspace = await createWorkspace(database, {project: 'life', name: 'a'});
  workspaceId = workspace?.id ?? '';
  kind = 'task';
  await sql.query(`UPDATE "Workspace" SET state = 'running'`);
  workspaces = createTestManager(database, new FakeCluster());
  driver = new FakePhoneDriver();
  phones = new PhoneManager({
    database,
    driver,
    workspaces,
    onMacAway: () => undefined,
    timings: {passIntervalMs: 20, borrowWaitMs: 200},
  });
  await phones.start();
  registry = new PrivateToolRegistry();
  registerPhoneTools(registry, {phones, buildsFolder: '/builds'});
  forwarded = [];
});

afterEach(async () => {
  await phones.stop();
  await workspaces.stop();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();
});

/** Calls a tool as the workspace, through the registry, and returns the result. */
async function callTool(name: string, args: object) {
  const link: MetorialLink = {
    async forward(message) {
      forwarded.push(message);
      return null;
    },
    async request() {
      const tools = TOOL_NAMES.map(tool => ({name: `${PREFIX}${tool}`}));
      return {jsonrpc: '2.0', id: 1, result: {tools}};
    },
  };
  const session: ToolSession = {
    caller: {
      ...{workspaceId, workspaceName: 'a', projectId: 'p', projectName: 'life', kind},
      signal: new AbortController().signal,
    },
    endpointUrl: 'https://api.metorial.com/connect/magic/life',
    sessionId: 's',
  };
  const params = {name: `${PREFIX}${name}`, arguments: {platform: 'ios', ...args}};
  const reply = await registry.handleMessage(
    {jsonrpc: '2.0', id: 1, method: 'tools/call', params},
    link,
    session,
  );
  if (!reply || !('result' in reply)) {
    throw new Error('There is no result');
  }
  return reply.result;
}

/** Calls a tool, and returns its text. That of a refusal starts with `!`. */
async function call(name: string, args: object = {}): Promise<string> {
  const {content, isError = false} = ResultSchema.parse(await callTool(name, args));
  return `${isError ? '!' : ''}${content[0]?.text}`;
}

it('answers all the tools itself', async () => {
  for (const name of TOOL_NAMES) {
    await callTool(name, {});
  }
  expect(forwarded).toEqual([]);
  expect(logs.filter(line => line.includes('"Private tool call"'))).toHaveLength(TOOL_NAMES.length);
});

it('refuses all calls without phones, and forwards none', async () => {
  registry = new PrivateToolRegistry();
  registerPhoneTools(registry, {phones: null, buildsFolder: null});

  for (const name of TOOL_NAMES) {
    expect(await call(name)).toBe('!PHONES_NOT_CONFIGURED: Sofa has no phones to lend');
  }
  expect(forwarded).toEqual([]);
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

  it('promises a message, except to a job', async () => {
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

    kind = 'job';
    expect(await call('phone_borrow')).toContain('Ask again to go on waiting');
  });

  it('says that there is no Mac', async () => {
    driver.macState = 'disconnected';

    expect(await call('phone_borrow')).toContain('No Mac is connected');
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

it("does not reach another workspace's phone", async () => {
  await call('phone_borrow');
  const other = await createWorkspace(database, {project: 'life', name: 'b'});
  await sql.query(`UPDATE "Workspace" SET state = 'running'`);
  workspaceId = other?.id ?? '';

  expect(await call('phone_look')).toMatch(/^!NO_PHONE/);
  expect(await call('phone_return')).toBe('There was no phone to return.');
  expect(driver.returned).toEqual([]);
});

it('adds a picture to the elements of the screen', async () => {
  await call('phone_borrow');

  expect(await callTool('phone_look', {picture: true})).toEqual({
    content: [
      {type: 'text', text: expect.any(String)},
      {type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/png'},
    ],
  });
});

it('cannot install a build if it does not know where they are', async () => {
  registry = new PrivateToolRegistry();
  registerPhoneTools(registry, {phones, buildsFolder: null});
  await call('phone_borrow');

  expect(await call('phone_install', {build: 'b-7'})).toMatch(/^!BUILD_NOT_FOUND/);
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

  expect(logs.join('')).toContain('"outcome":"PHONE_FAILED"');
  expect(logs.join('')).not.toContain('secret-');
});
