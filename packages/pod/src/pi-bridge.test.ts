import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server, type Socket} from 'node:net';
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
      sendUserMessage: (text: string, options?: {expandPromptTemplates?: boolean}) => {
        expect(options).toEqual({expandPromptTemplates: true});
        void this.commands.get(text.slice(1))?.('', {reload: () => this.reload()});
      },
    };
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the extension only uses these methods
    return api as unknown as ExtensionAPI;
  }

  emit(event: string, fields: Record<string, unknown> = {}): void {
    const ui = {
      notify: (message: string) => {
        this.notifications.push(message);
      },
    };
    const ctx = {mode: this.mode, isIdle: () => this.isIdle, ui};
    this.handlers.get(event)?.({type: event, ...fields}, ctx);
  }

  /** Ends the session and starts it again, as the real one does. */
  private async reload(): Promise<void> {
    this.reloadCount++;
    await this.beforeReload;
    if (!this.acceptsReload) {
      return;
    }
    this.emit('session_shutdown', {reason: 'reload'});
    this.emit('session_start', {reason: 'reload'});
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
/** The connection of the last tab. */
let tab: Socket | undefined;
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
    tab = socket;
    socket.on('close', () => {
      received.push('closed');
    });
    createInterface({input: socket}).on('line', line => {
      const message = AgentMessageSchema.parse(JSON.parse(line));
      if (message.type === 'reload-ack') {
        received.push(`${message.status} ${message.syncId}`);
        return;
      }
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

  describe('when sofa-agent asks to reload', () => {
    function askToReload(syncId = 'a'): void {
      tab?.write(`${JSON.stringify({type: 'reload', syncId})}\n`);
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
      tab?.write('invalid\n{"type": "reload"}\n{"ok": false}\n[]\nnull\n');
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
