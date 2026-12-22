#!/usr/bin/env node
// Captures of the flora viewer in Chrome through Playwright.
//   node dev/flora/shoot.mjs --shot name:query [--shot ...] [--out docs/look/flora] [--size 1440x900] [--dpr 2] [--format png|jpg] [--stats file.json]
//   node dev/flora/shoot.mjs --set sheets|species|scenes|all [--tier high] [--renderer webgl2]
// Needs the dev server:  npx vite --port 5186 --strictPort
import { chromium } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const val = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const base = val('--url', 'http://localhost:5186/dev/flora/index.html');
const out = val('--out', 'docs/look/flora');
const [W, H] = val('--size', '1440x900').split('x').map(Number);
const dpr = Number(val('--dpr', '1'));
const tier = val('--tier', 'high');
const rendererArg = val('--renderer', '');
const statsFile = val('--stats', null);
const set = val('--set', null);
const timeout = Number(val('--timeout', '240000'));
const format = val('--format', 'png');

const shots = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--shot') continue;
  const [name, ...rest] = args[i + 1].split(':');
  shots.push({ name, query: rest.join(':') });
}
if (set) {
  const index = JSON.parse(readFileSync('public/assets/flora/index.json', 'utf8'));
  if (set === 'sheets' || set === 'all') {
    for (const [name, query] of [['conifers', 'kind=tree&tag=conifer'], ['broadleaf', 'kind=tree&tag=broadleaf'], ['shrubs', 'kind=sapling,shrub'], ['ferns-grass', 'kind=plant,grass&not=flower'], ['flowers', 'kind=plant&tag=flower'], ['rocks', 'kind=rock'], ['logs', 'kind=log'], ['cliffs', 'kind=cliff']]) shots.push({ name: `sheet-${name}`, query: `view=sheet&${query}` });
  }
  if (set === 'species' || set === 'all') for (const s of index.species) shots.push({ name: `species-${s.id}`, query: `view=species&id=${s.id}` });
  if (set === 'scenes' || set === 'all') { shots.push({ name: 'meadow', query: 'view=meadow' }); shots.push({ name: 'wood', query: 'view=wood' }); }
}
if (shots.length === 0) { console.error('nothing to shoot: use --shot name:query or --set'); process.exit(1); }

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: !args.includes('--headed'), args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'] });
const results = [];
try {
  for (const s of shots) {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: dpr });
    const logs = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`.slice(0, 400)));
    page.on('response', (r) => { if (r.status() >= 400) logs.push(`${r.status()} ${r.url()}`.slice(0, 300)); });
    const url = `${base}?shot=1&tier=${tier}${rendererArg ? `&renderer=${rendererArg}` : ''}&${s.query}`;
    const t0 = Date.now();
    let ok = true;
    try {
      await page.goto(url);
      await page.waitForFunction(() => window.__flora?.ready === true || (window.__flora?.errors?.length ?? 0) > 0, null, { timeout });
      await page.waitForTimeout(400);
    } catch (e) { ok = false; logs.push(`timeout: ${e.message}`.slice(0, 200)); }
    const file = join(out, `${s.name}.${format}`);
    await page.screenshot({ path: file, type: format === 'jpg' ? 'jpeg' : 'png', ...(format === 'jpg' ? { quality: 88 } : {}) });
    const st = await page.evaluate(() => ({ ...window.__flora?.stats, errors: window.__flora?.errors })).catch(() => ({}));
    results.push({ name: s.name, file, ok, ms: Date.now() - t0, stats: st, logs: logs.slice(0, 12) });
    console.log(`${ok ? 'ok ' : 'ERR'} ${s.name} ${Date.now() - t0}ms`, JSON.stringify(st?.flora ?? {}), JSON.stringify(st?.render ?? {}), JSON.stringify(st?.byKind ?? {}), st?.selftest ? `selftest ${JSON.stringify(st.selftest)}` : '', st?.bench ? `bench ${JSON.stringify(st.bench)}` : '', logs.length ? `\n    ${logs.slice(0, 6).join('\n    ')}` : '');
    await page.close();
  }
} finally {
  await browser.close();
}
if (statsFile) writeFileSync(statsFile, JSON.stringify(results, null, 1));
