import {readFileSync} from 'node:fs';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {AgentState} from '@sofa/contract';
import {MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {AgentConnection} from './agent-connection.ts';
import {INITIAL_PROMPT_VARIABLE, PRIMARY_TAB_VARIABLE, type TabDirective} from './protocol.ts';

/** The file with the project's instructions, which only exists when there are some. */
export const INSTRUCTIONS_PATH = '/tmp/sofa-instructions.md';

const SUBAGENT_START_CHANNELS = ['subagents:created', 'subagents:started', 'subagents:resuming'];
const SUBAGENT_END_CHANNELS = ['subagents:completed', 'subagents:failed', 'subagents:resumed'];

interface BridgeOptions {
  socketPath: string;
  instructionsPath: string;
}

/**
 * Tells `sofa-agent` what Pi does in this tab, gives Pi the messages from there, and adds the project's
 * instructions to its prompt. Does nothing in a Pi that is not a tab, such as a subagent.
 */
export function bridgePi(pi: ExtensionAPI, {socketPath, instructionsPath}: BridgeOptions): void {
  let connection: AgentConnection | undefined;
  let isPrimary = false;
  /** Whether Pi has yet to start the prompt it was opened with. */
  let hasInitialPrompt = false;
  /** The IDs of the messages Pi got, as `sofa-agent` repeats one that it could not acknowledge. */
  const deliveredIds = new Set<string>();
  let isIdle = () => true;
  let instructions: string | undefined;
  let isBusy = false;
  let isPrompting = false;
  let question: string | undefined;
  let hasFailed = false;
  const subagents = new Set<string>();
  const unsubscribe: Array<() => void> = [];

  /** Reports the state, or that Pi waits for the user if it asks something. */
  function report(state: AgentState): void {
    connection?.send({
      ...(isPrompting ? {state: 'waiting', waitingFor: question} : {state}),
      ...(isPrimary ? {primary: true} : {}),
    });
  }

  /** Gives Pi a message, once. Returns whether Pi has it. */
  function deliver({id, text}: TabDirective, ctx: ExtensionContext): boolean {
    if (deliveredIds.has(id)) {
      return true;
    }
    try {
      // Pi would lose its first prompt if another one ran before it. Without a model or while it
      // compacts, which is when it is neither idle nor in a run, it would lose this message
      if (hasInitialPrompt || !ctx.model || (!isBusy && !ctx.isIdle())) {
        return false;
      }
      // Always as a follow-up, as a run may start at any moment. By default, Pi does not take a text
      // that starts with / for a command, which must stay so: others than the user write messages
      pi.sendUserMessage(text, {deliverAs: 'followUp'});
    } catch (error) {
      // Such as when the session has just been replaced
      if (!(error instanceof Error)) {
        throw error;
      }
      return false;
    }
    deliveredIds.add(id);
    return true;
  }

  function settledState(): AgentState {
    if (hasFailed) {
      return 'error';
    }
    return subagents.size > 0 ? 'background' : 'done';
  }

  pi.on('session_start', (event, ctx) => {
    // Subagents in this process have another mode. Pi started by one of Pi's tools has the variable
    const {env} = process;
    if (ctx.mode !== 'tui' || env.PI_SESSION_ID) {
      return;
    }
    isPrimary = env[PRIMARY_TAB_VARIABLE] === '1';
    hasInitialPrompt = env[INITIAL_PROMPT_VARIABLE] === '1' && event.reason === 'startup';
    const tab = new AgentConnection(
      socketPath,
      {state: 'idle', ...(isPrimary ? {primary: true} : {})},
      directive => {
        tab.sendAck({id: directive.id, ok: deliver(directive, ctx)});
      },
    );
    connection = tab;
    isIdle = () => ctx.isIdle();
    instructions = readOptionalFile(instructionsPath);

    for (const channel of SUBAGENT_START_CHANNELS) {
      unsubscribe.push(
        pi.events.on(channel, data => {
          const id = subagentId(data);
          if (id === undefined) {
            return;
          }
          subagents.add(id);
          if (!isBusy) {
            report(settledState());
          }
        }),
      );
    }
    for (const channel of SUBAGENT_END_CHANNELS) {
      unsubscribe.push(
        pi.events.on(channel, data => {
          const id = subagentId(data);
          if (id === undefined || !subagents.delete(id)) {
            return;
          }
          // Its result can make Pi continue at once, so let that start first
          setImmediate(() => {
            if (connection && !isBusy && isIdle()) {
              report(settledState());
            }
          });
        }),
      );
    }
  });

  pi.on('before_agent_start', event => {
    if (!connection) {
      return;
    }
    isBusy = true;
    hasInitialPrompt = false;
    hasFailed = false;
    report('working');
    if (instructions !== undefined) {
      event.systemPromptOptions.sections.project_instructions = instructions;
    }
  });
  pi.on('agent_start', () => {
    report('working');
  });
  pi.on('tool_execution_start', () => {
    report('working');
  });
  pi.on('message_end', event => {
    if (event.message.role === 'assistant') {
      hasFailed = event.message.stopReason === 'error';
    }
  });

  pi.on('ui_prompt_start', event => {
    isPrompting = true;
    question = cleanQuestion(event.title);
    report('waiting');
  });
  pi.on('ui_prompt_end', () => {
    isPrompting = false;
    question = undefined;
    if (isBusy) {
      report('working');
    } else {
      report(subagents.size > 0 ? settledState() : 'idle');
    }
  });

  pi.on('agent_settled', event => {
    isBusy = false;
    if (event.aborted) {
      report(subagents.size > 0 ? 'background' : 'idle');
    } else {
      report(settledState());
    }
  });

  pi.on('session_shutdown', () => {
    for (const stop of unsubscribe.splice(0)) {
      stop();
    }
    subagents.clear();
    connection?.close();
    connection = undefined;
  });
}

/** Returns a question on one line, short enough for the control plane, or undefined if it is blank. */
function cleanQuestion(title = ''): string | undefined {
  const line = title
    .replaceAll(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_WAITING_FOR_LENGTH)
    // The first half of a character that was cut in two
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  return line || undefined;
}

function subagentId(data: unknown): string | undefined {
  const isObject = typeof data === 'object' && data !== null;
  return isObject && 'id' in data && typeof data.id === 'string' && data.id ? data.id : undefined;
}

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
