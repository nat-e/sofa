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
for (const folder of UNUSED_FOLDERS) {
  for (const path of [folder, ...globSync(`packages/*/${folder}`, {cwd: EXTENSIONS_PATH})]) {
    rmSync(join(EXTENSIONS_PATH, path), {recursive: true, force: true});
  }
}

const extensionPaths: string[] = [];
for (const manifestPath of globSync(`${EXTENSIONS_PATH}/packages/*/package.json`).sort()) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest.pi) {
    continue;
  }
  const path = dirname(manifestPath);
  extensionPaths.push(path);
  if (Object.keys(manifest.dependencies ?? {}).length > 0) {
    // As Pi installs packages: it has the peer dependencies itself
    run('npm', ['install', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund'], path);
  }
}
if (extensionPaths.length === 0) {
  throw new Error(`Commit ${sha} of nat-e/pi-extensions has no extensions`);
}

const {piVersion, npmPackages} = JSON.parse(readFileSync(join(PI_PATH, 'pi.json'), 'utf8'));
const packages = {piVersion, piExtensionsSha: sha, packages: [...npmPackages, ...extensionPaths]};
writeFileSync(join(PI_PATH, 'packages.json'), `${JSON.stringify(packages, null, 2)}\n`);

function run(command: string, args: string[], cwd?: string): void {
  execFileSync(command, args, {cwd, stdio: 'inherit'});
}
