/**
 * The look-harness hooks (window.__stradaTest.look, dev/look/hooks.ts) in the real game, per
 * project (WebGPU, forced WebGL2): the facts dev/look/capture.mjs builds on.
 *   - place the car at a road distance and lateral offset, at rest, facing along the road;
 *   - pause the simulation while rendering continues;
 *   - a free camera overrides the camera director until cleared;
 *   - frame statistics per render pass add up to the frame totals;
 *   - the burst benchmark runs with the render scale locked and releases it again;
 *   - every camera cut (mode switch, new roadside shot, free camera) calls render.resetHistory.
 */
import { expect, type Page, test } from '@playwright/test';
import { bootGame, diagnostics, expectedBackend, gameUrl, waitFrames, watchConsole } from './helpers';

const DEG = Math.PI / 180;

/** unit forward axis (+X of the car frame) of a rotation */
function forwardOf(q: { x: number; y: number; z: number; w: number }): { x: number; y: number; z: number } {
  return { x: 1 - 2 * (q.y * q.y + q.z * q.z), y: 2 * (q.x * q.y + q.w * q.z), z: 2 * (q.x * q.z - q.w * q.y) };
}

function lookInfo(page: Page) {
  return page.evaluate(() => window.__stradaTest!.look.info());
}

test('look hooks: car placement, pause, free camera, frame statistics, burst and history resets', async ({ page }, testInfo) => {
  const log = watchConsole(page);
  await bootGame(page, gameUrl(testInfo, { tier: 'low', hud: 0 }));
  await waitFrames(page, 10);

  const info = await lookInfo(page);
  expect(info.backend).toBe(expectedBackend(testInfo));
  expect(info.tier).toBe('low');
  expect(info.road.length).toBeGreaterThan(500);
  expect(info.road.halfWidth).toBeGreaterThan(2);
  expect(info.resolution.minScale).toBeGreaterThan(0);
  expect(info.resolution.minScale).toBeLessThanOrEqual(info.resolution.maxScale);
  expect(info.photoView.fovDeg).toBeGreaterThan(10);
  expect(info.canvas.width).toBeGreaterThan(0);
  expect(info.state).toEqual({ simulationPaused: false, freeCamera: false, lockedScale: null });

  // --- the car: at rest in the right-hand lane by default, at any lateral offset on request -----
  const lane = info.road.halfWidth / 2;
  const placed = await page.evaluate(() => window.__stradaTest!.look.placeCar(600));
  expect(Math.abs(placed.distance - 600)).toBeLessThan(1);
  expect(Math.abs(placed.lateral - lane)).toBeLessThan(0.15);
  expect(Math.abs(placed.speedMps)).toBeLessThan(0.05);

  const shifted = await page.evaluate(() => window.__stradaTest!.look.placeCar(600, -1));
  expect(Math.abs(shifted.distance - 600)).toBeLessThan(1);
  expect(Math.abs(shifted.lateral + 1)).toBeLessThan(0.15);
  expect(Math.abs(shifted.speedMps)).toBeLessThan(0.05);
  await waitFrames(page, 5);
  const onRoad = await diagnostics(page);
  expect(Math.abs((onRoad.road?.distance ?? 0) - 600)).toBeLessThan(1.5);
  expect(Math.abs((onRoad.road?.lateral ?? 99) + 1)).toBeLessThan(0.25);
  expect(Math.abs(onRoad.heightAboveRoad)).toBeLessThan(0.3);
  expect(Math.abs(onRoad.speedKmh)).toBeLessThan(3);
  const facing = await page.evaluate(() => {
    const game = window.__stradaTest!.game as { car: { state(): { quaternion: { x: number; y: number; z: number; w: number } } } };
    return { quaternion: game.car.state().quaternion, tangent: window.__stradaTest!.look.roadPoint(600).tangent };
  });
  const forward = forwardOf(facing.quaternion);
  expect(forward.x * facing.tangent.x + forward.y * facing.tangent.y + forward.z * facing.tangent.z, 'the car faces along the road').toBeGreaterThan(0.99);

  // --- pause: the physics holds, frames keep coming ----------------------------------------------
  await page.evaluate(() => window.__stradaTest!.look.setSimulationPaused(true));
  await waitFrames(page, 2);
  const held = await diagnostics(page);
  await waitFrames(page, 12);
  const later = await diagnostics(page);
  expect(later.physicsSteps, 'no physics steps while paused').toBe(held.physicsSteps);
  expect(later.frames).toBeGreaterThanOrEqual(held.frames + 12);
  expect((await lookInfo(page)).state.simulationPaused).toBe(true);
  // (it stays paused for the camera, statistics and burst checks below, so the car cannot creep)

  // --- render.resetHistory is called on every cut: count the calls on a stand-in ----------------
  const counting = await page.evaluate(() => {
    const game = window.__stradaTest!.game as { render: { resetHistory?: () => void } };
    const counter = window as unknown as { __historyResets: number };
    counter.__historyResets = 0;
    const original = game.render.resetHistory?.bind(game.render);
    try {
      game.render.resetHistory = () => {
        counter.__historyResets += 1;
        original?.();
      };
    } catch {
      return false;
    }
    return game.render.resetHistory !== original;
  });
  expect(counting, 'the render context accepts a resetHistory stand-in').toBe(true);
  /** camera cuts counted by main.ts and history resets counted by the stand-in, read together */
  const counters = (): Promise<{ cuts: number; resets: number }> =>
    page.evaluate(() => ({ cuts: window.__strada?.cuts ?? 0, resets: (window as unknown as { __historyResets: number }).__historyResets }));
  const resets = async (): Promise<number> => (await counters()).resets;

  // --- free camera: position plus yaw and pitch, or a look-at target, and a field of view --------
  const pose = await page.evaluate(() => {
    const look = window.__stradaTest!.look;
    const p = look.roadPoint(620, 0);
    const next = { position: { x: p.position.x, y: p.position.y + 12, z: p.position.z }, yawDeg: 30, pitchDeg: -20, fovDeg: 47 };
    look.setFreeCamera(next);
    return next;
  });
  expect(await resets()).toBe(1);
  await waitFrames(page, 3);
  expect((await lookInfo(page)).state.freeCamera).toBe(true);
  const lens = await page.evaluate(() => window.__stradaTest!.look.renderCamera());
  expect(lens).not.toBeNull();
  expect(lens?.fovDeg).toBeCloseTo(47, 5);
  expect(lens?.position.x).toBeCloseTo(pose.position.x, 3);
  expect(lens?.position.y).toBeCloseTo(pose.position.y, 3);
  expect(lens?.position.z).toBeCloseTo(pose.position.z, 3);
  // a point 30 m along the commanded direction lands in the middle of the frame
  const ahead = {
    x: pose.position.x + 30 * Math.sin(30 * DEG) * Math.cos(-20 * DEG),
    y: pose.position.y + 30 * Math.sin(-20 * DEG),
    z: pose.position.z + 30 * Math.cos(30 * DEG) * Math.cos(-20 * DEG),
  };
  const centre = await page.evaluate((point) => window.__stradaTest!.look.project(point), ahead);
  expect(centre?.inFrame).toBe(true);
  expect(centre?.x).toBeCloseTo(0.5, 3);
  expect(centre?.y).toBeCloseTo(0.5, 3);
  expect(centre?.distance).toBeCloseTo(30, 2);

  // the look-at form: aim at the car from the same place
  const car = shifted.position;
  await page.evaluate(([position, target]) => window.__stradaTest!.look.setFreeCamera({ position, target, fovDeg: 35 }), [pose.position, { x: car.x, y: car.y + 0.5, z: car.z }] as const);
  await waitFrames(page, 3);
  const carOnScreen = await page.evaluate(() => window.__stradaTest!.look.carOnScreen());
  expect(carOnScreen?.inFrame).toBe(true);
  expect(carOnScreen?.x).toBeCloseTo(0.5, 2);
  expect(carOnScreen?.y).toBeCloseTo(0.5, 2);
  expect((await page.evaluate(() => window.__stradaTest!.look.renderCamera()))?.fovDeg).toBeCloseTo(35, 5);

  // cleared: the camera director is back (the chase camera sits a few metres behind the car)
  await page.evaluate(() => window.__stradaTest!.look.setFreeCamera(null));
  expect(await resets()).toBe(3);
  await waitFrames(page, 3);
  expect((await lookInfo(page)).state.freeCamera).toBe(false);
  const chase = await page.evaluate(() => window.__stradaTest!.look.renderCamera());
  expect(Math.hypot((chase?.position.x ?? 0) - car.x, (chase?.position.y ?? 0) - car.y, (chase?.position.z ?? 0) - car.z)).toBeLessThan(15);

  // --- frame statistics: per pass, adding up to the frame ------------------------------------------
  // the camera cut above makes the next frames redraw every shadow cascade at once
  // (render/lighting.ts refreshAll): measure a settled frame
  await waitFrames(page, 12);
  const stats = await page.evaluate(() => window.__stradaTest!.look.frameStats());
  expect(stats.drawCalls).toBeGreaterThan(20);
  expect(stats.triangles).toBeGreaterThan(10_000);
  expect(stats.bufferWidth).toBeGreaterThan(0);
  expect(info.capabilities.passStats, 'three r188 reports render calls through Info.beginRender').toBe(true);
  const passes = stats.passes ?? [];
  expect(passes.reduce((sum, p) => sum + p.drawCalls, 0)).toBe(stats.drawCalls);
  expect(Math.abs(passes.reduce((sum, p) => sum + p.triangles, 0) - stats.triangles)).toBeLessThanOrEqual(1);
  expect(passes.reduce((sum, p) => sum + p.calls, 0)).toBe(stats.renderCalls);
  // the passes add up to what the render context itself reports for a frame of this still view.
  // The far shadow cascades are refreshed in turn (render/lighting.ts staggerPhases), so frames of a
  // still view differ by a cascade's draws: compare with the reported frame that has the same
  // schedule, the closest of a few consecutive ones.
  const readings: { drawCalls: number; triangles: number }[] = [];
  for (let i = 0; i < 8; i++) {
    readings.push(await diagnostics(page));
    await waitFrames(page, 1);
  }
  const off = (r: { drawCalls: number }): number => Math.abs(stats.drawCalls - r.drawCalls) / r.drawCalls;
  const reported = readings.reduce((best, r) => (off(r) < off(best) ? r : best));
  expect(off(reported), `draw calls ${stats.drawCalls} against reported ${readings.map((r) => r.drawCalls).join(', ')}`).toBeLessThan(0.05);
  expect(Math.abs(stats.triangles - reported.triangles) / reported.triangles).toBeLessThan(0.05);
  expect(passes.some((p) => p.kind === 'scene' && p.triangles > 10_000), 'a scene pass').toBe(true);
  expect(passes.some((p) => p.kind === 'shadow' && p.drawCalls > 0), 'a shadow pass').toBe(true);
  expect(passes[passes.length - 1]?.kind, 'the post chain is the last row').toBe('post');
  expect(stats.memory?.textures ?? 0).toBeGreaterThan(0);
  testInfo.annotations.push({ type: 'passes', description: passes.map((p) => `${p.label} ${p.drawCalls} draws ${Math.round(p.triangles / 1000)}k tris`).join(' | ') });

  // --- render scale lock and burst benchmark --------------------------------------------------------
  expect(info.capabilities.lockRenderScale && info.capabilities.burst, 'the render context offers lockRenderScale and benchmark').toBe(true);
  expect(await page.evaluate(() => window.__stradaTest!.look.lockRenderScale(0.75))).toBe(true);
  await waitFrames(page, 3);
  expect((await diagnostics(page)).renderScale).toBeCloseTo(0.75, 5);
  const { burst, loopFrames } = await page.evaluate(async () => {
    const framesBefore = window.__strada?.frames ?? 0;
    const result = await window.__stradaTest!.look.burst(6, 0.5);
    return { burst: result, loopFrames: (window.__strada?.frames ?? 0) - framesBefore };
  });
  expect(burst?.frames).toBe(6);
  expect(burst?.renderScale).toBeCloseTo(0.5, 5);
  expect(burst?.msPerFrame ?? 0).toBeGreaterThan(0);
  expect(burst?.bufferWidth ?? 0).toBeGreaterThan(0);
  expect(loopFrames, 'the game loop holds during a burst').toBe(0);
  await waitFrames(page, 3); // the loop runs on, at the scale that was locked before the burst
  expect((await diagnostics(page)).renderScale).toBeCloseTo(0.75, 5);
  expect(await page.evaluate(() => window.__stradaTest!.look.lockRenderScale(null))).toBe(true);
  expect((await lookInfo(page)).state.lockedScale).toBeNull();

  // --- resume: the physics runs again -------------------------------------------------------------
  const paused = await diagnostics(page);
  expect(paused.physicsSteps, 'still no physics steps').toBe(held.physicsSteps);
  await page.evaluate(() => window.__stradaTest!.look.setSimulationPaused(false));
  await waitFrames(page, 12);
  expect((await diagnostics(page)).physicsSteps, 'the physics runs again').toBeGreaterThan(paused.physicsSteps);

  // --- cuts: a mode switch and a new roadside shot each drop the temporal history ----------------
  const before = await counters();
  await page.keyboard.press('c');
  await expect.poll(async () => (await diagnostics(page)).camera).toBe('fpv');
  await waitFrames(page, 2);
  const afterSwitch = await counters();
  expect(afterSwitch.cuts).toBeGreaterThan(before.cuts);
  expect(afterSwitch.resets - before.resets).toBe(afterSwitch.cuts - before.cuts);

  await page.evaluate(() => window.__stradaTest!.look.setCameraMode('roadside'));
  // the hook reports whether the autopilot took over (it may refuse while the car is off its wheels)
  await expect.poll(() => page.evaluate(() => window.__stradaTest!.look.setAutopilot(true)), { timeout: 10_000 }).toBe(true);
  expect(await page.evaluate(() => window.__stradaTest!.look.setAutopilot(false))).toBe(false);
  expect(await page.evaluate(() => window.__stradaTest!.look.setAutopilot(true))).toBe(true);
  await expect.poll(async () => (await diagnostics(page)).camera).toBe('roadside');
  // the mode switch is one cut; the next one is the director handing over to the following tripod
  await page.waitForFunction((target) => (window.__strada?.cuts ?? 0) >= target, afterSwitch.cuts + 2, { timeout: 120_000, polling: 100 });
  const afterShot = await counters();
  expect(afterShot.cuts - afterSwitch.cuts).toBeGreaterThanOrEqual(2);
  expect(afterShot.resets - afterSwitch.resets).toBe(afterShot.cuts - afterSwitch.cuts);

  expect(log.errors, log.errors.join('\n')).toEqual([]);
});
