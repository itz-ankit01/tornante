#!/usr/bin/env node
// Screenshots and measurements of the HUD dev page in Chrome via Playwright.
//
//   PATH=tools/node/bin:$PATH node dev/hud/shoot.mjs [--out docs/screens] [--only hud-drive,hud-title]
//        [--extras] [--size 1600x900] [--dpr 1] [--suffix -1280] [--bg sim] [--measure] [--headed]
//
// The HUD is shot over frames of the real game (docs/screens/game-*.png); `--bg sim` uses the
// generated moving scene instead, `--bg <url>` any image. `--dpr 2` runs Chrome at a true device
// scale factor of 2 (an emulated one would not exercise the high-density canvases).
//
// Needs the dev server:  npx vite --config dev/hud/vite.config.ts --port 5178 --strictPort
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const base = opt('url', 'http://localhost:5178/dev/hud/index.html');
const out = opt('out', 'docs/screens');
const only = opt('only', '') ? opt('only', '').split(',') : null;
const [width, height] = opt('size', '1600x900').split('x').map(Number);
const dpr = Number(opt('dpr', '1'));
const suffix = opt('suffix', '');
const bgOverride = opt('bg', '');

// The four required shots, then optional extras of the other states. `bg` is the game frame behind.
const SHOTS = [
  { name: 'hud-drive', query: 'scene=drive&t=29&freeze=1', bg: 'tpv' },
  { name: 'hud-title', query: 'scene=title&t=9&freeze=1', bg: 'roadside', settle: 2600, still: true },
  { name: 'hud-pause', query: 'scene=pause&t=29&freeze=1', bg: 'tpv', settle: 900 },
  { name: 'hud-damage', query: 'scene=damage&t=52&freeze=1', bg: 'tpv', settle: 900 },
  { name: 'hud-loading', query: 'scene=loading&p=0.62&freeze=1', bg: 'tpv', settle: 2200, extra: true },
  { name: 'hud-error', query: 'scene=error&freeze=1', bg: 'tpv', settle: 2200, extra: true },
  { name: 'hud-lost', query: 'scene=lost&t=29&freeze=1', bg: 'tpv', settle: 900, extra: true },
  { name: 'hud-hint', query: 'scene=hint&t=20&freeze=1', bg: 'tpv', settle: 1200, extra: true },
  { name: 'hud-flash', query: 'scene=flash&t=64&freeze=1&units=mph', bg: 'roadside', settle: 600, extra: true, flash: 'Autopilot on' },
  { name: 'hud-reveal', query: 'scene=reveal&t=33.5', bg: 'tpv', settle: 0, extra: true, reveal: true },
];

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !flag('headed'),
  args: [
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    ...(dpr !== 1 ? [`--force-device-scale-factor=${dpr}`] : []),
    // heap figures to the byte and a callable collector, for the allocation measurement
    ...(flag('measure') ? ['--enable-precise-memory-info', '--js-flags=--expose-gc'] : []),
  ],
});
const results = [];
try {
  // (the browser itself runs at the same scale factor — see --dpr above — so this is not an emulated ratio)
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  for (const shot of SHOTS) {
    if (only !== null ? !only.includes(shot.name) : shot.extra === true && !flag('extras')) continue;
    const page = await context.newPage();
    // `still` shots are taken with reduced motion, so a breathing prompt is caught at full strength
    await page.emulateMedia({ reducedMotion: shot.still === true ? 'reduce' : 'no-preference' });
    const errors = [];
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') errors.push(`${message.type()}: ${message.text()}`.slice(0, 300));
    });
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    await page.goto(`${base}?${shot.query}&bg=${encodeURIComponent(bgOverride || shot.bg)}`);
    await page.waitForFunction(() => window.__hudDev?.ready === true, null, { timeout: 30000 });
    if (shot.reveal === true) {
      // drive on until the landmark card appears
      await page.waitForFunction(() => document.querySelector('.hud2-reveal')?.getAttribute('data-visible') === 'true', null, { timeout: 60000 });
      await page.waitForTimeout(1300);
    }
    await page.waitForTimeout(shot.settle ?? 500);
    if (shot.flash !== undefined) {
      await page.evaluate((message) => window.__hudDev.hud.flash(message), shot.flash);
      await page.waitForTimeout(450);
    }
    const path = join(out, `${shot.name}${suffix}.png`);
    await page.screenshot({ path });
    const info = await page.evaluate(() => {
      const dev = window.__hudDev;
      const snap = dev.snapshot();
      // the HUD must not take pointer events away from the scene except on real controls
      const hit = (x, y) => {
        const node = document.elementFromPoint(x, y);
        return node === null ? 'none' : node.id !== '' ? `#${node.id}` : String(node.className?.baseVal ?? node.className).split(' ')[0];
      };
      const w = innerWidth, h = innerHeight;
      const canvases = [...document.querySelectorAll('.hud2 canvas')].map((c) => `${c.width}x${c.height}@${c.clientWidth}x${c.clientHeight}`);
      return {
        bg: document.body.dataset.bg,
        speedKmh: +(snap.speedMps * 3.6).toFixed(1),
        gear: snap.gear,
        rpm01: +snap.rpm01.toFixed(3),
        routeDistance: +snap.routeDistance.toFixed(1),
        dpr: devicePixelRatio,
        canvases,
        perf: dev.perf(),
        hits: { centre: hit(w / 2, h / 2), cluster: hit(w - 160, h - 160), route: hit(150, h - 180), journey: hit(180, 70) },
      };
    });
    results.push({ name: shot.name, path, ...info, errors });
    await page.close();
  }

  if (flag('measure')) {
    // 1 — the HUD's own per-frame calls (update + updateDrive + setRecovery), timed in the page,
    //     over the generated moving scene and over nothing
    for (const bg of ['sim', 'none']) {
      const page = await context.newPage();
      await page.goto(`${base}?scene=drive&t=20&bg=${bg}&perf=1`);
      await page.waitForFunction(() => window.__hudDev?.ready === true, null, { timeout: 30000 });
      await page.evaluate(() => window.__hudDev.resetPerf());
      await page.waitForTimeout(10000);
      const perf = await page.evaluate(() => window.__hudDev.perf());
      const bench = await page.evaluate(() => window.__hudDev.bench(20000));
      const mapDraw = await page.evaluate(() => window.__hudDev.benchMap(600));
      results.push({
        name: `calls-bg-${bg}`,
        perf,
        tightLoopMicrosecondsPerFrame: +bench.toFixed(2),
        routeCardMicrosecondsPerRedraw: +mapDraw.toFixed(1),
      });
      await page.close();
    }
    // 1b — what the per-frame path allocates: a sampling heap profile around 6000 simulated frames
    //      of hard driving fed from prepared data (objects already collected are counted too)
    {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await page.goto(`${base}?scene=drive&t=20&bg=none`);
      await page.waitForFunction(() => window.__hudDev?.ready === true, null, { timeout: 30000 });
      const FRAMES = 6000;
      const profile = async (expression) => {
        await cdp.send('HeapProfiler.enable');
        await page.evaluate(() => globalThis.gc?.());
        await cdp.send('HeapProfiler.startSampling', { samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        await page.evaluate(expression);
        const { profile: tree } = await cdp.send('HeapProfiler.stopSampling');
        const sites = new Map();
        let total = 0;
        const walk = (node) => {
          if (node.selfSize > 0) {
            const frame = node.callFrame;
            const where = `${frame.functionName || '(anonymous)'} ${frame.url.replace(/^.*\/(src|dev)\//, '$1/').replace(/\?.*$/, '')}:${frame.lineNumber + 1}`;
            sites.set(where, (sites.get(where) ?? 0) + node.selfSize);
            total += node.selfSize;
          }
          for (const child of node.children ?? []) walk(child);
        };
        walk(tree.head);
        const top = [...sites.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([where, bytes]) => `${(bytes / FRAMES).toFixed(1)} B/frame  ${where}`);
        return { bytesPerFrame: +(total / FRAMES).toFixed(1), top };
      };
      // let the engine finish optimising the path first: it compiles in the background, so warm up
      // in rounds with a pause after each (code still in a lower tier boxes far more numbers)
      for (let round = 0; round < 5; round++) {
        await page.evaluate(() => window.__hudDev.driveLoop(20000));
        await page.waitForTimeout(400);
      }
      const hudAlloc = await profile(`window.__hudDev.driveLoop(${FRAMES})`);
      // the instrument itself, on a loop that makes one small object per frame
      const control = await profile(`(() => { const sink = []; for (let i = 0; i < ${FRAMES}; i++) sink[i & 7] = { a: i, b: i + 0.5 }; })()`);
      results.push({ name: 'allocation', hud: hudAlloc, controlOneObjectPerFrame: control });
      await page.close();
    }
    // 2 — everything the HUD costs the main thread per frame (script, style, layout, paint):
    //     the same page with the HUD updating and with it idle, no picture behind in either
    const taskCost = async (hud) => {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      await page.goto(`${base}?scene=drive&t=20&bg=none&hud=${hud}`);
      await page.waitForFunction(() => window.__hudDev?.ready === true, null, { timeout: 30000 });
      await page.waitForTimeout(1500);
      const read = async () => {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const m = Object.fromEntries(metrics.map((entry) => [entry.name, entry.value]));
        return { m, frames: await page.evaluate(() => window.__hudDev.frames()) };
      };
      const a = await read();
      await page.waitForTimeout(10000);
      const b = await read();
      const frames = b.frames - a.frames;
      const per = (key) => +(((b.m[key] - a.m[key]) * 1000) / frames).toFixed(4);
      await page.close();
      return {
        frames,
        fps: +(frames / 10).toFixed(1),
        taskMsPerFrame: per('TaskDuration'),
        scriptMsPerFrame: per('ScriptDuration'),
        styleMsPerFrame: per('RecalcStyleDuration'),
        layoutMsPerFrame: per('LayoutDuration'),
      };
    };
    const on = await taskCost('1');
    const off = await taskCost('0');
    results.push({
      name: 'main-thread',
      hudUpdating: on,
      hudIdle: off,
      hudCostMsPerFrame: +(on.taskMsPerFrame - off.taskMsPerFrame).toFixed(4),
    });
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify(results, null, 1));
