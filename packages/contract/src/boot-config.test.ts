import {expect, it} from 'vitest';
import {BootConfigSchema} from './index.ts';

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
