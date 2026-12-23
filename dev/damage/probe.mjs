#!/usr/bin/env node
/**
 * What the damage costs to draw: a heavy front crash in the real game, then render bursts (frames
 * back to back, timed until the GPU is done) from a close camera with each part of the damage on
 * or off in turn. Port 5210 by default; a test-mode bundle in test-results/damage/dist-r4.
 */
import { chromium } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { CHROME_ARGS } from '../look/lib.ts';
import { look, startServer, waitFrames } from '../cargame/capture.mjs';
const port = Number(process.argv[2] ?? 5210);
const out = process.argv[3] ?? 'test-results/damage/probe';
const tier = process.argv[4] ?? 'medium';
mkdirSync(out, { recursive: true });
const server = await startServer({ dev: false, dist: 'test-results/damage/dist-r4', port });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
const result = {};
try {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 300)); });
  await page.goto(`${server.url}/?car=m4&scene=lake&tier=${tier}&hud=0&d=640&traffic=0&mood=day`);
  await page.waitForFunction(() => window.__strada?.ready === true, undefined, { timeout: 600000 });
  await Promise.race([look(page, 'streamingDone'), new Promise((r) => setTimeout(r, 120000))]);
  await waitFrames(page, 60);
  const burst = async (label) => {
    const r = await look(page, 'burst', 40, 0.8);
    const s = await look(page, 'frameStats');
    result[label] = { msPerFrame: +r.msPerFrame.toFixed(2), cpuMsPerFrame: +r.cpuMsPerFrame.toFixed(2), drawCalls: s.drawCalls, triangles: s.triangles };
    console.log(label, JSON.stringify(result[label]));
  };
  const camera = async () => {
    const f = await page.evaluate(() => { const e = window.__stradaTest.game.car.model.matrixWorld.elements; return { p: [e[12], e[13], e[14]], f: [e[0], e[1], e[2]], r: [e[8], e[9], e[10]] }; });
    const at = (a, u, r) => ({ x: f.p[0] + f.f[0] * a + f.r[0] * r, y: f.p[1] + u, z: f.p[2] + f.f[2] * a + f.r[2] * r });
    await look(page, 'setFreeCamera', { position: at(5, 1.25, -3.4), target: at(1.2, 0.55, 0), fovDeg: 40 });
  };
  // whole car, close camera
  await look(page, 'placeCar', 640, null);
  await waitFrames(page, 30);
  await look(page, 'setSimulationPaused', true);
  await camera();
  await waitFrames(page, 20);
  await burst('whole');
  await look(page, 'setSimulationPaused', false);
  // heavy crash: the damage model told directly (the same numbers a 45 km/h wall hit gave in the game)
  await page.evaluate(() => {
    const d = window.__stradaTest.game.car.damage.model;
    d.noteImpact({ zone: 'front', strength01: 0.93, localPoint: { x: 2.28, y: 0.85, z: -0.34 }, localNormal: { x: -1, y: 0, z: 0 } });
  });
  // let smoke and fire build up for 8 s of game time
  const s0 = await page.evaluate(() => window.__strada.physicsSteps);
  await page.waitForFunction((t) => window.__strada.physicsSteps >= t, s0 + 960, { timeout: 600000, polling: 200 });
  await look(page, 'setSimulationPaused', true);
  await camera();
  await waitFrames(page, 20);
  result.state = await page.evaluate(() => { const d = window.__stradaTest.game.car.damage; return { fx: d.fx.live, smoke: d.model.smoke01, fire: d.model.fire01, crack: d.model.crack }; });
  console.log(JSON.stringify(result.state));
  await page.screenshot({ path: `${out}/heavy-probe.png` });
  await burst('heavy-all');
  await page.evaluate(() => { for (const m of window.__stradaTest.game.car.damage.fx.meshes) m.visible = false; });
  await burst('heavy-no-fx');
  await page.evaluate(() => { const fx = window.__stradaTest.game.car.damage.fx.meshes; fx[1].visible = true; });
  await burst('heavy-smoke-only');
  await page.evaluate(() => { const fx = window.__stradaTest.game.car.damage.fx.meshes; fx[1].visible = false; fx[2].visible = true; });
  await burst('heavy-flames-only');
  await page.evaluate(() => { for (const m of window.__stradaTest.game.car.damage.fx.meshes) m.visible = true; const g = window.__stradaTest.game.car.model.getObjectByName('canopy_glass'); g.visible = false; });
  await burst('heavy-no-glass');
  await page.evaluate(() => { const g = window.__stradaTest.game.car.model.getObjectByName('canopy_glass'); g.visible = true; });
  await look(page, 'setSimulationPaused', false);
  await page.evaluate(() => window.__stradaTest.game.car.damage.repair());
  await waitFrames(page, 10);
  await look(page, 'setSimulationPaused', true);
  await camera();
  await waitFrames(page, 10);
  await burst('repaired');
  result.errors = errs.slice(0, 5);
} finally {
  writeFileSync(`${out}/probe.json`, JSON.stringify(result, null, 1));
  await browser.close();
  await server.stop();
}
