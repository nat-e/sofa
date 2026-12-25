import {describe, expect, it} from 'vitest';
import {parseSshCommand} from './ssh-command.ts';

const ID = '0197f3a0-0000-7000-8000-000000000000';

describe('parseSshCommand', () => {
  it.each([
    ['attach fix-login', 'fix-login'],
    ["attach 'fix-login'", 'fix-login'],
    ["'attach'   'a'", 'a'],
    [`attach ${ID}`, ID],
  ])('accepts %s', (command, workspace) => {
    expect(parseSshCommand(command)).toEqual({mode: 'ssh', workspace});
  });

  it.each([
    'mosh-server new -- attach fix-login',
    // As mosh 1.4 sends it
    "mosh-server 'new' '-c' '256' '-s' '-p' '60000:61000' '-l' 'LANG=en_US.UTF-8' '--' 'attach' 'fix-login'",
    "mosh-server 'new' '-c' '8' '-i' '127.0.0.1' '-p' '60001' '--' 'attach' 'fix-login'",
    "mosh-server new -i ::1 -l LANG=C.UTF-8 -l LANGUAGE=en_US:en -l LC_TIME=de_DE@euro -l 'LC_ALL=' -- attach fix-login",
  ])('accepts %s', command => {
    expect(parseSshCommand(command)).toEqual({mode: 'mosh', workspace: 'fix-login'});
  });

  it.each([
    'LANG',
    'LANGUAGE',
    'LC_CTYPE',
    'LC_NUMERIC',
    'LC_TIME',
    'LC_COLLATE',
    'LC_MONETARY',
    'LC_MESSAGES',
    'LC_PAPER',
    'LC_NAME',
    'LC_ADDRESS',
    'LC_TELEPHONE',
    'LC_MEASUREMENT',
    'LC_IDENTIFICATION',
    'LC_ALL',
  ])('accepts the locale variable %s', name => {
    const command = `mosh-server new -l ${name}=en_US.UTF-8 -- attach a`;

    expect(parseSshCommand(command).workspace).toBe('a');
  });

  it('explains that there is no shell', () => {
    expect(() => parseSshCommand('')).toThrow('Sofa has no shell');
  });

  it('accepts at most 1024 bytes', () => {
    const command = (length: number) => `attach${' '.repeat(length - 'attach'.length - 1)}a`;

    expect(parseSshCommand(command(1024)).workspace).toBe('a');
    expect(() => parseSshCommand(command(1025))).toThrow();
  });

  it.each([
    // Other commands
    'id',
    'sh',
    'attach',
    'attach a b',
    'detach a',
    "''",
    '/usr/local/bin/sofa-attach a',
    'internal-sftp',
    // Shell syntax
    'attach a; id',
    'attach a;id',
    'attach a && id',
    'attach a | id',
    'attach $(id)',
    'attach `id`',
    'attach $HOME',
    'attach "a"',
    'attach a\nid',
    'attach\ta',
    'attach a\0',
    'attach a > /tmp/a',
    'attach a\\',
    "attach 'a",
    "attach 'a'b",
    "attach a'b'",
    " 'attach' a",
    'attach a ',
    // Invalid workspaces
    'attach -a',
    'attach --help',
    'attach A',
    'attach ../a',
    'attach a/connect',
    "attach ''",
    "attach 'a b'",
    "attach 'a;id'",
    "attach 'a\nid'",
    `attach ${'a'.repeat(31)}`,
    `attach ${ID}0`,
    // Other uses of mosh
    'mosh-server',
    'mosh-server attach a',
    'mosh-server new',
    'mosh-server new attach a',
    'mosh-server new --',
    'mosh-server new -- sh',
    'mosh-server new -- attach a b',
    'mosh-server new -- attach -a',
    'mosh-server new -- mosh-server new -- attach a',
    'mosh-server new -s',
    'mosh-server new -v -- attach a',
    'mosh-server new -@ a -- attach a',
    'mosh-server new -c -- attach a',
    'mosh-server new -c many -- attach a',
    'mosh-server new -i example.com -- attach a',
    'mosh-server new -p 60000:61000:62000 -- attach a',
    'mosh-server new -p any -- attach a',
    'mosh-server new -l LD_PRELOAD=/tmp/a.so -- attach a',
    'mosh-server new -l LC_EVIL=a -- attach a',
    "mosh-server new -l 'LANG=a b' -- attach a",
    "mosh-server new -l 'LANG=$(id)' -- attach a",
    'mosh-server new -l LANG -- attach a',
    '/usr/bin/mosh-server new -- attach a',
  ])('refuses %j', command => {
    expect(() => parseSshCommand(command)).toThrow();
  });
});
