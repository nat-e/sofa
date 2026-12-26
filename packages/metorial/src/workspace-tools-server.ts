import {createMcpServer, McpTool} from '@metorial/mcp-server';
import {WORKSPACE_TOOLS, WORKSPACE_TOOLS_PROVIDER} from '@sofa/contract';

/**
 * The function that Metorial runs for the custom provider of `WORKSPACE_TOOLS`. It only lists the tools,
 * as `sofa-api` answers their calls before they reach Metorial.
 */
const server = createMcpServer({
  name: WORKSPACE_TOOLS_PROVIDER,
  version: '1.0.0',
  tools: Object.values(WORKSPACE_TOOLS).map(({name, description, input}) =>
    McpTool.create(name, {description})
      .input<unknown>(input)
      .handle(() => ({
        content: [{type: 'text', text: 'Only workspaces of Sofa can use this tool, through Sofa'}],
        isError: true,
      })),
  ),
});

// biome-ignore lint/style/noDefaultExport: Metorial runs the default export of a function
export default server;
