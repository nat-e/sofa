import {readFileSync} from 'node:fs';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {AgentState} from '@sofa/contract';
import {MAX_LAST_OUTPUT_LENGTH, MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {AgentConnection} from './agent-connection.ts';
import {PRIMARY_TAB_VARIABLE, type TabOutput, type TabState} from './protocol.ts';

const SUBAGENT_START_CHANNELS = ['subagents:created', 'subagents:started', 'subagents:resuming'];
const SUBAGENT_END_CHANNELS = ['subagents:completed', 'subagents:failed', 'subagents:resumed'];

interface BridgeOptions {
  socketPath: string;
  instructionsPath: string;
}

/**
 * Tells `sofa-agent` what Pi does in this tab, gives Pi its messages, and adds the project's instructions
 * to its prompt. Does nothing in a Pi that is not a tab, such as that of a subagent.
 */
export function bridgePi(pi: ExtensionAPI, {socketPath, instructionsPath}: BridgeOptions): void {
  let connection: AgentConnection | undefined;
  let context: ExtensionContext | undefined;
  let isPrimary = false;
  /** The IDs of the messages Pi got, as `sofa-agent` repeats one that it could not acknowledge. */
  const deliveredIds = new Set<string>();
  let instructions: string | undefined;
  let isBusy = false;
  let isPrompting = false;
  let question: string | undefined;
  let hasFailed = false;
  /** The start of Pi's last answer in this run, if it has any text. */
  let lastAnswer: string | undefined;
  /** The state that `sofa-agent` knows, or gets once this tab is connected. */
  let tabState: TabState = {state: 'idle'};
  const subagents = new Set<string>();
  const unsubscribe: Array<() => void> = [];

  function connect(): void {
    connection = new AgentConnection(socketPath, tabState, {onMessage: deliver});
  }

  /** Reports the state, or that Pi waits for the user if it asks something. */
  function report(state: AgentState): void {
    tabState = withPrimary(isPrompting ? {state: 'waiting', waitingFor: question} : {state});
    connection?.send(tabState);
  }

  /** Returns what this tab sends with whether it is the workspace's first one. */
  function withPrimary<Sent extends TabState | TabOutput>(sent: Sent): Sent {
    return isPrimary ? {...sent, primary: true} : sent;
  }

  /** Gives Pi a message, once. Returns whether Pi has it. */
  function deliver(id: string, text: string): boolean {
    if (deliveredIds.has(id)) {
      return true;
    }
    try {
      // Without a model or while it compacts, which is when it is neither idle nor in a run, Pi would
      // lose this message
      if (!context?.model || (!isBusy && !context.isIdle())) {
        return false;
      }
      // Always as a follow-up, as a run may start at any moment. By default, Pi does not take a text
      // that starts with / for a command, which must stay so: others than the user write messages
      pi.sendUserMessage(text, {deliverAs: 'followUp'});
    } catch {
      // Such as when the session has just been replaced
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

  pi.on('session_start', (_event, ctx) => {
    // Subagents in this process have another mode. Pi started by one of Pi's tools has the variable
    const {env} = process;
    if (ctx.mode !== 'tui' || env.PI_SESSION_ID) {
      return;
    }
    context = ctx;
    isPrimary = env[PRIMARY_TAB_VARIABLE] === '1';
    lastAnswer = undefined;
    tabState = withPrimary({state: 'idle'});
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
            if (connection && !isBusy && context?.isIdle()) {
              report(settledState());
            }
          });
        }),
      );
    }
  });

  // The last event of the start, whose handlers add skills. `setUpPi` makes this handler the last of them,
  // so that Pi knows all skills once a message comes
  pi.on('resources_discover', () => {
    if (context) {
      connect();
    }
  });

  pi.on('before_agent_start', ({systemPromptOptions: {sections}}) => {
    if (!connection) {
      return;
    }
    isBusy = true;
    hasFailed = false;
    lastAnswer = undefined;
    report('working');
    if (instructions !== undefined) {
      sections.project_instructions = instructions;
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
      lastAnswer = cleanAnswer(
        event.message.content.map(block => (block.type === 'text' ? block.text : '')).join(''),
      );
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
      if (lastAnswer !== undefined) {
        connection?.sendOutput(withPrimary({text: lastAnswer}));
      }
    }
    lastAnswer = undefined;
  });

  pi.on('session_shutdown', () => {
    for (const stop of unsubscribe.splice(0)) {
      stop();
    }
    subagents.clear();
    lastAnswer = undefined;
    context = undefined;
    connection?.close();
    connection = undefined;
  });
}

/** Returns a question on one line, short enough for the control plane, or undefined if it is blank. */
function cleanQuestion(title = ''): string | undefined {
  return cutText(title.replaceAll(/[\p{Cc}\s]+/gu, ' '), MAX_WAITING_FOR_LENGTH);
}

/** Returns the start of an answer that the control plane can store, or undefined if it is blank. */
function cleanAnswer(text: string): string | undefined {
  return cutText(text.replaceAll('\0', ''), MAX_LAST_OUTPUT_LENGTH);
}

/** Returns the start of a text without spaces around it, or undefined if it is blank. */
function cutText(text: string, maxLength: number): string | undefined {
  const start = text
    .trim()
    .slice(0, maxLength)
    // The first half of a character that was cut in two
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  return start || undefined;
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
