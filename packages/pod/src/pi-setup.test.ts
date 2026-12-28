import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {setUpPi} from './pi-setup.ts';

const MCP_URL = 'http://127.0.0.1:4000/mcp';
/** The packages of the image. */
const PACKAGES = [
  'npm:@gotgenes/pi-subagents@26.0.2',
  'npm:pi-tidy@0.13.1',
  'npm:@plannotator/pi-extension@0.29.27',
  '/opt/pi/pi-extensions/packages/pi-usage',
];

let directory: string;
let home: string;
let agent: string;
let bakedPiPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-pi-'));
  home = join(directory, 'home');
  agent = join(home, '.pi/agent');
  mkdirSync(agent, {recursive: true});
  bakedPiPath = join(directory, 'pi');
  mkdirSync(join(bakedPiPath, 'npm'), {recursive: true});
  writeFileSync(join(bakedPiPath, 'npm/package.json'), '{}');
  writeFileSync(
    join(bakedPiPath, 'packages.json'),
    JSON.stringify({
      piVersion: '1.11.0',
      piExtensionsSha: 'a',
      packages: PACKAGES,
      uiOnlyPackages: ['npm:pi-tidy', 'npm:@plannotator/pi-extension'],
    }),
  );
  vi.spyOn(console, 'error').mockReturnValue();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, {recursive: true});
});

function read(name: string): unknown {
  return JSON.parse(readFileSync(join(agent, name), 'utf8'));
}

it('makes Pi load the extension of Sofa', () => {
  setUpPi({home, bakedPiPath});

  expect(readlinkSync(join(agent, 'extensions/sofa-bridge.js'))).toBe(
    '/opt/sofa/pi-bridge/index.js',
  );
});

it('removes the agents of the last start, but not those of a repo', () => {
  const repoAgent = join(directory, 'repos/app/.pi/agents/reviewer.md');
  for (const path of [join(agent, 'agents/implementer.md'), repoAgent]) {
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, 'Build it');
  }

  setUpPi({home, bakedPiPath});

  expect(existsSync(join(agent, 'agents'))).toBe(false);
  expect(existsSync(repoAgent)).toBe(true);
});

describe("the project's tools", () => {
  it("gives Pi the project's tools, next to the user's", () => {
    writeFileSync(
      join(agent, 'mcp.json'),
      '{"a": 1, "mcpServers": {"other": {"url": "x"}, "sofa": {"url": "old"}}}',
    );

    setUpPi({home, bakedPiPath, mcpUrl: MCP_URL});

    expect(read('mcp.json')).toEqual({
      a: 1,
      mcpServers: {other: {url: 'x'}, sofa: {url: MCP_URL}},
    });
  });

  it('gives Pi the tools in a home without its folder', () => {
    rmSync(agent, {recursive: true});
    setUpPi({home, bakedPiPath, mcpUrl: MCP_URL});
    expect(read('mcp.json')).toEqual({mcpServers: {sofa: {url: MCP_URL}}});
  });

  it('takes the tools away once the project has none, and only them', () => {
    setUpPi({home, bakedPiPath, mcpUrl: MCP_URL});
    const path = join(agent, 'mcp.json');
    writeFileSync(path, '{"mcpServers": {"other": {"url": "x"}, "sofa": {"url": "old"}}}');

    setUpPi({home, bakedPiPath, mcpUrl: null});

    expect(read('mcp.json')).toEqual({mcpServers: {other: {url: 'x'}}});
  });

  it('leaves the config alone without tools', () => {
    setUpPi({home, bakedPiPath});
    const path = join(agent, 'mcp.json');
    expect(existsSync(path)).toBe(false);

    for (const config of ['{"mcpServers":{"other":{}}}', '{}']) {
      writeFileSync(path, config);
      setUpPi({home, bakedPiPath, mcpUrl: null});
      expect(readFileSync(path, 'utf8')).toBe(config);
    }
  });

  it.each([null, MCP_URL])('keeps a config that is not valid, with the tools %s', mcpUrl => {
    setUpPi({home, bakedPiPath});
    const path = join(agent, 'mcp.json');
    writeFileSync(path, '{"mcpServers": ');

    setUpPi({home, bakedPiPath, mcpUrl});

    expect(readFileSync(path, 'utf8')).toBe('{"mcpServers": ');
    expect(console.error).toHaveBeenCalledOnce();
  });
});

describe('the packages of Pi', () => {
  it('sets up a home without settings', () => {
    setUpPi({home, bakedPiPath});

    expect(readlinkSync(join(agent, 'npm'))).toBe(join(bakedPiPath, 'npm'));
    expect(read('settings.json')).toEqual({defaultThinkingLevel: 'high', packages: PACKAGES});
    expect(read('subagents.json')).toEqual({
      excludedExtensionPackages: ['npm:pi-tidy@0.13.1', 'npm:@plannotator/pi-extension@0.29.27'],
    });
  });

  it('replaces the settings by those of the user, except for the packages', () => {
    writeFileSync(join(agent, 'settings.json'), '{"theme": "light"}');
    const settings = {defaultThinkingLevel: 'low', enabledModels: ['a/b'], packages: ['npm:other']};

    setUpPi({home, bakedPiPath, settings});

    expect(read('settings.json')).toEqual({...settings, packages: PACKAGES});
  });

  it('replaces the packages of an earlier image, and keeps the other settings of subagents', () => {
    mkdirSync(join(agent, 'npm/node_modules'), {recursive: true});
    writeFileSync(
      join(agent, 'subagents.json'),
      '{"other": 1, "excludedExtensionPackages": ["npm:pi-tidy", "npm:pi-tidy@0.1.0", "npm:pi-tidy-2"]}',
    );

    setUpPi({home, bakedPiPath});
    setUpPi({home, bakedPiPath});

    expect(readlinkSync(join(agent, 'npm'))).toBe(join(bakedPiPath, 'npm'));
    // The link was replaced, and not what it leads to
    expect(existsSync(join(bakedPiPath, 'npm/package.json'))).toBe(true);
    expect(read('subagents.json')).toEqual({
      other: 1,
      excludedExtensionPackages: [
        'npm:pi-tidy-2',
        'npm:pi-tidy@0.13.1',
        'npm:@plannotator/pi-extension@0.29.27',
      ],
    });
  });

  it('changes nothing without the packages of the image', () => {
    rmSync(join(bakedPiPath, 'packages.json'));

    setUpPi({home, bakedPiPath});

    expect(existsSync(join(agent, 'npm'))).toBe(false);
    expect(existsSync(join(agent, 'settings.json'))).toBe(false);
  });

  it('keeps settings of subagents that are not valid JSON', () => {
    writeFileSync(join(agent, 'subagents.json'), '{"a": ');

    setUpPi({home, bakedPiPath});

    expect(readFileSync(join(agent, 'subagents.json'), 'utf8')).toBe('{"a": ');
    expect(console.error).toHaveBeenCalledOnce();
  });
});
