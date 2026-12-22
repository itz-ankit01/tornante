/**
 * The e2e suite on a port and a bundle folder of your own, for agents working in this tree at the
 * same time. playwright.config.ts builds into test-results/e2e-dist and serves on 5173, reusing
 * whatever already answers there; two runs at once would share one server and one bundle.
 *
 *   STRADA_E2E_PORT=5183 npx playwright test -c tests/e2e/lane.config.ts
 *   STRADA_E2E_PORT=5183 npx playwright test -c tests/e2e/lane.config.ts look.spec.ts --project=webgpu
 *
 * Same specs, projects and browser settings as playwright.config.ts. The bundle goes to
 * test-results/e2e-dist-<port>/ and Playwright stops the server when the run ends.
 * --bypass-lock: Vite refuses a second build or preview of the same project otherwise.
 *
 * STRADA_E2E_SOURCE=<dir> builds the game from another copy of the source tree (a snapshot with
 * index.html, vite.config.ts, src/, public/, dev/look/ and node_modules), for when other agents
 * have the working tree half-edited. production.spec.ts always builds the working tree.
 */
import { defineConfig } from '@playwright/test';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import base from '../../playwright.config';

const PORT = Number(process.env.STRADA_E2E_PORT ?? '');
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error('lane.config.ts: set STRADA_E2E_PORT to the port assigned to you, for example STRADA_E2E_PORT=5183');
if (PORT === 4173) throw new Error("lane.config.ts: port 4173 is the owner's running game");

const ROOT: string = fileURLToPath(new URL('../..', import.meta.url));
const DIST = `${ROOT}test-results/e2e-dist-${PORT}`;
const SOURCE: string = typeof process.env.STRADA_E2E_SOURCE === 'string' && process.env.STRADA_E2E_SOURCE !== '' ? `"${process.env.STRADA_E2E_SOURCE}" ` : '';

export default defineConfig({
  ...base,
  testDir: '.',
  outputDir: `../../test-results/e2e-${PORT}`,
  // 127.0.0.1, not localhost: that name can also mean ::1, where somebody else's server may listen
  use: { ...base.use, baseURL: `http://127.0.0.1:${PORT}` },
  webServer: {
    command: `npx vite build ${SOURCE}--mode e2e --outDir "${DIST}" --emptyOutDir --logLevel warn --bypass-lock && npx vite preview --mode e2e --outDir "${DIST}" --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    cwd: ROOT,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
