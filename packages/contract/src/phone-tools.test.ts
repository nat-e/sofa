import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {PHONE_TOOLS} from './phone-tools.ts';

/** An input of each tool that has all its required fields. */
const INPUTS: Array<[keyof typeof PHONE_TOOLS, object]> = [
  ['phoneBorrow', {platform: 'ios'}],
  ['phoneReturn', {platform: 'android'}],
  ['phoneInstall', {platform: 'ios', build: '0197f3a0-0000-7000-8000-000000000000'}],
  ['phoneOpen', {platform: 'ios', app: 'com.example.app'}],
  ['phoneLook', {platform: 'ios'}],
  ['phoneTap', {platform: 'ios', element: '@e7'}],
  ['phoneType', {platform: 'ios', text: 'Hello'}],
  ['phoneScroll', {platform: 'ios', direction: 'down'}],
  ['phoneBack', {platform: 'android'}],
  ['phoneLogs', {platform: 'ios'}],
];

it('has the tools of the spec, each once', () => {
  expect(Object.keys(PHONE_TOOLS)).toEqual(INPUTS.map(([key]) => key));
  expect(Object.values(PHONE_TOOLS).map(({name}) => name)).toEqual([
    'phone_borrow',
    'phone_return',
    'phone_install',
    'phone_open',
    'phone_look',
    'phone_tap',
    'phone_type',
    'phone_scroll',
    'phone_back',
    'phone_logs',
  ]);
});

describe.each(INPUTS)('the input of %s', (key, input) => {
  const schema = PHONE_TOOLS[key].input;

  it('needs no more than its required fields', () => {
    expect(schema.safeParse(input).success).toBe(true);
    for (const field of Object.keys(input)) {
      expect(schema.safeParse({...input, [field]: undefined}).success).toBe(false);
    }
  });

  it.each(['workspace', 'project', 'mac', 'device'])('refuses a %s', field => {
    expect(schema.safeParse({...input, [field]: 'other'}).success).toBe(false);
  });

  it('is an object that Metorial can describe to agents', () => {
    expect(z.toJSONSchema(schema, {io: 'input'})).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {platform: {enum: ['ios', 'android']}},
    });
  });
});

it.each([
  ['phoneBorrow', {platform: 'android', full: true}],
  ['phoneBorrow', {platform: 'ios', ports: [80]}],
  ['phoneBorrow', {platform: 'ios', ports: [2222]}],
  ['phoneBorrow', {platform: 'ios', ports: [8081, 8081]}],
  ['phoneBorrow', {platform: 'ios', ports: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(port => port + 8080)}],
  ['phoneInstall', {platform: 'ios', build: '../../etc/passwd'}],
  ['phoneInstall', {platform: 'ios', build: '-r'}],
  ['phoneInstall', {platform: 'ios', build: 'a/b'}],
  ['phoneOpen', {platform: 'ios'}],
  ['phoneOpen', {platform: 'ios', app: '--udid'}],
  ['phoneOpen', {platform: 'ios', app: 'a; reboot'}],
  ['phoneOpen', {platform: 'ios', url: 'file:///etc/passwd'}],
  ['phoneOpen', {platform: 'ios', url: 'FILE:///etc/passwd'}],
  ['phoneOpen', {platform: 'ios', url: '/etc/passwd'}],
  ['phoneOpen', {platform: 'ios', url: 'app://a', restart: true}],
  ['phoneLook', {platform: 'ios', waitFor: ''}],
  ['phoneTap', {platform: 'ios', element: 'Sign in'}],
  ['phoneType', {platform: 'ios', text: 'a', clear: true}],
  ['phoneScroll', {platform: 'ios', direction: 'bottom'}],
] satisfies Array<[keyof typeof PHONE_TOOLS, object]>)('refuses %s with %j', (key, input) => {
  expect(PHONE_TOOLS[key].input.safeParse(input).success).toBe(false);
});

it.each([
  ['phoneBorrow', {platform: 'ios', full: true, ports: [8081, 4000]}],
  ['phoneOpen', {platform: 'ios', url: 'exp+watch-club://expo-development-client/?url=http%3A'}],
  ['phoneOpen', {platform: 'android', app: 'com.example.app', url: 'https://example.com/a?b=c'}],
  ['phoneType', {platform: 'ios', element: '@e2', text: 'a', clear: true, submit: true}],
] satisfies Array<[keyof typeof PHONE_TOOLS, object]>)('takes %s with %j', (key, input) => {
  expect(PHONE_TOOLS[key].input.safeParse(input).success).toBe(true);
});
