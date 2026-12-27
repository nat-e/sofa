import {stripVTControlCharacters} from 'node:util';
import {
  isAutonomousKind,
  PHONE_TOOLS,
  PHONE_TOOLS_PROVIDER,
  type RealAndroidState,
  type ToolDefinition,
  type WorkspaceKind,
} from '@sofa/contract';
import type {z} from 'zod';
import type {BuildManager, BuildStatus} from './build-manager.ts';
import {isOpenBuild} from './build-store.ts';
import {type Phone, PhoneError} from './phone-driver.ts';
import type {BorrowResult, PhoneManager, PlaceInLine} from './phone-manager.ts';
import type {PhoneChoice} from './phone-store.ts';
import type {PrivateToolContext, PrivateToolRegistry} from './private-tools.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {type Answer, answerCall} from './tool-answers.ts';

/** The time that a call can take. The Outpost stops one after 30 seconds, without an answer of ours. */
const CALL_TIMEOUT_MS = 25_000;
/** The time that `phone_look` waits for a text. */
const LOOK_WAIT_MS = 20_000;

interface PhoneToolsOptions {
  /** The phones, or null if Sofa has none. */
  phones: PhoneManager | null;
  builds: BuildManager;
}

/**
 * Makes a registry answer `PHONE_TOOLS`. A workspace only reaches its own phones, and the builds of its
 * project. Without phones, their tools refuse all calls, so that none goes to Metorial.
 */
export function registerPhoneTools(
  registry: PrivateToolRegistry,
  {phones, builds}: PhoneToolsOptions,
): void {
  function register<Input extends z.ZodType>(
    {name, input}: ToolDefinition<Input>,
    answer: (value: z.infer<Input>, caller: PrivateToolContext) => Promise<Answer>,
  ): void {
    registry.register({
      name,
      providerSlug: PHONE_TOOLS_PROVIDER,
      async execute(args, caller) {
        const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
        return answerCall(input, args, value => answer(value, {...caller, signal}), refusalCode);
      },
    });
  }

  /** Returns the manager of the phones, or refuses the call without any. */
  function requirePhones(): PhoneManager {
    if (!phones) {
      throw new WorkspaceRefusalError('PHONES_NOT_CONFIGURED', 'Sofa has no phones to lend');
    }
    return phones;
  }

  /** Registers a tool that uses a phone which the workspace has borrowed. */
  function registerUse<Input extends z.ZodType<PhoneChoice>>(
    definition: ToolDefinition<Input>,
    use: (phone: Phone, value: z.infer<Input>, caller: PrivateToolContext) => Promise<Answer>,
  ): void {
    register(definition, (value, caller) =>
      requirePhones().usePhone(caller.workspaceId, value, phone => use(phone, value, caller)),
    );
  }

  register(PHONE_TOOLS.phoneBorrow, async (wish, {workspaceId, kind, signal}) => {
    const result = await requirePhones().borrow({workspaceId, ...wish}, signal);
    return {text: formatBorrowed(result, kind)};
  });

  register(PHONE_TOOLS.phoneReturn, async (choice, {workspaceId}) => {
    const wasOpen = await requirePhones().giveBack(workspaceId, choice);
    return {text: wasOpen ? 'Returned the phone.' : 'There was no phone to return.'};
  });

  registerUse(PHONE_TOOLS.phoneInstall, async (phone, {platform, real, build}, caller) => {
    const path = await builds.findApp(caller, build, {platform, real, cpu: phone.cpu});
    try {
      await phone.install(path, caller.signal);
    } catch (error) {
      if (error instanceof PhoneError && error.code === 'BUILD_NOT_FOUND') {
        await builds.forgetApp(build);
        throw new PhoneError(error.code, `${error.message}. Build it again with app_build`, {
          cause: error,
        });
      }
      throw error;
    }
    return {text: `Installed the build ${build}. Open the app next.`, logFields: {buildId: build}};
  });

  registerUse(PHONE_TOOLS.phoneOpen, (phone, {app, url, restart}, {signal}) =>
    phone.open({app, url, restart}, signal),
  );

  registerUse(PHONE_TOOLS.phoneLook, (phone, {waitFor, picture}, {signal}) =>
    phone.look({waitFor, waitMs: LOOK_WAIT_MS, picture}, signal),
  );

  registerUse(PHONE_TOOLS.phoneTap, async (phone, {element}, {signal}) => ({
    text: await phone.tap(element, signal),
  }));

  registerUse(PHONE_TOOLS.phoneType, async (phone, {text, element, clear, submit}, {signal}) => ({
    text: await phone.type({text, element, clear, submit}, signal),
  }));

  registerUse(PHONE_TOOLS.phoneScroll, async (phone, {direction, element}, {signal}) => ({
    text: await phone.scroll(direction, element, signal),
  }));

  registerUse(PHONE_TOOLS.phoneBack, async (phone, _input, {signal}) => ({
    text: await phone.back(signal),
  }));

  registerUse(PHONE_TOOLS.phoneLogs, async (phone, _input, {signal}) => ({
    text: await phone.readLogs(signal),
  }));

  register(PHONE_TOOLS.appBuild, async (wish, caller) => {
    const status = await builds.request(caller, wish);
    return {text: formatBuild(status, caller.kind), logFields: {buildId: status.build.id}};
  });

  register(PHONE_TOOLS.appBuildStatus, async ({build}, caller) => {
    const status = await builds.waitForChange(caller, build, caller.signal);
    const lines = [formatBuild(status, caller.kind), formatLog(status.build.logTail)];
    return {text: lines.join('\n\n'), logFields: {buildId: build}};
  });
}

/** Returns the code of an error that the agent can act on, or null for a failure of the API. */
function refusalCode(error: unknown): string | null {
  return error instanceof PhoneError || error instanceof WorkspaceRefusalError ? error.code : null;
}

/** The states of the real Android phone that explain a wait. In the others, another workspace has it. */
const REAL_ANDROID_WAITS = new Map<RealAndroidState, string>([
  ['unplugged', 'The real Android phone is not plugged in.'],
  ['untrusted', 'The real Android phone needs USB debugging approval on its screen.'],
  ['reclaiming', 'The real Android phone is cleaning up after the last workspace.'],
  [
    'quarantined',
    'The real Android phone could not finish cleaning up and needs attention on the Mac.',
  ],
]);

/** Returns why a workspace still waits for a phone. */
function explainWait({isStarting, isMacAway, realAndroidState}: PlaceInLine): string {
  if (isMacAway) {
    return 'No Mac is connected to lend a phone.';
  }
  const realAndroidWait = realAndroidState && REAL_ANDROID_WAITS.get(realAndroidState);
  if (realAndroidWait !== undefined) {
    return realAndroidWait;
  }
  return isStarting
    ? 'The phone is starting, which can take a few minutes.'
    : 'Other workspaces have the phones.';
}

/** Returns the answer to a workspace of this kind that asked for a phone. */
function formatBorrowed(result: BorrowResult, kind: WorkspaceKind): string {
  if (result.state === 'ready') {
    const {description, ports, portProblem} = result;
    const list = ports.join(', ');
    return [
      `The phone is ready: ${description}. It has none of your apps yet.`,
      ...(ports.length > 0 && portProblem === null
        ? [`localhost on the phone reaches these ports of this workspace: ${list}.`]
        : []),
      ...(portProblem === null
        ? []
        : [
            `The phone does not reach the ports ${list}: ${portProblem}. Ask again to try once ` +
              'more, or with other ports.',
          ]),
    ].join('\n');
  }

  const {position} = result;
  return [
    `${explainWait(result)} You are number ${position} in line, and keep that place.`,
    isAutonomousKind(kind)
      ? 'Ask again to go on waiting.'
      : 'You get a message once the phone is ready, so you can do something else or end your turn.',
  ].join('\n');
}

/** Returns the answer to a workspace of this kind that asked for a build. */
function formatBuild({build, position, isMacAway}: BuildStatus, kind: WorkspaceKind): string {
  const {id, platform, state, error} = build;
  const name = `Build ${id} for ${platform}`;
  if (!isOpenBuild(build)) {
    return state === 'succeeded'
      ? `${name} has succeeded. Install it with phone_install.`
      : `${name} is ${state}, so there is no app: ${error ?? 'the reason is unknown'}.`;
  }
  return [
    state === 'running'
      ? `${name} is running on the Mac.`
      : `${name} is number ${position} in line${state === 'uploading' ? ', and its files are on the way' : ''}.`,
    ...(isMacAway ? ['No Mac is connected to build it. It keeps its place in line.'] : []),
    isAutonomousKind(kind)
      ? 'Ask app_build_status to go on waiting.'
      : 'You get a message once it ends, so you can do something else or end your turn.',
  ].join('\n');
}

/** Returns the end of the log of a build, without what only a terminal understands. */
function formatLog(logTail: string): string {
  const log = stripVTControlCharacters(logTail).trim();
  return log === '' ? 'It has not logged anything.' : `The end of its log:\n${log}`;
}
