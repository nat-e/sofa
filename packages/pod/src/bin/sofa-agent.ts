import {writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {Agent, createControlPlaneClient} from '../agent.ts';
import {POD_PATHS} from '../boot.ts';
import {followCommands} from '../commands.ts';
import {startMcpProxy} from '../mcp-proxy.ts';
import {MCP_URL_PATH, SOCKET_PATH} from '../protocol.ts';
import {ProviderTokenFollower} from '../provider-tokens.ts';
import {requiredVariable} from '../required-variable.ts';
import {sendSource} from '../send-source.ts';
import {syncWorkspace} from '../sync.ts';

const apiUrl = requiredVariable('SOFA_API_INTERNAL_URL');
const token = requiredVariable('SOFA_WORKSPACE_TOKEN');
const {env} = process;
const {SOFA_CHEZMOI_REPO: chezmoiRepo} = env;
// What a sync runs, such as the dotfiles' own scripts, must not inherit them
delete env.SOFA_WORKSPACE_TOKEN;
delete env.SOFA_BOOT_CONFIG;

const mcpProxy = env.SOFA_MCP_ENABLED === '1' ? await startMcpProxy(apiUrl, token) : null;
const shutdown = new AbortController();
const providerTokens = new ProviderTokenFollower({
  apiUrl,
  token,
  home: homedir(),
  signal: shutdown.signal,
});
// Now, as `boot.ts` waits for the tokens once it has set up the rest
void providerTokens.follow();
const agent = new Agent({
  socketPath: SOCKET_PATH,
  controlPlane: createControlPlaneClient(apiUrl, token),
  syncTokens: () => providerTokens.sync(),
  // Not before, as the setup applies the dotfiles too
  onReady() {
    void followCommands(
      apiUrl,
      token,
      command => {
        switch (command.type) {
          case 'sync':
            return syncWorkspace({
              home: homedir(),
              chezmoiRepo,
              mcpUrl: mcpProxy?.url,
              reloadTabs: () => agent.reloadTabs(command.id),
            });
          case 'send-source':
            return sendSource(command, {apiUrl, token, reposFolder: POD_PATHS.repos});
        }
      },
      {signal: shutdown.signal},
    );
  },
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    shutdown.abort();
    agent.close();
    void Promise.resolve(mcpProxy?.close()).then(() => {
      // A report or a sync can still run, which nobody waits for anymore
      process.exit();
    });
  });
}

if (mcpProxy) {
  // Before the socket, whose creation tells `boot.ts` to read it
  writeFileSync(MCP_URL_PATH, mcpProxy.url, {mode: 0o600});
}
await agent.listen();
