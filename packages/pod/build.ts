/** @fileoverview Bundles what runs in a workspace's pod into files that need no packages. */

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
    'pi-bridge/index': 'src/bin/pi-bridge.ts',
  },
});

// Commands, which their first line makes executable
await build({
  ...OPTIONS,
  entryPoints: ['src/bin/sofa-git-credential.ts', 'src/bin/sofa-gh.ts'],
  outExtension: {'.js': '.mjs'},
});
