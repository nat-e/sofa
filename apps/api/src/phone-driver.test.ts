import {once} from 'node:events';
import {existsSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {createServer, type Server} from 'node:net';
import {PHONE_TOOLS} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import versions from '../../../images/simlock/versions.json' with {type: 'json'};
import manifest from '../package.json' with {type: 'json'};
import {FakeSimlock, frame} from '../test/fake-simlock.ts';
import {
  createPhoneDriver,
  type Phone,
  type PhoneDriver,
  PhoneError,
  type PhoneRequest,
  PhoneStartError,
  PhoneUnavailableError,
} from './phone-driver.ts';

const LOAN_ID = '0197f3a0-0000-7000-8000-000000000001';
const NEVER = new AbortController().signal;

let simlock: FakeSimlock;
let driver: PhoneDriver;
let logs: string;

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  simlock = await FakeSimlock.start();
  driver = connectDriver();
});

afterEach(async () => {
  await driver.close();
  simlock.close();
  vi.restoreAllMocks();
});

function connectDriver(): PhoneDriver {
  const created = createPhoneDriver(simlock.env);
  if (!created) {
    throw new Error('There is no driver');
  }
  return created;
}

/** Starts the phone, which is forgotten after the test. */
async function start(
  options: Partial<PhoneRequest> = {},
  signal: AbortSignal = NEVER,
): Promise<Phone> {
  const phone = await driver.startPhone(
    {
      loanId: LOAN_ID,
      platform: 'ios',
      real: false,
      full: false,
      findHost: async () => '127.0.0.1',
      onStarting: () => undefined,
      ...options,
    },
    signal,
  );
  onTestFinished(() => {
    phone.close();
  });
  return phone;
}

/** Returns the real Android phone as the status of Simlock has it. */
function realAndroid(fields: object = {}): Record<string, unknown> {
  return {physical: true, state: 'ready', spec: {physical: true, platform: 'android'}, ...fields};
}

/** Lends the real Android phone from now on, whose processor has this name. */
function lendRealAndroid(abi = 'arm64-v8a'): void {
  simlock.model = {device: 'SM-S901B', os: '35'};
  simlock.devices = [realAndroid()];
  simlock.execute = args => (args.includes('ro.product.cpu.abi') ? {stdout: `${abi}\r\n`} : {});
}

/** Returns the requests of a kind that Simlock got, such as `POST /v1/lease-requests`. */
function requestsOf(request: string) {
  return simlock.requests.filter(entry => entry.request === request);
}

describe('createPhoneDriver', () => {
  it('returns null without any variable', () => {
    expect(createPhoneDriver({})).toBeNull();
  });

  it.each([
    {SOFA_SIMLOCK_URL: 'http://simlock:4700'},
    {SOFA_SIMLOCK_TOKEN: 'slk_secret'},
    {SOFA_SIMLOCK_URL: 'https://simlock:4700', SOFA_SIMLOCK_TOKEN: 'slk_secret'},
    {SOFA_SIMLOCK_URL: 'http://simlock:4700/v1', SOFA_SIMLOCK_TOKEN: 'slk_secret'},
    {SOFA_SIMLOCK_URL: 'simlock', SOFA_SIMLOCK_TOKEN: 'slk_secret'},
    {SOFA_SIMLOCK_URL: 'http://simlock:4700', SOFA_SIMLOCK_TOKEN: 'slk_secret\n'},
  ])('refuses %o, without the token', env => {
    expect(() => createPhoneDriver(env)).toThrow(/^(?!.*slk_secret)/s);
  });
});

it('uses the same agent-device as the Mac', () => {
  expect(manifest.dependencies['agent-device']).toBe(versions['agent-device']);
});

describe('the state of the Mac', () => {
  it('is that of the connection of a worker', async () => {
    expect(await driver.getMacStatus()).toEqual({state: 'connected'});
    simlock.isMacConnected = false;
    simlock.devices = [realAndroid()];
    expect(await driver.getMacStatus()).toEqual({state: 'disconnected'});
  });

  it('is unknown while Simlock does not answer', async () => {
    simlock.close();
    expect(await driver.getMacStatus()).toEqual({state: 'unknown'});
  });

  it.each([
    [{state: 'ready'}, 'ready'],
    [{state: 'ready', presence: {present: true}}, 'ready'],
    [{state: 'ready', presence: {present: false, reason: 'not-present'}}, 'unplugged'],
    [{state: 'ready', presence: {present: false, reason: 'untrusted'}}, 'untrusted'],
    [{state: 'leased'}, 'leased'],
    [{state: 'reclaiming'}, 'reclaiming'],
    [{state: 'quarantined'}, 'quarantined'],
    [{state: 'absent', absentReason: 'untrusted'}, 'untrusted'],
    [{state: 'absent', absentReason: 'not-present'}, 'unplugged'],
    [{state: 'absent'}, 'unplugged'],
    [{state: 'deleted'}, undefined],
    [{state: 'added-later'}, undefined],
    [{physical: false}, undefined],
    [{spec: {platform: 'ios'}}, undefined],
  ])('has the real Android phone, %j, as %s', async (fields, expected) => {
    simlock.devices = [realAndroid({state: 'deleted'}), realAndroid(fields)];

    expect(await driver.getMacStatus()).toEqual({state: 'connected', realAndroid: expected});
    expect(requestsOf('GET /v1/status')).toHaveLength(1);
  });
});

describe('startPhone', () => {
  it('asks for a slim iPhone, waits for it and joins it with a key of its own', async () => {
    simlock.leaseRequests = [{state: 'queued'}, {state: 'booting'}, {state: 'granted'}];
    const onStarting = vi.fn();

    const phone = await start({onStarting});

    expect(phone).toMatchObject({
      leaseId: 'mac-1.lse_1',
      cpu: 'x86_64',
      description: 'iPhone 17, iOS 26.2',
    });
    expect(requestsOf('POST /v1/lease-requests')).toEqual([
      {
        request: 'POST /v1/lease-requests',
        body: {
          platform: 'ios',
          device: 'iPhone 17',
          mode: 'slim',
          runId: LOAN_ID,
          ttlMs: 900_000,
        },
      },
    ]);
    expect(onStarting).toHaveBeenCalledOnce();
    expect(simlock.commands).toMatchObject([
      {command: 'allocate', flags: {backend: 'ios-instance', retainOnClose: true}},
    ]);
    expect(logs).not.toContain('slk_');
  });

  it('asks for a full iPhone, or for any Android phone', async () => {
    await start({full: true});
    await driver.returnPhone('mac-1.lse_1');
    await start({platform: 'android'});

    const [iphone, android] = requestsOf('POST /v1/lease-requests');
    expect(iphone?.body).toMatchObject({mode: 'full'});
    expect(android?.body).toEqual({platform: 'android', runId: LOAN_ID, ttlMs: 900_000});
  });

  it('asks for the real Android phone without a place in line, and wakes it', async () => {
    lendRealAndroid();

    const phone = await start({platform: 'android', real: true});

    expect(phone).toMatchObject({
      cpu: 'arm64',
      description: 'SM-S901B, Android API 35, real phone',
    });
    expect(requestsOf('POST /v1/lease-requests')[0]?.body).toEqual({
      ...{platform: 'android', physical: true, noWait: true},
      ...{runId: LOAN_ID, ttlMs: 900_000},
    });
    expect(simlock.executed).toEqual([
      {tool: 'adb', args: ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']},
      {tool: 'adb', args: ['shell', 'getprop', 'ro.product.cpu.abi']},
    ]);
    expect(simlock.commands).toMatchObject([{flags: {backend: 'android-instance'}}]);
  });

  it('lends a real phone whose screen does not turn on', async () => {
    lendRealAndroid('x86_64');
    const {execute} = simlock;
    simlock.execute = args => (args.includes('KEYCODE_WAKEUP') ? {exitCode: 1} : execute(args));

    expect(await start({platform: 'android', real: true})).toMatchObject({cpu: 'x86_64'});
  });

  it.each([
    {why: 'fails to tell its processor', result: {exitCode: 1, stdout: 'arm64-v8a'}},
    {why: 'has a processor that no build is for', result: {stdout: 'armeabi-v7a'}},
  ])('returns a real phone that $why', async ({result}) => {
    simlock.execute = () => result;

    await expect(start({platform: 'android', real: true})).rejects.toThrow(PhoneStartError);
    expect(simlock.leases.size).toBe(0);
  });

  it('does not try again for a Mac without a real phone, but does if the Mac is away', async () => {
    simlock.refusals.set('POST /v1/lease-requests', {status: 422, code: 'UNKNOWN_MODEL'});

    await expect(start({platform: 'android', real: true})).rejects.toMatchObject({
      name: 'PhoneStartError',
      message: 'No real Android phone is registered on the Mac.',
      retryable: false,
    });
    await expect(start({platform: 'android'})).rejects.toMatchObject({retryable: true});

    simlock.isMacConnected = false;
    await expect(start({platform: 'android', real: true})).rejects.toThrow(PhoneUnavailableError);
  });

  it('takes over a phone that an earlier process started for the loan', async () => {
    simlock.leases.set('mac-1.lse_1', LOAN_ID);

    await start();

    expect(requestsOf('POST /v1/lease-requests')).toEqual([]);
  });

  it.each([
    {status: 503, code: 'NO_CAPACITY'},
    {status: 409, code: 'REQUESTER_ALREADY_LEASED'},
    {status: 401, code: 'UNAUTHENTICATED'},
    {status: 502, code: null},
  ])('says that there is no phone now after $code', async refusal => {
    simlock.refusals.set('POST /v1/lease-requests', refusal);

    await expect(start()).rejects.toThrow(PhoneUnavailableError);
  });

  it('says that there is no phone now if the gateway restarts meanwhile', async () => {
    simlock.leaseRequests = [{state: 'booting'}];
    simlock.refusals.set('GET /v1/lease-requests/req_1', {
      status: 404,
      code: 'UNKNOWN_LEASE_REQUEST',
    });

    await expect(start()).rejects.toThrow(PhoneUnavailableError);
  });

  it('says why the Mac could not start a phone', async () => {
    const error = {code: 'PROVISION_FAILED', message: 'The emulator did not boot'};
    simlock.leaseRequests = [{state: 'booting'}, {state: 'failed', error}];

    await expect(start()).rejects.toThrow(new PhoneStartError('The emulator did not boot'));
  });

  it('cancels the request when it is aborted', async () => {
    simlock.leaseRequests = [{state: 'queued'}];
    const controller = new AbortController();

    const started = start({onStarting: () => controller.abort()}, controller.signal);

    await expect(started).rejects.toThrow('aborted');
    expect(requestsOf('DELETE /v1/lease-requests/req_1')).toHaveLength(1);
  });

  it('returns a phone that agent-device cannot use', async () => {
    simlock.refusals.set('POST /v1/leases/mac-1.lse_1/handovers', {
      status: 500,
      code: 'INTERNAL',
      message: 'Broken',
    });

    await expect(start()).rejects.toThrow(new PhoneStartError('Broken'));
    expect(simlock.leases.size).toBe(0);
  });
});

it('lists, renews and returns phones, also those that Simlock has forgotten', async () => {
  const {leaseId} = await start();
  expect(await driver.listLeases()).toEqual([{leaseId, loanId: LOAN_ID}]);
  expect(await driver.renewLease(leaseId)).toBe(true);

  await driver.returnPhone(leaseId);
  await driver.returnPhone(leaseId);

  expect(await driver.listLeases()).toEqual([]);
  expect(await driver.renewLease(leaseId)).toBe(false);
});

it('only calls a failure of a lease temporary if it is', async () => {
  const {leaseId} = await start();
  const request = `POST /v1/leases/${leaseId}/renew`;
  simlock.refusals.set(request, {status: 503, code: 'WORKER_UNREACHABLE'});
  await expect(driver.renewLease(leaseId)).rejects.toThrow(PhoneUnavailableError);

  simlock.refusals.set(request, {status: 500, code: 'INTERNAL', message: 'Broken'});
  await expect(driver.renewLease(leaseId)).rejects.toMatchObject({
    name: 'SimlockError',
    message: 'Broken',
  });
});

/** The elements of a screen. */
const NODES = [
  {ref: 'e1', kind: 'group', index: 0},
  {ref: 'e2', kind: 'text-field', label: 'Name', value: 'Nate', focused: true},
  {ref: 'e3', kind: 'text-field', label: 'Password', value: 'hunter2', password: true},
  {ref: 'e4', kind: 'button', label: 'Save "it"', enabled: false},
  {ref: 'e5', kind: 'list', rect: {x: 0, y: 100, width: 400, height: 1_000}},
  {ref: 'e6', kind: 'key', label: 'Q'},
  {ref: 'e7', kind: 'cell', identifier: 'row-1', selected: true},
];
const SCREEN = [
  '@e2 [text-field] "Name" = "Nate" (focused)',
  '@e3 [text-field] "Password"',
  '@e4 [button] "Save \\"it\\"" (disabled)',
  '@e5 [list]',
  '@e7 [cell] "row-1" (selected)',
].join('\n');

/** Returns the screen after an action, with these lines of its difference. */
function settled(lines: Array<{kind: string; text: string}>, fields: object = {}) {
  return {
    settle: {
      settled: true,
      diff: {summary: {additions: 1, removals: 1, unchanged: 3}, lines, ...fields},
    },
  };
}

/** Makes agent-device answer some commands, and all others with nothing. */
function answerCommands(replies: Record<string, ReturnType<FakeSimlock['reply']>>): void {
  simlock.reply = ({command}) => replies[command] ?? {};
}

/** The failure of a command on a phone that a restarted agent-device has forgotten. */
const FORGOTTEN = {
  failure: {code: 'UNAUTHORIZED', message: 'Not active', reason: 'LEASE_NOT_FOUND'},
};

/** Makes agent-device forget the phone once, when it gets this command. */
function forgetPhoneAt(name: string, reply: FakeSimlock['reply']): void {
  let hasForgotten = false;
  simlock.reply = command => {
    if (command.command === name && !hasForgotten) {
      hasForgotten = true;
      return FORGOTTEN;
    }
    return reply(command);
  };
}

/** Returns what agent-device was asked to do with logs, in order. */
function logActions(): Array<string | undefined> {
  return simlock.commands
    .filter(({command}) => command === 'logs')
    .map(({positionals: [action]}) => action);
}

function commandNames(): string[] {
  return simlock.commands.map(({command}) => command).filter(name => name !== 'allocate');
}

describe('a phone', () => {
  const snapshot = {nodes: NODES, viewport: {width: 400, height: 800}, truncated: false};

  it('shows its screen, without passwords, keys and what says nothing', async () => {
    answerCommands({snapshot});
    const phone = await start();

    const {text, picture} = await phone.look({waitMs: 0, picture: false}, NEVER);

    expect(text).toBe(SCREEN);
    expect(picture).toBeUndefined();
  });

  it('adds a picture', async () => {
    simlock.reply = ({command, positionals}) =>
      command === 'screenshot'
        ? {
            path: positionals[0],
            artifacts: [
              {field: 'path', artifactId: 'a1', fileName: 'screen.png', artifactType: 'screenshot'},
            ],
          }
        : snapshot;
    const phone = await start();

    const {picture} = await phone.look({waitMs: 0, picture: true}, NEVER);

    expect(picture).toEqual({
      data: Buffer.from('a picture').toString('base64'),
      mimeType: 'image/png',
    });
  });

  it('waits for a text, and says if it does not show', async () => {
    const failure = {message: 'wait timed out', reason: 'wait_target_absent'};
    answerCommands({snapshot, wait: {waitedMs: 5}});
    const phone = await start();
    const options = {waitFor: 'Welcome', waitMs: 100, picture: false};
    expect((await phone.look(options, NEVER)).text).toBe(SCREEN);

    simlock.reply = ({command}) => (command === 'wait' ? {failure} : snapshot);
    vi.spyOn(Date, 'now').mockReturnValueOnce(0);

    expect((await phone.look(options, NEVER)).text).toMatch(/^The text did not show within 0 /);
  });

  it('says what an action changed, without the references that no longer work', async () => {
    answerCommands({
      press: settled([
        {kind: 'removed', text: '@e4 [button] "Save"'},
        {kind: 'added', text: '@e4 [text] "Saved"'},
        {kind: 'added', text: '@e5 [group]'},
        {kind: 'unchanged', text: '@e2 [text-field] "Name"'},
      ]),
    });
    const phone = await start();

    expect(await phone.tap('@e4', NEVER)).toBe(
      'What changed on the screen. Look at the phone for the other elements:\n\n' +
        '- [button] "Save"\n+ @e4 [text] "Saved"',
    );
    expect(simlock.commands.at(-1)).toMatchObject({
      command: 'press',
      positionals: ['@e4'],
      flags: {settle: true},
    });
  });

  it.each([
    {why: 'agent-device cannot compare', press: {}},
    {why: 'the change is long', press: settled([], {truncated: true})},
    {
      why: 'all has changed',
      press: settled([], {summary: {additions: 9, removals: 9, unchanged: 0}}),
    },
  ])('shows the whole screen if $why', async ({press}) => {
    answerCommands({press, snapshot});
    const phone = await start();

    expect(await phone.tap('@e4', NEVER)).toBe(SCREEN);
  });

  it('says that nothing changed', async () => {
    answerCommands({back: settled([]), snapshot});
    const phone = await start();

    expect(await phone.back(NEVER)).toBe(`Nothing changed. The screen is still:\n\n${SCREEN}`);
  });

  it.each([
    {typed: {element: '@e2', clear: true, submit: false}, expected: ['fill']},
    {
      typed: {element: '@e2', clear: true, submit: true},
      expected: ['fill', 'keyboard', 'wait', 'snapshot'],
    },
    {
      typed: {element: '@e2', clear: false, submit: false},
      expected: ['press', 'type', 'wait', 'snapshot'],
    },
    {typed: {clear: false, submit: true}, expected: ['type', 'keyboard', 'wait', 'snapshot']},
  ])('types with $typed', async ({typed, expected}) => {
    const fill = settled([{kind: 'added', text: '@e2 [text-field] "Hi"'}]);
    answerCommands({fill, snapshot});
    const phone = await start();

    await phone.type({text: 'Hi', ...typed}, NEVER);

    expect(commandNames()).toEqual(expected);
  });

  it('scrolls the screen, or the visible part of a list', async () => {
    const swiped = settled([{kind: 'added', text: '@e9 [cell] "Row 9"'}]);
    simlock.reply = ({command}) => {
      switch (command) {
        case 'snapshot':
          return snapshot;
        case 'get':
          return {ref: 'e5', node: NODES[4]};
        default:
          return swiped;
      }
    };
    const phone = await start();
    await phone.look({waitMs: 0, picture: false}, NEVER);

    expect(await phone.scroll('down', undefined, NEVER)).toContain('+ @e9 [cell] "Row 9"');
    expect(simlock.commands.at(-1)).toMatchObject({command: 'scroll', positionals: ['down']});

    expect(await phone.scroll('down', '@e5', NEVER)).toContain('+ @e9 [cell] "Row 9"');
    // The list goes from 100 to the end of the screen at 800
    expect(simlock.commands.at(-1)).toMatchObject({
      command: 'swipe',
      input: {from: {x: 200, y: 660}, to: {x: 200, y: 240}},
    });
  });

  it('opens an app or a link, and returns the screen', async () => {
    answerCommands({open: {appBundleId: 'com.example.app', session: 'a'}, snapshot});
    const phone = await start();

    const {text} = await phone.open({app: 'com.example.app', restart: true}, NEVER);
    await phone.open({url: 'app://settings', restart: false}, NEVER);
    await phone.open({app: 'com.example.app', url: 'app://a', restart: false}, NEVER);

    expect(text).toBe(SCREEN);
    const opened = simlock.commands.filter(({command}) => command === 'open');
    expect(opened.map(({positionals}) => positionals)).toEqual([
      ['com.example.app'],
      ['app://settings'],
      ['com.example.app', 'app://a'],
    ]);
    expect(opened[0]?.flags).toMatchObject({relaunch: true, platform: 'ios'});
  });

  it('installs a build from the disk of the Mac', async () => {
    const iphone = await start();
    await iphone.install('/builds/a.app', NEVER);
    expect(simlock.executed).toEqual([{tool: 'simctl', args: ['install', '/builds/a.app']}]);

    simlock.execute = () => ({exitCode: 1, stderr: 'failed to stat: No such file or directory'});
    await expect(iphone.install('/builds/a.app', NEVER)).rejects.toMatchObject({
      code: 'BUILD_NOT_FOUND',
    });
    simlock.execute = () => ({exitCode: 1, stderr: 'INSTALL_FAILED_OLDER_SDK'});
    await expect(iphone.install('/builds/a.app', NEVER)).rejects.toThrow('OLDER_SDK');

    simlock.execute = () => ({});
    const android = await start({platform: 'android'});
    await android.install('/builds/a.apk', NEVER);
    expect(simlock.executed.at(-1)).toEqual({
      tool: 'adb',
      args: ['install', '-r', '-t', '/builds/a.apk'],
    });
  });

  it('installs a build on a real phone for its current user only', async () => {
    lendRealAndroid();
    const phone = await start({platform: 'android', real: true});

    await phone.install('/builds/a.apk', NEVER);

    expect(simlock.executed.at(-1)).toEqual({
      tool: 'adb',
      args: ['install', '-r', '-t', '--user', 'current', '/builds/a.apk'],
    });
    simlock.execute = () => ({
      exitCode: 1,
      stderr: 'adb: failed to install a.apk: Failure [INSTALL_FAILED_NO_MATCHING_ABIS: res=-113]',
    });
    await expect(phone.install('/builds/a.apk', NEVER)).rejects.toThrow(
      new PhoneError('PHONE_FAILED', 'This APK has no arm64 native code for this phone.'),
    );
  });

  it('forgets what agent-device kept of it', async () => {
    const phone = await start();
    await phone.back(NEVER);
    const folder = String(simlock.commands.at(-1)?.flags.stateDir);
    expect(existsSync(folder)).toBe(true);

    phone.close();

    await vi.waitFor(() => {
      expect(existsSync(folder)).toBe(false);
    });
  });
});

describe('the logs', () => {
  function answerLogs(entries: Array<{raw: string; level?: string; source?: string}>): void {
    simlock.reply = ({command, positionals: [action]}) => {
      if (command !== 'logs') {
        return {appBundleId: 'com.example.app', nodes: []};
      }
      return action === 'start'
        ? {started: true, cursor: 'c-0'}
        : {entries: entries.map(entry => ({kind: 'log', ...entry})), endCursor: 'c-9'};
    };
  }

  it('has only what the code of an app on an iPhone wrote', async () => {
    const line = (rest: string) => `2026-12-27 02:03:37.633 ${rest}`;
    const own = [
      line('Df app[33:99a] (Foundation) from NSLog'),
      line('I  app[33:99a] [com.facebook.react.log:javascript] from React Native'),
      line('Df app[33:99a] (app) from os_log'),
      line('Df app[33:99a] (libswiftCore.dylib) Fatal error'),
    ];
    const others = [
      line('E  app[33:99a] (CoreHaptics) CHHapticPattern.mm:487'),
      line('A  app[33:99a] (Foundation) an activity'),
      line('I  app[33:99a] [com.apple.UIKit:AppLifecycle] a scene'),
    ];
    answerLogs([...own, ...others].map(raw => ({raw})));
    simlock.execute = args =>
      args.includes('log')
        ? {
            stdout: [
              line(
                'Df runningboardd[7:9] [c:t] [app<com.example.app((null))>:33] termination reported by launchd (2, 11, 11)',
              ),
              line(
                'Df runningboardd[7:9] [c:t] [app<com.example.app((null))>:34] termination reported by launchd (2, 9, 9)',
              ),
              line(
                'Df runningboardd[7:9] [c:t] [app<com.other((null))>:35] termination reported by launchd (2, 11, 11)',
              ),
            ].join('\n'),
          }
        : {};
    const phone = await start();
    await phone.open({app: 'com.example.app', restart: false}, NEVER);

    expect(await phone.readLogs(NEVER)).toBe(
      [
        '# Crashes since the last call',
        '2026-12-27 02:03:37.633 com.example.app crashed with signal 11',
        '# Log of com.example.app since the last call',
        own.join('\n'),
      ].join('\n\n'),
    );
  });

  it('has the crashes of an Android phone once, and goes on where it ended', async () => {
    answerLogs([
      {raw: 'a debug line', level: 'debug', source: 'Chatty'},
      {raw: 'from JavaScript', level: 'debug', source: 'ReactNativeJS'},
      {raw: 'a warning', level: 'warning'},
    ]);
    const later = Math.floor(Date.now() / 1_000) + 5;
    simlock.execute = () => ({
      stdout: `--- beginning of crash\n  1000.916 7 7 E AndroidRuntime: old\n  ${later}.916 7 7 E AndroidRuntime: FATAL EXCEPTION: main\n`,
    });
    const phone = await start({platform: 'android'});
    await phone.open({app: 'com.example.app', restart: false}, NEVER);

    const first = await phone.readLogs(NEVER);
    const second = await phone.readLogs(NEVER);

    expect(first).toContain('FATAL EXCEPTION');
    expect(first).not.toContain('old');
    expect(first).toMatch(/last call\n\nfrom JavaScript\na warning$/);
    expect(second).toMatch(/^# Crashes since the last call\n\nNone/);
    const reads = simlock.commands.filter(({positionals}) => positionals[0] === 'read');
    expect(reads.map(({positionals}) => positionals[2])).toEqual(['c-0', 'c-9']);
  });

  it('stays that of the app after a link that does not say which app opened it', async () => {
    answerLogs([{raw: 'a line', level: 'info'}]);
    const phone = await start({platform: 'android'});
    await phone.open({app: 'com.example.app', restart: false}, NEVER);
    const {reply} = simlock;
    simlock.reply = command => (command.command === 'open' ? {} : reply(command));

    await phone.open({url: 'app://settings', restart: false}, NEVER);

    expect(await phone.readLogs(NEVER)).toMatch(/# Log of com\.example\.app .*\n\na line$/);
    expect(logActions()).toEqual(['start', 'read']);
  });

  it('is not kept after a link that opens an unknown app first', async () => {
    simlock.reply = () => ({nodes: []});
    const phone = await start();

    await phone.open({url: 'https://example.com', restart: false}, NEVER);

    expect(logActions()).toEqual([]);
    await expect(phone.readLogs(NEVER)).rejects.toThrow('No app was opened');
  });

  it('goes on from a new place after agent-device has restarted', async () => {
    let hasRestarted = false;
    let starts = 0;
    simlock.reply = ({command, positionals: [action, , cursor]}) => {
      if (command !== 'logs') {
        return {appBundleId: 'com.example.app', nodes: []};
      }
      if (action === 'start') {
        return {started: true, cursor: `start-${++starts}`};
      }
      if (!hasRestarted) {
        hasRestarted = true;
        return FORGOTTEN;
      }
      return cursor === 'start-2'
        ? {entries: [{kind: 'log', raw: 'a line', level: 'info'}], endCursor: 'end'}
        : {failure: {message: 'The cursor is not valid'}};
    };
    const phone = await start({platform: 'android'});
    await phone.open({app: 'com.example.app', restart: false}, NEVER);

    expect(await phone.readLogs(NEVER)).toMatch(/\n\na line$/);
    expect(logActions()).toEqual(['start', 'read', 'start', 'read']);
  });

  it('still has the crashes if a restarted agent-device cannot keep the log', async () => {
    let starts = 0;
    simlock.reply = ({command, positionals: [action]}) => {
      if (command !== 'logs') {
        return {appBundleId: 'com.example.app', nodes: []};
      }
      if (action === 'start') {
        return starts++ === 0 ? {cursor: 'c-0'} : {failure: {message: 'No app is open'}};
      }
      return FORGOTTEN;
    };
    const phone = await start({platform: 'android'});
    await phone.open({app: 'com.example.app', restart: false}, NEVER);

    expect(await phone.readLogs(NEVER)).toMatch(/last call\n\nNothing$/);
  });

  it('looks for the same crashes again after it could not read them', async () => {
    answerLogs([]);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const phone = await start();
    await phone.open({app: 'com.example.app', restart: false}, NEVER);
    const request = `POST /v1/leases/${phone.leaseId}/exec`;

    now.mockReturnValue(2_000_000);
    simlock.refusals.set(request, {status: 503, code: 'WORKER_UNREACHABLE'});
    await expect(phone.readLogs(NEVER)).rejects.toMatchObject({code: 'MAC_UNAVAILABLE'});
    simlock.refusals.clear();
    await phone.readLogs(NEVER);
    await phone.readLogs(NEVER);

    const starts = simlock.executed.map(({args}) => args[args.indexOf('--start') + 1]);
    expect(starts).toEqual(['@1000', '@2000']);
  });

  it('keeps the latest lines of a long log', async () => {
    answerLogs(
      Array.from({length: 400}, (_, index) => ({
        raw: `${index} ${'a'.repeat(100)}`,
        level: 'info',
      })),
    );
    const phone = await start({platform: 'android'});
    await phone.open({app: 'com.example.app', restart: false}, NEVER);

    const text = await phone.readLogs(NEVER);

    expect(text.length).toBeLessThan(11_000);
    expect(text).toMatch(/the last \d+ of 400/);
    expect(text).toMatch(/\n399 a+$/);
  });
});

describe("Android's message that something is not responding", () => {
  const message = {
    nodes: [
      {
        ref: 'e1',
        kind: 'text',
        label: "System UI isn't responding",
        identifier: 'android:id/alertTitle',
      },
      {ref: 'e2', kind: 'button', label: 'Close app', identifier: 'android:id/aerr_close'},
      {ref: 'e3', kind: 'button', label: 'Wait', identifier: 'android:id/aerr_wait'},
    ],
  };
  const app = {nodes: [{ref: 'e1', kind: 'text', label: 'Welcome'}]};

  /** Opens an app under a message about a package, which goes away once it is answered. */
  async function openUnderMessage(subject: string): Promise<string> {
    let isAnswered = false;
    simlock.reply = ({command}) => {
      if (command === 'press') {
        isAnswered = true;
      }
      return command === 'open' ? {appBundleId: 'com.example.app'} : isAnswered ? app : message;
    };
    simlock.execute = () => ({
      stdout: `  mCurrentFocus=Window{63d u0 Application Not Responding: ${subject}}`,
    });
    const phone = await start({platform: 'android'});
    return (await phone.open({app: 'com.example.app', restart: false}, NEVER)).text;
  }

  it('is answered with "Wait" if it is about the system', async () => {
    expect(await openUnderMessage('com.android.systemui')).toBe('@e1 [text] "Welcome"');
    expect(simlock.commands.find(({command}) => command === 'press')?.positionals).toEqual(['@e3']);
  });

  it('stays if it is about the app', async () => {
    expect(await openUnderMessage('com.example.app')).toContain('@e3 [button] "Wait"');
    expect(commandNames()).not.toContain('press');
  });
});

describe('a failure', () => {
  it.each([
    [{message: 'Ref @e4 expired', reason: 'ref_frame_expired'}, 'ELEMENT_OUTDATED'],
    [{message: 'Gone', reason: 'LEASE_ENDED_BY_HOST'}, 'PHONE_LOST'],
    [{message: 'Not connected', reason: 'WORKER_UNREACHABLE'}, 'MAC_UNAVAILABLE'],
    [{message: 'It is covered'}, 'PHONE_FAILED'],
  ])('of agent-device, %o, becomes %s', async (failure, code) => {
    answerCommands({press: {failure}});
    const phone = await start();

    await expect(phone.tap('@e4', NEVER)).rejects.toMatchObject({name: 'PhoneError', code});
  });

  it('says that the phone is lost once its key no longer works', async () => {
    const phone = await start();
    await driver.returnPhone(phone.leaseId);

    await expect(phone.back(NEVER)).rejects.toMatchObject({code: 'PHONE_LOST'});
  });

  it('says that time is up', async () => {
    const phone = await start();

    await expect(phone.back(AbortSignal.abort())).rejects.toMatchObject({code: 'PHONE_TIMEOUT'});
  });

  it('makes a phone join again after agent-device has restarted', async () => {
    forgetPhoneAt('back', () => ({nodes: []}));
    const phone = await start();

    await phone.back(NEVER);

    expect(simlock.commands.filter(({command}) => command === 'allocate')).toHaveLength(2);
  });

  it('does not end the wait for a text when agent-device has restarted', async () => {
    forgetPhoneAt('wait', ({command}) => (command === 'wait' ? {waitedMs: 5} : {nodes: NODES}));
    const phone = await start();

    const {text} = await phone.look({waitFor: 'Welcome', waitMs: 100, picture: false}, NEVER);

    expect(text).toBe(SCREEN);
    expect(commandNames()).toEqual(['wait', 'wait', 'snapshot']);
  });
});

describe('the ports', () => {
  let server: Server;
  let port: number;
  let received: Buffer[];

  beforeEach(async () => {
    received = [];
    server = createServer({allowHalfOpen: true}, socket => {
      socket.on('data', chunk => {
        received.push(Buffer.from(chunk));
      });
      socket.on('error', () => undefined);
      socket.on('end', () => {
        // More than Simlock accepts at once
        socket.end(Buffer.alloc(300_000, 'a'));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    ({port} = server.address() as AddressInfo);
  });

  afterEach(() => {
    server.close();
  });

  function tunnel() {
    const [first] = simlock.tunnels;
    if (!first) {
      throw new Error('There is no tunnel');
    }
    return first;
  }

  /** Returns what a connection got: the frames of a kind, without their headers. */
  function framesOf(kind: number, connection: number): Buffer[] {
    return tunnel()
      .frames.filter(data => data[0] === kind && data.readUInt32BE(1) === connection)
      .map(data => data.subarray(5));
  }

  it('lead to the pod, both ways, no faster than Simlock accepts', async () => {
    const phone = await start();
    await phone.setPorts([port]);
    const {socket} = tunnel();
    expect(tunnel().ports).toEqual([port]);

    socket.send(frame(0x02, 1, JSON.stringify({kind: 'reverse', devicePort: port})));
    socket.send(frame(0x03, 1, 'hello '));
    socket.send(frame(0x03, 1, 'pod'));
    socket.send(frame(0x05, 1));

    const size = () => Buffer.concat(framesOf(0x03, 1)).length;
    await vi.waitFor(() => {
      expect(size()).toBe(262_144);
    });
    expect(Buffer.concat(received).toString()).toBe('hello pod');
    // The bytes that it took, which Simlock can send again
    expect(framesOf(0x04, 1).map(credit => credit.readUInt32BE())).toEqual([6, 3]);
    expect(framesOf(0x05, 1)).toEqual([]);

    const credit = Buffer.alloc(4);
    credit.writeUInt32BE(100_000);
    socket.send(frame(0x04, 1, credit));
    await vi.waitFor(() => {
      expect(size()).toBe(300_000);
      expect(framesOf(0x05, 1)).toHaveLength(1);
    });
    expect(framesOf(0x03, 1).every(data => data.length <= 65_536)).toBe(true);
  });

  it('never lead to another port, or to a workspace without a pod', async () => {
    const findHost = vi.fn(async () => null);
    const phone = await start({findHost});
    await phone.setPorts([port]);
    const {socket} = tunnel();

    socket.send(frame(0x02, 1, JSON.stringify({kind: 'reverse', devicePort: port + 1})));
    await vi.waitFor(() => {
      expect(framesOf(0x06, 1)).toHaveLength(1);
    });
    expect(findHost).not.toHaveBeenCalled();

    socket.send(frame(0x02, 3, JSON.stringify({kind: 'reverse', devicePort: port})));
    await vi.waitFor(() => {
      expect(framesOf(0x06, 3)).toHaveLength(1);
    });
  });

  it('say why the Mac cannot open them', async () => {
    const message = 'port 8081 is already in use on the worker';
    simlock.tunnelRefusal = {code: 'TUNNEL_PORT_IN_USE', message};
    const phone = await start();

    await expect(phone.setPorts([8081])).rejects.toThrow(
      new PhoneError('PORT_UNAVAILABLE', message),
    );
  });

  it('stop to open when the call is aborted, but stay open after it', async () => {
    const phone = await start();
    await expect(phone.setPorts([port], AbortSignal.abort())).rejects.toMatchObject({
      code: 'PORT_UNAVAILABLE',
    });
    expect(simlock.tunnels).toEqual([]);

    const controller = new AbortController();
    await phone.setPorts([port], controller.signal);
    controller.abort();

    const {socket} = tunnel();
    await new Promise(resolve => {
      setTimeout(resolve, 100);
    });
    expect(socket.readyState).toBe(socket.OPEN);
  });

  it('open again after the gateway has restarted, but not once they are closed', async () => {
    const phone = await start();
    await phone.setPorts([port]);

    simlock.closeTunnels();
    await vi.waitFor(
      () => {
        expect(simlock.tunnels).toHaveLength(1);
      },
      {timeout: 10_000},
    );

    const {socket} = tunnel();
    await phone.setPorts([]);
    await vi.waitFor(() => {
      expect(socket.readyState).toBe(socket.CLOSED);
    });
  });
});

it('takes the references that it returns', () => {
  const reference = SCREEN.slice(0, 3);
  const {input} = PHONE_TOOLS.phoneTap;
  expect(input.safeParse({platform: 'ios', element: reference}).success).toBe(true);
});
