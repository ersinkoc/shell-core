import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // Real processes, file watchers and timeouts: node:test ran these without a per-test limit.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Each file runs in its own child process (some tests spawn shells and change env).
    pool: 'forks',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'text', 'html'],
      // Enforced by `npm run test:coverage`; at or above the 1.x c8 thresholds.
      thresholds: {
        lines: 80,
        functions: 85,
        branches: 75,
        statements: 80,
      },
    },
  },
});
