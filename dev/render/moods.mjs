#!/usr/bin/env node
/**
 * The moods of the lake in the real game: for each mood, the views a player sees.
 *
 *   node dev/render/moods.mjs --moods dusk,day,golden,rain,night --tier medium --port 5209 --out test-results/moods/final
 *   node dev/render/moods.mjs --menu --port 5209 --out test-results/moods/menu     # the pause menu's Time of day row
 *
 * Per mood: chase and cockpit at rest at the photo spot (640 m, the open east shore), then a drive on
 * the autopilot from 330 m before it at 80 km/h, photographed in the chase, cockpit and bonnet views
 * (rain on the glass, headlights on the road at night). Writes <out>/<mood>-<view>.png, a sheet per
 * mood and stats.json (mean luma, lower-half colour). Uses the car capture's server and page helpers
 * (dev/cargame/capture.mjs). One browser; the server and the browser are always shut down.
 *
 * `--menu` opens the game with its HUD (the title screen, a key, Esc) and photographs the pause menu.
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS, imageStats, parseArgs } from '../look/lib.ts';
import { decodePng } from '../look/png.ts';
import { look, openGame, readOptions, renderSheet, startServer, waitFrames } from '../cargame/capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const log = (...parts) => console.log(`[moods ${new Date().toTimeString().slice(0, 8)}]`, ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const args = parseArgs(process.argv.slice(2), { values: ['moods', 'tier', 'port', 'out', 'spot', 'kmh', 'views', 'renderer'], flags: ['menu', 'headed'] });
const out = path.resolve(ROOT, args.values.out ?? 'test-results/moods/run');
mkdirSync(out, { recursive: true });
const moods = (args.values.moods ?? 'dusk,day,golden,rain,night').split(',');
const spot = Number(args.values.spot ?? 640);
const kmh = Number(args.values.kmh ?? 80);
const wanted = new Set((args.values.views ?? 'chase,cockpit,chase-drive,cockpit-drive,bonnet-drive').split(','));

const baseOptions = (mood) =>
  readOptions([
    '--car', 'm4', '--scene', 'lake', '--tier', args.values.tier ?? 'medium', '--port', args.values.port ?? '5209', '--dev', '--no-checks',
    '--tag', `moods-${path.basename(out)}`, '--out', out, ...(mood ? ['--mood', mood] : []), '--spot', String(spot),
    ...(args.values.renderer ? ['--renderer', args.values.renderer] : []), ...(args.flags.headed ? ['--headed'] : []),
  ]);

const stats = {};
async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  const png = await page.screenshot({ path: file });
  const decoded = decodePng(png);
  const s = imageStats(decoded.data ?? decoded.pixels ?? decoded.rgba, decoded.width, decoded.height);
  stats[name] = s;
  log(`${name}.png mean ${s.mean.toFixed(1)} rgb ${s.rgb.map((c) => Math.round(c)).join(',')}`);
  return file;
}

const setView = (page, view) => page.evaluate((v) => window.__stradaTest.game.cameras.setView(v), view);

async function driveTo(page, at, speedKmh) {
  await page.evaluate((speed) => {
    const autopilot = window.__stradaTest.game.autopilot;
    if (typeof autopilot.cruiseSpeed === 'number') autopilot.cruiseSpeed = speed / 3.6;
  }, speedKmh);
  const deadline = Date.now() + 15_000;
  while (!(await look(page, 'setAutopilot', true))) {
    if (Date.now() > deadline) throw new Error('the autopilot refused to engage');
    await sleep(100);
  }
  return page.evaluate(
    ([target, speed]) =>
      new Promise((resolve) => {
        const started = performance.now();
        const tick = () => {
          const d = window.__strada;
          const here = d.road?.distance ?? 0;
          if ((d.speedKmh >= speed - 3 && here >= target - 60) || here >= target || performance.now() - started > 300_000) return resolve({ speedKmh: d.speedKmh, distance: here });
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    [at, speedKmh],
  );
}

async function moodRun(browser, mood) {
  const opts = baseOptions(mood);
  const server = await startServer(opts);
  const files = [];
  try {
    const game = await openGame(browser, server, opts);
    const page = game.page;
    await waitFrames(page, 60);
    if (wanted.has('chase')) {
      await look(page, 'setFreeCamera', null);
      await setView(page, 'chase');
      await look(page, 'placeCar', spot);
      await look(page, 'setSimulationPaused', true);
      await waitFrames(page, 45);
      files.push({ file: await shoot(page, `${mood}-chase`), label: `${mood} · chase` });
    }
    if (wanted.has('cockpit')) {
      await setView(page, 'cockpit');
      await look(page, 'setSimulationPaused', false);
      await waitFrames(page, 90); // drops land on the glass
      files.push({ file: await shoot(page, `${mood}-cockpit`), label: `${mood} · cockpit, at rest` });
    }
    const driving = ['chase-drive', 'cockpit-drive', 'bonnet-drive'].filter((v) => wanted.has(v));
    if (driving.length > 0) {
      await setView(page, 'chase');
      await look(page, 'placeCar', spot - 330);
      await look(page, 'setSimulationPaused', false);
      const reached = await driveTo(page, spot - 120, kmh);
      log(`${mood}: ${reached.speedKmh.toFixed(0)} km/h at ${reached.distance.toFixed(0)} m`);
      for (const view of driving) {
        await setView(page, view.replace('-drive', ''));
        await waitFrames(page, 40);
        const d = await page.evaluate(() => ({ kmh: window.__strada.speedKmh, at: window.__strada.road?.distance ?? 0 }));
        files.push({ file: await shoot(page, `${mood}-${view}`), label: `${mood} · ${view.replace('-drive', '')} at ${d.kmh.toFixed(0)} km/h` });
      }
    }
    if (game.consoleLog.errors.length > 0) log(`console errors: ${game.consoleLog.errors.slice(0, 5).join(' | ')}`);
    await game.context.close();
    if (files.length > 0) {
      await renderSheet(browser, { title: `Lake, ${mood}`, subtitle: `${opts.tier}, M4, spot ${spot} m`, cells: files.map((f) => ({ file: f.file, name: f.label })), outFile: path.join(out, `${mood}-sheet.png`), columns: 3, cellWidth: 640 }).catch((error) => log(`sheet: ${error.message}`));
    }
  } finally {
    await server.stop();
  }
}

async function menuRun(browser) {
  const opts = baseOptions(null);
  const server = await startServer(opts);
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`${server.url}/?car=m4&tier=${opts.tier}&mood=dusk`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    await page.waitForFunction(() => window.__strada?.ready === true, undefined, { timeout: 600_000, polling: 200 });
    await waitFrames(page, 60);
    await page.keyboard.press('Enter'); // "press any key to drive"
    await waitFrames(page, 30);
    await page.keyboard.press('Escape');
    await sleep(800);
    await shoot(page, 'menu-paused');
    const row = await page.evaluate(() => {
      const group = document.querySelector('[role="radiogroup"][aria-label="Time of day"]');
      return group === null ? null : [...group.querySelectorAll('[role="radio"]')].map((b) => `${b.textContent}${b.getAttribute('aria-checked') === 'true' ? ' (on)' : ''}`);
    });
    log(`Time of day row: ${JSON.stringify(row)}`);
    stats.menuRow = row;
    // pick Night with the pointer: the drive reloads where it was, at night, and the choice is kept
    const before = await page.evaluate(() => window.__strada.road?.distance ?? null);
    await page.click('[role="radiogroup"][aria-label="Time of day"] [role="radio"]:has-text("Night")');
    await page.waitForFunction(() => window.__strada?.ready === true && new URLSearchParams(location.search).get('mood') === 'night', undefined, { timeout: 600_000, polling: 300 });
    await waitFrames(page, 60);
    const after = await page.evaluate(() => ({ distance: window.__strada.road?.distance ?? null, stored: localStorage.getItem('game.mood'), screen: window.__strada.play.screen, mood: new URLSearchParams(location.search).get('mood') }));
    log(`after picking Night: ${JSON.stringify({ before, ...after })}`);
    stats.menuReload = { before, ...after };
    await shoot(page, 'menu-after-night');
    await context.close();
  } finally {
    await server.stop();
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: !args.flags.headed, args: [...CHROME_ARGS] });
try {
  if (args.flags.menu) await menuRun(browser);
  else for (const mood of moods) await moodRun(browser, mood);
} finally {
  await browser.close().catch(() => undefined);
  writeFileSync(path.join(out, 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`);
}
log(`wrote ${path.relative(ROOT, out)}`);
process.exit(0);
