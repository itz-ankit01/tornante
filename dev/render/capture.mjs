#!/usr/bin/env node
/**
 * Drives the render sandbox in Chrome (Playwright) for screenshots and measurements.
 *
 *   export PATH="$PWD/tools/node/bin:$PATH" PLAYWRIGHT_BROWSERS_PATH="$PWD/tools/state/ms-playwright"
 *   npx vite --config dev/render/vite.config.ts & # the sandbox dev server (port 5184, no hot reload)
 *   node dev/render/capture.mjs --scene=lake --tier=high --views=chase,low,title --outDir=test-results/render/lake
 *
 * Options:
 *   --scene=lake|forest  --backend=webgpu|webgl2  --tier=low|medium|high|ultra|auto
 *   --views=<a,b,...>    one screenshot per view into --outDir as <prefix><tier>-<view>.png
 *   --view=<name> --out=<png>   a single screenshot
 *   --tone=filmic|agx|neutral  --lights=0|1  --shafts=0  --hdri=0  --car=proxy|<url>  --small=1
 *   --width --height --dpr      viewport (default 1600x900 @1)
 *   --scale=<n>          lock the render scale (default 1; `auto` leaves it dynamic)
 *   --settle=<frames>    frames rendered before a screenshot (default 48: temporal AA needs about 30)
 *   --distance=<m>       where the car stands
 *   --eval=<js>          evaluated in the page before the screenshots (`sb` is window.__sandbox)
 *   --burst=<frames>     throughput: ms per frame of frames rendered back to back, at scale 1 and at the tier's floor
 *   --passes=1           draw calls and triangles per render call of one frame
 *   --measure=<frames>   live frame times with the dynamic render scale (--animate=1 drives the car)
 *   --headed --port=<n> (default 5184) --prefix=<text> --hud=1
 */
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const i = arg.indexOf('=');
    return i < 0 ? [arg.replace(/^--/, ''), '1'] : [arg.slice(0, i).replace(/^--/, ''), arg.slice(i + 1)];
  }),
);

const port = Number(args.port ?? 5184);
const backend = args.backend ?? 'webgpu';
const tier = args.tier ?? 'high';
const scene = args.scene ?? 'lake';
const views = (args.views ?? args.view ?? (scene === 'forest' ? 'photo' : 'chase')).split(',').filter(Boolean);
const width = Number(args.width ?? 1600);
const height = Number(args.height ?? 900);
const dpr = Number(args.dpr ?? 1);
const settle = Number(args.settle ?? 48);
const base = args.url ?? `http://127.0.0.1:${port}/dev/render/index.html`;

const query = new URLSearchParams({ scene, tier, view: views[0] });
if (backend === 'webgl2') query.set('renderer', 'webgl2');
for (const key of ['animate', 'shafts', 'hdri', 'tone', 'lights', 'car', 'small', 'attach']) if (args[key] !== undefined) query.set(key, args[key]);
if (args.hud !== '1') query.set('hud', '0');

const browser = await chromium.launch({
  channel: 'chrome',
  headless: args.headed !== '1',
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan'],
});
const result = { scene, backend, tier, views, url: `${base}?${query}`, load: loadavg().map((v) => +v.toFixed(1)), errors: [], warnings: [], logs: [], screenshots: [] };
const frames = (page, n) =>
  page.evaluate(
    (count) =>
      new Promise((resolve) => {
        let left = count;
        const tick = () => (--left <= 0 ? resolve(null) : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    n,
  );
try {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('strada.controlsHintSeen', '1'));
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') result.errors.push(text.slice(0, 2000));
    else if (msg.type() === 'warning') result.warnings.push(text.slice(0, 600));
    else if (text.startsWith('[render]') || text.startsWith('[sandbox]')) result.logs.push(text);
  });
  page.on('pageerror', (error) => result.errors.push(`pageerror: ${error.message}`));
  await page.goto(result.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__sandbox && (window.__sandbox.ready || window.__sandbox.error), null, { timeout: 240_000 });
  const state = await page.evaluate(() => ({ ready: window.__sandbox.ready, error: window.__sandbox.error, info: window.__sandbox.info, views: window.__sandbox.views }));
  Object.assign(result, { ready: state.ready, error: state.error, info: state.info, available: state.views });
  if (state.ready) {
    if (args.scale !== 'auto') await page.evaluate((s) => window.__sandbox.ctx.diagnostics.lockRenderScale(s), Number(args.scale ?? 1));
    if (args.distance !== undefined) await page.evaluate((d) => window.__sandbox.placeCar(d), Number(args.distance));
    if (args.eval !== undefined) result.eval = await page.evaluate((code) => new Function('sb', `return (async () => { ${code} })()`)(window.__sandbox), args.eval);
    await frames(page, settle);

    if (args.passes === '1') {
      // three calls info.beginRender / finishRender around every render call: count per call
      result.passes = await page.evaluate(async () => {
        const { renderer } = window.__sandbox.ctx.diagnostics;
        const info = renderer.info;
        const calls = [];
        const begin = info.beginRender?.bind(info);
        const finish = info.finishRender?.bind(info);
        if (!begin || !finish) return null;
        let current = null;
        info.beginRender = function (...a) {
          current = { name: String(a[0]?.name ?? a[1]?.name ?? ''), calls: info.render.drawCalls, triangles: info.render.triangles };
          return begin(...a);
        };
        info.finishRender = function (...a) {
          const out = finish(...a);
          if (current) calls.push({ name: current.name, drawCalls: info.render.drawCalls - current.calls, triangles: info.render.triangles - current.triangles });
          current = null;
          return out;
        };
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        info.beginRender = begin;
        info.finishRender = finish;
        return calls;
      });
    }
    result.stats = await page.evaluate(() => window.__sandbox.stats());

    for (const view of views) {
      await page.evaluate((v) => window.__sandbox.setView(v), view);
      await frames(page, settle);
      const out = args.out !== undefined && views.length === 1 ? args.out : join(args.outDir ?? 'test-results/render', `${args.prefix ?? ''}${tier}-${view}${backend === 'webgl2' ? '-webgl2' : ''}.png`);
      mkdirSync(dirname(out), { recursive: true });
      await page.screenshot({ path: out, type: 'png', timeout: 120_000 });
      result.screenshots.push(out);
      result[`stats:${view}`] = await page.evaluate(() => window.__sandbox.stats());
    }

    if (Number(args.burst ?? 0) > 0) {
      result.burst = await page.evaluate(async (n) => {
        const sb = window.__sandbox;
        const d = sb.ctx.diagnostics;
        sb.paused = true;
        const out = {};
        for (const scale of [1, 0.8]) {
          d.lockRenderScale(scale);
          await d.benchmark(10);
          let best = Infinity;
          let cpu = 0;
          for (let i = 0; i < 3; i++) {
            const r = await d.benchmark(n);
            if (r.msPerFrame < best) {
              best = r.msPerFrame;
              cpu = r.cpuMsPerFrame;
            }
          }
          out[`scale${scale}`] = { msPerFrame: +best.toFixed(2), cpuMsPerFrame: +cpu.toFixed(2) };
        }
        d.lockRenderScale(null);
        sb.paused = false;
        return out;
      }, Number(args.burst));
    }
    if (Number(args.measure ?? 0) > 0) {
      await page.evaluate(() => window.__sandbox.ctx.diagnostics.lockRenderScale(null));
      await frames(page, 90);
      const m = await page.evaluate((n) => window.__sandbox.measure(n), Number(args.measure));
      const summarise = (values) => {
        if (values.length === 0) return null;
        const sorted = [...values].sort((a, b) => a - b);
        const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        return { n: values.length, mean: +mean.toFixed(2), p50: +pick(0.5).toFixed(2), p95: +pick(0.95).toFixed(2), max: +sorted[sorted.length - 1].toFixed(2) };
      };
      result.frameMs = summarise(m.frameMs);
      result.gpuMs = summarise(m.gpuMs);
      result.renderScale = summarise(m.renderScale);
    }
  } else if (args.out) {
    await page.screenshot({ path: args.out, type: 'png', timeout: 120_000 });
    result.screenshots.push(args.out);
  }
} finally {
  await browser.close();
}
result.loadEnd = loadavg().map((v) => +v.toFixed(1));
console.log(JSON.stringify(result, null, 2));
