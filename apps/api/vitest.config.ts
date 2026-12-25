import {defineConfig} from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/create-database.ts',
    setupFiles: './test/empty-tables.ts',
    // The test files share the database
    fileParallelism: false,
    // Jobs start within a second or two
    testTimeout: 30_000,
    expect: {poll: {timeout: 15_000}},
  },
});
