import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    css: {
      modules: {
        classNameStrategy: 'non-scoped',
      },
    },
  },
});
