import {mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {z} from 'zod';

/** The bundled Pi extension, in the image. */
const PI_BRIDGE_PATH = '/opt/sofa/pi-bridge/index.js';

/** The name of the project's tools among Pi's MCP servers. */
const MCP_SERVER_NAME = 'sofa';

/** The part of the image's `packages.json` that Pi's settings need. */
const BakedPackagesSchema = z.object({
  packages: z.array(z.string()),
  /** The packages, without their versions, that subagents load without. */
  uiOnlyPackages: z.array(z.string()),
});

/** The settings of a Pi whose user has not chosen others. */
const DEFAULT_SETTINGS = {defaultThinkingLevel: 'high'};

const JsonObjectSchema = z.record(z.string(), z.unknown());

interface PiSetupOptions {
  home: string;
  /** The folder of the image with Pi's packages and their list, `packages.json`. */
  bakedPiPath: string;
  /** The URL of the MCP server to give Pi, or null for none, which is the default. */
  mcpUrl?: string | null;
  /** The settings of the user for Pi. None by default. */
  settings?: Record<string, unknown>;
}

/**
 * Makes Pi load `pi-bridge`, the packages of the image and the tools at `mcpUrl`, and replaces its
 * settings by those of the user, over Sofa's own. Also removes the agents that `pi-bridge` wrote, as their
 * skills may be gone.
 */
export function setUpPi({home, bakedPiPath, mcpUrl = null, settings = {}}: PiSetupOptions): void {
  linkPiBridge(home);
  rmSync(join(home, '.pi/agent/agents'), {recursive: true, force: true});
  wireMcpConfig(home, mcpUrl);
  wireBakedPiRuntime(home, bakedPiPath, settings);
}

/** Makes Pi load `pi-bridge`. */
function linkPiBridge(home: string): void {
  replaceWithLink(join(home, '.pi/agent/extensions/sofa-bridge.js'), PI_BRIDGE_PATH);
}

/**
 * Makes Pi use the MCP server at `mcpUrl` for the project's tools, or none if it is null. Leaves the
 * other servers alone. Only logs an error, as Pi works without.
 */
function wireMcpConfig(home: string, mcpUrl: string | null): void {
  const path = join(home, '.pi/agent/mcp.json');
  try {
    updateJson(path, config => {
      const {[MCP_SERVER_NAME]: previous, ...others} = JsonObjectSchema.parse(
        config.mcpServers ?? {},
      );
      if (mcpUrl !== null) {
        return {...config, mcpServers: {...others, [MCP_SERVER_NAME]: {url: mcpUrl}}};
      }
      return previous === undefined ? config : {...config, mcpServers: others};
    });
  } catch (error) {
    console.error("Could not set up Pi's tools", error);
  }
}

/**
 * Makes Pi use the packages of the image, in place of those of an earlier image, and the user's settings.
 * Only logs an error, as Pi works without.
 */
function wireBakedPiRuntime(
  home: string,
  bakedPath: string,
  userSettings: Record<string, unknown>,
): void {
  const agentPath = join(home, '.pi/agent');
  try {
    const {packages, uiOnlyPackages} = BakedPackagesSchema.parse(
      readJson(join(bakedPath, 'packages.json')),
    );
    const isUiOnly = (source: string) =>
      uiOnlyPackages.some(name => source === name || source.startsWith(`${name}@`));
    replaceWithLink(join(agentPath, 'npm'), join(bakedPath, 'npm'));

    writeJson(join(agentPath, 'settings.json'), {...DEFAULT_SETTINGS, ...userSettings, packages});
    updateJson(join(agentPath, 'subagents.json'), settings => {
      const excluded = z.array(z.string()).catch([]).parse(settings.excludedExtensionPackages);
      return {
        ...settings,
        // They must match the sources in `packages` exactly
        excludedExtensionPackages: [
          ...excluded.filter(source => !isUiOnly(source)),
          ...packages.filter(source => isUiOnly(source)),
        ],
      };
    });
  } catch (error) {
    console.error("Could not set up Pi's packages", error);
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Changes the object in a JSON file, which is empty if there is no file. Returning it changes nothing. */
function updateJson(
  path: string,
  change: (value: Record<string, unknown>) => Record<string, unknown>,
): void {
  let value: Record<string, unknown> = {};
  try {
    value = JsonObjectSchema.parse(readJson(path));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
  const changed = change(value);
  if (changed !== value) {
    writeJson(path, changed);
  }
}

function writeJson(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Creates a link, in place of what is at its path. */
function replaceWithLink(path: string, target: string): void {
  mkdirSync(dirname(path), {recursive: true});
  rmSync(path, {recursive: true, force: true});
  symlinkSync(target, path);
}
