import { defineConfig } from 'vitest/config';

// Live probes only: they reach production and this machine's role custody,
// so they never run under the default config or in CI.
export default defineConfig({
  test: {
    include: ['scripts/*.live.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
