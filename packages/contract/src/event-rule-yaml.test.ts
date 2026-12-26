import {expect, it} from 'vitest';
import {formatEventRuleYaml, parseEventRuleYaml} from './index.ts';

const RULE = {source: 'linear', eventType: 'issue.created', label: 'Bug', prompt: 'Look'} as const;

it.each([
  RULE,
  {...RULE, label: null},
  {...RULE, label: 'needs: "triage"', prompt: '# Title\n\n- "a": b\n'},
])('reads back what it writes for %j', rule => {
  expect(parseEventRuleYaml(formatEventRuleYaml(rule))).toEqual({
    ok: true,
    changes: {...rule, prompt: rule.prompt.trim()},
  });
});

it('only writes the fields that can change', () => {
  const stored = {...RULE, id: '1', paused: true};

  expect(formatEventRuleYaml(stored)).toBe(
    'source: linear\neventType: issue.created\nlabel: Bug\nprompt: Look\n',
  );
});

it.each([
  ['', ''],
  ['source: gitlab', 'source'],
  ['project: life\nlabel: a', 'project'],
  ['label: a: b', ''],
])('says what is wrong with %j', (yaml, path) => {
  const result = parseEventRuleYaml(yaml);

  expect(result.ok ? null : result.errors[0]?.path).toBe(path);
});
