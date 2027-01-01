import {describe, expect, it} from 'vitest';
import {LoginListResponseSchema, type LoginStatus, type User} from './index.ts';

const USER: User = {login: 'ada@example.com', name: 'Ada'};
const GITHUB: LoginStatus = {
  service: 'github',
  project: null,
  account: 'ada-l',
  status: 'ready',
  loginUrl: 'https://sofa.example/login/github',
};
const METORIAL: LoginStatus = {
  service: 'metorial',
  project: 'life',
  account: null,
  status: 'not_configured',
  loginUrl: 'https://sofa.example/login/metorial/life',
};

describe('LoginListResponseSchema', () => {
  it('accepts GitHub and the Metorial of a project', () => {
    const response = {user: USER, logins: [GITHUB, METORIAL]};

    expect(LoginListResponseSchema.parse(response)).toEqual(response);
  });

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const response = {user: USER, logins: [{...GITHUB, addedLater: true}], addedLater: true};

    expect(LoginListResponseSchema.parse(response)).toEqual({user: USER, logins: [GITHUB]});
  });

  it.each(Object.keys(GITHUB))('requires %s', field => {
    const response = {user: USER, logins: [{...GITHUB, [field]: undefined}]};

    expect(LoginListResponseSchema.safeParse(response).success).toBe(false);
  });

  it.each([
    {service: 'openai'},
    {status: 'broken'},
    // The CLI opens it
    {loginUrl: 'file:///etc/passwd'},
    {loginUrl: '/login/github'},
  ])('refuses %j', fields => {
    const response = {user: USER, logins: [{...GITHUB, ...fields}]};

    expect(LoginListResponseSchema.safeParse(response).success).toBe(false);
  });
});
