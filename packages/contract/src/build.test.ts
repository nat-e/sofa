import {describe, expect, it} from 'vitest';
import {BuildResultSchema, MacBuildSchema} from './build.ts';

const ID = '0197f3a0-0000-7000-8000-000000000001';
const BUILD = {
  id: ID,
  workspaceId: ID,
  platform: 'ios',
  cpu: 'x86_64',
  repo: 'app',
  folder: null,
  command: 'make',
  output: 'build/**/*.app',
};

describe('MacBuildSchema', () => {
  it('accepts a build', () => {
    expect(MacBuildSchema.parse(BUILD)).toEqual(BUILD);
  });

  // They become parts of paths on the Mac
  it.each([
    {id: '../other'},
    {workspaceId: '..'},
    {repo: '..'},
    {repo: 'a/b'},
    {folder: '../other'},
    {folder: '/tmp'},
    {output: 'build/../../*.app'},
    {output: '/Applications/*.app'},
  ])('rejects %j', fields => {
    expect(MacBuildSchema.safeParse({...BUILD, ...fields}).success).toBe(false);
  });
});

describe('BuildResultSchema', () => {
  it.each(['/Users/nate/.local/share/sofa-mac/builds/1/app.app', '/Users/a b/app.apk'])(
    'accepts the path %s',
    outputPath => {
      expect(BuildResultSchema.safeParse({ok: true, outputPath}).success).toBe(true);
    },
  );

  it.each(['app.app', '-r/app.app', '/a/../b.app', '/a.ipa', '/a;b.app', '/a\n.app', '/a//b.app'])(
    'rejects the path %j',
    outputPath => {
      expect(BuildResultSchema.safeParse({ok: true, outputPath}).success).toBe(false);
    },
  );
});
