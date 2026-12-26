import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import type {BootConfig, JobResult} from '@sofa/contract';
import {MAX_JOB_FAILURE_REASON_LENGTH} from '@sofa/contract/limits';
import {AgentConnection, sendJobResult, sendReady} from './agent-connection.ts';
import {POD_PATHS, startFolder, toPiPrompt, type WorkspacePaths, writeWorkspace} from './boot.ts';
import {SOCKET_PATH} from './protocol.ts';
import {CommandError, type CommandLauncher, checkExit} from './run-command.ts';

/** The path of the log of a job in the home, which stays in the volume when the job fails. */
const LOG_PATH = '.local/state/sofa/job.log';

/** The time a command that ended has to pass on its last output, which its children can keep open. */
const OUTPUT_END_TIMEOUT_MS = 1_000;
/** The time a command has to end by itself when the job is stopped. */
const STOP_TIMEOUT_MS = 5_000;
/** The most characters to keep of what a command prints as errors. */
const ERROR_TAIL_LENGTH = 4_096;

type OutputListener = (chunk: Buffer) => void;

interface JobOptions {
  /** The dotfiles repo to apply. */
  chezmoiRepo?: string;
  /** The URL of the MCP server with the project's tools, if it has any. */
  mcpUrl?: string | null;
  paths?: WorkspacePaths;
  socketPath?: string;
}

/**
 * A scheduled job: sets up a workspace without a terminal, runs the project's setup command, then gives
 * Pi the prompt, once. Everything the commands print is in the log of this process and in a file of
 * the volume. No text of the config is ever part of a shell script.
 */
export class Job {
  private readonly config: BootConfig;
  private readonly options: {
    chezmoiRepo?: string;
    mcpUrl: string | null;
    paths: WorkspacePaths;
    socketPath: string;
  };
  private readonly commands: JobCommands;

  constructor(
    config: BootConfig,
    {chezmoiRepo, mcpUrl = null, paths = POD_PATHS, socketPath = SOCKET_PATH}: JobOptions = {},
  ) {
    this.config = config;
    this.options = {chezmoiRepo, mcpUrl, paths, socketPath};
    this.commands = new JobCommands(chunk => {
      this.log(chunk);
    });
  }

  /**
   * Runs the job, and returns once the control plane has its result. A job that is stopped has none.
   *
   * @throws {Error} If the control plane refuses the result, or `sofa-agent` stops.
   */
  async run(): Promise<void> {
    const {socketPath} = this.options;
    // Kept open, as Pi does not connect by itself without a terminal
    const connection = new AgentConnection(socketPath, {state: 'working'});
    try {
      const result = await this.execute();
      if (!this.commands.isStopped) {
        this.log(`Job ${result.status}${result.status === 'failed' ? `: ${result.reason}` : ''}\n`);
        await sendJobResult(socketPath, result);
      }
    } finally {
      connection.close();
    }
  }

  /** Ends the command that runs and all that it started, and lets no other one start. */
  stop(): Promise<void> {
    return this.commands.stop();
  }

  private async execute(): Promise<JobResult> {
    const {chezmoiRepo, mcpUrl, paths, socketPath} = this.options;
    const {setupCommand, instructions, prompt} = this.config;
    try {
      // First, for the errors of all that follows
      mkdirSync(dirname(this.logPath), {recursive: true});
      this.log(`--- Job started at ${new Date().toISOString()} ---\n`);

      await writeWorkspace(this.config, this.commands, {chezmoiRepo, mcpUrl, paths, socketPath});
      await sendReady(socketPath);

      const cwd = startFolder(this.config, paths);
      if (setupCommand !== null) {
        const setupPath = join(paths.tmp, 'sofa-setup.sh');
        writeFileSync(setupPath, setupCommand);
        // With a login shell, like in other workspaces
        await this.commands.run('bash', ['-lc', 'exec bash "$1"', 'setup', setupPath], {
          cwd,
          label: 'Setup command',
        });
      }
      if (prompt === null) {
        throw new Error('The job has no prompt');
      }
      await this.runPi(prompt, instructions === null ? null : paths.instructions, cwd);
      return {status: 'succeeded'};
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      if (!(error instanceof CommandError)) {
        this.log(`${error.stack}\n`);
      }
      return {status: 'failed', reason: toReason(error.message)};
    }
  }

  /** Gives Pi the prompt, and waits for the end of its work. */
  private async runPi(prompt: string, instructionsPath: string | null, cwd: string): Promise<void> {
    // Pi says there why it failed, such as an error of the model
    let errors = '';
    const args = [
      '--print',
      ...(instructionsPath === null ? [] : ['--append-system-prompt', instructionsPath]),
      '--',
      toPiPrompt(prompt),
    ];
    try {
      await this.commands.run('pi', args, {
        cwd,
        label: 'Pi',
        onError(chunk) {
          errors = `${errors}${chunk}`.slice(-ERROR_TAIL_LENGTH);
        },
      });
    } catch (error) {
      const lastLine = errors.trim().split('\n').at(-1);
      if (!(error instanceof CommandError) || !lastLine) {
        throw error;
      }
      throw new CommandError(`${error.message}: ${lastLine}`, error.exitCode);
    }
  }

  private get logPath(): string {
    return join(this.options.paths.home, LOG_PATH);
  }

  /** Adds an output to the log of this process, and to that of the job if the volume has space. */
  private log(output: Buffer | string): void {
    process.stdout.write(output);
    try {
      appendFileSync(this.logPath, output);
    } catch (error) {
      console.error('Could not write the log of the job', error);
    }
  }
}

interface JobCommandOptions {
  cwd: string;
  /** The name for the command in the error if it fails. By default, that of its program. */
  label?: string;
  /** The listener for what the command prints as errors, besides that of all output. */
  onError?: OutputListener;
}

/** A runner of commands, one after the other and without an input, that can end all they started. */
class JobCommands implements CommandLauncher {
  private readonly onOutput: OutputListener;
  private hasStopped = false;
  /** The process group of the command that runs, and its end. */
  private current?: {pid: number; ended: Promise<unknown>};

  constructor(onOutput: OutputListener) {
    this.onOutput = onOutput;
  }

  get isStopped(): boolean {
    return this.hasStopped;
  }

  async run(
    command: string,
    args: readonly string[],
    {cwd, label = command, onError = () => undefined}: JobCommandOptions,
  ): Promise<void> {
    this.throwIfStopped();
    // Leads a group, with the processes it starts
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', this.onOutput);
    child.stderr.on('data', this.onOutput);
    child.stderr.on('data', onError);
    const closed = once(child, 'close').catch(() => undefined);
    const exited = once(child, 'exit');
    if (child.pid !== undefined) {
      this.current = {pid: child.pid, ended: exited.catch(() => undefined)};
    }

    let code: unknown;
    let signal: unknown;
    try {
      [code, signal] = await exited;
      await Promise.race([closed, sleep(OUTPUT_END_TIMEOUT_MS)]);
    } finally {
      this.current = undefined;
    }
    this.throwIfStopped();
    checkExit(label, code, signal);
  }

  async stop(): Promise<void> {
    this.hasStopped = true;
    if (!this.current) {
      return;
    }
    const {pid, ended} = this.current;
    signalGroup(pid, 'SIGTERM');
    await Promise.race([ended, sleep(STOP_TIMEOUT_MS)]);
    signalGroup(pid, 'SIGKILL');
  }

  private throwIfStopped(): void {
    if (this.hasStopped) {
      throw new CommandError('The job was stopped', null);
    }
  }
}

/** Sends a signal to a process and all those of its group, unless they are gone. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // It has ended
  }
}

/** Returns the message of an error as a line that the control plane accepts. */
function toReason(message: string): string {
  const line = message
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_JOB_FAILURE_REASON_LENGTH)
    // The first half of a character may have lost the other one
    .toWellFormed()
    .trim();
  return line || 'Unknown error';
}
