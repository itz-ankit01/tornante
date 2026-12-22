#!/usr/bin/env node
/**
 * A scripted look at the GAME for the render lane: boots the real game once, runs a steps module
 * against it (place the car, set cameras, change render uniforms, take pictures) and shuts
 * everything down again. One browser, one server, one command:
 *
 *   node dev/render/probe.mjs --steps dev/render/steps/fringe.mjs --out test-results/render/r2/fringe
 *
 * Options:
 *   --steps <file.mjs>   module whose default export is `async (t) => { ... }` (see below)
 *   --out <dir>          where pictures and result.json go (default test-results/render/probe)
 *   --query <string>     the game's query string (default scene=lake&car=m4&tier=high&hud=0&d=640)
 *   --port <n>           port of the dev server this script starts and stops (default 5202)
 *   --url <base>         use a server that is already running and leave it running
 *   --bundle <dir>       serve a bundle built earlier with `vite build --mode e2e --outDir <dir>` instead of the working tree
 *   --width --height --dpr   viewport (default 1600x900 @1)
 *   --scale <n|auto>     render scale of the pictures (default 1)
 *   --headed
 *
 * The steps module gets `t`:
 *   t.page                      the Playwright page
 *   t.look(method, ...args)     window.__stradaTest.look.<method>(...)
 *   t.game(code, arg?)          runs `code` in the page with (game, look, render, d, arg) in scope;
 *                               `render` is the render context, `d` its diagnostics
 *   t.frames(n)                 waits for n rendered frames
 *   t.park(spot?, lateral?)     car at rest at a road distance, simulation held; returns the car frame
 *   t.view(name)                a view of dev/cargame (chase, cockpit, rear34, lights, top34, side,
 *                               front34, front-low, wheel, wheel-lit) or of this file (see VIEWS)
 *   t.free(from, to, fov)       a free camera given in car-frame metres (x forward, y up, z right)
 *   t.lights(on)                dipped beam, tail lamps and (with the handbrake) brake lamps
 *   t.shot(name, opts?)         settles and photographs; returns { file, image } (image statistics)
 *   t.crop(name, from, x, y, w, h, zoom?)   a cut-out of an earlier picture, for looking closely
 *   t.open(query)               loads the game again with another query string
 *   t.note(key, value)          adds to result.json
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { imageStats } from '../look/lib.ts';
import { decodePng, subsample } from '../look/png.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');
const CHROME_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan'];
const BOOT_TIMEOUT_MS = 12 * 60_000;

function readArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`);
    const eq = arg.indexOf('=');
    if (eq > 0) out[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[arg.slice(2)] = argv[++i];
    else out[arg.slice(2)] = '1';
  }
  return out;
}

const args = readArgs(process.argv.slice(2));
if (args.steps === undefined) {
  console.error('usage: node dev/render/probe.mjs --steps <file.mjs> [--out <dir>] [--query <string>] [--port <n>]');
  process.exit(1);
}
const port = Number(args.port ?? 5202);
if (port === 4173) throw new Error("port 4173 is the owner's running game");
const outDir = path.resolve(ROOT, args.out ?? 'test-results/render/probe');
const defaultQuery = 'scene=lake&car=m4&tier=high&hud=0&d=640';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...parts) => console.error(`[probe ${new Date().toTimeString().slice(0, 8)}]`, ...parts);

// ---------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------

async function answers(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function startServer() {
  if (args.url !== undefined) return { url: args.url.replace(/\/$/, ''), stop: async () => undefined };
  const url = `http://127.0.0.1:${port}`;
  if (await answers(`${url}/`)) throw new Error(`something already answers on port ${port}: pass --url ${url} to use it, or stop it`);
  const argv =
    args.bundle !== undefined
      ? [VITE, 'preview', '--mode', 'e2e', '--outDir', path.resolve(ROOT, args.bundle), '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock']
      : [VITE, '--config', 'dev/render/vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'];
  const child = spawn(process.execPath, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = null;
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  child.once('exit', (code, signal) => (exited = { code, signal }));
  const stop = async () => {
    if (exited !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
    await gone;
    clearTimeout(timer);
  };
  process.once('exit', () => exited === null && child.kill('SIGKILL'));
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`the server exited (${JSON.stringify(exited)}): ${output.slice(-800)}`);
    if (await answers(`${url}/`)) {
      log(`server pid ${child.pid} on ${url}${args.bundle !== undefined ? ` (bundle ${args.bundle})` : ' (working tree)'}`);
      return { url, stop, pid: child.pid };
    }
    await sleep(300);
  }
  await stop();
  throw new Error(`the server did not answer within 120 s: ${output.slice(-800)}`);
}

// ---------------------------------------------------------------------------------------------
// The car's frame and the views
// ---------------------------------------------------------------------------------------------

const inCar = (frame, x, y, z) => {
  const { position: p, forward: f, up: u, right: r } = frame;
  return { x: p.x + f.x * x + u.x * y + r.x * z, y: p.y + f.y * x + u.y * y + r.y * z, z: p.z + f.z * x + u.z * y + r.z * z };
};

/** The free-camera views of dev/cargame/capture.mjs (same numbers), plus a few of the render lane's own. */
const VIEWS = {
  front34: (L) => ({ from: [L * 0.5 + L * 0.74, 0.95, -L * 0.62], to: [0.25, 0.78, 0], fov: 36 }),
  rear34: (L) => ({ from: [-(L * 0.5 + L * 0.76), 1.1, -L * 0.6], to: [-0.2, 0.8, 0], fov: 36 }),
  side: (L) => ({ from: [0.1, 0.95, -L * 1.42], to: [0.1, 0.64, 0], fov: 36 }),
  'front-low': (L) => ({ from: [L * 0.5 + L * 0.6, 0.34, -L * 0.2], to: [0.9, 0.58, 0], fov: 40 }),
  top34: (L) => ({ from: [-(L * 0.5 + L * 0.8), 2.8, -L * 0.5], to: [L * 0.36, 0.55, 0.1], fov: 42 }),
  lights: (L) => ({ from: [-(L * 0.5 + L * 0.62), 0.82, -L * 0.42], to: [0.1, 0.6, 0.05], fov: 36 }),
  /** render lane: the rear lamps close, square on */
  'rear-close': (L) => ({ from: [-(L * 0.5 + 2.6), 0.95, 0.0], to: [-L * 0.5, 0.85, 0], fov: 40 }),
  /** render lane: the nose and its lamps close */
  'front-close': (L) => ({ from: [L * 0.5 + 2.9, 0.8, -0.5], to: [L * 0.5, 0.66, 0], fov: 40 }),
  /** render lane: straight down on the car and the road round it */
  above: (L) => ({ from: [-1.2, 9.5, -0.6], to: [0.4, 0, 0], fov: 50 }),
  /** render lane: low along the wet road toward what lies ahead, the car to the side */
  road: (L) => ({ from: [-(L * 0.5 + 3.5), 0.55, -1.9], to: [40, 0.2, -1.2], fov: 50 }),
};

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

const result = { command: `node dev/render/probe.mjs ${process.argv.slice(2).join(' ')}`, started: new Date().toISOString(), load: loadavg().map((v) => +v.toFixed(1)), shots: {}, notes: {}, errors: [], warnings: [], logs: [] };
let server = null;
let browser = null;
let failed = null;
try {
  mkdirSync(outDir, { recursive: true });
  const steps = (await import(pathToFileURL(path.resolve(ROOT, args.steps)).href)).default;
  if (typeof steps !== 'function') throw new Error(`${args.steps} has no default export function`);
  server = await startServer();
  browser = await chromium.launch({ channel: 'chrome', headless: args.headed !== '1', args: CHROME_ARGS });
  const context = await browser.newContext({ viewport: { width: Number(args.width ?? 1600), height: Number(args.height ?? 900) }, deviceScaleFactor: Number(args.dpr ?? 1) });
  const page = await context.newPage();
  await page.addInitScript(() => {
    try {
      localStorage.setItem('strada.controlsHintSeen', '1');
    } catch {
      // storage blocked
    }
  });
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error') result.errors.push(text.slice(0, 1200));
    else if (message.type() === 'warning') result.warnings.push(text.slice(0, 500));
    else if (text.startsWith('[render]') || text.startsWith('[strada]')) result.logs.push(text.slice(0, 400));
  });
  page.on('pageerror', (error) => result.errors.push(`uncaught: ${error.message}`.slice(0, 1200)));

  const look = (method, ...a) => page.evaluate(([m, list]) => window.__stradaTest.look[m](...list), [method, a]);
  const frames = async (count) => {
    const start = await page.evaluate(() => window.__strada.frames);
    await page.waitForFunction((target) => window.__strada.frames >= target, start + count, { timeout: 600_000, polling: 100 });
  };
  const carFrame = () =>
    page.evaluate(() => {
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
        spec: { lengthM: s.lengthM, widthM: s.widthM, heightM: s.heightM, tyreRadiusM: s.tyreRadiusM, wheelCentres: s.wheelCentres },
      };
    });
  const drive = (controls, count) =>
    page.evaluate(
      ([c, n]) => {
        const { car, physics } = window.__stradaTest.game;
        const full = { throttle: 0, brake: 0, steer: 0, handbrake: false, ...c };
        for (let i = 0; i < n; i++) {
          car.step(full, 1 / 120);
          physics.step();
        }
        car.syncVisual(1);
      },
      [controls, count],
    );

  let frame = null;
  let spot = 640;
  const t = {
    page,
    look,
    frames,
    carFrame,
    drive,
    get frame() {
      return frame;
    },
    note(key, value) {
      result.notes[key] = value;
    },
    game(code, arg) {
      return page.evaluate(
        ([source, value]) => {
          const game = window.__stradaTest.game;
          return new Function('game', 'look', 'render', 'd', 'arg', `return (async () => { ${source} })()`)(game, window.__stradaTest.look, game.render, game.render.diagnostics, value);
        },
        [code, arg ?? null],
      );
    },
    async open(query) {
      const url = `${server.url}/?${query}`;
      const started = Date.now();
      log(`opening ${url}`);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 240_000 });
      await page.waitForFunction(() => window.__strada !== undefined && (window.__strada.ready === true || (window.__strada.error ?? null) !== null), undefined, { timeout: BOOT_TIMEOUT_MS, polling: 250 });
      const error = await page.evaluate(() => window.__strada.error ?? null);
      if (error !== null) throw new Error(`the game failed to start: ${error}`);
      await page.evaluate(() => {
        const canvas = window.__stradaTest?.game?.render?.canvas ?? document.querySelector('canvas');
        for (let node = canvas; node !== null && node !== undefined && node !== document.documentElement; node = node.parentElement) node.setAttribute('data-look-keep', '');
        const style = document.createElement('style');
        style.textContent = 'body :not([data-look-keep]) { visibility: hidden !important; }';
        document.head.appendChild(style);
      });
      if ((args.scale ?? '1') !== 'auto') await look('lockRenderScale', Number(args.scale ?? 1));
      const d = await page.evaluate(() => ({ tier: window.__strada.tier, backend: window.__strada.backend, car: window.__strada.car ?? null, bootMs: window.__strada.bootMs }));
      const q = new URLSearchParams(query);
      spot = Number(q.get('d') ?? 640);
      log(`ready in ${((Date.now() - started) / 1000).toFixed(1)} s: ${d.backend}, tier ${d.tier}, car ${d.car?.id ?? '?'}`);
      result.notes[`boot:${query}`] = { seconds: +((Date.now() - started) / 1000).toFixed(1), ...d };
      frame = null;
      return d;
    },
    /** waits until the streamed (2k) textures are in */
    async warm() {
      await frames(130);
      await Promise.race([look('streamingDone'), sleep(180_000)]);
      await frames(10);
    },
    async park(at = spot, lateral = null) {
      await look('setAutopilot', false);
      await look('setSimulationPaused', false);
      await look('placeCar', at, lateral);
      await look('setSimulationPaused', true);
      frame = await carFrame();
      return frame;
    },
    async free(from, to, fov = 40, near = 0.1) {
      if (frame === null) await t.park();
      await look('setFreeCamera', { position: inCar(frame, ...from), target: inCar(frame, ...to), fovDeg: fov, near, focus: frame.position });
    },
    async view(name) {
      if (frame === null) await t.park();
      if (name === 'chase' || name === 'cockpit' || name === 'roadside') {
        await look('setFreeCamera', null);
        await look('setCameraMode', name === 'chase' ? 'tpv' : name === 'cockpit' ? 'fpv' : 'roadside');
        return;
      }
      if (name === 'wheel' || name === 'wheel-lit') {
        const [x, y, z] = frame.spec.wheelCentres[name === 'wheel' ? 'FL' : 'FR'];
        const r = frame.spec.tyreRadiusM;
        await t.free([x + r * 0.6, y + r * 0.3, z + (name === 'wheel' ? -1 : 1) * r * 5.2], [x, y, z], 26, 0.05);
        return;
      }
      const make = VIEWS[name];
      if (make === undefined) throw new Error(`unknown view "${name}" (known: chase, cockpit, roadside, wheel, wheel-lit, ${Object.keys(VIEWS).join(', ')})`);
      const v = make(frame.spec.lengthM);
      await t.free(v.from, v.to, v.fov);
    },
    async lights(on) {
      const state = await page.evaluate((value) => {
        const { car, render } = window.__stradaTest.game;
        const lamps = typeof car.setHeadlights === 'function' ? car.setHeadlights(value) : null;
        if (typeof render.setHeadlights === 'function') render.setHeadlights(value);
        return { lamps, beams: typeof render.headlights === 'boolean' ? render.headlights : null };
      }, on);
      // the handbrake lights the brake lamps without moving the car
      if (on) await drive({ handbrake: true }, 12);
      else await drive({}, 2);
      return state;
    },
    async shot(name, opts = {}) {
      await frames(opts.settle ?? 45);
      const file = path.join(outDir, `${name}.png`);
      const png = await page.screenshot({ type: 'png', timeout: 240_000 });
      writeFileSync(file, png);
      let image = null;
      try {
        const small = subsample(decodePng(png), 4);
        image = imageStats(small.data, small.width, small.height);
      } catch (error) {
        image = { error: String(error) };
      }
      const stats = await page.evaluate(() => ({ drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles, renderScale: window.__strada.renderScale }));
      result.shots[name] = { file: path.relative(ROOT, file), image, ...stats, ...(opts.note !== undefined ? { note: opts.note } : {}) };
      log(`  ${name}.png  luma ${image?.mean ?? '?'}  draws ${stats.drawCalls}  tris ${(stats.triangles / 1e6).toFixed(2)} M${opts.note !== undefined ? `  (${opts.note})` : ''}`);
      return result.shots[name];
    },
    /** a cut-out of an earlier picture (pixels of the picture), optionally enlarged */
    crop(name, from, x, y, w, h, zoom = 1) {
      const source = path.join(outDir, `${from}.png`);
      const target = path.join(outDir, `${name}.png`);
      const filter = `crop=${w}:${h}:${x}:${y}${zoom !== 1 ? `,scale=${Math.round(w * zoom)}:${Math.round(h * zoom)}:flags=neighbor` : ''}`;
      const done = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', source, '-vf', filter, '-frames:v', '1', '-update', '1', target]);
      if (done.status !== 0) throw new Error(`ffmpeg crop failed: ${done.stderr}`);
      return path.relative(ROOT, target);
    },
  };

  await t.open(args.query ?? defaultQuery);
  await steps(t);
} catch (error) {
  failed = error;
  result.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  await browser?.close().catch(() => undefined);
  await server?.stop().catch(() => undefined);
}
result.loadEnd = loadavg().map((v) => +v.toFixed(1));
result.ended = new Date().toISOString();
try {
  writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
} catch {
  // the folder could not be made
}
console.log(JSON.stringify({ ...result, logs: result.logs.slice(-12), warnings: result.warnings.slice(0, 12), errors: result.errors.slice(0, 12) }, null, 2));
process.exit(failed === null ? 0 : 1);
