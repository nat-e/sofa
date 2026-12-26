import {readFileSync} from 'node:fs';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {AgentState} from '@sofa/contract';
import {MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {AgentConnection} from './agent-connection.ts';
import type {TabState} from './protocol.ts';

/** The file with the project's instructions, which only exists when there are some. */
export const INSTRUCTIONS_PATH = '/tmp/sofa-instructions.md';

/** The command that reloads Pi's config. Pi only lets commands do so. */
const RELOAD_COMMAND = 'sofa-reload';

const SUBAGENT_START_CHANNELS = ['subagents:created', 'subagents:started', 'subagents:resuming'];
const SUBAGENT_END_CHANNELS = ['subagents:completed', 'subagents:failed', 'subagents:resumed'];

interface BridgeOptions {
  socketPath: string;
  instructionsPath: string;
}

/**
 * Tells `sofa-agent` what Pi does in this tab, reloads Pi's config when it asks, and adds the project's
 * instructions to its prompt. Does nothing in a Pi that is not a tab, such as a subagent.
 */
export function bridgePi(pi: ExtensionAPI, {socketPath, instructionsPath}: BridgeOptions): void {
  let connection: AgentConnection | undefined;
  let context: ExtensionContext | undefined;
  let instructions: string | undefined;
  let isBusy = false;
  let isPrompting = false;
  let question: string | undefined;
  let hasFailed = false;
  let isReloadPending = false;
  let isReloading = false;
  /** The state that `sofa-agent` knows, or gets once this tab is connected. */
  let tabState: TabState = {state: 'idle'};
  const subagents = new Set<string>();
  const unsubscribe: Array<() => void> = [];

  function connect(): void {
    connection = new AgentConnection(socketPath, tabState, {onReloadRequest});
  }

  /** Reports the state, or that Pi waits for the user if it asks something. */
  function report(state: AgentState): void {
    tabState = isPrompting ? {state: 'waiting', waitingFor: question} : {state};
    connection?.send(tabState);
  }

  function settledState(): AgentState {
    if (hasFailed) {
      return 'error';
    }
    return subagents.size > 0 ? 'background' : 'done';
  }

  /**
   * Returns whether a reload would interrupt nothing: neither Pi, a question, a compaction, a subagent
   * nor another reload.
   */
  function canReload(): boolean {
    return (
      context?.isIdle() === true && !isReloading && !isBusy && !isPrompting && subagents.size === 0
    );
  }

  /** Reloads Pi's config if `sofa-agent` asked for it and Pi has become idle. */
  function reloadIfIdle(): void {
    if (isReloadPending && canReload()) {
      isReloadPending = false;
      isReloading = true;
      // So that `sofa-agent` asks nothing of a tab that is about to end
      connection?.close();
      pi.sendUserMessage(`/${RELOAD_COMMAND}`, {expandPromptTemplates: true});
    }
  }

  /** Does the same once the current event is over, as Pi is not idle before. */
  function reloadSoon(): void {
    setImmediate(reloadIfIdle);
  }

  function onReloadRequest(syncId: string): void {
    isReloadPending = true;
    const status = canReload() ? 'reloading' : 'deferred';
    if (status === 'deferred') {
      context?.ui.notify('Sofa: new dotfiles. Pi reloads them once it is idle', 'info');
    }
    // Only then, as a reload disconnects this tab
    connection?.acknowledgeReload({syncId, status}, reloadIfIdle);
  }

  pi.registerCommand(RELOAD_COMMAND, {
    description: "Reload Pi's config, as sofa sync does",
    async handler(_args, ctx) {
      try {
        await ctx.reload();
      } finally {
        // Pi refused, as the end of the session would have cleared it
        if (isReloading) {
          isReloading = false;
          // Tries again once Pi is idle
          isReloadPending = true;
          connect();
        }
      }
    },
  });

  pi.on('session_start', (_event, ctx) => {
    // Subagents in this process have another mode. Pi started by one of Pi's tools has the variable
    const {PI_SESSION_ID} = process.env;
    if (ctx.mode !== 'tui' || PI_SESSION_ID) {
      return;
    }
    context = ctx;
    tabState = {state: 'idle'};
    connect();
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
            reloadIfIdle();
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
    reloadSoon();
  });

  pi.on('agent_settled', event => {
    isBusy = false;
    if (event.aborted) {
      report(subagents.size > 0 ? 'background' : 'idle');
    } else {
      report(settledState());
    }
    reloadSoon();
  });

  pi.on('session_compact', reloadSoon);
  pi.on('session_compact_failed', reloadSoon);
  // Pi is not idle either while it summarizes the branch that `/tree` leaves.
  // If `/tree` fails or an extension cancels it, Pi emits no event: the next idle one reloads
  pi.on('session_tree', reloadSoon);
  pi.on('session_before_tree', ({signal}) => {
    signal.addEventListener('abort', reloadSoon, {once: true});
  });

  pi.on('session_shutdown', () => {
    for (const stop of unsubscribe.splice(0)) {
      stop();
    }
    subagents.clear();
    isReloadPending = false;
    isReloading = false;
    context = undefined;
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
