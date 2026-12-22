#!/usr/bin/env node
// Screenshots of the roadside kit inside the game's own world and render pipeline (dev/dressing/game.html).
//   node dev/dressing/shoot-game.mjs [--only photo,chase] [--out docs/screens] [--query "tier=ultra"] [--stats file.json]
//   node dev/dressing/shoot-game.mjs --shot name:view=chase:d=640            (ad-hoc, repeatable; the parts are query parameters)
//   node dev/dressing/shoot-game.mjs --only chase --cost                     (also: the renderer's counters with the kit shown and hidden)
// Needs the dev server:  npx vite --config dev/dressing/vite.config.ts   (port 5180, strict; its own dependency cache)
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const val = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const base = val('--url', 'http://localhost:5180/dev/dressing/game.html');
const only = val('--only', null)?.split(',') ?? null;
const out = val('--out', 'docs/screens');
const extra = val('--query', '');
const prefix = val('--prefix', 'dressing-game-');
const timeout = Number(val('--timeout', '180000'));

const SHOTS = [
  { name: 'photo', query: 'view=photo' },
  { name: 'chase', query: 'view=chase' },
  { name: 'fpv', query: 'view=fpv' },
  { name: 'roadside', query: 'view=roadside' },
];

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !args.includes('--headed'),
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const results = [];
try {
  const custom = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--shot') continue;
    const [name, ...rest] = args[i + 1].split(':');
    custom.push({ name, query: rest.join('&') });
  }
  const list = custom.length ? custom : SHOTS.filter((s) => !only || only.includes(s.name));
  for (const s of list) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    const logs = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    page.on('response', (r) => { if (r.status() >= 400) logs.push(`http ${r.status()}: ${r.url()}`); });
    const url = `${base}?shot=1&${s.query}${extra ? '&' + extra : ''}`;
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    let ok = true;
    try {
      await page.waitForFunction(() => window.__dressingGame && (window.__dressingGame.ready || window.__dressingGame.errors.length > 0), null, { timeout });
    } catch (err) {
      ok = false;
      logs.push(`timeout: ${String(err).slice(0, 200)}`);
    }
    const info = await page.evaluate(() => {
      const g = window.__dressingGame ?? {};
      return { backend: g.backend, pipeline: g.pipeline, pipelineError: g.pipelineError, errors: g.errors, worldMs: g.worldMs, kitMs: g.kitMs, car: g.car, render: g.render, kit: g.kit, frameMs: g.frameMs, plan: g.plan, worldSignsHidden: g.worldSignsHidden };
    });
    if (args.includes('--cost') && ok) info.cost = await page.evaluate(() => window.__dressingGame.cost());
    const file = join(out, `${prefix}${s.name}.png`);
    await page.screenshot({ path: file });
    results.push({ name: s.name, file, ok: ok && (info.errors?.length ?? 0) === 0, loadMs: Date.now() - t0, ...info, logs: logs.slice(0, 12) });
    await page.close();
  }
} finally {
  await browser.close();
}
const stats = val('--stats', null);
if (stats) writeFileSync(stats, JSON.stringify(results, null, 2));
for (const r of results) {
  console.log(JSON.stringify({ name: r.name, ok: r.ok, backend: r.backend, pipeline: r.pipeline, pipelineError: r.pipelineError, worldSignsHidden: r.worldSignsHidden, loadMs: r.loadMs, worldMs: r.worldMs, kitMs: r.kitMs, car: r.car, render: r.render, kit: r.kit, frameMs: r.frameMs, cost: r.cost, errors: r.errors, logs: r.logs }));
}
if (results[0]?.plan) console.log('plan', JSON.stringify(results[0].plan));
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
