/**
 * Quick look at the integrated game in Chrome: boot, the title, the first key, a few seconds of
 * driving, the state the game reports. One browser, closed at the end.
 *
 *   node dev/game/smoke.mjs --port 5205 --out test-results/game/smoke [--scene lake] [--tier low] [--renderer webgl2]
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, arg, i, all) => (arg.startsWith('--') ? [...acc, [arg.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']] : acc), []),
);
const port = Number(args.port ?? 5205);
if (port === 4173) throw new Error('4173 is the owner\u2019s game');
const out = args.out ?? 'test-results/game/smoke';
mkdirSync(out, { recursive: true });
const query = new URLSearchParams({ scene: args.scene ?? 'lake', tier: args.tier ?? 'low' });
if (args.renderer) query.set('renderer', args.renderer);
if (args.mood) query.set('mood', args.mood);
const url = `http://127.0.0.1:${port}/?${query}`;

const log = [];
const note = (label, value) => {
  log.push({ t: Math.round(performance.now()), label, value });
  console.log(label, JSON.stringify(value));
};

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 6 * 60_000, polling: 500 });
  note('boot s', (Date.now() - t0) / 1000);
  const state = () => page.evaluate(() => ({ ...window.__strada.play, speedKmh: window.__strada.speedKmh, fps: window.__strada.fps, frames: window.__strada.frames, camera: window.__strada.camera, road: window.__strada.road, error: window.__strada.error }));
  note('after boot', await state());
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/title.png` });
  note('title', await state());
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  note('after key', await state());
  note('sound', await page.evaluate(() => window.__stradaTest?.soundLevels?.() ?? null));
  await page.screenshot({ path: `${out}/drive.png` });
  await page.keyboard.down('KeyW');
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(800);
    note(`W ${i}`, { ...(await state()).car, ...(await state()).steer, speed: (await state()).speedKmh, sound: await page.evaluate(() => window.__stradaTest?.soundLevels?.() ?? null) });
  }
  await page.keyboard.up('KeyW');
  await page.screenshot({ path: `${out}/driving.png` });
  note('errors', errors);
  writeFileSync(`${out}/log.json`, JSON.stringify(log, null, 1));
} finally {
  await browser.close();
}
