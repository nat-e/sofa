import {describe, expect, it} from 'vitest';
import {
  formatSettingsYaml,
  parseSettingsYaml,
  renderSettingsTemplate,
  type UserSettings,
} from './settings.ts';

const SETTINGS: UserSettings = {
  git: {name: 'Ada Lovelace', email: 'ada@example.com'},
  devTools: ['neovim', 'fzf@0.77.0', 'github:sharkdp/bat[matching=gnu]'],
  shell: 'export EDITOR=nvim\n',
  tmux: 'set -g status-position top\n',
  agents: {pi: {settings: {defaultThinkingLevel: 'medium'}}},
};

describe('the template', () => {
  it('has no settings', () => {
    expect(parseSettingsYaml(renderSettingsTemplate())).toEqual({ok: true, settings: {}});
  });

  it('has examples that work', () => {
    const [, ...examples] = renderSettingsTemplate().split('\n\n');
    const yaml = examples
      .map(example => example.split('\n').slice(1).join('\n').replaceAll(/^# /gm, ''))
      .join('\n');

    expect(parseSettingsYaml(yaml)).toEqual({ok: true, settings: SETTINGS});
  });
});

it.each(['', '\n', '# nothing\n', '{}'])('reads no settings from %j', yaml => {
  expect(parseSettingsYaml(yaml)).toEqual({ok: true, settings: {}});
});

it.each<UserSettings>([
  {},
  SETTINGS,
  {shell: '', tmux: '\n', git: {}, devTools: [], agents: {pi: {}}},
  {shell: '\n\n  a: $(b) `c` "d" \'e\' \\\n\t# f\n\n\n', tmux: '  a\r\nb \r\n'},
  {shell: '--- \n...\n%YAML', tmux: 'a\u2028b\u0085c\u001b[0m\ufeff'},
  {agents: {pi: {settings: {z: 1, a: [null, {b: false}, 1.5], c: 'no', d: '\n x\n'}}}},
])('writes YAML with exactly the same settings: %j', settings => {
  expect(parseSettingsYaml(formatSettingsYaml(settings))).toEqual({ok: true, settings});
});

it.each([
  ['shel: a', 'shel'],
  ['git: {user: a}', 'git.user'],
  ['git: {name: "a\\nb"}', 'git.name'],
  ['git: {email: " "}', 'git.email'],
  ['agents: {claude: {}}', 'agents.claude'],
  ['agents: {pi: {model: a}}', 'agents.pi.model'],
  ['agents: {pi: {settings: {packages: []}}}', 'agents.pi.settings.packages'],
  ['agents: {pi: {settings: {a: [{"b\\0": 1}]}}}', 'agents.pi.settings'],
  ['agents: {pi: {settings: {a: ["\\0"]}}}', 'agents.pi.settings'],
  ['agents: {pi: {settings: []}}', 'agents.pi.settings'],
  ['shell: "a\\0"', 'shell'],
  ['tmux: "a\\0"', 'tmux'],
  ['devTools: fzf', 'devTools'],
  ['devTools: [fzf, --postinstall]', 'devTools.1'],
  ['devTools: [" "]', 'devTools.0'],
  ['devTools: ["fzf\\nbat"]', 'devTools.0'],
  [`devTools: [${'a'.repeat(201)}]`, 'devTools.0'],
  [`devTools: [${Array.from({length: 51}, () => 'fzf').join()}]`, 'devTools'],
  [`shell: ${'a'.repeat(61_440)}`, ''],
  // 3 bytes each
  [`tmux: ${'愛'.repeat(20_480)}`, ''],
  ['[]', ''],
  ['shell: a\nshell: b', ''],
])('refuses %.60s', (yaml, path) => {
  expect(parseSettingsYaml(yaml)).toMatchObject({ok: false, errors: [{path}]});
});

it('accepts the most that fits', () => {
  const yaml = formatSettingsYaml({
    devTools: Array.from({length: 50}, () => 'a'.repeat(200)),
    shell: 'a'.repeat(50_000),
  });

  expect(parseSettingsYaml(yaml)).toMatchObject({ok: true});
});
