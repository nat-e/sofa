import {createMcpServer, McpTool} from '@metorial/mcp-server';
import type {ToolDefinition} from '@sofa/contract';

/**
 * Returns the function that Metorial runs for a custom provider of Sofa's own tools. It only lists them,
 * as `sofa-api` answers their calls before they reach Metorial.
 */
export function createListingServer(name: string, tools: readonly ToolDefinition[]) {
  return createMcpServer({
    name,
    version: '1.0.0',
    tools: tools.map(({name: toolName, description, input}) =>
      McpTool.create(toolName, {description})
        .input<unknown>(input)
        .handle(() => ({
          content: [
            {type: 'text', text: 'Only workspaces of Sofa can use this tool, through Sofa'},
          ],
          isError: true,
        })),
    ),
  });
}
