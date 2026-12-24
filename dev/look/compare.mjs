#!/usr/bin/env node
/**
 * Photographs one or more built versions of the game (vite build --mode e2e) from the same places
 * on the lake road, and lays them out side by side: each row a place, each column a version.
 *
 *   node dev/look/compare.mjs --builds liked=/path/dist-a,now=/path/dist-b --out test-results/compare \
 *        [--spots 20,300,640,1080,...] [--views chase] [--mood dusk] [--tier medium]
 */
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { preview } from 'vite';
import { CHROME_ARGS, parseArgs } from './lib.ts';
import { look, renderSheet, waitFrames } from '../cargame/capture.mjs';

const { values } = parseArgs(process.argv.slice(2), { values: ['builds', 'out', 'spots', 'views', 'mood', 'tier', 'port'], flags: [] });
const out = path.resolve(values.out ?? 'test-results/compare');
mkdirSync(out, { recursive: true });
const builds = values.builds.split(',').map((b) => b.split('='));
const spots = (values.spots ?? '20,300,640,1060,1130,2300,3300,4600').split(',').map(Number);
const views = (values.views ?? 'chase').split(',');
const port = Number(values.port ?? 5230);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
const cells = new Map();
try {
  // the builds are photographed at the same time (still pictures, so sharing the GPU changes nothing in them)
  await Promise.all(builds.map(async ([name, dist], i) => {
    const server = await preview({ configFile: false, root: process.cwd(), build: { outDir: path.resolve(dist) }, preview: { host: '127.0.0.1', port: port + i, strictPort: true }, logLevel: 'warn' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log(`${name}: page error ${e.message}`));
    const query = new URLSearchParams({ car: 'm4', scene: 'lake', tier: values.tier ?? 'medium', hud: '0', traffic: '0', d: String(spots[0]), ...(values.mood ? { mood: values.mood } : {}) });
    await page.goto(`http://127.0.0.1:${port + i}/?${query}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    await page.waitForFunction(() => window.__strada?.ready === true, undefined, { timeout: 600_000, polling: 300 });
    await waitFrames(page, 60);
    for (const spot of spots) {
      await look(page, 'setSimulationPaused', false);
      await look(page, 'placeCar', spot);
      await waitFrames(page, 50);
      await look(page, 'setSimulationPaused', true);
      for (const view of views) {
        await page.evaluate((v) => window.__stradaTest.game.cameras.setView(v), view);
        await waitFrames(page, 40);
        const file = path.join(out, `${spot}-${view}-${name}.png`);
        await page.screenshot({ path: file });
        cells.set(`${spot}-${view}-${name}`, { file, name: `${name} · ${spot} m · ${view}` });
      }
    }
    console.log(`${name}: ${spots.length * views.length} pictures`);
    await context.close();
    server.httpServer.closeAllConnections?.();
    await new Promise((resolve) => server.httpServer.close(resolve));
  }));
  const ordered = spots.flatMap((s) => views.flatMap((v) => builds.map(([n]) => cells.get(`${s}-${v}-${n}`))));
  await renderSheet(browser, { title: 'Side by side', subtitle: `${values.mood ?? 'default mood'}, ${values.tier ?? 'medium'}`, cells: ordered, outFile: path.join(out, 'sheet.png'), columns: builds.length, cellWidth: 760 });
} finally {
  await browser.close().catch(() => undefined);
}
process.exit(0);
