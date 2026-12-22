#!/usr/bin/env node
// Screenshots of the world dev page in Chrome (WebGPU, and WebGL2 forced) via Playwright.
//   node dev/world/shoot.mjs [baseUrl] [--only name,name] [--out docs/screens] [--headed]
// Needs the dev server: npx vite --port 5175 --strictPort
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith('http')) ?? 'http://localhost:5175/dev/world/index.html';
const only = (() => { const i = args.indexOf('--only'); return i >= 0 ? args[i + 1].split(',') : null; })();
const out = (() => { const i = args.indexOf('--out'); return i >= 0 ? args[i + 1] : 'docs/screens'; })();
const headed = args.includes('--headed');
const extra = (() => { const i = args.indexOf('--query'); return i >= 0 ? args[i + 1] : ''; })();

const SHOTS = [
  { name: 'world-photo', view: 'photo', w: 900, h: 1350 },
  { name: 'world-tpv', view: 'tpv', w: 1600, h: 900 },
  { name: 'world-road', view: 'road', w: 1600, h: 900 },
  { name: 'world-aerial', view: 'aerial', w: 1600, h: 900 },
  { name: 'world-forest', view: 'forest', w: 1600, h: 900 },
  { name: 'world-tpv-webgl2', view: 'tpv', w: 1600, h: 900, renderer: 'webgl2' },
];

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !headed,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const results = [];
try {
  for (const s of SHOTS) {
    if (only && !only.includes(s.name)) continue;
    const page = await browser.newPage({ viewport: { width: s.w, height: s.h }, deviceScaleFactor: 1 });
    const logs = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    const q = new URLSearchParams({ view: s.view, shot: '1' });
    if (s.renderer) q.set('renderer', s.renderer);
    const url = `${base}?${q}${extra ? '&' + extra : ''}`;
    const t0 = Date.now();
    await page.goto(url);
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.errors?.length ?? 0) > 0, null, { timeout: 240000 });
    // let impostors bake, shadows settle and frame times stabilise
    await page.waitForTimeout(2500);
    const stats = await page.evaluate(() => {
      const s = window.__strada;
      return { backend: s.backend, buildMs: s.buildMs, frameMs: s.frameMs, frames: s.frames, render: s.render, world: s.world, errors: s.errors };
    });
    await page.screenshot({ path: join(out, `${s.name}.png`) });
    results.push({ name: s.name, url, loadMs: Date.now() - t0, ...stats, logs: logs.slice(0, 20) });
    console.log(JSON.stringify({ name: s.name, backend: stats.backend, frameMs: stats.frameMs?.toFixed?.(2), render: stats.render, drawn: stats.world?.forest?.drawn, errors: stats.errors, logs: logs.slice(0, 6) }));
    await page.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(out, 'world-stats.json'), JSON.stringify(results, null, 2));
