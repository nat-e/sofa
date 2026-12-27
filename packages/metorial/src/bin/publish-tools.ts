/**
 * @fileoverview Publishes the tools of Sofa to Metorial, after a change of their definition. Needs a
 * secret API key of the Metorial instance in `METORIAL_API_KEY`.
 */

import {fileURLToPath} from 'node:url';
import {PHONE_TOOLS_PROVIDER, WORKSPACE_TOOLS_PROVIDER} from '@sofa/contract';
import {publishProvider} from '../publish-provider.ts';

const {METORIAL_API_KEY: apiKey} = process.env;
if (!apiKey) {
  throw new Error('METORIAL_API_KEY is missing');
}

const PROVIDERS = [
  {
    slug: WORKSPACE_TOOLS_PROVIDER,
    description: "Follow and start work in the project of Sofa's workspace that calls them",
    entryPoint: fileURLToPath(new URL('../workspace-tools-server.ts', import.meta.url)),
  },
  {
    slug: PHONE_TOOLS_PROVIDER,
    description: 'Test mobile apps on iPhones and Android phones, from a workspace of Sofa',
    entryPoint: fileURLToPath(new URL('../phone-tools-server.ts', import.meta.url)),
  },
];

for (const provider of PROVIDERS) {
  const version = await publishProvider(provider, {apiKey});
  console.log(`Published version ${version} of ${provider.slug}`);
}
