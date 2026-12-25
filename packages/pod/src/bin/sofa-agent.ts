import {homedir} from 'node:os';
import {Agent, createCredentialGetter, createReporter} from '../agent.ts';
import {createCommandSource, followCommands} from '../commands.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {syncWorkspace} from '../sync.ts';

const apiUrl = requiredVariable('SOFA_API_INTERNAL_URL');
const token = requiredVariable('SOFA_WORKSPACE_TOKEN');
const {SOFA_CHEZMOI_REPO: chezmoiRepo} = process.env;

const agent = new Agent({
  socketPath: SOCKET_PATH,
  sendReport: createReporter(apiUrl, token),
  getGitCredential: createCredentialGetter(apiUrl, token),
  // Not before, as the setup applies the dotfiles too
  onReady() {
    void followCommands(createCommandSource(apiUrl, token), ({id}) =>
      syncWorkspace({
        home: homedir(),
        chezmoiRepo,
        reloadTabs: () => agent.reloadTabs(id),
      }),
    );
  },
});
await agent.listen();
