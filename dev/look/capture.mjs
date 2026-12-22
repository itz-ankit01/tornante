#!/usr/bin/env node
/**
 * Look harness: captures and metrics of the integrated game (see dev/look/README.md).
 *
 *   node dev/look/capture.mjs --port 5183 --out docs/look/round-0 --tag round-0
 *
 * It builds a test-mode production bundle into test-results/look/dist-<tag>/, serves it with
 * `vite preview` on the given port, drives Chrome through window.__stradaTest.look, writes one PNG
 * per tier and view plus metrics.json, and always shuts the server and the browser down again.
 */
import { chromium } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  BACKENDS,
  CHROME_ARGS,
  LAKE_VIEW_NAMES,
  SCENE_NAMES,
  TIER_NAMES,
  VIEW_NAMES,
  captureFileName,
  captureProblems,
  imageStats,
  metricsFileName,
  parseArgs,
  parseInteger,
  parseList,
  parseNumber,
  parseViewport,
  pickRoadsideAnchor,
  roadCameraPose,
  sanitizeTag,
  summarise,
  summaryFileName,
  viewNamesFor,
  viewSize,
  wrapDistance,
} from './lib.ts';
import { LAKE_GENERATED } from '../../src/config/scene-lake.ts';
import { decodePng, subsample } from './png.ts';
import { renderSummary } from './summary.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');

const USAGE = `Usage: node dev/look/capture.mjs --port <port> [options]

  --port <n>              port for vite preview (required; use the one assigned to you)
  --out <dir>             output folder (default test-results/look/<tag>)
  --tag <name>            names the run and its private bundle folder (default: the folder name of --out)
  --tiers <list>          quality tiers, comma-separated or "all" (default high,medium)
  --scene <name>          forest (default) or lake: the scene to boot (adds ?scene=<name>) and its views
  --views <list>          forest: ${VIEW_NAMES.join(', ')}
                          lake: ${LAKE_VIEW_NAMES.join(', ')}
                          comma-separated, "all" or "none" (default all)
  --page <path>           page to open instead of the game, for example dev/route/index.html (needs --dev)
  --dev                   serve the working tree with the Vite dev server instead of building a bundle
  --server <url>          use a dev server that is already running (your own, on your port) and leave it running
  --dpr <n>               device pixel ratio of the captures (default 1)
  --backend <name>        webgpu or webgl2 (default webgpu)
  --scale <n|auto>        render scale of the captures: a number locks it, "auto" leaves it dynamic (default 1)
  --settle <frames>       frames a still view settles before the screenshot (default 45)
  --metrics-viewport <v>  viewport of the measurements (default 1440x900@2)
  --seconds <n>           length of the live autopilot sample (default 10)
  --burst-frames <n>      frames per burst benchmark (default 60)
  --no-metrics            captures only
  --no-auto               skip the boot that records which tier the automatic choice picks
  --no-build              reuse the bundle already in test-results/look/dist-<tag>/
  --source <dir>          build from another copy of the source tree instead of this one (a snapshot
                          with index.html, vite.config.ts, src/, public/, dev/look/ and node_modules)
  --keep-dist             keep that bundle afterwards (default: delete it)
  --headed                show the browser window
  --help
`;

/** road distance of the reference spot: an S-bend climbing into the backlit canopy (boot.spec.ts uses it too) */
let SPOT = 425;
/** chase-drive: the autopilot starts here from rest and is photographed after this much simulated time */
const DRIVE_START = 281;
const DRIVE_SECONDS = 8;
/** live sample: the autopilot starts here, so every run measures the same stretch of road */
let LIVE_START = 300;
/** the lake route's spots for the measurements: the open east shore */
const LAKE_SPOT = 640;
const LAKE_LIVE_START = 500;
/** photo view: the car is parked this far along the road beyond the tripod, near the right-hand edge */
const PHOTO_CAR_AHEAD = 32;
const PHOTO_CAR_EDGE_INSET = 1.15;
/** roadside view: the car waits this far before the tripod it is filmed from */
const ROADSIDE_APPROACH = 13;
const PHYSICS_HZ = 120;
const BOOT_TIMEOUT_MS = 6 * 60_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (x, digits = 2) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : null);
const log = (...parts) => console.log(`[look ${new Date().toTimeString().slice(0, 8)}]`, ...parts);

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

function readOptions(argv) {
  const args = parseArgs(argv, {
    values: ['port', 'out', 'tag', 'tiers', 'views', 'dpr', 'backend', 'scale', 'settle', 'metrics-viewport', 'seconds', 'burst-frames', 'source', 'scene', 'page', 'server'],
    flags: ['no-metrics', 'no-auto', 'no-build', 'keep-dist', 'headed', 'help', 'dev'],
  });
  if (args.flags.help) return null;
  if (args.positional.length > 0) throw new Error(`unexpected argument "${args.positional[0]}"`);
  if (args.values.port === undefined) throw new Error('--port is required');
  const port = parseInteger(args.values.port, '--port', 1024, 65535);
  if (port === 4173) throw new Error('port 4173 is the owner\'s running game; use the port assigned to you');
  const tag = sanitizeTag(args.values.tag ?? (args.values.out !== undefined ? path.basename(path.resolve(ROOT, args.values.out)) : `port-${port}`));
  const out = path.resolve(ROOT, args.values.out ?? `test-results/look/${tag}`);
  const backend = parseList(args.values.backend ?? 'webgpu', BACKENDS, 'backend');
  if (backend.length !== 1) throw new Error('--backend takes exactly one of webgpu, webgl2');
  const scaleText = (args.values.scale ?? '1').trim().toLowerCase();
  const scene = parseList(args.values.scene ?? 'forest', SCENE_NAMES, 'scene');
  if (scene.length !== 1) throw new Error('--scene takes exactly one of forest, lake');
  const page = (args.values.page ?? '').replace(/^\/+/, '');
  const serverUrl = args.values.server === undefined ? null : args.values.server.replace(/\/+$/, '');
  const dev = args.flags.dev === true || serverUrl !== null;
  if (page !== '' && !dev) throw new Error('--page needs --dev: only the game itself is built into a bundle');
  if (dev && args.values.source !== undefined) throw new Error('--dev serves the working tree: it cannot be combined with --source');
  return {
    scene: scene[0],
    page,
    dev,
    serverUrl,
    port,
    tag,
    out,
    dist: path.join(ROOT, 'test-results/look', `dist-${tag}`),
    tiers: parseList(args.values.tiers ?? 'high,medium', TIER_NAMES, 'tier'),
    views: parseList(args.values.views ?? 'all', viewNamesFor(scene[0]), 'view'),
    dpr: parseNumber(args.values.dpr ?? '1', '--dpr', 0.5, 4),
    backend: backend[0],
    scale: scaleText === 'auto' ? null : parseNumber(scaleText, '--scale', 0.25, 1),
    settle: parseInteger(args.values.settle ?? '45', '--settle', 1, 2000),
    metricsViewport: parseViewport(args.values['metrics-viewport'] ?? '1440x900@2'),
    seconds: parseNumber(args.values.seconds ?? '10', '--seconds', 1, 120),
    burstFrames: parseInteger(args.values['burst-frames'] ?? '60', '--burst-frames', 5, 2000),
    metrics: args.flags['no-metrics'] !== true,
    auto: args.flags['no-auto'] !== true,
    build: args.flags['no-build'] !== true && !dev,
    source: args.values.source === undefined ? null : path.resolve(ROOT, args.values.source),
    keepDist: args.flags['keep-dist'] === true,
    headed: args.flags.headed === true,
  };
}

// ---------------------------------------------------------------------------------------------
// Bundle and server
// ---------------------------------------------------------------------------------------------

/**
 * A test-mode production bundle (window.__strada and window.__stradaTest present) in a folder of
 * its own. --bypass-lock: several agents build and preview in this project at the same time, each
 * with its own folder and port, which Vite's per-project command lock would refuse.
 */
function buildBundle(opts) {
  if (opts.source !== null && !existsSync(path.join(opts.source, 'index.html'))) throw new Error(`--source ${path.relative(ROOT, opts.source)} has no index.html`);
  log(`building the test-mode bundle into ${path.relative(ROOT, opts.dist)}${opts.source === null ? '' : ` from ${path.relative(ROOT, opts.source)}`}`);
  const root = opts.source === null ? [] : [opts.source];
  const result = spawnSync(process.execPath, [VITE, 'build', ...root, '--mode', 'e2e', '--outDir', opts.dist, '--emptyOutDir', '--logLevel', 'warn', '--bypass-lock'], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.status !== 0) throw new Error(`vite build failed (exit ${result.status ?? result.signal})`);
}

/**
 * Serves the bundle on 127.0.0.1:<port>. The address is explicit because `localhost` can mean
 * 127.0.0.1 or ::1, and somebody else's server may listen on the other one. The server counts as
 * up only when it answers with this bundle's own index.html while our process is alive.
 */
async function startPreview(opts) {
  const indexFile = path.join(opts.dist, 'index.html');
  if (!existsSync(indexFile)) throw new Error(`no bundle in ${path.relative(ROOT, opts.dist)} (run without --no-build)`);
  const indexHtml = readFileSync(indexFile, 'utf8');
  const child = spawn(process.execPath, [VITE, 'preview', '--mode', 'e2e', '--outDir', opts.dist, '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));

  const url = `http://127.0.0.1:${opts.port}`;
  const deadline = Date.now() + 30_000;
  try {
    for (;;) {
      let ours = false;
      try {
        const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(2000) });
        ours = response.ok && (await response.text()) === indexHtml;
      } catch {
        // not listening yet
      }
      if (exited !== null) throw new Error(`vite preview stopped at once (is port ${opts.port} in use?)\n${output.trim()}`);
      if (ours) break;
      if (Date.now() > deadline) throw new Error(`vite preview did not serve the bundle on ${url} within 30 s (is something else answering on that port?)\n${output.trim()}`);
      await sleep(150);
    }
  } catch (error) {
    if (exited === null) child.kill('SIGKILL'); // never leave a half-started server behind
    throw error;
  }
  log(`serving on ${url} (pid ${child.pid})`);
  return {
    url,
    pid: child.pid,
    /** sends the stop signal at once (synchronous; safe to call from an exit handler) */
    kill(signal = 'SIGTERM') {
      if (exited === null) child.kill(signal);
    },
    /** stops the server and waits until it is gone */
    async stop() {
      if (exited !== null) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await gone;
      clearTimeout(timer);
    },
  };
}

/**
 * Serves the working tree with the Vite dev server on 127.0.0.1:<port> (--dev): no bundle is
 * built, so a look at a change takes seconds, and dev pages such as dev/route/index.html can be
 * opened (--page). The diagnostics and the look hooks are present in dev builds.
 */
async function startDevServer(opts) {
  // (its own configuration: no hot reload and no file watcher, see dev/look/vite.dev.config.ts)
  const child = spawn(process.execPath, [VITE, '--config', 'dev/look/vite.dev.config.ts', '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  const url = `http://127.0.0.1:${opts.port}`;
  const deadline = Date.now() + 60_000;
  try {
    for (;;) {
      let up = false;
      try {
        const response = await fetch(`${url}/${opts.page}`, { signal: AbortSignal.timeout(4000) });
        up = response.ok && (await response.text()).includes('<script type="module"');
      } catch {
        // not listening yet
      }
      if (exited !== null) throw new Error(`the Vite dev server stopped at once (is port ${opts.port} in use?)\n${output.trim()}`);
      if (up) break;
      if (Date.now() > deadline) throw new Error(`the Vite dev server did not answer on ${url} within 60 s\n${output.trim()}`);
      await sleep(200);
    }
  } catch (error) {
    if (exited === null) child.kill('SIGKILL');
    throw error;
  }
  log(`dev server on ${url} (pid ${child.pid})`);
  return {
    url,
    pid: child.pid,
    kill(signal = 'SIGTERM') {
      if (exited === null) child.kill(signal);
    },
    async stop() {
      if (exited !== null) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await gone;
      clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------------------------

/** Calls window.__stradaTest.look.<method>(...args) in the page. */
function call(page, method, ...args) {
  return page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]);
}

function diagnostics(page) {
  return page.evaluate(() => {
    const d = window.__strada;
    return {
      tier: d.tier,
      worldTier: d.worldTier,
      backend: d.backend,
      camera: d.camera,
      autopilot: d.autopilot,
      speedKmh: d.speedKmh,
      road: d.road,
      frames: d.frames,
      physicsSteps: d.physicsSteps,
      fps: d.fps,
      frameMs: d.frameMs,
      gpuMs: d.gpuMs,
      renderScale: d.renderScale,
      drawCalls: d.drawCalls,
      triangles: d.triangles,
      streaming: d.streaming,
      bootMs: d.bootMs,
    };
  });
}

async function waitFrames(page, count, timeoutMs = 180_000) {
  const start = await page.evaluate(() => window.__strada.frames);
  await page.waitForFunction((target) => window.__strada.frames >= target, start + count, { timeout: timeoutMs, polling: 100 });
}

async function waitPhysicsSteps(page, count, timeoutMs = 180_000) {
  const start = await page.evaluate(() => window.__strada.physicsSteps);
  await page.waitForFunction((target) => window.__strada.physicsSteps >= target, start + count, { timeout: timeoutMs, polling: 50 });
}

/**
 * Hides everything but the game canvas: the canvas and its ancestors are marked, every other
 * element under <body> is made invisible (also ones the HUD adds later).
 */
async function hideHud(page) {
  await page.evaluate(() => {
    const canvas = window.__stradaTest?.game?.render?.canvas ?? document.querySelector('canvas');
    for (let node = canvas; node !== null && node !== undefined && node !== document.documentElement; node = node.parentElement) node.setAttribute('data-look-keep', '');
    const style = document.createElement('style');
    style.textContent = 'body :not([data-look-keep]) { visibility: hidden !important; }';
    document.head.appendChild(style);
  });
}

let pageLoads = 0;

/** Opens the game in a fresh browser context and waits until the drive loop runs. */
async function openGame(browser, server, opts, { width, height, dpr, params, label }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const consoleLog = { errors: [], warnings: [] };
  page.on('console', (message) => {
    if (message.type() === 'error') consoleLog.errors.push(message.text().slice(0, 500));
    else if (message.type() === 'warning') consoleLog.warnings.push(message.text().slice(0, 500));
  });
  page.on('pageerror', (error) => consoleLog.errors.push(`uncaught: ${error.message}`.slice(0, 500)));

  const query = new URLSearchParams();
  if (opts.backend === 'webgl2') query.set('renderer', 'webgl2');
  query.set('scene', opts.scene); // always explicit: the game opens with the lake, this harness defaults to the forest
  for (const [key, value] of Object.entries(params)) query.set(key, String(value));
  const url = `${server.url}/${opts.page}?${query}`;
  const order = ++pageLoads;
  const started = Date.now();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    // main.ts installs window.__strada before it starts loading: without it this is not a test-mode build
    await page.waitForFunction(() => window.__strada !== undefined, undefined, { timeout: 30_000, polling: 100 }).catch(() => {
      throw new Error('the page has no window.__strada (the bundle must be built with --mode e2e)');
    });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: BOOT_TIMEOUT_MS, polling: 200 });
    const wallMs = Date.now() - started;
    const error = await page.evaluate(() => window.__strada?.error ?? null);
    if (error !== null) throw new Error(`the game failed to start: ${error}`);
    if (!(await page.evaluate(() => typeof window.__stradaTest?.look?.info === 'function'))) {
      throw new Error('this bundle has no window.__stradaTest.look (it must be built with --mode e2e from a tree that has the hooks in src/main.ts)');
    }
    await hideHud(page);
    const d = await diagnostics(page);
    const expected = opts.backend === 'webgl2' ? 'WebGL2' : 'WebGPU';
    if (d.backend !== expected) throw new Error(`asked for ${expected} but the game runs on ${d.backend} (is WebGPU available in this Chrome?)`);
    log(`${label}: ready in ${(wallMs / 1000).toFixed(1)} s (tier ${d.tier}, world ${d.worldTier}, ${d.backend})`);
    return { context, page, consoleLog, url, boot: { wallMs, stages: d.bootMs, pageLoad: order }, tier: d.tier, worldTier: d.worldTier };
  } catch (error) {
    await context.close().catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${consoleLog.errors.length > 0 ? `\nconsole: ${consoleLog.errors.slice(0, 5).join('\n         ')}` : ''}`);
  }
}

/**
 * Warm-up: main.ts starts streaming the 2k assets after 120 drive frames; wait until they are
 * in, so that every measurement and capture sees the final textures.
 */
async function warmUp(page) {
  await waitFrames(page, 130);
  await page.waitForFunction(() => window.__strada.streaming === true, undefined, { timeout: 60_000, polling: 200 }).catch(() => undefined);
  const streamed = await Promise.race([call(page, 'streamingDone'), sleep(120_000).then(() => 'timeout')]);
  await waitFrames(page, 20);
  return streamed === true ? 'done' : streamed === 'timeout' ? 'timed out after 120 s' : 'unknown';
}

/**
 * Engages the autopilot. It may refuse while the car is not on its wheels (right after a boot or a
 * teleport), so the request is repeated for a few seconds before giving up.
 */
async function engageAutopilot(g) {
  const deadline = Date.now() + 5000;
  for (;;) {
    if ((await g.call('setAutopilot', true)) === true) return;
    if (Date.now() > deadline) throw new Error('the autopilot refused to engage');
    await sleep(100);
  }
}

/** The counters of one frame as metrics.json records them. */
function counters(stats) {
  return { drawCalls: stats.drawCalls, triangles: stats.triangles, renderCalls: stats.renderCalls, passes: stats.passes, renderScale: stats.renderScale, buffer: `${stats.bufferWidth}x${stats.bufferHeight}` };
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

/**
 * Each view places the car and the camera through the look hooks. A view returns
 * { live: true } when it must be photographed in motion (no pause, no settling) and
 * { car: true } when the car is meant to be in the picture.
 */
const VIEWS = {
  /** the tripod framing of the reference photograph, with the car parked on the road ahead */
  async photo(g) {
    const pv = g.info.photoView;
    const stand = await g.call('roadPoint', pv.distance, pv.lateral);
    await g.call('placeCar', pv.distance + PHOTO_CAR_AHEAD, g.info.road.halfWidth - PHOTO_CAR_EDGE_INSET);
    await g.call('setFreeCamera', roadCameraPose(stand, { height: pv.height, above: 'ground', yawOffsetDeg: pv.yawOffsetDeg, pitchDeg: pv.pitchDeg, fovDeg: pv.fovDeg }));
    return { car: true };
  },

  /** the chase camera with the car at rest at the reference spot */
  async chase(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'tpv');
    await g.call('placeCar', SPOT);
    return { car: true };
  },

  /** the chase camera with the autopilot at speed, photographed in motion */
  async 'chase-drive'(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'tpv');
    await g.call('placeCar', DRIVE_START);
    await g.call('setSimulationPaused', false);
    await engageAutopilot(g);
    await waitPhysicsSteps(g.page, DRIVE_SECONDS * PHYSICS_HZ); // simulated time, so the place is the same at any frame rate
    return { live: true, car: true };
  },

  /** the cockpit camera with the car at rest at the reference spot */
  async cockpit(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'fpv');
    await g.call('placeCar', SPOT);
    return {};
  },

  /** the game's roadside director: a tripod at the road edge with the car approaching it */
  async roadside(g) {
    const { length, closed } = g.info.road;
    const anchors = await g.call('roadsideAnchors');
    const anchor = pickRoadsideAnchor(anchors, SPOT + ROADSIDE_APPROACH, ROADSIDE_APPROACH, length, closed);
    await g.call('setFreeCamera', null);
    await g.call('placeCar', anchor === null ? SPOT : wrapDistance(anchor.station - ROADSIDE_APPROACH, length, closed));
    await g.call('setCameraMode', 'roadside');
    return { car: true, note: anchor === null ? 'no tripod anchor found; the director chose the shot' : `tripod ${anchor.index} at ${anchor.station.toFixed(0)} m` };
  },

  /** standing on the centre line, looking 60 degrees up toward the sun */
  async up(g) {
    const stand = await g.call('roadPoint', SPOT, 0);
    await g.call('placeCar', SPOT - 10);
    await g.call('setFreeCamera', roadCameraPose(stand, { height: 1.6, above: 'road', yawDeg: g.info.sun.azimuthDeg, pitchDeg: 60, fovDeg: 70 }));
    return {};
  },

  /** 0.35 m above the asphalt, looking along the road: aggregate, centre line and sheen */
  async surface(g) {
    const stand = await g.call('roadPoint', SPOT - 12, -0.9);
    await g.call('placeCar', SPOT + 16);
    await g.call('setFreeCamera', roadCameraPose(stand, { height: 0.35, above: 'road', yawOffsetDeg: 0, pitchDeg: -2, fovDeg: 55 }));
    return { car: true };
  },

  /** eye height at the paved edge, looking into the forest at 45 degrees to the road */
  async verge(g) {
    const stand = await g.call('roadPoint', SPOT + 6, g.info.road.halfWidth);
    await g.call('placeCar', SPOT - 10);
    await g.call('setFreeCamera', roadCameraPose(stand, { height: 1.6, above: 'ground', yawOffsetDeg: -45, pitchDeg: 4, fovDeg: 60 }));
    return {};
  },

  /** 60 m above the road, looking down the road corridor */
  async aerial(g) {
    const from = await g.call('roadPoint', SPOT - 60, 0);
    const to = await g.call('roadPoint', SPOT + 90, 0);
    const middle = await g.call('roadPoint', SPOT, 0);
    await g.call('placeCar', SPOT);
    await g.call('setFreeCamera', { position: { x: from.position.x, y: from.position.y + 60, z: from.position.z }, target: to.position, fovDeg: 50, focus: middle.position });
    return {};
  },
};

/** A free camera standing `back` metres behind, `side` metres to the right of and `up` metres above a road point, aimed at `target`. */
function standOff(point, { back = 0, side = 0, up = 0 }, target, fovDeg, focus) {
  return {
    position: { x: point.position.x - point.tangent.x * back + point.right.x * side, y: point.position.y + up, z: point.position.z - point.tangent.z * back + point.right.z * side },
    target,
    fovDeg,
    focus: focus ?? point.position,
  };
}

const above = (p, up) => ({ x: p.x, y: p.y + up, z: p.z });

/**
 * The hero views of the lake route. Road distances come from src/config/scene-lake.ts
 * (LAKE_GENERATED): the views stay on their landmarks when the road is laid out again.
 */
const LAKE = (() => {
  const section = (id) => LAKE_GENERATED.sections.find((s) => s.id === id)?.from ?? 0;
  const viaduct = LAKE_GENERATED.viaduct;
  return {
    /** the south end of the east shore: the road swings west along the bay, the sun over the water */
    title: section('betulleto') - 150,
    /** the open east shore, with a rock cutting on the hill side */
    chaseLake: 640,
    /** in the wood, heading west toward the low sun */
    chaseWood: section('betulleto') + 420,
    viaductFrom: viaduct.from,
    viaductTo: viaduct.to,
    /** the first hairpin of the climb: between the first two legs */
    hairpin: section('tornanti-del-sasso') + 585,
    cockpit: 330,
    roadside: 430,
    overlook: LAKE_GENERATED.overlook,
  };
})();

const LAKE_VIEWS = {
  /** a high three-quarter rear view of the car at the lakeside, as a title shot */
  async title(g) {
    const placed = await g.call('placeCar', LAKE.title);
    const at = await g.call('roadPoint', placed.distance, placed.lateral);
    const ahead = await g.call('roadPoint', placed.distance + 26, 1.5);
    await g.call('setFreeCamera', standOff(at, { back: 6.4, side: -2.6, up: 2.5 }, above(ahead.position, 0.4), 52));
    return { car: true };
  },

  /** the chase camera on the wet road, the lake on one side and rock on the other */
  async 'chase-lake'(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'tpv');
    await g.call('placeCar', LAKE.chaseLake);
    return { car: true };
  },

  /** the chase camera in the wood, toward the low sun */
  async 'chase-wood'(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'tpv');
    await g.call('placeCar', LAKE.chaseWood);
    return { car: true };
  },

  /** the stone viaduct across the inlet, from the cliff road before it, with the car on the deck */
  async viaduct(g) {
    const stand = await g.call('roadPoint', LAKE.viaductFrom - 95, 0);
    const deck = await g.call('roadPoint', (LAKE.viaductFrom + LAKE.viaductTo) / 2, 0);
    await g.call('placeCar', LAKE.viaductFrom + 34);
    // out over the water on the lake side, low enough to see the arches
    await g.call('setFreeCamera', standOff(stand, { side: 58, up: -3 }, above(deck.position, -3), 46, deck.position));
    return { car: true };
  },

  /** a hairpin from above its outside, the car in the turn */
  async hairpin(g) {
    const placed = await g.call('placeCar', LAKE.hairpin);
    const at = await g.call('roadPoint', placed.distance, 0);
    await g.call('setFreeCamera', standOff(at, { back: 30, side: 26, up: 17 }, above(at.position, 0.5), 50));
    return { car: true };
  },

  /** the cockpit camera on the east shore */
  async cockpit(g) {
    await g.call('setFreeCamera', null);
    await g.call('setCameraMode', 'fpv');
    await g.call('placeCar', LAKE.cockpit);
    return {};
  },

  /** the game's roadside director: a tripod at the road edge with the car approaching it */
  async roadside(g) {
    const { length, closed } = g.info.road;
    const anchors = await g.call('roadsideAnchors');
    const anchor = pickRoadsideAnchor(anchors, LAKE.roadside + ROADSIDE_APPROACH, ROADSIDE_APPROACH, length, closed);
    await g.call('setFreeCamera', null);
    await g.call('placeCar', anchor === null ? LAKE.roadside : wrapDistance(anchor.station - ROADSIDE_APPROACH, length, closed));
    await g.call('setCameraMode', 'roadside');
    return { car: true, note: anchor === null ? 'no tripod anchor found; the director chose the shot' : `tripod ${anchor.index} at ${anchor.station.toFixed(0)} m` };
  },

  /** from the overlook, down the length of the lake */
  async vista(g) {
    // the car stands near the brink of the lay-by; the camera, back toward the road, looks over it and down the water
    const placed = await g.call('placeCar', LAKE.overlook + 2, 24);
    const car = await g.call('roadPoint', placed.distance, placed.lateral);
    const stand = await g.call('roadPoint', LAKE.overlook - 1.5, 17.5);
    const dx = car.position.x - stand.position.x, dz = car.position.z - stand.position.z, l = Math.hypot(dx, dz);
    await g.call('setFreeCamera', {
      position: { x: stand.position.x, y: stand.groundY + 1.7, z: stand.position.z },
      target: { x: stand.position.x + (dx / l) * 600, y: 10, z: stand.position.z + (dz / l) * 600 },
      fovDeg: 52,
      focus: car.position,
    });
    return { car: true };
  },

  /** the whole lake from the air, looking toward the sunset */
  async aerial(g) {
    const car = await g.call('placeCar', LAKE.chaseLake);
    await g.call('setFreeCamera', { position: { x: 1050, y: 420, z: 420 }, target: { x: -260, y: 0, z: -120 }, fovDeg: 50, focus: car.position });
    return {};
  },
};

const viewsFor = (scene) => (scene === 'lake' ? LAKE_VIEWS : VIEWS);

async function captureView(g, view, tier, opts) {
  const { page } = g;
  const size = viewSize(view);
  const current = page.viewportSize();
  if (current === null || current.width !== size.width || current.height !== size.height) {
    await page.setViewportSize(size);
    await waitFrames(page, 3);
  }
  await g.call('setAutopilot', false);
  await g.call('setSimulationPaused', false);
  const setup = await viewsFor(opts.scene)[view](g);
  if (setup.live !== true) {
    await g.call('setSimulationPaused', true);
    await waitFrames(page, opts.settle);
  }
  const file = captureFileName(tier, view, opts.backend);
  const png = await page.screenshot({ type: 'png' });
  writeFileSync(path.join(opts.out, file), png);
  const state = await diagnostics(page);
  const free = (await g.call('info')).state.freeCamera;
  const carOnScreen = await g.call('carOnScreen');
  const lens = await g.call('renderCamera');
  const stats = await g.call('frameStats');
  await g.call('setAutopilot', false);

  let image = null;
  const problems = [];
  try {
    const decoded = decodePng(png);
    const small = subsample(decoded, 4);
    image = imageStats(small.data, small.width, small.height);
    problems.push(...captureProblems(image));
    const expected = { width: Math.round(size.width * opts.dpr), height: Math.round(size.height * opts.dpr) };
    if (decoded.width !== expected.width || decoded.height !== expected.height) problems.push(`size ${decoded.width}x${decoded.height}, expected ${expected.width}x${expected.height}`);
  } catch (error) {
    problems.push(`could not read the PNG: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (setup.car === true && carOnScreen !== null && carOnScreen.inFrame !== true) problems.push('the car is outside the frame');
  if (opts.scale !== null && Math.abs(stats.renderScale - opts.scale) > 1e-3) problems.push(`render scale ${stats.renderScale}, expected ${opts.scale}`);

  const where = state.road === null ? '' : `car at ${state.road.distance.toFixed(0)} m`;
  log(`  ${file}  ${stats.drawCalls} draws, ${(stats.triangles / 1e6).toFixed(2)} M triangles, luma ${image === null ? 'n/a' : image.mean}  ${where}${problems.length > 0 ? `  PROBLEM: ${problems.join('; ')}` : ''}`);
  return {
    file,
    when: new Date().toISOString(),
    size: `${Math.round(size.width * opts.dpr)}x${Math.round(size.height * opts.dpr)}`,
    live: setup.live === true,
    note: setup.note ?? null,
    camera: free ? 'free' : state.camera,
    cameraPose: lens === null ? null : { x: round(lens.position.x), y: round(lens.position.y), z: round(lens.position.z), fovDeg: round(lens.fovDeg, 1) },
    car: state.road === null ? null : { distance: round(state.road.distance, 1), lateral: round(state.road.lateral), speedKmh: round(state.speedKmh, 1), onScreen: carOnScreen === null ? null : { x: round(carOnScreen.x, 3), y: round(carOnScreen.y, 3), distance: round(carOnScreen.distance, 1), inFrame: carOnScreen.inFrame } },
    ...counters(stats),
    image,
    problems,
  };
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

/** Boot time, a live autopilot sample, counters of a fixed view and two burst benchmarks for one tier. */
async function measureTier(browser, server, opts, tier) {
  const v = opts.metricsViewport;
  const game = await openGame(browser, server, opts, { width: v.width, height: v.height, dpr: v.dpr, params: { tier, hud: 0 }, label: `metrics ${tier}` });
  const { page } = game;
  const g = { page, call: (method, ...args) => call(page, method, ...args) };
  try {
    const streaming = await warmUp(page);
    const info = await g.call('info');

    // --- live: the autopilot over the same stretch of road, dynamic render scale on ----------
    await g.call('setCameraMode', 'tpv');
    await g.call('placeCar', LIVE_START);
    await engageAutopilot(g);
    await page.waitForFunction(() => window.__strada.speedKmh > 45, undefined, { timeout: 60_000, polling: 100 }).catch(() => undefined);
    const loadAverage = os.loadavg().map((x) => round(x));
    const startRoad = (await diagnostics(page)).road;
    const polled = { drawCalls: [], triangles: [], speedKmh: [] };
    let sampling = true;
    const poll = (async () => {
      while (sampling) {
        const d = await diagnostics(page);
        polled.drawCalls.push(d.drawCalls);
        polled.triangles.push(d.triangles);
        polled.speedKmh.push(d.speedKmh);
        await sleep(250);
      }
    })();
    const samples = await page.evaluate((seconds) => window.__strada.sample(seconds), opts.seconds);
    sampling = false;
    await poll;
    const endRoad = (await diagnostics(page)).road;
    const frameMs = summarise(samples.frameMs);
    const live = {
      when: new Date().toISOString(),
      seconds: opts.seconds,
      from: `autopilot from rest at ${LIVE_START} m, sampled once above 45 km/h`,
      frames: samples.frameMs.length,
      fps: frameMs === null ? null : round(1000 / frameMs.mean, 1),
      frameMs,
      gpuMs: summarise(samples.gpuMs),
      renderScale: summarise(samples.renderScale),
      cpuMs: summarise(samples.cpuMs),
      physicsMs: summarise(samples.physicsMs),
      updateMs: summarise(samples.updateMs),
      renderCpuMs: summarise(samples.renderCpuMs),
      stepsPerFrame: summarise(samples.steps),
      drawCalls: summarise(polled.drawCalls),
      triangles: summarise(polled.triangles),
      speedKmh: summarise(polled.speedKmh),
      travelledM: startRoad === null || endRoad === null ? null : round(endRoad.travelled - startRoad.travelled, 0),
      loadAverage,
    };
    log(`  live ${tier}: ${live.fps} fps, frame p50 ${frameMs?.p50} / p95 ${frameMs?.p95} ms, GPU p50 ${live.gpuMs?.p50 ?? 'n/a'} / p95 ${live.gpuMs?.p95 ?? 'n/a'} ms, scale ${live.renderScale?.p50}, load ${loadAverage[0]}`);

    // --- fixed view: counters per pass and burst timings with the render scale locked ---------
    await g.call('setAutopilot', false);
    await g.call('placeCar', SPOT);
    await g.call('setSimulationPaused', true);
    await waitFrames(page, 20);
    const stats = await g.call('frameStats');
    const fixed = { when: new Date().toISOString(), view: `chase camera, car at rest at ${SPOT} m`, ...counters(stats), memory: stats.memory };
    log(`  counters ${tier}: ${stats.drawCalls} draws, ${(stats.triangles / 1e6).toFixed(2)} M triangles in ${stats.renderCalls ?? '?'} render calls`);
    for (const p of stats.passes ?? []) log(`      ${p.label.padEnd(28)} ${String(p.drawCalls).padStart(5)} draws ${(p.triangles / 1e6).toFixed(2).padStart(7)} M  ${p.width}x${p.height}${p.calls > 1 ? ` (${p.calls} calls)` : ''}`);

    const burstLoad = os.loadavg().map((x) => round(x));
    const full = await g.call('burst', opts.burstFrames, 1);
    const floor = await g.call('burst', opts.burstFrames, info.resolution.minScale);
    const tidy = (b) => (b === null ? null : { renderScale: b.renderScale, msPerFrame: round(b.msPerFrame), cpuMsPerFrame: round(b.cpuMsPerFrame), buffer: `${b.bufferWidth}x${b.bufferHeight}` });
    const burst = { when: new Date().toISOString(), view: fixed.view, frames: opts.burstFrames, scale1: tidy(full), floor: tidy(floor), floorScale: info.resolution.minScale, loadAverage: burstLoad };
    log(`  burst ${tier}: ${burst.scale1?.msPerFrame ?? 'n/a'} ms at 1.0 (${burst.scale1?.buffer ?? ''}), ${burst.floor?.msPerFrame ?? 'n/a'} ms at ${info.resolution.minScale} (${burst.floor?.buffer ?? ''}), load ${burstLoad[0]}`);

    const world = await g.call('worldStats');
    return {
      worldTier: game.worldTier,
      resolution: info.resolution,
      capabilities: info.capabilities,
      streaming,
      boot: { when: new Date().toISOString(), ...game.boot },
      live,
      counters: fixed,
      burst,
      world,
      console: { ...game.consoleLog },
    };
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

/** Boots with no tier given and nothing stored, as a first visit does, and records the benchmark's pick. */
async function measureAuto(browser, server, opts) {
  const v = opts.metricsViewport;
  const loadAverage = os.loadavg().map((x) => round(x));
  const game = await openGame(browser, server, opts, { width: v.width, height: v.height, dpr: v.dpr, params: { hud: 0, autopilot: 1 }, label: 'automatic tier' });
  try {
    await waitFrames(game.page, 130);
    // ?autopilot=1 engages it within the first frames; make sure the sample below is of a drive
    await engageAutopilot({ call: (method, ...args) => call(game.page, method, ...args) });
    await sleep(4000); // let the dynamic render scale find its level
    const samples = await game.page.evaluate((seconds) => window.__strada.sample(seconds), 5);
    const frameMs = summarise(samples.frameMs);
    const auto = {
      when: new Date().toISOString(),
      tier: game.tier,
      worldTier: game.worldTier,
      speedKmh: round((await diagnostics(game.page)).speedKmh, 1),
      boot: game.boot,
      fps: frameMs === null ? null : round(1000 / frameMs.mean, 1),
      frameMs,
      gpuMs: summarise(samples.gpuMs),
      renderScale: summarise(samples.renderScale),
      loadAverage,
      console: { ...game.consoleLog },
    };
    log(`  automatic choice: ${auto.tier} (world built at ${auto.worldTier}), ${auto.fps} fps at scale ${auto.renderScale?.p50}, load ${loadAverage[0]}`);
    return auto;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

async function captureTier(browser, server, opts, tier) {
  const first = viewSize(opts.views[0]);
  const game = await openGame(browser, server, opts, { width: first.width, height: first.height, dpr: opts.dpr, params: { tier, hud: 0, d: SPOT }, label: `captures ${tier}` });
  const { page } = game;
  const g = { page, call: (method, ...args) => call(page, method, ...args) };
  try {
    const streaming = await warmUp(page);
    if (opts.scale !== null && !(await g.call('lockRenderScale', opts.scale))) log('  this build cannot lock the render scale; captures use the dynamic scale');
    g.info = await g.call('info');
    const views = {};
    const failed = [];
    for (const view of opts.views) {
      try {
        views[view] = await captureView(g, view, tier, opts);
      } catch (error) {
        // one view failing must not cost the others: record it and carry on
        const message = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);
        log(`  FAILED ${captureFileName(tier, view, opts.backend)}: ${message}`);
        views[view] = { file: null, when: new Date().toISOString(), problems: [`capture failed: ${message}`] };
        failed.push(`capture ${tier}-${view}: ${message}`);
      }
    }
    return { views, failed, boot: game.boot, streaming, console: { ...game.consoleLog } };
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

function readExisting(file) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    return typeof doc === 'object' && doc !== null && doc.schema === 1 ? doc : {};
  } catch {
    return {};
  }
}

async function main() {
  const opts = readOptions(process.argv.slice(2));
  if (opts === null) {
    console.log(USAGE);
    return 0;
  }
  if (opts.tiers.length === 0) throw new Error('--tiers is empty');
  if (!opts.metrics && opts.views.length === 0) throw new Error('nothing to do: --no-metrics and --views none');
  mkdirSync(opts.out, { recursive: true });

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

  const metricsFile = path.join(opts.out, metricsFileName(opts.backend));
  const doc = { schema: 1, ...readExisting(metricsFile) };
  doc.tiers ??= {};
  const failures = [];
  try {
    if (opts.scene === 'lake') {
      SPOT = LAKE_SPOT;
      LIVE_START = LAKE_LIVE_START;
    }
    if (opts.build) buildBundle(opts);
    if (opts.serverUrl !== null) {
      // somebody else's process: never stopped from here
      const response = await fetch(`${opts.serverUrl}/${opts.page}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (response === null || !response.ok) throw new Error(`nothing answers on ${opts.serverUrl}/${opts.page}`);
      server = { url: opts.serverUrl, pid: null, kill() {}, async stop() {} };
      log(`using the dev server on ${opts.serverUrl}`);
    } else server = opts.dev ? await startDevServer(opts) : await startPreview(opts);
    // our own signal handlers do the cleanup; Playwright's would exit the process before the server is stopped
    browser = await chromium.launch({ channel: 'chrome', headless: !opts.headed, args: [...CHROME_ARGS], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    const startLoad = os.loadavg().map((x) => round(x));

    if (opts.metrics) {
      for (const tier of opts.tiers) {
        try {
          doc.tiers[tier] = { ...doc.tiers[tier], ...(await measureTier(browser, server, opts, tier)) };
        } catch (error) {
          failures.push(`metrics ${tier}: ${error instanceof Error ? error.message : String(error)}`);
          log(`FAILED ${failures[failures.length - 1]}`);
        }
      }
      if (opts.auto) {
        try {
          doc.auto = await measureAuto(browser, server, opts);
        } catch (error) {
          failures.push(`automatic tier: ${error instanceof Error ? error.message : String(error)}`);
          log(`FAILED ${failures[failures.length - 1]}`);
        }
      }
    }

    if (opts.views.length > 0) {
      for (const tier of opts.tiers) {
        try {
          const captured = await captureTier(browser, server, opts, tier);
          const previous = doc.tiers[tier] ?? {};
          doc.tiers[tier] = { ...previous, views: { ...previous.views, ...captured.views }, captureBoot: captured.boot, captureConsole: captured.console };
          failures.push(...captured.failed);
        } catch (error) {
          failures.push(`captures ${tier}: ${error instanceof Error ? error.message : String(error)}`);
          log(`FAILED ${failures[failures.length - 1]}`);
        }
      }
    }

    if (interrupted) throw new Error('interrupted: nothing was written');
    const written = opts.tiers.reduce((n, tier) => n + opts.views.filter((view) => typeof doc.tiers[tier]?.views?.[view]?.file === 'string').length, 0);
    const run = {
      when: new Date().toISOString(),
      tag: opts.tag,
      source: opts.source === null ? 'the working tree' : path.relative(ROOT, opts.source),
      scene: opts.scene,
      page: opts.page === '' ? 'the game' : opts.page,
      served: opts.dev ? 'Vite dev server' : 'test-mode bundle',
      backend: opts.backend,
      tiers: opts.tiers,
      views: opts.views,
      metrics: opts.metrics,
      seconds: round((Date.now() - started) / 1000, 0),
      captures: { devicePixelRatio: opts.dpr, renderScale: opts.scale ?? 'dynamic', settleFrames: opts.settle },
      metricsViewport: `${opts.metricsViewport.width}x${opts.metricsViewport.height} CSS px at device pixel ratio ${opts.metricsViewport.dpr}`,
      browser: `Chrome ${browser.version()}${opts.headed ? '' : ' (new headless)'}`,
      machine: { cpu: os.cpus()[0]?.model ?? 'unknown', cores: os.cpus().length, memoryGB: round(os.totalmem() / 2 ** 30, 0), os: `${os.platform()} ${os.release()}` },
      loadAverage: { start: startLoad, end: os.loadavg().map((x) => round(x)) },
      failures,
    };
    doc.tag = opts.tag;
    doc.backend = opts.backend;
    doc.updated = run.when;
    doc.runs = [...(Array.isArray(doc.runs) ? doc.runs : []), run].slice(-20);
    writeFileSync(metricsFile, `${JSON.stringify(doc, null, 2)}\n`);
    writeFileSync(path.join(opts.out, summaryFileName(opts.backend)), renderSummary(doc));
    log(`wrote ${path.relative(ROOT, metricsFile)}, ${summaryFileName(opts.backend)} and ${opts.views.length === 0 ? 'no' : written} captures to ${path.relative(ROOT, opts.out)} in ${run.seconds} s`);
  } finally {
    await cleanup();
  }

  const problems = [];
  for (const tier of opts.tiers) for (const view of opts.views) for (const p of doc.tiers[tier]?.views?.[view]?.problems ?? []) problems.push(`${tier}-${view}: ${p}`);
  for (const p of problems) log(`PROBLEM ${p}`);
  for (const f of failures) log(`FAILED ${f}`);
  return failures.length > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`[look] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
