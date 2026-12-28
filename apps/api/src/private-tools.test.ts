import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  type MetorialLink,
  type PrivateToolDefinition,
  PrivateToolRegistry,
  type ToolSession,
} from './private-tools.ts';

type Message = Parameters<PrivateToolRegistry['handleMessage']>[0];

const LISTED = 'sofa_workspaces_workspace_list';
const DENIED = {
  content: [{type: 'text', text: 'Unable to verify tool permissions'}],
  isError: true,
};

let registry: PrivateToolRegistry;
let logs: string[];
/** The names that Metorial lists, by page. */
let pages: string[][];
const execute = vi.fn<PrivateToolDefinition['execute']>();
const forward = vi.fn<(message: Message) => Promise<Message | null>>();
const link: MetorialLink = {forward, request: message => forward(message)};

beforeEach(() => {
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  registry = new PrivateToolRegistry();
  registry.register({name: 'workspace_list', providerSlug: 'sofa-workspaces', execute});
  pages = [['github_search', LISTED]];
  execute.mockReset().mockResolvedValue({content: [{type: 'text', text: 'done'}]});
  forward.mockReset().mockImplementation(answerAsMetorial);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function answerAsMetorial(message: Message): Promise<Message | null> {
  if (!('method' in message && 'id' in message)) {
    return null;
  }
  if (message.method !== 'tools/list') {
    return {jsonrpc: '2.0', id: message.id, result: {from: 'Metorial'}};
  }
  const page = Number(message.params?.cursor ?? 0);
  const tools = (pages[page] ?? []).map(name => ({name, title: 'workspace_list'}));
  const nextCursor = page + 1 < pages.length ? {nextCursor: `${page + 1}`} : {};
  return {jsonrpc: '2.0', id: message.id, result: {tools, ...nextCursor}};
}

function createSession(
  workspaceId = 'a',
  endpointUrl = 'https://m/1',
  sessionId: string | null = 's',
  signal = new AbortController().signal,
): ToolSession {
  return {
    caller: {
      workspaceId,
      workspaceName: 'fix',
      userId: null,
      projectId: 'p',
      projectName: 'life',
      kind: 'desk',
      signal,
    },
    endpointUrl,
    sessionId,
  };
}

/** Calls a tool, and returns its result. */
async function call(
  name = LISTED,
  params: Record<string, unknown> = {},
  session = createSession(),
): Promise<unknown> {
  const message: Message = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {name, ...params},
  };
  const reply = await registry.handleMessage(message, link, session);
  expect(reply).toMatchObject({jsonrpc: '2.0', id: 7});
  return reply && 'result' in reply ? reply.result : reply;
}

async function list(session = createSession(), cursor?: string): Promise<void> {
  const params = cursor === undefined ? {} : {cursor};
  await registry.handleMessage(
    {jsonrpc: '2.0', id: 1, method: 'tools/list', params},
    link,
    session,
  );
}

/** Returns the methods of what Metorial got. */
function forwarded(): unknown[] {
  return forward.mock.calls.map(([message]) => ('method' in message ? message.method : 'reply'));
}

describe('a listed private tool', () => {
  it('is answered here, after the client listed the tools', async () => {
    await list();

    expect(await call()).toEqual({content: [{type: 'text', text: 'done'}]});
    expect(await call()).toEqual({content: [{type: 'text', text: 'done'}]});

    expect(forwarded()).toEqual(['tools/list']);
  });

  it('is answered here on the first call, after it was looked up on each page', async () => {
    pages = [['a'], ['b'], [LISTED]];

    await call();
    await call();

    expect(execute).toHaveBeenCalledTimes(2);
    expect(forwarded()).toEqual(['tools/list', 'tools/list', 'tools/list']);
  });

  it('can have its own name without a prefix', async () => {
    pages = [['workspace_list']];

    await call('workspace_list');

    expect(execute).toHaveBeenCalledOnce();
  });

  it('gets its arguments without what Metorial adds, and the workspace', async () => {
    await call(LISTED, {arguments: {state: 'running', operationInfo: {reason: 'x'}}});
    await call();

    const context = {
      workspaceId: 'a',
      workspaceName: 'fix',
      userId: null,
      projectId: 'p',
      projectName: 'life',
      kind: 'desk',
      signal: expect.any(AbortSignal),
    };
    expect(execute.mock.calls).toEqual([
      [{state: 'running'}, context],
      [{}, context],
    ]);
  });

  it.each([null, [], 'text', 1])('refuses the arguments %j', async args => {
    expect(await call(LISTED, {arguments: args})).toEqual({
      content: [{type: 'text', text: 'Invalid tool arguments: expected an object'}],
      isError: true,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('can answer with an image and structured content', async () => {
    const result = {
      content: [
        {type: 'text' as const, text: 'Phone'},
        {type: 'image' as const, data: 'AAAA', mimeType: 'image/png'},
      ],
      structuredContent: {width: 1},
    };
    execute.mockResolvedValue(result);

    expect(await call()).toEqual(result);
  });

  it('never reaches Metorial without an ID either', async () => {
    const message: Message = {jsonrpc: '2.0', method: 'tools/call', params: {name: LISTED}};
    expect(await registry.handleMessage(message, link, createSession())).toBeNull();
    expect(forward).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('the log of a call', () => {
  function auditLines(): unknown[] {
    return logs
      .map(line => JSON.parse(line))
      .filter(({message}) => message === 'Private tool call');
  }

  it('is one line without the arguments and the result', async () => {
    execute.mockResolvedValue({content: [{type: 'text', text: 'secret-result'}], isError: true});

    await call(LISTED, {arguments: {prompt: 'secret-argument'}});

    expect(auditLines()).toEqual([
      {
        time: expect.any(String),
        level: 'info',
        message: 'Private tool call',
        workspaceId: 'a',
        projectId: 'p',
        kind: 'desk',
        tool: 'workspace_list',
        listedName: LISTED,
        durationMs: expect.any(Number),
        ok: false,
      },
    ]);
    expect(logs.join('')).not.toContain('secret');
  });

  it('has only the name and code of an error', async () => {
    execute.mockRejectedValue(Object.assign(new TypeError('secret'), {code: 'EFAIL'}));

    expect(await call()).toEqual({
      content: [{type: 'text', text: 'Tool execution failed'}],
      isError: true,
    });

    expect(auditLines()).toMatchObject([{ok: false}]);
    expect(logs.join('')).toContain('"errorName":"TypeError","errorCode":"EFAIL"');
    expect(logs.join('')).not.toContain('secret');
  });
});

describe('a tool that is not private here', () => {
  it('goes to Metorial without a look at the list', async () => {
    expect(await call('github_search')).toEqual({from: 'Metorial'});
    expect(forwarded()).toEqual(['tools/call']);
  });

  it('goes to Metorial when the endpoint does not list it, which is only checked once', async () => {
    pages = [['github_search']];

    expect(await call()).toEqual({from: 'Metorial'});
    expect(await call()).toEqual({from: 'Metorial'});

    expect(execute).not.toHaveBeenCalled();
    expect(forwarded()).toEqual(['tools/list', 'tools/call', 'tools/call']);
  });

  it('is not recognized by its title', async () => {
    pages = [['other_workspace_list']];

    expect(await call('other_workspace_list')).toEqual({from: 'Metorial'});
    expect(execute).not.toHaveBeenCalled();
  });

  it('is not recognized by a name that two private tools share', async () => {
    registry.register({name: 'workspace_list', providerSlug: 'other', execute});
    pages = [['workspace_list']];

    expect(await call('workspace_list')).toEqual({from: 'Metorial'});
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('a list that cannot be read', () => {
  it.each<[string, () => Promise<Message | null>]>([
    [
      'an error',
      async () => ({jsonrpc: '2.0', id: 1, error: {code: -32_051, message: 'HTTP 500'}}),
    ],
    ['no answer', async () => null],
    ['an invalid answer', async () => ({jsonrpc: '2.0', id: 1, result: {tools: 'x'}})],
    ['a failure', () => Promise.reject(new Error('Down'))],
    [
      'more than 10 pages',
      async () => ({jsonrpc: '2.0', id: 1, result: {tools: [{name: LISTED}], nextCursor: '1'}}),
    ],
  ])('refuses a call after %s, and never forwards it', async (_name, answer) => {
    forward.mockImplementation(answer);

    expect(await call()).toEqual(DENIED);

    expect(new Set(forwarded())).toEqual(new Set(['tools/list']));
    expect(forward.mock.calls.length).toBeLessThanOrEqual(10);
    expect(execute).not.toHaveBeenCalled();
    // Nothing was kept of it
    forward.mockImplementation(answerAsMetorial);
    expect(await call()).not.toEqual(DENIED);
  });

  it('refuses a call after too long', async () => {
    registry = new PrivateToolRegistry({listMs: 20});
    registry.register({name: 'workspace_list', providerSlug: 'sofa-workspaces', execute});
    forward.mockImplementation(() => new Promise(() => undefined));

    expect(await call()).toEqual(DENIED);
  });

  it('accepts exactly 10 pages', async () => {
    pages = [...Array.from({length: 9}, () => ['other']), [LISTED]];
    await call();
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe('the known lists', () => {
  it('last a minute, even when empty', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    pages = [[]];
    await call();
    vi.advanceTimersByTime(59_000);
    await call();
    expect(forwarded().filter(method => method === 'tools/list')).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await call();
    expect(forwarded().filter(method => method === 'tools/list')).toHaveLength(2);
  });

  it.each([
    ['another workspace', createSession('b')],
    ['another endpoint', createSession('a', 'https://m/2')],
  ])('are not for %s', async (_name, other) => {
    await list();
    pages = [[]];

    expect(await call(LISTED, {}, other)).toEqual({from: 'Metorial'});
    expect(await call()).not.toEqual({from: 'Metorial'});
  });

  it('are shared by the sessions of a workspace', async () => {
    await list();
    await call(LISTED, {}, createSession('a', 'https://m/1', 'other'));
    expect(forwarded()).toEqual(['tools/list']);
  });

  it('are forgotten when the workspace is revoked', async () => {
    await list();
    registry.forgetWorkspace('a');
    await call();
    expect(forwarded()).toEqual(['tools/list', 'tools/list']);
  });

  it('are complete only after the last page of the same session', async () => {
    pages = [[LISTED], ['b']];
    const [first, second] = ['1', '2'].map(id => createSession('a', 'https://m/1', id));
    await list(first);
    // Only the last page, of a session that never asked for the first
    await list(second, '1');
    forward.mockClear();

    await list(first, '1');
    await call();

    expect(forwarded()).toEqual(['tools/list']);
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe('a call that nobody waits for', () => {
  it('does not run the tool when the workspace leaves while the tools are listed', async () => {
    const left = new AbortController();
    forward.mockImplementation(async message => {
      const reply = await answerAsMetorial(message);
      left.abort();
      return reply;
    });

    const result = await call(LISTED, {}, createSession('a', 'https://m/1', 's', left.signal));

    expect(result).toMatchObject({isError: true});
    expect(execute).not.toHaveBeenCalled();
  });

  it('ends when the workspace leaves', async () => {
    const left = new AbortController();
    execute.mockImplementation((_args, {signal}) => {
      left.abort();
      expect(signal.aborted).toBe(true);
      return new Promise(() => undefined);
    });

    const result = await call(LISTED, {}, createSession('a', 'https://m/1', 's', left.signal));

    expect(result).toMatchObject({isError: true});
  });

  it('ends after too long', async () => {
    registry = new PrivateToolRegistry({executeMs: 20});
    registry.register({name: 'workspace_list', providerSlug: 'sofa-workspaces', execute});
    execute.mockReturnValue(new Promise(() => undefined));

    expect(await call()).toEqual({
      content: [{type: 'text', text: 'Tool execution timed out'}],
      isError: true,
    });
  });
});

it('refuses two tools that Metorial would call the same', () => {
  expect(() => {
    registry.register({name: 'workspace_list', providerSlug: 'sofa_workspaces', execute});
  }).toThrow('registered twice');
});
