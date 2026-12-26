import {expect, it} from 'vitest';
import {formatScheduleYaml, parseScheduleYaml} from './index.ts';

const SCHEDULE = {name: 'stuck', cron: '*/5 * * * *', timeZone: 'Europe/Paris', prompt: 'Look'};

it.each(['Look', 'Look\nagain', '# Title\n\n- "a": b', '@file', '*'])(
  'reads back what it writes, with the prompt %j',
  prompt => {
    const schedule = {...SCHEDULE, prompt};

    expect(parseScheduleYaml(formatScheduleYaml(schedule))).toEqual({ok: true, changes: schedule});
  },
);

it('only writes the fields that can change', () => {
  const stored = {...SCHEDULE, id: '1', paused: true};

  expect(formatScheduleYaml(stored)).toBe(
    'name: stuck\ncron: "*/5 * * * *"\ntimeZone: Europe/Paris\nprompt: Look\n',
  );
});

it.each([
  ['', ''],
  ['cron: daily', 'cron'],
  ['project: life\nname: a', 'project'],
  ['cron: */5 * * * *', ''],
])('says what is wrong with %j', (yaml, path) => {
  const result = parseScheduleYaml(yaml);

  expect(result.ok ? null : result.errors[0]?.path).toBe(path);
});
