#!/usr/bin/env node
/**
 * The whole lap, photographed for faults: a picture every --step metres, in contact sheets of 12.
 *
 *   node dev/look/audit.mjs --dist <vite build --mode e2e> --out test-results/audit/dusk \
 *        [--mood dusk] [--from 0] [--to 5340] [--step 100] [--views chase,roadside] [--port 5260] [--tier medium]
 *
 * One browser per run. Split a lap into runs with --from/--to on different ports; at most three at
 * once on this Mac.
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { preview } from 'vite';
import { CHROME_ARGS, parseArgs } from './lib.ts';
import { look, renderSheet, waitFrames } from '../cargame/capture.mjs';

const { values: v } = parseArgs(process.argv.slice(2), { values: ['dist', 'out', 'mood', 'from', 'to', 'step', 'views', 'port', 'tier'], flags: [] });
const out = path.resolve(v.out ?? 'test-results/audit/run');
mkdirSync(out, { recursive: true });
const from = Number(v.from ?? 0), to = Number(v.to ?? 5340), step = Number(v.step ?? 100), port = Number(v.port ?? 5260);
const mood = v.mood ?? 'dusk', views = (v.views ?? 'chase').split(',');
const server = await preview({ configFile: false, root: process.cwd(), build: { outDir: path.resolve(v.dist) }, preview: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'warn' });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
const messages = new Set();
try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 1 })).newPage();
  page.on('pageerror', (e) => messages.add(`page error: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') messages.add(`${m.type()}: ${m.text().slice(0, 300)}`); });
  const query = new URLSearchParams({ car: 'm4', scene: 'lake', tier: v.tier ?? 'medium', hud: '0', traffic: '0', d: String(from), mood });
  await page.goto(`http://127.0.0.1:${port}/?${query}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  await page.waitForFunction(() => window.__strada?.ready === true, undefined, { timeout: 600_000, polling: 300 });
  await waitFrames(page, 60);
  const cells = [];
  for (let d = from; d < to; d += step) {
    await look(page, 'setSimulationPaused', false);
    await look(page, 'placeCar', d);
    await waitFrames(page, 30);
    await look(page, 'setSimulationPaused', true);
    for (const view of views) {
      await page.evaluate((name) => window.__stradaTest.game.cameras.setView(name), view);
      await waitFrames(page, 25);
      const file = path.join(out, `${String(d).padStart(4, '0')}-${view}.jpg`);
      await page.screenshot({ path: file, type: 'jpeg', quality: 90 });
      cells.push({ file, name: `${d} m · ${view} · ${mood}` });
    }
  }
  for (let i = 0; i < cells.length; i += 12) {
    await renderSheet(browser, { title: `Lap, ${mood}`, subtitle: `${from} to ${to} m`, cells: cells.slice(i, i + 12), outFile: path.join(out, `sheet-${String(from).padStart(4, '0')}-${String(i / 12).padStart(2, '0')}.png`), columns: 3, cellWidth: 640 });
  }
  console.log(`${mood} ${from}-${to}: ${cells.length} pictures`);
} finally {
  writeFileSync(path.join(out, `messages-${from}.txt`), [...messages].join('\n'));
  await browser.close().catch(() => undefined);
}
process.exit(0);
