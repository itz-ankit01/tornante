// Capture the coupe viewer in Chrome (WebGPU; --webgl2 for the fallback).
//   PATH="$PWD/tools/node/bin:$PATH" node dev/car3/shoot.mjs [--views chase,rear34] [--out docs/car] [--prefix coupe-three] [--ssaa 2] [--no-ao]
// Starts its own Vite dev server on port 5181 (--strictPort) and stops it when done.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5181;
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);
const views = opt('views', 'chase,rear34').split(',');
const out = resolve(ROOT, opt('out', 'docs/car'));
const prefix = opt('prefix', 'coupe-three');
const ssaa = opt('ssaa', '2');
mkdirSync(out, { recursive: true });

const vite = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--config', resolve(ROOT, 'dev/car3/vite.config.mjs'), '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', '--bypass-lock'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let viteLog = '';
vite.stdout.on('data', (d) => (viteLog += d));
vite.stderr.on('data', (d) => (viteLog += d));
const stop = () => {
  if (!vite.killed) vite.kill('SIGTERM');
};
process.on('exit', stop);

async function waitForServer() {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/dev/car3/index.html`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    if (vite.exitCode !== null) throw new Error(`vite exited (${vite.exitCode}):\n${viteLog}`);
    if (Date.now() - t0 > 60000) throw new Error(`vite did not start:\n${viteLog}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const results = [];
const errors = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    channel: 'chrome',
    headless: !flag('headed'),
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  for (const view of views) {
    const q = new URLSearchParams({ view, ssaa });
    if (flag('webgl2')) q.set('renderer', 'webgl2');
    if (flag('no-ao')) q.set('ao', '0');
    const exposure = opt('exposure', '');
    if (exposure) q.set('exposure', exposure);
    const sunI = opt('sun', '');
    if (sunI) q.set('sun', sunI);
    for (const kv of opt('query', '').split('&').filter(Boolean)) q.set(kv.split('=')[0], kv.split('=')[1] ?? '1');
    await page.goto(`http://127.0.0.1:${PORT}/dev/car3/index.html?${q}`);
    await page.waitForFunction(() => window.__ready === true || typeof window.__error === 'string', null, { timeout: 180000 });
    const err = await page.evaluate(() => window.__error ?? null);
    if (err) {
      errors.push(`${view}: ${err}`);
      continue;
    }
    await page.evaluate(() => document.body.classList.add('shot'));
    await page.waitForTimeout(400);
    const info = await page.evaluate(() => window.__info);
    const path = resolve(out, `${prefix}-${view}${flag('webgl2') ? '-webgl2' : ''}.png`);
    await page.screenshot({ path, timeout: 180000 });
    results.push({ view, path, info });
  }
} catch (e) {
  errors.push(String(e));
} finally {
  if (browser) await browser.close();
  stop();
}
console.log(JSON.stringify({ results, errors }, null, 1));
process.exit(errors.length && !results.length ? 1 : 0);
