import {describe, expect, it} from 'vitest';
import {PrepareConfigSchema, PrepareProjectRequestSchema} from './index.ts';

describe('PrepareProjectRequestSchema', () => {
  it('starts from the previous copy unless told otherwise', () => {
    expect(PrepareProjectRequestSchema.parse({})).toEqual({fresh: false});
    expect(PrepareProjectRequestSchema.parse({fresh: true})).toEqual({fresh: true});
  });

  it.each([{fresh: 'yes'}, {fresh: null}, {frseh: true}, [], null])('refuses %j', body => {
    expect(PrepareProjectRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('PrepareConfigSchema', () => {
  it('keeps the order of the repos, and only what a prepare needs', () => {
    const repos = ['watch_club', 'docs'].map(name => ({
      name,
      url: `https://github.com/nat-e/${name}.git`,
      defaultBranch: 'main',
    }));

    expect(
      PrepareConfigSchema.parse({
        repos: repos.map(repo => ({...repo, access: 'write'})),
        setupCommand: null,
        devTools: ['fzf'],
      }),
    ).toEqual({repos, setupCommand: null, devTools: ['fzf']});
  });
});
