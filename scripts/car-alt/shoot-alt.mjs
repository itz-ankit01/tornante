// Screenshot the alternative car inside the game's own car code (Chrome, WebGPU or --webgl2).
//   npx vite --port 5177 --strictPort &      (stop it afterwards)
//   node scripts/car-alt/shoot-alt.mjs [--views front34,side,rear34,fpv,chase,wheel] [--webgl2] [--drive] [--env outdoor] [--out docs/car]
// Writes <out>/alt-ingame-<view>.png
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);
const views = opt('views', 'front34,rear34,fpv').split(',');
const out = opt('out', 'docs/car');
const renderer = flag('webgl2') ? 'webgl2' : 'webgpu';
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  channel: 'chrome',
  headless: !flag('headed'),
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--enable-features=Vulkan,WebGPU'],
});
const results = [];
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('response', (r) => {
    // the bare dev server has no favicon; anything else missing is a real error
    if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) errors.push(`HTTP ${r.status()} ${r.url()}`);
  });
  for (const view of views) {
    const q = new URLSearchParams({ view });
    if (renderer === 'webgl2') q.set('renderer', 'webgl2');
    if (flag('drive')) q.set('drive', '1');
    const env = opt('env', '');
    if (env) q.set('env', env);
    await page.goto(`http://localhost:5177/scripts/car-alt/viewer.html?${q}`);
    await page.waitForFunction(() => window.__carReady === true, null, { timeout: 180000 });
    if (flag('drive')) await page.waitForTimeout(Number(opt('wait', '6000')));
    const info = await page.evaluate(() => window.__carInfo);
    const path = `${out}/alt-ingame-${view}${flag('drive') ? '-drive' : ''}.png`;
    await page.screenshot({ path });
    results.push({ view, path, info });
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ results, errors }, null, 1));
if (errors.length) process.exitCode = 1;
