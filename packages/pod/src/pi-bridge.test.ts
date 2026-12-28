import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setImmediate as nextTurn, setTimeout as sleep} from 'node:timers/promises';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {WorkspaceReportSchema} from '@sofa/contract';
import {MAX_LAST_OUTPUT_LENGTH, MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {AgentMessageSchema} from './agent.ts';
import {bridgePi} from './pi-bridge.ts';
import {encodeMessage, type MessageAck, type TabOutput} from './protocol.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The parts of Pi that the extension uses. */
class FakePi {
  readonly events = new EventEmitter();
  readonly handlers = new Map<string, Handler>();
  mode = 'tui';
  isIdle = true;
  model: object | undefined = {id: 'fake'};
  /** The messages so far, with their options. */
  readonly sent: Array<[text: string, options: unknown]> = [];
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
      sendUserMessage: (text: string, options?: object) => {
        this.beforeSend();
        this.sent.push([text, options]);
      },
    };
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the extension only uses these methods
    return api as unknown as ExtensionAPI;
  }

  emit(event: string, fields: Record<string, unknown> = {}): void {
    // A getter, as in Pi, where the model can change
    const {mode} = this;
    const getModel = () => this.model;
    const ctx = {
      mode,
      isIdle: () => this.isIdle,
      get model() {
        return getModel();
      },
    };
    this.handlers.get(event)?.({type: event, ...fields}, ctx);
  }

  subagent(event: string, id?: string): void {
    this.events.emit(`subagents:${event}`, {id});
  }
}

let directory: string;
let instructionsPath: string;
let server: Server;
let connectionCount: number;
/** The states received so far, with the question of `waiting` ones. */
let states: string[];
/** The last answers of Pi's runs so far, as `sofa-agent` got it. */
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
  bridgePi(pi.asApi(), {socketPath, instructionsPath});
});

afterEach(() => {
  pi.emit('session_shutdown');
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

  it('is ignored when it is invalid', async () => {
    await startSession();

    sockets[0]?.write('invalid\n[]\n{"type": "deliver-message", "id": "a"}\n{"ok": false}\n');
    expect(await deliver('b')).toBe(true);

    expect(pi.sent).toEqual([['Do b', followUp]]);
    expect(acks).toHaveLength(1);
  });
});
