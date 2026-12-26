/**
 * @fileoverview Bundles what runs in a workspace's pod into files that need no packages,
 * except for that of Pi in its extension.
 */

import {type BuildOptions, build} from 'esbuild';

const OPTIONS: BuildOptions = {
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node26',
  format: 'esm',
};

await build({
  ...OPTIONS,
  entryPoints: {
    'init-workspace': 'src/bin/init-workspace.ts',
    'prepare': 'src/bin/prepare.ts',
    'boot': 'src/bin/boot.ts',
    'sofa-agent': 'src/bin/sofa-agent.ts',
  },
});

// Pi gives its own package to the extensions it loads. Any other one would make each Pi start slower
const {metafile} = await build({
  ...OPTIONS,
  entryPoints: {'pi-bridge/index': 'src/bin/pi-bridge.ts'},
  external: ['@earendil-works/pi-coding-agent'],
  metafile: true,
});
const bundledPackages = Object.keys(metafile.inputs).filter(path => path.includes('node_modules/'));
if (bundledPackages.length > 0) {
  throw new Error(`pi-bridge must not bundle packages: ${bundledPackages.join(', ')}`);
}

// Commands, which their first line makes executable
await build({
  ...OPTIONS,
  entryPoints: ['src/bin/sofa-git-credential.ts', 'src/bin/sofa-gh.ts'],
  outExtension: {'.js': '.mjs'},
});
