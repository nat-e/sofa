import {expect, it} from 'vitest';
import {BootConfigSchema} from './index.ts';

const REPO = {name: 'app', url: 'https://github.com/a/app.git', defaultBranch: 'main', branch: 'x'};

function parseAccess(repo: Record<string, unknown>) {
  const texts = {setupCommand: null, devCommand: null, instructions: null, prompt: null};
  return BootConfigSchema.parse({repos: [repo], ...texts}).repos[0]?.access;
}

it('takes the access of a repo, or else assumes branches', () => {
  expect(parseAccess({...REPO, access: 'read'})).toBe('read');
  expect(parseAccess(REPO)).toBe('branches');
});

it('takes the kind of the workspace, or else assumes a task, as an older API sends none', () => {
  const config = {
    repos: [],
    setupCommand: null,
    devCommand: null,
    instructions: null,
    prompt: null,
  };

  expect(BootConfigSchema.parse({...config, kind: 'job'}).kind).toBe('job');
  expect(BootConfigSchema.parse(config).kind).toBe('task');
});
