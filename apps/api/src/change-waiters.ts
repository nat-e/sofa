/** The calls that wait for something to change, by its key. */
export class ChangeWaiters {
  private readonly waiters = new Map<string, Set<() => void>>();

  /** Returns whether any call waits for this key. */
  has(key: string): boolean {
    return this.waiters.has(key);
  }

  /** Waits until `notify` is called with this key, `timeoutMs` have passed or `signal` aborts. */
  async wait(key: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const changed = Promise.withResolvers<void>();
    const {resolve} = changed;
    const waiters = this.waiters.get(key) ?? new Set();
    this.waiters.set(key, waiters.add(resolve));
    const timer = setTimeout(resolve, timeoutMs);
    const onAbort = () => {
      resolve();
    };
    signal.addEventListener('abort', onAbort, {once: true});
    if (signal.aborted) {
      onAbort();
    }
    await changed.promise;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    waiters.delete(resolve);
    if (waiters.size === 0 && this.waiters.get(key) === waiters) {
      this.waiters.delete(key);
    }
  }

  /** Ends the waits for a key. Returns whether there were any. */
  notify(key: string): boolean {
    const waiters = this.waiters.get(key) ?? new Set();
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
