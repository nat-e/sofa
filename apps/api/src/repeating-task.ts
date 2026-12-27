import {log} from './log.ts';

interface RepeatingTaskOptions {
  /** The message to log when a run fails. */
  failureMessage: string;
  /** The time from the end of a run to the next one. */
  intervalMs: number;
}

/** Work that runs regularly, and at once when something changes. One run ends before the next begins. */
export class RepeatingTask {
  private readonly run: () => Promise<void>;
  private readonly options: RepeatingTaskOptions;
  private isStarted = false;
  private isStopped = false;
  private timer?: NodeJS.Timeout;
  private currentRun = Promise.resolve();
  private isRunning = false;
  /** Whether something changed during a run, which may have missed it. */
  private isRequested = false;

  constructor(run: () => Promise<void>, options: RepeatingTaskOptions) {
    this.run = run;
    this.options = options;
  }

  /** Begins with a first run now. Until then, requests do nothing. */
  start(): void {
    this.isStarted = true;
    this.request();
  }

  /** Makes a run begin now, or right after the current one. */
  request(): void {
    if (!this.isStarted || this.isStopped) {
      return;
    }
    if (this.isRunning) {
      this.isRequested = true;
      return;
    }
    const {failureMessage, intervalMs} = this.options;
    clearTimeout(this.timer);
    this.isRunning = true;
    this.isRequested = false;
    this.currentRun = this.run()
      .catch((error: Error) => {
        log.error(failureMessage, {error});
      })
      .then(() => {
        this.isRunning = false;
        if (this.isRequested) {
          this.request();
        } else if (!this.isStopped) {
          this.timer = setTimeout(() => {
            this.request();
          }, intervalMs);
        }
      });
  }

  /** Lets no other run begin, and waits for the current one. */
  async stop(): Promise<void> {
    this.isStopped = true;
    clearTimeout(this.timer);
    await this.currentRun;
  }
}
