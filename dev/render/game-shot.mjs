#!/usr/bin/env node
/**
 * A screenshot of the GAME (not the sandbox) through the render lane's dev server, for a quick
 * look at the render core in the integrated build. The look harness (dev/look) is the tool for
 * rounds and measurements; this is the one-liner while working.
 *
 *   node dev/render/game-shot.mjs --scene=lake --tier=high --out=test-results/render/game-lake.png
 *
 * Options: --scene=lake|forest  --tier  --backend=webgl2  --d=<metres>  --camera=tpv|fpv|roadside
 *          --autopilot=1  --seconds=<n> (drive time before the shot)  --settle=<frames>
 *          --width --height --dpr  --scale=<n>  --eval=<js>  --port=<n> (default 5184)  --hud=1
 */
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname } from 'node:path';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const i = arg.indexOf('=');
    return i < 0 ? [arg.replace(/^--/, ''), '1'] : [arg.slice(0, i).replace(/^--/, ''), arg.slice(i + 1)];
  }),
);
const port = Number(args.port ?? 5184);
const query = new URLSearchParams();
for (const key of ['scene', 'tier', 'd', 'camera', 'autopilot']) if (args[key] !== undefined) query.set(key, args[key]);
if (args.backend === 'webgl2') query.set('renderer', 'webgl2');
if (args.hud !== '1') query.set('hud', '0');
const url = `http://127.0.0.1:${port}/?${query}`;
const out = args.out ?? 'test-results/render/game.png';

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan'],
});
const result = { url, load: loadavg().map((v) => +v.toFixed(1)), errors: [], warnings: [], logs: [] };
try {
  const context = await browser.newContext({ viewport: { width: Number(args.width ?? 1600), height: Number(args.height ?? 900) }, deviceScaleFactor: Number(args.dpr ?? 1) });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('strada.controlsHintSeen', '1'));
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') result.errors.push(text.slice(0, 1500));
    else if (msg.type() === 'warning') result.warnings.push(text.slice(0, 400));
    else if (text.startsWith('[render]') || text.startsWith('[strada]')) result.logs.push(text.slice(0, 300));
  });
  page.on('pageerror', (error) => result.errors.push(`pageerror: ${error.message}`));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__strada && (window.__strada.ready || window.__strada.error), null, { timeout: 300_000 });
  result.ready = await page.evaluate(() => window.__strada.ready);
  result.error = await page.evaluate(() => window.__strada.error);
  if (result.ready) {
    if (args.scale !== 'auto') await page.evaluate((s) => window.__stradaTest?.look?.lockRenderScale?.(s), Number(args.scale ?? 1));
    if (args.eval !== undefined) result.eval = await page.evaluate((code) => new Function('game', 'look', `return (async () => { ${code} })()`)(window.__stradaTest?.game, window.__stradaTest?.look), args.eval);
    if (Number(args.seconds ?? 0) > 0) await page.waitForTimeout(Number(args.seconds) * 1000);
    await page.evaluate(
      (count) =>
        new Promise((resolve) => {
          let left = count;
          const tick = () => (--left <= 0 ? resolve(null) : requestAnimationFrame(tick));
          requestAnimationFrame(tick);
        }),
      Number(args.settle ?? 60),
    );
    result.stats = await page.evaluate(() => ({ tier: window.__strada.tier, fps: window.__strada.fps, gpuMs: window.__strada.gpuMs, drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles, renderScale: window.__strada.renderScale, bootMs: window.__strada.bootMs }));
  }
  mkdirSync(dirname(out), { recursive: true });
  await page.screenshot({ path: out, type: 'png', timeout: 120_000 });
  result.screenshot = out;
} finally {
  await browser.close();
}
console.log(JSON.stringify(result, null, 2));
