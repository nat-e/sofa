import type {PhonePlatform, RealAndroidState, WorkspaceKind, WorkspaceState} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster, type TestManager} from '../test/fake-cluster.ts';
import {FakePhoneDriver} from '../test/fake-phones.ts';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PhoneError, PhoneStartError, PhoneUnavailableError} from './phone-driver.ts';
import {type BorrowResult, PhoneManager, type PhoneTimings} from './phone-manager.ts';
import {createProject, deleteProject, setProjectPaused} from './project-store.ts';
import {createWorkspace, findWorkspace, listPendingMessages} from './workspace-store.ts';

const NEVER = new AbortController().signal;
const IPHONE = {platform: 'ios', real: false} as const;
const EMULATOR = {platform: 'android', real: false} as const;
const REAL_ANDROID = {platform: 'android', real: true} as const;

let database: Database;
let sql: Client;
let workspaces: TestManager;
let driver: FakePhoneDriver;
let phones: PhoneManager;
let macAlerts: number;
/** The states of the real phone that the user was alerted to. */
let realPhoneAlerts: string[];
let revoked: string[];

beforeEach(async () => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await createProject(database, projectConfig({name: 'life'}));
  revoked = [];
  workspaces = createTestManager(database, new FakeCluster(), {
    onWorkspaceRevoked(id) {
      revoked.push(id);
      phones.revokeWorkspace(id);
    },
  });
  driver = new FakePhoneDriver();
  macAlerts = 0;
  realPhoneAlerts = [];
  await startPhones();
});

afterEach(async () => {
  await phones.stop();
  await workspaces.stop();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();
});

/** Starts the manager of phones, as when the API starts. */
async function startPhones(timings: Partial<PhoneTimings> = {}): Promise<void> {
  phones = new PhoneManager({
    database,
    driver,
    workspaces,
    onMacAway() {
      macAlerts++;
    },
    onRealPhoneUnavailable(state) {
      realPhoneAlerts.push(state);
    },
    timings: {passIntervalMs: 20, borrowWaitMs: 200, ...timings},
  });
  await phones.start();
}

async function restartPhones(timings: Partial<PhoneTimings> = {}): Promise<void> {
  await phones.stop();
  await startPhones(timings);
}

/** Creates a workspace that runs, and returns its ID. */
async function add(name: string, kind: WorkspaceKind = 'task'): Promise<string> {
  const workspace = await createWorkspace(database, {project: 'life', name, prompt: 'Test'});
  const id = workspace?.id ?? '';
  await sql.query('UPDATE "Workspace" SET kind = $2 WHERE id = $1', [id, kind]);
  await setState(id, 'running');
  return id;
}

async function setState(id: string, state: WorkspaceState): Promise<void> {
  await sql.query('UPDATE "Workspace" SET state = $2 WHERE id = $1', [id, state]);
}

function borrow(
  workspaceId: string,
  fields: {platform?: PhonePlatform; real?: boolean; full?: boolean; ports?: number[]} = {},
): Promise<BorrowResult> {
  return phones.borrow({workspaceId, ...IPHONE, ...fields}, NEVER);
}

/** Returns the texts of the messages that wait for a workspace. */
async function messagesOf(id: string): Promise<string[]> {
  return (await listPendingMessages(database, id)).map(({text}) => text);
}

/** Returns the state and the end of each loan, oldest first. */
async function loansOf(id: string): Promise<Array<{state: string; endReason: string | null}>> {
  const {rows} = await sql.query(
    'SELECT state, "endReason" FROM "PhoneLoan" WHERE "workspaceId" = $1 ORDER BY id',
    [id],
  );
  return rows;
}

/** Makes phones start only once the returned function is called. */
function holdStarts(): () => void {
  const released = Promise.withResolvers<void>();
  driver.onStart = () => released.promise;
  return released.resolve;
}

describe('borrowing', () => {
  it('lends a clean phone, with its ports', async () => {
    const id = await add('a');

    expect(await borrow(id, {ports: [8081, 4000]})).toEqual({
      state: 'ready',
      description: 'iPhone 17, iOS 26.2',
      ports: [4000, 8081],
      portProblem: null,
    });

    expect(driver.requests).toMatchObject([{platform: 'ios', full: false}]);
    expect(driver.phones[0]?.portCalls).toEqual([[4000, 8081]]);
    const {rows} = await sql.query('SELECT state, cpu, "leaseId" FROM "PhoneLoan"');
    expect(rows).toEqual([{state: 'held', cpu: 'x86_64', leaseId: 'lease-1'}]);
    // The call has said so
    expect(await messagesOf(id)).toEqual([]);
  });

  it('lends both platforms to a workspace at once', async () => {
    const id = await add('a');

    const results = await Promise.all([borrow(id), borrow(id, {platform: 'android'})]);

    expect(results.map(({state}) => state)).toEqual(['ready', 'ready']);
  });

  it('keeps one phone for calls at the same time, and lets a later one change the ports', async () => {
    const id = await add('a');
    await Promise.all([borrow(id), borrow(id), borrow(id)]);

    expect(await borrow(id, {ports: [8081]})).toMatchObject({ports: [8081]});
    await borrow(id, {ports: [8081]});
    await borrow(id);

    expect(driver.phones).toHaveLength(1);
    expect(driver.phones[0]?.portCalls).toEqual([[], [8081]]);
  });

  it('refuses another kind of iPhone than the one it has', async () => {
    const id = await add('a');
    await borrow(id, {full: true});

    await expect(borrow(id, {full: false})).rejects.toMatchObject({
      code: 'PHONE_ALREADY_BORROWED',
    });
    expect(await borrow(id, {full: true})).toMatchObject({state: 'ready'});
    expect(driver.requests).toMatchObject([{full: true}]);
  });

  it('says why the phone does not reach a port, and tries once more when asked again', async () => {
    driver.prepare = phone => {
      phone.before = () => {
        throw new PhoneError('PORT_UNAVAILABLE', 'port 8081 is already in use');
      };
    };
    const id = await add('a');

    expect(await borrow(id, {ports: [8081]})).toMatchObject({
      state: 'ready',
      portProblem: 'port 8081 is already in use',
    });

    const [phone] = driver.phones;
    // Not twice for the call that waited
    expect(phone?.portCalls).toEqual([[8081]]);
    if (phone) {
      phone.before = () => undefined;
    }
    expect(await borrow(id, {ports: [8081]})).toMatchObject({portProblem: null});
  });

  it('stops to open ports when the call is aborted', async () => {
    const id = await add('a');
    await borrow(id);
    const [phone] = driver.phones;
    if (phone) {
      phone.before = async (_method, signal) => {
        await new Promise(resolve => {
          signal?.addEventListener('abort', resolve);
        });
        throw new PhoneError('PORT_UNAVAILABLE', 'not in time');
      };
    }

    const wish = {workspaceId: id, ...IPHONE, ports: [8081]};

    expect(await phones.borrow(wish, AbortSignal.timeout(100))).toMatchObject({
      state: 'ready',
      portProblem: 'not in time',
    });
  });

  it.each(['asleep', 'failed', 'archived'] as const)(
    'refuses a workspace that is %s',
    async state => {
      const id = await add('a');
      await setState(id, state);

      await expect(borrow(id)).rejects.toMatchObject({code: 'WORKSPACE_NOT_RUNNING'});
    },
  );

  it('only allows one open loan of a platform in a workspace', async () => {
    const id = await add('a');
    await borrow(id);

    await expect(
      sql.query(
        `INSERT INTO "PhoneLoan" (id, "workspaceId", platform, "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'ios', now(), now())`,
        [id],
      ),
    ).rejects.toMatchObject({constraint: expect.stringMatching(/^phone_loan_open_/)});
  });
});

describe('the line', () => {
  it('tells the second workspace its place, then gives it a clean phone and a message', async () => {
    const [first, second, third] = [await add('a'), await add('b'), await add('c')];
    await borrow(first);

    expect(await borrow(second)).toEqual({
      state: 'waiting',
      position: 1,
      isStarting: false,
      isMacAway: false,
    });
    expect(await borrow(third)).toMatchObject({position: 2});
    expect(await borrow(second)).toMatchObject({position: 1});
    // The other platform has its own
    expect(await borrow(third, {platform: 'android'})).toMatchObject({state: 'ready'});

    expect(await phones.giveBack(first, IPHONE)).toBe(true);
    await vi.waitFor(async () => {
      expect(await messagesOf(second)).toEqual([
        'The iPhone that you asked for is ready (iPhone 17, iOS 26.2).',
      ]);
    });

    expect(driver.returned).toEqual(['lease-1']);
    expect(await borrow(second)).toMatchObject({state: 'ready'});
    expect(await borrow(third)).toMatchObject({state: 'waiting', position: 1});
    expect(await phones.usePhone(second, IPHONE, phone => phone.back(NEVER))).toBe('back');
    expect(driver.phones.at(-1)?.calls).toEqual(['back']);
  });

  it('says that a phone is starting', async () => {
    const start = holdStarts();
    const id = await add('a');

    expect(await borrow(id)).toMatchObject({state: 'waiting', position: 1, isStarting: true});

    start();
    await vi.waitFor(async () => {
      expect(await messagesOf(id)).toHaveLength(1);
    });
  });

  it('says that a phone is starting while the loan is stored but the phone not handed over', async () => {
    const start = holdStarts();
    const id = await add('a');
    const release = Promise.withResolvers<void>();
    const run = database.run.bind(database);
    vi.spyOn(database, 'run').mockImplementation(async queries => {
      const result = await run(queries);
      if (typeof result === 'object' && result !== null && 'settled' in result) {
        await release.promise;
      }
      return result;
    });

    const borrowed = borrow(id);
    start();

    expect(await borrowed).toEqual({
      state: 'waiting',
      position: 1,
      isStarting: true,
      isMacAway: false,
    });
    expect(await loansOf(id)).toMatchObject([{state: 'held'}]);
    release.resolve();
    await vi.waitFor(async () => {
      expect(await messagesOf(id)).toHaveLength(1);
    });
  });

  it('lends a phone that becomes ready just as the call stops waiting', async () => {
    await restartPhones({passIntervalMs: 60_000});
    const start = holdStarts();
    const id = await add('a');
    const borrowed = borrow(id);
    await vi.waitFor(() => {
      expect(driver.requests).toHaveLength(1);
    });
    const run = database.run.bind(database);
    // The next query is the one for the place in line
    vi.spyOn(database, 'run').mockImplementationOnce(async queries => {
      const result = await run(queries);
      start();
      await vi.waitFor(() => phones.usePhone(id, IPHONE, async () => undefined));
      return result;
    });

    expect(await borrowed).toMatchObject({state: 'ready'});
  });

  it('wakes a workspace that fell asleep during its call', async () => {
    await restartPhones({borrowWaitMs: 60_000});
    const start = holdStarts();
    const id = await add('a');
    const borrowed = borrow(id);
    await vi.waitFor(() => {
      expect(driver.requests).toHaveLength(1);
    });
    await setState(id, 'asleep');
    start();

    expect(await borrowed).toMatchObject({state: 'ready'});
    expect((await findWorkspace(database, id))?.state).toBe('queued');
    expect(await messagesOf(id)).toHaveLength(1);
  });

  it('gives a job no message, but its phone when it asks again', async () => {
    const start = holdStarts();
    const id = await add('a', 'job');
    await borrow(id);
    start();
    await vi.waitFor(async () => {
      expect(await loansOf(id)).toMatchObject([{state: 'held'}]);
    });

    expect(await borrow(id)).toMatchObject({state: 'ready'});
    expect(await messagesOf(id)).toEqual([]);
  });

  it('gives the ports that the last call has asked for', async () => {
    const start = holdStarts();
    const id = await add('a');
    await borrow(id, {ports: [8081]});
    await borrow(id, {ports: [3000]});
    start();

    expect(await borrow(id)).toMatchObject({state: 'ready', ports: [3000]});
  });

  it('wakes a workspace that fell asleep in line, once its turn comes', async () => {
    const [first, second] = [await add('a'), await add('b')];
    await borrow(first);
    await borrow(second);
    await setState(second, 'asleep');
    phones.revokeWorkspace(second);

    await phones.giveBack(first, IPHONE);

    await vi.waitFor(async () => {
      expect((await findWorkspace(database, second))?.state).toBe('queued');
    });
    expect(await loansOf(second)).toMatchObject([{state: 'held'}]);
    expect(await messagesOf(second)).toHaveLength(1);
  });

  it('goes on with the next workspace if one cannot wake', async () => {
    const [first, second, third] = [await add('a'), await add('b'), await add('c')];
    await borrow(first);
    await borrow(second);
    await setState(second, 'asleep');
    await setProjectPaused(database, 'life', true);
    await borrow(third);

    await phones.giveBack(first, IPHONE);

    await vi.waitFor(async () => {
      expect(await loansOf(third)).toMatchObject([{state: 'held'}]);
    });
    expect(await loansOf(second)).toEqual([
      {state: 'ended', endReason: 'The workspace could not use it'},
    ]);
    expect(await messagesOf(second)).toEqual([]);
    expect(driver.leases.size).toBe(1);
  });
});

describe('a phone goes back', () => {
  it.each([
    {how: 'sleeps', stop: (id: string) => workspaces.sleep(id)},
    {how: 'is removed', stop: (id: string) => workspaces.remove(id)},
  ])('at once when its workspace $how', async ({stop}) => {
    await restartPhones({passIntervalMs: 60_000});
    const [first, second] = [await add('a'), await add('b')];
    await borrow(first);

    await stop(first);

    expect(revoked).toEqual([first]);
    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['lease-1']);
    });
    expect(driver.phones[0]?.isClosed).toBe(true);
    await expect(phones.usePhone(first, IPHONE, phone => phone.back(NEVER))).rejects.toMatchObject({
      code: 'NO_PHONE',
      message: expect.stringContaining('The workspace stopped'),
    });
    expect(await borrow(second)).toMatchObject({state: 'ready'});
  });

  it('also when nobody said that its workspace has ended', async () => {
    const id = await add('a');
    await borrow(id);

    await setState(id, 'failed');

    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['lease-1']);
    });
  });

  it('as soon as it is ready if its workspace ended while it started', async () => {
    const id = await add('a');
    driver.onStart = async (request, signal) => {
      await new Promise(resolve => {
        signal.addEventListener('abort', resolve);
      });
      // Simlock cannot stop it, so it is lent once it is ready
      setTimeout(() => {
        driver.leases.set('late', request.loanId);
      }, 100);
      signal.throwIfAborted();
    };
    await borrow(id);

    await workspaces.remove(id);

    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['late']);
    });
    expect(driver.phones).toEqual([]);
  });

  it('after a while without a call, but not during one', async () => {
    await restartPhones({idleMs: 300});
    const id = await add('a');
    await borrow(id);
    const finished = Promise.withResolvers<void>();

    const call = phones.usePhone(id, IPHONE, () => finished.promise);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(driver.returned).toEqual([]);
    finished.resolve();
    await call;

    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['lease-1']);
    });
    await expect(phones.usePhone(id, IPHONE, phone => phone.back(NEVER))).rejects.toThrow(
      'It was not used for',
    );
  });

  it('after its turn, only if another workspace waits for that platform', async () => {
    await restartPhones({turnMs: 300});
    const [first, second] = [await add('a'), await add('b')];
    await borrow(first);
    await borrow(second, {platform: 'android'});
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(driver.returned).toEqual([]);

    await borrow(second);

    await vi.waitFor(async () => {
      expect(await loansOf(first)).toMatchObject([
        {state: 'ended', endReason: expect.stringContaining('Another workspace waited')},
      ]);
      expect(await loansOf(second)).toMatchObject([{state: 'held'}, {state: 'held'}]);
    });
  });

  it('once the Mac can be reached again', async () => {
    const id = await add('a');
    await borrow(id);
    driver.isDown = true;
    await phones.giveBack(id, IPHONE);
    expect(driver.leases.size).toBe(1);

    driver.isDown = false;

    await vi.waitFor(() => {
      expect(driver.leases.size).toBe(0);
    });
  });

  it('once the Mac can be reached again, although its project is deleted', async () => {
    const id = await add('a');
    await borrow(id);
    driver.isDown = true;
    await workspaces.remove(id);
    await deleteProject(database, 'life');
    expect(driver.leases.size).toBe(1);

    driver.isDown = false;

    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['lease-1']);
    });
  });

  it('as soon as it is ready if its project was deleted while it started', async () => {
    const start = holdStarts();
    const id = await add('a');
    await borrow(id);
    await workspaces.remove(id);
    await deleteProject(database, 'life');

    start();

    await vi.waitFor(() => {
      expect(driver.returned).toEqual(['lease-1']);
    });
    expect(driver.phones[0]?.isClosed).toBe(true);
  });

  it('when it says that the Mac took it', async () => {
    const id = await add('a');
    await borrow(id);
    const lost = new PhoneError('PHONE_LOST', 'Lost');

    await expect(phones.usePhone(id, IPHONE, () => Promise.reject(lost))).rejects.toBe(lost);

    await expect(phones.usePhone(id, IPHONE, phone => phone.back(NEVER))).rejects.toMatchObject({
      code: 'NO_PHONE',
    });
    expect(await borrow(id)).toMatchObject({state: 'ready'});
  });

  it('when Simlock no longer renews its loan', async () => {
    await restartPhones({renewIntervalMs: 50});
    const id = await add('a');
    await borrow(id);
    await vi.waitFor(() => {
      expect(driver.renewed.length).toBeGreaterThan(1);
    });

    driver.leases.clear();

    await vi.waitFor(async () => {
      expect(await loansOf(id)).toEqual([{state: 'ended', endReason: 'The Mac took it back'}]);
    });
  });

  it('returns nothing that a workspace does not have', async () => {
    expect(await phones.giveBack(await add('a'), IPHONE)).toBe(false);
  });
});

describe('after a restart of the API', () => {
  it('returns all phones, and keeps the line', async () => {
    const [first, second, third] = [await add('a'), await add('b'), await add('c')];
    await borrow(first);
    await borrow(second);
    await borrow(third);
    driver.leases.set('never-saved', null);

    const start = holdStarts();
    await restartPhones();

    expect(await borrow(second)).toMatchObject({state: 'waiting', position: 1});
    expect(await borrow(third)).toMatchObject({state: 'waiting', position: 2});
    expect(driver.returned).toEqual(expect.arrayContaining(['lease-1', 'never-saved']));
    await expect(phones.usePhone(first, IPHONE, phone => phone.back(NEVER))).rejects.toThrow(
      'Sofa restarted',
    );
    start();
    await vi.waitFor(async () => {
      expect(await loansOf(second)).toMatchObject([{state: 'held'}]);
    });
  });
});

describe('a phone that fails to start', () => {
  it('is tried once more', async () => {
    let failures = 1;
    driver.onStart = () => {
      if (failures-- > 0) {
        throw new PhoneStartError('It did not boot');
      }
    };

    expect(await borrow(await add('a'))).toMatchObject({state: 'ready'});
    expect(driver.requests).toHaveLength(2);
  });

  it('ends the loan with the reason of the Mac', async () => {
    driver.onStart = () => {
      throw new PhoneStartError('It did not boot');
    };
    const id = await add('a');

    await expect(borrow(id)).rejects.toMatchObject({
      code: 'NO_PHONE',
      message: expect.stringContaining('It did not boot'),
    });
    expect(driver.requests).toHaveLength(2);
    expect(await messagesOf(id)).toEqual([]);
  });

  it('sends a message if nobody waits for the answer anymore', async () => {
    const failed = Promise.withResolvers<void>();
    driver.onStart = async () => {
      await failed.promise;
      throw new PhoneStartError('It did not boot');
    };
    const id = await add('a');
    await borrow(id);
    failed.resolve();

    await vi.waitFor(async () => {
      expect(await messagesOf(id)).toEqual([
        'Sofa could not start the iPhone that you asked for: It did not boot',
      ]);
    });
  });
});

describe('without a Mac', () => {
  it('keeps the place in line, and says so at once', async () => {
    await restartPhones({borrowWaitMs: 60_000});
    driver.macState = 'disconnected';
    const id = await add('a');

    expect(await borrow(id)).toEqual({
      state: 'waiting',
      position: 1,
      isStarting: false,
      isMacAway: true,
    });

    driver.macState = 'connected';
    await vi.waitFor(async () => {
      expect(await loansOf(id)).toMatchObject([{state: 'held'}]);
    });
  });

  it('alerts the user once, until the Mac has come back', async () => {
    await restartPhones({macAlertMs: 100});
    driver.macState = 'disconnected';
    await new Promise(resolve => setTimeout(resolve, 300));
    // Nobody waits
    expect(macAlerts).toBe(0);

    const id = await add('a');
    await borrow(id);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(macAlerts).toBe(1);

    driver.macState = 'connected';
    await vi.waitFor(async () => {
      expect(await loansOf(id)).toMatchObject([{state: 'held'}]);
    });
    await phones.giveBack(id, IPHONE);
    driver.macState = 'disconnected';
    await borrow(id);
    await vi.waitFor(() => {
      expect(macAlerts).toBe(2);
    });
  });
});

describe('the real Android phone', () => {
  it('is lent next to an iPhone and the emulator, each used on its own', async () => {
    const id = await add('a');

    const results = [await borrow(id), await borrow(id, EMULATOR), await borrow(id, REAL_ANDROID)];

    expect(results.map(({state}) => state)).toEqual(['ready', 'ready', 'ready']);
    expect(driver.requests).toMatchObject([IPHONE, EMULATOR, REAL_ANDROID]);
    const {rows} = await sql.query('SELECT platform, real, cpu FROM "PhoneLoan" ORDER BY id');
    expect(rows).toEqual([
      {...IPHONE, cpu: 'x86_64'},
      {...EMULATOR, cpu: 'x86_64'},
      {...REAL_ANDROID, cpu: 'arm64'},
    ]);
    await phones.usePhone(id, REAL_ANDROID, phone => phone.back(NEVER));
    expect(driver.phones.map(({calls}) => calls)).toEqual([[], [], ['back']]);

    expect(await phones.giveBack(id, REAL_ANDROID)).toBe(true);
    expect(driver.returned).toEqual(['lease-3']);
    await expect(
      phones.usePhone(id, REAL_ANDROID, phone => phone.back(NEVER)),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/has no real Android phone.*This workspace returned it/),
    });
    await phones.usePhone(id, EMULATOR, phone => phone.back(NEVER));
  });

  it('has a line of its own', async () => {
    const [first, second, third] = [await add('a'), await add('b'), await add('c')];
    await borrow(first, REAL_ANDROID);

    expect(await borrow(second, REAL_ANDROID)).toMatchObject({state: 'waiting', position: 1});
    expect(await borrow(third, EMULATOR)).toMatchObject({state: 'ready'});

    await phones.giveBack(first, REAL_ANDROID);
    await vi.waitFor(async () => {
      expect(await messagesOf(second)).toEqual([
        'The real Android phone that you asked for is ready (SM-S901B, Android API 35, real phone).',
      ]);
    });
  });

  it.each([
    {held: REAL_ANDROID, wanted: EMULATOR},
    {held: EMULATOR, wanted: REAL_ANDROID},
  ])('has turns of its own, with $held', async ({held, wanted}) => {
    await restartPhones({turnMs: 300});
    const [first, second, third] = [await add('a'), await add('b'), await add('c')];
    await borrow(first, held);
    await borrow(second, wanted);
    await borrow(third, wanted);

    await vi.waitFor(async () => {
      expect(await loansOf(third)).toMatchObject([{state: 'held'}]);
    });
    expect(await loansOf(first)).toMatchObject([{state: 'held'}]);
  });

  it('is not tried again if none is registered', async () => {
    driver.onStart = () => {
      throw new PhoneStartError('No real Android phone is registered', {retryable: false});
    };

    await expect(borrow(await add('a'), REAL_ANDROID)).rejects.toMatchObject({
      code: 'NO_PHONE',
      message: expect.stringContaining('No real Android phone is registered'),
    });
    expect(driver.requests).toHaveLength(1);
  });

  it('is tried again while Simlock is busy with the emulator', async () => {
    let refusals = 2;
    driver.onStart = () => {
      if (refusals-- > 0) {
        throw new PhoneUnavailableError('Simlock answered REQUESTER_ALREADY_LEASED');
      }
    };

    expect(await borrow(await add('a'), REAL_ANDROID)).toMatchObject({state: 'ready'});
    expect(driver.requests).toHaveLength(3);
  });

  it.each(['unplugged', 'untrusted', 'quarantined'] as const)(
    'says at once that it is %s, keeps the place in line and does not hold up the emulator',
    async state => {
      await restartPhones({borrowWaitMs: 60_000});
      driver.realAndroid = state;
      const id = await add('a');

      expect(await borrow(id, REAL_ANDROID)).toMatchObject({
        ...{state: 'waiting', position: 1, isMacAway: false},
        realAndroidState: state,
      });
      expect(await borrow(id, EMULATOR)).toMatchObject({state: 'ready'});

      driver.realAndroid = 'ready';
      await vi.waitFor(async () => {
        expect(await loansOf(id)).toMatchObject([{state: 'held'}, {state: 'held'}]);
      });
    },
  );

  it('waits silently while it is cleaned up', async () => {
    await restartPhones({borrowWaitMs: 60_000, macAlertMs: 0});
    driver.realAndroid = 'reclaiming';
    const borrowed = borrow(await add('a'), REAL_ANDROID);
    await vi.waitFor(() => {
      expect(driver.requests.length).toBeGreaterThan(3);
    });

    driver.realAndroid = 'ready';

    expect(await borrowed).toMatchObject({state: 'ready'});
    expect(realPhoneAlerts).toEqual([]);
  });

  it('says that it is cleaned up once the call stops waiting', async () => {
    driver.realAndroid = 'reclaiming';

    expect(await borrow(await add('a'), REAL_ANDROID)).toMatchObject({
      realAndroidState: 'reclaiming',
    });
  });

  it('is left out of the answers about other phones, and of all while the Mac is away', async () => {
    driver.realAndroid = 'unplugged';
    const [first, second] = [await add('a'), await add('b')];
    await borrow(first);
    await borrow(first, REAL_ANDROID);

    expect(await borrow(second)).toEqual({
      ...{state: 'waiting', position: 1, isStarting: false, isMacAway: false},
    });

    driver.macState = 'disconnected';
    await expect
      .poll(() => borrow(first, REAL_ANDROID))
      .toEqual({state: 'waiting', position: 1, isStarting: false, isMacAway: true});
  });

  describe('the alert', () => {
    /** Changes the state of the phone, and lets a few tries go by. */
    async function change(state: RealAndroidState): Promise<void> {
      driver.realAndroid = state;
      const {length} = driver.requests;
      await vi.waitFor(() => {
        expect(driver.requests.length).toBeGreaterThan(length + 2);
      });
    }

    async function pass(ms = 100): Promise<void> {
      await new Promise(resolve => setTimeout(resolve, ms));
    }

    it('is sent once, with the last problem', async () => {
      await restartPhones({macAlertMs: 400});
      await pass(500);
      // Nobody waits
      expect(realPhoneAlerts).toEqual([]);

      driver.realAndroid = 'unplugged';
      await borrow(await add('a'), REAL_ANDROID);
      await change('quarantined');
      // Phones of others do not count
      const other = await add('b');
      await borrow(other);
      await borrow(other, EMULATOR);

      await vi.waitFor(() => {
        expect(realPhoneAlerts).toEqual(['quarantined']);
      });
      await pass(500);
      expect(realPhoneAlerts).toHaveLength(1);
      expect(macAlerts).toBe(0);
    });

    it.each([
      {
        why: 'the phone is cleaned up',
        reset: async () => {
          await change('reclaiming');
          driver.realAndroid = 'unplugged';
        },
      },
      {
        why: 'nobody waits',
        reset: async (id: string) => {
          await phones.giveBack(id, REAL_ANDROID);
          await pass();
          await borrow(id, REAL_ANDROID);
        },
      },
      {
        why: 'the phone was lent',
        reset: async (id: string) => {
          driver.realAndroid = 'ready';
          await vi.waitFor(async () => {
            expect(await loansOf(id)).toMatchObject([{state: 'held'}]);
          });
          driver.realAndroid = 'unplugged';
          await phones.giveBack(id, REAL_ANDROID);
          await borrow(id, REAL_ANDROID);
        },
      },
      {
        why: 'the Mac was away',
        reset: async () => {
          driver.macState = 'disconnected';
          await pass();
          driver.macState = 'connected';
        },
      },
    ])('is sent again after $why', async ({reset}) => {
      await restartPhones({macAlertMs: 150});
      driver.realAndroid = 'unplugged';
      const id = await add('a');
      await borrow(id, REAL_ANDROID);
      await vi.waitFor(() => {
        expect(realPhoneAlerts).toEqual(['unplugged']);
      });

      await reset(id);

      await vi.waitFor(() => {
        expect(realPhoneAlerts).toEqual(['unplugged', 'unplugged']);
      });
    });

    it('is not sent besides the one that the Mac is away', async () => {
      await restartPhones({macAlertMs: 150});
      driver.realAndroid = 'unplugged';
      driver.macState = 'disconnected';
      await borrow(await add('a'), REAL_ANDROID);

      await vi.waitFor(() => {
        expect(macAlerts).toBe(1);
      });
      await pass(300);
      expect(realPhoneAlerts).toEqual([]);
    });
  });

  it('is only a plain Android phone, whatever the code does', async () => {
    const id = await add('a');
    const insert = (platform: string, full: boolean) =>
      sql.query(
        `INSERT INTO "PhoneLoan" (id, "workspaceId", platform, real, "full", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, $2, true, $3, now(), now())`,
        [id, platform, full],
      );
    const constraint = expect.stringMatching(/^phone_loan_real_android_only_/);

    await expect(insert('ios', false)).rejects.toMatchObject({constraint});
    await expect(insert('android', true)).rejects.toMatchObject({constraint});
    await borrow(id, EMULATOR);
    await insert('android', false);
    await expect(insert('android', false)).rejects.toMatchObject({
      constraint: expect.stringMatching(/^phone_loan_open_/),
    });
  });
});

it('finds the pod of the workspace for the ports of its phone', async () => {
  const id = await add('a');
  vi.spyOn(workspaces, 'findPodIp').mockResolvedValue('10.0.0.7');
  await borrow(id);

  expect(await driver.requests[0]?.findHost()).toBe('10.0.0.7');
  expect(await driver.requests[0]?.findHost()).toBe('10.0.0.7');
  expect(workspaces.findPodIp).toHaveBeenCalledExactlyOnceWith(id);
});

it('forgets its phones when it stops, without returning them', async () => {
  await borrow(await add('a'));

  await phones.stop();

  expect(driver.phones[0]?.isClosed).toBe(true);
  expect(driver.returned).toEqual([]);
  expect(driver.isClosed).toBe(true);
});
