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

describe.each([
  {stdin: true, stdout: true, stderr: true, isInteractive: true, canPrompt: true},
  {stdin: true, stdout: false, stderr: true, isInteractive: false, canPrompt: true},
  {stdin: true, stdout: true, stderr: false, isInteractive: true, canPrompt: false},
  {stdin: false, stdout: true, stderr: true, isInteractive: false, canPrompt: false},
])('with the terminal as $stdin, $stdout, $stderr', ({isInteractive, canPrompt, ...ttys}) => {
  const {stdout, stderr} = process;
  const previous = [stdout.isTTY, stderr.isTTY] as const;

  afterEach(() => {
    [stdout.isTTY, stderr.isTTY] = previous;
    vi.resetModules();
  });

  it('knows whether it can prompt and run an editor', async () => {
    process.stdin.isTTY = ttys.stdin;
    stdout.isTTY = ttys.stdout;
    stderr.isTTY = ttys.stderr;
    vi.resetModules();

    const {processTerminal: terminal} = await import('./terminal.ts');

    expect(terminal).toMatchObject({isInteractive, canPrompt});
  });
});

describe('prompts', () => {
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

  describe('readSecret', () => {
    it('returns the line without showing it', async () => {
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      Object.assign(input, {isTTY: true});
      const answer = processTerminal.readSecret('Value: ');
      // With a backspace after the X
      input.write('made-uX\u007fp é愛\r');

      expect(await answer).toBe('made-up é愛');
      expect(output).toBe('Value: \n');
      expect(stdout).not.toHaveBeenCalled();
    });

    // Ctrl+C and Ctrl+D
    it.each(['\u0003', '\u0004'])('returns null when the user leaves with %j', async key => {
      Object.assign(input, {isTTY: true});
      const answer = processTerminal.readSecret('Value: ');
      input.write(key);

      expect(await answer).toBeNull();
      expect(output).toBe('Value: \n');
    });

    it('returns all of an input that is not a terminal, without asking', async () => {
      const answer = processTerminal.readSecret('Value: ');
      input.write('made-up\n');
      input.end('second line\n');

      expect(await answer).toBe('made-up\nsecond line\n');
      expect(output).toBe('');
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
