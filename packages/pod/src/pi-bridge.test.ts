import {execFile} from 'node:child_process';
import {EventEmitter, once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setImmediate as nextTurn, setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {WorkspaceReportSchema} from '@sofa/contract';
import {MAX_LAST_OUTPUT_LENGTH, MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {FakeMcpServer, fakeSkill} from '../test/fake-mcp-server.ts';
import {FakeModel} from '../test/fake-model.ts';
import {AgentMessageSchema} from './agent.ts';
import {READ_METORIAL_SKILL_TOOL} from './metorial-skills.ts';
import {bridgePi} from './pi-bridge.ts';
import {encodeMessage, type MessageAck, type TabOutput} from './protocol.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

/** The parts of Pi that the extension uses. */
class FakePi {
  readonly events = new EventEmitter();
  readonly handlers = new Map<string, Handler>();
  readonly commands = new Map<string, CommandHandler>();
  /** The messages shown to the user. */
  readonly notifications: string[] = [];
  /** The number of times the config was reloaded. */
  reloadCount = 0;
  /** Whether Pi reloads when asked to, or refuses like while it works. */
  acceptsReload = true;
  /** The promise a reload waits for before it ends the session. */
  beforeReload = Promise.resolve();
  mode = 'tui';
  isIdle = true;
  model: object | undefined = {id: 'fake'};
  /** The messages so far, with their options. */
  readonly sent: Array<[text: string, options: unknown]> = [];
  /** The tools that the model can call. */
  activeTools = ['read', 'bash'];
  /** The names of the tools that the extension registered. */
  readonly registeredTools: string[] = [];
  /** Whether Pi leaves out the tools of extensions, as with `--tools`. */
  excludesTools = false;
  /** The number of times the extension asked for the active tools. */
  activeToolsCount = 0;
  /** Runs before a message is sent, and makes it fail by throwing. */
  beforeSend: () => void = () => undefined;

  /** Returns this as the API that Pi gives to extensions. */
  asApi(): ExtensionAPI {
    const api = {
      on: (event: string, handler: Handler) => {
        this.handlers.set(event, handler);
      },
      events: {
        on: (channel: string, handler: (data: unknown) => void) => {
          this.events.on(channel, handler);
          return () => {
            this.events.off(channel, handler);
          };
        },
      },
      registerCommand: (name: string, {handler}: {handler: CommandHandler}) => {
        this.commands.set(name, handler);
      },
      registerTool: ({name}: {name: string}) => {
        this.registeredTools.push(name);
        if (!this.excludesTools && !this.activeTools.includes(name)) {
          this.activeTools.push(name);
        }
      },
      getActiveTools: () => {
        this.activeToolsCount++;
        return [...this.activeTools];
      },
      sendUserMessage: (text: string, options?: {expandPromptTemplates?: boolean}) => {
        if (options?.expandPromptTemplates) {
          void this.commands.get(text.slice(1))?.('', {reload: () => this.reload()});
          return;
        }
        this.beforeSend();
        this.sent.push([text, options]);
      },
    };
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the extension only uses these methods
    return api as unknown as ExtensionAPI;
  }

  /** Emits an event, and returns what its handler does, which is a promise if it waits. */
  emit(event: string, fields: Record<string, unknown> = {}): unknown {
    // A getter, as in Pi, where the model can change
    const {mode} = this;
    const getModel = () => this.model;
    const ctx = {
      mode,
      isIdle: () => this.isIdle,
      get model() {
        return getModel();
      },
      ui: {
        notify: (message: string) => {
          this.notifications.push(message);
        },
      },
    };
    return this.handlers.get(event)?.({type: event, ...fields}, ctx);
  }

  /** Ends the session and starts it again, as the real one does. */
  private async reload(): Promise<void> {
    this.reloadCount++;
    await this.beforeReload;
    if (!this.acceptsReload) {
      return;
    }
    await this.emit('session_shutdown', {reason: 'reload'});
    this.emit('session_start', {reason: 'reload'});
  }

  subagent(event: string, id?: string): void {
    this.events.emit(`subagents:${event}`, {id});
  }
}

let directory: string;
let instructionsPath: string;
let mcpUrlPath: string;
let server: Server;
let connectionCount: number;
/** The states received so far, with the question of `waiting` ones. */
let states: string[];
/** What Pi said at the end of its runs so far, as `sofa-agent` got it. */
let outputs: TabOutput[];
/** The answers to messages so far. */
let acks: MessageAck[];
/** The connections of the tabs so far. */
let sockets: Socket[];
let pi: FakePi;

beforeEach(async () => {
  for (const name of [
    'PI_SESSION_ID',
    'SOFA_PRIMARY_TAB',
    'SOFA_INITIAL_PROMPT',
    'SOFA_WORKSPACE_KIND',
    'SOFA_PROJECT_NAME',
  ]) {
    vi.stubEnv(name, undefined);
  }
  directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  instructionsPath = join(directory, 'instructions.md');
  mcpUrlPath = join(directory, 'mcp.url');
  connectionCount = 0;
  // Not shared, as a connection of the last test may close during this one
  const received: string[] = [];
  states = received;
  const receivedOutputs: TabOutput[] = [];
  outputs = receivedOutputs;
  const receivedAcks: MessageAck[] = [];
  acks = receivedAcks;
  sockets = [];
  server = createServer(socket => {
    connectionCount++;
    sockets.push(socket);
    socket.on('close', () => {
      received.push('closed');
    });
    createInterface({input: socket}).on('line', line => {
      const message = AgentMessageSchema.parse(JSON.parse(line));
      if (message.type === 'message-ack') {
        receivedAcks.push({id: message.id, ok: message.ok});
        return;
      }
      if (message.type === 'output') {
        const {type: _type, ...output} = message;
        receivedOutputs.push(output);
        return;
      }
      if (message.type === 'reload-ack') {
        received.push(`${message.status} ${message.syncId}`);
        return;
      }
      if (message.type !== 'state') {
        received.push(message.type);
        return;
      }
      const {state, waitingFor, primary} = message;
      const question = waitingFor === undefined ? '' : `: ${waitingFor}`;
      received.push(`${state}${question}${primary ? ' (first tab)' : ''}`);
    });
  });
  const socketPath = join(directory, 'agent.sock');
  server.listen(socketPath);
  await once(server, 'listening');

  pi = new FakePi();
  bridgePi(pi.asApi(), {socketPath, instructionsPath, mcpUrlPath});
});

afterEach(async () => {
  await pi.emit('session_shutdown');
  server.close();
  rmSync(directory, {recursive: true});
  vi.unstubAllEnvs();
});

/** Starts the session of a tab, and waits until it is connected. */
async function startSession(): Promise<void> {
  pi.emit('session_start', {reason: 'startup'});
  await expect.poll(() => states).toEqual(['idle']);
  states.length = 0;
}

/** Ends an answer of Pi with these texts, between which it thinks. */
function answer(...texts: string[]): void {
  const content = texts.flatMap(text => [
    {type: 'thinking', thinking: 'Hm'},
    {type: 'text', text},
  ]);
  pi.emit('message_end', {message: {role: 'assistant', stopReason: 'stop', content}});
}

function startRun() {
  const sections: Record<string, string> = {};
  pi.emit('before_agent_start', {systemPromptOptions: {sections}});
  return sections;
}

describe('in a Pi that is not a tab', () => {
  it.each(['print', 'json', 'rpc'])('does nothing in the mode %s', async mode => {
    writeFileSync(instructionsPath, 'Be brief.');
    pi.mode = mode;

    pi.emit('session_start');
    const sections = startRun();
    pi.emit('ui_prompt_start', {title: 'Deploy?'});
    pi.subagent('created', 'a');

    await sleep(50);
    expect(connectionCount).toBe(0);
    expect(sections).toEqual({});
  });

  it('does nothing when one of the tools of Pi started it', async () => {
    vi.stubEnv('PI_SESSION_ID', 'parent');

    pi.emit('session_start');

    await sleep(50);
    expect(connectionCount).toBe(0);
  });
});

describe('in a tab', () => {
  beforeEach(startSession);

  it('follows a run', async () => {
    startRun();
    pi.emit('agent_start');
    pi.emit('tool_execution_start');
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'stop', content: []}});
    pi.emit('agent_settled', {aborted: false});

    await expect.poll(() => states).toEqual(['working', 'done']);
  });

  it('reports an error only if the last answer has one', async () => {
    startRun();
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'error', content: []}});
    pi.emit('message_end', {message: {role: 'toolResult'}});
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => states).toEqual(['working', 'error']);

    startRun();
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'error', content: []}});
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'stop', content: []}});
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => states).toEqual(['working', 'error', 'working', 'done']);
  });

  it('sends the last answer once the run has settled', async () => {
    startRun();
    answer('Let me look');
    pi.emit('message_end', {message: {role: 'toolResult', content: []}});
    answer(' It works', ' now.\0\n');
    await nextTurn();
    expect(outputs).toEqual([]);
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => outputs).toEqual([{text: 'It works now.'}]);

    // Nothing new was said
    pi.emit('agent_settled', {aborted: false});
    startRun();
    pi.emit('agent_settled', {aborted: false});
    startRun();
    answer('Too late');
    pi.emit('agent_settled', {aborted: true});
    startRun();
    answer('Let me look');
    answer(' ');
    pi.emit('agent_settled', {aborted: false});
    startRun();
    answer('Done');
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => outputs).toEqual([{text: 'It works now.'}, {text: 'Done'}]);
  });

  it('forgets what the last run said when another one starts', async () => {
    startRun();
    answer('Old');
    startRun();
    pi.emit('agent_settled', {aborted: false});
    startRun();
    answer('New');
    pi.emit('agent_settled', {aborted: false});

    await expect.poll(() => outputs).toEqual([{text: 'New'}]);
  });

  it('cuts a long answer between two characters', async () => {
    const start = 'a'.repeat(MAX_LAST_OUTPUT_LENGTH - 1);
    for (const text of [`${start}😀`, `${start}bc`]) {
      startRun();
      answer(text);
      pi.emit('agent_settled', {aborted: false});
    }

    await expect.poll(() => outputs).toEqual([{text: start}, {text: `${start}b`}]);
  });

  it('is idle after the user aborts', async () => {
    startRun();
    pi.emit('agent_settled', {aborted: true});

    await expect.poll(() => states).toEqual(['working', 'idle']);
  });

  it('waits while Pi asks something', async () => {
    startRun();
    pi.emit('ui_prompt_start', {title: 'Deploy?'});
    pi.emit('tool_execution_start');
    pi.emit('ui_prompt_end');
    pi.emit('agent_settled', {aborted: false});
    pi.emit('ui_prompt_start', {});
    pi.emit('ui_prompt_end');

    await expect
      .poll(() => states)
      .toEqual(['working', 'waiting: Deploy?', 'working', 'done', 'waiting', 'idle']);
  });

  it('cleans the question', async () => {
    const ask = (title: string) => {
      pi.emit('ui_prompt_start', {title});
      pi.emit('ui_prompt_end');
    };
    ask(' Deploy\tto\r\n\u001b[31mproduction?\0 ');
    ask('\n\t');
    ask('a'.repeat(MAX_WAITING_FOR_LENGTH + 100));
    ask(`${'a'.repeat(MAX_WAITING_FOR_LENGTH - 1)}😀`);

    await expect.poll(() => states).toHaveLength(8);
    const waiting = states.filter(state => state !== 'idle');
    expect(waiting).toEqual([
      'waiting: Deploy to [31mproduction?',
      'waiting',
      `waiting: ${'a'.repeat(MAX_WAITING_FOR_LENGTH)}`,
      `waiting: ${'a'.repeat(MAX_WAITING_FOR_LENGTH - 1)}`,
    ]);
    for (const state of waiting) {
      const waitingFor = state.slice('waiting: '.length) || null;
      expect(WorkspaceReportSchema.safeParse({agentState: 'waiting', waitingFor}).success).toBe(
        true,
      );
    }
  });

  it('is in the background while subagents work', async () => {
    startRun();
    pi.subagent('created', 'a');
    pi.subagent('started', 'a');
    pi.subagent('created', 'b');
    pi.subagent('created');
    pi.emit('agent_settled', {aborted: false});
    pi.subagent('completed', 'a');
    pi.subagent('failed', 'b');
    pi.subagent('failed', 'unknown');

    await expect.poll(() => states).toEqual(['working', 'background', 'done']);

    pi.subagent('resuming', 'a');
    pi.subagent('resumed', 'a');
    await expect
      .poll(() => states)
      .toEqual(['working', 'background', 'done', 'background', 'done']);
  });

  it('keeps working when the end of a subagent makes Pi continue', async () => {
    startRun();
    pi.subagent('created', 'a');
    pi.emit('agent_settled', {aborted: false});
    pi.subagent('completed', 'a');
    startRun();

    await expect.poll(() => states).toEqual(['working', 'background', 'working']);
    await nextTurn();
    expect(states).toHaveLength(3);
  });

  it('disconnects when the session ends, and connects for the next one', async () => {
    pi.subagent('created', 'a');
    pi.emit('session_shutdown');
    await expect.poll(() => states).toEqual(['background', 'closed']);
    expect(pi.events.listenerCount('subagents:created')).toBe(0);

    pi.emit('session_start');
    await expect.poll(() => states).toEqual(['background', 'closed', 'idle']);
  });

  describe('when sofa-agent asks to reload', () => {
    function askToReload(syncId = 'a'): void {
      sockets.at(-1)?.write(encodeMessage({type: 'reload', syncId}));
    }

    it('answers, then reloads at once if Pi is idle', async () => {
      askToReload();

      await expect.poll(() => states).toHaveLength(3);
      // The answer must arrive before the tab disconnects. The next one connects meanwhile
      expect(states[0]).toBe('reloading a');
      expect(states.slice(1).sort()).toEqual(['closed', 'idle']);
      expect(pi.reloadCount).toBe(1);
      expect(pi.notifications).toEqual([]);
    });

    it('disconnects before the reload, and starts no other one meanwhile', async () => {
      const {promise, resolve} = Promise.withResolvers<void>();
      pi.beforeReload = promise;
      askToReload('a');
      await expect.poll(() => states).toEqual(['reloading a', 'closed']);

      askToReload('b');
      pi.emit('session_tree');
      pi.emit('agent_settled', {aborted: false});
      await sleep(50);
      expect(pi.reloadCount).toBe(1);

      resolve();
      await expect.poll(() => states).toEqual(['reloading a', 'closed', 'idle']);
      expect(pi.reloadCount).toBe(1);
    });

    it('connects again with its state when Pi refuses to reload', async () => {
      startRun();
      pi.emit('agent_settled', {aborted: false});
      await expect.poll(() => states).toEqual(['working', 'done']);
      pi.acceptsReload = false;
      askToReload('a');
      await expect.poll(() => states).toHaveLength(5);
      expect(states[2]).toBe('reloading a');
      // The new connection can start before the end of the old one arrives
      expect(states.slice(3).sort()).toEqual(['closed', 'done']);

      pi.acceptsReload = true;
      askToReload('b');

      await expect.poll(() => pi.reloadCount).toBe(2);
      await expect.poll(() => states).toContain('reloading b');
    });

    it('tries again once Pi is idle after it refused to reload', async () => {
      pi.acceptsReload = false;
      askToReload();
      await expect.poll(() => states).toHaveLength(3);
      expect(pi.reloadCount).toBe(1);

      pi.acceptsReload = true;
      startRun();
      pi.emit('agent_settled', {aborted: false});

      await expect.poll(() => pi.reloadCount).toBe(2);
    });

    it.each(['ends', 'is aborted'])('waits for a branch summary that %s', async end => {
      const controller = new AbortController();
      pi.isIdle = false;
      pi.emit('session_before_tree', {signal: controller.signal});
      askToReload();
      await expect.poll(() => states).toEqual(['deferred a']);

      if (end === 'ends') {
        pi.emit('session_tree');
      } else {
        controller.abort();
      }
      // Pi is only idle after the event
      pi.isIdle = true;

      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it('ignores other messages', async () => {
      sockets.at(-1)?.write('invalid\n{"type": "reload"}\n{"ok": false}\n[]\nnull\n');
      askToReload();

      await expect.poll(() => pi.reloadCount).toBe(1);
      expect(states[0]).toBe('reloading a');
    });

    it('waits for the end of a run', async () => {
      startRun();
      askToReload('a');
      askToReload('b');
      await expect.poll(() => states).toEqual(['working', 'deferred a', 'deferred b']);
      expect(pi.reloadCount).toBe(0);
      expect(pi.notifications).toHaveLength(2);

      pi.emit('agent_settled', {aborted: false});

      await expect.poll(() => states).toHaveLength(6);
      expect(states[3]).toBe('done');
      expect(pi.reloadCount).toBe(1);
    });

    it('waits for the answer to a question', async () => {
      pi.emit('ui_prompt_start', {title: 'Deploy?'});
      askToReload();
      await expect.poll(() => states).toEqual(['waiting: Deploy?', 'deferred a']);

      pi.emit('ui_prompt_end');

      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it('waits for the run that a question interrupts', async () => {
      startRun();
      pi.emit('ui_prompt_start', {title: 'Deploy?'});
      askToReload();
      await expect.poll(() => states).toContain('deferred a');

      pi.emit('ui_prompt_end');
      await sleep(50);
      expect(pi.reloadCount).toBe(0);

      pi.emit('agent_settled', {aborted: true});
      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it.each(['session_compact', 'session_compact_failed'])(
      'waits for a compaction that ends with %s',
      async event => {
        pi.isIdle = false;
        askToReload();
        await expect.poll(() => states).toEqual(['deferred a']);

        // Pi is only idle after the event
        pi.emit(event);
        pi.isIdle = true;

        await expect.poll(() => pi.reloadCount).toBe(1);
      },
    );

    it('waits for all subagents, and for what Pi does with their result', async () => {
      pi.subagent('created', 'a');
      pi.subagent('created', 'b');
      askToReload();
      await expect.poll(() => states).toEqual(['background', 'deferred a']);

      pi.subagent('completed', 'a');
      await sleep(50);
      expect(pi.reloadCount).toBe(0);

      pi.subagent('failed', 'b');
      startRun();
      await sleep(50);
      expect(pi.reloadCount).toBe(0);

      pi.emit('agent_settled', {aborted: false});
      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it('reloads once the last subagent ends', async () => {
      pi.subagent('created', 'a');
      askToReload();
      await expect.poll(() => states).toEqual(['background', 'deferred a']);

      pi.subagent('completed', 'a');

      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it('forgets the request when the session ends', async () => {
      startRun();
      askToReload();
      await expect.poll(() => states).toEqual(['working', 'deferred a']);

      pi.emit('session_shutdown');
      pi.emit('session_start');
      pi.emit('agent_settled', {aborted: false});

      await sleep(50);
      expect(pi.reloadCount).toBe(0);
    });
  });

  it('adds no instructions when the project has none', () => {
    expect(startRun()).toEqual({});
  });
});

it('adds the instructions of the project to the prompt of each run', async () => {
  writeFileSync(instructionsPath, 'Be brief.\n');
  await startSession();

  expect(startRun()).toEqual({project_instructions: 'Be brief.\n'});
  expect(startRun()).toEqual({project_instructions: 'Be brief.\n'});
});

describe('at the desk of a project', () => {
  beforeEach(() => {
    vi.stubEnv('SOFA_WORKSPACE_KIND', 'desk');
    vi.stubEnv('SOFA_PROJECT_NAME', 'watch_club');
  });

  it('tells Pi so in each run, next to the instructions', async () => {
    writeFileSync(instructionsPath, 'Be brief.\n');
    await startSession();

    for (const sections of [startRun(), startRun()]) {
      expect(sections).toEqual({
        project_instructions: 'Be brief.\n',
        sofa_desk: expect.stringContaining('the desk of the project watch_club'),
      });
    }
  });

  it('tells nothing to a subagent, or to a Pi that one of its tools started', () => {
    pi.mode = 'print';
    pi.emit('session_start', {reason: 'startup'});
    expect(startRun()).toEqual({});

    pi.mode = 'tui';
    vi.stubEnv('PI_SESSION_ID', 'parent');
    pi.emit('session_start', {reason: 'startup'});
    expect(startRun()).toEqual({});
  });
});

it('says nothing about a desk in a task', async () => {
  vi.stubEnv('SOFA_WORKSPACE_KIND', 'task');
  await startSession();

  expect(startRun()).toEqual({});
});

it('says with an answer that it comes from the first tab', async () => {
  vi.stubEnv('SOFA_PRIMARY_TAB', '1');
  pi.emit('session_start', {reason: 'startup'});
  await expect.poll(() => states).toEqual(['idle (first tab)']);
  startRun();
  answer('Done');
  pi.emit('agent_settled', {aborted: false});

  await expect.poll(() => outputs).toEqual([{text: 'Done', primary: true}]);
});

it('says in each state that it is the first tab', async () => {
  vi.stubEnv('SOFA_PRIMARY_TAB', '1');

  pi.emit('session_start', {reason: 'startup'});
  startRun();
  pi.emit('ui_prompt_start', {title: 'Deploy?'});

  await expect.poll(() => states.at(-1)).toBe('waiting: Deploy? (first tab)');
  expect(states.every(state => state.endsWith(' (first tab)'))).toBe(true);
});

describe('a message', () => {
  const followUp = {deliverAs: 'followUp'};

  /** Sends a message to the tab, and returns whether it says that Pi has it. */
  async function deliver(id: string, text = `Do ${id}`): Promise<boolean | undefined> {
    const {length} = acks;
    sockets.at(-1)?.write(encodeMessage({type: 'deliver-message', id, text}));
    await expect.poll(() => acks.length).toBe(length + 1);
    expect(acks.at(-1)?.id).toBe(id);
    return acks.at(-1)?.ok;
  }

  it('is a follow-up for Pi, whether or not it works, and never a command', async () => {
    await startSession();
    expect(await deliver('a', '/quit')).toBe(true);
    startRun();
    pi.isIdle = false;
    expect(await deliver('b')).toBe(true);

    expect(pi.sent).toEqual([
      ['/quit', followUp],
      ['Do b', followUp],
    ]);
  });

  it('is given to Pi once, however often it comes', async () => {
    await startSession();

    expect(await deliver('a')).toBe(true);
    pi.model = undefined;
    expect(await deliver('a')).toBe(true);

    expect(pi.sent).toHaveLength(1);
  });

  it.each<[string, () => void, () => void]>([
    [
      'Pi compacts',
      () => {
        pi.isIdle = false;
      },
      () => {
        pi.isIdle = true;
      },
    ],
    [
      'Pi has no model',
      () => {
        pi.model = undefined;
      },
      () => {
        pi.model = {};
      },
    ],
    [
      'the session is replaced',
      () => {
        pi.beforeSend = () => {
          throw new Error('This extension is no longer active');
        };
      },
      () => {
        pi.beforeSend = () => undefined;
      },
    ],
  ])('is refused while %s, and accepted later', async (_name, begin, end) => {
    await startSession();
    begin();
    expect(await deliver('a')).toBe(false);
    expect(pi.sent).toEqual([]);

    end();
    expect(await deliver('a')).toBe(true);
    expect(pi.sent).toEqual([['Do a', followUp]]);
  });

  it('waits until the prompt that Pi was opened with has started', async () => {
    vi.stubEnv('SOFA_INITIAL_PROMPT', '1');
    await startSession();
    expect(await deliver('a')).toBe(false);

    startRun();
    expect(await deliver('a')).toBe(true);

    // Another session of the same Pi has no such prompt
    pi.emit('session_shutdown');
    pi.emit('session_start', {reason: 'new'});
    await expect.poll(() => connectionCount).toBe(2);
    pi.emit('agent_settled', {aborted: false});
    expect(await deliver('b')).toBe(true);
  });

  it('is given to Pi once it has a model, if it had none for the prompt it was opened with', async () => {
    vi.stubEnv('SOFA_INITIAL_PROMPT', '1');
    pi.model = undefined;
    await startSession();
    expect(await deliver('a')).toBe(false);

    pi.model = {id: 'fake'};
    expect(await deliver('a')).toBe(true);
  });

  it.each<[string, () => void, number]>([
    [
      'fails',
      () => {
        pi.emit('input', {source: 'interactive'});
      },
      10_000,
    ],
    ['is only a command', () => undefined, 30_000],
  ])(
    'waits no longer when the prompt that Pi was opened with %s',
    async (_name, submit, waitMs) => {
      vi.stubEnv('SOFA_INITIAL_PROMPT', '1');
      const now = vi.spyOn(Date, 'now').mockReturnValue(0);
      onTestFinished(() => {
        now.mockRestore();
      });
      await startSession();
      submit();
      now.mockReturnValue(waitMs - 1);
      expect(await deliver('a')).toBe(false);

      now.mockReturnValue(waitMs);
      expect(await deliver('a')).toBe(true);
    },
  );

  describe('when Pi must reload its config', () => {
    function askToReload(): void {
      sockets.at(-1)?.write(encodeMessage({type: 'reload', syncId: 'a'}));
    }

    it('makes the reload wait for its run', async () => {
      await startSession();
      expect(await deliver('a')).toBe(true);

      askToReload();
      await expect.poll(() => states).toEqual(['deferred a']);
      startRun();
      await sleep(50);
      expect(pi.reloadCount).toBe(0);

      pi.emit('agent_settled', {aborted: false});
      await expect.poll(() => pi.reloadCount).toBe(1);
    });

    it('is refused if the reload is about to begin, and accepted after it', async () => {
      await startSession();
      const requests = [
        encodeMessage({type: 'reload', syncId: 'a'}),
        encodeMessage({type: 'deliver-message', id: 'a', text: 'Do a'}),
      ];
      sockets[0]?.write(requests.join(''));

      await expect.poll(() => connectionCount).toBe(2);
      expect(acks).toEqual([{id: 'a', ok: false}]);
      expect(pi.reloadCount).toBe(1);
      expect(await deliver('a')).toBe(true);
      expect(pi.sent).toEqual([['Do a', followUp]]);
    });

    it('goes to the first tab, which still says so after the reload', async () => {
      vi.stubEnv('SOFA_PRIMARY_TAB', '1');
      pi.emit('session_start', {reason: 'startup'});
      await expect.poll(() => states).toEqual(['idle (first tab)']);

      askToReload();

      await expect
        .poll(() => states.filter(state => state.startsWith('idle')))
        .toEqual(['idle (first tab)', 'idle (first tab)']);
    });

    it('does not keep the reload waiting when no run starts', async () => {
      vi.stubEnv('SOFA_INITIAL_PROMPT', '1');
      const now = vi.spyOn(Date, 'now').mockReturnValue(0);
      onTestFinished(() => {
        now.mockRestore();
      });
      await startSession();
      // Almost the end of the wait for the prompt that Pi was opened with
      now.mockReturnValue(29_900);

      askToReload();
      await expect.poll(() => states).toEqual(['deferred a']);
      expect(pi.reloadCount).toBe(0);
      now.mockReturnValue(30_000);

      await expect.poll(() => pi.reloadCount).toBe(1);
    });
  });

  it('is ignored when it is invalid', async () => {
    await startSession();

    sockets[0]?.write('invalid\n[]\n{"type": "deliver-message", "id": "a"}\n{"ok": false}\n');
    expect(await deliver('b')).toBe(true);

    expect(pi.sent).toEqual([['Do b', followUp]]);
    expect(acks).toHaveLength(1);
  });
});

describe('Metorial skills', () => {
  let mcp: FakeMcpServer;

  beforeEach(async () => {
    mcp = new FakeMcpServer();
    mcp.serve(fakeSkill('deploy'));
    writeFileSync(mcpUrlPath, await mcp.listen());
  });

  afterEach(() => {
    mcp.close();
  });

  /** Returns the options of a run that starts now, as Pi makes them. */
  function runOptions() {
    const toolSnippets: Record<string, string> = {};
    for (const name of pi.registeredTools) {
      toolSnippets[name] = 'A tool';
    }
    const sections: Record<string, string> = {skills: 'Local skills'};
    return {sections, toolSnippets, selectedTools: [...pi.activeTools]};
  }

  /** Starts a run, and returns its options once the extension has changed them. */
  async function startRunWithSkills(systemPromptOptions = runOptions()) {
    await pi.emit('before_agent_start', {systemPromptOptions});
    return systemPromptOptions;
  }

  /** Makes the endpoint wait before it lists the skills. Returns a function that ends this. */
  function holdSkills(): () => void {
    const held: Array<() => void> = [];
    mcp.intercept = ({method}, response, id) => {
      if (method !== 'skills/list') {
        return false;
      }
      held.push(() => {
        response.writeHead(200, {'content-type': 'application/json'});
        const result = mcp.handlers.get(method)?.({});
        response.end(JSON.stringify({jsonrpc: '2.0', id, result}));
      });
      return true;
    };
    return () => {
      mcp.intercept = () => false;
      for (const answer of held) {
        answer();
      }
    };
  }

  it('are in the prompt of a tab, next to the instructions and the local skills', async () => {
    writeFileSync(instructionsPath, 'Be brief.');
    await startSession();

    const {sections} = await startRunWithSkills();

    expect(sections).toEqual({
      skills: 'Local skills',
      project_instructions: 'Be brief.',
      metorial_skills: expect.stringContaining('<id>deploy</id>'),
    });
    expect(pi.registeredTools).toEqual([READ_METORIAL_SKILL_TOOL]);
    await expect.poll(() => states).toEqual(['working']);
  });

  it.each(['print', 'json', 'rpc', 'tui'])(
    'are all that the extension adds in a Pi that is not a tab, in the mode %s',
    async mode => {
      writeFileSync(instructionsPath, 'Be brief.');
      pi.mode = mode;
      if (mode === 'tui') {
        vi.stubEnv('PI_SESSION_ID', 'parent');
      }

      pi.emit('session_start');
      const {sections} = await startRunWithSkills();
      await pi.emit('session_shutdown');

      expect(Object.keys(sections)).toEqual(['skills', 'metorial_skills']);
      expect(pi.registeredTools).toEqual([READ_METORIAL_SKILL_TOOL]);
      expect(connectionCount).toBe(0);
      expect(mcp.methods().at(-1)).toBe('DELETE');
    },
  );

  it('are the same in each run, and the tool is registered once', async () => {
    await startSession();

    const first = await startRunWithSkills();
    const second = await startRunWithSkills();

    expect(second.sections).toEqual(first.sections);
    expect(pi.registeredTools).toEqual([READ_METORIAL_SKILL_TOOL]);
  });

  it('leave the tools of a run that Pi began to prepare without them', async () => {
    const answer = holdSkills();
    await startSession();
    const options = runOptions();
    const run = startRunWithSkills(options);
    // Such as codemode, which the MCP extension activates meanwhile
    pi.activeTools.push('codemode');
    await expect.poll(() => states).toEqual(['working']);
    await expect.poll(() => mcp.count('skills/list')).toBe(1);

    answer();
    await run;

    expect(options.selectedTools).toEqual(['read', 'bash']);
    expect(options.toolSnippets).toEqual({[READ_METORIAL_SKILL_TOOL]: expect.any(String)});
    expect(options.sections.metorial_skills).toBeDefined();
  });

  it.each<[string, () => ReturnType<typeof runOptions>]>([
    [
      'Pi leaves out the tool',
      () => {
        pi.activeTools = ['read'];
        return {...runOptions(), selectedTools: [READ_METORIAL_SKILL_TOOL, 'read']};
      },
    ],
    [
      'another extension leaves out the tool',
      () => ({...runOptions(), selectedTools: ['read', 'bash']}),
    ],
    [
      'another extension left out tools before Pi had this one',
      () => ({...runOptions(), toolSnippets: {}, selectedTools: ['read']}),
    ],
  ])('are not in the prompt when %s', async (_name, options) => {
    await startSession();
    await startRunWithSkills();

    const {sections} = await startRunWithSkills(options());

    expect(sections).toEqual({skills: 'Local skills'});
  });

  it('are not in the prompt when Pi refuses the tool', async () => {
    pi.excludesTools = true;
    await startSession();

    const {sections} = await startRunWithSkills();

    expect(pi.registeredTools).toEqual([READ_METORIAL_SKILL_TOOL]);
    expect(sections).toEqual({skills: 'Local skills'});
  });

  it('change nothing after the end of the session', async () => {
    holdSkills();
    await startSession();
    const options = runOptions();
    const run = startRunWithSkills(options);
    await expect.poll(() => mcp.count('skills/list')).toBe(1);
    const {activeToolsCount} = pi;

    const shutdown = pi.emit('session_shutdown');
    // Does not wait for the end of the MCP session
    await expect.poll(() => states).toEqual(['working', 'closed']);
    await Promise.all([run, shutdown]);

    expect(options.sections).toEqual({skills: 'Local skills'});
    expect(pi.registeredTools).toEqual([]);
    expect(pi.activeToolsCount).toBe(activeToolsCount);
    expect(mcp.methods().at(-1)).toBe('DELETE');
    expect(pi.notifications).toEqual([]);
  });

  it('come from one MCP session at a time, also if Pi starts a session before the last one ended', async () => {
    const answer = holdSkills();
    await startSession();
    await expect.poll(() => mcp.count('skills/list')).toBe(1);

    pi.emit('session_start');
    await expect.poll(() => mcp.count('DELETE')).toBe(1);
    await expect.poll(() => mcp.count('skills/list')).toBe(2);
    answer();
    const {sections} = await startRunWithSkills();

    expect(sections.metorial_skills).toBeDefined();
    expect(pi.registeredTools).toEqual([READ_METORIAL_SKILL_TOOL]);
    expect(pi.notifications).toEqual([]);
  });

  it('are fetched again when sofa-agent asks to reload', async () => {
    await startSession();
    await expect.poll(() => pi.registeredTools).toHaveLength(1);
    mcp.serve(fakeSkill('review'));

    sockets.at(-1)?.write(encodeMessage({type: 'reload', syncId: 'a'}));
    await expect.poll(() => connectionCount).toBe(2);
    const {sections} = await startRunWithSkills();

    expect(sections.metorial_skills).toContain('<id>review</id>');
    expect(sections.metorial_skills).not.toContain('deploy');
    expect(mcp.count('DELETE')).toBe(1);
    expect(mcp.count('initialize')).toBe(2);
  });

  it('do not keep Pi from working when the endpoint fails, of which the user learns', async () => {
    mcp.intercept = (_request, response) => {
      response.writeHead(503).end();
      return true;
    };
    await startSession();

    const {sections} = await startRunWithSkills();

    expect(sections).toEqual({skills: 'Local skills'});
    expect(pi.registeredTools).toEqual([]);
    expect(pi.notifications).toEqual([
      'Sofa: Metorial skills are not available: The endpoint answered with the HTTP status 503',
    ]);
  });
});

describe('the real Pi', () => {
  it('lists local and Metorial skills, reads one with its files, and exits', async () => {
    const agentDirectory = join(directory, 'agent');
    const skillDirectory = join(agentDirectory, 'skills/local-skill');
    const extensionDirectory = join(agentDirectory, 'extensions');
    mkdirSync(skillDirectory, {recursive: true});
    mkdirSync(extensionDirectory);
    writeFileSync(
      join(skillDirectory, 'SKILL.md'),
      '---\nname: local-skill\ndescription: A local skill\n---\n',
    );
    const bridgePath = join(import.meta.dirname, 'pi-bridge.ts');
    const options = {socketPath: join(directory, 'none.sock'), instructionsPath, mcpUrlPath};
    writeFileSync(
      join(extensionDirectory, 'bridge.ts'),
      `import {bridgePi} from ${JSON.stringify(bridgePath)};
        export default pi => bridgePi(pi, ${JSON.stringify(options)});`,
    );

    const mcp = new FakeMcpServer();
    mcp.isStreaming = true;
    mcp.serve(fakeSkill('deploy', {'references/guide.md': 'Press the button'}));
    writeFileSync(mcpUrlPath, await mcp.listen());
    const model = new FakeModel([
      {skill: 'deploy'},
      {skill: 'deploy', path: 'references/guide.md'},
    ]);
    const baseUrl = await model.listen();
    onTestFinished(() => {
      mcp.close();
      model.close();
    });
    const provider = {
      baseUrl,
      api: 'openai-completions',
      apiKey: 'none',
      models: [{id: 'fake'}],
    };
    writeFileSync(
      join(agentDirectory, 'models.json'),
      JSON.stringify({providers: {fake: provider}}),
    );
    writeFileSync(
      join(agentDirectory, 'settings.json'),
      JSON.stringify({defaultProvider: 'fake', defaultModel: 'fake'}),
    );

    const piPath = join(import.meta.dirname, '../node_modules/.bin/pi');
    const running = promisify(execFile)(piPath, ['--print', '--no-session', 'Deploy it'], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        PI_CODING_AGENT_DIR: agentDirectory,
        PI_OFFLINE: '1',
      },
      timeout: 50_000,
    });
    // Pi waits for the end of its input
    running.child.stdin?.end();
    const {stdout, stderr} = await running;

    expect([stdout, stderr]).toEqual(['Deployed\n', '']);
    const [first = '', second = '', third = ''] = model.requests;
    expect(model.requests).toHaveLength(3);
    expect(first).toMatch(/<skills>.*local-skill.*<\/skills>/s);
    expect(first).toMatch(/<metorial_skills>.*<id>deploy<\/id>.*<\/metorial_skills>/s);
    const {tools} = JSON.parse(first);
    expect(tools).toContainEqual(
      expect.objectContaining({
        function: expect.objectContaining({name: 'read_metorial_skill'}),
      }),
    );
    expect(second).toContain('# deploy');
    expect(second).toContain('- references/guide.md');
    expect(third).toContain('Press the button');
    expect(mcp.methods()).toEqual([
      'initialize',
      'notifications/initialized',
      'skills/list',
      'resources/read',
      'resources/read',
      'DELETE',
    ]);
  }, /* timeout= */ 60_000); // Pi takes seconds to start on a busy machine
});
