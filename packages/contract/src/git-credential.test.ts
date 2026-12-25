import {describe, expect, it} from 'vitest';
import {
  GitCredentialRequestSchema,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
} from './index.ts';

describe('GitCredentialRequestSchema', () => {
  it('trims the host and the path, which is optional', () => {
    expect(GitCredentialRequestSchema.parse({host: ' github.com ', path: ' a/b\n'})).toEqual({
      host: 'github.com',
      path: 'a/b',
    });
    expect(GitCredentialRequestSchema.parse({host: 'github.com'})).toEqual({host: 'github.com'});
  });

  it.each([
    {},
    {host: ''},
    {host: 'a'.repeat(256)},
    {host: 'github.com', path: ''},
    {host: 'github.com', path: ' '},
    {host: 'github.com', path: 'a'.repeat(513)},
    {host: 'github.com', path: null},
    {host: 'github.com', protocol: 'https'},
  ])('rejects %j', request => {
    expect(GitCredentialRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('GitCredentialResponseSchema', () => {
  const credential: GitCredentialResponse = {
    username: 'x-access-token',
    password: 'ghs_1',
    expiresAt: '2026-12-25T11:00:00Z',
  };

  it('drops unknown fields, so older pods accept newer responses', () => {
    expect(GitCredentialResponseSchema.parse({...credential, addedLater: true})).toEqual(
      credential,
    );
  });

  it.each([
    {...credential, expiresAt: 'soon'},
    {...credential, password: undefined},
    {...credential, username: undefined},
  ])('rejects %j', response => {
    expect(GitCredentialResponseSchema.safeParse(response).success).toBe(false);
  });
});
