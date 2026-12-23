#!/usr/bin/env node
// Shots of the roadside (the hamlet, the farms, the lakeside houses, the overlook) in the real game,
// per mood: the chase camera parked and driving through, a roadside stance, from the air; with the
// draw calls and triangles of each frame and what the roadside draws. The roadside lane's captures.
//
//   node dev/roadside/shots.mjs --port 5208 [--moods dusk,day] [--tier medium] [--only hamlet,farm]
//        [--out test-results/roadside/<tag>] [--size 1600x900] [--query traffic=0] [--drive]
//
// Starts its own dev server (dev/look/vite.dev.config.ts), one headless Chrome, and stops both
// again. Writes <out>/<mood>-<view>.png and <out>/shots.json. (Built on dev/flora/nature-shots.mjs.)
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
const out = path.resolve(ROOT, arg('out', 'test-results/roadside/shots'));
const tier = arg('tier', 'medium');
const moods = arg('moods', 'dusk,day').split(',');
const only = arg('only', null)?.split(',') ?? null;
const query = arg('query', 'traffic=0');
const drive = flag('drive');
const [W, H] = arg('size', '1600x900').split('x').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Views (road distance d, metres). chase: the car parked at d, chase camera. stand: on foot at
 * (d, lateral) looking at (d2, lateral2). air: a free camera at height above (d, lateral) looking at
 * (d2, lateral2). drive: the autopilot drives from d - 120 and the shot is taken after `secs`.
 */
const VIEWS = {
  'hamlet-chase': { car: 1060, kind: 'chase' },
  'hamlet-chase-2': { car: 1118, kind: 'chase' },
  'hamlet-stand': { car: 1090, kind: 'stand', from: [1078, -6.2, 1.7], to: [1112, -2, 1.4] },
  'hamlet-cafe': { car: 1090, kind: 'stand', from: [1088, 6.5, 1.7], to: [1101, -12, 2.2] },
  'hamlet-air': { car: 1120, kind: 'air', from: [1050, 60, 55], to: [1135, 0, 0] },
  'hamlet-drive': { car: 1000, kind: 'drive', secs: 7 },
  'farm-hairpin': { car: 3360, kind: 'chase' },
  'farm-stand': { car: 3370, kind: 'stand', from: [3370, 5.2, 1.7], to: [3392, -20, 3] },
  'farm-ledge': { car: 3740, kind: 'chase' },
  'wood-end': { car: 1545, kind: 'chase' },
  lakeside: { car: 270, kind: 'chase' },
  'lakeside-stand': { car: 300, kind: 'stand', from: [290, -5.6, 1.7], to: [330, 38, 0.5] },
  'lakeside-air': { car: 320, kind: 'air', from: [270, 45, 70], to: [330, 30, 0] },
  'power-line': { car: 420, kind: 'chase' },
  overlook: { car: 4235, kind: 'chase' },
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
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' || /roadside/.test(m.text())) errors.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
    const t0 = Date.now();
    await page.goto(`${base}/index.html?scene=lake&mood=${mood}&tier=${tier}&hud=0${query ? `&${query}` : ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 600_000, polling: 250 });
    const failed = await page.evaluate(() => window.__strada.error);
    if (failed) throw new Error(`the game failed to start (${mood}): ${failed}`);
    console.log(`${mood}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    const g = { call: (method, ...args) => page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]) };
    // on a busy machine a frame can take seconds: wait long, and go on with what is there if it never comes
    const frames = async (n) => {
      const start = await page.evaluate(() => window.__strada.frames);
      await page.waitForFunction((t) => window.__strada.frames >= t, start + n, { timeout: 600_000, polling: 250 }).catch(() => console.log(`  (fewer than ${n} frames in 10 min)`));
    };
    await page.evaluate(() => { const s = document.createElement('style'); s.textContent = 'body * { visibility: hidden !important; } canvas { visibility: visible !important; }'; document.head.appendChild(s); });
    await g.call('lockRenderScale', 1).catch(() => undefined);
    await frames(30);
    // the roadside's models stream in after the road: wait until every model is drawn or failed
    for (let i = 0; i < 120; i++) {
      const st = await g.call('worldStats').catch(() => null);
      const rs = st?.roadside;
      if (rs && (Object.values(rs.drawn).some((v) => v[0] + v[1] > 0) || rs.failed.length > 0)) break;
      await sleep(500);
    }
    await sleep(3000);
    const point = async (d, lateral, up) => { const p = await g.call('roadPoint', d, lateral); return { x: p.position.x, y: p.groundY + up, z: p.position.z }; };
    const shoot = async (name, extra = {}) => {
      const file = `${mood}-${name}.png`;
      await page.screenshot({ path: path.join(out, file), timeout: 180_000 });
      const s = await g.call('frameStats').catch(() => null);
      const world = await g.call('worldStats').catch(() => null);
      const shot = { mood, view: name, file, drawCalls: s?.drawCalls ?? null, triangles: s?.triangles ?? null, roadside: world?.roadside ?? null, ...extra };
      record.shots.push(shot);
      const rs = world?.roadside;
      console.log(`  ${name}: ${shot.drawCalls} draws, ${shot.triangles === null ? '?' : (shot.triangles / 1e6).toFixed(2)} M triangles; roadside ${rs ? `${(rs.triangles / 1e3).toFixed(0)} k tris, failed ${rs.failed.join(',') || 'none'}` : 'none'}`);
    };
    for (const [name, v] of Object.entries(VIEWS)) {
      if (only && !only.some((o) => name.startsWith(o))) continue;
      await g.call('setSimulationPaused', false);
      await g.call('setAutopilot', false);
      await g.call('setFreeCamera', null);
      if (v.kind === 'drive') {
        await page.keyboard.press('Digit1');
        await g.call('placeCar', v.car, null);
        await g.call('setAutopilot', true);
        await sleep(v.secs * 1000);
        await shoot(name, { moving: true });
        await g.call('setAutopilot', false);
        continue;
      }
      await g.call('placeCar', v.car, null);
      if (v.kind === 'chase') await page.keyboard.press('Digit1');
      else {
        const from = await point(v.from[0], v.from[1], v.from[2]);
        const to = await point(v.to[0], v.to[1], v.to[2]);
        await g.call('setFreeCamera', { position: from, target: to, fovDeg: v.kind === 'air' ? 50 : 58 });
      }
      await g.call('setSimulationPaused', true);
      await frames(45);
      await shoot(name, { distance: v.car });
      await g.call('setSimulationPaused', false);
    }
    if (errors.length > 0) console.log(`  console (${mood}):\n    ${errors.slice(0, 16).join('\n    ')}`);
    record[`errors-${mood}`] = errors.slice(0, 40);
    await page.close();
  }
} finally {
  record.ended = new Date().toISOString();
  writeFileSync(path.join(out, 'shots.json'), `${JSON.stringify(record, null, 2)}\n`);
  await stop();
}
