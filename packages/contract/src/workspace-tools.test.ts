import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {WORKSPACE_TOOLS} from './workspace-tools.ts';

const TOOLS = Object.values(WORKSPACE_TOOLS);

it('has a tool for each action of a desk', () => {
  expect(TOOLS.map(({name}) => name)).toEqual([
    'workspace_list',
    'workspace_read',
    'workspace_start',
    'workspace_message',
    'workspace_wake',
    'schedule_list',
    'schedule_create',
    'schedule_update',
    'schedule_control',
    'schedule_delete',
  ]);
});

/** An input of each tool that has all its required fields. */
const INPUTS: Array<[keyof typeof WORKSPACE_TOOLS, object]> = [
  ['workspaceList', {}],
  ['workspaceRead', {workspace: 'fix-login'}],
  ['workspaceStart', {prompt: 'Fix it'}],
  ['workspaceMessage', {workspace: 'fix-login', text: 'And test it'}],
  ['workspaceWake', {workspace: '0197f3a0-0000-7000-8000-000000000000'}],
  ['scheduleList', {}],
  ['scheduleCreate', {name: 'morning', cron: '0 9 * * *', prompt: 'Look'}],
  ['scheduleUpdate', {schedule: 'morning', cron: '0 8 * * *'}],
  ['scheduleControl', {schedule: 'morning', action: 'run'}],
  ['scheduleDelete', {schedule: 'morning'}],
];

describe.each(INPUTS)('the input of %s', (key, input) => {
  const schema = WORKSPACE_TOOLS[key].input;

  it('needs no more than its required fields', () => {
    expect(schema.safeParse(input).success).toBe(true);
    for (const field of Object.keys(input)) {
      expect(schema.safeParse({...input, [field]: undefined}).success).toBe(false);
    }
  });

  it.each(['project', 'kind'])('refuses a %s', field => {
    expect(schema.safeParse({...input, [field]: 'other'}).success).toBe(false);
  });

  it('is an object that Metorial can describe to agents', () => {
    expect(z.toJSONSchema(schema, {io: 'input'})).toMatchObject({
      type: 'object',
      additionalProperties: false,
    });
  });
});

it.each([
  ['workspaceList', {limit: 0}],
  ['workspaceList', {limit: 101}],
  ['workspaceRead', {workspace: 'Not a name'}],
  ['workspaceStart', {prompt: ' '}],
  ['workspaceStart', {prompt: 'a\0b'}],
  ['workspaceStart', {prompt: 'a'.repeat(32_769)}],
  ['workspaceMessage', {workspace: 'fix', text: ''}],
  ['scheduleUpdate', {schedule: 'morning'}],
  ['scheduleControl', {schedule: 'morning', action: 'delete'}],
] as const)('%s refuses %j', (key, input) => {
  expect(WORKSPACE_TOOLS[key].input.safeParse(input).success).toBe(false);
});
