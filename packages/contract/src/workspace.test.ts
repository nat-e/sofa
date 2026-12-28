import {describe, expect, it} from 'vitest';
import {
  MAX_JOB_FAILURE_REASON_LENGTH,
  MAX_LAST_OUTPUT_LENGTH,
  MAX_WAITING_FOR_LENGTH,
} from './limits.ts';
import {
  AgentStateSchema,
  CreateWorkspaceMessageRequestSchema,
  type CreateWorkspaceRequest,
  CreateWorkspaceRequestSchema,
  isAutonomousKind,
  SshEd25519PublicKeySchema,
  type Workspace,
  type WorkspaceConnectResponse,
  WorkspaceConnectResponseSchema,
  WorkspaceKindSchema,
  WorkspaceListResponseSchema,
  type WorkspaceMessage,
  WorkspaceMessageListResponseSchema,
  WorkspaceMessageSchema,
  WorkspaceNameSchema,
  WorkspaceRefSchema,
  WorkspaceReportSchema,
  WorkspaceSchema,
  WorkspaceStateSchema,
  type WorkspaceUrlsResponse,
  WorkspaceUrlsResponseSchema,
} from './workspace.ts';

const PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';

describe('WorkspaceNameSchema', () => {
  it.each(['a', '1', 'fix-login', 'a--b', 'a'.repeat(30)])('accepts %s', name => {
    expect(WorkspaceNameSchema.safeParse(name).success).toBe(true);
  });

  it.each(['', 'A', '-a', 'a-', 'a_b', 'a.b', 'a b', 'a\n', '../a', 'a'.repeat(31)])(
    'rejects %j',
    name => {
      expect(WorkspaceNameSchema.safeParse(name).success).toBe(false);
    },
  );
});

describe('WorkspaceRefSchema', () => {
  const id = '0197f3a0-0000-7000-8000-000000000000';

  it.each(['fix-login', id, id.toUpperCase()])('accepts %s', ref => {
    expect(WorkspaceRefSchema.parse(ref)).toBe(ref);
  });

  it.each(['', '..', 'Taxes', `${id}0`, id.replaceAll('-', '')])('rejects %j', ref => {
    expect(WorkspaceRefSchema.safeParse(ref).success).toBe(false);
  });
});

describe('CreateWorkspaceRequestSchema', () => {
  it.each<CreateWorkspaceRequest>([
    {project: 'watch_club'},
    {project: 'life', name: 'taxes', prompt: 'Do "my" $(taxes)\n; please'},
    {project: 'life', prompt: 'a'.repeat(32_768)},
  ])('accepts %j', request => {
    expect(CreateWorkspaceRequestSchema.parse(request)).toEqual(request);
  });

  it('makes the links canonical, and refuses one that is there twice', () => {
    const links = [
      {source: 'github', externalId: 'Nat-E/App#1'},
      {source: 'custom', externalId: 'nat-e/app#1'},
    ];
    expect(CreateWorkspaceRequestSchema.parse({project: 'life', links}).links).toEqual([
      {source: 'github', externalId: 'nat-e/app#1'},
      links[1],
    ]);

    links.push({source: 'github', externalId: 'nat-e/APP#1'});
    const {error} = CreateWorkspaceRequestSchema.safeParse({project: 'life', links});
    expect(error?.issues).toMatchObject([
      {path: ['links', 2], message: 'Duplicate link github:nat-e/app#1'},
    ]);
  });

  it('trims the prompt', () => {
    const request = {project: 'life', prompt: ' \nDo it\n'};

    expect(CreateWorkspaceRequestSchema.parse(request).prompt).toBe('Do it');
  });

  it.each([
    {},
    {project: 'Life'},
    {project: 'life', name: 'Taxes'},
    {project: 'life', prompt: ' \n'},
    {project: 'life', prompt: 'a\0b'},
    {project: 'life', prompt: 'a'.repeat(32_769)},
    {project: 'life', kind: 'desk'},
    {project: 'life', links: [{source: 'github', externalId: 'INF-75'}]},
    {
      project: 'life',
      links: Array.from({length: 17}, (_, index) => ({source: 'custom', externalId: `${index}`})),
    },
  ])('rejects %j', request => {
    expect(CreateWorkspaceRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('WorkspaceSchema', () => {
  const workspace: Workspace = {
    id: '0197f3a0-0000-7000-8000-000000000000',
    name: 'taxes',
    project: 'life',
    user: {login: 'ada@example.com', name: 'Ada Lovelace'},
    kind: 'task',
    state: 'running',
    agentState: 'waiting',
    waitingFor: 'Which year?',
    prompt: null,
    proposalSummary: null,
    failureReason: null,
    branches: [{repo: 'notes', branch: 'sofa/taxes'}],
    scheduleId: null,
    eventRuleId: null,
    links: [],
    endedAt: null,
    autoWakesInARow: 0,
    autoWakeLimitedAt: null,
    lastActiveAt: '2026-12-25T10:00:00.000Z',
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
  };

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const workspaces = [{...workspace, addedLater: true}];

    expect(WorkspaceListResponseSchema.parse({workspaces})).toEqual({workspaces: [workspace]});
  });

  it('drops the preview token, which must not reach the cache of the CLI', () => {
    expect(WorkspaceSchema.parse({...workspace, previewToken: 'secret'})).toEqual(workspace);
  });

  // An older API, or the cache of an older CLI, does not have these
  const {
    proposalSummary: _proposalSummary,
    scheduleId: _scheduleId,
    eventRuleId: _eventRuleId,
    links: _links,
    endedAt: _endedAt,
    autoWakesInARow: _autoWakesInARow,
    autoWakeLimitedAt: _autoWakeLimitedAt,
    ...required
  } = workspace;

  it.each(Object.keys(required))('requires %s', field => {
    expect(WorkspaceSchema.safeParse({...workspace, [field]: undefined}).success).toBe(false);
  });

  it('has no proposal, no schedule, no end and no wakes by default', () => {
    expect(WorkspaceSchema.parse(required)).toEqual(workspace);
  });

  it.each(WorkspaceStateSchema.options)('can be %s', state => {
    expect(WorkspaceSchema.parse({...workspace, state}).state).toBe(state);
  });
});

it('knows the kinds that work without the user', () => {
  const kinds = WorkspaceKindSchema.options.filter(kind => isAutonomousKind(kind));

  expect(kinds).toEqual(['triage', 'job']);
});

describe('WorkspaceReportSchema', () => {
  it.each(AgentStateSchema.options)('accepts an agent that is %s', agentState => {
    expect(WorkspaceReportSchema.parse({agentState})).toEqual({agentState});
  });

  it('accepts every field', () => {
    const report = {
      ready: true,
      agentState: 'waiting',
      waitingFor: 'Deploy?',
      activity: false,
      userActivity: true,
      lastOutput: 'Done.\nIt works.',
      sshHostPublicKey: PUBLIC_KEY,
      jobResult: {status: 'succeeded'},
    };

    expect(WorkspaceReportSchema.parse(report)).toEqual(report);
    expect(WorkspaceReportSchema.parse({...report, waitingFor: null}).waitingFor).toBeNull();
  });

  it.each([
    {},
    {agentState: 'sleeping'},
    {agentState: 'waiting', waitingFor: ''},
    {agentState: 'waiting', waitingFor: 'a\0'},
    {agentState: 'waiting', waitingFor: 'a\nb'},
    {agentState: 'waiting', waitingFor: 'a\bb'},
    // Writes to the clipboard, and changes colors
    {agentState: 'waiting', waitingFor: '\u001b]52;c;cHduZWQ=\u0007Deploy?'},
    {agentState: 'waiting', waitingFor: '\u001b[31mDeploy?'},
    {agentState: 'waiting', waitingFor: '\u009b31mDeploy?'},
    {agentState: 'waiting', waitingFor: 'a'.repeat(MAX_WAITING_FOR_LENGTH + 1)},
    {agentState: 'idle', state: 'running'},
    ...['', ' \n', 'a\0', 'a'.repeat(MAX_LAST_OUTPUT_LENGTH + 1), null].map(lastOutput => ({
      agentState: 'done',
      lastOutput,
    })),
    {agentState: 'idle', sshHostPublicKey: null},
    {agentState: 'idle', sshHostPublicKey: `${PUBLIC_KEY} root@pod`},
    {agentState: 'done', jobResult: {status: 'stopped'}},
    {agentState: 'error', jobResult: {status: 'failed'}},
    {agentState: 'error', jobResult: {status: 'failed', reason: ' \n'}},
    {agentState: 'error', jobResult: {status: 'failed', reason: 'a\0'}},
    {
      agentState: 'error',
      jobResult: {status: 'failed', reason: 'a'.repeat(MAX_JOB_FAILURE_REASON_LENGTH + 1)},
    },
  ])('rejects %j', report => {
    expect(WorkspaceReportSchema.safeParse(report).success).toBe(false);
  });
});

describe('SshEd25519PublicKeySchema', () => {
  it('accepts a key', () => {
    expect(SshEd25519PublicKeySchema.parse(PUBLIC_KEY)).toBe(PUBLIC_KEY);
  });

  it.each([
    '',
    PUBLIC_KEY.slice(0, -1),
    `${PUBLIC_KEY}A`,
    `${PUBLIC_KEY}\n`,
    ` ${PUBLIC_KEY}`,
    `${PUBLIC_KEY} sofa@gateway`,
    `${PUBLIC_KEY}\n${PUBLIC_KEY}`,
    `command="id" ${PUBLIC_KEY}`,
    PUBLIC_KEY.replace('ssh-ed25519', 'ssh-rsa'),
    PUBLIC_KEY.replace('+', '='),
  ])('rejects %j', key => {
    expect(SshEd25519PublicKeySchema.safeParse(key).success).toBe(false);
  });
});

describe('WorkspaceConnectResponseSchema', () => {
  const target: WorkspaceConnectResponse = {
    workspaceId: '0197f3a0-0000-7000-8000-000000000000',
    name: 'taxes',
    state: 'running',
    podIp: '10.42.0.17',
    sshPort: 2222,
    sshHostPublicKey: PUBLIC_KEY,
  };

  it.each(['10.42.0.17', 'fd00::17'])('accepts the address %s', podIp => {
    expect(WorkspaceConnectResponseSchema.parse({...target, podIp})).toEqual({...target, podIp});
  });

  it.each([
    {podIp: 'pod.example'},
    {podIp: '10.42.0.17 -oProxyCommand=id'},
    {podIp: null},
    {sshPort: 0},
    {sshPort: 65_536},
    {sshHostPublicKey: 'ssh-ed25519 AAAA'},
    {state: 'starting'},
    {name: '-a'},
    {workspaceId: 'taxes'},
  ])('rejects %j', fields => {
    expect(WorkspaceConnectResponseSchema.safeParse({...target, ...fields}).success).toBe(false);
  });
});

describe('WorkspaceUrlsResponseSchema', () => {
  const urls: WorkspaceUrlsResponse = {
    workspaceId: '0197f3a0-0000-7000-8000-000000000000',
    name: 'taxes',
    state: 'asleep',
    previews: [{name: 'web', port: 5173, url: 'https://web-0123.preview.example'}],
  };

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const previews = urls.previews.map(preview => ({...preview, addedLater: true}));

    expect(WorkspaceUrlsResponseSchema.parse({...urls, previews, addedLater: true})).toEqual(urls);
  });

  it.each(Object.keys(urls))('requires %s', field => {
    const response = {...urls, [field]: undefined};

    expect(WorkspaceUrlsResponseSchema.safeParse(response).success).toBe(false);
  });
});

describe('CreateWorkspaceMessageRequestSchema', () => {
  it.each(['/compact', 'Do "my" $(taxes)\n; please', 'a'.repeat(32_768)])('accepts %j', text => {
    expect(CreateWorkspaceMessageRequestSchema.parse({text})).toEqual({text});
  });

  it('trims the text', () => {
    expect(CreateWorkspaceMessageRequestSchema.parse({text: ' \nDo it\n'})).toEqual({
      text: 'Do it',
    });
  });

  it.each([
    {},
    {text: ''},
    {text: ' \n'},
    {text: 'a\0b'},
    {text: 'a'.repeat(32_769)},
    {text: 'Do it', deliverAs: 'steer'},
  ])('rejects %j', request => {
    expect(CreateWorkspaceMessageRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('WorkspaceMessageSchema', () => {
  const message: WorkspaceMessage = {
    id: '0197f3a0-0000-7000-8000-000000000001',
    workspaceId: '0197f3a0-0000-7000-8000-000000000000',
    text: 'Do it',
    deliveredAt: null,
    createdAt: '2026-12-25T10:00:00.000Z',
  };

  it('describes a message, whether or not it was delivered', () => {
    const delivered = {...message, deliveredAt: '2026-12-25T10:01:00.000Z'};

    expect(WorkspaceMessageSchema.parse(message)).toEqual(message);
    expect(WorkspaceMessageSchema.parse(delivered)).toEqual(delivered);
  });

  it('drops unknown fields, so older pods accept newer responses', () => {
    const messages = [{...message, addedLater: true}];

    expect(WorkspaceMessageListResponseSchema.parse({messages})).toEqual({messages: [message]});
  });

  it.each(Object.keys(message))('requires %s', field => {
    expect(WorkspaceMessageSchema.safeParse({...message, [field]: undefined}).success).toBe(false);
  });
});
