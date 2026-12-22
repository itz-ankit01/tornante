/**
 * Runs the route lane's offline tools with Vite's module resolution (they import src/ directly):
 *
 *   npx vitest run --config dev/route/tools/vitest.config.ts design     # lay the road out again
 *   npx vitest run --config dev/route/tools/vitest.config.ts map        # draw the map only
 */
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));

export default defineConfig({
  root,
  test: {
    include: ['dev/route/tools/*.tool.ts'],
    environment: 'node',
    testTimeout: 600_000,
  },
});
