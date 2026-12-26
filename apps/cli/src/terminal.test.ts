import {PassThrough} from 'node:stream';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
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

describe('promptLine', () => {
  let input: PassThrough;
  let output: string;

  beforeEach(() => {
    input = new PassThrough();
    output = '';
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the prompt only uses the parts that a stream has
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(text => {
      output += String(text);
      return true;
    });
  });

  it('asks on the standard error, and returns the line', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const answer = processTerminal.promptLine('Code: ', new AbortController().signal);
    input.write('the code\n');

    expect(await answer).toBe('the code');
    expect(output).toBe('Code: ');
    expect(stdout).not.toHaveBeenCalled();
  });

  it('returns null when the input ends', async () => {
    const answer = processTerminal.promptLine('Code: ', new AbortController().signal);
    input.end();

    expect(await answer).toBeNull();
  });

  it('returns null once it is aborted, before or while it asks', async () => {
    const stop = new AbortController();
    const answer = processTerminal.promptLine('Code: ', stop.signal);
    stop.abort();

    expect(await answer).toBeNull();
    expect(await processTerminal.promptLine('Code: ', stop.signal)).toBeNull();
    expect(output).toBe('Code: \n');
  });
});
