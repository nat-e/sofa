import {Agent, createReporter} from '../agent.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';

const agent = new Agent({
  socketPath: SOCKET_PATH,
  sendReport: createReporter(
    requiredVariable('SOFA_API_INTERNAL_URL'),
    requiredVariable('SOFA_WORKSPACE_TOKEN'),
  ),
});
await agent.listen();
