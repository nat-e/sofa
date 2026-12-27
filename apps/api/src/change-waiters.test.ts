import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ChangeWaiters} from './change-waiters.ts';

const NEVER = new AbortController().signal;

let waiters: ChangeWaiters;

beforeEach(() => {
  vi.useFakeTimers();
  waiters = new ChangeWaiters();
});

afterEach(() => {
  expect(waiters.has('a')).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

it('misses no change between arm and wait', async () => {
  const waiter = waiters.arm('a');
  expect(waiters.notify('a')).toBe(true);

  await waiter.wait(1_000, NEVER);

  waiter.cancel();
});

it('leaves nothing if it is cancelled without a wait, or during one', async () => {
  const [unused, used] = [waiters.arm('a'), waiters.arm('a')];
  unused.cancel();
  expect(waiters.has('a')).toBe(true);

  const waiting = used.wait(1_000, NEVER);
  used.cancel();

  await waiting;
});

it.each(['timeout', 'abort'])('ends with the %s', async reason => {
  const controller = new AbortController();
  const waiting = waiters.wait('a', 1_000, controller.signal);
  if (reason === 'abort') {
    controller.abort();
  } else {
    vi.advanceTimersByTime(1_000);
  }

  await waiting;
});

it('does not end the wait of a later call when an earlier one is cancelled', async () => {
  const earlier = waiters.arm('a');
  waiters.notify('a');
  const later = waiters.arm('a');

  earlier.cancel();

  expect(waiters.has('a')).toBe(true);
  later.cancel();
});
