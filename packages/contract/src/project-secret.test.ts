import {expect, it} from 'vitest';
import {SetProjectSecretRequestSchema, VariableNameSchema, validationDetails} from './index.ts';

it.each(['A', '_', 'TMDB_API_TOKEN', 'a1', '__proto__'])('accepts the name %s', name => {
  expect(VariableNameSchema.safeParse(name).success).toBe(true);
});

it.each(['', '1A', 'A-B', 'A B', 'A=B', 'É', 'A\n', '.'])(
  'refuses the name %j without repeating it',
  name => {
    expect(VariableNameSchema.safeParse(name).error?.issues.map(({message}) => message)).toEqual([
      'A variable name must only have letters, digits and _, and not start with a digit',
    ]);
  },
);

// One has a control character
it.each([' ', 'a\n', 'a\r\nb\u0001', '愛'])('accepts the value %j as it is', value => {
  expect(SetProjectSecretRequestSchema.parse({value})).toEqual({value});
});

it.each([
  ['', 'Must not be empty'],
  ['made-up\0', 'Must not contain NUL'],
])('refuses the value %j without repeating it', (value, message) => {
  const {error} = SetProjectSecretRequestSchema.safeParse({value});

  expect(error && validationDetails(error)).toEqual([{path: 'value', message}]);
});
