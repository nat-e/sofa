import {build} from 'esbuild';

/** Bundles what runs in a workspace's pod into files that need no packages, for `/opt/sofa`. */
await build({
  entryPoints: {
    boot: 'src/bin/boot.ts',
    'sofa-agent': 'src/bin/sofa-agent.ts',
    'pi-bridge/index': 'src/bin/pi-bridge.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node26',
  format: 'esm',
});
