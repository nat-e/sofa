import {PHONE_TOOLS, WORKSPACE_TOOLS} from '@sofa/contract';
import {expect, it} from 'vitest';
import phoneServer from './phone-tools-server.ts';
import workspaceServer from './workspace-tools-server.ts';

const CLIENT = {client: {name: 'test', version: '1.0.0'}, capabilities: {}};

/** Sends a request to a server as Metorial does, and returns its result. */
async function request(
  server: typeof workspaceServer,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const {messages, error} = await server.handleMcpMessages({
    config: {},
    authConfig: {},
    client: CLIENT,
    message: [{jsonrpc: '2.0', id: 1, method, params}],
  });
  expect(error).toBeNull();
  const [reply] = messages;
  return reply && 'result' in reply ? reply.result : reply;
}

it.each([
  {provider: 'sofa-workspaces', server: workspaceServer, tools: Object.values(WORKSPACE_TOOLS)},
  {provider: 'sofa-phones', server: phoneServer, tools: Object.values(PHONE_TOOLS)},
])('lists every tool of $provider with its description and input', async ({server, tools}) => {
  expect(await request(server, 'tools/list')).toMatchObject({
    tools: tools.map(({name, description, input}) => ({
      name,
      description,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(
          Object.keys(input.shape).map(field => [field, expect.any(Object)]),
        ),
      },
    })),
  });
});

it.each([
  {server: workspaceServer, name: 'workspace_start', args: {prompt: 'Fix it'}},
  {server: phoneServer, name: 'phone_borrow', args: {platform: 'ios'}},
])('says to call $name through Sofa', async ({server, name, args}) => {
  expect(await request(server, 'tools/call', {name, arguments: args})).toMatchObject({
    isError: true,
    content: [{text: expect.stringContaining('through Sofa')}],
  });
});
