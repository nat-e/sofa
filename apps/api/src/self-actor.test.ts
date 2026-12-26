import {expect, it} from 'vitest';
import {isSelf, parseSelfIdentity} from './self-actor.ts';

it('reads the names of Sofa', () => {
  expect(
    parseSelfIdentity({
      SOFA_GITHUB_APP_ID: '12345',
      SOFA_GITHUB_APP_SLUG: 'sofa-klabs',
      SOFA_SELF_ACTORS: ' Sofa@Example.com, ,sofa-linear ',
    }),
  ).toEqual({
    githubAppId: '12345',
    githubAppSlug: 'sofa-klabs',
    actors: new Set(['sofa@example.com', 'sofa-linear']),
  });
});

it('has no names by default, which match nobody', () => {
  const identity = parseSelfIdentity({});

  expect(identity).toEqual({githubAppId: null, githubAppSlug: null, actors: new Set()});
  expect(isSelf({login: '[bot]', email: ''}, identity)).toBe(false);
  expect(isSelf({}, identity)).toBe(false);
});

it.each(['sofa klabs', '-sofa', 'sofa-', 'sofa[bot]', 'a'.repeat(40)])(
  'refuses the slug %j',
  slug => {
    expect(() => parseSelfIdentity({SOFA_GITHUB_APP_SLUG: slug})).toThrow(
      'Invalid SOFA_GITHUB_APP_SLUG',
    );
  },
);
