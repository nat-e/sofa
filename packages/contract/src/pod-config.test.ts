import {expect, it} from 'vitest';
import {type PrepareConfig, PrepareConfigSchema} from './index.ts';

it('keeps the order of the repos, and only what a prepare needs', () => {
  const config: PrepareConfig = {
    repos: ['watch_club', 'docs'].map(name => ({
      name,
      url: `https://github.com/nat-e/${name}.git`,
      defaultBranch: 'main',
    })),
    setupCommand: null,
    devTools: ['fzf'],
    environment: {TOKEN: 'a\nb'},
  };

  expect(
    PrepareConfigSchema.parse({
      ...config,
      repos: config.repos.map(repo => ({...repo, access: 'write'})),
    }),
  ).toEqual(config);
});
