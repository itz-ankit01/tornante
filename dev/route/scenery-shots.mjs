#!/usr/bin/env node
// Shots of the lake's scenery in the real game (the far-shore village, the boats, the shore, the
// start/finish line), per mood, with the draw calls and triangles of each frame.
//
//   node dev/route/scenery-shots.mjs --port 5203 [--moods day,dusk] [--tier medium] [--only lakeside,overlook]
//        [--out test-results/route/scenery] [--size 1600x900]
//
// Starts its own dev server (dev/look/vite.dev.config.ts: no hot reload), one headless Chrome, and
// stops both again. Writes <out>/<mood>-<view>.png and <out>/shots.json.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS } from '../look/lib.ts';
import { LAKE_GENERATED, LAKE_VILLAGE, LAKE_VILLAGES } from '../../src/config/scene-lake.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('port', '0'));
if (!(port > 1024) || port === 4173) throw new Error('--port <your port> is required (never 4173)');
const out = path.resolve(ROOT, arg('out', 'test-results/route/scenery'));
const tier = arg('tier', 'medium');
const moods = arg('moods', 'day,dusk').split(',');
const only = arg('only', null)?.split(',') ?? null;
const [W, H] = arg('size', '1600x900').split('x').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const V = { x: LAKE_VILLAGE.x, z: LAKE_VILLAGE.z };
const VN = LAKE_VILLAGES[1];
const from = (id) => LAKE_GENERATED.sections.find((s) => s.id === id).from;
/** the start/finish line: 4 m past the spawn point (src/game START_LINE_AHEAD_OF_SPAWN) */
const START = 64;

/**
 * name → how to stand. `free`: a camera pose (world, or relative to a road point); `chase`: the
 * game's chase camera with the car at a road distance.
 */
const VIEWS = {
  // from the east shore road, the village across the water to the south-west
  lakeside: { car: 420, free: async (g) => { const p = await g.call('roadPoint', 420, 4.5); return { position: { x: p.position.x, y: p.position.y + 1.5, z: p.position.z }, target: { x: V.x + 20, y: 14, z: V.z + 10 }, fovDeg: 42 }; } },
  // the game's own chase camera on the lakeside stretch: the village ahead and to the right
  'lakeside-chase': { car: 600, chase: true },
  // the overlook, down the length of the lake (as the look harness's vista)
  overlook: {
    car: LAKE_GENERATED.overlook + 2, lateral: 24,
    free: async (g) => {
      const stand = await g.call('roadPoint', LAKE_GENERATED.overlook - 1.5, 17.5);
      return { position: { x: stand.position.x, y: stand.groundY + 1.7, z: stand.position.z }, target: { x: V.x, y: 8, z: V.z }, fovDeg: 40 };
    },
  },
  // from the air over the lake, the village on its headland
  air: { car: 600, free: async () => ({ position: { x: V.x + 330, y: 170, z: V.z - 340 }, target: { x: V.x, y: 12, z: V.z + 20 }, fovDeg: 45 }) },
  // the whole lake from high in the north-east, as the look harness's aerial but toward the south end
  'air-wide': { car: 600, free: async () => ({ position: { x: 700, y: 520, z: -700 }, target: { x: V.x - 60, y: 0, z: V.z - 80 }, fovDeg: 50 }) },
  // off the harbour mouth on the water, a closer look
  harbour: { car: 600, free: async () => ({ position: { x: V.x + 230, y: 6, z: V.z - 60 }, target: { x: V.x, y: 16, z: V.z }, fovDeg: 45 }) },
  // the Betulleto road behind the village: glimpses through the wood
  wood: { car: 1040, chase: true },
  // the north village from the descent above it, and across the water from the cliff road
  descent: { car: from('abetaia') + 230, chase: true },
  'cliff-road': { car: from('valmora') + 520, chase: true },
  'north-air': { car: 600, free: async () => { const n = VN; return { position: { x: n.x - 260, y: 120, z: n.z + 260 }, target: { x: n.x, y: 14, z: n.z }, fovDeg: 45 }; } },
  // the start/finish line from the chase camera, the car on the grid just behind it
  'start-line': { car: 56, chase: true },
  // the line and its posts from the verge ahead of it
  'start-posts': { car: 50, free: async (g) => { const a = await g.call('roadPoint', START + 16, -4.6), b = await g.call('roadPoint', START, 0); return { position: { x: a.position.x, y: a.position.y + 2.2, z: a.position.z }, target: { x: b.position.x, y: b.position.y + 0.8, z: b.position.z }, fovDeg: 50 }; } },
  // the nearest moored rowing boat in the village's harbour, from 30 m off on the water
  'boat-moored': { car: 300, free: async (g) => { const b = await nearestBoat(g, (o) => o.kind === 'rowboat' && !o.sailing && Math.hypot(o.x - V.x, o.z - V.z) < 220, { x: V.x + 150, z: V.z }); return b === null ? null : { position: { x: b.x + 26, y: 4, z: b.z - 14 }, target: { x: b.x, y: 0.6, z: b.z }, fovDeg: 40 }; } },
  // a sloop under sail, from 60 m
  'boat-sailing': { car: 300, free: async (g) => { const b = await nearestBoat(g, (o) => o.sailing, { x: 300, z: 200 }); return b === null ? null : { position: { x: b.x + 50, y: 6, z: b.z + 34 }, target: { x: b.x, y: 3, z: b.z }, fovDeg: 40 }; } },
  // rowing boats off the east shore, from the road
  'boats-shore': { car: 300, free: async (g) => { const a = await g.call('roadPoint', 325, 4), b = await g.call('roadPoint', 345, 26); return { position: { x: a.position.x, y: a.position.y + 1.6, z: a.position.z }, target: { x: b.position.x, y: 0.2, z: b.position.z }, fovDeg: 45 }; } },
  // the middle of the lake from the east shore: the sailing boats
  'lake-wide': { car: 300, free: async (g) => { const a = await g.call('roadPoint', 250, 6); return { position: { x: a.position.x, y: a.position.y + 3, z: a.position.z }, target: { x: -60, y: 2, z: 100 }, fovDeg: 55 }; } },
  // the shore where the water meets the land, from just above the water
  shore: { car: 300, free: async (g) => { const a = await g.call('roadPoint', 470, 28), b = await g.call('roadPoint', 520, 14); return { position: { x: a.position.x, y: 1.4, z: a.position.z }, target: { x: b.position.x, y: 1.0, z: b.position.z }, fovDeg: 50 }; } },
};

/** the boat (from the world's stats) nearest a point that passes a test */
async function nearestBoat(g, test, near) {
  const stats = await g.call('worldStats');
  const list = (stats?.boats ?? []).filter(test);
  if (list.length === 0) return null;
  list.sort((a, b) => Math.hypot(a.x - near.x, a.z - near.z) - Math.hypot(b.x - near.x, b.z - near.z));
  return list[0];
}

mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'dev/look/vite.dev.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' });
let browser = null;
const stop = async () => { await browser?.close().catch(() => undefined); server.kill('SIGTERM'); };
process.on('SIGINT', () => void stop().finally(() => process.exit(130)));
const record = { started: new Date().toISOString(), tier, size: [W, H], shots: [] };
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${base}/index.html`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (i > 150) throw new Error('the dev server did not start');
    await sleep(200);
  }
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
  for (const mood of moods) {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
    const t0 = Date.now();
    await page.goto(`${base}/index.html?scene=lake&mood=${mood}&tier=${tier}&hud=0`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 480_000, polling: 250 });
    const failed = await page.evaluate(() => window.__strada.error);
    if (failed) throw new Error(`the game failed to start (${mood}): ${failed}`);
    console.log(`${mood}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    const g = { call: (method, ...args) => page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]) };
    const frames = async (n) => { const start = await page.evaluate(() => window.__strada.frames); await page.waitForFunction((t) => window.__strada.frames >= t, start + n, { timeout: 180_000, polling: 100 }); };
    await page.evaluate(() => { const s = document.createElement('style'); s.textContent = 'body > :not(canvas) { visibility: hidden !important; }'; document.head.appendChild(s); });
    await g.call('lockRenderScale', 1).catch(() => undefined);
    await frames(30);
    for (const [name, view] of Object.entries(VIEWS)) {
      if (only && !only.includes(name)) continue;
      await g.call('setSimulationPaused', false);
      await g.call('setAutopilot', false);
      await g.call('setFreeCamera', null);
      await g.call('placeCar', view.car, view.lateral ?? null);
      if (view.chase) await g.call('setCameraMode', 'tpv');
      else {
        const pose = await view.free(g);
        if (pose === null) { console.log(`  ${name}: nothing to look at`); continue; }
        await g.call('setFreeCamera', pose);
      }
      await g.call('setSimulationPaused', true);
      await frames(45);
      const file = `${mood}-${name}.png`;
      await page.screenshot({ path: path.join(out, file) });
      const s = await g.call('frameStats').catch(() => null);
      const world = await g.call('worldStats').catch(() => null);
      const shot = { mood, view: name, file, drawCalls: s?.drawCalls ?? null, triangles: s?.triangles ?? null, village: world?.village ?? null, boats: world?.boats ?? null, rocks: world?.placement?.rocks ?? null };
      record.shots.push(shot);
      console.log(`  ${name}: ${shot.drawCalls} draws, ${shot.triangles === null ? '?' : (shot.triangles / 1e6).toFixed(2)} M triangles, village ${JSON.stringify(shot.village)}, boats ${Array.isArray(shot.boats) ? shot.boats.length : shot.boats}, rocks ${shot.rocks}`);
    }
    if (errors.length > 0) console.log(`  console errors (${mood}):\n    ${errors.slice(0, 8).join('\n    ')}`);
    record[`errors-${mood}`] = errors.slice(0, 20);
    await page.close();
  }
} finally {
  record.ended = new Date().toISOString();
  writeFileSync(path.join(out, 'shots.json'), `${JSON.stringify(record, null, 2)}\n`);
  await stop();
}
