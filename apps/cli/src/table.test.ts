import {describe, expect, it} from 'vitest';
import {formatExcerpt, formatTable, stripControls} from './table.ts';

describe('stripControls', () => {
  it.each([
    ['colors', 'a\u001b[31mb\u001b[0mc', 'abc'],
    ['commands with a text', 'a\u001b]52;c;cHduZWQ=\u0007b', 'ab'],
    ['commands that start with a C1 character', 'a\u009b2Jb', 'ab'],
    ['other control characters', 'a\r\n\tb\u0000c\u001b', 'a b c '],
  ])('leaves nothing of %s', (_name, text, expected) => {
    expect(stripControls(text)).toBe(expected);
  });
});

it('strips escape sequences before it measures cells and excerpts', () => {
  expect(
    formatTable([
      ['A', 'B'],
      ['\u001b[31mred\u001b[0m', 'x'],
    ]),
  ).toBe('A    B\nred  x');
  expect(formatExcerpt(`\u001b[31m${'a'.repeat(60)}`)).toBe('a'.repeat(60));
});
