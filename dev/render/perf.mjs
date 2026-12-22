#!/usr/bin/env node
/**
 * Frame-rate measurement of the integrated game. One command builds a test-mode bundle, boots the
 * lake scene on a tier, drives a fixed autopilot stretch (lakeside, wood, tunnel) and prints
 *
 *   - frame-time percentiles (median, 95th, 99th, worst) and the late frames with where they happened,
 *   - GPU time per render pass from timestamp queries, with draw calls and triangles per pass,
 *   - the render scale the dynamic controller settled at,
 *   - the machine's load average and power state before and after,
 *
 * and says whether the run counts: it is INVALID when the load average was high, when the same
 * still view did not cost the same twice, or when the machine drifted between start and end.
 * Numbers of an invalid run must not be reported (docs/perf.md).
 *
 *   node dev/render/perf.mjs --tiers medium                 # the stretch, locked at 0.8 and dynamic
 *   node dev/render/perf.mjs --tiers low,medium,high --auto # all three and the automatic choice
 *   node dev/render/perf.mjs --tiers high --ablate          # switch each part off in turn (still views)
 *   node dev/render/perf.mjs --tiers medium --lap           # one whole lap, for the hitches
 *
 * Options:
 *   --tiers <list>      low, medium, high, ultra (default medium)
 *   --backend <name>    webgpu (default) or webgl2
 *   --port <n>          port of the preview server this script starts and stops (default 5204)
 *   --tag <name>        names the bundle folder test-results/perf/dist-<tag> and the output (default perf)
 *   --out <dir>         where the JSON and the pictures go (default test-results/perf/<tag>)
 *   --label <text>      what this run is testing; recorded in the JSON and in history.jsonl
 *   --scale <n>         render scale of the locked lap and of the still views (default 0.8)
 *   --seconds <n>       seconds sampled per section (default 8)
 *   --sections <list>   lakeside, wood, tunnel (default all three)
 *   --viewport <v>      CSS pixels and device pixel ratio (default 1440x900@2)
 *   --query <string>    extra query string for the game, e.g. mood=day
 *   --camera <mode>     tpv (chase, default) or fpv (cockpit): the camera of the still views and the stretch
 *   --no-locked         skip the lap at the locked scale
 *   --no-dynamic        skip the lap with the dynamic render scale
 *   --no-shots          no pictures of the still views
 *   --ablate            instead of the laps: each part switched off in turn at the still views
 *   --only <list>       with --ablate or --pairs: only these configurations (ids as printed)
 *   --timing            the stretch driven with the game's GPU timestamps on and off in turn
 *   --pairs             like --ablate, but base and variant alternate at each spot (median of paired differences)
 *   --lap               instead of the stretch: one whole lap with the dynamic scale
 *   --road              instead of the stretch: pictures of the road (chase, from above, driving) at three spots
 *   --auto              also boot without a tier, as a first visit does, and record the pick
 *   --no-build          reuse the bundle in test-results/perf/dist-<tag>
 *   --keep-dist         keep the bundle afterwards
 *   --max-load <n>      1-minute load average above which a run is invalid (default 6)
 *   --wait <seconds>    wait up to this long for the load to fall before starting (default 180)
 *   --headed            show the browser window
 *   --revalidate <json> judge a saved run again by the current rules (no browser), print its verdicts
 *   --override <body>   with --road: a function body of `t` (the tier) returning tier overrides, e.g. 'return { ao: null }'
 *   --spots <list>      with --road: only these spots (lakeside, shore, wood)
 *
 * The script only stops the server and the browser it started. Port 4173 is the owner's game.
 */
import { chromium } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');
/** the flags of playwright.config.ts and dev/look: WebGPU in new headless Chrome on macOS */
const CHROME_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'];
const BOOT_TIMEOUT_MS = 8 * 60_000;
const TIER_NAMES = ['low', 'medium', 'high', 'ultra'];

/**
 * The stretch: road distances of the lake route (src/config/scene-lake.ts LAKE_GENERATED). The
 * autopilot starts from rest at `start`; sampling begins once it is above 50 km/h. `still` is
 * where the car is parked for the still view of that section.
 */
const SECTIONS = {
  lakeside: { start: 470, still: 640, what: 'the open east shore, lake on one side' },
  wood: { start: 1000, still: 1250, what: 'the Betulleto, trees on both sides' },
  tunnel: { start: 1800, still: 1950, what: 'the gorge and the tunnel (1875 to 2021 m)' },
};
const LAP_LENGTH = 5348.5;
/**
 * A still view counts as steady when its repeated measurements agree within this share OR within
 * this many milliseconds: a light frame (5 ms on Low) varies by more than 15 % as the GPU's clock
 * ramps, without anything else on the machine.
 */
const STEADY_SHARE = 0.15;
const STEADY_MS = 1.5;
/** what our own measuring browser adds to the 1-minute load average while a tier runs */
const OWN_LOAD = 5;
/** GPU utilization (%) with no browser of ours open above which another program is drawing */
const MAX_IDLE_GPU = 12;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (x, digits = 2) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : null);
const log = (...parts) => console.log(`[perf ${new Date().toTimeString().slice(0, 8)}]`, ...parts);
const pad = (text, width) => String(text).padEnd(width);
const padL = (text, width) => String(text).padStart(width);

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

const VALUE_OPTIONS = ['tiers', 'backend', 'port', 'tag', 'out', 'label', 'scale', 'seconds', 'sections', 'viewport', 'query', 'only', 'max-load', 'wait', 'revalidate', 'override', 'spots', 'camera'];
/** the game camera the still views and the stretch are seen through (--camera): tpv (chase) or fpv (cockpit) */
let CAMERA_MODE = 'tpv';
const FLAG_OPTIONS = ['no-locked', 'no-dynamic', 'no-shots', 'ablate', 'pairs', 'timing', 'lap', 'road', 'auto', 'no-build', 'keep-dist', 'headed', 'help'];

function readOptions(argv) {
  const values = {};
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`);
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (FLAG_OPTIONS.includes(name)) flags[name] = true;
    else if (VALUE_OPTIONS.includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      values[name] = value;
    } else throw new Error(`unknown option --${name}`);
  }
  if (flags.help) return null;
  const list = (text, allowed, what) => {
    const items = text.split(',').map((s) => s.trim()).filter((s) => s !== '');
    for (const item of items) if (!allowed.includes(item)) throw new Error(`unknown ${what} "${item}" (one of ${allowed.join(', ')})`);
    return items;
  };
  const number = (text, what, min, max) => {
    const v = Number(text);
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${what} must be a number from ${min} to ${max}`);
    return v;
  };
  const port = number(values.port ?? '5204', '--port', 1024, 65535);
  if (port === 4173) throw new Error("port 4173 is the owner's running game");
  const tag = (values.tag ?? 'perf').replace(/[^a-zA-Z0-9._-]/g, '-');
  const viewport = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(values.viewport ?? '1440x900@2');
  if (viewport === null) throw new Error('--viewport must look like 1440x900@2');
  const backend = values.backend ?? 'webgpu';
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('--backend is webgpu or webgl2');
  return {
    tiers: list(values.tiers ?? 'medium', TIER_NAMES, 'tier'),
    backend,
    port,
    tag,
    out: path.resolve(ROOT, values.out ?? `test-results/perf/${tag}`),
    dist: path.join(ROOT, 'test-results/perf', `dist-${tag}`),
    label: values.label ?? '',
    scale: number(values.scale ?? '0.8', '--scale', 0.25, 1),
    seconds: number(values.seconds ?? '8', '--seconds', 1, 120),
    sections: list(values.sections ?? 'lakeside,wood,tunnel', Object.keys(SECTIONS), 'section'),
    viewport: { width: Number(viewport[1]), height: Number(viewport[2]), dpr: viewport[3] === undefined ? 1 : Number(viewport[3]) },
    query: values.query ?? '',
    camera: (() => {
      const c = values.camera ?? 'tpv';
      if (c !== 'tpv' && c !== 'fpv') throw new Error('--camera takes tpv (chase) or fpv (cockpit)');
      return c;
    })(),
    only: values.only === undefined ? null : values.only.split(',').map((s) => s.trim()),
    locked: flags['no-locked'] !== true,
    dynamic: flags['no-dynamic'] !== true,
    shots: flags['no-shots'] !== true,
    ablate: flags.ablate === true,
    lap: flags.lap === true,
    road: flags.road === true,
    pairs: flags.pairs === true,
    timing: flags.timing === true,
    auto: flags.auto === true,
    build: flags['no-build'] !== true,
    keepDist: flags['keep-dist'] === true,
    maxLoad: number(values['max-load'] ?? '6', '--max-load', 0.5, 1000),
    wait: number(values.wait ?? '180', '--wait', 0, 3600),
    headed: flags.headed === true,
    revalidate: values.revalidate === undefined ? null : path.resolve(ROOT, values.revalidate),
    override: values.override ?? null,
    spots: values.spots === undefined ? null : values.spots.split(',').map((x) => x.trim()),
  };
}

// ---------------------------------------------------------------------------------------------
// The machine
// ---------------------------------------------------------------------------------------------

function machineState() {
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 ? r.stdout : '';
  };
  const batt = run('pmset', ['-g', 'batt']);
  const settings = run('pmset', ['-g']);
  const source = /Now drawing from '([^']+)'/.exec(batt)?.[1] ?? 'unknown';
  const charge = /(\d+)%/.exec(batt)?.[1] ?? null;
  const lowPower = /lowpowermode\s+(\d)/.exec(settings)?.[1] === '1';
  // the busiest other processes, for the record (names only)
  const ps = run('ps', ['-Aceo', 'pcpu,comm']);
  const busy = ps
    .split('\n')
    .slice(1)
    .map((line) => /^\s*([\d.]+)\s+(.*)$/.exec(line))
    .filter((m) => m !== null && Number(m[1]) >= 25)
    .map((m) => `${m[2].trim()} ${Math.round(Number(m[1]))}%`)
    .slice(0, 8);
  return { load: os.loadavg().map((x) => round(x)), power: source, charge: charge === null ? null : Number(charge), lowPowerMode: lowPower, busy };
}

/**
 * The GPU's own utilization (macOS IORegistry, no privileges needed), median of a few samples: taken
 * while no browser of ours is open it says whether another program is drawing on the GPU, which
 * the load average (a CPU measure) does not.
 */
/**
 * Load rules: before a tier, the load of everything else must be under the limit (our browser is
 * idle then); after it, our own browser has just run a WebGPU page at full speed and is part of
 * the 1-minute average, so the limit is raised by what it adds (OWN_LOAD). Another program on the
 * GPU is caught by gpuUtilization() and by the steadiness of the still views.
 */
function loadProblems(result, before, after, opts) {
  if (before.load[0] > opts.maxLoad) result.problems.push(`load average ${before.load[0]} before the run (limit ${opts.maxLoad})`);
  if (after.load[0] > opts.maxLoad + OWN_LOAD) result.problems.push(`load average ${after.load[0]} after the run (limit ${opts.maxLoad + OWN_LOAD} with our own browser)`);
}

async function gpuUtilization(samples = 5) {
  const values = [];
  for (let i = 0; i < samples; i++) {
    const r = spawnSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8', timeout: 5000 });
    const m = /"Device Utilization %"=(\d+)/.exec(r.stdout ?? '');
    if (m) values.push(Number(m[1]));
    await sleep(400);
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

async function waitForQuiet(opts) {
  const deadline = Date.now() + opts.wait * 1000;
  for (;;) {
    const load = os.loadavg()[0];
    // the GPU too: another program drawing (another agent's browser) is what spoils GPU figures
    const gpu = load <= opts.maxLoad ? await gpuUtilization(3) : null;
    if (load <= opts.maxLoad && (gpu === null || gpu <= MAX_IDLE_GPU)) return true;
    if (Date.now() >= deadline) return false;
    log(load > opts.maxLoad ? `load average ${load.toFixed(2)} is above ${opts.maxLoad}: waiting` : `GPU ${gpu} % busy with another program: waiting`);
    await sleep(15_000);
  }
}

// ---------------------------------------------------------------------------------------------
// Bundle and server
// ---------------------------------------------------------------------------------------------

function buildBundle(opts) {
  log(`building the test-mode bundle into ${path.relative(ROOT, opts.dist)}`);
  const result = spawnSync(process.execPath, [VITE, 'build', '--mode', 'e2e', '--outDir', opts.dist, '--emptyOutDir', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.status !== 0) throw new Error(`vite build failed (exit ${result.status ?? result.signal})`);
}

async function startPreview(opts) {
  const indexFile = path.join(opts.dist, 'index.html');
  if (!existsSync(indexFile)) throw new Error(`no bundle in ${path.relative(ROOT, opts.dist)} (run without --no-build)`);
  const indexHtml = readFileSync(indexFile, 'utf8');
  const child = spawn(process.execPath, [VITE, 'preview', '--mode', 'e2e', '--outDir', opts.dist, '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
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
      if (Date.now() > deadline) throw new Error(`vite preview did not serve the bundle on ${url} within 30 s\n${output.trim()}`);
      await sleep(150);
    }
  } catch (error) {
    if (exited === null) child.kill('SIGKILL');
    throw error;
  }
  log(`serving on ${url} (pid ${child.pid})`);
  return {
    url,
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
// The page side: per-pass counters and GPU times
// ---------------------------------------------------------------------------------------------

/**
 * Runs in the page. Wraps three's Info.beginRender / finishRender (called around every render
 * call) to count draw calls and triangles per call, and the WebGPU backend's initTimestampQuery
 * (called once per render pass) to give each pass a timer of its own: three's query pool keeps the
 * timers that were active when a pass allocated its query pair, so a timer begun and ended around
 * that one allocation measures exactly that pass. On WebGL2 a TIME_ELAPSED timer runs around each
 * render call instead (nested calls are subtracted).
 */
function installProbe() {
  if (window.__perf !== undefined) return window.__perf.caps;
  const test = window.__stradaTest;
  const render = test.game.render;
  const diag = render.diagnostics;
  const renderer = diag.renderer;
  const info = renderer.info;
  const backend = renderer.backend;
  const webgpu = backend.isWebGPUBackend === true;
  const P = { on: false, passTimestamps: true, frames: [], ticks: [], open: [], cur: null, pending: 0, lost: 0, lights: new WeakMap(), caps: { passTiming: false, webgpu } };

  const lightOf = (camera) => {
    if (P.lights.has(camera)) return P.lights.get(camera);
    let name = null;
    render.scene.traverse((o) => {
      if (name === null && o.isLight === true && o.shadow && o.shadow.camera === camera) name = o.name || o.type;
    });
    P.lights.set(camera, name);
    return name;
  };
  const describe = (scene, camera, target) => {
    const w = target?.width ?? render.canvas.width;
    const h = target?.height ?? render.canvas.height;
    if (scene && scene.isQuadMesh === true) return { label: `post:${String(scene.name || scene.material?.name || 'quad').split(' / ')[0]}`, kind: 'post', w, h };
    if (camera === diag.renderCamera) {
      const names = (target?.textures ?? []).map((t) => t.name ?? '').filter((n) => n !== '');
      return { label: `scene:${target === null || target === undefined ? 'canvas' : names.length > 0 ? names.join('+') : 'target'}`, kind: 'scene', w, h };
    }
    if (camera && camera.isOrthographicCamera === true) {
      const light = lightOf(camera);
      if (light !== null) return { label: `shadow:${light}`, kind: 'shadow', w, h };
      return { label: `shadow:cascade ${String(Math.round(camera.right - camera.left)).padStart(3, ' ')} m wide`, kind: 'shadow', w, h };
    }
    return { label: `other:${camera?.name || camera?.type || 'camera'}`, kind: 'other', w, h };
  };

  const begin = info.beginRender;
  const finish = info.finishRender;
  info.beginRender = function (scene, camera, target, ...rest) {
    let rec = null;
    if (P.on) {
      if (P.cur === null || P.cur.frame !== info.frame) {
        P.cur = { frame: info.frame, passes: [] };
        P.frames.push(P.cur);
      }
      const d = describe(scene, camera, target);
      rec = { label: d.label, kind: d.kind, w: d.w, h: d.h, d0: info.render.drawCalls, t0: info.render.triangles, cd: 0, ct: 0, cg: 0, draws: 0, tris: 0, start: null, end: null, gpu: null, timed: false, glTimer: null };
      P.cur.passes.push(rec);
      if (!webgpu && backend.hasTimestamp === true) {
        rec.glTimer = backend.beginTimer();
        rec.timed = true;
      }
    }
    P.open.push(rec);
    return begin.call(this, scene, camera, target, ...rest);
  };
  info.finishRender = function () {
    const rec = P.open.pop();
    if (rec !== undefined && rec !== null) {
      const draw = info.render.drawCalls - rec.d0;
      const tri = info.render.triangles - rec.t0;
      rec.draws = draw - rec.cd;
      rec.tris = tri - rec.ct;
      const parent = P.open[P.open.length - 1];
      if (parent) {
        parent.cd += draw;
        parent.ct += tri;
      }
      if (rec.glTimer !== null) {
        const timer = rec.glTimer;
        rec.glTimer = null;
        P.pending += 1;
        backend.endTimer(timer).then(
          (result) => {
            P.pending -= 1;
            if (result === null) P.lost += 1;
            else {
              rec.gpuInclusive = result.delta;
              if (parent) parent.cg += result.delta;
            }
          },
          () => {
            P.pending -= 1;
            P.lost += 1;
          },
        );
      }
    }
    return finish.call(this);
  };

  if (webgpu && backend.hasTimestamp === true && typeof backend.initTimestampQuery === 'function') {
    const init = backend.initTimestampQuery;
    backend.initTimestampQuery = function (context, descriptor) {
      const rec = P.on && P.passTimestamps ? P.open[P.open.length - 1] : null;
      const call = info.currentCall;
      if (rec === null || rec === undefined || rec.timed || call === null || call.scene === undefined) return init.call(this, context, descriptor);
      if (this.timestampQueryPool === null) {
        const first = this.beginTimer(); // creates the pool
        if (first !== null) void this.endTimer(first);
      }
      const pool = this.timestampQueryPool;
      if (pool === null) return init.call(this, context, descriptor);
      const timer = pool.beginTimer();
      init.call(this, context, descriptor);
      rec.timed = true;
      P.pending += 1;
      pool.endTimer(timer).then(
        (t) => {
          P.pending -= 1;
          if (t.lost || t.begin === null) {
            P.lost += 1;
            return;
          }
          rec.start = Number(t.begin) / 1e6;
          rec.end = Number(t.finish) / 1e6;
          rec.gpu = rec.end - rec.start;
        },
        () => {
          P.pending -= 1;
          P.lost += 1;
        },
      );
    };
    P.caps.passTiming = true;
  } else if (!webgpu && backend.hasTimestamp === true) {
    P.caps.passTiming = true;
  }

  const tick = (now) => {
    if (!P.on) return;
    const s = window.__strada;
    const road = s.road;
    P.ticks.push([now, road === null ? 0 : road.distance, s.renderScale, s.speedKmh, s.cpuMs, s.physicsMs, s.updateMs, s.renderCpuMs, s.gpuMs ?? -1]);
    requestAnimationFrame(tick);
  };

  P.start = () => {
    P.frames = [];
    P.ticks = [];
    P.cur = null;
    P.lost = 0;
    P.on = true;
    requestAnimationFrame(tick);
  };
  P.stop = async () => {
    P.on = false;
    // the queries are read back by the frames that follow
    const deadline = performance.now() + 3000;
    while (P.pending > 0 && performance.now() < deadline) await new Promise((resolve) => requestAnimationFrame(resolve));
    const labels = [];
    const index = new Map();
    const meta = [];
    const frames = [];
    for (const f of P.frames) {
      const passes = [];
      for (const r of f.passes) {
        let i = index.get(r.label);
        if (i === undefined) {
          i = labels.length;
          index.set(r.label, i);
          labels.push(r.label);
          meta.push({ kind: r.kind, w: r.w, h: r.h });
        }
        let gpu = r.gpu;
        if (gpu === null && r.gpuInclusive !== undefined) gpu = Math.max(0, r.gpuInclusive - r.cg);
        passes.push([i, r.draws, r.tris, r.start, r.end, gpu]);
      }
      frames.push(passes);
    }
    const out = { labels, meta, frames, ticks: P.ticks, lost: P.lost, unresolved: P.pending };
    P.frames = [];
    P.ticks = [];
    return out;
  };
  window.__perf = P;
  return P.caps;
}

// ---------------------------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------------------------

function quantile(sorted, p) {
  if (sorted.length === 0) return null;
  const position = Math.min(1, Math.max(0, p)) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function dist(values) {
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  let sum = 0;
  for (const v of sorted) sum += v;
  return { n: sorted.length, mean: round(sum / sorted.length), min: round(sorted[0]), p50: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)), p99: round(quantile(sorted, 0.99)), max: round(sorted[sorted.length - 1]) };
}

/** Per-pass and per-frame figures of one probe recording. */
function analyse(raw) {
  const frameCount = raw.frames.length;
  const perLabel = raw.labels.map((label, i) => ({ label, ...raw.meta[i], frames: 0, gpu: [], draws: 0, tris: 0, calls: 0 }));
  const spans = [];
  const sums = [];
  const draws = [];
  const tris = [];
  const busy = [];
  let timedPasses = 0;
  let passes = 0;
  /** when the GPU finished the frame before: a frame cannot have started shading earlier */
  let previousFrameEnd = -Infinity;
  for (const frame of raw.frames) {
    let lo = Infinity;
    let hi = -Infinity;
    let sum = 0;
    let d = 0;
    let t = 0;
    const seen = new Map();
    // WebGPU: a pass's own begin-to-end time includes the time it waited behind the passes before
    // it (on a tile-based GPU the geometry of later passes is processed while earlier ones still
    // shade). The passes finish in order, so each is given the time from the end of the pass that
    // finished before it to its own end: these shares add up to the frame's span exactly.
    const serial = new Map();
    const stamped = frame.filter((p) => p[3] !== null && p[4] !== null);
    if (stamped.length > 0) {
      // while the GPU cannot keep up, a frame's first pass begins (its geometry is taken in) before
      // the frame ahead of it has finished shading: that wait is not this frame's work
      let previous = Math.max(previousFrameEnd, Math.min(...stamped.map((p) => p[3])));
      const from = previous;
      for (const p of [...stamped].sort((x, y) => x[4] - y[4])) {
        serial.set(p, Math.max(0, p[4] - previous));
        previous = Math.max(previous, p[4]);
      }
      busy.push(previous - from);
      previousFrameEnd = previous;
    }
    for (const pass of frame) {
      const [i, pd, pt, start, end] = pass;
      const gpu = serial.has(pass) ? serial.get(pass) : pass[5];
      passes += 1;
      const entry = seen.get(i) ?? { gpu: 0, timed: false };
      seen.set(i, entry);
      perLabel[i].draws += pd;
      perLabel[i].tris += pt;
      perLabel[i].calls += 1;
      d += pd;
      t += pt;
      if (gpu !== null) {
        timedPasses += 1;
        entry.gpu += gpu;
        entry.timed = true;
        sum += gpu;
        if (start !== null && end !== null) {
          lo = Math.min(lo, start);
          hi = Math.max(hi, end);
        }
      }
    }
    for (const [i, entry] of seen) {
      perLabel[i].frames += 1;
      if (entry.timed) perLabel[i].gpu.push(entry.gpu);
    }
    if (hi > lo) spans.push(hi - lo);
    if (sum > 0) sums.push(sum);
    draws.push(d);
    tris.push(t);
  }
  const passTable = perLabel
    .map((p) => {
      const g = dist(p.gpu);
      const total = p.gpu.reduce((a, b) => a + b, 0);
      return {
        label: p.label,
        kind: p.kind,
        size: `${p.w}x${p.h}`,
        /** share of the frames this pass ran in (a staggered shadow map runs in some) */
        share: frameCount === 0 ? 0 : round(p.frames / frameCount, 2),
        /** GPU ms in the frames it ran in */
        gpuWhenRun: g === null ? null : { p50: g.p50, p95: g.p95 },
        /** GPU ms averaged over every frame: what it costs the frame rate */
        gpuPerFrame: frameCount === 0 || g === null ? null : round(total / frameCount),
        drawsPerFrame: frameCount === 0 ? 0 : round(p.draws / frameCount, 1),
        trianglesPerFrame: frameCount === 0 ? 0 : Math.round(p.tris / frameCount),
        callsPerFrame: frameCount === 0 ? 0 : round(p.calls / frameCount, 2),
      };
    })
    .sort((a, b) => (b.gpuPerFrame ?? 0) - (a.gpuPerFrame ?? 0));
  return {
    frames: frameCount,
    /** GPU time from the start of the first pass of a frame to the end of its last one (includes waiting behind the frame before) */
    gpuSpan: dist(spans),
    /** GPU time the frame's own passes took: from the later of its first start and the previous frame's end, to its end */
    gpuBusy: dist(busy),
    /** the passes of a frame added up (WebGPU: equal to the span by construction; WebGL2: the timers' sum) */
    gpuSum: dist(sums),
    drawCalls: dist(draws),
    triangles: dist(tris),
    timedShare: passes === 0 ? 0 : round(timedPasses / passes, 2),
    lostQueries: raw.lost + raw.unresolved,
    passes: passTable,
  };
}

/** Frame times from the rAF ticks of a recording: percentiles, late frames and where they were. */
function frameTimes(raw) {
  const ticks = raw.ticks;
  const deltas = [];
  const rows = [];
  for (let i = 1; i < ticks.length; i++) {
    const delta = ticks[i][0] - ticks[i - 1][0];
    deltas.push(delta);
    rows.push({ ms: delta, at: ticks[i][1], cpuMs: ticks[i][4], renderCpuMs: ticks[i][7], updateMs: ticks[i][6], scale: ticks[i][2] });
  }
  const d = dist(deltas);
  if (d === null) return null;
  const refresh = d.p50 < 12 ? 8.33 : 16.67;
  const late = rows.filter((r) => r.ms > refresh * 1.5);
  const worst = [...rows].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => ({ ms: round(r.ms, 1), atMetres: round(r.at, 0), cpuMs: round(r.cpuMs, 1), renderCpuMs: round(r.renderCpuMs, 1), updateMs: round(r.updateMs, 1) }));
  const column = (k) => dist(ticks.map((t) => t[k]));
  const scales = ticks.map((t) => t[2]);
  return {
    frames: deltas.length,
    fps: round(1000 / d.mean, 1),
    frameMs: { p50: d.p50, p95: d.p95, p99: d.p99, worst: d.max, mean: d.mean },
    lateFrames: late.length,
    lateShare: round(late.length / deltas.length, 3),
    over33ms: rows.filter((r) => r.ms > 34).length,
    over50ms: rows.filter((r) => r.ms > 51).length,
    over100ms: rows.filter((r) => r.ms > 100).length,
    worst,
    cpuMs: column(4),
    physicsMs: column(5),
    updateMs: column(6),
    renderCpuMs: column(7),
    speedKmh: column(3),
    renderScale: { ...dist(scales), final: scales.length > 0 ? scales[scales.length - 1] : null },
    fromMetres: ticks.length > 0 ? round(ticks[0][1], 0) : null,
    toMetres: ticks.length > 0 ? round(ticks[ticks.length - 1][1], 0) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------------------------

function look(page, method, ...args) {
  return page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]);
}

async function waitFrames(page, count, timeoutMs = 240_000) {
  const start = await page.evaluate(() => window.__strada.frames);
  await page.waitForFunction((target) => window.__strada.frames >= target, start + count, { timeout: timeoutMs, polling: 50 });
}

async function openGame(browser, server, opts, params, label) {
  const v = opts.viewport;
  const context = await browser.newContext({ viewport: { width: v.width, height: v.height }, deviceScaleFactor: v.dpr });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('strada.controlsHintSeen', '1'));
  const consoleLog = { errors: [], warnings: [], render: [] };
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error') consoleLog.errors.push(text.slice(0, 400));
    else if (message.type() === 'warning') consoleLog.warnings.push(text.slice(0, 300));
    else if (text.startsWith('[render]') || text.startsWith('[strada]')) consoleLog.render.push(text.slice(0, 300));
  });
  page.on('pageerror', (error) => consoleLog.errors.push(`uncaught: ${error.message}`.slice(0, 400)));
  const query = new URLSearchParams(opts.query);
  if (opts.backend === 'webgl2') query.set('renderer', 'webgl2');
  query.set('scene', 'lake');
  query.set('hud', '0');
  for (const [key, value] of Object.entries(params)) query.set(key, String(value));
  const url = `${server.url}/?${query}`;
  const started = Date.now();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await page.waitForFunction(() => window.__strada !== undefined, undefined, { timeout: 30_000, polling: 100 });
    await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: BOOT_TIMEOUT_MS, polling: 200 });
    const error = await page.evaluate(() => window.__strada?.error ?? null);
    if (error !== null) throw new Error(`the game failed to start: ${error}`);
    const d = await page.evaluate(() => ({ tier: window.__strada.tier, worldTier: window.__strada.worldTier, backend: window.__strada.backend, bootMs: window.__strada.bootMs }));
    const expected = opts.backend === 'webgl2' ? 'WebGL2' : 'WebGPU';
    if (d.backend !== expected) throw new Error(`asked for ${expected} but the game runs on ${d.backend}`);
    log(`${label}: ready in ${((Date.now() - started) / 1000).toFixed(1)} s (tier ${d.tier}, world ${d.worldTier}, ${d.backend})`);
    return { context, page, consoleLog, url, tier: d.tier, worldTier: d.worldTier, boot: { wallMs: Date.now() - started, stages: d.bootMs } };
  } catch (error) {
    await context.close().catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${consoleLog.errors.length > 0 ? `\nconsole: ${consoleLog.errors.slice(0, 5).join('\n         ')}` : ''}`);
  }
}

/** main.ts starts streaming the 2k assets after 120 drive frames: wait until they are in. */
async function warmUp(page) {
  await waitFrames(page, 130);
  await page.waitForFunction(() => window.__strada.streaming === true, undefined, { timeout: 60_000, polling: 200 }).catch(() => undefined);
  await Promise.race([look(page, 'streamingDone'), sleep(120_000)]);
  await waitFrames(page, 30);
}

async function engageAutopilot(page) {
  const deadline = Date.now() + 6000;
  for (;;) {
    if ((await look(page, 'setAutopilot', true)) === true) return;
    if (Date.now() > deadline) throw new Error('the autopilot refused to engage');
    await sleep(100);
  }
}

async function record(page, body) {
  await page.evaluate(() => window.__perf.start());
  await body();
  return page.evaluate(() => window.__perf.stop());
}

/** The car parked at a road distance in the chase camera, the simulation held, the image settled. */
async function parkAt(page, distance, settleFrames = 40) {
  await look(page, 'setAutopilot', false);
  await look(page, 'setFreeCamera', null);
  await look(page, 'setCameraMode', CAMERA_MODE);
  await look(page, 'setSimulationPaused', false);
  await look(page, 'placeCar', distance);
  await look(page, 'setSimulationPaused', true);
  await waitFrames(page, settleFrames);
}

// ---------------------------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------------------------

/**
 * The same still view measured for steadiness: frames of GPU time in four windows whose medians
 * must agree, and two bursts that must agree. Returns the figures and what was wrong, if anything.
 */
async function stillCheck(page, opts, distance, caps) {
  await parkAt(page, distance);
  await look(page, 'lockRenderScale', opts.scale);
  await waitFrames(page, 30);
  const raw = await record(page, () => waitFrames(page, 120));
  const analysis = analyse(raw);
  const problems = [];
  let windows = null;
  if (caps.passTiming && caps.webgpu) {
    // GPU work per frame (see analyse): from the later of the frame's first start and the previous frame's end
    const spans = [];
    let previousEnd = -Infinity;
    for (const frame of raw.frames) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of frame) {
        if (p[3] !== null && p[4] !== null) {
          lo = Math.min(lo, p[3]);
          hi = Math.max(hi, p[4]);
        }
      }
      if (hi > lo) {
        spans.push(hi - Math.max(lo, previousEnd));
        previousEnd = hi;
      }
    }
    const size = Math.floor(spans.length / 4);
    if (size >= 12) {
      windows = [0, 1, 2, 3].map((i) => round(quantile(spans.slice(i * size, (i + 1) * size).sort((a, b) => a - b), 0.5)));
      const spread = Math.max(...windows) / Math.max(1e-6, Math.min(...windows)) - 1;
      // information only: in the 60 Hz loop the GPU's clock follows the load, so these windows wander
      // on a light frame with nothing else on the machine; another program on the GPU is caught by
      // gpuUtilization(), and steadiness is judged by the bursts (full clock)
      if (spread > STEADY_SHARE && Math.max(...windows) - Math.min(...windows) > STEADY_MS) log(`  (the live GPU time of the still view wandered by ${(spread * 100).toFixed(0)} %: ${windows.join(', ')} ms)`);
    } else problems.push('too few GPU timings came back from the still view');
  }
  const a = await look(page, 'burst', 40, opts.scale);
  const b = await look(page, 'burst', 40, opts.scale);
  let burst = null;
  if (a !== null && b !== null) {
    burst = { msPerFrame: round(Math.min(a.msPerFrame, b.msPerFrame)), both: [round(a.msPerFrame), round(b.msPerFrame)], cpuMsPerFrame: round(Math.min(a.cpuMsPerFrame, b.cpuMsPerFrame)), buffer: `${a.bufferWidth}x${a.bufferHeight}` };
    const spread = Math.max(a.msPerFrame, b.msPerFrame) / Math.max(1e-6, Math.min(a.msPerFrame, b.msPerFrame)) - 1;
    if (spread > STEADY_SHARE && Math.abs(a.msPerFrame - b.msPerFrame) > STEADY_MS) problems.push(`two bursts of one still view differ by ${(spread * 100).toFixed(0)} % (${burst.both.join(' and ')} ms per frame)`);
  }
  return { distance, scale: opts.scale, windows, burst, analysis, problems };
}

async function driveSection(page, opts, name, seconds, settleSeconds = 0) {
  const section = SECTIONS[name];
  await look(page, 'setAutopilot', false);
  await look(page, 'setFreeCamera', null);
  await look(page, 'setCameraMode', CAMERA_MODE);
  await look(page, 'setSimulationPaused', false);
  await look(page, 'placeCar', section.start);
  await engageAutopilot(page);
  const upToSpeed = await page
    .waitForFunction(() => window.__strada.speedKmh > 50, undefined, { timeout: 30_000, polling: 100 })
    .then(() => true)
    .catch(() => false);
  if (settleSeconds > 0) await sleep(settleSeconds * 1000);
  const raw = await record(page, () => sleep(seconds * 1000));
  await look(page, 'setAutopilot', false);
  const result = { section: name, what: section.what, upToSpeed, ...frameTimes(raw), gpu: analyse(raw) };
  return result;
}

function printSection(prefix, s) {
  const f = s.frameMs;
  const g = s.gpu.gpuBusy ?? s.gpu.gpuSum;
  log(
    `  ${pad(prefix, 20)} ${padL(s.fps, 5)} fps  frame p50 ${padL(f.p50, 5)} p95 ${padL(f.p95, 5)} p99 ${padL(f.p99, 5)} worst ${padL(f.worst, 6)} ms  late ${padL((s.lateShare * 100).toFixed(1), 4)} %` +
      `  GPU p50 ${padL(g?.p50 ?? 'n/a', 5)} p95 ${padL(g?.p95 ?? 'n/a', 5)} ms  CPU ${padL(s.cpuMs?.p50 ?? 'n/a', 4)} ms  scale ${s.renderScale.p50}${s.renderScale.min !== s.renderScale.max ? ` (${s.renderScale.min} to ${s.renderScale.max})` : ''}` +
      `  ${s.speedKmh?.mean ?? '?'} km/h  ${s.fromMetres} to ${s.toMetres} m${s.upToSpeed ? '' : '  (never reached 50 km/h)'}`,
  );
}

function printPasses(title, analysis, limit = 40) {
  log(`  ${title}: ${analysis.frames} frames, GPU work p50 ${analysis.gpuBusy?.p50 ?? analysis.gpuSum?.p50 ?? 'n/a'} / p95 ${analysis.gpuBusy?.p95 ?? analysis.gpuSum?.p95 ?? 'n/a'} ms (first start to last end ${analysis.gpuSpan?.p50 ?? 'n/a'} ms), ${analysis.drawCalls?.p50 ?? '?'} draws, ${((analysis.triangles?.p50 ?? 0) / 1e6).toFixed(2)} M triangles${analysis.lostQueries > 0 ? `, ${analysis.lostQueries} timings lost` : ''}`);
  log(`      ${pad('pass', 34)} ${padL('ms/frame', 8)} ${padL('when run', 8)} ${padL('p95', 6)} ${padL('share', 5)} ${padL('draws', 6)} ${padL('triangles', 10)}  size`);
  for (const p of analysis.passes.slice(0, limit)) {
    log(`      ${pad(p.label, 34)} ${padL(p.gpuPerFrame ?? 'n/a', 8)} ${padL(p.gpuWhenRun?.p50 ?? 'n/a', 8)} ${padL(p.gpuWhenRun?.p95 ?? 'n/a', 6)} ${padL(p.share, 5)} ${padL(p.drawsPerFrame, 6)} ${padL(p.trianglesPerFrame, 10)}  ${p.size}`);
  }
}

/** Combines the sections of a lap into one set of figures (percentiles over all frames are not kept: per section they are). */
function lapSummary(sections) {
  const frames = sections.reduce((n, s) => n + s.frames, 0);
  const weighted = (get) => round(sections.reduce((sum, s) => sum + get(s) * s.frames, 0) / Math.max(1, frames));
  return {
    frames,
    fps: round(frames / sections.reduce((sum, s) => sum + s.frames / Math.max(0.1, s.fps), 0), 1),
    worstSectionFps: Math.min(...sections.map((s) => s.fps)),
    frameP95: Math.max(...sections.map((s) => s.frameMs.p95)),
    frameP99: Math.max(...sections.map((s) => s.frameMs.p99)),
    frameWorst: Math.max(...sections.map((s) => s.frameMs.worst)),
    lateShare: round(sections.reduce((sum, s) => sum + s.lateFrames, 0) / Math.max(1, frames), 3),
    gpuP50: weighted((s) => (s.gpu.gpuBusy ?? s.gpu.gpuSum)?.p50 ?? 0),
    gpuP95: Math.max(...sections.map((s) => (s.gpu.gpuBusy ?? s.gpu.gpuSum)?.p95 ?? 0)),
    cpuP50: weighted((s) => s.cpuMs?.p50 ?? 0),
    scaleP50: weighted((s) => s.renderScale.p50),
    scaleMin: Math.min(...sections.map((s) => s.renderScale.min)),
  };
}

async function measureTier(browser, server, opts, tier) {
  const game = await openGame(browser, server, opts, { tier }, `tier ${tier}`);
  const { page } = game;
  const result = { tier, backend: opts.backend, worldTier: game.worldTier, boot: game.boot, problems: [] };
  try {
    await warmUp(page);
    const caps = await page.evaluate(installProbe);
    result.info = await look(page, 'info');
    result.settings = await page.evaluate(() => {
      const s = window.__stradaTest.game.render.diagnostics.settings;
      return s === undefined ? null : JSON.parse(JSON.stringify(s));
    });
    const firstStill = SECTIONS[opts.sections[0]].still;

    // --- steadiness at the start, and the still views --------------------------------------------
    const before = machineState();
    result.stillStart = await stillCheck(page, opts, firstStill, caps);
    result.problems.push(...result.stillStart.problems);
    log(`  still view at ${firstStill} m, scale ${opts.scale}: burst ${result.stillStart.burst?.both.join(' / ') ?? 'n/a'} ms per frame (CPU ${result.stillStart.burst?.cpuMsPerFrame ?? 'n/a'}), buffer ${result.stillStart.burst?.buffer ?? ''}, GPU windows ${result.stillStart.windows?.join(', ') ?? 'n/a'} ms`);
    result.stills = {};
    for (const name of opts.sections) {
      const spot = SECTIONS[name].still;
      await parkAt(page, spot);
      await look(page, 'lockRenderScale', opts.scale);
      await waitFrames(page, 45);
      const raw = await record(page, () => waitFrames(page, 48));
      const analysis = analyse(raw);
      const burst = await look(page, 'burst', 40, opts.scale);
      // nearly no pixels: what is left is the CPU's submission and the GPU's geometry work
      const small = await look(page, 'burst', 40, 0.25);
      await look(page, 'lockRenderScale', opts.scale);
      let file = null;
      if (opts.shots) {
        await waitFrames(page, 30);
        file = `${tier}-${name}${opts.backend === 'webgl2' ? '-webgl2' : ''}.png`;
        await page.screenshot({ path: path.join(opts.out, file), type: 'png', timeout: 120_000 });
      }
      result.stills[name] = { distance: spot, burstMs: burst === null ? null : round(burst.msPerFrame), burstCpuMs: burst === null ? null : round(burst.cpuMsPerFrame), burstSmallMs: small === null ? null : round(small.msPerFrame), burstSmallCpuMs: small === null ? null : round(small.cpuMsPerFrame), file, ...analysis };
      printPasses(`still ${name} at ${spot} m (burst ${result.stills[name].burstMs} ms per frame at ${opts.scale}, ${result.stills[name].burstSmallMs} ms at 0.25 of which CPU ${result.stills[name].burstSmallCpuMs})`, analysis);
    }
    result.memory = await page.evaluate(() => {
      const m = window.__stradaTest.game.render.diagnostics.renderer.info.memory;
      const out = {};
      for (const [k, v] of Object.entries(m)) if (typeof v === 'number') out[k] = v;
      return out;
    });

    // --- the stretch, with the render scale locked: the condition the targets are written for ---
    if (opts.lap) {
      await look(page, 'lockRenderScale', null);
      const name = opts.sections[0];
      log(`  one lap with the dynamic render scale (${LAP_LENGTH} m)`);
      const lapSeconds = Math.ceil(LAP_LENGTH / 16) + 30;
      const section = SECTIONS[name];
      await look(page, 'setSimulationPaused', false);
      await look(page, 'placeCar', section.start);
      await engageAutopilot(page);
      const raw = await record(page, async () => {
        const started = Date.now();
        let travelled = 0;
        let last = section.start;
        while (travelled < LAP_LENGTH && Date.now() - started < lapSeconds * 1000) {
          await sleep(500);
          const d = await page.evaluate(() => window.__strada.road?.distance ?? 0);
          travelled += d >= last ? d - last : d + LAP_LENGTH - last;
          last = d;
        }
      });
      await look(page, 'setAutopilot', false);
      result.lap = { ...frameTimes(raw), gpu: analyse(raw) };
      printSection('lap dynamic', result.lap);
      for (const w of result.lap.worst) log(`      worst: ${w.ms} ms at ${w.atMetres} m (CPU ${w.cpuMs} ms, of which render ${w.renderCpuMs}, update ${w.updateMs})`);
      printPasses('lap', result.lap.gpu, 12);
    } else {
      if (opts.locked) {
        await look(page, 'lockRenderScale', opts.scale);
        result.locked = { scale: opts.scale, sections: [] };
        for (const name of opts.sections) {
          const s = await driveSection(page, opts, name, opts.seconds);
          result.locked.sections.push(s);
          printSection(`${name} @${opts.scale}`, s);
        }
        result.locked.summary = lapSummary(result.locked.sections);
        const worst = result.locked.sections.reduce((a, b) => ((a.gpu.gpuBusy?.p50 ?? 0) >= (b.gpu.gpuBusy?.p50 ?? 0) ? a : b));
        printPasses(`driving, ${worst.section} (the costliest section) at scale ${opts.scale}`, worst.gpu, 16);
      }
      if (opts.dynamic) {
        await look(page, 'lockRenderScale', null);
        result.dynamic = { sections: [] };
        for (const [i, name] of opts.sections.entries()) {
          // the controller starts from the top of its range: give it time to find its level first
          const s = await driveSection(page, opts, name, opts.seconds, i === 0 ? 5 : 0);
          result.dynamic.sections.push(s);
          printSection(`${name} dynamic`, s);
        }
        result.dynamic.summary = lapSummary(result.dynamic.sections);
      }
    }

    // --- steadiness at the end ------------------------------------------------------------------
    result.stillEnd = await stillCheck(page, opts, firstStill, caps);
    result.problems.push(...result.stillEnd.problems);
    const a = result.stillStart.burst?.msPerFrame;
    const b = result.stillEnd.burst?.msPerFrame;
    if (typeof a === 'number' && typeof b === 'number') {
      const drift = Math.max(a, b) / Math.max(1e-6, Math.min(a, b)) - 1;
      result.drift = round(drift, 3);
      if (drift > STEADY_SHARE && Math.abs(a - b) > STEADY_MS) result.problems.push(`the same still view cost ${a} ms per frame at the start and ${b} ms at the end (${(drift * 100).toFixed(0)} % apart)`);
    }
    const after = machineState();
    result.machine = { before, after };
    loadProblems(result, before, after, opts);
    result.valid = result.problems.length === 0;
    result.console = game.consoleLog;
    log(`  still view again: burst ${result.stillEnd.burst?.both.join(' / ') ?? 'n/a'} ms per frame; load ${before.load[0]} before, ${after.load[0]} after; ${after.power}${after.lowPowerMode ? ', LOW POWER MODE' : ''}`);
    log(result.valid ? `  ${tier}: VALID` : `  ${tier}: INVALID — ${result.problems.join('; ')}`);
    return result;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Ablation: each part switched off in turn, at the still views
// ---------------------------------------------------------------------------------------------

/**
 * `tier`: a function body evaluated in the page with `t` = the tier settings; returns the
 * overrides for diagnostics.rebuildWith(). `hide`: a regular expression of object names whose
 * objects are hidden (matched against each object and its ancestors' names joined with '/').
 */
const ABLATIONS = [
  { id: 'base' },
  // the same tier rebuilt: must cost what the base costs (a tier change must not leave the game slower)
  { id: 'rebuild-same', tier: 'return {}' },
  { id: 'no-ao', tier: 'return { ao: null }' },
  { id: 'no-reflections', tier: 'return { reflections: null }' },
  { id: 'no-shafts', tier: "return { shafts: { ...t.shafts, mode: 'off' } }" },
  { id: 'no-bloom', tier: 'return { bloom: null }' },
  { id: 'no-effects', tier: "return { ao: null, reflections: null, bloom: null, shafts: { ...t.shafts, mode: 'off' } }" },
  { id: 'shadows-frozen', tier: 'return { shadows: { ...t.shadows, updateEvery: t.shadows.updateEvery.map(() => 1e9) }, shafts: { ...t.shafts, shadowUpdateEvery: 1e9 } }' },
  { id: 'hide-flora', hide: '(^|/)flora' },
  { id: 'hide-far-trees', hide: 'far-?trees' },
  { id: 'hide-water', hide: 'water' },
  { id: 'hide-dressing', hide: '(^|/)dressing' },
  { id: 'hide-car', hide: '(^|/)(strada_car_model|car|vehicle|m4)' },
  { id: 'hide-ground', hide: 'route/(ground|verge|hills|peaks)' },
  { id: 'hide-road', hide: 'route/road' },
  // parts of the flora, by kind and level (hidden through their materials: the flora's level-of-detail
  // update sets its meshes' visibility every time it commits)
  { id: 'hide-trees-near', mat: 'flora/(fir|birch|oak)[^/]*/near/' },
  { id: 'hide-trees-mid', mat: 'flora/(fir|birch|oak)[^/]*/mid/' },
  { id: 'hide-impostors', mat: 'flora/[^/]+/impostor' },
  { id: 'hide-shrubs', mat: 'flora/(bush|brush|azalea|ivy)[^/]*/(near|mid)/' },
  { id: 'hide-groundcover', mat: 'flora/(fern|grass|flower|dandelion|herb|sprigs|clover|nettle|weeds)[^/]*/' },
  { id: 'hide-flora-shadow', mat: 'flora/[^/]+/shadow/' },
  { id: 'hide-rocks', mat: 'flora/rock' },
  // the player's car kept on screen but left out of every shadow map
  { id: 'car-no-shadow', cast: '(^|/)strada_car_model' },
  // lighter versions of the effects (tier overrides)
  { id: 'shafts-radial', tier: "return { shafts: { ...t.shafts, mode: 'radial', resolutionScale: 0.5, steps: 32, blurSigma: 0, edgeTaps: 0 } }" },
  { id: 'ao-light', tier: 'return { ao: t.ao === null ? null : { ...t.ao, resolutionScale: 0.35, samples: 6 } }' },
  { id: 'ssr-light', tier: 'return { reflections: t.reflections === null ? null : { ...t.reflections, resolutionScale: 0.35, steps: 12, refineSteps: 0 } }' },
  // medium's effects as they were before the frame-rate lane's cuts (ambient occlusion and reflections)
  { id: 'medium-before', tier: 'return { ao: { resolutionScale: 0.4, samples: 6, radius: 0.8, temporal: true }, reflections: { resolutionScale: 0.35, steps: 10, refineSteps: 0, maxDistance: 30, maxRoughness: 0.26 } }' },
  // every render pass timestamped (what the game's GPU timer does on the frames it times) against none
  { id: 'timestamps-all', run: 'window.__perf.on = true; window.__perf.passTimestamps = true; window.__perf.frames = []; window.__perf.ticks = []', undo: 'window.__perf.on = false; window.__perf.frames = []; window.__perf.ticks = []' },
  // three's own noise-rotated PCF instead of the render lane's fixed 4-tap filter (lighting.ts)
  { id: 'pcf-three', tier: "window.__stradaTest.game.render.diagnostics.rig.shadowFilter = 'three'; return {}", undo: "window.__stradaTest.game.render.diagnostics.rig.shadowFilter = 'fixed'" },
];

async function inventory(page) {
  return page.evaluate(() => {
    const scene = window.__stradaTest.game.render.scene;
    const rows = [];
    const describe = (o, depth) => {
      let meshes = 0;
      let triangles = 0;
      let instances = 0;
      o.traverse((c) => {
        if (c.isMesh !== true || c.geometry === undefined) return;
        meshes += 1;
        const g = c.geometry;
        const count = g.index ? g.index.count / 3 : (g.attributes.position?.count ?? 0) / 3;
        const n = c.isInstancedMesh === true ? c.count : (g.instanceCount !== undefined && Number.isFinite(g.instanceCount) ? g.instanceCount : 1);
        instances += n;
        triangles += count * n;
      });
      rows.push({ depth, name: o.name || `(${o.type})`, type: o.type, visible: o.visible, children: o.children.length, meshes, instances, triangles: Math.round(triangles) });
    };
    for (const child of scene.children) {
      describe(child, 0);
      if (child.children.length > 0 && child.children.length <= 40) {
        const seen = new Map();
        for (const c of child.children) {
          const key = (c.name || `(${c.type})`).replace(/[-_ ]?\d+(?:[-_]\d+)*$/, '#');
          const e = seen.get(key) ?? { count: 0, first: c };
          e.count += 1;
          seen.set(key, e);
        }
        for (const [key, e] of seen) rows.push({ depth: 1, name: `${key}${e.count > 1 ? ` x${e.count}` : ''}`, type: e.first.type, visible: e.first.visible, children: e.first.children.length, meshes: null, instances: null, triangles: null });
      }
    }
    return rows;
  });
}

async function applyAblation(page, ablation) {
  return page.evaluate(async (a) => {
    const game = window.__stradaTest.game;
    const diag = game.render.diagnostics;
    window.__perfHidden ??= [];
    for (const o of window.__perfHidden) o.visible = true;
    window.__perfHidden = [];
    window.__perfCasting ??= [];
    for (const o of window.__perfCasting) o.castShadow = true;
    window.__perfCasting = [];
    if (typeof window.__perfUndo === 'string') {
      new Function(window.__perfUndo)();
      window.__perfUndo = null;
    }
    if (a.undo !== undefined) window.__perfUndo = a.undo;
    if (a.run !== undefined) new Function(a.run)();
    const base = window.__perfBaseTier ?? (window.__perfBaseTier = diag.settings);
    const overrides = a.tier === undefined ? {} : new Function('t', a.tier)(base);
    if (a.tier !== undefined || window.__perfOverridden === true) {
      await diag.rebuildWith(overrides);
      window.__perfOverridden = a.tier !== undefined;
    }
    let hidden = 0;
    if (a.hide !== undefined) {
      const re = new RegExp(a.hide, 'i');
      const walk = (o, trail) => {
        const here = trail === '' ? o.name : `${trail}/${o.name}`;
        if (o.name !== '' && re.test(here) && o.visible) {
          o.visible = false;
          window.__perfHidden.push(o);
          hidden += 1;
          return;
        }
        for (const c of o.children) walk(c, here);
      };
      for (const c of game.render.scene.children) walk(c, '');
    }
    if (a.mat !== undefined) {
      const re = new RegExp(a.mat, 'i');
      const walk = (o, trail) => {
        const here = trail === '' ? o.name : `${trail}/${o.name}`;
        const m = o.material;
        if (o.isMesh === true && m !== undefined && !Array.isArray(m) && m.visible && re.test(here)) {
          m.visible = false;
          window.__perfHidden.push(m);
          hidden += 1;
        }
        for (const c of o.children) walk(c, here);
      };
      for (const c of game.render.scene.children) walk(c, '');
    }
    if (a.cast !== undefined) {
      const re = new RegExp(a.cast, 'i');
      for (const c of game.render.scene.children) {
        if (!re.test(c.name)) continue;
        c.traverse((o) => {
          if (o.isMesh === true && o.castShadow === true) {
            o.castShadow = false;
            window.__perfCasting.push(o);
            hidden += 1;
          }
        });
      }
    }
    return { hidden };
  }, ablation);
}

async function ablateTier(browser, server, opts, tier) {
  const game = await openGame(browser, server, opts, { tier }, `ablation ${tier}`);
  const { page } = game;
  const result = { tier, backend: opts.backend, rows: [], problems: [] };
  try {
    await warmUp(page);
    await page.evaluate(installProbe);
    result.inventory = await inventory(page);
    log('  scene inventory (top-level objects):');
    for (const r of result.inventory) log(`      ${'  '.repeat(r.depth)}${pad(r.name, 34 - r.depth * 2)} ${pad(r.type, 16)} ${r.visible ? ' ' : 'hidden'} ${r.meshes === null ? '' : `${padL(r.meshes, 5)} meshes ${padL(r.instances, 7)} instances ${padL((r.triangles / 1e6).toFixed(2), 7)} M triangles if all were drawn`}`);
    const before = machineState();
    await look(page, 'lockRenderScale', opts.scale);
    // rows that rebuild the pipeline come after those that only hide things, so a rebuild cannot
    // colour the others (the sort is stable: the base stays first)
    const configs = ABLATIONS.filter((a) => opts.only === null || a.id === 'base' || opts.only.includes(a.id)).sort((x, y) => Number(x.tier !== undefined) - Number(y.tier !== undefined));
    // the base is measured first and last: the two must agree for the table to mean anything
    const order = [...configs, { ...configs[0], id: 'base-again' }];
    for (const ablation of order) {
      const applied = await applyAblation(page, ablation);
      if ((ablation.hide !== undefined || ablation.mat !== undefined || ablation.cast !== undefined) && applied.hidden === 0) {
        log(`  ${ablation.id}: nothing matched /${ablation.hide ?? ablation.mat ?? ablation.cast}/, skipped`);
        continue;
      }
      const row = { id: ablation.id, hidden: applied.hidden, spots: {} };
      for (const name of opts.sections) {
        await parkAt(page, SECTIONS[name].still, 30);
        await look(page, 'lockRenderScale', opts.scale);
        await waitFrames(page, 20);
        const a = await look(page, 'burst', 30, opts.scale);
        const b = await look(page, 'burst', 30, opts.scale);
        const raw = await record(page, () => waitFrames(page, 32));
        const analysis = analyse(raw);
        row.spots[name] = {
          burstMs: a === null || b === null ? null : round(Math.min(a.msPerFrame, b.msPerFrame)),
          cpuMs: a === null || b === null ? null : round(Math.min(a.cpuMsPerFrame, b.cpuMsPerFrame)),
          gpuSpan: analysis.gpuBusy?.p50 ?? analysis.gpuSum?.p50 ?? null,
          draws: analysis.drawCalls?.p50 ?? null,
          triangles: analysis.triangles?.p50 ?? null,
          passes: analysis.passes.map((p) => ({ label: p.label, gpuPerFrame: p.gpuPerFrame, draws: p.drawsPerFrame, triangles: p.trianglesPerFrame })),
        };
      }
      result.rows.push(row);
      log(`  ${pad(ablation.id, 18)} ${opts.sections.map((n) => `${n}: burst ${padL(row.spots[n].burstMs, 6)} ms (CPU ${padL(row.spots[n].cpuMs, 5)})  GPU ${padL(row.spots[n].gpuSpan, 6)} ms  ${padL(row.spots[n].draws, 4)} draws ${padL(((row.spots[n].triangles ?? 0) / 1e6).toFixed(2), 5)} M`).join('  |  ')}`);
    }
    await applyAblation(page, { id: 'base' });
    const base = result.rows.find((r) => r.id === 'base');
    const again = result.rows.find((r) => r.id === 'base-again');
    if (base && again) {
      for (const name of opts.sections) {
        const x = base.spots[name].burstMs;
        const y = again.spots[name].burstMs;
        if (typeof x === 'number' && typeof y === 'number' && Math.max(x, y) / Math.max(1e-6, Math.min(x, y)) - 1 > 0.15) result.problems.push(`the base cost ${x} ms at the start and ${y} ms at the end at ${name}`);
      }
      log('  saving against the base, ms per frame of a burst (GPU ms in brackets):');
      for (const row of result.rows) {
        if (row.id === 'base' || row.id === 'base-again') continue;
        log(`      ${pad(row.id, 18)} ${opts.sections.map((n) => `${n}: ${padL(round((base.spots[n].burstMs ?? 0) - (row.spots[n].burstMs ?? 0)), 6)} (${padL(round((base.spots[n].gpuSpan ?? 0) - (row.spots[n].gpuSpan ?? 0)), 6)})`).join('   ')}`);
      }
    }
    const after = machineState();
    result.machine = { before, after };
    loadProblems(result, before, after, opts);
    result.valid = result.problems.length === 0;
    log(result.valid ? `  ablation ${tier}: VALID` : `  ablation ${tier}: INVALID — ${result.problems.join('; ')}`);
    return result;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Paired ablation: base and variant alternated at each spot, the median of the paired differences
// ---------------------------------------------------------------------------------------------

/**
 * On a shared machine the cost of a frame drifts by several milliseconds within a minute, more than
 * most single parts cost. Here every variant is measured against the base at the same spot in
 * alternation (base, variant, base, variant, ...), each a short burst, so drift and load changes
 * fall on both sides; the median of the paired differences is the part's cost.
 */
async function pairedTier(browser, server, opts, tier) {
  const game = await openGame(browser, server, opts, { tier }, `pairs ${tier}`);
  const { page } = game;
  const result = { tier, backend: opts.backend, rows: [], problems: [] };
  const pairs = 5;
  try {
    await warmUp(page);
    await page.evaluate(installProbe);
    const before = machineState();
    await look(page, 'lockRenderScale', opts.scale);
    const configs = ABLATIONS.filter((a) => a.id !== 'base' && (opts.only === null || opts.only.includes(a.id)));
    for (const ablation of configs) {
      const rebuild = ablation.tier !== undefined;
      const n = rebuild ? 3 : pairs;
      const row = { id: ablation.id, spots: {} };
      for (const name of opts.sections) {
        await applyAblation(page, { id: 'base' });
        await parkAt(page, SECTIONS[name].still, 30);
        await look(page, 'lockRenderScale', opts.scale);
        const base = [];
        const variant = [];
        for (let i = 0; i < n; i++) {
          await applyAblation(page, { id: 'base' });
          await waitFrames(page, rebuild ? 20 : 6);
          base.push((await look(page, 'burst', 24, opts.scale))?.msPerFrame ?? Number.NaN);
          const applied = await applyAblation(page, ablation);
          if ((ablation.hide !== undefined || ablation.mat !== undefined || ablation.cast !== undefined) && applied.hidden === 0) break;
          await waitFrames(page, rebuild ? 20 : 6);
          variant.push((await look(page, 'burst', 24, opts.scale))?.msPerFrame ?? Number.NaN);
        }
        await applyAblation(page, { id: 'base' });
        const diffs = variant.map((v, i) => v - base[i]).filter((d) => Number.isFinite(d)).sort((a, b) => a - b);
        const sortedBase = base.filter((b) => Number.isFinite(b)).sort((a, b) => a - b);
        row.spots[name] = {
          baseMs: round(quantile(sortedBase, 0.5)),
          deltaMs: diffs.length === 0 ? null : round(quantile(diffs, 0.5)),
          deltaRange: diffs.length === 0 ? null : [round(diffs[0]), round(diffs[diffs.length - 1])],
          n: diffs.length,
        };
      }
      result.rows.push(row);
      log(`  ${pad(ablation.id, 18)} ${opts.sections.map((s) => { const r = row.spots[s]; return `${s}: ${r.deltaMs === null ? 'n/a' : `${r.deltaMs >= 0 ? '+' : ''}${r.deltaMs}`} ms (${r.deltaRange?.join(' to ') ?? ''}) of ${r.baseMs}`; }).join('  |  ')}`);
    }
    const after = machineState();
    result.machine = { before, after };
    loadProblems(result, before, after, opts);
    result.valid = result.problems.length === 0;
    log(result.valid ? `  pairs ${tier}: VALID` : `  pairs ${tier}: INVALID — ${result.problems.join('; ')} (paired differences are less sensitive to load than the costs themselves)`);
    return result;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// GPU timestamps on and off: what measuring the GPU costs the frame rate
// ---------------------------------------------------------------------------------------------

/**
 * The game times its GPU work with timestamp queries (render.stats().gpuMs, the dynamic render
 * scale): while its timer runs, three writes timestamps at the start and end of every render pass.
 * Here the same stretch is driven with the game's timer on and off in alternation, and this probe
 * takes no timestamps of its own, so the frame times show what the timestamps cost.
 */
async function timingTier(browser, server, opts, tier) {
  const game = await openGame(browser, server, opts, { tier }, `timing ${tier}`);
  const { page } = game;
  const result = { tier, runs: [], problems: [] };
  try {
    await warmUp(page);
    await page.evaluate(installProbe);
    await page.evaluate(() => {
      window.__perf.passTimestamps = false;
    });
    const before = machineState();
    await look(page, 'lockRenderScale', opts.scale);
    for (let i = 0; i < 4; i++) {
      const timing = i % 2 === 0;
      await page.evaluate((on) => window.__stradaTest.game.render.diagnostics.setGpuTiming(on), timing);
      for (const name of opts.sections) {
        const s = await driveSection(page, opts, name, opts.seconds);
        result.runs.push({ timing, section: name, fps: s.fps, frameMs: s.frameMs, lateShare: s.lateShare, cpuMs: s.cpuMs?.p50 ?? null });
        log(`  timestamps ${timing ? 'on ' : 'off'}  ${pad(name, 9)} ${padL(s.fps, 5)} fps  p95 ${padL(s.frameMs.p95, 5)}  late ${padL((s.lateShare * 100).toFixed(1), 5)} %  CPU ${s.cpuMs?.p50 ?? '?'} ms`);
      }
    }
    await page.evaluate(() => window.__stradaTest.game.render.diagnostics.setGpuTiming(true));
    const after = machineState();
    result.machine = { before, after };
    loadProblems(result, before, after, opts);
    result.valid = result.problems.length === 0;
    for (const timing of [true, false]) {
      const runs = result.runs.filter((r) => r.timing === timing);
      const late = runs.reduce((a, r) => a + r.lateShare, 0) / Math.max(1, runs.length);
      const fps = runs.reduce((a, r) => a + r.fps, 0) / Math.max(1, runs.length);
      log(`  ${tier}: timestamps ${timing ? 'on ' : 'off'}: ${round(fps, 1)} fps on average, ${(late * 100).toFixed(1)} % late frames`);
    }
    log(result.valid ? `  timing ${tier}: VALID` : `  timing ${tier}: INVALID — ${result.problems.join('; ')}`);
    return result;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Road pictures: the chase view, the road from above and the chase view while driving
// ---------------------------------------------------------------------------------------------

/** where the road is photographed: the lakeside straight, the lakeside bend, the wood */
const ROAD_SPOTS = [
  { name: 'lakeside', distance: 640 },
  { name: 'shore', distance: 520 },
  { name: 'wood', distance: 1250 },
];

async function roadShots(browser, server, opts, tier) {
  const game = await openGame(browser, server, opts, { tier }, `road ${tier}`);
  const { page } = game;
  const files = [];
  const suffix = opts.backend === 'webgl2' ? '-webgl2' : '';
  try {
    await warmUp(page);
    if (opts.override !== null) await applyAblation(page, { id: 'override', tier: opts.override });
    await look(page, 'lockRenderScale', opts.scale);
    for (const spot of ROAD_SPOTS.filter((s) => opts.spots === null || opts.spots.includes(s.name))) {
      // 1. parked, chase camera
      await parkAt(page, spot.distance, 60);
      const chase = `road-${tier}-${spot.name}-chase${suffix}.png`;
      await page.screenshot({ path: path.join(opts.out, chase), type: 'png', timeout: 120_000 });
      files.push(chase);
      // 2. from above: 9 m over the road 14 m ahead of the car, looking down at it
      const ahead = await look(page, 'roadPoint', spot.distance + 14, 0);
      const at = await look(page, 'roadPoint', spot.distance + 6, 0);
      await look(page, 'setFreeCamera', { position: { x: at.position.x, y: at.position.y + 9, z: at.position.z }, target: ahead.position, fovDeg: 60, focus: ahead.position });
      await waitFrames(page, 60);
      const top = `road-${tier}-${spot.name}-top${suffix}.png`;
      await page.screenshot({ path: path.join(opts.out, top), type: 'png', timeout: 120_000 });
      files.push(top);
      await look(page, 'setFreeCamera', null);
      // 3. driving at speed, chase camera: what the temporal filter leaves in motion
      await look(page, 'setSimulationPaused', false);
      await look(page, 'placeCar', spot.distance - 160);
      await engageAutopilot(page);
      await page.waitForFunction(() => window.__strada.speedKmh > 55, undefined, { timeout: 30_000, polling: 100 }).catch(() => undefined);
      await sleep(2500);
      const drive = `road-${tier}-${spot.name}-drive${suffix}.png`;
      await page.screenshot({ path: path.join(opts.out, drive), type: 'png', timeout: 120_000 });
      files.push(drive);
      await look(page, 'setAutopilot', false);
      log(`  road ${tier} ${spot.name}: ${chase}, ${top}, ${drive}`);
    }
    return { tier, files, console: game.consoleLog };
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// The automatic choice
// ---------------------------------------------------------------------------------------------

async function measureAuto(browser, server, opts) {
  const before = machineState();
  const game = await openGame(browser, server, opts, { autopilot: 1 }, 'automatic tier');
  const { page } = game;
  try {
    await waitFrames(page, 130);
    await page.evaluate(installProbe);
    await engageAutopilot(page);
    await sleep(6000);
    const raw = await record(page, () => sleep(6000));
    const times = frameTimes(raw);
    const result = { tier: game.tier, worldTier: game.worldTier, log: game.consoleLog.render.filter((line) => line.includes('auto tier') || line.includes('stepping down')), fps: times.fps, frameMs: times.frameMs, renderScale: times.renderScale, gpu: analyse(raw).gpuBusy, machine: { before, after: machineState() } };
    result.tierNow = await page.evaluate(() => window.__strada.tier);
    log(`  automatic choice: ${result.tier}${result.tierNow !== result.tier ? ` (now ${result.tierNow})` : ''}, world built at ${result.worldTier}; ${result.fps} fps at scale ${result.renderScale.p50}; ${result.log.join(' | ')}`);
    return result;
  } finally {
    await game.context.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------------------------

/** The targets of work/round2/briefs/perf.md, judged on a tier's figures. */
function verdicts(result) {
  const out = [];
  const need = result.tier === 'high' ? 45 : result.tier === 'ultra' ? 30 : 60;
  if (result.locked) {
    const s = result.locked.summary;
    const worst = s.worstSectionFps;
    const ok = worst >= need - 1 && (need < 60 || s.lateShare <= 0.02);
    out.push(`${ok ? 'MET' : 'MISSED'}: ${need} fps at render scale ${result.locked.scale} — ${s.fps} fps over the stretch, ${worst} fps in the slowest section, ${(s.lateShare * 100).toFixed(1)} % late frames, GPU p50 ${s.gpuP50} ms`);
  }
  if (result.dynamic) {
    const s = result.dynamic.summary;
    const ok = s.worstSectionFps >= need - 1 && s.scaleP50 >= 0.8 - 1e-6;
    out.push(`${ok ? 'MET' : 'MISSED'}: ${need} fps with the dynamic scale at 0.8 or more — ${s.fps} fps, slowest section ${s.worstSectionFps} fps, scale ${s.scaleP50} (lowest ${s.scaleMin})`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

/** A saved run judged by the current rules (steadiness with an absolute tolerance, load rules). */
function revalidate(file, opts) {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const steadyProblem = (what, values) => {
    const v = values.filter((x) => typeof x === 'number');
    if (v.length < 2) return null;
    const spread = Math.max(...v) / Math.max(1e-6, Math.min(...v)) - 1;
    return spread > STEADY_SHARE && Math.max(...v) - Math.min(...v) > STEADY_MS ? `${what}: ${v.join(', ')} ms (${(spread * 100).toFixed(0)} % apart)` : null;
  };
  log(`${path.relative(ROOT, file)}: ${doc.label} (pre-launch load ${doc.machine?.load?.[0]}, GPU idle before ${doc.machine?.gpuIdleBefore ?? 'not measured'} %)`);
  for (const [tier, r] of Object.entries(doc.tiers ?? {})) {
    const problems = [];
    for (const [name, still] of [['start', r.stillStart], ['end', r.stillEnd]]) {
      if (!still) continue;
      // the windows of live GPU time are information only when the GPU's idle utilization was measured
      const w = steadyProblem(`still view at the ${name}, four windows of GPU time`, still.windows ?? []);
      if (w && typeof doc.machine?.gpuIdleBefore !== 'number') problems.push(w);
      const b = steadyProblem(`still view at the ${name}, two bursts`, still.burst?.both ?? []);
      if (b) problems.push(b);
    }
    const d = steadyProblem('the same still view at the start and the end', [r.stillStart?.burst?.msPerFrame, r.stillEnd?.burst?.msPerFrame]);
    if (d) problems.push(d);
    if (r.machine) {
      const sink = { problems: [] };
      loadProblems(sink, r.machine.before, r.machine.after, opts);
      problems.push(...sink.problems);
    }
    for (const idle of [doc.machine?.gpuIdleBefore, doc.machine?.gpuIdleAfter]) if (typeof idle === 'number' && idle > MAX_IDLE_GPU) problems.push(`GPU ${idle} % busy without our browser`);
    log(`  ${tier}: ${problems.length === 0 ? 'VALID' : `INVALID — ${problems.join('; ')}`}`);
    for (const v of verdicts(r)) log(`  ${tier}: ${v}`);
  }
}

async function main() {
  const opts = readOptions(process.argv.slice(2));
  if (opts !== null && opts.camera !== undefined) CAMERA_MODE = opts.camera;
  if (opts === null) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
    return 0;
  }
  if (opts.revalidate !== null) {
    revalidate(opts.revalidate, opts);
    return 0;
  }
  mkdirSync(opts.out, { recursive: true });
  const started = new Date();
  let server = null;
  let browser = null;
  let cleaning = null;
  const cleanup = () => {
    cleaning ??= (async () => {
      server?.kill();
      if (browser !== null) await browser.close().catch(() => undefined);
      if (server !== null) await server.stop().catch(() => undefined);
      if (!opts.keepDist && opts.build) rmSync(opts.dist, { recursive: true, force: true });
    })();
    return cleaning;
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      // a browser that no longer answers must not keep the process alive
      setTimeout(() => process.exit(130), 15_000).unref();
      void cleanup().finally(() => process.exit(130));
    });
  }
  process.on('exit', () => server?.kill('SIGKILL'));

  const doc = { schema: 1, when: started.toISOString(), label: opts.label, tag: opts.tag, backend: opts.backend, viewport: opts.viewport, scale: opts.scale, seconds: opts.seconds, sections: opts.sections, query: opts.query, camera: opts.camera, tiers: {}, ablation: {}, auto: null };
  let failed = false;
  try {
    if (opts.build) buildBundle(opts);
    const quiet = await waitForQuiet(opts);
    const machine = machineState();
    doc.machine = { cpu: os.cpus()[0]?.model ?? 'unknown', cores: os.cpus().length, memoryGB: round(os.totalmem() / 2 ** 30, 0), os: `${os.platform()} ${os.release()}`, ...machine };
    log(`machine: load ${machine.load.join(' ')}, ${machine.power}${machine.charge === null ? '' : ` ${machine.charge} %`}${machine.lowPowerMode ? ', LOW POWER MODE ON' : ''}${machine.busy.length > 0 ? `; busy: ${machine.busy.join(', ')}` : ''}`);
    if (!quiet) log(`the load average stayed above ${opts.maxLoad}: measuring anyway, the run will be marked INVALID`);
    // another program drawing on the GPU (another agent's browser, the owner's game in a tab)
    // makes every GPU figure of ours wrong, whatever the load average says
    doc.machine.gpuIdleBefore = await gpuUtilization();
    log(`GPU utilization before our browser: ${doc.machine.gpuIdleBefore ?? 'unknown'} %`);
    server = await startPreview(opts);
    browser = await chromium.launch({ channel: 'chrome', headless: !opts.headed, args: CHROME_ARGS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    doc.browser = `Chrome ${browser.version()}${opts.headed ? '' : ' (new headless)'}`;

    for (const tier of opts.tiers) {
      try {
        if (opts.ablate) doc.ablation[tier] = await ablateTier(browser, server, opts, tier);
        else if (opts.pairs) (doc.pairs ??= {})[tier] = await pairedTier(browser, server, opts, tier);
        else if (opts.timing) (doc.timing ??= {})[tier] = await timingTier(browser, server, opts, tier);
        else if (opts.road) (doc.road ??= {})[tier] = await roadShots(browser, server, opts, tier);
        else {
          const result = await measureTier(browser, server, opts, tier);
          result.verdicts = verdicts(result);
          for (const v of result.verdicts) log(`  ${tier}: ${v}${result.valid ? '' : '  (INVALID RUN: do not report)'}`);
          doc.tiers[tier] = result;
        }
      } catch (error) {
        failed = true;
        log(`FAILED ${tier}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (opts.auto) {
      try {
        doc.auto = await measureAuto(browser, server, opts);
      } catch (error) {
        failed = true;
        log(`FAILED automatic tier: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (browser !== null) {
      await browser.close().catch(() => undefined);
      browser = null;
      doc.machine.gpuIdleAfter = await gpuUtilization();
      log(`GPU utilization after our browser closed: ${doc.machine.gpuIdleAfter ?? 'unknown'} %`);
    }
    const gpuBusy = [doc.machine.gpuIdleBefore, doc.machine.gpuIdleAfter].filter((v) => typeof v === 'number' && v > MAX_IDLE_GPU);
    if (gpuBusy.length > 0) {
      const why = `another program was using the GPU (${gpuBusy.join(' and ')} % utilization with no browser of ours open; limit ${MAX_IDLE_GPU} %)`;
      for (const r of [...Object.values(doc.tiers), ...Object.values(doc.ablation), ...Object.values(doc.pairs ?? {})]) {
        r.problems.push(why);
        r.valid = false;
      }
      log(`INVALID: ${why}`);
    }
    const stamp = started.toISOString().replace(/[:.]/g, '-');
    const file = path.join(opts.out, `${opts.ablate ? 'ablate' : opts.pairs ? 'pairs' : opts.timing ? 'timing' : opts.lap ? 'lap' : opts.road ? 'road' : 'run'}-${stamp}.json`);
    writeFileSync(file, `${JSON.stringify(doc, null, 1)}\n`);
    // one line per tier for the table in docs/perf.md
    for (const [tier, r] of Object.entries(doc.tiers)) {
      const line = {
        when: doc.when, label: opts.label, tier, backend: opts.backend, valid: r.valid, problems: r.problems,
        lowPowerMode: doc.machine.lowPowerMode, power: doc.machine.power, load: [r.machine?.before.load[0], r.machine?.after.load[0]],
        stillBurstMs: Object.fromEntries(Object.entries(r.stills ?? {}).map(([k, v]) => [k, v.burstMs])),
        stillGpuMs: Object.fromEntries(Object.entries(r.stills ?? {}).map(([k, v]) => [k, v.gpuBusy?.p50 ?? null])),
        stillDraws: Object.fromEntries(Object.entries(r.stills ?? {}).map(([k, v]) => [k, v.drawCalls?.p50 ?? null])),
        stillTriangles: Object.fromEntries(Object.entries(r.stills ?? {}).map(([k, v]) => [k, v.triangles?.p50 ?? null])),
        locked: r.locked?.summary ?? null, dynamic: r.dynamic?.summary ?? null, lap: r.lap ? { fps: r.lap.fps, frameMs: r.lap.frameMs, lateShare: r.lap.lateShare, over50ms: r.lap.over50ms, over100ms: r.lap.over100ms, scale: r.lap.renderScale } : null,
        file: path.relative(ROOT, file),
      };
      appendFileSync(path.join(ROOT, 'test-results/perf/history.jsonl'), `${JSON.stringify(line)}\n`);
    }
    log(`wrote ${path.relative(ROOT, file)}`);
  } finally {
    await cleanup();
  }
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`[perf] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
