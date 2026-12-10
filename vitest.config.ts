import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['evals/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    poolOptions: {
      forks: {
        maxForks: 2,
      },
    },
  },
});
