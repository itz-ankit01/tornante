/**
 * window.__strada and window.__stradaTest (with the look-harness hooks of dev/look/hooks.ts) exist
 * only in dev and test-mode builds: src/main.ts creates them behind DIAGNOSTICS_ENABLED. This
 * spec builds the production bundle and checks that none of it survives, and builds the test-mode
 * bundle as a control (the same search must find every name there).
 *
 * The builds go through Vite's JavaScript API with `copyPublicDir: false`, so only the code is
 * written (no 100 MB copy of public/), into a folder of their own that is removed afterwards.
 */
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/** names that only exist behind the DIAGNOSTICS_ENABLED gate */
const HOOK_NAMES = ['__stradaTest', '__strada', 'placeCar', 'setFreeCamera', 'setSimulationPaused', 'roadsideAnchors', 'frameStats', 'look-free-camera', 'soundLevels', 'getFloatTimeDomainData'];

function build(mode: string, outDir: string): void {
  const script = `
    import { build } from 'vite';
    await build({ mode: ${JSON.stringify(mode)}, logLevel: 'error', build: { outDir: ${JSON.stringify(outDir)}, emptyOutDir: true, copyPublicDir: false, sourcemap: false } });
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe', timeout: 4 * 60_000 });
}

function scripts(dir: string): { name: string; code: string }[] {
  const out: { name: string; code: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }) as { name: string; isDirectory(): boolean }[]) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...scripts(file));
    else if (/\.(js|mjs|html)$/.test(entry.name)) out.push({ name: file, code: readFileSync(file, 'utf8') });
  }
  return out;
}

test('a production build carries no diagnostics and no test hooks', ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'webgpu', 'a build check: one project is enough');
  test.setTimeout(10 * 60_000);
  const root = `test-results/production-check-${process.pid}`;
  try {
    build('production', `${root}/production`);
    build('e2e', `${root}/e2e`);

    const production = scripts(`${root}/production`);
    expect(production.some((file) => file.name.endsWith('.js')), 'the production build wrote a script').toBe(true);
    for (const file of production) {
      for (const name of HOOK_NAMES) expect(file.code.includes(name), `"${name}" in ${file.name}`).toBe(false);
    }

    // control: the same search finds every name in the test-mode bundle
    const testMode = scripts(`${root}/e2e`).map((file) => file.code).join('\n');
    for (const name of HOOK_NAMES) expect(testMode.includes(name), `"${name}" in the test-mode bundle`).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
