#!/usr/bin/env node
/**
 * Crashes the M4 in the real game (real physics, real colliders) and photographs the damage:
 * light, medium and heavy front hits into a rock face, a scrape along a guard rail (sparks), a rear
 * hit, the cockpit after the heavy hit (cracked windscreen, smoke), a traffic car the M4 ran into,
 * and the car after R. Optionally measures the frame times through a first crash (`--frames`).
 *
 *   node dev/damage/crash.mjs --port 5210 --tier medium --mood day --out test-results/damage/day
 *   node dev/damage/crash.mjs --port 5210 --frames-only --out test-results/damage/frames
 *
 * It serves a test-mode bundle (build it first: vite build --mode e2e --outDir <dist>) with
 * `vite preview`, drives Chrome through window.__stradaTest, and writes PNGs and report.json.
 * The damaged car is moved to a clean stretch of road for its photos by setting its rigid body
 * directly (look.placeCar would repair it: placing the car is a reset).
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS, parseArgs } from '../look/lib.ts';
import { look, startServer, waitFrames } from '../cargame/capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VIEW = { width: 1600, height: 900 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...parts) => console.log(`[damage ${new Date().toTimeString().slice(0, 8)}]`, ...parts);

const args = parseArgs(process.argv.slice(2), {
  values: ['port', 'tier', 'mood', 'out', 'dist', 'steps', 'scene', 'renderer'],
  flags: ['frames', 'frames-only', 'headed'],
});
const opts = {
  port: Number(args.values.port ?? 5210),
  tier: args.values.tier ?? 'medium',
  mood: args.values.mood ?? null,
  renderer: args.values.renderer ?? 'webgpu',
  out: path.resolve(ROOT, args.values.out ?? 'test-results/damage/run'),
  dist: path.resolve(ROOT, args.values.dist ?? 'test-results/damage/dist-r4'),
  steps: (args.values.steps ?? 'light,medium,heavy,scrape,rear,traffic,repair').split(',').filter(Boolean),
  frames: args.flags.frames === true || args.flags['frames-only'] === true,
  framesOnly: args.flags['frames-only'] === true,
  headed: args.flags.headed === true,
};
if (opts.port === 4173) throw new Error("4173 is the owner's game");
mkdirSync(opts.out, { recursive: true });

// ---------------------------------------------------------------------------------------------
// In the page
// ---------------------------------------------------------------------------------------------

/** helpers installed once in the page: the car's body, rays, poses, a hit log */
function installHelpers() {
  const g = window.__stradaTest.game;
  const L = window.__stradaTest.look;
  const R = g.physics.RAPIER;
  const world = g.physics.world;
  let body = null;
  world.forEachRigidBody((b) => {
    if (b.isDynamic()) body = b;
  });
  const hits = [];
  g.car.onImpact((h) => hits.push({ zone: h.zone, strength01: +h.strength01.toFixed(3), speedChange: +h.speedChange.toFixed(2), local: { x: +h.localPoint.x.toFixed(2), y: +h.localPoint.y.toFixed(2), z: +h.localPoint.z.toFixed(2) } }));
  const spec = g.car.spec;
  const front = spec.wheelbaseM / 2 + spec.frontOverhangM;
  const rear = spec.wheelbaseM / 2 + spec.rearOverhangM;
  /** quaternion of a frame whose +X is `f` and +Y is `u` (+Z = f × u) */
  const quatFrom = (f, u) => {
    const r = { x: f.y * u.z - f.z * u.y, y: f.z * u.x - f.x * u.z, z: f.x * u.y - f.y * u.x };
    const m00 = f.x, m10 = f.y, m20 = f.z, m01 = u.x, m11 = u.y, m21 = u.z, m02 = r.x, m12 = r.y, m22 = r.z;
    const tr = m00 + m11 + m22;
    let x, y, z, w;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      w = 0.25 * s; x = (m21 - m12) / s; y = (m02 - m20) / s; z = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
    } else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
    }
    return { x, y, z, w };
  };
  const ray = (o, d, max) => {
    const r = new R.Ray(o, d);
    const h = world.castRayAndGetNormal(r, max, true, undefined, undefined, undefined, body);
    if (h === null) return null;
    const toi = h.timeOfImpact ?? h.toi;
    return { toi, normal: { x: h.normal.x, y: h.normal.y, z: h.normal.z }, shape: h.collider.shapeType(), fixed: h.collider.parent() === null || h.collider.parent().isFixed() };
  };
  window.__dmg = {
    hits,
    body: () => body,
    spec: { front, rear, width: spec.widthM },
    /** horizontal rays from the road (lateral 0) to one side at two heights */
    probe(distance, side) {
      const p = L.roadPoint(distance, 0);
      const dir = { x: p.right.x * side, y: 0, z: p.right.z * side };
      const l = Math.hypot(dir.x, dir.z);
      dir.x /= l;
      dir.z /= l;
      const low = ray({ x: p.position.x, y: p.position.y + 0.55, z: p.position.z }, dir, 14);
      const high = ray({ x: p.position.x, y: p.position.y + 1.3, z: p.position.z }, dir, 14);
      return { low, high, dir, origin: p.position, halfWidth: p.halfWidth };
    },
    /** puts the body at a world position and heading at rest (no repair) */
    pose(position, forward, up) {
      body.setTranslation(position, true);
      body.setRotation(quatFrom(forward, up), true);
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    },
    velocity(v) {
      body.setLinvel(v, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    },
    /** the car on the lane at `distance`, at rest, facing along the road, without repairing it */
    moveTo(distance, lateral) {
      const p = L.roadPoint(distance, lateral);
      const t = body.translation();
      const y = p.groundY + 0.05;
      window.__dmg.pose({ x: p.position.x, y: Math.max(y, p.position.y + 0.05), z: p.position.z }, p.tangent, p.up);
      void t;
    },
    quatFrom,
    ray,
  };
  return { front, rear, width: spec.widthM };
}

function damageState() {
  const d = window.__stradaTest.game.car.damage;
  const m = d.model;
  const r = (x) => +x.toFixed(3);
  return {
    total01: r(d.total01),
    dents: m.dents.map((x) => ({ part: x.part, depth: r(x.depth), radius: r(x.radius), crumple: r(x.crumple), centre: { x: r(x.centre.x), y: r(x.centre.y), z: r(x.centre.z) } })),
    scrapes: m.scrapes.map((s) => ({ intensity: r(s.intensity), length: r(Math.hypot(s.to.x - s.from.x, s.to.y - s.from.y, s.to.z - s.from.z)), outward: { x: r(s.outward.x), z: r(s.outward.z) } })),
    lamps: m.lamps.map(r),
    crack: r(m.crack),
    smoke01: r(m.smoke01),
    fire01: r(m.fire01),
    fx: d.fx ? d.fx.live : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Node side
// ---------------------------------------------------------------------------------------------

async function openGame(browser, server, extra) {
  const context = await browser.newContext({ viewport: { ...VIEW }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 400));
  });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`.slice(0, 400)));
  const query = new URLSearchParams({ car: 'm4', scene: 'lake', tier: opts.tier, hud: '0', d: '640', ...extra });
  if (opts.mood !== null) query.set('mood', opts.mood);
  if (opts.renderer === 'webgl2') query.set('renderer', 'webgl2');
  await page.goto(`${server.url}/?${query}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 600_000, polling: 250 });
  const error = await page.evaluate(() => window.__strada?.error ?? null);
  if (error !== null) throw new Error(`game failed: ${error}`);
  // only the canvas
  await page.evaluate(() => {
    const canvas = window.__stradaTest?.game?.render?.canvas ?? document.querySelector('canvas');
    for (let n = canvas; n !== null && n !== undefined && n !== document.documentElement; n = n.parentElement) n.setAttribute('data-look-keep', '');
    const style = document.createElement('style');
    style.textContent = 'body :not([data-look-keep]) { visibility: hidden !important; }';
    document.head.appendChild(style);
  });
  await waitFrames(page, 60);
  const shape = await page.evaluate(installHelpers);
  const backend = await page.evaluate(() => window.__strada.backend);
  log(`ready: ${backend}, tier ${await page.evaluate(() => window.__strada.tier)}`);
  return { context, page, errors, shape };
}

/** a free camera in the car's frame: eye and target as (forward, up, right) metres from the car's origin */
async function carCamera(page, eye, target, fovDeg = 40) {
  const f = await page.evaluate(() => {
    const root = window.__stradaTest.game.car.model;
    root.updateWorldMatrix(true, false);
    const e = root.matrixWorld.elements;
    return { p: { x: e[12], y: e[13], z: e[14] }, f: { x: e[0], y: e[1], z: e[2] }, u: { x: e[4], y: e[5], z: e[6] }, r: { x: e[8], y: e[9], z: e[10] } };
  });
  const at = (v) => ({ x: f.p.x + f.f.x * v[0] + f.u.x * v[1] + f.r.x * v[2], y: f.p.y + f.f.y * v[0] + f.u.y * v[1] + f.r.y * v[2], z: f.p.z + f.f.z * v[0] + f.u.z * v[1] + f.r.z * v[2] });
  await look(page, 'setFreeCamera', { position: at(eye), target: at(target), fovDeg });
}

const VIEWS = {
  front34L: { eye: [5.0, 1.25, -3.4], target: [1.2, 0.55, 0] },
  front34R: { eye: [5.0, 1.25, 3.4], target: [1.2, 0.55, 0] },
  frontClose: { eye: [4.1, 0.95, -1.5], target: [1.8, 0.55, 0], fov: 38 },
  sideL: { eye: [0.2, 1.1, -5.6], target: [0, 0.6, 0] },
  sideR: { eye: [0.2, 1.1, 5.6], target: [0, 0.6, 0] },
  rear34R: { eye: [-5.2, 1.3, 3.3], target: [-1.3, 0.6, 0] },
  rear34L: { eye: [-5.2, 1.3, -3.3], target: [-1.3, 0.6, 0] },
  topFront: { eye: [5.6, 3.2, -1.6], target: [0.8, 0.6, 0] },
  wide: { eye: [9.5, 3.0, -6.5], target: [0.5, 1.2, 0], fov: 45 },
};

async function shoot(page, name, view, report) {
  const v = VIEWS[view];
  await carCamera(page, v.eye, v.target, v.fov ?? 40);
  await waitFrames(page, 25);
  const file = `${name}-${view}.png`;
  await page.screenshot({ path: path.join(opts.out, file), type: 'png', timeout: 180_000 });
  report.files.push(file);
  log('wrote', file);
}

/** the same spot by default for every photo: the open east shore */
const PHOTO_SPOT = 640;

async function settleAt(page, distance) {
  await look(page, 'setSimulationPaused', false);
  await page.evaluate(([d]) => window.__dmg.moveTo(d, window.__stradaTest.look.roadPoint(d, null).halfWidth / 2), [distance]);
  await waitFrames(page, 50);
  await page.evaluate(() => window.__dmg.velocity({ x: 0, y: 0, z: 0 }));
  await waitFrames(page, 10);
}

/** finds a wall (low and high rays hit, perpendicular, close) on a side of the road */
async function findWall(page, from, to, side, tall) {
  return page.evaluate(([a, b, s, t]) => {
    for (let d = a; d < b; d += 3) {
      const p = window.__dmg.probe(d, s);
      if (p.low === null || !p.low.fixed) continue;
      const facing = -(p.low.normal.x * p.dir.x + p.low.normal.z * p.dir.z);
      if (facing < 0.9 || p.low.toi < p.halfWidth + 0.3 || p.low.toi > p.halfWidth + 3.5) continue;
      if (t && (p.high === null || Math.abs(p.high.toi - p.low.toi) > 0.6)) continue;
      if (!t && p.high !== null && p.high.toi < p.low.toi + 1) continue;
      // the same wall 3 m on either side
      const q1 = window.__dmg.probe(d - 3, s);
      const q2 = window.__dmg.probe(d + 3, s);
      if (q1.low === null || q2.low === null || Math.abs(q1.low.toi - p.low.toi) > 0.4 || Math.abs(q2.low.toi - p.low.toi) > 0.4) continue;
      return { distance: d, toi: p.low.toi, shape: p.low.shape, halfWidth: p.halfWidth };
    }
    return null;
  }, [from, to, side, tall]);
}

/** a crash into the wall at `distance` on `side`: nose first (or tail first) at `kmh` */
async function crash(page, wall, side, kmh, reverse, gap = 1.6) {
  await look(page, 'setSimulationPaused', false);
  await look(page, 'placeCar', wall.distance, 0); // a reset: the car as new
  await page.evaluate(
    ([w, s, v, back, g]) => {
      const L = window.__stradaTest.look;
      const D = window.__dmg;
      const p = L.roadPoint(w.distance, 0);
      const toWall = { x: p.right.x * s, y: 0, z: p.right.z * s };
      const l = Math.hypot(toWall.x, toWall.z);
      toWall.x /= l;
      toWall.z /= l;
      const forward = back ? { x: -toWall.x, y: 0, z: -toWall.z } : toWall;
      const reach = back ? D.spec.rear : D.spec.front;
      const along = w.toi - reach - g;
      const t = D.body().translation();
      D.pose({ x: p.position.x + toWall.x * along, y: t.y + 0.02, z: p.position.z + toWall.z * along }, forward, { x: 0, y: 1, z: 0 });
      window.__dmgCrash = { toWall, v: (v / 3.6) * (back ? -1 : 1), forward, gap: g };
      D.hits.length = 0;
    },
    [wall, side, kmh, reverse, gap],
  );
  await waitFrames(page, 20);
  // hold the approach speed (the wheels start from rest and would brake it) until the nose or the
  // tail is 6 cm from the wall; from there on the crash is the physics' own
  await page.evaluate(async () => {
    const c = window.__dmgCrash;
    const D = window.__dmg;
    const b = D.body();
    const start = b.translation();
    const steps0 = window.__strada.physicsSteps;
    for (;;) {
      await new Promise((r) => requestAnimationFrame(r));
      const t = b.translation();
      const travelled = (t.x - start.x) * c.toWall.x + (t.z - start.z) * c.toWall.z;
      if (c.gap - travelled < 0.06 || D.hits.length > 0 || window.__strada.physicsSteps - steps0 > 2400) break;
      const v = b.linvel();
      b.setLinvel({ x: c.forward.x * c.v, y: v.y, z: c.forward.z * c.v }, true);
    }
  });
  const s0 = await page.evaluate(() => window.__strada.physicsSteps);
  await page.waitForFunction((target) => window.__strada.physicsSteps >= target, s0 + 300, { timeout: 300_000, polling: 100 });
  return page.evaluate(() => window.__dmg.hits.slice());
}

async function main() {
  const report = { opts, started: new Date().toISOString(), steps: {}, files: [], errors: [] };
  let server = null;
  let browser = null;
  const cleanup = async () => {
    server?.kill();
    if (browser !== null) await browser.close().catch(() => undefined);
    if (server !== null) await server.stop().catch(() => undefined);
  };
  process.on('SIGINT', () => void cleanup().finally(() => process.exit(130)));
  process.on('exit', () => server?.kill('SIGKILL'));
  try {
    server = await startServer({ dev: false, dist: opts.dist, port: opts.port });
    browser = await chromium.launch({ channel: 'chrome', headless: !opts.headed, args: [...CHROME_ARGS], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });

    // --- frame times through a first crash (a fresh page: nothing has been damaged before) ---
    if (opts.frames) {
      const { context, page, errors } = await openGame(browser, server, {});
      const wall = await findWall(page, 200, 1400, -1, true);
      report.frameWall = wall;
      if (wall === null) throw new Error('no wall found for the frame run');
      // the 2k textures stream in after the first frames: measure once they are in and the GPU is warm
      await Promise.race([look(page, 'streamingDone'), sleep(120_000)]);
      await look(page, 'placeCar', wall.distance, 0);
      await waitFrames(page, 600);
      const result = await page.evaluate(async ([w]) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const L = window.__stradaTest.look;
        const D = window.__dmg;
        const stamps = [];
        let on = true;
        const tick = (t) => {
          stamps.push(t);
          if (on) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        await sleep(5000);
        // the same staging as the captures: nose to the wall, 1.6 m to go, 38 km/h
        const p = L.roadPoint(w.distance, 0);
        const s = -1;
        const toWall = { x: p.right.x * s, y: 0, z: p.right.z * s };
        const l = Math.hypot(toWall.x, toWall.z);
        toWall.x /= l;
        toWall.z /= l;
        const t = D.body().translation();
        const along = w.toi - D.spec.front - 1.6;
        D.pose({ x: p.position.x + toWall.x * along, y: t.y + 0.02, z: p.position.z + toWall.z * along }, toWall, { x: 0, y: 1, z: 0 });
        await sleep(400);
        const crashAt = stamps.length;
        const b = D.body();
        const start = b.translation();
        for (let i = 0; i < 600; i++) {
          const t = b.translation();
          if (1.6 - ((t.x - start.x) * toWall.x + (t.z - start.z) * toWall.z) < 0.25 || D.hits.length > 0) break;
          const v = b.linvel();
          b.setLinvel({ x: toWall.x * (38 / 3.6), y: v.y, z: toWall.z * (38 / 3.6) }, true);
          await new Promise((r) => requestAnimationFrame(r));
        }
        await sleep(8000);
        on = false;
        const d = [];
        for (let i = 1; i < stamps.length; i++) d.push(stamps[i] - stamps[i - 1]);
        return { intervals: d, crashAt, hits: D.hits.slice(), live: { frameMs: window.__strada.frameMs, gpuMs: window.__strada.gpuMs, renderScale: window.__strada.renderScale, tier: window.__strada.tier, drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles } };
      }, [wall]);
      const summary = (xs) => {
        const s = [...xs].sort((a, b) => a - b);
        const q = (f) => +s[Math.min(s.length - 1, Math.floor(f * s.length))].toFixed(2);
        return { frames: xs.length, mean: +(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)).toFixed(2), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: +Math.max(...xs).toFixed(2), over20ms: xs.filter((x) => x > 20).length, over33ms: xs.filter((x) => x > 33.4).length };
      };
      const before = result.intervals.slice(0, result.crashAt - 1);
      const around = result.intervals.slice(result.crashAt - 1, result.crashAt + 60);
      const after = result.intervals.slice(result.crashAt + 60);
      report.frames = { before: summary(before), crash1s: summary(around), after: summary(after), hits: result.hits, live: result.live, damage: await page.evaluate(damageState) };
      writeFileSync(path.join(opts.out, 'frames.json'), JSON.stringify({ ...report.frames, intervals: result.intervals, crashAt: result.crashAt }, null, 1));
      log('frames', JSON.stringify(report.frames));
      report.errors.push(...errors);
      await context.close();
      if (opts.framesOnly) return report;
    }

    const { context, page, errors } = await openGame(browser, server, { traffic: opts.steps.includes('traffic') ? '1' : '0' });
    const wall = await findWall(page, 200, 1400, -1, true);
    report.wall = wall;
    log('wall', JSON.stringify(wall));
    if (wall === null) throw new Error('no rock face found');

    const front = async (name, kmh, views) => {
      const hits = await crash(page, wall, -1, kmh, false);
      const state = await page.evaluate(damageState);
      report.steps[name] = { kmh, hits, damage: state };
      log(name, JSON.stringify(report.steps[name]));
      await settleAt(page, PHOTO_SPOT);
      await look(page, 'setSimulationPaused', true);
      for (const v of views) await shoot(page, name, v, report);
      await look(page, 'setSimulationPaused', false);
    };

    if (opts.steps.includes('cockpit')) {
      // the undamaged cockpit in this mood (camera view 2), parked at the photo spot
      await look(page, 'placeCar', PHOTO_SPOT, null);
      await look(page, 'setFreeCamera', null);
      await page.keyboard.press('Digit2');
      await waitFrames(page, 60);
      const file = `cockpit-${opts.mood ?? 'default'}.png`;
      await page.screenshot({ path: path.join(opts.out, file), type: 'png', timeout: 180_000 });
      report.files.push(file);
      report.steps.cockpit = await page.evaluate(() => ({ mood: new URLSearchParams(location.search).get('mood'), view: window.__strada.play?.view ?? null }));
      await page.keyboard.press('Digit1');
      await waitFrames(page, 20);
    }
    if (opts.steps.includes('light')) await front('light', 9, ['front34L', 'frontClose']);
    if (opts.steps.includes('medium')) await front('medium', 22, ['front34L', 'frontClose', 'front34R']);
    if (opts.steps.includes('heavy')) {
      const hits = await crash(page, wall, -1, 45, false);
      report.steps.heavy = { kmh: 45, hits, damage: await page.evaluate(damageState) };
      log('heavy', JSON.stringify(report.steps.heavy));
      await settleAt(page, PHOTO_SPOT);
      await look(page, 'setSimulationPaused', true);
      for (const v of ['front34L', 'frontClose', 'front34R', 'topFront']) await shoot(page, 'heavy', v, report);
      await look(page, 'setSimulationPaused', false);
      // smoke and (after a severe hit) fire take a few seconds
      await waitFrames(page, 240);
      report.steps.heavy.later = await page.evaluate(damageState);
      await shoot(page, 'heavy-later', 'wide', report);
      await shoot(page, 'heavy-later', 'front34L', report);
      // the cockpit
      await look(page, 'setFreeCamera', null);
      await page.keyboard.press('Digit2');
      await waitFrames(page, 40);
      await page.screenshot({ path: path.join(opts.out, 'heavy-cockpit.png'), type: 'png', timeout: 180_000 });
      report.files.push('heavy-cockpit.png');
      await page.keyboard.press('Digit1');
      await waitFrames(page, 20);
    }

    if (opts.steps.includes('scrape')) {
      // a guard rail on the right (the water side): the car rubs its right side along it at 60 km/h
      const rail = await findWall(page, 300, 2400, 1, false);
      report.rail = rail;
      log('rail', JSON.stringify(rail));
      if (rail !== null) {
        await look(page, 'placeCar', rail.distance - 26, rail.halfWidth - 1.25);
        await look(page, 'setFreeCamera', null);
        await waitFrames(page, 20);
        const during = await page.evaluate(async () => {
          const L = window.__stradaTest.look;
          const road = window.__stradaTest.game.world.road;
          const D = window.__dmg;
          const b = D.body();
          const fx = window.__stradaTest.game.car.damage.fx;
          let most = 0;
          for (let i = 0; i < 150; i++) {
            const t = b.translation();
            const near = road.closest({ x: t.x, y: t.y, z: t.z });
            const p = L.roadPoint(near.distance, near.lateral);
            const v = b.linvel();
            // along the road at 60 km/h, pressed towards the rail at 1.2 m/s
            b.setLinvel({ x: p.tangent.x * 16.7 + p.right.x * 1.2, y: v.y, z: p.tangent.z * 16.7 + p.right.z * 1.2 }, true);
            await new Promise((r) => requestAnimationFrame(r));
            most = Math.max(most, fx.live.sparks);
            if (i > 40 && fx.live.sparks > 40) break;
          }
          return most;
        });
        await look(page, 'setSimulationPaused', true);
        report.steps.scrape = { during: await page.evaluate(damageState), sparksSeen: during };
        await waitFrames(page, 5);
        await page.screenshot({ path: path.join(opts.out, 'scrape-chase-sparks.png'), type: 'png', timeout: 180_000 });
        report.files.push('scrape-chase-sparks.png');
        await shoot(page, 'scrape-sparks', 'sideR', report);
        await shoot(page, 'scrape-sparks', 'front34R', report);
        await look(page, 'setFreeCamera', null);
        await look(page, 'setSimulationPaused', false);
        await waitFrames(page, 120);
        report.steps.scrape.after = await page.evaluate(damageState);
        log('scrape', JSON.stringify(report.steps.scrape));
        await settleAt(page, PHOTO_SPOT);
        await look(page, 'setSimulationPaused', true);
        for (const v of ['sideR', 'front34R', 'rear34R']) await shoot(page, 'scrape', v, report);
        await look(page, 'setSimulationPaused', false);
      }
    }

    if (opts.steps.includes('rear')) {
      const hits = await crash(page, wall, -1, 24, true);
      report.steps.rear = { kmh: 24, hits, damage: await page.evaluate(damageState) };
      log('rear', JSON.stringify(report.steps.rear));
      await settleAt(page, PHOTO_SPOT);
      await look(page, 'setSimulationPaused', true);
      for (const v of ['rear34L', 'rear34R']) await shoot(page, 'rear', v, report);
      await look(page, 'setSimulationPaused', false);
    }

    if (opts.steps.includes('traffic')) {
      // a car going our way stops behind the M4, which then reverses into its nose at 15 km/h
      await look(page, 'setFreeCamera', null);
      const staged = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const T = window.__stradaTraffic;
        const L = window.__stradaTest.look;
        const D = window.__dmg;
        if (!T) return null;
        const c = T.sim.cars.find((x) => x.dir === 1 && x.mode === 'drive');
        if (c === undefined) return null;
        L.placeCar(c.s + 30, null);
        for (let i = 0; i < 300 && !(c.v < 0.2 && c.mode === 'drive'); i++) await sleep(50);
        const waited = { v: +c.v.toFixed(2), gap: +T.sim.delta(c.s, window.__stradaTest.game.world.road.closest(D.body().translation()).distance).toFixed(2) };
        D.hits.length = 0;
        const hits0 = T.stats().hits;
        const b = D.body();
        for (let i = 0; i < 600 && T.stats().hits === hits0; i++) {
          const q = b.rotation();
          const f = { x: 1 - 2 * (q.y * q.y + q.z * q.z), z: 2 * (q.x * q.z - q.w * q.y) };
          const v = b.linvel();
          b.setLinvel({ x: -f.x * 4.2, y: v.y, z: -f.z * 4.2 }, true);
          await new Promise((r) => requestAnimationFrame(r));
        }
        await sleep(700);
        return { id: c.id, waited, hits: D.hits.slice(), trafficHits: T.stats().hits - hits0, mode: c.mode, lamps: Array.from(T.damage.lamps.slice(c.id * 4, c.id * 4 + 4)).map((x) => +x.toFixed(2)), depth: +T.damage.dents[c.id * 8 + 7].toFixed(3) };
      });
      report.steps.traffic = staged;
      log('traffic', JSON.stringify(staged));
      if (staged !== null && staged.trafficHits > 0) {
        await look(page, 'setSimulationPaused', true);
        // our car out of the picture, the other car photographed from ahead (it waits with its hazard lamps on)
        await page.evaluate(() => (window.__stradaTest.game.car.model.visible = false));
        const pose = await page.evaluate(([id]) => {
          const car = window.__stradaTraffic.sim.cars[id];
          const p = window.__stradaTest.look.roadPoint(car.s, car.lat);
          return { p: p.position, t: p.tangent, r: p.right };
        }, [staged.id]);
        const at = (a, u, r) => ({ x: pose.p.x + pose.t.x * a + pose.r.x * r, y: pose.p.y + u, z: pose.p.z + pose.t.z * a + pose.r.z * r });
        await look(page, 'setFreeCamera', { position: at(6.2, 1.4, -3.2), target: at(1.4, 0.7, 0), fovDeg: 38 });
        await waitFrames(page, 25);
        await page.screenshot({ path: path.join(opts.out, 'traffic-front34.png'), type: 'png', timeout: 180_000 });
        report.files.push('traffic-front34.png');
        await look(page, 'setFreeCamera', { position: at(4.4, 1.0, 1.4), target: at(1.8, 0.65, 0), fovDeg: 38 });
        await waitFrames(page, 25);
        await page.screenshot({ path: path.join(opts.out, 'traffic-frontClose.png'), type: 'png', timeout: 180_000 });
        report.files.push('traffic-frontClose.png');
        await page.evaluate(() => (window.__stradaTest.game.car.model.visible = true));
        await look(page, 'setFreeCamera', null);
        await look(page, 'setSimulationPaused', false);
        // and the M4's own tail after it
        await settleAt(page, PHOTO_SPOT);
        await look(page, 'setSimulationPaused', true);
        await shoot(page, 'traffic-m4', 'rear34R', report);
        await look(page, 'setSimulationPaused', false);
      }
    }

    if (opts.steps.includes('repair')) {
      await settleAt(page, PHOTO_SPOT);
      report.steps.beforeRepair = await page.evaluate(damageState);
      await look(page, 'setFreeCamera', null);
      await page.keyboard.press('KeyR');
      await waitFrames(page, 30);
      report.steps.afterRepair = await page.evaluate(damageState);
      await settleAt(page, PHOTO_SPOT);
      await look(page, 'setSimulationPaused', true);
      for (const v of ['front34L', 'rear34R']) await shoot(page, 'repaired', v, report);
      await look(page, 'setSimulationPaused', false);
    }
    report.errors.push(...errors);
    await context.close();
    return report;
  } finally {
    report.finished = new Date().toISOString();
    writeFileSync(path.join(opts.out, 'report.json'), JSON.stringify(report, null, 1));
    await cleanup();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error('[damage]', error instanceof Error ? error.stack : String(error));
    process.exit(1);
  },
);
