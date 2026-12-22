#!/usr/bin/env node
/**
 * Look harness: side-by-side comparison boards as PNG (see dev/look/README.md).
 *
 *   node dev/look/board.mjs reference --round docs/look/round-0
 *       the reference photograph beside our photo view, one board per tier
 *   node dev/look/board.mjs compare --a docs/look/round-0 --b docs/look/round-1
 *       one round beside another, one board per tier and view
 *
 * The reference photograph is a third-party image: it must never be shipped or committed. A board
 * that contains it is therefore written under test-results/look/boards/ only (ignored by git);
 * any other --out is refused. The photo is read into memory and never copied to disk.
 */
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { BACKENDS, TIER_NAMES, VIEW_NAMES, captureFileName, imageStats, metricsFileName, parseArgs, parseList } from './lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REFERENCE_PHOTO = path.join(ROOT, 'reference images', 'images.jpeg');
/** the only folder a board with the reference photograph may be written to */
const REFERENCE_BOARDS = path.join(ROOT, 'test-results', 'look', 'boards');

const USAGE = `Usage:
  node dev/look/board.mjs reference --round <dir> [--tiers high,medium] [--backend webgpu|webgl2] [--out <dir>]
  node dev/look/board.mjs compare --a <dir> --b <dir> [--tiers <list>] [--views <list>] [--layout row|column]
                                  [--reference] [--backend webgpu|webgl2] [--out <dir>]

  reference   the reference photograph beside the round's photo view. Always written under
              test-results/look/boards/ (default: that folder itself).
  compare     round A beside round B for every tier and view both have.
              Default output: test-results/look/boards/<a>-vs-<b>/.
              --layout column stacks the two instead (larger on a narrow screen).
              --reference adds the reference photograph to the photo board; the output must
              then stay under test-results/look/boards/.
`;

const inside = (dir, parent) => {
  const relative = path.relative(parent, dir);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function readMetrics(dir, backend) {
  try {
    return JSON.parse(readFileSync(path.join(dir, metricsFileName(backend)), 'utf8'));
  } catch {
    return null;
  }
}

/** "575 draws · 15.3 M triangles" for a capture, when the round's metrics.json has it. */
function captureNote(metrics, tier, view) {
  const record = metrics?.tiers?.[tier]?.views?.[view];
  if (record === undefined || record === null || typeof record.drawCalls !== 'number') return '';
  return `${record.drawCalls} draws · ${(record.triangles / 1e6).toFixed(1)} M triangles`;
}

/** "luma 95 (top third 101) · clipped 0.0 % · saturation 0.38": the key of a picture in numbers. */
function keyNote(stats) {
  return `luma ${stats.mean.toFixed(0)} (top third ${stats.thirds[0].toFixed(0)}) · clipped ${(stats.clipped * 100).toFixed(1)} % · saturation ${stats.saturation.toFixed(2)}`;
}

/**
 * Renders the cells (image file plus caption) into one PNG and returns the image statistics of
 * every cell. The page and its images are served from memory through request interception, so
 * nothing is written but the board itself.
 */
async function renderBoard(browser, cells, layout, outFile) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    const column = layout === 'column';
    const figures = cells
      .map((cell, i) => `<figure><figcaption>${escapeHtml(cell.title)}<small id="n${i}">${escapeHtml(cell.note ?? '')}</small></figcaption><img id="i${i}" src="/image/${i}"></figure>`)
      .join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; background: #15181a; }
      #board { display: inline-flex; flex-direction: ${column ? 'column' : 'row'}; gap: 14px; padding: 14px; background: #15181a; align-items: flex-start; }
      figure { margin: 0; display: flex; flex-direction: column; gap: 8px; }
      figcaption { font: 600 19px/1.3 -apple-system, 'Helvetica Neue', Arial, sans-serif; color: #ecebe4; white-space: nowrap; }
      figcaption small { font-weight: 400; color: #9da39c; margin-left: 12px; }
      img { display: block; }
    </style></head><body><div id="board">${figures}</div></body></html>`;

    await page.route('http://look.board/**', (route) => {
      const url = new URL(route.request().url());
      const match = /^\/image\/(\d+)$/.exec(url.pathname);
      if (match !== null) {
        const cell = cells[Number(match[1])];
        if (cell === undefined) return route.fulfill({ status: 404, body: 'no such image' });
        return route.fulfill({ status: 200, contentType: cell.file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg', body: readFileSync(cell.file) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });
    await page.goto('http://look.board/', { waitUntil: 'load' });

    // same height in a row, same width in a column: the largest native size wins, smaller images are scaled up
    await page.evaluate(async (isColumn) => {
      const images = [...document.querySelectorAll('img')];
      await Promise.all(images.map((image) => image.decode()));
      if (isColumn) {
        const width = Math.max(...images.map((image) => image.naturalWidth));
        for (const image of images) {
          image.style.width = `${width}px`;
          image.style.height = 'auto';
        }
      } else {
        const height = Math.max(...images.map((image) => image.naturalHeight));
        for (const image of images) {
          image.style.height = `${height}px`;
          image.style.width = 'auto';
        }
      }
    }, column);

    // the same statistics for every cell, whatever its file format: the browser decodes and
    // shrinks each picture to 256 px across, Node measures the pixels
    const stats = [];
    for (let i = 0; i < cells.length; i++) {
      const small = await page.evaluate((id) => {
        const image = document.getElementById(id);
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = Math.max(1, Math.round((256 * image.naturalHeight) / image.naturalWidth));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return { width: canvas.width, height: canvas.height, data: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data) };
      }, `i${i}`);
      stats.push(imageStats(small.data, small.width, small.height));
    }
    await page.evaluate(
      (notes) => notes.forEach((note, i) => (document.getElementById(`n${i}`).textContent = note)),
      cells.map((cell, i) => [cell.note, keyNote(stats[i])].filter((part) => part).join(' · ')),
    );

    const board = page.locator('#board');
    const box = await board.boundingBox();
    if (box === null) throw new Error('the board did not lay out');
    await page.setViewportSize({ width: Math.ceil(box.width), height: Math.ceil(box.height) });
    mkdirSync(path.dirname(outFile), { recursive: true });
    await board.screenshot({ path: outFile, type: 'png' });
    return stats;
  } finally {
    await context.close();
  }
}

function roundName(dir) {
  return path.basename(path.resolve(dir));
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0];
  if (mode === undefined || mode === '--help' || mode === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (mode !== 'reference' && mode !== 'compare') throw new Error(`unknown mode "${mode}" (expected reference or compare)\n\n${USAGE}`);
  const args = parseArgs(argv.slice(1), { values: ['round', 'a', 'b', 'tiers', 'views', 'out', 'layout', 'backend'], flags: ['reference', 'help'] });
  if (args.flags.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.positional.length > 0) throw new Error(`unexpected argument "${args.positional[0]}"`);
  const backends = parseList(args.values.backend ?? 'webgpu', BACKENDS, 'backend');
  if (backends.length !== 1) throw new Error('--backend takes exactly one of webgpu, webgl2');
  const backend = backends[0];
  const layout = (args.values.layout ?? 'row').trim().toLowerCase();
  if (layout !== 'row' && layout !== 'column') throw new Error('--layout must be row or column');
  const tiers = parseList(args.values.tiers ?? (mode === 'reference' ? 'high,medium' : 'all'), TIER_NAMES, 'tier');

  /** jobs: { out, cells: [{ file, title, note }], layout } */
  const jobs = [];
  let usesReference = false;
  let outDir;

  if (mode === 'reference') {
    if (args.values.round === undefined) throw new Error('reference needs --round <dir>');
    const round = path.resolve(ROOT, args.values.round);
    outDir = path.resolve(ROOT, args.values.out ?? REFERENCE_BOARDS);
    usesReference = true;
    const metrics = readMetrics(round, backend);
    for (const tier of tiers) {
      const file = path.join(round, captureFileName(tier, 'photo', backend));
      if (!existsSync(file)) continue;
      jobs.push({
        out: path.join(outDir, `${roundName(round)}-${tier}-photo-vs-reference${backend === 'webgl2' ? '-webgl2' : ''}.png`),
        layout: 'row',
        cells: [
          { file: REFERENCE_PHOTO, title: 'reference photograph', note: 'the art target' },
          { file, title: `${roundName(round)} · ${tier} · photo`, note: captureNote(metrics, tier, 'photo') },
        ],
      });
    }
    if (jobs.length === 0) throw new Error(`no photo capture for ${tiers.join(', ')} in ${path.relative(ROOT, round)} (run capture.mjs with the photo view first)`);
  } else {
    if (args.values.a === undefined || args.values.b === undefined) throw new Error('compare needs --a <dir> and --b <dir>');
    const a = path.resolve(ROOT, args.values.a);
    const b = path.resolve(ROOT, args.values.b);
    outDir = path.resolve(ROOT, args.values.out ?? path.join(REFERENCE_BOARDS, `${roundName(a)}-vs-${roundName(b)}`));
    usesReference = args.flags.reference === true;
    const views = parseList(args.values.views ?? 'all', VIEW_NAMES, 'view');
    const metricsA = readMetrics(a, backend);
    const metricsB = readMetrics(b, backend);
    for (const tier of tiers) {
      for (const view of views) {
        const name = captureFileName(tier, view, backend);
        const fileA = path.join(a, name);
        const fileB = path.join(b, name);
        if (!existsSync(fileA) || !existsSync(fileB)) continue;
        const cells = [
          { file: fileA, title: `${roundName(a)} · ${tier} · ${view}`, note: captureNote(metricsA, tier, view) },
          { file: fileB, title: `${roundName(b)} · ${tier} · ${view}`, note: captureNote(metricsB, tier, view) },
        ];
        const withReference = usesReference && view === 'photo';
        if (withReference) cells.unshift({ file: REFERENCE_PHOTO, title: 'reference photograph', note: 'the art target' });
        jobs.push({ out: path.join(outDir, name), layout: withReference ? 'row' : layout, cells });
      }
    }
    if (jobs.length === 0) throw new Error(`the two rounds share no capture for the tiers and views asked for (${path.relative(ROOT, a)}, ${path.relative(ROOT, b)})`);
  }

  if (usesReference) {
    if (!inside(outDir, REFERENCE_BOARDS)) {
      throw new Error(`a board with the reference photograph may only be written under ${path.relative(ROOT, REFERENCE_BOARDS)}/ (it must never reach docs/ or public/); got ${path.relative(ROOT, outDir)}`);
    }
    if (!existsSync(REFERENCE_PHOTO)) throw new Error(`the reference photograph is missing: ${path.relative(ROOT, REFERENCE_PHOTO)}`);
  }

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const summary = {};
  try {
    for (const job of jobs) {
      const stats = await renderBoard(browser, job.cells, job.layout, job.out);
      summary[path.basename(job.out)] = job.cells.map((cell, i) => ({ picture: cell.title, ...stats[i] }));
      console.log(path.relative(ROOT, job.out));
      job.cells.forEach((cell, i) => console.log(`    ${cell.title.padEnd(30)} ${keyNote(stats[i])}`));
    }
  } finally {
    await browser.close();
  }
  // the numbers behind the captions (sRGB luma 0..255, shares 0..1), merged with earlier boards in this folder
  const summaryFile = path.join(outDir, 'boards.json');
  let previous = {};
  try {
    previous = JSON.parse(readFileSync(summaryFile, 'utf8'));
  } catch {
    // first board in this folder
  }
  writeFileSync(summaryFile, `${JSON.stringify({ ...previous, ...summary }, null, 2)}\n`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`[look] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
