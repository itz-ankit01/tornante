#!/usr/bin/env node
// Working shots of the lake route's places that the hero views do not show (the tunnel, the deck
// of the viaduct, a hairpin from the driver's seat, the cliff road, the descent), and a lap on the
// autopilot that checks the road can be driven all the way round.
//
//   node dev/route/shots.mjs --port 5185 [--out test-results/look/lake-places] [--tier high] [--only tunnel,deck] [--lap]
//
// Starts its own dev server (dev/look/vite.dev.config.ts: no hot reload) and stops it again.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS } from '../look/lib.ts';
import { LAKE_GENERATED } from '../../src/config/scene-lake.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('port', '0'));
if (!(port > 1024) || port === 4173) throw new Error('--port <your port> is required');
const out = path.resolve(ROOT, arg('out', 'test-results/look/lake-places'));
const tier = arg('tier', 'high');
const only = arg('only', null)?.split(',') ?? null;
const lap = process.argv.includes('--lap');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { tunnel, viaduct, sections } = LAKE_GENERATED;
const from = (id) => sections.find((s) => s.id === id).from;

/** name → [road distance, camera mode or a free-camera stand-off] */
const PLACES = {
  'tunnel-approach': { car: tunnel.from - 55, mode: 'tpv' },
  tunnel: { car: tunnel.from + 45, mode: 'tpv' },
  'tunnel-cockpit': { car: tunnel.to - 40, mode: 'fpv' },
  deck: { car: viaduct.from + 30, mode: 'tpv' },
  'cliff-road': { car: from('valmora') + 130, mode: 'tpv' },
  'hairpin-drive': { car: from('tornanti-del-sasso') + 560, mode: 'tpv' },
  climb: { car: from('tornanti-del-sasso') + 250, mode: 'tpv' },
  descent: { car: from('abetaia') + 330, mode: 'tpv' },
  'wood-cockpit': { car: from('betulleto') + 300, mode: 'fpv' },
  start: { car: 60, mode: 'tpv' },
  // from out over the lake: the spur, the cutting and the mouth of the tunnel
  'tunnel-aerial': { car: tunnel.from - 30, free: { at: tunnel.from - 70, side: 85, up: 42, look: tunnel.from + 25 } },
  'tunnel-exit-aerial': { car: tunnel.to + 30, free: { at: tunnel.to + 80, side: 80, up: 40, look: tunnel.to - 20 } },
  'hairpin-aerial': { car: from('tornanti-del-sasso') + 585, free: { at: from('tornanti-del-sasso') + 585, side: 10, up: 120, look: from('tornanti-del-sasso') + 600 } },
};

mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'dev/look/vite.dev.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' });
let browser = null;
const stop = async () => { await browser?.close().catch(() => undefined); server.kill('SIGTERM'); };
process.on('SIGINT', () => void stop().finally(() => process.exit(130)));
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${base}/dev/route/index.html`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (i > 150) throw new Error('the dev server did not start');
    await sleep(200);
  }
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  await page.goto(`${base}/dev/route/index.html?hud=0&tier=${lap ? 'low' : tier}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 480_000, polling: 250 });
  const failed = await page.evaluate(() => window.__strada.error);
  if (failed) throw new Error(`the page failed to start: ${failed}`);
  const call = (method, ...args) => page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]);
  const frames = async (n) => { const start = await page.evaluate(() => window.__strada.frames); await page.waitForFunction((t) => window.__strada.frames >= t, start + n, { timeout: 180_000, polling: 100 }); };
  await page.evaluate(() => { const s = document.createElement('style'); s.textContent = 'body > :not(canvas) { visibility: hidden !important; }'; document.head.appendChild(s); });
  await frames(60);

  if (lap) {
    // once round on the autopilot: the car must stay on the road, on its wheels and above ground
    await call('placeCar', 20);
    for (let i = 0; i < 50 && !(await call('setAutopilot', true)); i++) await sleep(100);
    const length = LAKE_GENERATED.length;
    const log = [];
    let worstLateral = 0, lowest = Infinity, highest = -Infinity, last = 20, lastAt = Date.now(), jumps = 0;
    const t0 = Date.now();
    for (;;) {
      await sleep(500);
      const d = await page.evaluate(() => ({ road: window.__strada.road, h: window.__strada.heightAboveRoad, v: window.__strada.speedKmh, ap: window.__strada.autopilot }));
      worstLateral = Math.max(worstLateral, Math.abs(d.road.lateral));
      lowest = Math.min(lowest, d.h);
      highest = Math.max(highest, d.h);
      // a jump: further along (or back) than the car could have driven since the last look (a reset to the road)
      const step = ((d.road.distance - last + length * 1.5) % length) - length / 2;
      const seconds = (Date.now() - lastAt) / 1000;
      if (step < -5 || step > seconds * 28 + 25) jumps++;
      last = d.road.distance;
      lastAt = Date.now();
      if (log.length % 20 === 0) console.log(`  ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  at ${d.road.distance.toFixed(0).padStart(5)} m  ${d.v.toFixed(0).padStart(3)} km/h  lateral ${d.road.lateral.toFixed(2)}  height ${d.h.toFixed(2)}  autopilot ${d.ap}`);
      log.push(d);
      if (d.road.travelled >= length + 30 || Date.now() - t0 > 900_000 || !d.ap) break;
    }
    const end = log[log.length - 1];
    const result = { travelled: end.road.travelled, length, seconds: (Date.now() - t0) / 1000, worstLateral, lowest, highest, jumps, autopilotStillOn: end.ap, maxSpeedKmh: Math.max(...log.map((d) => d.v)), errors: errors.slice(0, 8) };
    console.log(JSON.stringify(result, null, 1));
    writeFileSync(path.join(out, 'lap.json'), `${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const [name, place] of Object.entries(PLACES)) {
      if (only && !only.includes(name)) continue;
      await call('setSimulationPaused', false);
      await call('setFreeCamera', null);
      await call('placeCar', place.car);
      if (place.free) {
        const f = place.free;
        const a = await call('roadPoint', f.at, f.side), b = await call('roadPoint', f.look, 0);
        await call('setFreeCamera', { position: { x: a.position.x, y: a.position.y + f.up, z: a.position.z }, target: b.position, fovDeg: 55, focus: b.position });
      } else await call('setCameraMode', place.mode);
      await call('setSimulationPaused', true);
      await frames(40);
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      const s = await page.evaluate(() => ({ draws: window.__strada.drawCalls, tris: window.__strada.triangles }));
      console.log(`${name}: ${s.draws} draws, ${(s.tris / 1e6).toFixed(2)} M triangles`);
    }
    if (errors.length > 0) console.log('console errors:', errors.slice(0, 8).join('\n  '));
  }
} finally {
  await stop();
}
