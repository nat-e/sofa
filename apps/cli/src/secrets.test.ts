import type {ProjectSecret} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import type {Terminal} from './terminal.ts';

const SECRET: ProjectSecret = {name: 'API_KEY', updatedAt: '2026-12-25T10:00:00.000Z'};
const HINT =
  'Workspaces get the change when they next start, such as with sofa sleep and sofa wake';

let api: FakeApi;

beforeEach(async () => {
  api = await startFakeApi();
  api.answer = () => [200, SECRET];
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  vi.unstubAllEnvs();
  api.close();
});

/** Returns a terminal whose user, or input, gives this secret. */
function terminalWith(text: string | null): Terminal {
  // It needs no more than the input
  return {...TERMINAL, canPrompt: false, readSecret: () => Promise.resolve(text)};
}

describe('sofa secrets ls', () => {
  it('prints the names, with the time of the last change', async () => {
    const answer = {secrets: [SECRET, {...SECRET, name: 'B'}]};
    api.answer = () => [200, answer];

    expect(await runCli(['secrets', 'ls', 'life'])).toBe(
      'NAME     UPDATED\nAPI_KEY  2026-12-25 10:00\nB        2026-12-25 10:00',
    );
    expect(JSON.parse(await runCli(['secrets', 'ls', 'life', '--json']))).toEqual(answer);
    expect(api.requests[0]).toBe('GET /v1/projects/life/secrets');
  });

  it('says that there are none', async () => {
    api.answer = () => [200, {secrets: []}];

    expect(await runCli(['secrets', 'ls', 'life'])).toBe('No secrets.');
  });
});

describe('sofa secrets set', () => {
  it('sends the value, and says when it applies', async () => {
    const output = await runCli(['secrets', 'set', 'life', 'API_KEY'], terminalWith('made-up'));

    expect(output).toBe(`Set secret API_KEY of life. ${HINT}`);
    expect(api.requests).toEqual(['PUT /v1/projects/life/secrets/API_KEY']);
    expect(api.bodies).toEqual([{value: 'made-up'}]);
  });

  it('prints the answer with --json', async () => {
    const args = ['secrets', 'set', 'life', 'API_KEY', '--json'];

    expect(JSON.parse(await runCli(args, terminalWith('made-up')))).toEqual(SECRET);
  });

  it.each([
    ['a\n', 'a'],
    ['a\r\n\n\r\n', 'a'],
    ['\n a\r\nb\t \n', '\n a\r\nb\t '],
  ])('only drops the line ends at the end of %j', async (text, value) => {
    await runCli(['secrets', 'set', 'life', 'API_KEY'], terminalWith(text));

    expect(api.bodies).toEqual([{value}]);
  });

  it.each([
    [null, 'Cancelled; no secret set'],
    ['', 'Invalid value: Must not be empty'],
    ['\r\n', 'Invalid value: Must not be empty'],
    ['made-up\0', 'Invalid value: Must not contain NUL'],
  ])('sends nothing for %j', async (text, message) => {
    const result = runCli(['secrets', 'set', 'life', 'API_KEY'], terminalWith(text));

    await expect(result).rejects.toMatchObject({message});
    expect(api.requests).toEqual([]);
  });

  it('prints why the API refuses', async () => {
    api.answer = () => refusal(404, 'Project life not found');

    await expect(
      runCli(['secrets', 'set', 'life', 'API_KEY'], terminalWith('made-up')),
    ).rejects.toThrow('Project life not found');
  });
});

describe('sofa secrets rm', () => {
  it('deletes the secret', async () => {
    expect(await runCli(['secrets', 'rm', 'life', 'API_KEY'])).toBe(
      `Removed secret API_KEY of life. ${HINT}`,
    );
    expect(JSON.parse(await runCli(['secrets', 'rm', 'life', 'API_KEY', '--json']))).toEqual(
      SECRET,
    );
    expect(api.requests[0]).toBe('DELETE /v1/projects/life/secrets/API_KEY');
  });

  it('prints that there is none with this name', async () => {
    api.answer = () => refusal(404, 'Project life has no secret API_KEY');

    await expect(runCli(['secrets', 'rm', 'life', 'API_KEY'])).rejects.toThrow(
      'Project life has no secret API_KEY',
    );
  });
});

it.each([
  [['set', 'life', 'API_KEY', 'made-up'], 'Too many arguments'],
  [['rm', 'life', 'API_KEY', 'made-up'], 'Too many arguments'],
  [['ls', 'life', 'made-up'], 'Too many arguments'],
  [['set', 'life', 'made-up'], 'Give the name of a secret'],
  [['rm', 'life', 'made-up'], 'Give the name of a secret'],
  [['set', 'life'], 'Give the name of a secret'],
  [['set', 'MADE-UP', 'API_KEY'], 'Give the name of a project'],
  [['ls', 'made-up/'], 'Give the name of a project'],
  [['ls'], 'Give the name of a project'],
  [['set', 'life', 'API_KEY', '--made-up'], 'Invalid options'],
  [['set', 'life', 'API_KEY', '--json=made-up'], 'Invalid options'],
  [['set', 'life', 'API_KEY', '--name', 'made-up'], 'does not take --name'],
  [['made-up'], 'Choose secrets ls, secrets set or secrets rm'],
  [[], 'Choose secrets ls, secrets set or secrets rm'],
])('refuses %j without repeating or sending it', async (args, message) => {
  const error: unknown = await runCli(['secrets', ...args], TERMINAL).catch(
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain(message);
  expect(String(error)).not.toMatch(/made-up/i);
  expect(api.requests).toEqual([]);
});

it.each([
  [['ls'], 'Give the name of a project'],
  [['set', 'life'], 'Give the name of a secret'],
  [['rm', 'life'], 'Give the name of a secret'],
  [['list'], 'Choose secrets ls, secrets set or secrets rm'],
  // The user is not asked for a value that cannot be sent
  [['set', 'life', 'API_KEY'], 'Set SOFA_API_URL'],
])('says what is wrong with %j without a URL of the API', async (args, message) => {
  vi.stubEnv('SOFA_API_URL', '');
  vi.stubEnv('XDG_CONFIG_HOME', '/missing');

  await expect(runCli(['secrets', ...args], TERMINAL)).rejects.toThrow(message);
});
