/**
 * End-to-end tests in Google Chrome (spec: "Integration → Tests"): one project on WebGPU and one
 * forcing the WebGL2 fallback (`?renderer=webgl2`). The tests drive the real game through the
 * keyboard and read `window.__strada`, which only dev builds and `--mode e2e` builds expose.
 *
 * The web server is a production bundle built in e2e mode and served by `vite preview`: it is
 * what ships (minified, one chunk) and, unlike the dev server, never hot-reloads the page when
 * other files in the repo change mid-test. A dev server already running on the port (`npm run
 * dev`) is reused instead.
 *
 *   npm run e2e                       # both projects
 *   npx playwright test --project=webgpu
 *   STRADA_PERF=1 npx playwright test tests/e2e/perf.spec.ts --project=webgpu   # docs/perf.md numbers
 *
 * GPU-heavy: one worker, one page at a time. Shader compilation of a cold browser profile takes
 * seconds on WebGPU and up to a minute on WebGL2, hence the long timeouts.
 */
import { defineConfig } from '@playwright/test';

const PORT = 5173;
/** e2e-mode production build (gitignored with the rest of test-results/) */
const E2E_DIST = 'test-results/e2e-dist';

/** WebGPU in new headless Chrome on macOS (Metal adapter); harmless for the WebGL2 project. */
const CHROME_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'];

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 8 * 60_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  outputDir: 'test-results/e2e',
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: 'chrome',
    headless: true,
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    launchOptions: { args: CHROME_ARGS },
    actionTimeout: 30_000,
    navigationTimeout: 120_000,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    { name: 'webgpu' },
    { name: 'webgl2' },
  ],
  webServer: {
    command: `npx vite build --mode e2e --outDir ${E2E_DIST} --logLevel warn && npx vite preview --mode e2e --outDir ${E2E_DIST} --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: true,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
