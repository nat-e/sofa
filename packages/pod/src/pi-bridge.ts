import {readFileSync} from 'node:fs';
import type {
  ExtensionAPI,
  ExtensionContext,
  NormalizedBuildSystemPromptOptions,
} from '@earendil-works/pi-coding-agent';
import type {AgentState} from '@sofa/contract';
import {MAX_LAST_OUTPUT_LENGTH, MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {AgentConnection} from './agent-connection.ts';
import {
  READ_METORIAL_SKILL_SNIPPET,
  READ_METORIAL_SKILL_TOOL,
  SkillStore,
} from './metorial-skills.ts';
import {
  INITIAL_PROMPT_VARIABLE,
  PRIMARY_TAB_VARIABLE,
  type TabOutput,
  type TabState,
} from './protocol.ts';

/** The file with the project's instructions, which only exists when there are some. */
export const INSTRUCTIONS_PATH = '/tmp/sofa-instructions.md';

/** The command that reloads Pi's config. Pi only lets commands do so. */
const RELOAD_COMMAND = 'sofa-reload';

const SUBAGENT_START_CHANNELS = ['subagents:created', 'subagents:started', 'subagents:resuming'];
const SUBAGENT_END_CHANNELS = ['subagents:completed', 'subagents:failed', 'subagents:resumed'];

// Pi does not tell when the prompt it was opened with fails, such as without credentials, or is only a
// command. These limit how long messages wait for its run
/** The time Pi has to submit that prompt. */
const OPENING_PROMPT_TIMEOUT_MS = 30_000;
/** The time Pi then has to start its run. */
const RUN_START_TIMEOUT_MS = 10_000;

interface BridgeOptions {
  socketPath: string;
  instructionsPath: string;
  /** The file with the URL of `sofa-agent`'s MCP server, which only exists when the project has tools. */
  mcpUrlPath: string;
}

/** The Metorial skills of a session of Pi. */
interface SkillSession {
  store: SkillStore;
  /** The tools that Pi had at the start of the session. */
  initialTools: string[];
}

/**
 * Tells `sofa-agent` what Pi does in this tab, gives Pi its messages, reloads Pi's config when it asks,
 * and adds the project's instructions to its prompt, and that this is the project's desk if it is. Also
 * gives Pi the project's Metorial skills, which is all it does in a Pi that is not a tab, such as that of
 * a job or a subagent.
 */
export function bridgePi(
  pi: ExtensionAPI,
  {socketPath, instructionsPath, mcpUrlPath}: BridgeOptions,
): void {
  let connection: AgentConnection | undefined;
  let context: ExtensionContext | undefined;
  let isPrimary = false;
  /** The time until which Pi may still start the prompt it was opened with, or 0 if it cannot. */
  let openingPromptDeadline = 0;
  /** The time until which Pi may still start its run for a message, or 0 if it cannot. */
  let messageRunDeadline = 0;
  /** The IDs of the messages Pi got, as `sofa-agent` repeats one that it could not acknowledge. */
  const deliveredIds = new Set<string>();
  let instructions: string | undefined;
  /** The part of the prompt about its workspace, if that is a desk. */
  let deskPrompt: string | undefined;
  let isBusy = false;
  let isPrompting = false;
  let question: string | undefined;
  let hasFailed = false;
  /** The start of Pi's last answer in this run, if it has any text. */
  let lastAnswer: string | undefined;
  let isReloadPending = false;
  let isReloading = false;
  /** The state that `sofa-agent` knows, or gets once this tab is connected. */
  let tabState: TabState = {state: 'idle'};
  const subagents = new Set<string>();
  const unsubscribe: Array<() => void> = [];
  /** The skills of the current session. Pi's API throws for those of one that has ended. */
  let skillSession: SkillSession | undefined;

  function connect(): void {
    connection = new AgentConnection(socketPath, tabState, {onMessage: deliver, onReloadRequest});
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
    // Pi would lose its first prompt if another one ran before it
    if (Date.now() < openingPromptDeadline) {
      return false;
    }
    try {
      // Without a model or while it compacts, which is when it is neither idle nor in a run, Pi would
      // lose this message
      if (!context?.model || (!isBusy && !context.isIdle())) {
        return false;
      }
      // The reload that is about to begin would interrupt the start of the run
      if (isReloadPending && canReload()) {
        return false;
      }
      // Always as a follow-up, as a run may start at any moment. By default, Pi does not take a text
      // that starts with / for a command, which must stay so: others than the user write messages
      pi.sendUserMessage(text, {deliverAs: 'followUp'});
    } catch {
      // Such as when the session has just been replaced
      return false;
    }
    if (!isBusy) {
      messageRunDeadline = Date.now() + RUN_START_TIMEOUT_MS;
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

  /**
   * Returns whether a reload would interrupt nothing: neither Pi, the start of a run, a question, a
   * compaction, a subagent nor another reload.
   */
  function canReload(): boolean {
    return (
      context?.isIdle() === true &&
      !isReloading &&
      !isBusy &&
      !isPrompting &&
      subagents.size === 0 &&
      Date.now() >= runStartDeadline()
    );
  }

  /** Returns the time until which Pi, although idle, may still start a run. */
  function runStartDeadline(): number {
    return Math.max(openingPromptDeadline, messageRunDeadline);
  }

  /** Reloads Pi's config if `sofa-agent` asked for it and Pi has become idle. */
  function reloadIfIdle(): void {
    if (isReloadPending && canReload()) {
      isReloadPending = false;
      isReloading = true;
      // So that `sofa-agent` asks nothing of a tab that is about to end
      connection?.close();
      pi.sendUserMessage(`/${RELOAD_COMMAND}`, {expandPromptTemplates: true});
      return;
    }
    const waitMs = runStartDeadline() - Date.now();
    if (isReloadPending && waitMs > 0) {
      // No event tells that the run did not start
      setTimeout(reloadIfIdle, waitMs).unref();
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

  /** Starts to look for the Metorial skills, without waiting for them. */
  function startSkills(ctx: ExtensionContext): void {
    void skillSession?.store.close();
    const store = new SkillStore({
      mcpUrlPath,
      onSkills() {
        if (skillSession !== session) {
          return;
        }
        pi.registerTool(store.createReadTool());
      },
      onWarning(message) {
        if (skillSession !== session) {
          return;
        }
        if (ctx.mode === 'tui') {
          ctx.ui.notify(`Sofa: ${message}`, 'warning');
        } else if (!process.stderr.isTTY) {
          // On a terminal, this is a subagent in the process of a tab, whose screen it would break
          console.error(message);
        }
      },
    });
    const session: SkillSession = {store, initialTools: pi.getActiveTools()};
    skillSession = session;
    void store.discover();
  }

  /** Lists the Metorial skills in the prompt of the run that starts, if Pi has them in time. */
  async function addSkills(
    session: SkillSession,
    options: NormalizedBuildSystemPromptOptions,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const {store, initialTools} = session;
    await store.waitForDiscovery(signal);
    if (skillSession !== session) {
      return;
    }
    const section = store.renderPromptSection();
    if (section === undefined || !canReadSkills(options, initialTools)) {
      return;
    }
    // Missing if Pi got the tool after it had made these options
    options.toolSnippets[READ_METORIAL_SKILL_TOOL] ??= READ_METORIAL_SKILL_SNIPPET;
    options.sections.metorial_skills = section;
  }

  /** Returns whether the run that starts has the tool that reads skills. */
  function canReadSkills(
    {selectedTools, toolSnippets}: NormalizedBuildSystemPromptOptions,
    initialTools: string[],
  ): boolean {
    const activeTools = pi.getActiveTools();
    if (!activeTools.includes(READ_METORIAL_SKILL_TOOL)) {
      return false;
    }
    if (selectedTools.includes(READ_METORIAL_SKILL_TOOL)) {
      return true;
    }
    // Pi made the list before it got the tool, and then uses the active tools instead, unless an
    // extension changed the list. Never add the tool here, as this would be such a change
    const wasRegistered = toolSnippets[READ_METORIAL_SKILL_TOOL] !== undefined;
    const isNarrowed = initialTools.some(
      name => activeTools.includes(name) && !selectedTools.includes(name),
    );
    return !wasRegistered && !isNarrowed;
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

  pi.on('session_start', (event, ctx) => {
    startSkills(ctx);
    // Subagents in this process have another mode. Pi started by one of Pi's tools has the variable
    const {env} = process;
    if (ctx.mode !== 'tui' || env.PI_SESSION_ID) {
      return;
    }
    context = ctx;
    isPrimary = env[PRIMARY_TAB_VARIABLE] === '1';
    // Without a model, Pi refuses the prompt at once
    const hasOpeningPrompt =
      env[INITIAL_PROMPT_VARIABLE] === '1' && event.reason === 'startup' && ctx.model !== undefined;
    openingPromptDeadline = hasOpeningPrompt ? Date.now() + OPENING_PROMPT_TIMEOUT_MS : 0;
    messageRunDeadline = 0;
    lastAnswer = undefined;
    tabState = withPrimary({state: 'idle'});
    connect();
    instructions = readOptionalFile(instructionsPath);
    deskPrompt =
      env.SOFA_WORKSPACE_KIND === 'desk' ? describeDesk(env.SOFA_PROJECT_NAME) : undefined;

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

  pi.on('input', event => {
    if (event.source === 'interactive') {
      openingPromptDeadline = Math.min(openingPromptDeadline, Date.now() + RUN_START_TIMEOUT_MS);
    }
  });
  pi.on('before_agent_start', async ({systemPromptOptions}, ctx) => {
    // First, as `sofa-agent` must know at once that Pi works
    if (connection) {
      isBusy = true;
      openingPromptDeadline = 0;
      messageRunDeadline = 0;
      hasFailed = false;
      lastAnswer = undefined;
      report('working');
      const {sections} = systemPromptOptions;
      if (instructions !== undefined) {
        sections.project_instructions = instructions;
      }
      if (deskPrompt !== undefined) {
        sections.sofa_desk = deskPrompt;
      }
    }
    if (skillSession) {
      await addSkills(skillSession, systemPromptOptions, ctx.signal);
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
    reloadSoon();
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

  pi.on('session_shutdown', async () => {
    for (const stop of unsubscribe.splice(0)) {
      stop();
    }
    subagents.clear();
    lastAnswer = undefined;
    isReloadPending = false;
    isReloading = false;
    context = undefined;
    connection?.close();
    connection = undefined;

    const ended = skillSession;
    skillSession = undefined;
    await ended?.store.close();
  });
}

/** Returns what Pi knows about the desk that it runs in. */
function describeDesk(projectName = ''): string {
  return `This workspace is the desk of the project ${projectName}. The user keeps it open to ask questions, to plan, and to follow the work in the project's other workspaces. Its repos are on their default branches.`;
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
