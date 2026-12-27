/** A wait for a change that counts from now on, also before `wait` is called. */
interface ArmedWaiter {
  /** Waits until the change has come, `timeoutMs` have passed or `signal` aborts. */
  wait(timeoutMs: number, signal: AbortSignal): Promise<void>;
  /** Ends the wait. Always call it, also after `wait`. */
  cancel(): void;
}

/** The calls that wait for something to change, by its key. */
export class ChangeWaiters {
  private readonly waiters = new Map<string, Set<() => void>>();

  /** Returns whether any call waits for this key. */
  has(key: string): boolean {
    return this.waiters.has(key);
  }

  /**
   * Starts to wait for the next `notify` with this key. A caller that looks at the state between this and
   * `wait` misses no change after its look.
   */
  arm(key: string): ArmedWaiter {
    const {promise, resolve} = Promise.withResolvers<void>();
    const waiters = this.waiters.get(key) ?? new Set<() => void>();
    this.waiters.set(key, waiters.add(resolve));
    return {
      async wait(timeoutMs, signal) {
        const timer = setTimeout(resolve, timeoutMs);
        const onAbort = () => {
          resolve();
        };
        signal.addEventListener('abort', onAbort, {once: true});
        if (signal.aborted) {
          onAbort();
        }
        await promise;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      },
      cancel: () => {
        resolve();
        waiters.delete(resolve);
        if (waiters.size === 0 && this.waiters.get(key) === waiters) {
          this.waiters.delete(key);
        }
      },
    };
  }

  /** Waits until `notify` is called with this key, `timeoutMs` have passed or `signal` aborts. */
  async wait(key: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const waiter = this.arm(key);
    try {
      await waiter.wait(timeoutMs, signal);
    } finally {
      waiter.cancel();
    }
  }

  /** Ends the waits for a key. Returns whether there were any. */
  notify(key: string): boolean {
    const waiters = this.waiters.get(key) ?? new Set<() => void>();
    // Those that come later wait for another change
    this.waiters.delete(key);
    for (const resolve of waiters) {
      resolve();
    }
    return waiters.size > 0;
  }

  /** Ends all waits. */
  notifyAll(): void {
    for (const key of [...this.waiters.keys()]) {
      this.notify(key);
    }
  }
}
