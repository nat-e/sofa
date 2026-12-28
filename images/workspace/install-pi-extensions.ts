/**
 * @fileoverview Installs the extensions of a commit of nat-e/pi-extensions in the workspace's image,
 * and lists all of Pi's packages in /opt/pi/packages.json, for `boot.ts` and people.
 * Usage: node install-pi-extensions.ts <commit>
 */

import {execFileSync} from 'node:child_process';
import {globSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

const PI_PATH = '/opt/pi';
const EXTENSIONS_PATH = join(PI_PATH, 'pi-extensions');
/** The folders of the repository and its packages that Pi has no use for. */
const UNUSED_FOLDERS = ['docs', 'evals', 'tests'];
/**
 * The package that lists the skills of MCP servers in Pi. `metorial-skills.ts` already does that for those
 * of the project, so Pi would list each skill twice.
 */
const EXCLUDED_PACKAGE = 'packages/pi-mcp-skills';

const [, , sha = ''] = process.argv;
if (!/^[0-9a-f]{40}$/.test(sha)) {
  throw new Error(
    'Set the build argument PI_EXTENSIONS_SHA to a full commit of nat-e/pi-extensions',
  );
}

// Without a token, so that the public image can never have something private
const url = `https://github.com/nat-e/pi-extensions/archive/${sha}.tar.gz`;
const archive = '/tmp/pi-extensions.tar.gz';
run('curl', ['-fsSL', '--retry', '3', '--output', archive, url]);
mkdirSync(EXTENSIONS_PATH);
run('tar', ['-xzf', archive, '--strip-components=1', '--directory', EXTENSIONS_PATH]);
rmSync(archive);
rmSync(join(EXTENSIONS_PATH, EXCLUDED_PACKAGE), {recursive: true, force: true});
for (const folder of UNUSED_FOLDERS) {
  for (const path of [folder, ...globSync(`packages/*/${folder}`, {cwd: EXTENSIONS_PATH})]) {
    rmSync(join(EXTENSIONS_PATH, path), {recursive: true, force: true});
  }
}

const extensionPaths: string[] = [];
for (const manifestPath of globSync(`${EXTENSIONS_PATH}/packages/*/package.json`).sort()) {
  const manifest = readJsonObject(manifestPath);
  if (!manifest.pi) {
    continue;
  }
  const path = dirname(manifestPath);
  extensionPaths.push(path);
  if (isObject(manifest.dependencies) && Object.keys(manifest.dependencies).length > 0) {
    // As Pi installs packages: it has the peer dependencies itself
    run('npm', ['install', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund'], path);
  }
}
if (extensionPaths.length === 0) {
  throw new Error(`Commit ${sha} of nat-e/pi-extensions has no extensions`);
}

const {piVersion, npmPackages, uiOnlyPackages} = readJsonObject(join(PI_PATH, 'pi.json'));
if (
  typeof piVersion !== 'string' ||
  !isStringArray(npmPackages) ||
  !isStringArray(uiOnlyPackages)
) {
  throw new Error('Invalid pi.json');
}
const packages = {
  piVersion,
  piExtensionsSha: sha,
  packages: [...npmPackages, ...extensionPaths],
  uiOnlyPackages,
};
writeFileSync(join(PI_PATH, 'packages.json'), `${JSON.stringify(packages, null, 2)}\n`);

function run(command: string, args: string[], cwd?: string): void {
  execFileSync(command, args, {cwd, stdio: 'inherit'});
}

function readJsonObject(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isObject(value)) {
    throw new Error(`${path} has no JSON object`);
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}
