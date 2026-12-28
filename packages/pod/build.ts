/** @fileoverview Bundles what runs in a workspace's pod into files that need no packages. */

import {type BuildOptions, build} from 'esbuild';

const OPTIONS: BuildOptions = {
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node26',
  format: 'esm',
};

const {metafile} = await build({
  ...OPTIONS,
  metafile: true,
  entryPoints: {
    'init-workspace': 'src/bin/init-workspace.ts',
    'prepare': 'src/bin/prepare.ts',
    'boot': 'src/bin/boot.ts',
    'sofa-agent': 'src/bin/sofa-agent.ts',
    'pi-bridge/index': 'src/bin/pi-bridge.ts',
  },
});
// They would make each Pi start slower
const bridgeInputs = Object.keys(metafile.outputs['dist/pi-bridge/index.js']?.inputs ?? {});
const bundledPackages = bridgeInputs.filter(path => path.includes('node_modules/'));
if (bridgeInputs.length === 0 || bundledPackages.length > 0) {
  throw new Error(`pi-bridge must not bundle packages: ${bundledPackages.join(', ')}`);
}

// Commands, which their first line makes executable
await build({
  ...OPTIONS,
  entryPoints: ['src/bin/sofa-git-credential.ts', 'src/bin/sofa-gh.ts'],
  outExtension: {'.js': '.mjs'},
});
