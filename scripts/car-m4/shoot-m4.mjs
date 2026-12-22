#!/usr/bin/env node
/**
 * Screenshots of the M4 with the game's own car materials (src/car/model.ts), in Chrome (WebGPU; --webgl2 for
 * the fallback), through the car-look viewer in dev/carlook.
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/shoot-m4.mjs \
 *       [--car /assets/car/m4/strada-m4.glb] [--env studio|evening|game] [--views front34,rear34,side,wheel,cockpit,chase] \
 *       [--prefix m4-ingame] [--out docs/car] [--query "lights=1&brake=1"] [--webgl2] [--width 1600 --height 900]
 *
 * Starts its own Vite dev server on port 5194 (--strictPort, no file watching) and stops it, by process id,
 * when done. Prints one JSON object: { results, errors, warnings }. Each result carries what the game's binder
 * reported for the file: material names it did not know, badge and screen counts, the live display.
 */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5194;
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const car = opt('car', '/assets/car/m4/strada-m4.glb');
const env = opt('env', 'studio');
const views = opt('views', 'front34,rear34,side,wheel,cockpit').split(',').filter(Boolean);
const out = resolve(ROOT, opt('out', 'docs/car'));
const prefix = opt('prefix', 'm4-ingame');
const width = Number(opt('width', '1600'));
const height = Number(opt('height', '900'));
const webgl2 = flag('webgl2');
mkdirSync(out, { recursive: true });

/** what each view shows by default: lamps on, a believable instrument reading */
const VIEW_QUERY = {
  front34: 'lights=1&steer=14',
  rear34: 'lights=1',
  side: 'lights=1',
  wheel: 'steer=0',
  cockpit: 'lights=1&speed=86&gear=4&rev=0.56',
  chase: 'lights=1',
};

const vite = spawn(
  process.execPath,
  [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--config', resolve(ROOT, 'scripts/car-m4/vite.viewer.config.ts'), '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', '--bypass-lock'],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CARLOOK_WATCH: '0' } },
);
let viteLog = '';
vite.stdout.on('data', (d) => (viteLog += d));
vite.stderr.on('data', (d) => (viteLog += d));
const stopVite = () => {
  if (vite.exitCode === null && !vite.killed) vite.kill('SIGTERM');
};
process.on('exit', stopVite);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function waitForServer() {
  const started = Date.now();
  for (;;) {
    if (vite.exitCode !== null) throw new Error(`vite exited (${vite.exitCode}):\n${viteLog}`);
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/dev/carlook/index.html`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - started > 120_000) throw new Error(`vite did not start:\n${viteLog}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const results = [];
const errors = [];
const warnings = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    channel: 'chrome',
    headless: !flag('headed'),
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal'],
  });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  for (const view of views) {
    const page = await context.newPage();
    const pageErrors = [];
    page.on('console', (message) => {
      const text = message.text();
      if (message.type() === 'error') pageErrors.push(text);
      else if (message.type() === 'warning' && !/GPU stall|willReadFrequently/.test(text)) warnings.push(`${view}: ${text.slice(0, 400)}`);
    });
    page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`));
    const query = new URLSearchParams({ car, env, view });
    if (webgl2) query.set('renderer', 'webgl2');
    for (const pair of `${VIEW_QUERY[view] ?? ''}&${opt('query', '')}`.split('&').filter(Boolean)) {
      const [key, value] = pair.split('=');
      query.set(key, value ?? '1');
    }
    const url = `http://127.0.0.1:${PORT}/dev/carlook/index.html?${query}`;
    try {
      await page.goto(url, { waitUntil: 'load', timeout: 120_000 });
      await page.waitForFunction(() => window.__carlook && (window.__carlook.ready || window.__carlook.error), null, { timeout: 300_000 });
      const state = await page.evaluate(() => ({ error: window.__carlook.error, info: window.__carlook.info }));
      if (state.error) {
        errors.push(`${view}: ${state.error.split('\n')[0]}`);
      } else {
        await page.evaluate(() => document.body.classList.add('shot'));
        await page.waitForTimeout(500);
        const path = resolve(out, `${prefix}-${view}${webgl2 ? '-webgl2' : ''}.png`);
        await page.screenshot({ path, type: 'png', timeout: 180_000 });
        const { report, cover, ...info } = state.info;
        results.push({ view, path, url, info, unknown: report?.unknown, materials: report?.materials, liveDisplay: report?.liveDisplay, badges: report?.badges, screens: report?.screens,
          shadowCasters: report?.shadowCasters, meshes: report?.meshes, triangles: report?.triangles, tyreRadius: report?.tyreRadius, missingOptional: report?.missingOptional });
      }
    } catch (error) {
      errors.push(`${view}: ${String(error).split('\n')[0]}`);
    }
    for (const text of pageErrors) errors.push(`${view}: ${text.slice(0, 600)}`);
    await page.close();
  }
} catch (error) {
  errors.push(String(error));
} finally {
  if (browser) await browser.close();
  stopVite();
}
console.log(JSON.stringify({ results, errors, warnings: [...new Set(warnings)].slice(0, 40) }, null, 1));
process.exit(errors.length > 0 && results.length === 0 ? 1 : 0);
