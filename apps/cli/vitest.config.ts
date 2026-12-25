import {defineConfig} from 'vitest/config';

export default defineConfig({
  // `bun build` sets it in the binary, see package.json
  define: {SOFA_CLI_VERSION: '"0.1.0"'},
});
