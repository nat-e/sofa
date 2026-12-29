import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {type Answer, createTool, type ToolResult} from './tool-answers.ts';

const answer = vi.fn<() => Promise<Answer>>();
const tool = createTool(
  {name: 'greet', description: 'Greets', input: z.object({name: z.string()})},
  answer,
  error => (error instanceof RangeError ? 'REFUSED' : null),
);
let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  answer.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function call(args: object = {name: 'secret-name'}): Promise<ToolResult> {
  return tool.execute(args, {
    ...{workspaceId: 'w', workspaceName: 'fix', userId: 'u', projectId: 'p', projectName: 'life'},
    signal: new AbortController().signal,
  });
}

/** Checks that the log has one line, about a call with this outcome, and nothing that was said. */
function expectLogged(fields: {outcome: string; targetId?: string}): void {
  expect(logs.map(line => JSON.parse(line))).toEqual([
    {
      ...{time: expect.any(String), level: 'info', message: 'Tool call'},
      ...{tool: 'greet', workspaceId: 'w', projectId: 'p', durationMs: expect.any(Number)},
      ...fields,
    },
  ]);
  expect(logs.join('')).not.toContain('secret');
}

it('answers, and only gives the log the IDs', async () => {
  answer.mockResolvedValue({text: 'secret-text', logFields: {targetId: 't'}});

  expect(await call()).toEqual({content: [{type: 'text', text: 'secret-text'}]});
  expectLogged({outcome: 'OK', targetId: 't'});
});

it('refuses invalid arguments', async () => {
  expect(await call({name: ['secret']})).toMatchObject({isError: true});
  expect(answer).not.toHaveBeenCalled();
  expectLogged({outcome: 'VALIDATION_ERROR'});
});

it('refuses a call for a reason that the agent can act on', async () => {
  answer.mockRejectedValue(new RangeError('secret-reason'));

  expect(await call()).toEqual({
    content: [{type: 'text', text: 'REFUSED: secret-reason'}],
    isError: true,
  });
  expectLogged({outcome: 'REFUSED'});
});

it('rejects when the API fails', async () => {
  answer.mockRejectedValue(new Error('secret-failure'));

  await expect(call()).rejects.toThrow('secret-failure');
  expectLogged({outcome: 'INTERNAL_ERROR'});
});
