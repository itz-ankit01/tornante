#!/usr/bin/env node
// Shots of the lake route's nature (ground cover, woods, far hills, rock cutting) in the real game,
// per mood, from the chase camera, the bonnet camera and a roadside stance, with the draw calls and
// triangles of each frame. The nature lane's before/after captures (round 4).
//
//   node dev/flora/nature-shots.mjs --port 5207 [--moods day,dusk] [--tier medium] [--only meadow,wood]
//        [--cams chase,bonnet,roadside] [--out test-results/nature/<tag>] [--size 1600x900] [--query traffic=0]
//        [--drive]   (adds one shot per spot taken while the autopilot drives at 70 km/h)
//
// Starts its own dev server (dev/look/vite.dev.config.ts: no hot reload), one headless Chrome, and
// stops both again. Writes <out>/<mood>-<spot>-<cam>.png and <out>/shots.json.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS } from '../look/lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const flag = (name) => process.argv.includes(`--${name}`);
const port = Number(arg('port', '0'));
if (!(port > 1024) || port === 4173) throw new Error('--port <your port> is required (never 4173)');
const out = path.resolve(ROOT, arg('out', 'test-results/nature/shots'));
const tier = arg('tier', 'medium');
const moods = arg('moods', 'day,dusk').split(',');
const only = arg('only', null)?.split(',') ?? null;
const cams = arg('cams', 'chase,bonnet,roadside').split(',');
const query = arg('query', 'traffic=0');
const drive = flag('drive');
const [W, H] = arg('size', '1600x900').split('x').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Spots along the lake loop (road distance, metres). `side`: which side the roadside stance looks
 * into (+1 right of the direction of travel, -1 left); `free`: an extra free-camera pose.
 */
const SPOTS = {
  // Riva Levante: the open meadow slope with the low cutting on the left, the lake on the right
  meadow: { d: 260, side: -1 },
  // the lakeside stretch: the far hills across the water
  lakeside: { d: 600, side: 1 },
  // Betulleto: birch and broadleaf wood on both sides
  wood: { d: 1040, side: 1 },
  'wood-deep': { d: 1330, side: -1 },
  // past the hamlet (Pradello, 1018-1222 m, roadside lane)
  birches: { d: 1450, side: 1 },
  // Gola del Corvo: the rock cutting before the tunnel
  cutting: { d: 1790, side: -1, stand: 4.5, look: -7 },
  // Tornanti del Sasso: the hairpins up the slope
  hairpins: { d: 3150, side: 1 },
  // Abetaia: the conifer descent
  conifers: { d: 4700, side: 1 },
};

/** Extra free views: from the air over the woods, and on foot inside the Betulleto wood. */
const FREE = {
  'air-hills': { car: 600, pose: async () => ({ position: { x: 700, y: 520, z: -700 }, target: { x: -400, y: 0, z: 400 }, fovDeg: 50 }) },
  'in-wood': {
    car: 1040,
    pose: async (g) => {
      const a = await g.call('roadPoint', 1035, 26), b = await g.call('roadPoint', 1075, 30);
      return { position: { x: a.position.x, y: a.groundY + 1.6, z: a.position.z }, target: { x: b.position.x, y: b.groundY + 1.2, z: b.position.z }, fovDeg: 60 };
    },
  },
};

mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'dev/look/vite.dev.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' });
let browser = null;
const stop = async () => { await browser?.close().catch(() => undefined); server.kill('SIGTERM'); };
process.on('SIGINT', () => void stop().finally(() => process.exit(130)));
const record = { started: new Date().toISOString(), tier, size: [W, H], query, shots: [] };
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
    page.on('console', (m) => { if (m.type() === 'error' || /nature|flora|cover/.test(m.text())) errors.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
    const t0 = Date.now();
    await page.goto(`${base}/index.html?scene=lake&mood=${mood}&tier=${tier}&hud=0${query ? `&${query}` : ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 600_000, polling: 250 });
    const failed = await page.evaluate(() => window.__strada.error);
    if (failed) throw new Error(`the game failed to start (${mood}): ${failed}`);
    console.log(`${mood}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    const g = { call: (method, ...args) => page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]) };
    const built = await g.call('worldStats').catch(() => null);
    if (built?.buildMs) { console.log(`  world build ms: ${JSON.stringify(built.buildMs)}`); record[`buildMs-${mood}`] = built.buildMs; }
    const frames = async (n) => { const start = await page.evaluate(() => window.__strada.frames); await page.waitForFunction((t) => window.__strada.frames >= t, start + n, { timeout: 180_000, polling: 100 }); };
    await page.evaluate(() => { const s = document.createElement('style'); s.textContent = 'body * { visibility: hidden !important; } canvas { visibility: visible !important; }'; document.head.appendChild(s); });
    await g.call('lockRenderScale', 1).catch(() => undefined);
    await frames(30);
    const shoot = async (name, extra = {}) => {
      const file = `${mood}-${name}.png`;
      await page.screenshot({ path: path.join(out, file) });
      const s = await g.call('frameStats').catch(() => null);
      const world = await g.call('worldStats').catch(() => null);
      const shot = { mood, view: name, file, drawCalls: s?.drawCalls ?? null, triangles: s?.triangles ?? null, flora: world?.flora ?? null, ...extra };
      record.shots.push(shot);
      console.log(`  ${name}: ${shot.drawCalls} draws, ${shot.triangles === null ? '?' : (shot.triangles / 1e6).toFixed(2)} M triangles`);
    };
    for (const [name, spot] of Object.entries(SPOTS)) {
      if (only && !only.includes(name)) continue;
      await g.call('setSimulationPaused', false);
      await g.call('setAutopilot', false);
      await g.call('setFreeCamera', null);
      await g.call('placeCar', spot.d, null);
      for (const cam of cams) {
        await g.call('setFreeCamera', null);
        if (cam === 'chase') await page.keyboard.press('Digit1');
        else if (cam === 'bonnet') await page.keyboard.press('Digit3');
        else if (cam === 'roadside') {
          // standing on the verge 6 m beyond the paved edge, looking ahead along it and into the trees
          const a = await g.call('roadPoint', spot.d + 8, spot.stand ?? spot.side * 9.5), b = await g.call('roadPoint', spot.d + 40, spot.look ?? spot.side * 16);
          await g.call('setFreeCamera', { position: { x: a.position.x, y: a.groundY + 1.7, z: a.position.z }, target: { x: b.position.x, y: b.groundY + 1.0, z: b.position.z }, fovDeg: 55 });
        }
        await g.call('setSimulationPaused', true);
        await frames(45);
        await shoot(`${name}-${cam}`, { distance: spot.d });
        await g.call('setSimulationPaused', false);
      }
      if (drive) {
        await g.call('setFreeCamera', null);
        await page.keyboard.press('Digit1');
        await g.call('placeCar', spot.d - 90, null);
        await g.call('setAutopilot', true);
        await sleep(6000);
        await shoot(`${name}-drive`, { distance: spot.d, moving: true });
        await g.call('setAutopilot', false);
      }
    }
    for (const [name, view] of Object.entries(FREE)) {
      if (only && !only.includes(name)) continue;
      await g.call('setSimulationPaused', false);
      await g.call('setFreeCamera', null);
      await g.call('placeCar', view.car, null);
      await g.call('setFreeCamera', await view.pose(g));
      await g.call('setSimulationPaused', true);
      await frames(45);
      await shoot(name);
    }
    if (errors.length > 0) console.log(`  console (${mood}):\n    ${errors.slice(0, 12).join('\n    ')}`);
    record[`errors-${mood}`] = errors.slice(0, 30);
    await page.close();
  }
} finally {
  record.ended = new Date().toISOString();
  writeFileSync(path.join(out, 'shots.json'), `${JSON.stringify(record, null, 2)}\n`);
  await stop();
}
