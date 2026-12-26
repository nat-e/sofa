/**
 * @fileoverview Publishes the tools of Sofa to Metorial, after a change of their definition. Needs a
 * secret API key of the Metorial instance in `METORIAL_API_KEY`.
 */

import {fileURLToPath} from 'node:url';
import {WORKSPACE_TOOLS_PROVIDER} from '@sofa/contract';
import {publishProvider} from '../publish-provider.ts';

const {METORIAL_API_KEY: apiKey} = process.env;
if (!apiKey) {
  throw new Error('METORIAL_API_KEY is missing');
}

const version = await publishProvider(
  {
    slug: WORKSPACE_TOOLS_PROVIDER,
    description: "Follow and start work in the project of Sofa's workspace that calls them",
    entryPoint: fileURLToPath(new URL('../workspace-tools-server.ts', import.meta.url)),
  },
  {apiKey},
);
console.log(`Published version ${version} of ${WORKSPACE_TOOLS_PROVIDER}`);
