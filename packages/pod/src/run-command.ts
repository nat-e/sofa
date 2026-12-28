import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';

/** An error thrown when a command fails, or is stopped. */
export class CommandError extends Error {
  override readonly name = 'CommandError';
  /** The code it exited with, or null if a signal ended it. */
  readonly exitCode: number | null;

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Something that runs commands. */
export interface CommandLauncher {
  /**
   * Runs a command until it ends.
   *
   * @throws {CommandError} If it fails or is stopped.
   */
  run(command: string, args: readonly string[], options: {cwd: string}): Promise<void>;
}

/** Throws a `CommandError` unless a command ended well, as the `exit` event of its process says. */
export function checkExit(command: string, code: unknown, signal: unknown): void {
  if (code !== 0) {
    throw new CommandError(
      `${command} failed (${signal ?? `exit code ${code}`})`,
      typeof code === 'number' ? code : null,
    );
  }
}

/**
 * A runner of commands, one after the other, with the output of this process and without an input.
 * This process stays free to do other work meanwhile, such as answering the commands' requests.
 */
export class CommandRunner implements CommandLauncher {
  private child?: ChildProcess;
  private readonly stopping = new AbortController();

  /** The signal that aborts once this is stopped, with a `CommandError`. */
  get stopped(): AbortSignal {
    return this.stopping.signal;
  }

  async run(command: string, args: readonly string[], {cwd}: {cwd: string}): Promise<void> {
    this.stopped.throwIfAborted();
    this.child = spawn(command, args, {cwd, stdio: ['ignore', 'inherit', 'inherit']});
    let code: unknown;
    let signal: unknown;
    try {
      [code, signal] = await once(this.child, 'exit');
    } finally {
      this.child = undefined;
    }

    checkExit(command, code, signal);
    // A command can end as if all went well when it is told to stop
    this.stopped.throwIfAborted();
  }

  /** Passes a signal on to the command that runs, and lets no other one start. */
  stop(signal: NodeJS.Signals): void {
    this.stopping.abort(new CommandError(`Stopped by ${signal}`, null));
    this.child?.kill(signal);
  }
}
