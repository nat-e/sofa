import {setTimeout as sleep} from 'node:timers/promises';
import {build} from 'esbuild';
import {z} from 'zod';
import zodManifest from 'zod/package.json' with {type: 'json'};
import manifest from '../package.json' with {type: 'json'};

/** The page size to list custom providers and versions with, the largest that Metorial allows. */
const PAGE_SIZE = 100;

const CustomProviderSchema = z.object({
  id: z.string(),
  /** The provider that agents see, or null until its first version is there. */
  provider: z.object({slug: z.string()}).nullish(),
});

const VersionSchema = z.object({
  index: z.number(),
  status: z.enum(['queued', 'deploying', 'deployment_succeeded', 'deployment_failed']),
  deployment: z.object({id: z.string()}).nullish(),
});
type Version = z.infer<typeof VersionSchema>;

/** A custom provider of Metorial that runs a function. */
export interface FunctionProvider {
  /** Its slug, which the names of its tools start with. Metorial makes it from the name. */
  slug: string;
  description: string;
  /** The path of the module whose default export is its MCP server. */
  entryPoint: string;
}

interface PublishOptions {
  /** A secret API key of the Metorial instance. */
  apiKey: string;
  apiUrl?: string;
  /** The time between two looks at the deployment. */
  pollMs?: number;
  /** The time that the deployment can take. */
  timeoutMs?: number;
}

/**
 * Publishes the current version of a custom provider, which it creates the first time. Returns the number
 * of the version once agents get its tools.
 *
 * @throws {Error} If Metorial refuses it, does not deploy it, or gives it another slug.
 */
export async function publishProvider(
  {slug, description, entryPoint}: FunctionProvider,
  {
    apiKey,
    apiUrl = 'https://api.metorial.com',
    pollMs = 3_000,
    timeoutMs = 15 * 60_000,
  }: PublishOptions,
): Promise<number> {
  /** Sends a request to Metorial, and returns the answer that `schema` describes. */
  async function request<Schema extends z.ZodType>(
    schema: Schema,
    method: 'GET' | 'POST',
    path: string,
    body?: object,
  ): Promise<z.infer<Schema>> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {'authorization': `Bearer ${apiKey}`, 'content-type': 'application/json'},
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Metorial answered ${method} ${path} with HTTP ${response.status}: ${text}`);
    }
    return schema.parse(JSON.parse(text));
  }

  const from = {
    type: 'function',
    runtime: {identifier: 'nodejs', version: '24.x'},
    env: {},
    files: await bundle(entryPoint),
  };
  const {items: customProviders} = await request(
    z.object({items: z.array(CustomProviderSchema)}),
    'GET',
    `/custom-providers?status=active&type=function&limit=${PAGE_SIZE}`,
  );
  const existing = customProviders.find(({provider}) => provider?.slug === slug);
  const {id} =
    existing ??
    (await request(CustomProviderSchema, 'POST', '/custom-providers', {
      name: slug,
      description,
      from,
    }));
  const {index} = existing
    ? await request(VersionSchema, 'POST', '/custom-provider-versions', {
        custom_provider_id: id,
        from,
      })
    : // Metorial creates it with its first version
      {index: 1};

  const query = new URLSearchParams({custom_provider_id: id, order: 'desc', limit: `${PAGE_SIZE}`});
  const deadline = Date.now() + timeoutMs;
  let version: Version | undefined;
  while (version?.status !== 'deployment_succeeded') {
    if (version?.status === 'deployment_failed') {
      const path = `/custom-provider-deployments/${version.deployment?.id}/logs`;
      const logs = await request(z.unknown(), 'GET', path);
      throw new Error(`Metorial could not deploy version ${index}: ${JSON.stringify(logs)}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Metorial has not deployed ${slug} in time. Look at it in its dashboard`);
    }
    await sleep(pollMs);
    const {items} = await request(
      z.object({items: z.array(VersionSchema)}),
      'GET',
      `/custom-provider-versions?${query}`,
    );
    version = items.find(item => item.index === index);
  }

  const {provider} = await request(CustomProviderSchema, 'GET', `/custom-providers/${id}`);
  if (provider?.slug !== slug) {
    // `sofa-api` would not know the names of its tools
    throw new Error(`Metorial gave the slug ${provider?.slug} to the provider, instead of ${slug}`);
  }
  return index;
}

/** Returns the files of a function: a module, and the packages that Metorial installs for it. */
export async function bundle(
  entryPoint: string,
): Promise<Array<{filename: string; content: string}>> {
  const dependencies = {
    '@metorial/mcp-server': manifest.dependencies['@metorial/mcp-server'],
    'zod': zodManifest.version,
  };
  const {outputFiles} = await build({
    entryPoints: [entryPoint],
    write: false,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: Object.keys(dependencies),
  });
  const packageJson = {
    name: 'sofa-tools',
    version: '1.0.0',
    private: true,
    type: 'module',
    main: 'index.js',
    dependencies,
  };
  return [
    {filename: 'package.json', content: JSON.stringify(packageJson)},
    {filename: 'index.js', content: outputFiles[0]?.text ?? ''},
  ];
}
