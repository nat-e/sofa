import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import type {GitCredentialRequest} from '@sofa/contract';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {FakeAgent} from '../test/fake-agent.ts';
import {requestGitCredential} from './agent-connection.ts';
import {answerGit} from './git-credential.ts';

const REQUEST = 'protocol=https\nhost=github.com\npath=nat-e/app.git\n\n';

let directory: string;
let socketPath: string;
let agent: FakeAgent;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  socketPath = join(directory, 'agent.sock');
  agent = new FakeAgent();
  agent.give();
  await agent.listen(socketPath);
});

afterEach(() => {
  agent.close();
  rmSync(directory, {recursive: true});
});

/** Runs the helper with the chunks of an input. */
function answer(operation: string | undefined, ...chunks: string[]): Promise<string> {
  return answerGit(operation, Readable.from(chunks), socketPath);
}

it('prints the credential of the repo', async () => {
  expect(await answer('get', REQUEST)).toBe(
    `username=x-access-token\npassword=ghs_secret\npassword_expiry_utc=${Date.UTC(2026, 11, 25, 11) / 1000}\n`,
  );
  expect(agent.messages).toEqual([
    {type: 'git-credential', host: 'github.com', path: 'nat-e/app.git'},
  ]);
});

it.each([
  [['protocol=https\r\nhost=github.com\r\npath=a/b\r\n\r\n'], 'a/b'],
  [['protocol=https\nhost=github.com\npath=a/b=c=d\n\n'], 'a/b=c=d'],
  [['proto', 'col=https\nhost=github', '.com\npath=a/b\n', '\n'], 'a/b'],
  [['protocol=https\nhost=github.com\npath=a/b'], 'a/b'],
  [['protocol=https\nhost=github.com\npath=a/b\n\npath=c/d\n'], 'a/b'],
  [['capability[]=authtype\nprotocol=https\nhost=github.com\nno value\n\n'], undefined],
  [['protocol=https\nhost=github.com\npath=\n\n'], undefined],
])('reads the attributes %j', async (chunks, path) => {
  await answer('get', ...chunks);

  expect(agent.messages).toEqual([
    {type: 'git-credential', host: 'github.com', ...(path === undefined ? {} : {path})},
  ]);
});

it('does not wait for the end of the input after an empty line', async () => {
  const input = new Readable({read: () => undefined, encoding: 'utf8'});
  input.push(REQUEST);

  expect(await answerGit('get', input, socketPath)).toContain('password=ghs_secret');
});

it.each([
  ['store', REQUEST],
  ['erase', REQUEST],
  ['capability', ''],
  [undefined, REQUEST],
  ['get', 'protocol=http\nhost=github.com\n\n'],
  ['get', 'protocol=https\nhost=gitlab.com\n\n'],
  ['get', 'protocol=https\nhost=github.com.evil.com\n\n'],
  ['get', 'host=github.com\n\n'],
  ['get', ''],
])('has nothing to say to %s %j', async (operation, input) => {
  expect(await answer(operation, input)).toBe('');
  expect(agent.messages).toEqual([]);
});

it.each([
  {password: 'a\nhost=evil.com'},
  {password: 'a\r'},
  {password: 'a\0'},
  {username: 'a\nb'},
  {expiresAt: 'soon'},
])('refuses the credential %j', async fields => {
  agent.give(fields);

  await expect(answer('get', REQUEST)).rejects.toThrow();
});

it('fails with the reason of the control plane', async () => {
  agent.refuse('The project has no access to nat-e/klabs');

  await expect(answer('get', REQUEST)).rejects.toThrow(
    /^The project has no access to nat-e\/klabs$/,
  );
});

it.each([
  'ghs_secret',
  'null',
  '{}',
  '{"ok":true}',
  '{"ok":true,"credential":{"username":"a","password":"ghs_secret"}}',
  '{"ok":false,"message":"No"}',
])('refuses the reply %s', async reply => {
  agent.answer = `${reply}\n`;

  await expect(answer('get', REQUEST)).rejects.toThrow(/^sofa-agent sent an invalid reply$/);
});

it('fails when sofa-agent does not answer', async () => {
  const request: GitCredentialRequest = {host: 'github.com'};
  agent.answer = '';
  await expect(requestGitCredential(socketPath, request, {timeoutMs: 30})).rejects.toThrow(
    'sofa-agent did not answer',
  );

  agent.answer = null;
  await expect(requestGitCredential(socketPath, request)).rejects.toThrow('sofa-agent');

  await expect(requestGitCredential(join(directory, 'missing'), request)).rejects.toThrow(
    'Could not reach sofa-agent',
  );
});
