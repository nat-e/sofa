import {Agent, createControlPlaneClient, createCredentialGetter} from '../agent.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';

const apiUrl = requiredVariable('SOFA_API_INTERNAL_URL');
const token = requiredVariable('SOFA_WORKSPACE_TOKEN');

const agent = new Agent({
  socketPath: SOCKET_PATH,
  controlPlane: createControlPlaneClient(apiUrl, token),
  getGitCredential: createCredentialGetter(apiUrl, token),
});
await agent.listen();
