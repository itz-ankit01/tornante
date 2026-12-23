#!/usr/bin/env node
/**
 * The car in the game: one command that boots the real game with a car from the registry
 * (src/config/cars.ts), checks with numbers that it stands on the road, and photographs it
 * through the game's own cameras and a set of free-camera beauty views. See dev/cargame/README.md.
 *
 *   node dev/cargame/capture.mjs --car m4 --scene lake
 *
 * It builds a test-mode bundle into test-results/cargame/dist-<tag>/, serves it with
 * `vite preview`, drives Chrome through window.__stradaTest (the look harness's hooks), reads back
 * from window.__strada.car which car is really on screen, and writes one PNG per view,
 * sheet.png and report.json. The server and the browser are always shut down again.
 *
 * Exit codes: 0 fine · 1 a view or a check failed (or a usage error) · 2 the car on screen is not
 * the car that was asked for (the game fell back to the built-in car) and --allow-fallback was
 * not given.
 */
import { chromium } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHROME_ARGS, SCENE_NAMES, TIER_NAMES, captureProblems, imageStats, parseArgs, parseInteger, parseList, parseNumber, sanitizeTag, wrapDistance } from '../look/lib.ts';
import { decodePng, subsample } from '../look/png.ts';
import { CARS, CAR_IDS, DEFAULT_CAR_ID } from '../../src/config/cars.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');
/** the look harness's dev-server configuration: hot reload and the file watcher off */
const DEV_CONFIG = 'dev/look/vite.dev.config.ts';

export const VIEW_NAMES = ['chase', 'chase-drive', 'cockpit', 'roadside', 'front34', 'rear34', 'side', 'front-low', 'wheel', 'wheel-lit', 'top34', 'lights'];
const RENDERERS = ['webgpu', 'webgl2'];
const DEFAULT_PORT = 5196;
/** capture size, CSS pixels (the PNG is this times --dpr) */
const VIEW = { width: 1600, height: 900 };
const PHYSICS_HZ = 120;
const BOOT_TIMEOUT_MS = 10 * 60_000;

/**
 * Where the car is photographed. The lake spot is the one the look harness uses for its
 * `chase-lake` view (LAKE.chaseLake in dev/look/capture.mjs): the open east shore, the water
 * behind the guardrail on the driver's right, a rock cutting on the hill side and the mountain
 * ahead. The forest spot is the look harness's reference spot.
 */
const SPOTS = { lake: 640, forest: 425 };
/**
 * Where the chase-drive view is photographed. The lake's photo spot lies in a bend the autopilot
 * takes at 52 km/h (3 m/s² sideways on a 71 m radius); the straight before it lets the car reach
 * the speed asked for, with the same water, guardrail and mountain around it.
 */
const DRIVE_SPOTS = { lake: 500, forest: 425 };
/** the autopilot starts this far before the drive spot, from rest */
const DRIVE_RUN_UP = 330;

const USAGE = `Usage: node dev/cargame/capture.mjs [options]

  --car <id>            ${CAR_IDS.join(' | ')} (default ${DEFAULT_CAR_ID})
  --scene <name>        lake (default) or forest
  --mood <name>         dusk | day | golden | rain | night: the lake's mood (adds ?mood=; default: the game's own choice)
  --tier <name>         ${TIER_NAMES.join(' | ')} (default high)
  --renderer <name>     webgpu (default) or webgl2
  --port <n>            port for the server (default ${DEFAULT_PORT}; 4173 is refused)
  --out <dir>           output folder (default test-results/cargame/<tag>)
  --tag <name>          names the run and its bundle folder (default <car>-<scene>[-webgl2])
  --allow-fallback      photograph the built-in car when the requested car cannot be loaded,
                        labelled as a fallback (without it that is an error, exit code 2)
  --views <list>        ${VIEW_NAMES.join(', ')}
                        comma-separated, "all" or "none" (default all)
  --spot <metres>       road distance of the photo spot (default lake ${SPOTS.lake}, forest ${SPOTS.forest})
  --drive-spot <metres> road distance where chase-drive is photographed (default lake ${DRIVE_SPOTS.lake}, forest ${DRIVE_SPOTS.forest})
  --drive-kmh <n>       speed the autopilot is asked for in chase-drive and roadside (default 80)
  --settle <frames>     frames a still view settles before the screenshot (default 45)
  --dpr <n>             device pixel ratio of the captures (default 1)
  --no-checks           skip the measurements (wheels, tyre contact, steering wheel, cockpit eye)
  --dev                 serve the working tree with the Vite dev server instead of building a bundle
  --no-build            reuse the bundle already in test-results/cargame/dist-<tag>/
  --keep-dist           keep that bundle afterwards (default: delete it)
  --headed              show the browser window
  --help
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (x, digits = 3) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : null);
const log = (...parts) => console.log(`[cargame ${new Date().toTimeString().slice(0, 8)}]`, ...parts);
const firstLine = (error) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 400);

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export function readOptions(argv) {
  const args = parseArgs(argv, {
    values: ['car', 'scene', 'mood', 'tier', 'renderer', 'port', 'out', 'tag', 'views', 'spot', 'drive-spot', 'drive-kmh', 'settle', 'dpr'],
    flags: ['allow-fallback', 'no-checks', 'dev', 'no-build', 'keep-dist', 'headed', 'help'],
  });
  if (args.flags.help) return null;
  if (args.positional.length > 0) throw new Error(`unexpected argument "${args.positional[0]}"`);
  const car = (args.values.car ?? DEFAULT_CAR_ID).trim().toLowerCase();
  if (!CAR_IDS.includes(car)) throw new Error(`unknown car "${car}" (the registry in src/config/cars.ts knows ${CAR_IDS.join(', ')})`);
  const scene = parseList(args.values.scene ?? 'lake', SCENE_NAMES, 'scene');
  if (scene.length !== 1) throw new Error('--scene takes exactly one of forest, lake');
  const tier = parseList(args.values.tier ?? 'high', TIER_NAMES, 'tier');
  if (tier.length !== 1) throw new Error(`--tier takes exactly one of ${TIER_NAMES.join(', ')}`);
  const renderer = parseList(args.values.renderer ?? 'webgpu', RENDERERS, 'renderer');
  if (renderer.length !== 1) throw new Error('--renderer takes exactly one of webgpu, webgl2');
  const port = parseInteger(args.values.port ?? String(DEFAULT_PORT), '--port', 1024, 65535);
  if (port === 4173) throw new Error("port 4173 is the owner's running game; use your own port");
  const tag = sanitizeTag(args.values.tag ?? (args.values.out !== undefined ? path.basename(path.resolve(ROOT, args.values.out)) : `${car}-${scene[0]}${renderer[0] === 'webgl2' ? '-webgl2' : ''}`));
  const dev = args.flags.dev === true;
  return {
    car,
    scene: scene[0],
    tier: tier[0],
    renderer: renderer[0],
    mood: args.values.mood === undefined ? null : parseList(args.values.mood, ['dusk', 'day', 'golden', 'rain', 'night'], 'mood')[0],
    port,
    tag,
    out: path.resolve(ROOT, args.values.out ?? `test-results/cargame/${tag}`),
    dist: path.join(ROOT, 'test-results/cargame', `dist-${tag}`),
    allowFallback: args.flags['allow-fallback'] === true,
    views: parseList(args.values.views ?? 'all', VIEW_NAMES, 'view'),
    spot: args.values.spot === undefined ? SPOTS[scene[0]] : parseNumber(args.values.spot, '--spot', 0, 1e6),
    driveSpot: args.values['drive-spot'] !== undefined ? parseNumber(args.values['drive-spot'], '--drive-spot', 0, 1e6) : args.values.spot !== undefined ? parseNumber(args.values.spot, '--spot', 0, 1e6) : DRIVE_SPOTS[scene[0]],
    driveKmh: parseNumber(args.values['drive-kmh'] ?? '80', '--drive-kmh', 20, 250),
    settle: parseInteger(args.values.settle ?? '45', '--settle', 1, 2000),
    dpr: parseNumber(args.values.dpr ?? '1', '--dpr', 0.5, 4),
    checks: args.flags['no-checks'] !== true,
    dev,
    build: args.flags['no-build'] !== true && !dev,
    keepDist: args.flags['keep-dist'] === true,
    headed: args.flags.headed === true,
  };
}

// ---------------------------------------------------------------------------------------------
// Bundle and server (the look harness's way: dev/look/capture.mjs)
// ---------------------------------------------------------------------------------------------

/** A test-mode production bundle (window.__strada and window.__stradaTest present) in a folder of its own. */
export function buildBundle(opts) {
  log(`building the test-mode bundle into ${path.relative(ROOT, opts.dist)}`);
  const result = spawnSync(process.execPath, [VITE, 'build', '--mode', 'e2e', '--outDir', opts.dist, '--emptyOutDir', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.status !== 0) throw new Error(`vite build failed (exit ${result.status ?? result.signal})`);
}

function serverHandle(child, url, state) {
  return {
    url,
    pid: child.pid,
    /** sends the stop signal at once (synchronous; safe to call from an exit handler) */
    kill(signal = 'SIGTERM') {
      if (state.exited === null) child.kill(signal);
    },
    /** stops the server and waits until it is gone */
    async stop() {
      if (state.exited !== null) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await gone;
      clearTimeout(timer);
    },
  };
}

/**
 * Starts `vite preview` (a bundle) or the Vite dev server (the working tree) on 127.0.0.1:<port>
 * with --strictPort, and waits until it answers with what we expect while our process is alive.
 */
export async function startServer(opts) {
  let args;
  let expected = null;
  if (opts.dev) {
    args = [VITE, '--config', DEV_CONFIG, '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'];
  } else {
    const indexFile = path.join(opts.dist, 'index.html');
    if (!existsSync(indexFile)) throw new Error(`no bundle in ${path.relative(ROOT, opts.dist)} (run without --no-build)`);
    expected = readFileSync(indexFile, 'utf8');
    args = [VITE, 'preview', '--mode', 'e2e', '--outDir', opts.dist, '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'];
  }
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const state = { exited: null };
  child.on('exit', (code, signal) => (state.exited = { code, signal }));
  const url = `http://127.0.0.1:${opts.port}`;
  const deadline = Date.now() + (opts.dev ? 120_000 : 60_000);
  try {
    for (;;) {
      let up = false;
      try {
        const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(4000) });
        const text = response.ok ? await response.text() : '';
        up = expected === null ? text.includes('<script type="module"') : text === expected;
      } catch {
        // not listening yet
      }
      if (state.exited !== null) throw new Error(`the server stopped at once (is port ${opts.port} in use?)\n${output.trim()}`);
      if (up) break;
      if (Date.now() > deadline) throw new Error(`the server did not answer on ${url} in time (is something else answering on that port?)\n${output.trim()}`);
      await sleep(200);
    }
  } catch (error) {
    if (state.exited === null) child.kill('SIGKILL'); // never leave a half-started server behind
    throw error;
  }
  log(`${opts.dev ? 'dev server' : 'serving the bundle'} on ${url} (pid ${child.pid})`);
  return serverHandle(child, url, state);
}

// ---------------------------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------------------------

/** Calls window.__stradaTest.look.<method>(...args) in the page. */
export function look(page, method, ...args) {
  return page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]);
}

export function diagnostics(page) {
  return page.evaluate(() => {
    const d = window.__strada;
    return { tier: d.tier, worldTier: d.worldTier, backend: d.backend, camera: d.camera, autopilot: d.autopilot, speedKmh: d.speedKmh, road: d.road, heightAboveRoad: d.heightAboveRoad, frames: d.frames, physicsSteps: d.physicsSteps, bootMs: d.bootMs, car: d.car ?? null };
  });
}

export async function waitFrames(page, count, timeoutMs = 300_000) {
  const start = await page.evaluate(() => window.__strada.frames);
  await page.waitForFunction((target) => window.__strada.frames >= target, start + count, { timeout: timeoutMs, polling: 100 });
}

/** Hides everything but the game canvas (the look harness's way), also what the HUD adds later. */
async function hideHud(page) {
  await page.evaluate(() => {
    const canvas = window.__stradaTest?.game?.render?.canvas ?? document.querySelector('canvas');
    for (let node = canvas; node !== null && node !== undefined && node !== document.documentElement; node = node.parentElement) node.setAttribute('data-look-keep', '');
    const style = document.createElement('style');
    style.textContent = 'body :not([data-look-keep]) { visibility: hidden !important; }';
    document.head.appendChild(style);
  });
}

/** Opens the game in a fresh browser context and waits until the drive loop runs. */
export async function openGame(browser, server, opts) {
  const context = await browser.newContext({ viewport: { ...VIEW }, deviceScaleFactor: opts.dpr });
  const page = await context.newPage();
  const consoleLog = { errors: [], warnings: [], ready: null };
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error') consoleLog.errors.push(text.slice(0, 600));
    else if (message.type() === 'warning') consoleLog.warnings.push(text.slice(0, 600));
    else if (text.startsWith('[strada] ready')) consoleLog.ready = text.slice(0, 600);
  });
  page.on('pageerror', (error) => consoleLog.errors.push(`uncaught: ${error.message}`.slice(0, 600)));

  const query = new URLSearchParams({ car: opts.car, tier: opts.tier, hud: '0', d: String(opts.spot) });
  if (opts.scene !== 'forest') query.set('scene', opts.scene);
  if (opts.renderer === 'webgl2') query.set('renderer', 'webgl2');
  if (opts.mood !== null) query.set('mood', opts.mood);
  const url = `${server.url}/?${query}`;
  const started = Date.now();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    await page.waitForFunction(() => window.__strada !== undefined, undefined, { timeout: 120_000, polling: 100 }).catch(() => {
      throw new Error('the page has no window.__strada (the bundle must be built with --mode e2e)');
    });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: BOOT_TIMEOUT_MS, polling: 200 });
    const error = await page.evaluate(() => window.__strada?.error ?? null);
    if (error !== null) throw new Error(`the game failed to start: ${error}`);
    if (!(await page.evaluate(() => typeof window.__stradaTest?.look?.info === 'function' && window.__stradaTest?.game !== undefined))) {
      throw new Error('this build has no window.__stradaTest (it must be a dev or --mode e2e build)');
    }
    await hideHud(page);
    const d = await diagnostics(page);
    const wanted = opts.renderer === 'webgl2' ? 'WebGL2' : 'WebGPU';
    if (d.backend !== wanted) throw new Error(`asked for ${wanted} but the game runs on ${d.backend} (is WebGPU available in this Chrome?)`);
    log(`ready in ${((Date.now() - started) / 1000).toFixed(1)} s (tier ${d.tier}, ${d.backend})`);
    return { context, page, consoleLog, url, bootMs: Date.now() - started, diagnostics: d };
  } catch (error) {
    await context.close().catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${consoleLog.errors.length > 0 ? `\nconsole: ${consoleLog.errors.slice(0, 5).join('\n         ')}` : ''}`);
  }
}

/** main.ts starts streaming the 2k assets after 120 drive frames; wait until they are in. */
export async function warmUp(page) {
  await waitFrames(page, 130);
  await page.waitForFunction(() => window.__strada.streaming === true, undefined, { timeout: 120_000, polling: 200 }).catch(() => undefined);
  const streamed = await Promise.race([look(page, 'streamingDone'), sleep(180_000).then(() => 'timeout')]);
  await waitFrames(page, 20);
  return streamed === true ? 'done' : streamed === 'timeout' ? 'timed out after 180 s' : 'unknown';
}

// ---------------------------------------------------------------------------------------------
// The car in the page
// ---------------------------------------------------------------------------------------------

/** The car's pose (its model's world matrix) and the spec of the car on screen. */
export function carFrame(page) {
  return page.evaluate(() => {
    const { car } = window.__stradaTest.game;
    const root = car.model;
    root.updateWorldMatrix(true, false);
    const e = root.matrixWorld.elements;
    const s = car.spec;
    return {
      position: { x: e[12], y: e[13], z: e[14] },
      forward: { x: e[0], y: e[1], z: e[2] },
      up: { x: e[4], y: e[5], z: e[6] },
      right: { x: e[8], y: e[9], z: e[10] },
      spec: {
        id: s.id,
        name: s.name,
        asset: s.asset ?? null,
        lengthM: s.lengthM,
        widthM: s.widthM,
        heightM: s.heightM,
        wheelbaseM: s.wheelbaseM,
        frontOverhangM: s.frontOverhangM,
        rearOverhangM: s.rearOverhangM,
        tyreRadiusM: s.tyreRadiusM,
        wheelCentres: s.wheelCentres,
        cockpitCamera: s.cockpitCamera ?? null,
        steeringWheel: s.steeringWheel ?? null,
      },
    };
  });
}

/**
 * Everything the report says about a frame, read in one go so that the car's pose, the camera and
 * the road fix belong together also while the car is moving.
 */
export function snapshot(page) {
  return page.evaluate(() => {
    const d = window.__strada;
    const hooks = window.__stradaTest.look;
    const root = window.__stradaTest.game.car.model;
    root.updateWorldMatrix(true, false);
    const e = root.matrixWorld.elements;
    return {
      camera: d.camera,
      speedKmh: d.speedKmh,
      road: d.road,
      heightAboveRoad: d.heightAboveRoad,
      free: hooks.info().state.freeCamera,
      lens: hooks.renderCamera(),
      onScreen: hooks.carOnScreen(),
      frame: { position: { x: e[12], y: e[13], z: e[14] }, forward: { x: e[0], y: e[1], z: e[2] }, up: { x: e[4], y: e[5], z: e[6] }, right: { x: e[8], y: e[9], z: e[10] } },
    };
  });
}

/** A world point from car-frame coordinates: x forward, y up, z right, origin on the road at mid-wheelbase. */
export function inCar(frame, x, y, z) {
  const { position: p, forward: f, up: u, right: r } = frame;
  return { x: p.x + f.x * x + u.x * y + r.x * z, y: p.y + f.y * x + u.y * y + r.y * z, z: p.z + f.z * x + u.z * y + r.z * z };
}

/** A world point in car-frame coordinates. */
export function toCar(frame, point) {
  const d = { x: point.x - frame.position.x, y: point.y - frame.position.y, z: point.z - frame.position.z };
  const dot = (a) => d.x * a.x + d.y * a.y + d.z * a.z;
  return { x: dot(frame.forward), y: dot(frame.up), z: dot(frame.right) };
}

/** Runs fixed steps with the given controls (the frame loop must be paused), then syncs the model. */
export function drive(page, controls, steps) {
  return page.evaluate(
    ([c, n]) => {
      const { car, physics } = window.__stradaTest.game;
      const full = { throttle: 0, brake: 0, steer: 0, handbrake: false, ...c };
      for (let i = 0; i < n; i++) {
        car.step(full, 1 / 120);
        physics.step();
      }
      car.syncVisual(1);
      const t = car.telemetry();
      return { steerAngle: t.steerAngle, brakeLight: t.brakeLight, speedKmh: t.speedKmh };
    },
    [controls, steps],
  );
}

/** Dipped beam on the car's lamps and, where the render context has them, its headlights on the road. */
export function setLights(page, on) {
  return page.evaluate((value) => {
    const { car, render } = window.__stradaTest.game;
    const lamps = typeof car.setHeadlights === 'function' ? car.setHeadlights(value) : null;
    if (typeof render.setHeadlights === 'function') render.setHeadlights(value);
    return { lamps, beams: typeof render.headlights === 'boolean' ? render.headlights : null };
  }, on);
}

/**
 * Engages the autopilot at `kmh` (its own cruise speed is 70 km/h; the capture raises it through
 * the live game object for the length of a view) and repeats the request while the car is still
 * settling on its wheels. Returns what the cruise speed was, to restore it.
 */
async function engageAutopilot(page, kmh) {
  const previous = await page.evaluate((speed) => {
    const autopilot = window.__stradaTest.game.autopilot;
    const before = typeof autopilot.cruiseSpeed === 'number' ? autopilot.cruiseSpeed : null;
    if (before !== null) {
      try {
        autopilot.cruiseSpeed = speed / 3.6;
      } catch {
        // a read-only cruise speed: the autopilot drives at its own
      }
    }
    return before;
  }, kmh);
  const deadline = Date.now() + 15_000;
  for (;;) {
    if ((await look(page, 'setAutopilot', true)) === true) return previous;
    if (Date.now() > deadline) throw new Error('the autopilot refused to engage');
    await sleep(100);
  }
}

async function releaseAutopilot(page, previousCruise) {
  await page.evaluate((before) => {
    const autopilot = window.__stradaTest.game.autopilot;
    autopilot.engaged = false;
    if (before !== null) {
      try {
        autopilot.cruiseSpeed = before;
      } catch {
        // see engageAutopilot
      }
    }
  }, previousCruise);
}

// ---------------------------------------------------------------------------------------------
// Measurements: is the car standing on the road, do its parts move as the spec says?
// ---------------------------------------------------------------------------------------------

/**
 * Wheels, tyre contact, chassis attitude, the cockpit eye and the steering wheel, read from the
 * live scene graph (world matrices and vertex positions) and compared with the spec. The car must
 * be at rest with the simulation paused. Everything is in metres and degrees.
 */
function measureAtRest(page) {
  return page.evaluate(() => {
    const game = window.__stradaTest.game;
    const { car, world, physics } = game;
    const spec = car.spec;
    const root = car.model;
    root.updateWorldMatrix(true, true);
    const Vector3 = root.position.constructor;
    const Matrix4 = root.matrixWorld.constructor;
    const toCar = new Matrix4().copy(root.matrixWorld).invert();
    const state = car.state();
    const ids = ['FL', 'FR', 'RL', 'RR'];
    const v = new Vector3();
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

    /** the collider the car stands on: a ray straight down through the static world (the car's own body is left out) */
    const R = physics.RAPIER;
    const staticOnly = R.QueryFilterFlags.EXCLUDE_DYNAMIC | R.QueryFilterFlags.EXCLUDE_SENSORS;
    const colliderY = (p) => {
      const from = p.y + 0.8;
      const hit = physics.world.castRay(new R.Ray({ x: p.x, y: from, z: p.z }, { x: 0, y: -1, z: 0 }), 8, true, staticOnly);
      if (hit === null || hit === undefined) return null;
      const toi = typeof hit.timeOfImpact === 'number' ? hit.timeOfImpact : hit.toi;
      return typeof toi === 'number' ? from - toi : null;
    };

    /** every vertex of the meshes under `node`, in world space */
    const eachVertex = (node, visit) => {
      node.traverse((child) => {
        const position = child.isMesh === true ? child.geometry?.attributes?.position : undefined;
        if (position === undefined || child.visible === false) return;
        for (let i = 0; i < position.count; i++) visit(v.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld));
      });
    };

    /**
     * The road that is DRAWN under each of `points`: a ray straight down from the point through
     * the scene's visible, opaque meshes (the car's own and instanced scenery left out), highest
     * hit within `reach` metres. This is what the picture shows the tyre standing on.
     */
    const drawnUnder = (points, reach = 2) => {
      const scene = game.render.scene;
      scene.updateMatrixWorld(true);
      const mine = new Set();
      root.traverse((child) => mine.add(child));
      const best = points.map(() => ({ t: Infinity, mesh: null }));
      const inverse = new Matrix4();
      const o = new Vector3();
      const end = new Vector3();
      scene.traverseVisible((mesh) => {
        if (mesh.isMesh !== true || mesh.isInstancedMesh === true || mesh.isSkinnedMesh === true || mine.has(mesh)) return;
        const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
        if (!material || material.visible === false || material.transparent === true || material.depthWrite === false) return;
        const geometry = mesh.geometry;
        const position = geometry?.attributes?.position;
        if (!position || position.itemSize !== 3 || position.isInterleavedBufferAttribute === true) return;
        if (geometry.boundingBox === null) geometry.computeBoundingBox();
        const bounds = geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
        const wanted = [];
        points.forEach((p, i) => {
          if (p.x >= bounds.min.x && p.x <= bounds.max.x && p.z >= bounds.min.z && p.z <= bounds.max.z && bounds.max.y >= p.y - reach && bounds.min.y <= p.y) wanted.push(i);
        });
        if (wanted.length === 0) return;
        inverse.copy(mesh.matrixWorld).invert();
        const a = position.array;
        const index = geometry.index ? geometry.index.array : null;
        const triangles = (index ? index.length : position.count) / 3;
        for (const i of wanted) {
          const p = points[i];
          o.set(p.x, p.y, p.z).applyMatrix4(inverse);
          end.set(p.x, p.y - reach, p.z).applyMatrix4(inverse);
          const dx = end.x - o.x;
          const dy = end.y - o.y;
          const dz = end.z - o.z;
          for (let k = 0; k < triangles; k++) {
            const ia = (index ? index[3 * k] : 3 * k) * 3;
            const ib = (index ? index[3 * k + 1] : 3 * k + 1) * 3;
            const ic = (index ? index[3 * k + 2] : 3 * k + 2) * 3;
            // Moeller-Trumbore, both faces
            const e1x = a[ib] - a[ia];
            const e1y = a[ib + 1] - a[ia + 1];
            const e1z = a[ib + 2] - a[ia + 2];
            const e2x = a[ic] - a[ia];
            const e2y = a[ic + 1] - a[ia + 1];
            const e2z = a[ic + 2] - a[ia + 2];
            const px = dy * e2z - dz * e2y;
            const py = dz * e2x - dx * e2z;
            const pz = dx * e2y - dy * e2x;
            const det = e1x * px + e1y * py + e1z * pz;
            if (det > -1e-12 && det < 1e-12) continue;
            const inv = 1 / det;
            const tx = o.x - a[ia];
            const ty = o.y - a[ia + 1];
            const tz = o.z - a[ia + 2];
            const u = (tx * px + ty * py + tz * pz) * inv;
            if (u < 0 || u > 1) continue;
            const qx = ty * e1z - tz * e1y;
            const qy = tz * e1x - tx * e1z;
            const qz = tx * e1y - ty * e1x;
            const w = (dx * qx + dy * qy + dz * qz) * inv;
            if (w < 0 || u + w > 1) continue;
            const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
            if (t >= 0 && t <= 1 && t < best[i].t) {
              best[i].t = t;
              best[i].mesh = mesh.name || mesh.parent?.name || mesh.type;
            }
          }
        }
      });
      return best.map((hit, i) => (Number.isFinite(hit.t) ? { y: points[i].y - hit.t * reach, mesh: hit.mesh } : null));
    };

    // --- wheels: where they are, what they stand on -------------------------------------------
    const found = ids.map((id) => {
      const node = root.getObjectByName(`wheel_${id}`);
      if (!node) return null;
      const centre = node.getWorldPosition(new Vector3());
      let lowest = Infinity;
      let radius = 0;
      let vertices = 0;
      const axle = new Vector3(0, 0, 1).transformDirection(node.matrixWorld);
      const d = new Vector3();
      eachVertex(node, (p) => {
        vertices += 1;
        if (p.y < lowest) lowest = p.y;
        d.subVectors(p, centre);
        const along = d.dot(axle);
        const r = Math.sqrt(Math.max(0, d.lengthSq() - along * along));
        if (r > radius) radius = r;
      });
      return { node, centre, lowest, radius, vertices };
    });
    const origin = new Vector3(state.position.x, state.position.y + 0.3, state.position.z);
    const drawn = drawnUnder([...found.map((f) => (f === null ? origin : f.centre)), origin]);
    const ground = [];

    const wheels = ids.map((id, i) => {
      const f = found[i];
      if (f === null) return { id, missing: true };
      const { centre, lowest, radius, vertices } = f;
      const local = centre.clone().applyMatrix4(toCar);
      const want = spec.wheelCentres[id];
      const fix = world.road.closest(centre);
      const plane = window.__stradaTest.look.roadPoint(fix.distance, fix.lateral);
      const collider = colliderY(centre);
      const surface = drawn[i];
      // what the tyre is judged against: the road as drawn; the collider when no drawn surface was found
      const under = surface !== null ? surface.y : collider;
      if (under !== null) ground.push(new Vector3(centre.x, under, centre.z));
      const wheel = state.wheels[i];
      const brake = root.getObjectByName(`brake_${id}`);
      return {
        id,
        missing: false,
        local: [num(local.x), num(local.y), num(local.z)],
        spec: [want[0], want[1], want[2]],
        offset: [num(local.x - want[0]), num(local.y - want[1]), num(local.z - want[2])],
        vertices,
        measuredRadius: vertices > 0 ? num(radius) : null,
        specRadius: spec.tyreRadiusM,
        /** the mesh the road is drawn with under this wheel (null: none found, the collider is used instead) */
        drawnBy: surface === null ? null : surface.mesh,
        /** lowest tyre vertex minus the road as drawn: negative sinks into the road, positive floats above it */
        tyreGap: vertices > 0 && under !== null ? num(lowest - under) : null,
        /** the same against the physics collider under the wheel */
        tyreGapToCollider: vertices > 0 && collider !== null ? num(lowest - collider) : null,
        /** the road as drawn against the collider under it (0: the road that is drawn is the road that is driven on) */
        drawnAboveCollider: surface === null || collider === null ? null : num(surface.y - collider),
        centreAboveRoad: under === null ? null : num(centre.y - under),
        /** how far the surface lies under the RoadPath's flat cross-section here (the road's crown) */
        crownDrop: under === null ? null : num(plane.position.y - under),
        lateral: num(fix.lateral),
        onPavement: Math.abs(fix.lateral) <= plane.halfWidth,
        inContact: wheel?.inContact === true,
        suspensionLength: wheel ? num(wheel.suspensionLength) : null,
        /** distance from the wheel centre to its brake node (0: the caliper sits on the axle, as the contract says) */
        brakeNode: brake ? num(brake.getWorldPosition(new Vector3()).distanceTo(centre)) : null,
      };
    });
    const underOrigin = drawn[4] !== null ? drawn[4].y : colliderY(origin);

    // chassis attitude against the road it stands on: the plane through the surface under its wheels
    const fix = world.road.closest(state.position);
    const here = window.__stradaTest.look.roadPoint(fix.distance, fix.lateral);
    const e = root.matrixWorld.elements;
    const up = new Vector3(e[4], e[5], e[6]);
    const forward = { x: e[0], y: e[1], z: e[2] };
    let tilt = null;
    if (ground.length === 4) {
      // FL, FR, RL, RR: (rear to front) x (left to right) points up
      const along = ground[0].clone().add(ground[1]).sub(ground[2]).sub(ground[3]);
      const across = ground[1].clone().add(ground[3]).sub(ground[0]).sub(ground[2]);
      const normal = across.clone().cross(along).normalize();
      if (normal.y < 0) normal.negate();
      tilt = (Math.acos(Math.min(1, Math.abs(up.dot(normal)))) * 180) / Math.PI;
    }
    const heading = (Math.acos(Math.min(1, Math.abs(forward.x * here.tangent.x + forward.y * here.tangent.y + forward.z * here.tangent.z))) * 180) / Math.PI;

    // the body's box in the car frame, from its vertices
    const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    const local = new Vector3();
    eachVertex(root, (p) => {
      local.copy(p).applyMatrix4(toCar);
      const c = [local.x, local.y, local.z];
      for (let k = 0; k < 3; k++) {
        if (c[k] < box.min[k]) box.min[k] = c[k];
        if (c[k] > box.max[k]) box.max[k] = c[k];
      }
    });

    // the driver's eye
    const anchor = car.cockpitAnchor;
    const eyeWorld = anchor.getWorldPosition(new Vector3());
    const eye = eyeWorld.clone().applyMatrix4(toCar);
    const steering = root.getObjectByName('steering_wheel') ?? null;
    const hub = steering ? steering.getWorldPosition(new Vector3()).applyMatrix4(toCar) : null;

    return {
      spec: { id: spec.id, name: spec.name, lengthM: spec.lengthM, widthM: spec.widthM, heightM: spec.heightM, wheelbaseM: spec.wheelbaseM, tyreRadiusM: spec.tyreRadiusM },
      road: { distance: num(fix.distance), lateral: num(fix.lateral) },
      speedKmh: num(state.speedMps * 3.6),
      /** the chassis origin (on the road at static ride height) against the road under it */
      chassisAboveSurface: underOrigin === null ? null : num(state.position.y - underOrigin),
      /** the angle between the chassis and the road under its four wheels */
      tiltDeg: tilt === null ? null : num(tilt),
      headingOffDeg: num(heading),
      wheels,
      box: { min: box.min.map(num), max: box.max.map(num), length: num(box.max[0] - box.min[0]), height: num(box.max[1] - box.min[1]), width: num(box.max[2] - box.min[2]) },
      eye: { local: [num(eye.x), num(eye.y), num(eye.z)], spec: spec.cockpitCamera ?? null, toSteeringWheel: hub ? num(eye.distanceTo(hub)) : null },
      steeringWheel: steering ? { local: [num(hub.x), num(hub.y), num(hub.z)], spec: spec.steeringWheel ?? null } : null,
    };
  });
}

/**
 * Turns the steering to full lock with the handbrake on and reads how the steering-wheel node
 * moved: its rotation (axis and angle) against the spec's column axis and the car's steering
 * ratio, and whether the rim's centre lies on that axis (a wheel that turns about its own hub
 * and does not swing round a point beside it). Leaves the steering centred again.
 */
function measureSteering(page) {
  return page.evaluate(() => {
    const game = window.__stradaTest.game;
    const { car, physics } = game;
    const root = car.model;
    const node = root.getObjectByName('steering_wheel');
    const num = (x) => Math.round(x * 1e4) / 1e4;
    const run = (steer, steps) => {
      const controls = { throttle: 0, brake: 0, steer, handbrake: true };
      for (let i = 0; i < steps; i++) {
        car.step(controls, 1 / 120);
        physics.step();
      }
      car.syncVisual(1);
    };
    const frontYaw = () =>
      ['wheel_FL', 'wheel_FR'].map((name) => {
        const wheel = root.getObjectByName(name);
        // the wheel's axle (local +Z) seen in its parent's frame: its swing about +Y is the steering angle
        const q = wheel.quaternion;
        const ax = 2 * (q.x * q.z + q.w * q.y);
        const az = 1 - 2 * (q.x * q.x + q.y * q.y);
        return num((Math.atan2(ax, az) * 180) / Math.PI);
      });
    if (!node) {
      run(1, 240);
      const turned = { steerAngleDeg: num((car.telemetry().steerAngle * 180) / Math.PI), frontWheelsDeg: frontYaw() };
      run(0, 240);
      return { node: false, ...turned, centredAgainDeg: num((car.telemetry().steerAngle * 180) / Math.PI) };
    }

    const Quaternion = node.quaternion.constructor;
    const Vector3 = node.position.constructor;
    run(0, 60);
    const q0 = node.quaternion.clone();
    const p0 = node.position.clone();
    const straightDeg = num((car.telemetry().steerAngle * 180) / Math.PI);
    run(1, 240);
    // telemetry() hands out the live object: take the numbers now
    const steerAngle = car.telemetry().steerAngle;
    const q1 = node.quaternion.clone();
    const p1 = node.position.clone();
    const front = frontYaw();
    // rotation from the straight-ahead pose to full lock, in the node's parent frame
    const delta = q1.clone().multiply(q0.clone().invert()).normalize();
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const angle = 2 * Math.acos(Math.min(1, delta.w));
    const s = Math.sqrt(Math.max(0, 1 - delta.w * delta.w));
    const axis = s > 1e-6 ? new Vector3(delta.x / s, delta.y / s, delta.z / s) : new Vector3(0, 0, 0);

    const want = car.spec.steeringWheel?.axis ?? null;
    const column = want ? new Vector3(want[0], want[1], want[2]).normalize() : null;
    const ratio = car.setup?.steering?.wheelRatio ?? null;
    const expected = ratio === null ? null : Math.abs(steerAngle * ratio);
    // the rotation angle is only known modulo a full turn
    const wrapped = expected === null ? null : Math.abs(((expected + Math.PI) % (2 * Math.PI)) - Math.PI);

    // the rim: its vertices in the node's own frame at the straight-ahead pose
    node.quaternion.copy(q0);
    node.updateWorldMatrix(true, true);
    const toParent = node.matrix.clone();
    const worldToNode = node.matrixWorld.clone().invert();
    const sum = new Vector3();
    const points = [];
    const v = new Vector3();
    node.traverse((child) => {
      const position = child.isMesh === true ? child.geometry?.attributes?.position : undefined;
      if (position === undefined) return;
      const stride = Math.max(1, Math.floor(position.count / 4000));
      for (let i = 0; i < position.count; i += stride) {
        // world → node-local → the node's parent frame, relative to the node's origin (the pivot)
        v.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld).applyMatrix4(worldToNode).applyMatrix4(toParent).sub(node.position);
        points.push(v.clone());
        sum.add(v);
      }
    });
    node.quaternion.copy(q1);
    let rim = null;
    const rotationAxis = column ?? (s > 1e-6 ? axis : null);
    if (points.length > 0 && rotationAxis) {
      const centre = sum.clone().multiplyScalar(1 / points.length);
      const along = centre.dot(rotationAxis);
      const off = centre.clone().addScaledVector(rotationAxis, -along).length();
      let radial = 0;
      let thick = 0;
      let reach = 0;
      for (const p of points) {
        const d = p.clone().sub(centre);
        const a = d.dot(rotationAxis);
        const r2 = Math.max(0, d.lengthSq() - a * a);
        thick += a * a;
        radial += r2;
        if (r2 > reach) reach = r2;
      }
      rim = { vertices: points.length, centreOffAxis: num(off), centreAlongAxis: num(along), radius: num(Math.sqrt(reach)), rmsRadius: num(Math.sqrt(radial / points.length)), rmsThickness: num(Math.sqrt(thick / points.length)) };
    }

    run(0, 240);
    return {
      node: true,
      straightDeg,
      steerAngleDeg: num((steerAngle * 180) / Math.PI),
      frontWheelsDeg: front,
      wheelRatio: ratio,
      turnedDeg: num((angle * 180) / Math.PI),
      expectedDeg: wrapped === null ? null : num((wrapped * 180) / Math.PI),
      axis: [num(axis.x), num(axis.y), num(axis.z)],
      specAxis: column ? [num(column.x), num(column.y), num(column.z)] : null,
      axisOffDeg: column && s > 1e-6 ? num((Math.acos(Math.min(1, Math.abs(axis.dot(column)))) * 180) / Math.PI) : null,
      pivotMoved: num(p1.distanceTo(p0)),
      rim,
      centredAgainDeg: num((car.telemetry().steerAngle * 180) / Math.PI),
    };
  });
}

/**
 * The game's cockpit camera (the camera mode must be 'fpv' and a frame must have been drawn):
 * its lens, how far it sits from the model's `cockpit_camera` node, and the car geometry nearest
 * to it inside its field of view, which the near plane must not reach.
 */
function measureCockpitLens(page) {
  return page.evaluate(() => {
    const { cameras, car } = window.__stradaTest.game;
    const camera = cameras.camera;
    const Vector3 = camera.position.constructor;
    camera.updateMatrixWorld(true);
    const toCamera = camera.matrixWorld.clone().invert();
    const tanV = Math.tan((camera.fov * Math.PI) / 360);
    const tanH = tanV * camera.aspect;
    let nearest = Infinity;
    let nearestPart = null;
    const v = new Vector3();
    car.model.updateWorldMatrix(true, true);
    car.model.traverse((child) => {
      const position = child.isMesh === true ? child.geometry?.attributes?.position : undefined;
      if (position === undefined || child.visible === false) return;
      for (let i = 0; i < position.count; i++) {
        v.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld).applyMatrix4(toCamera);
        const depth = -v.z;
        if (depth <= 0.001 || depth >= nearest) continue;
        if (Math.abs(v.x) > depth * tanH || Math.abs(v.y) > depth * tanV) continue;
        nearest = depth;
        nearestPart = child.name || child.parent?.name || null;
      }
    });
    const eye = car.cockpitAnchor.getWorldPosition(new Vector3());
    const num = (x) => Math.round(x * 1e4) / 1e4;
    return {
      near: camera.near,
      fovDeg: num(camera.fov),
      aspect: num(camera.aspect),
      /** distance of the game's camera from the model's cockpit_camera node (the head moves a few centimetres) */
      fromEye: num(camera.position.distanceTo(eye)),
      /** depth of the nearest car vertex inside the field of view, and the part it belongs to */
      nearestGeometry: Number.isFinite(nearest) ? num(nearest) : null,
      nearestPart,
    };
  });
}

/** Turns the measurements into a list of problems (empty when the car stands and moves as it should). */
export function judge(rest, steering, lens = null) {
  const problems = [];
  for (const w of rest.wheels) {
    if (w.missing) {
      problems.push(`wheel_${w.id}: the node is missing`);
      continue;
    }
    const [dx, dy, dz] = w.offset;
    if (Math.abs(dx) > 0.01 || Math.abs(dz) > 0.01) problems.push(`wheel_${w.id}: ${dx} m fore-aft and ${dz} m sideways from the spec's wheel centre`);
    if (Math.abs(dy) > 0.035) problems.push(`wheel_${w.id}: its centre is ${dy} m from the spec's height at rest`);
    if (!w.inContact) problems.push(`wheel_${w.id}: no ground contact`);
    if (w.vertices === 0) problems.push(`wheel_${w.id}: no mesh under the node`);
    else if (w.tyreGap === null) problems.push(`wheel_${w.id}: no road found under the wheel`);
    else if (w.tyreGap > 0.015) problems.push(`wheel_${w.id}: the tyre floats ${w.tyreGap} m above the road as drawn`);
    else if (w.tyreGap < -0.02) problems.push(`wheel_${w.id}: the tyre sinks ${-w.tyreGap} m into the road as drawn`);
    if (w.tyreGapToCollider !== null && Math.abs(w.tyreGapToCollider) > 0.02) problems.push(`wheel_${w.id}: the tyre's lowest point is ${w.tyreGapToCollider} m from the collider it stands on`);
    if (w.drawnAboveCollider !== null && Math.abs(w.drawnAboveCollider) > 0.02) problems.push(`wheel_${w.id}: the road is drawn ${w.drawnAboveCollider} m above the collider the car drives on`);
    if (w.measuredRadius !== null && Math.abs(w.measuredRadius - w.specRadius) > 0.02) problems.push(`wheel_${w.id}: the tyre mesh has a radius of ${w.measuredRadius} m, the spec says ${w.specRadius}`);
  }
  if (rest.tiltDeg !== null && rest.tiltDeg > 1) problems.push(`the chassis leans ${rest.tiltDeg} degrees against the road under its wheels`);
  if (rest.chassisAboveSurface !== null && Math.abs(rest.chassisAboveSurface) > 0.04) problems.push(`the chassis origin is ${rest.chassisAboveSurface} m from the road under it (it belongs on it at rest)`);
  if (Math.abs(rest.box.length - rest.spec.lengthM) > 0.12) problems.push(`the model is ${rest.box.length} m long, the spec says ${rest.spec.lengthM}`);
  if (Math.abs(rest.box.height - rest.spec.heightM) > 0.08) problems.push(`the model is ${rest.box.height} m tall, the spec says ${rest.spec.heightM}`);
  if (rest.box.min[1] < -0.04) problems.push(`the model reaches ${-rest.box.min[1]} m below the road`);

  const eye = rest.eye;
  if (eye.spec !== null) {
    const off = Math.hypot(eye.local[0] - eye.spec[0], eye.local[1] - eye.spec[1], eye.local[2] - eye.spec[2]);
    if (off > 0.02) problems.push(`cockpit_camera is ${round(off)} m from the spec's cockpitCamera`);
  }
  if (eye.local[1] > rest.spec.heightM - 0.08 || eye.local[1] < 0.45 * rest.spec.heightM) problems.push(`the driver's eye is at ${eye.local[1]} m, not inside a cabin ${rest.spec.heightM} m tall`);
  if (Math.abs(eye.local[0]) > rest.spec.wheelbaseM / 2 || Math.abs(eye.local[2]) > rest.spec.widthM / 2 - 0.2) problems.push(`the driver's eye (${eye.local.join(', ')}) is outside the cabin`);

  if (lens !== null) {
    if (lens.fromEye > 0.05) problems.push(`the cockpit camera is ${lens.fromEye} m from the model's cockpit_camera node`);
    if (lens.nearestGeometry !== null && lens.nearestGeometry < lens.near * 1.05) problems.push(`the cockpit camera's near plane (${lens.near} m) cuts into ${lens.nearestPart ?? 'the car'}, ${lens.nearestGeometry} m in front of the eye`);
  }

  if (steering !== null) {
    if (Math.abs(steering.steerAngleDeg) < 15) problems.push(`full lock turns the road wheels only ${steering.steerAngleDeg} degrees`);
    if (steering.frontWheelsDeg.some((deg) => Math.abs(deg) < 10 || Math.sign(deg) !== Math.sign(steering.steerAngleDeg))) problems.push(`the front wheel nodes do not follow the steering (${steering.frontWheelsDeg.join(', ')} degrees)`);
    if (Math.abs(steering.centredAgainDeg) > 1) problems.push(`the steering did not centre again (${steering.centredAgainDeg} degrees)`);
    if (steering.node) {
      if (steering.turnedDeg < 5) problems.push('the steering_wheel node does not turn');
      if (steering.expectedDeg !== null && Math.abs(steering.turnedDeg - steering.expectedDeg) > 2) problems.push(`the steering wheel turned ${steering.turnedDeg} degrees, steering ratio times road-wheel angle is ${steering.expectedDeg}`);
      if (steering.axisOffDeg !== null && steering.axisOffDeg > 2) problems.push(`the steering wheel turns about an axis ${steering.axisOffDeg} degrees off the spec's column`);
      if (steering.pivotMoved > 0.002) problems.push(`the steering wheel's pivot moved ${steering.pivotMoved} m while turning`);
      if (steering.rim !== null && steering.rim.centreOffAxis > 0.04) problems.push(`the steering wheel's rim is centred ${steering.rim.centreOffAxis} m off the column axis: it swings instead of turning about its hub`);
    }
  }
  return problems;
}

/**
 * Where the car's box lands in the frame of the game's chase camera, and from how far ahead of the
 * nose the road is seen over the roof: the centre of the car's lane, followed along the road and
 * projected against the roof's top edge. One evaluation in the page, so the car's pose and the
 * camera belong to the same frame also while driving.
 */
function chaseFraming(page) {
  return page.evaluate(() => {
    const { car, world } = window.__stradaTest.game;
    const hooks = window.__stradaTest.look;
    const s = car.spec;
    const root = car.model;
    root.updateWorldMatrix(true, false);
    const Vector3 = root.position.constructor;
    const world3 = (x, y, z) => {
      const v = new Vector3(x, y, z).applyMatrix4(root.matrixWorld);
      return { x: v.x, y: v.y, z: v.z };
    };
    const num = (x) => Math.round(x * 1e3) / 1e3;
    const nose = s.wheelbaseM / 2 + s.frontOverhangM;
    const tail = -(s.wheelbaseM / 2 + s.rearOverhangM);
    const half = s.widthM / 2;
    const corners = [];
    for (const x of [tail, nose]) for (const y of [0, s.heightM]) for (const z of [-half, half]) corners.push(hooks.project(world3(x, y, z)));
    if (corners.some((p) => p === null)) return null;
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    // the roof over the rear seats is what hides the road from a camera behind the car
    const roof = hooks.project(world3(-0.4, s.heightM, 0));
    const fix = world.road.closest(car.state().position);
    let visibleFrom = null;
    for (let d = 0; d <= 120; d += 1) {
      const p = hooks.project(hooks.roadPoint(fix.distance + nose + d, fix.lateral).position);
      if (p !== null && p.y < roof.y && p.y > 0) {
        visibleFrom = d;
        break;
      }
    }
    return {
      wholeCarInFrame: corners.every((p) => p.inFrame === true),
      /** the car's box in the frame: 0..1 across and down */
      box: { left: num(Math.min(...xs)), right: num(Math.max(...xs)), top: num(Math.min(...ys)), bottom: num(Math.max(...ys)), width: num(Math.max(...xs) - Math.min(...xs)), height: num(Math.max(...ys) - Math.min(...ys)) },
      roofY: num(roof.y),
      /** metres of road beyond the nose that the roof hides (null: no road over the roof within 120 m) */
      roadVisibleFromM: visibleFrom,
    };
  });
}

/**
 * Where things land in the frame of the game's cockpit camera: the steering wheel's hub (the lower
 * part of the frame is where it belongs), the road 15 m and 40 m beyond the nose in the car's
 * lane (it must show above the wheel), and the horizon of a level road.
 */
function cockpitFraming(page) {
  return page.evaluate(() => {
    const { car, world } = window.__stradaTest.game;
    const hooks = window.__stradaTest.look;
    const s = car.spec;
    const root = car.model;
    root.updateWorldMatrix(true, true);
    const Vector3 = root.position.constructor;
    const num = (x) => Math.round(x * 1e3) / 1e3;
    const screen = (p) => {
      const q = p === null ? null : hooks.project({ x: p.x, y: p.y, z: p.z });
      return q === null ? null : { x: num(q.x), y: num(q.y), inFrame: q.inFrame };
    };
    const wheel = root.getObjectByName('steering_wheel');
    const nose = s.wheelbaseM / 2 + s.frontOverhangM;
    const fix = world.road.closest(car.state().position);
    const eye = car.cockpitAnchor.getWorldPosition(new Vector3());
    const far = hooks.roadPoint(fix.distance + nose + 400, fix.lateral).position;
    return {
      /** the steering wheel's hub in the frame: 0..1 across and down (it may lie below the bottom edge) */
      hub: wheel ? screen(wheel.getWorldPosition(new Vector3())) : null,
      road15m: screen(hooks.roadPoint(fix.distance + nose + 15, fix.lateral).position),
      road40m: screen(hooks.roadPoint(fix.distance + nose + 40, fix.lateral).position),
      /** eye level 400 m down the road, roughly the horizon */
      horizonY: screen({ x: far.x, y: eye.y, z: far.z })?.y ?? null,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

/** A free camera at car-frame coordinates `from`, aimed at car-frame `to`. */
function freeCamera(page, frame, from, to, fovDeg, near = 0.1) {
  return look(page, 'setFreeCamera', { position: inCar(frame, ...from), target: inCar(frame, ...to), fovDeg, near, focus: frame.position });
}

async function gameCamera(page, mode) {
  await look(page, 'setFreeCamera', null);
  await look(page, 'setCameraMode', mode);
}

/**
 * Each view places the car and a camera. It returns { live: true } when it is photographed in
 * motion (no pause, no settling), { settle: n } to override the settle frames, { car: true } when
 * the car is meant to be in the picture, and a `note` for the report.
 *
 * The free-camera views stand on the hill side of the road (the car's left on the lake route), so
 * the guardrail, the water and the far shore are behind the car. Their distances scale with the
 * car's length, so a car of any size fills the frame alike.
 */
const VIEWS = {
  /** the game's chase camera, car at rest at the photo spot */
  async chase(g) {
    await gameCamera(g.page, 'tpv');
    await look(g.page, 'placeCar', g.opts.spot);
    return { car: true, framing: true };
  },

  /** the same camera at speed on the autopilot, photographed in motion on the straight before the photo spot */
  async 'chase-drive'(g) {
    const { length, closed } = g.info.road;
    const spot = g.opts.driveSpot;
    await gameCamera(g.page, 'tpv');
    await look(g.page, 'placeCar', wrapDistance(spot - DRIVE_RUN_UP, length, closed));
    await look(g.page, 'setSimulationPaused', false);
    const cruise = await engageAutopilot(g.page, g.opts.driveKmh);
    g.afterShot = () => releaseAutopilot(g.page, cruise);
    // photographed within 60 m of the drive spot once the car is up to speed, or at the spot whatever its speed
    const reached = await g.page.evaluate(
      ([kmh, at, roadLength, timeout]) =>
        new Promise((resolve) => {
          const started = performance.now();
          const tick = () => {
            const d = window.__strada;
            const here = d.road?.distance ?? 0;
            let ahead = at - here;
            if (roadLength > 0) ahead -= roadLength * Math.round(ahead / roadLength);
            const late = performance.now() - started > timeout;
            if ((d.speedKmh >= kmh - 2 && ahead <= 60) || ahead <= 0 || late) return resolve({ speedKmh: d.speedKmh, distance: here, timedOut: late });
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      [g.opts.driveKmh, spot, closed ? length : 0, 420_000],
    );
    return { live: true, car: true, framing: true, note: `autopilot asked for ${g.opts.driveKmh} km/h${cruise === null ? ' (its cruise speed could not be set)' : ''}: ${reached.speedKmh.toFixed(0)} km/h at ${reached.distance.toFixed(0)} m${reached.timedOut ? ' (timed out)' : ''}` };
  },

  /** the game's cockpit camera, car at rest at the photo spot */
  async cockpit(g) {
    await gameCamera(g.page, 'fpv');
    await look(g.page, 'placeCar', g.opts.spot);
    return { cockpit: true };
  },

  /** the game's roadside director as the car drives past a tripod: frozen mid-pass so the picture can settle */
  async roadside(g) {
    const { length, closed } = g.info.road;
    const anchors = await look(g.page, 'roadsideAnchors');
    const approach = 13;
    // the first tripod after the photo spot that sees the car coming; one on the hill side (the lake behind the car) if there is one near
    const ahead = (a) => {
      let d = a.station - (g.opts.spot - 40);
      if (closed && length > 0) d -= length * Math.floor(d / length);
      return d;
    };
    const usable = anchors.filter((a) => a.kind === 'tripod' && a.visibleBefore >= 60).sort((a, b) => ahead(a) - ahead(b));
    const anchor = usable.find((a) => a.side === -1 && ahead(a) < 260) ?? usable[0] ?? null;
    if (anchor === null) {
      await look(g.page, 'placeCar', g.opts.spot);
      await gameCamera(g.page, 'roadside');
      return { car: true, note: 'no tripod found; the director chose the shot, car at rest' };
    }
    await gameCamera(g.page, 'roadside');
    await look(g.page, 'placeCar', wrapDistance(anchor.station - 170, length, closed));
    await look(g.page, 'setSimulationPaused', false);
    const cruise = await engageAutopilot(g.page, g.opts.driveKmh);
    g.afterShot = () => releaseAutopilot(g.page, cruise);
    // the simulation is held in the very frame the car reaches its mark, so the moment cannot slip away while Node waits
    const stop = await g.page.evaluate(
      ([station, mark, roadLength, timeout]) =>
        new Promise((resolve) => {
          const started = performance.now();
          const tick = () => {
            const d = window.__strada;
            let gap = station - (d.road?.distance ?? 0);
            if (roadLength > 0) gap -= roadLength * Math.round(gap / roadLength);
            const hit = gap <= mark;
            if (hit || performance.now() - started > timeout) {
              if (hit) window.__stradaTest.look.setSimulationPaused(true);
              return resolve({ hit, speedKmh: d.speedKmh, distance: d.road?.distance ?? null });
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      [anchor.station, approach, closed ? length : 0, 420_000],
    );
    const onAir = await g.page.evaluate(() => window.__stradaTest.game.cameras.roadsideAnchor);
    return {
      car: true,
      settle: 24,
      note: `tripod ${anchor.index} (${anchor.side === -1 ? 'hill' : 'lake'} side) at ${anchor.station.toFixed(0)} m, on air: tripod ${onAir}; car frozen ${approach} m before it at ${stop.speedKmh.toFixed(0)} km/h${stop.hit ? '' : ' (TIMED OUT before reaching it)'}`,
    };
  },

  /** front three-quarter from the hill side, the front wheels turned toward the camera */
  async front34(g) {
    const frame = await g.park();
    await drive(g.page, { steer: -0.55, handbrake: true }, 90); // to the right: the left front wheel shows its face to a camera on the left
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [L * 0.5 + L * 0.74, 0.95, -L * 0.62], [0.25, 0.78, 0], 36);
    return { car: true };
  },

  /** rear three-quarter from the hill side, toward the water and the far shore */
  async rear34(g) {
    const frame = await g.park();
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [-(L * 0.5 + L * 0.76), 1.1, -L * 0.6], [-0.2, 0.8, 0], 36);
    return { car: true };
  },

  /** the side of the car from the hill side, the guardrail and the water behind it */
  async side(g) {
    const frame = await g.park();
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [0.1, 0.95, -L * 1.42], [0.1, 0.64, 0], 36);
    return { car: true };
  },

  /** low in front of the nose, slightly off the centre line */
  async 'front-low'(g) {
    const frame = await g.park();
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [L * 0.5 + L * 0.6, 0.34, -L * 0.2], [0.9, 0.58, 0], 40);
    return { car: true };
  },

  /** the front-left wheel and its brake filling the frame */
  async wheel(g) {
    const frame = await g.park();
    const [x, y, z] = frame.spec.wheelCentres.FL;
    const r = frame.spec.tyreRadiusM;
    await freeCamera(g.page, frame, [x + r * 0.6, y + r * 0.3, z - r * 5.2], [x, y, z], 26, 0.05);
    return { dark: true };
  },

  /**
   * The front-right wheel from the lake side, where the low sun lights it. The car stands in the
   * other lane for this one, so that the camera has room between the car and the guardrail.
   */
  async 'wheel-lit'(g) {
    const frame = await g.park(-g.info.road.halfWidth * 0.28);
    const [x, y, z] = frame.spec.wheelCentres.FR;
    const r = frame.spec.tyreRadiusM;
    await freeCamera(g.page, frame, [x + r * 0.6, y + r * 0.3, z + r * 5.2], [x, y, z], 26, 0.05);
    return { note: 'car moved to the left lane to make room for the camera' };
  },

  /** high rear three-quarter, like a title shot: the car, the road ahead and the lake */
  async top34(g) {
    const frame = await g.park();
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [-(L * 0.5 + L * 0.8), 2.8, -L * 0.5], [L * 0.36, 0.55, 0.1], 42);
    return { car: true };
  },

  /** rear three-quarter with the dipped beam, the tail lights and the brake lights on */
  async lights(g) {
    const frame = await g.park();
    const lights = await setLights(g.page, true);
    g.afterShot = () => setLights(g.page, false);
    const held = await drive(g.page, { handbrake: true }, 12); // the handbrake lights the brake lamps without moving the car
    const L = frame.spec.lengthM;
    await freeCamera(g.page, frame, [-(L * 0.5 + L * 0.62), 0.82, -L * 0.42], [0.1, 0.6, 0.05], 36);
    return { car: true, note: `lamps ${lights.lamps === null ? 'not offered by the car' : lights.lamps ? 'on' : 'off'}, road beams ${lights.beams === null ? 'not offered by the renderer' : lights.beams ? 'on' : 'off'}, brake light ${round(held.brakeLight, 2)}` };
  },
};

async function captureView(g, view) {
  const { page, opts } = g;
  g.afterShot = null;
  await look(page, 'setAutopilot', false);
  await look(page, 'setSimulationPaused', false);
  const setup = await VIEWS[view](g);
  if (setup.live !== true) {
    await look(page, 'setSimulationPaused', true);
    await waitFrames(page, setup.settle ?? opts.settle);
  }
  const file = `${view}.png`;
  const png = await page.screenshot({ type: 'png', timeout: 180_000 });
  // everything below describes the frame that was just photographed: read it before anything moves
  const state = await snapshot(page);
  const { frame, lens, onScreen, free } = state;
  const framing = setup.framing === true ? await chaseFraming(page) : setup.cockpit === true ? await cockpitFraming(page) : null;
  if (g.afterShot !== null) await g.afterShot();
  await look(page, 'setAutopilot', false);
  writeFileSync(path.join(opts.out, file), png);

  let image = null;
  const problems = [];
  try {
    const decoded = decodePng(png);
    const small = subsample(decoded, 4);
    image = imageStats(small.data, small.width, small.height);
    // a close-up of the car's shaded side at dusk is mostly dark by nature; a black frame is still a fault
    problems.push(...captureProblems(image).filter((problem) => setup.dark !== true || problem !== 'mostly black'));
    const expected = { width: Math.round(VIEW.width * opts.dpr), height: Math.round(VIEW.height * opts.dpr) };
    if (decoded.width !== expected.width || decoded.height !== expected.height) problems.push(`size ${decoded.width}x${decoded.height}, expected ${expected.width}x${expected.height}`);
  } catch (error) {
    problems.push(`could not read the PNG: ${firstLine(error)}`);
  }
  if (setup.car === true && onScreen !== null && onScreen.inFrame !== true) problems.push('the car is outside the frame');
  if (framing !== null && view === 'chase') {
    if (!framing.wholeCarInFrame) problems.push('the chase camera does not hold the whole car in frame');
    if (framing.roadVisibleFromM === null) problems.push('the chase camera sees no road over the roof within 120 m');
  }
  if (framing !== null && setup.cockpit === true) {
    if (framing.hub !== null && (framing.hub.y < 0.6 || framing.hub.y > 1.25)) problems.push(`the steering wheel's hub is at ${framing.hub.y} of the frame's height: not in the lower part of the cockpit view`);
    if (framing.road40m === null || framing.road40m.inFrame !== true) problems.push('the road 40 m ahead is not in the cockpit view');
    else if (framing.hub !== null && framing.road40m.y >= framing.hub.y) problems.push('the road ahead does not show above the steering wheel');
  }
  const cameraInCar = lens === null ? null : toCar(frame, lens.position);
  const where = cameraInCar === null ? '' : `, camera ${cameraInCar.x.toFixed(2)} m ahead, ${cameraInCar.y.toFixed(2)} m up, ${cameraInCar.z.toFixed(2)} m right of the car's origin`;
  log(`  ${file.padEnd(16)} ${free ? 'free camera' : `game camera ${state.camera}`}${where}, ${Math.abs(state.speedKmh).toFixed(0)} km/h, luma ${image === null ? 'n/a' : image.mean}${setup.note ? `  (${setup.note})` : ''}${problems.length > 0 ? `  PROBLEM: ${problems.join('; ')}` : ''}`);
  return {
    file,
    when: new Date().toISOString(),
    live: setup.live === true,
    note: setup.note ?? null,
    camera: free ? 'free' : state.camera,
    cameraPose: lens === null ? null : { x: round(lens.position.x, 2), y: round(lens.position.y, 2), z: round(lens.position.z, 2), fovDeg: round(lens.fovDeg, 1) },
    /** the camera in the car's frame: x forward, y up, z right, metres from the origin on the road at mid-wheelbase */
    cameraInCarFrame: cameraInCar === null ? null : { x: round(cameraInCar.x), y: round(cameraInCar.y), z: round(cameraInCar.z) },
    car: state.road === null ? null : { distance: round(state.road.distance, 1), lateral: round(state.road.lateral, 2), speedKmh: round(state.speedKmh, 1), heightAboveRoad: round(state.heightAboveRoad), onScreen: onScreen === null ? null : { x: round(onScreen.x), y: round(onScreen.y), distance: round(onScreen.distance, 1), inFrame: onScreen.inFrame } },
    framing,
    image,
    problems,
  };
}

// ---------------------------------------------------------------------------------------------
// Contact sheet
// ---------------------------------------------------------------------------------------------

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** All views with their names on one PNG. The page and its images are served from memory. */
export async function renderSheet(browser, { title, subtitle, warning, cells, outFile, columns = 4, cellWidth = 640 }) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    const figures = cells.map((cell, i) => `<figure><img src="/image/${i}"><figcaption><b>${escapeHtml(cell.name)}</b>${cell.note ? `<span>${escapeHtml(cell.note)}</span>` : ''}</figcaption></figure>`).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; background: #121416; }
      #sheet { display: inline-block; padding: 18px; background: #121416; font-family: -apple-system, 'Helvetica Neue', Arial, sans-serif; color: #ecebe4; }
      h1 { margin: 0 0 4px; font-size: 26px; font-weight: 650; }
      p { margin: 0 0 14px; font-size: 15px; color: #9da39c; }
      p.warning { color: #121416; background: #f0b429; padding: 8px 12px; font-weight: 650; font-size: 17px; display: inline-block; }
      #grid { display: grid; grid-template-columns: repeat(${columns}, ${cellWidth}px); gap: 12px; }
      figure { margin: 0; position: relative; }
      img { display: block; width: ${cellWidth}px; height: auto; }
      figcaption { position: absolute; left: 0; bottom: 0; right: 0; padding: 5px 9px; background: rgba(10, 12, 14, 0.72); font-size: 14px; display: flex; gap: 10px; align-items: baseline; white-space: nowrap; overflow: hidden; }
      figcaption b { font-weight: 650; font-size: 16px; }
      figcaption span { color: #b9beb7; overflow: hidden; text-overflow: ellipsis; }
    </style></head><body><div id="sheet"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle)}</p>${warning ? `<p class="warning">${escapeHtml(warning)}</p>` : ''}<div id="grid">${figures}</div></div></body></html>`;
    await page.route('http://cargame.sheet/**', (route) => {
      const match = /^\/image\/(\d+)$/.exec(new URL(route.request().url()).pathname);
      if (match !== null) {
        const cell = cells[Number(match[1])];
        if (cell === undefined) return route.fulfill({ status: 404, body: 'no such image' });
        return route.fulfill({ status: 200, contentType: 'image/png', body: readFileSync(cell.file) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });
    await page.goto('http://cargame.sheet/', { waitUntil: 'load' });
    await page.evaluate(() => Promise.all([...document.querySelectorAll('img')].map((image) => image.decode())));
    const sheet = page.locator('#sheet');
    const box = await sheet.boundingBox();
    if (box === null) throw new Error('the sheet did not lay out');
    await page.setViewportSize({ width: Math.ceil(box.width), height: Math.ceil(box.height) });
    await sheet.screenshot({ path: outFile, type: 'png' });
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

/** "m4 "BMW M4 Competition" from assets/car/m4/strada-m4.glb", with the fallback spelled out. */
export function describeStatus(status) {
  const shown = `${status.id} "${status.name}" (spec "${status.specName}", ${status.source}${status.asset === null ? '' : ` ${status.asset}`})`;
  return status.fallback ? `${shown}, the FALLBACK for ${status.requested} "${status.requestedName}" — ${status.reason}` : shown;
}

async function main() {
  const opts = readOptions(process.argv.slice(2));
  if (opts === null) {
    console.log(USAGE);
    return 0;
  }
  mkdirSync(opts.out, { recursive: true });
  const requested = CARS[opts.car];

  const started = Date.now();
  let server = null;
  let browser = null;
  let cleaning = null;
  let interrupted = false;
  /** stops the server and the browser and removes the bundle; every caller waits for the same run */
  const cleanup = () => {
    cleaning ??= (async () => {
      server?.kill(); // first, and synchronous: the server goes down even if closing the browser hangs
      if (browser !== null) await browser.close().catch(() => undefined);
      if (server !== null) await server.stop().catch(() => undefined);
      if (!opts.keepDist && opts.build) rmSync(opts.dist, { recursive: true, force: true });
    })();
    return cleaning;
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (interrupted) return;
      interrupted = true;
      log(`${signal}: shutting down`);
      void cleanup().finally(() => process.exit(130));
    });
  }
  process.on('exit', () => server?.kill('SIGKILL')); // last resort: never leave the server behind

  const reportFile = path.join(opts.out, 'report.json');
  const report = {
    schema: 1,
    when: new Date().toISOString(),
    command: `node dev/cargame/capture.mjs ${process.argv.slice(2).join(' ')}`.trim(),
    requested: { id: requested.id, name: requested.name, specFile: requested.specFile },
    allowFallback: opts.allowFallback,
    /** which car is really on screen, read back from window.__strada.car */
    car: null,
    carIsTheOneAskedFor: false,
    scene: opts.scene,
    tier: opts.tier,
    renderer: opts.renderer,
    served: opts.dev ? 'Vite dev server (the working tree)' : 'test-mode bundle',
    spot: opts.spot,
    checks: null,
    views: {},
    sheet: null,
    problems: [],
    failures: [],
  };
  let exitCode = 0;

  try {
    if (opts.build) buildBundle(opts);
    server = await startServer(opts);
    // our own signal handlers do the cleanup; Playwright's would exit the process before the server is stopped
    browser = await chromium.launch({ channel: 'chrome', headless: !opts.headed, args: [...CHROME_ARGS], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    report.browser = `Chrome ${browser.version()}${opts.headed ? '' : ' (new headless)'}`;
    report.loadAverage = { start: os.loadavg().map((x) => round(x, 2)) };

    const game = await openGame(browser, server, opts);
    const { page } = game;
    try {
      report.url = game.url;
      report.backend = game.diagnostics.backend;
      report.bootMs = { wall: game.bootMs, stages: game.diagnostics.bootMs };
      report.readyLine = game.consoleLog.ready;

      // --- which car is on screen? -------------------------------------------------------------
      const status = game.diagnostics.car;
      if (status === null || typeof status !== 'object') throw new Error('window.__strada.car is missing: this build cannot say which car is on screen (src/main.ts must expose it)');
      report.car = status;
      report.carIsTheOneAskedFor = status.id === opts.car && status.fallback !== true;
      log(`asked for: ${requested.id} "${requested.name}"`);
      log(`on screen: ${describeStatus(status)}`);
      if (!report.carIsTheOneAskedFor) {
        const message = `the car on screen is NOT the car that was asked for: asked for ${requested.id} "${requested.name}", the game shows ${status.id} "${status.name}"${status.reason ? ` (${status.reason})` : ''}`;
        if (!opts.allowFallback) {
          report.failures.push(message);
          log(`ERROR ${message}`);
          log('nothing was photographed. Pass --allow-fallback to photograph the stand-in, labelled as such.');
          exitCode = 2;
          return exitCode;
        }
        report.problems.push(`FALLBACK: ${message}`);
        log(`WARNING ${message}; photographing it as a fallback (--allow-fallback)`);
      }
      if (/m4/i.test(opts.car) && report.carIsTheOneAskedFor && !/m4/i.test(`${status.specId} ${status.specName}`)) {
        report.problems.push(`the spec in ${requested.specFile} calls itself "${status.specName}" (${status.specId}): is this really the M4's file?`);
      }

      const streaming = await warmUp(page);
      report.streaming = streaming;
      if (!(await look(page, 'lockRenderScale', 1))) log('  this build cannot lock the render scale; captures use the dynamic scale');
      const g = {
        page,
        opts,
        info: await look(page, 'info'),
        afterShot: null,
        /** the car at rest at the photo spot (in its lane, or `lateral` metres right of the centre line) with the simulation held, and its pose */
        async park(lateral = null) {
          await look(page, 'placeCar', opts.spot, lateral);
          await look(page, 'setSimulationPaused', true);
          return carFrame(page);
        },
      };

      // --- measurements -------------------------------------------------------------------------
      if (opts.checks) {
        await look(page, 'setFreeCamera', null);
        await look(page, 'setCameraMode', 'tpv');
        await g.park();
        const rest = await measureAtRest(page);
        const steering = await measureSteering(page);
        await look(page, 'setCameraMode', 'fpv');
        await waitFrames(page, 3);
        const lens = await measureCockpitLens(page);
        await look(page, 'setCameraMode', 'tpv');
        const problems = judge(rest, steering, lens);
        report.checks = { passed: problems.length === 0, problems, rest, steering, cockpitLens: lens };
        const signed = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${x}`);
        log(`checks at ${rest.road.distance} m: chassis origin ${signed(rest.chassisAboveSurface)} m from the road, leaning ${rest.tiltDeg} deg against it; model ${rest.box.length} x ${rest.box.width} x ${rest.box.height} m (spec ${rest.spec.lengthM} x ${rest.spec.widthM} x ${rest.spec.heightM})`);
        for (const w of rest.wheels) {
          if (w.missing) continue;
          log(`  wheel_${w.id}: centre ${w.local.join(', ')} (spec ${w.spec.join(', ')}), tyre radius ${w.measuredRadius} (spec ${w.specRadius}), lowest point ${signed(w.tyreGap)} m from the road as drawn${w.drawnBy === null ? ' (no drawn road found: the collider)' : ` ("${w.drawnBy}")`}, ${signed(w.tyreGapToCollider)} m from the collider, ${w.inContact ? 'in contact' : 'NO CONTACT'}`);
        }
        log(`  eye ${rest.eye.local.join(', ')}${rest.eye.spec ? ` (spec ${rest.eye.spec.join(', ')})` : ''}, ${rest.eye.toSteeringWheel ?? '?'} m from the steering wheel; cockpit camera ${lens.fromEye} m from it, lens ${round(lens.fovDeg, 1)} deg, near plane ${lens.near} m, nearest geometry in view ${lens.nearestGeometry ?? 'none'} m (${lens.nearestPart ?? '-'})`);
        if (steering.node) log(`  steering: full lock ${steering.steerAngleDeg} deg at the road wheels (nodes ${steering.frontWheelsDeg.join(', ')}), wheel turned ${steering.turnedDeg} deg (ratio says ${steering.expectedDeg}) about ${steering.axis.join(', ')}${steering.specAxis ? `, ${steering.axisOffDeg} deg off the spec's column` : ''}; rim centre ${steering.rim?.centreOffAxis ?? '?'} m off the axis`);
        else log(`  steering: full lock ${steering.steerAngleDeg} deg at the road wheels (nodes ${steering.frontWheelsDeg.join(', ')}); the model has no steering_wheel node`);
        for (const p of problems) log(`  CHECK FAILED: ${p}`);
        if (problems.length > 0) {
          report.failures.push(...problems.map((p) => `check: ${p}`));
          exitCode = Math.max(exitCode, 1);
        }
      }

      // --- views ----------------------------------------------------------------------------------
      for (const view of opts.views) {
        try {
          report.views[view] = await captureView(g, view);
          for (const p of report.views[view].problems) report.problems.push(`${view}: ${p}`);
        } catch (error) {
          const message = firstLine(error);
          log(`  FAILED ${view}: ${message}`);
          report.views[view] = { file: null, when: new Date().toISOString(), problems: [`capture failed: ${message}`] };
          report.failures.push(`view ${view}: ${message}`);
          exitCode = Math.max(exitCode, 1);
          await g.afterShot?.().catch(() => undefined);
        }
      }
      report.console = { errors: game.consoleLog.errors.slice(0, 40), warnings: [...new Set(game.consoleLog.warnings)].slice(0, 40) };
    } finally {
      await game.context.close().catch(() => undefined);
    }

    // --- contact sheet ----------------------------------------------------------------------------
    const cells = opts.views.filter((view) => typeof report.views[view]?.file === 'string').map((view) => ({ name: view, note: report.views[view].note ?? '', file: path.join(opts.out, report.views[view].file) }));
    if (cells.length > 0) {
      const status = report.car;
      const sheetFile = path.join(opts.out, 'sheet.png');
      await renderSheet(browser, {
        title: `${status.name} (${status.id}) in the game`,
        subtitle: `${opts.scene} scene at ${opts.spot} m · tier ${opts.tier} · ${report.backend} · model ${status.asset ?? 'built in'} · ${report.when.slice(0, 16).replace('T', ' ')} UTC`,
        warning: report.carIsTheOneAskedFor ? null : `FALLBACK: asked for ${requested.id} "${requested.name}" — these pictures show the built-in ${status.name}, not that car`,
        cells,
        outFile: sheetFile,
      });
      report.sheet = 'sheet.png';
      log(`wrote ${path.relative(ROOT, sheetFile)}`);
    }
    if (interrupted) throw new Error('interrupted');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.failures.push(message);
    console.error(`[cargame] ${message}`);
    exitCode = Math.max(exitCode, 1);
  } finally {
    report.seconds = Math.round((Date.now() - started) / 1000);
    if (report.loadAverage) report.loadAverage.end = os.loadavg().map((x) => round(x, 2));
    report.exitCode = exitCode;
    if (!interrupted) {
      writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
      log(`wrote ${path.relative(ROOT, reportFile)} (${Object.values(report.views).filter((v) => typeof v.file === 'string').length} views, ${report.seconds} s)`);
    }
    await cleanup();
  }

  for (const p of report.problems) log(`PROBLEM ${p}`);
  for (const f of report.failures) log(`FAILED ${f}`);
  return exitCode;
}

// run only as a script: other scripts import the helpers above
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[cargame] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
