import {
  isAutonomousKind,
  PHONE_TOOLS,
  PHONE_TOOLS_PROVIDER,
  type PhonePlatform,
  type ToolDefinition,
  type WorkspaceKind,
} from '@sofa/contract';
import type {z} from 'zod';
import {type Phone, PhoneError} from './phone-driver.ts';
import type {BorrowResult, PhoneManager} from './phone-manager.ts';
import type {PrivateToolContext, PrivateToolRegistry} from './private-tools.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {type Answer, answerCall, refuse} from './tool-answers.ts';

/** The time that a call can take. The Outpost stops one after 30 seconds, without an answer of ours. */
const CALL_TIMEOUT_MS = 25_000;
/** The time that `phone_look` waits for a text. */
const LOOK_WAIT_MS = 20_000;

const FILE_EXTENSIONS = {ios: 'app', android: 'apk'} as const;

interface PhoneToolsOptions {
  /** The phones, or null if Sofa has none. */
  phones: PhoneManager | null;
  /** The folder on the Mac with the finished builds, without a slash at the end. Null if unknown. */
  buildsFolder: string | null;
}

/**
 * Makes a registry answer `PHONE_TOOLS`. A workspace only reaches its own phones. Without phones, the
 * tools refuse all calls, so that none goes to Metorial.
 */
export function registerPhoneTools(
  registry: PrivateToolRegistry,
  {phones, buildsFolder}: PhoneToolsOptions,
): void {
  function register<Input extends z.ZodType>(
    {name, input}: ToolDefinition<Input>,
    answer: (
      value: z.infer<Input>,
      caller: PrivateToolContext,
      manager: PhoneManager,
    ) => Promise<Answer>,
  ): void {
    registry.register({
      name,
      providerSlug: PHONE_TOOLS_PROVIDER,
      async execute(args, caller) {
        if (!phones) {
          return refuse('PHONES_NOT_CONFIGURED', 'Sofa has no phones to lend');
        }
        const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
        return answerCall(
          input,
          args,
          value => answer(value, {...caller, signal}, phones),
          refusalCode,
        );
      },
    });
  }

  /** Registers a tool that uses a phone which the workspace has borrowed. */
  function registerUse<Input extends z.ZodType<{platform: PhonePlatform}>>(
    definition: ToolDefinition<Input>,
    use: (phone: Phone, value: z.infer<Input>, signal: AbortSignal) => Promise<Answer>,
  ): void {
    register(definition, (value, {workspaceId, signal}, manager) =>
      manager.usePhone(workspaceId, value.platform, phone => use(phone, value, signal)),
    );
  }

  register(PHONE_TOOLS.phoneBorrow, async (wish, {workspaceId, kind, signal}, manager) => {
    const result = await manager.borrow({workspaceId, ...wish}, signal);
    return {text: formatBorrowed(result, kind)};
  });

  register(PHONE_TOOLS.phoneReturn, async ({platform}, {workspaceId}, manager) => {
    const wasOpen = await manager.giveBack(workspaceId, platform);
    return {text: wasOpen ? 'Returned the phone.' : 'There was no phone to return.'};
  });

  registerUse(PHONE_TOOLS.phoneInstall, async (phone, {platform, build}, signal) => {
    if (buildsFolder === null) {
      throw new PhoneError('BUILD_NOT_FOUND', 'Sofa does not know where the Mac keeps its builds');
    }
    await phone.install(`${buildsFolder}/${build}.${FILE_EXTENSIONS[platform]}`, signal);
    return {text: `Installed the build ${build}. Open the app next.`};
  });

  registerUse(PHONE_TOOLS.phoneOpen, (phone, {app, url, restart}, signal) =>
    phone.open({app, url, restart}, signal),
  );

  registerUse(PHONE_TOOLS.phoneLook, (phone, {waitFor, picture}, signal) =>
    phone.look({waitFor, waitMs: LOOK_WAIT_MS, picture}, signal),
  );

  registerUse(PHONE_TOOLS.phoneTap, async (phone, {element}, signal) => ({
    text: await phone.tap(element, signal),
  }));

  registerUse(PHONE_TOOLS.phoneType, async (phone, {text, element, clear, submit}, signal) => ({
    text: await phone.type({text, element, clear, submit}, signal),
  }));

  registerUse(PHONE_TOOLS.phoneScroll, async (phone, {direction, element}, signal) => ({
    text: await phone.scroll(direction, element, signal),
  }));

  registerUse(PHONE_TOOLS.phoneBack, async (phone, _input, signal) => ({
    text: await phone.back(signal),
  }));

  registerUse(PHONE_TOOLS.phoneLogs, async (phone, _input, signal) => ({
    text: await phone.readLogs(signal),
  }));
}

/** Returns the code of an error that the agent can act on, or null for a failure of the API. */
function refusalCode(error: unknown): string | null {
  return error instanceof PhoneError || error instanceof WorkspaceRefusalError ? error.code : null;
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

  const {position, isStarting, isMacAway} = result;
  const status = isMacAway
    ? 'No Mac is connected to lend a phone.'
    : isStarting
      ? 'The phone is starting, which can take a few minutes.'
      : 'Other workspaces have the phones.';
  return [
    `${status} You are number ${position} in line, and keep that place.`,
    isAutonomousKind(kind)
      ? 'Ask again to go on waiting.'
      : 'You get a message once the phone is ready, so you can do something else or end your turn.',
  ].join('\n');
}
