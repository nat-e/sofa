import {homedir} from 'node:os';
import {Agent, createCredentialGetter, createReporter} from '../agent.ts';
import {followCommands} from '../commands.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {syncWorkspace} from '../sync.ts';

const apiUrl = requiredVariable('SOFA_API_INTERNAL_URL');
const token = requiredVariable('SOFA_WORKSPACE_TOKEN');
const {env} = process;
const {SOFA_CHEZMOI_REPO: chezmoiRepo} = env;
// What a sync runs, such as the dotfiles' own scripts, must not inherit them
delete env.SOFA_WORKSPACE_TOKEN;
delete env.SOFA_BOOT_CONFIG;

const agent = new Agent({
  socketPath: SOCKET_PATH,
  sendReport: createReporter(apiUrl, token),
  getGitCredential: createCredentialGetter(apiUrl, token),
  // Not before, as the setup applies the dotfiles too
  onReady() {
    void followCommands(apiUrl, token, ({id}) =>
      syncWorkspace({
        home: homedir(),
        chezmoiRepo,
        reloadTabs: () => agent.reloadTabs(id),
      }),
    );
  },
});
await agent.listen();
