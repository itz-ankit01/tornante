// Screenshot the car harness in Chrome (WebGPU, or WebGL2 with --webgl2).
//   node dev/car/shoot.mjs [--views front34,side,rear34,fpv,chase] [--webgl2] [--drive] [--env outdoor] [--out docs/car] [--prefix three]
// Requires the dev server on :5176 (npx vite --port 5176 --strictPort).
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);
const views = opt('views', 'front34,side,rear34').split(',');
const out = opt('out', 'docs/car');
const prefix = opt('prefix', 'three');
const renderer = flag('webgl2') ? 'webgl2' : 'webgpu';
const headed = flag('headed');
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  channel: 'chrome',
  headless: !headed,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu', '--enable-features=Vulkan,WebGPU'],
});
const results = [];
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  for (const view of views) {
    const q = new URLSearchParams({ view });
    if (renderer === 'webgl2') q.set('renderer', 'webgl2');
    if (flag('drive')) q.set('drive', '1');
    const env = opt('env', '');
    if (env) q.set('env', env);
    await page.goto(`http://localhost:5176/dev/car/index.html?${q}`);
    await page.waitForFunction(() => window.__carReady === true, null, { timeout: 120000 });
    if (flag('drive')) await page.waitForTimeout(Number(opt('wait', '6000')));
    const info = await page.evaluate(() => window.__carInfo);
    const path = `${out}/${prefix}-${view}${renderer === 'webgl2' ? '-webgl2' : ''}.png`;
    await page.screenshot({ path });
    results.push({ view, path, info });
  }
  console.log(JSON.stringify({ results, errors }, null, 1));
} finally {
  await browser.close();
}
