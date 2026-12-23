/**
 * Runs the roadside lane's offline tools with Vite's module resolution (they import src/ directly):
 *
 *   npx vitest run --config dev/roadside/tools/vitest.config.ts site     # survey the roadside for building plots
 */
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));

export default defineConfig({
  root,
  test: {
    include: ['dev/roadside/tools/*.tool.ts'],
    environment: 'node',
    testTimeout: 900_000,
  },
});
