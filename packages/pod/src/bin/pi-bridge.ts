import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {bridgePi, INSTRUCTIONS_PATH} from '../pi-bridge.ts';
import {MCP_URL_PATH, SOCKET_PATH} from '../protocol.ts';

// biome-ignore lint/style/noDefaultExport: Pi loads the default export of an extension
export default function piBridge(pi: ExtensionAPI): void {
  bridgePi(pi, {
    socketPath: SOCKET_PATH,
    instructionsPath: INSTRUCTIONS_PATH,
    mcpUrlPath: MCP_URL_PATH,
  });
}
