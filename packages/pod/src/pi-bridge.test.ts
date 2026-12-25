import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setImmediate as nextTurn, setTimeout as sleep} from 'node:timers/promises';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {WorkspaceReportSchema} from '@sofa/contract';
import {MAX_WAITING_FOR_LENGTH} from '@sofa/contract/limits';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AgentMessageSchema} from './agent.ts';
import {bridgePi} from './pi-bridge.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The parts of Pi that the extension uses. */
class FakePi {
  readonly events = new EventEmitter();
  readonly handlers = new Map<string, Handler>();
  mode = 'tui';
  isIdle = true;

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
    };
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the extension only uses these methods
    return api as unknown as ExtensionAPI;
  }

  emit(event: string, fields: Record<string, unknown> = {}): void {
    const ctx = {mode: this.mode, isIdle: () => this.isIdle};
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
let pi: FakePi;

beforeEach(async () => {
  vi.stubEnv('PI_SESSION_ID', undefined);
  directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  instructionsPath = join(directory, 'instructions.md');
  connectionCount = 0;
  // Not shared, as a connection of the last test may close during this one
  const received: string[] = [];
  states = received;
  server = createServer(socket => {
    connectionCount++;
    socket.on('close', () => {
      received.push('closed');
    });
    createInterface({input: socket}).on('line', line => {
      const message = AgentMessageSchema.parse(JSON.parse(line));
      if (message.type !== 'state') {
        received.push(message.type);
        return;
      }
      const {state, waitingFor} = message;
      received.push(waitingFor === undefined ? state : `${state}: ${waitingFor}`);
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
  pi.emit('session_start');
  await expect.poll(() => states).toEqual(['idle']);
  states.length = 0;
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
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'stop'}});
    pi.emit('agent_settled', {aborted: false});

    await expect.poll(() => states).toEqual(['working', 'done']);
  });

  it('reports an error only if the last answer has one', async () => {
    startRun();
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'error'}});
    pi.emit('message_end', {message: {role: 'toolResult'}});
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => states).toEqual(['working', 'error']);

    startRun();
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'error'}});
    pi.emit('message_end', {message: {role: 'assistant', stopReason: 'stop'}});
    pi.emit('agent_settled', {aborted: false});
    await expect.poll(() => states).toEqual(['working', 'error', 'working', 'done']);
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
