import {describe, expect, it} from 'vitest';
import {LoginListResponseSchema, type LoginStatus} from './index.ts';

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
    const response = {logins: [GITHUB, METORIAL]};

    expect(LoginListResponseSchema.parse(response)).toEqual(response);
  });

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const response = {logins: [{...GITHUB, addedLater: true}], addedLater: true};

    expect(LoginListResponseSchema.parse(response)).toEqual({logins: [GITHUB]});
  });

  it.each(Object.keys(GITHUB))('requires %s', field => {
    const response = {logins: [{...GITHUB, [field]: undefined}]};

    expect(LoginListResponseSchema.safeParse(response).success).toBe(false);
  });

  it.each([
    {service: 'openai'},
    {status: 'broken'},
    // The CLI opens it
    {loginUrl: 'file:///etc/passwd'},
    {loginUrl: '/login/github'},
  ])('refuses %j', fields => {
    const response = {logins: [{...GITHUB, ...fields}]};

    expect(LoginListResponseSchema.safeParse(response).success).toBe(false);
  });
});
