import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {processTerminal} from './terminal.ts';

const {isTTY} = process.stdin;

beforeEach(() => {
  // Prompts then do not wait for a key
  process.stdin.isTTY = false;
});

afterEach(() => {
  process.stdin.isTTY = isTTY;
  vi.restoreAllMocks();
});

it.each([
  [undefined, 'Disconnected. Press Enter to close.\n'],
  ['reconnect', 'Disconnected. Press Enter to reconnect, or q to close.\n'],
])('says what Enter does, with the action %s', async (retryAction, output) => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  expect(await processTerminal.promptContinue('Disconnected', retryAction)).toBe(false);
  expect(write.mock.calls).toEqual([[output]]);
});
