#!/usr/bin/env node
// Screenshots and measurements of the roadside-kit dev page in Chrome (WebGPU) via Playwright.
//   node dev/dressing/shoot.mjs [--only name,name] [--out docs/screens] [--measure] [--stats file.json] [--query "tier=ultra"] [--headed]
//   node dev/dressing/shoot.mjs --shot name:cam=d,lateral,h:look=d,lateral,h:fov=45   (ad-hoc views, repeatable)
//   node dev/dressing/shoot.mjs --only overview --plan plan.json                    (also writes the DressingPlan the page built)
//   node dev/dressing/shoot.mjs --only signs --selftest                             (then exercises the handle: puddle mask, 2k streaming, dispose)
// Needs the dev server:  npx vite --config dev/dressing/vite.config.ts   (port 5180, strict; its own dependency cache)
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const val = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const base = val('--url', 'http://localhost:5180/dev/dressing/index.html');
const only = val('--only', null)?.split(',') ?? null;
const out = val('--out', 'docs/screens');
const extra = val('--query', '');
const headed = args.includes('--headed');
const measure = args.includes('--measure');
const prefix = val('--prefix', 'dressing-');
const planFile = val('--plan', null);
const selfTest = args.includes('--selftest');
// --hitch warm|cold : time the first frame at stations along the road, with or without the handle's warm-up
const hitch = val('--hitch', null);

// name → view (dev/dressing/main.ts) and size
const SHOTS = [
  { name: 'overview', view: 'overview', w: 1600, h: 900 },
  { name: 'guardrail', view: 'guardrail', w: 1600, h: 900 },
  { name: 'signs', view: 'signs', w: 1600, h: 900 },
  { name: 'rock', view: 'rock', w: 1600, h: 900 },
  { name: 'rock-close', view: 'rockclose', w: 1600, h: 900 },
  { name: 'rock-brow', view: 'lip', w: 1600, h: 900 },
  { name: 'viaduct', view: 'viaduct', w: 1600, h: 900 },
  { name: 'viaduct-spandrel', view: 'spandrel', w: 1600, h: 900 },
  { name: 'viaduct-pier', view: 'pier', w: 1600, h: 900 },
  { name: 'tunnel', view: 'tunnel', w: 1600, h: 900 },
  { name: 'tunnel-portal', view: 'portal', w: 1600, h: 900 },
  { name: 'chevrons', view: 'chevrons', w: 1600, h: 900 },
  { name: 'kerb', view: 'kerb', w: 1600, h: 900 },
  { name: 'retaining', view: 'retaining', w: 1600, h: 900 },
  { name: 'wall', view: 'wall', w: 1600, h: 900 },
  { name: 'wall-coping', view: 'coping', w: 1600, h: 900 },
  { name: 'clutter', view: 'clutter', w: 1600, h: 900 },
  { name: 'leaf-heap', view: 'heap', w: 1600, h: 900 },
  { name: 'puddle', view: 'puddle', w: 1600, h: 900 },
  { name: 'delineator', view: 'delineator', w: 1600, h: 900 },
  // views the page aims from the plan
  { name: 'branch', view: 'branch', w: 1600, h: 900 },
  { name: 'drain', view: 'drain', w: 1600, h: 900 },
  { name: 'deck', view: 'deck', w: 1600, h: 900 },
  { name: 'bore', view: 'bore', w: 1600, h: 900 },
  { name: 'terminal', view: 'turndown', w: 1600, h: 900 },
];

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !headed,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const results = [];
try {
  // custom shots: --shot name:cam=d,l,h:look=d,l,h:fov=n  (repeatable)
  const custom = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--shot') continue;
    const [name, ...rest] = args[i + 1].split(':');
    custom.push({ name, query: rest.join('&'), w: 1600, h: 900 });
  }
  const list = custom.length ? custom : SHOTS.filter((s) => !only || only.includes(s.name));
  for (const s of list) {
    const page = await browser.newPage({ viewport: { width: s.w, height: s.h }, deviceScaleFactor: 1 });
    const logs = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`.slice(0, 500)); });
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    const q = new URLSearchParams({ shot: '1' });
    if (s.view) q.set('view', s.view);
    const url = `${base}?${q}${s.query ? '&' + s.query : ''}${extra ? '&' + extra : ''}`;
    const t0 = Date.now();
    await page.goto(url);
    await page.waitForFunction(() => window.__dressing?.ready === true || (window.__dressing?.errors?.length ?? 0) > 0, null, { timeout: 300000 });
    await page.waitForTimeout(900);
    const st = await page.evaluate(() => {
      const s = window.__dressing;
      return { backend: s.backend, buildMs: s.buildMs, render: s.render, errors: s.errors, stats: s.stats ? s.stats() : null };
    });
    await page.screenshot({ path: join(out, `${prefix}${s.name}.png`) });
    const row = { name: s.name, url, loadMs: Date.now() - t0, ...st, logs: logs.slice(0, 12) };
    if (measure && s === list[0]) row.measure = await page.evaluate(() => window.__dressing.measure(1000, 25));
    if (planFile && s === list[0]) writeFileSync(planFile, JSON.stringify(await page.evaluate(() => window.__dressing.fullPlan()), null, 1));
    results.push(row);
    console.log(JSON.stringify({ name: s.name, backend: st.backend, buildMs: st.buildMs, render: st.render, kit: st.stats && { meshes: `${st.stats.visibleMeshes}/${st.stats.meshes}`, tris: `${st.stats.visibleTriangles}/${st.stats.triangles}`, colliders: st.stats.colliders }, errors: st.errors, logs: logs.slice(0, 6) }));
    if (row.measure) console.log(JSON.stringify(row.measure, null, 1));
    if (hitch && s === list[0]) { row.hitch = await page.evaluate((w) => window.__dressing.hitch(w), hitch === 'warm'); console.log(JSON.stringify({ hitch: row.hitch })); }
    // last: it disposes the kit
    if (selfTest && s === list[0]) { row.selfTest = await page.evaluate(() => window.__dressing.selfTest()); console.log(JSON.stringify({ selfTest: row.selfTest, errors: await page.evaluate(() => window.__dressing.errors) })); }
    await page.close();
  }
} finally {
  await browser.close();
}
// stats go where asked (docs/screens holds the pictures only)
const statsFile = val('--stats', null);
if (statsFile) writeFileSync(statsFile, JSON.stringify(results, null, 2));
