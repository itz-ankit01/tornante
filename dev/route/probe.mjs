#!/usr/bin/env node
// Opens the lake route page on a running dev server and prints what the scene holds: the world's
// statistics and the triangles of every top-level object, largest first.
//   node dev/route/probe.mjs http://127.0.0.1:5185 [tier=high] [d=640] [extra=query&string]
import { chromium } from '@playwright/test';
import { CHROME_ARGS } from '../look/lib.ts';

const base = process.argv[2] ?? 'http://127.0.0.1:5185';
const query = new URLSearchParams('hud=0&tier=high');
for (const arg of process.argv.slice(3)) for (const [k, v] of new URLSearchParams(arg)) query.set(k, v);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  await page.goto(`${base}/dev/route/index.html?${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 360_000, polling: 250 });
  await page.waitForFunction(() => window.__strada.frames > 30, undefined, { timeout: 120_000 }).catch(() => undefined);
  const out = await page.evaluate(() => {
    const game = window.__stradaTest.game;
    const rows = new Map();
    const visit = (object, key, visible) => {
      const shown = visible && object.visible !== false;
      if (object.isMesh && object.geometry) {
        const g = object.geometry;
        const count = g.index ? g.index.count : (g.attributes.position?.count ?? 0);
        const instances = object.isInstancedMesh ? object.count : (g.isInstancedBufferGeometry ? (g.instanceCount === Infinity ? 1 : g.instanceCount) : 1);
        const row = rows.get(key) ?? { meshes: 0, shown: 0, triangles: 0, shownTriangles: 0 };
        row.meshes += 1;
        row.triangles += (count / 3) * instances;
        if (shown) { row.shown += 1; row.shownTriangles += (count / 3) * instances; }
        rows.set(key, row);
      }
      for (const child of object.children) visit(child, key, shown);
    };
    for (const top of game.render.scene.children) {
      if (top.name === 'route') for (const child of top.children) visit(child, `route/${(child.name || child.type).split('/')[1]?.split('-')[0] ?? child.name}`, true);
      else visit(top, top.name || top.type, true);
    }
    const stats = game.world.stats();
    return {
      error: window.__strada.error, frames: window.__strada.frames, drawCalls: window.__strada.drawCalls, triangles: window.__strada.triangles, bootMs: window.__strada.bootMs,
      objects: [...rows].map(([name, r]) => ({ name, ...r })).sort((a, b) => b.shownTriangles - a.shownTriangles).slice(0, 24),
      buildMs: stats.buildMs, road: stats.road, terrain: stats.terrain, placement: stats.placement, flora: stats.flora, lamps: stats.lamps,
      dressing: stats.dressing ? { triangles: stats.dressing.triangles, visibleTriangles: stats.dressing.visibleTriangles, meshes: stats.dressing.meshes, visibleMeshes: stats.dressing.visibleMeshes, counts: stats.dressing.counts, buildMs: stats.dressing.buildMs } : null,
      species: game.world.flora ? game.world.flora.species.map((s) => `${s.id}:${s.kind}:${s.triangles}`) : [],
    };
  });
  console.log(JSON.stringify(out, null, 1));
  if (errors.length > 0) console.log('console:', errors.slice(0, 12).join('\n  '));
} finally {
  await browser.close();
}
