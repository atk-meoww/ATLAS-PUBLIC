import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      '@atlas/ai-sdk': path.resolve(__dirname, '../../packages/ai-sdk/src/index.ts'),
      '@atlas/api-client': path.resolve(__dirname, '../../packages/api-client/src/index.ts'),
      '@atlas/contracts': path.resolve(__dirname, '../../packages/contracts/src/index.ts'),
      '@atlas/database': path.resolve(__dirname, '../../packages/database/src/index.ts'),
      '@atlas/logger': path.resolve(__dirname, '../../packages/logger/src/index.ts'),
      '@atlas/shared-types': path.resolve(__dirname, '../../packages/shared-types/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    fileParallelism: false,
    globalSetup: ['./global-setup.ts'],
    include: ['./**/*.integration.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
