#!/usr/bin/env node
/**
 * The traffic in the real game: boots the lake scene in Chrome (Vite dev server on the working
 * tree, or a test-mode bundle), stages situations through window.__stradaTraffic and the look
 * harness's hooks (window.__stradaTest.look), measures, and photographs them.
 *
 *   node dev/traffic/check.mjs --port 5206 --do boot,follow,oncoming,hit --out test-results/traffic/run1
 *   node dev/traffic/check.mjs --port 5206 --do lap --out test-results/traffic/lap
 *
 * Steps (--do, in this order):
 *   boot      where the cars are, the counters, a chase picture at the start
 *   follow    the player 40 m behind a car going its way, autopilot on: the gap it keeps (chase + cockpit pictures)
 *   oncoming  a car coming the other way passes the player: pictures as it closes and as it passes
 *   hit       the autopilot (told the car is 9 m further on) bumps a stopped car: what the car does, pictures
 *   gallery   every kind of car standing in its lane, from three sides (free camera)
 *   lap       one whole lap on the autopilot with the traffic: impacts, stuck, closest gaps, cars met
 *   dusk      (with --query mood=dusk) the lamps at dusk: a car ahead and one coming
 * Options: --port (required; not 4173) --out <dir> --tier medium --query <extra query> --bundle (build a
 * test-mode bundle instead of the dev server) --headed --viewport 1440x900 --dpr 1
 *
 * Writes one PNG per picture and report.json; stops its server and browser at the end.
 */
import { chromium } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS, parseArgs } from '../look/lib.ts';
import { look, startServer, waitFrames } from '../cargame/capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[traffic ${new Date().toTimeString().slice(0, 8)}]`, ...a);
const round = (x, d = 2) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);

const args = parseArgs(process.argv.slice(2), { values: ['port', 'out', 'tier', 'query', 'do', 'viewport', 'dpr', 'lap-seconds'], flags: ['bundle', 'headed'] });
const port = Number(args.values.port);
if (!Number.isInteger(port) || port === 4173) throw new Error('--port <n> is required (not 4173)');
const out = path.resolve(ROOT, args.values.out ?? 'test-results/traffic/check');
const tier = args.values.tier ?? 'medium';
const steps = (args.values.do ?? 'boot').split(',').map((s) => s.trim()).filter(Boolean);
const [vw, vh] = (args.values.viewport ?? '1440x900').split('x').map(Number);
const dpr = Number(args.values.dpr ?? '1');
mkdirSync(out, { recursive: true });

const report = { started: new Date().toISOString(), tier, query: args.values.query ?? '', steps: {}, console: { errors: [], warnings: [] } };

let server = null;
let browser = null;
const stopAll = async () => {
  await browser?.close().catch(() => undefined);
  browser = null;
  await server?.stop().catch(() => undefined);
  server = null;
};
process.on('SIGINT', () => void stopAll().then(() => process.exit(130)));
process.on('SIGTERM', () => void stopAll().then(() => process.exit(143)));

// ---------------------------------------------------------------------------------------------
// page helpers
// ---------------------------------------------------------------------------------------------

/** the traffic's cars as plain data */
const cars = (page) =>
  page.evaluate(() => {
    const t = window.__stradaTraffic;
    return t.sim.cars.map((c) => ({ id: c.id, vehicle: t.sim.vehicles[c.vehicle].file, dir: c.dir, s: c.s, lat: c.lat, v: c.v, mode: c.mode, leader: c.leader, leaderGap: c.leaderGap }));
  });

const player = (page) => page.evaluate(() => ({ ...window.__stradaTraffic.player }));

/** puts car `id` at road distance s in its lane (or at lat), at speed v, in mode drive */
const putCar = (page, id, s, dir, v, lat = null, cruise = null) =>
  page.evaluate(
    ([i, s0, d, v0, l, c]) => {
      const sim = window.__stradaTraffic.sim;
      const car = sim.cars[i];
      car.dir = d;
      car.s = sim.wrap(s0);
      car.lat = l ?? sim.laneCentre(car);
      car.latTarget = sim.laneCentre(car);
      car.latV = 0;
      car.v = v0;
      car.mode = 'drive';
      car.yawOff = 0;
      car.yawRate = 0;
      car.timer = 0;
      car.blocked = 0;
      car.passing = -1;
      car.hazard = false;
      car.prevS = car.s;
      car.prevLat = car.lat;
      car.prevYawOff = 0;
      car.jumped = true;
      car.sinceMoved = 0;
      if (c !== null) car.cruise = c;
    },
    [id, s, dir, v, lat, cruise],
  );

/** moves every other car far from `s` (so a staged scene is not disturbed) */
const clearRoad = (page, s, keep) =>
  page.evaluate(
    ([s0, k]) => {
      const sim = window.__stradaTraffic.sim;
      let n = 0;
      for (const car of sim.cars) {
        if (k.includes(car.id)) continue;
        car.s = sim.wrap(s0 + 2400 + n * 90);
        car.prevS = car.s;
        car.lat = sim.laneCentre(car);
        car.prevLat = car.lat;
        car.mode = 'drive';
        car.jumped = true;
        car.sinceMoved = -1e9; // not moved back by the out-of-sight shuffle during the staging
        n += 1;
      }
    },
    [s, keep],
  );

const releaseAll = (page) => page.evaluate(() => { for (const c of window.__stradaTraffic.sim.cars) c.sinceMoved = 0; });

const setView = (page, view) => page.evaluate((v) => window.__stradaTest.game.cameras.setView(v), view);

async function shot(page, name, settle = 40) {
  await look(page, 'setSimulationPaused', true);
  await waitFrames(page, settle);
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  await look(page, 'setSimulationPaused', false);
  log('picture', path.relative(ROOT, file));
  return path.relative(ROOT, file);
}

/** seconds of real time, sampling `probe` every `every` ms */
async function watch(page, seconds, every, probe) {
  const samples = [];
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    samples.push(await probe());
    await sleep(every);
  }
  return samples;
}

const apState = (page) =>
  page.evaluate(() => {
    const g = window.__stradaTest.game;
    const t = g.autopilot.telemetry();
    const o = g.autopilot.lastObstacle;
    return { engaged: g.autopilot.engaged, speed: g.car.state().speedMps, phase: t.phase, stuck: t.stuck, distance: t.distance, laneError: t.laneError, gap: o ? o.gap : null, leadSpeed: o ? o.speed : null };
  });

// ---------------------------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------------------------

try {
  if (args.flags.bundle) {
    const dist = path.join(ROOT, 'test-results/traffic/dist');
    log('building a test-mode bundle');
    const r = spawnSync(process.execPath, [VITE, 'build', '--mode', 'e2e', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('build failed');
    server = await startServer({ port, dev: false, dist });
  } else {
    server = await startServer({ port, dev: true });
  }
  browser = await chromium.launch({ channel: 'chrome', headless: !args.flags.headed, args: [...CHROME_ARGS], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') report.console.errors.push(m.text().slice(0, 500));
    else if (m.type() === 'warning') report.console.warnings.push(m.text().slice(0, 500));
  });
  page.on('pageerror', (e) => report.console.errors.push(`uncaught: ${e.message}`.slice(0, 500)));
  const query = new URLSearchParams(`scene=lake&hud=0&tier=${tier}${args.values.query ? `&${args.values.query}` : ''}`);
  const url = `${server.url}/?${query}`;
  log('opening', url);
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 600_000, polling: 250 });
  const error = await page.evaluate(() => window.__strada.error);
  if (error) throw new Error(`game failed: ${error}`);
  report.bootSeconds = round((Date.now() - t0) / 1000, 1);
  const hasTraffic = await page.evaluate(() => window.__stradaTraffic !== undefined);
  report.traffic = hasTraffic;
  log('ready in', report.bootSeconds, 's; traffic', hasTraffic);
  await page.evaluate(() => {
    // the HUD off, as the look harness does
    const style = document.createElement('style');
    style.textContent = '#hud, .hud, [data-hud] { display: none !important; }';
    document.head.appendChild(style);
  });
  await waitFrames(page, 60);

  if (steps.includes('boot') && hasTraffic) {
    const s = await page.evaluate(() => window.__stradaTraffic.stats());
    const list = await cars(page);
    const p = await player(page);
    const frame = await page.evaluate(() => ({ drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles, renderScale: window.__strada.renderScale }));
    report.steps.boot = { stats: s, player: { distance: round(p.distance), lateral: round(p.lateral) }, cars: list.map((c) => ({ ...c, s: round(c.s, 0), lat: round(c.lat), v: round(c.v * 3.6, 0) })), frame };
    report.steps.boot.picture = await shot(page, 'boot-chase');
    log('boot', JSON.stringify(s));
  }

  if (steps.includes('follow') && hasTraffic) {
    const spot = 380;
    await clearRoad(page, spot, [0]);
    await putCar(page, 0, spot + 45, 1, 12, null, 12);
    await look(page, 'placeCar', spot, null);
    await page.evaluate(() => window.__stradaTest.game.cameras.snap());
    await look(page, 'setAutopilot', true);
    await setView(page, 'chase');
    const samples = await watch(page, 30, 250, () => apState(page));
    const gaps = samples.filter((x) => x.gap !== null).map((x) => x.gap);
    const late = samples.slice(-20);
    report.steps.follow = {
      minGap: round(Math.min(...gaps)),
      settledGap: round(late.reduce((a, x) => a + (x.gap ?? 0), 0) / late.length),
      settledSpeedKmh: round((late.reduce((a, x) => a + x.speed, 0) / late.length) * 3.6, 1),
      leadSpeedKmh: round(12 * 3.6, 1),
      stuck: samples.some((x) => x.stuck),
      samples: samples.filter((_, i) => i % 8 === 0).map((x) => ({ gap: round(x.gap), kmh: round(x.speed * 3.6, 1), lead: round(x.leadSpeed, 1) })),
    };
    report.steps.follow.chase = await shot(page, 'follow-chase');
    await setView(page, 'cockpit');
    report.steps.follow.cockpit = await shot(page, 'follow-cockpit');
    await setView(page, 'chase');
    log('follow', JSON.stringify({ minGap: report.steps.follow.minGap, settledGap: report.steps.follow.settledGap, kmh: report.steps.follow.settledSpeedKmh }));
  }

  if (steps.includes('oncoming') && hasTraffic) {
    const spot = 300;
    await clearRoad(page, spot, [1]);
    await look(page, 'placeCar', spot, null);
    await page.evaluate(() => window.__stradaTest.game.cameras.snap());
    await look(page, 'setAutopilot', true);
    await putCar(page, 1, spot + 330, -1, 16, null, 16);
    // wait until the oncoming car is 60 m and then 12 m off, picture each
    const distanceTo = () => page.evaluate(() => { const t = window.__stradaTraffic; return t.sim.delta(t.player.distance, t.sim.cars[1].s); });
    const pictures = {};
    let closest = Infinity;
    const passLats = [];
    for (let i = 0; i < 400; i++) {
      const d = await distanceTo();
      closest = Math.min(closest, Math.abs(d));
      const c = (await cars(page))[1];
      if (Math.abs(d) < 15) passLats.push(c.lat);
      if (d < 70 && pictures.far === undefined) pictures.far = await shot(page, 'oncoming-chase-70m', 30);
      if (d < 18 && pictures.near === undefined) {
        await setView(page, 'cockpit');
        pictures.near = await shot(page, 'oncoming-cockpit-18m', 30);
        await setView(page, 'chase');
      }
      if (d < -10) break;
      await sleep(100);
    }
    const p = await player(page);
    report.steps.oncoming = { pictures, playerLateral: round(p.lateral), oncomingLateralWhilePassing: passLats.map((x) => round(x)), lateralGapM: passLats.length ? round(Math.min(...passLats.map((l) => Math.abs(l - p.lateral))) - 1.9) : null };
    log('oncoming', JSON.stringify(report.steps.oncoming));
  }

  if (steps.includes('hit') && hasTraffic) {
    // the autopilot drives up to a stopped car, told the car stands `overrun` m further on than it
    // does: it arrives braking and touches it at a walking pace to about 15 km/h
    const spot = 400;
    const overrun = Number(process.env.TRAFFIC_HIT_OVERRUN ?? '9');
    await look(page, 'setAutopilot', false);
    await clearRoad(page, spot, [2]);
    await putCar(page, 2, spot + 70, 1, 0, null, 0.0001);
    await look(page, 'placeCar', spot, null);
    await page.evaluate(() => window.__stradaTest.game.cameras.snap());
    await setView(page, 'chase');
    await page.evaluate((extra) => {
      const g = window.__stradaTest.game;
      const t = window.__stradaTraffic;
      window.__trafficImpacts = [];
      g.car.onImpact((e) => window.__trafficImpacts.push({ strength: e.strength01, zone: e.zone, kmh: g.car.state().speedMps * 3.6 }));
      g.autopilot.setObstacleSource((state, distance) => {
        const o = t.obstacleAhead(state, distance);
        return o === null ? null : { gap: o.gap + extra, speed: o.speed };
      });
    }, overrun);
    await look(page, 'setAutopilot', true);
    const before = (await cars(page))[2];
    const trace = [];
    const t0 = Date.now();
    let picture = null;
    let contactKmh = null;
    for (let i = 0; i < 260; i++) {
      const c = (await cars(page))[2];
      const st = await apState(page);
      trace.push({ t: round((Date.now() - t0) / 1000, 1), mode: c.mode, ds: round(c.s - before.s), lat: round(c.lat), kmh: round(c.v * 3.6, 1), playerKmh: round(st.speed * 3.6, 1), gap: round(st.gap) });
      if (c.mode === 'hit' && picture === null) {
        contactKmh = round(st.speed * 3.6, 1);
        picture = await shot(page, 'hit-contact', 20);
      }
      if (c.mode === 'wait' && trace.filter((x) => x.mode === 'wait').length === 5) await shot(page, 'hit-wait', 20);
      await sleep(100);
    }
    await page.evaluate(() => {
      const g = window.__stradaTest.game;
      g.autopilot.setObstacleSource(window.__stradaTraffic.obstacleAhead);
    });
    const after = await shot(page, 'hit-after', 30);
    const imp = await page.evaluate(() => window.__trafficImpacts);
    const stats = await page.evaluate(() => window.__stradaTraffic.stats());
    report.steps.hit = { overrun, contactKmh, modes: [...new Set(trace.map((x) => x.mode))], stats, trace: trace.filter((_, i) => i % 5 === 0), playerImpacts: imp, pictures: [picture, after] };
    log('hit', JSON.stringify({ contactKmh, modes: report.steps.hit.modes, impacts: imp.length }));
  }

  if (steps.includes('gallery') && hasTraffic) {
    // every kind of car, standing in its lane, from the front and the back three-quarters
    const spot = 250;
    await look(page, 'setAutopilot', false);
    const list = await cars(page);
    const kinds = [...new Set(list.map((c) => c.vehicle))];
    const pictures = [];
    for (const kind of kinds) {
      const car = list.find((c) => c.vehicle === kind);
      await clearRoad(page, spot, [car.id]);
      await putCar(page, car.id, spot, 1, 0, null, 0.0001);
      await look(page, 'placeCar', spot - 120, null);
      await waitFrames(page, 10);
      const rp = await look(page, 'roadPoint', spot, 1.7);
      const P = rp.position, T = rp.tangent, R = rp.right;
      const at = (f, r, u) => ({ x: P.x + T.x * f + R.x * r, y: P.y + u, z: P.z + T.z * f + R.z * r });
      for (const [name, pos] of [['front34', at(6.5, -4.2, 1.5)], ['rear34', at(-6.5, -3.8, 1.6)], ['side', at(0.2, -7.5, 1.0)]]) {
        await look(page, 'setFreeCamera', { position: pos, target: at(0, 0, 0.75), fovDeg: 40 });
        pictures.push(await shot(page, `gallery-${kind.replace('.glb', '')}-${name}`, 35));
      }
      await look(page, 'setFreeCamera', null);
    }
    report.steps.gallery = { pictures };
  }

  if (steps.includes('dusk') && hasTraffic) {
    const spot = 380;
    await clearRoad(page, spot, [0, 1]);
    await putCar(page, 0, spot + 28, 1, 10, null, 10);
    await putCar(page, 1, spot + 140, -1, 14, null, 14);
    await look(page, 'placeCar', spot, null);
    await page.evaluate(() => window.__stradaTest.game.cameras.snap());
    await look(page, 'setAutopilot', true);
    await sleep(3000);
    report.steps.dusk = { pictures: [await shot(page, 'lamps-chase')] };
  }

  if (steps.includes('lap') && hasTraffic) {
    await releaseAll(page);
    await look(page, 'placeCar', 70, null);
    await page.evaluate(() => window.__stradaTest.game.cameras.snap());
    await look(page, 'setAutopilot', true);
    await setView(page, 'chase');
    await page.evaluate(() => {
      const g = window.__stradaTest.game;
      window.__lapImpacts = [];
      g.car.onImpact((e) => window.__lapImpacts.push({ strength: e.strength01, zone: e.zone, at: window.__stradaTraffic.player.distance }));
    });
    const lapSeconds = Number(args.values['lap-seconds'] ?? '345');
    const startStats = await page.evaluate(() => window.__stradaTraffic.stats());
    let travelled = 0;
    let last = null;
    let minGap = Infinity;
    let following = 0;
    let stuck = false;
    const met = new Set();
    const samples = await watch(page, lapSeconds, 500, async () => {
      const st = await apState(page);
      const near = await page.evaluate(() => {
        const t = window.__stradaTraffic;
        return t.sim.cars.filter((c) => Math.abs(t.sim.delta(t.player.distance, c.s)) < 40).map((c) => ({ id: c.id, dir: c.dir }));
      });
      for (const c of near) met.add(`${c.id}:${c.dir}`);
      if (last !== null) {
        let d = st.distance - last;
        if (d < -2000) d += 5348.5;
        if (d > 0 && d < 100) travelled += d;
      }
      last = st.distance;
      if (st.gap !== null) {
        minGap = Math.min(minGap, st.gap);
        following += 0.5;
      }
      if (st.stuck) stuck = true;
      return { ...st, near: near.length };
    });
    const imp = await page.evaluate(() => window.__lapImpacts);
    const endStats = await page.evaluate(() => window.__stradaTraffic.stats());
    const frames = await page.evaluate(() => ({ drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles }));
    report.steps.lap = {
      seconds: lapSeconds, travelledM: round(travelled, 0), engagedAtEnd: samples.at(-1)?.engaged, stuck,
      impacts: imp, trafficHits: endStats.hits - startStats.hits, passes: endStats.passes - startStats.passes, moves: endStats.moves - startStats.moves,
      autopilotFollowingSeconds: following, closestGapM: round(minGap), carsMetWithin40m: met.size,
      maxLaneErrorM: round(Math.max(...samples.map((x) => Math.abs(x.laneError)))), meanKmh: round((travelled / lapSeconds) * 3.6, 1), frame: frames,
    };
    report.steps.lap.picture = await shot(page, 'lap-end');
    log('lap', JSON.stringify(report.steps.lap));
  }
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error('[traffic]', report.error);
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
  await stopAll();
  log('report', path.relative(ROOT, path.join(out, 'report.json')));
}
