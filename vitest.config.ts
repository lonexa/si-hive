import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/**/__tests__/**/*.test.ts', 'packages/**/__tests__/**/*.test.ts', 'scripts/__tests__/**/*.test.mjs'],
    environment: 'node',
    // Fail fast with one clear line if better-sqlite3's native binding won't load.
    globalSetup: ['./scripts/check-sqlite.mjs'],
    // Each test file gets an isolated HIVE_HOME (see test-utils/hive-home.ts).
    pool: 'forks',
    testTimeout: 20000,
  },
});
