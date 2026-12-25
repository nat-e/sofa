import {defineConfig} from 'vitest/config';
import manifest from './package.json' with {type: 'json'};

export default defineConfig({
  // `bun build` sets it in the binary, see package.json
  define: {SOFA_CLI_VERSION: JSON.stringify(manifest.version)},
  test: {setupFiles: './vitest.setup.ts'},
});
