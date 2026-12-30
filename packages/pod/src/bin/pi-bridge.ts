import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {bridgePi} from '../pi-bridge.ts';
import {PROMPT_SECTIONS_PATH, SOCKET_PATH} from '../protocol.ts';

// biome-ignore lint/style/noDefaultExport: Pi loads the default export of an extension
export default function piBridge(pi: ExtensionAPI): void {
  bridgePi(pi, {socketPath: SOCKET_PATH, promptSectionsPath: PROMPT_SECTIONS_PATH});
}
