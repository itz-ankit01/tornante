/**
 * The lake route's own page: the real render context, the lake world, the car, the cameras and
 * the input, with the game's URL options (src/app/boot.ts) — `?renderer=webgl2`, `?tier=`,
 * `?d=<metres>`, `?camera=tpv|fpv|roadside`, `?autopilot=1`, `?hud=0` — plus
 * `?sunAz=&sunEl=` and `?wet=<0..1>`.
 *
 * It is the game's boot (src/main.ts) reduced to what a world lane needs, with what the lake
 * asks of an integrator done here: a far plane that reaches the peaks, the far-shore lights
 * handed to the render context, the sky's light taken off in the tunnel, drone cameras on.
 * It carries the same diagnostics (window.__strada) and look hooks (window.__stradaTest.look) as
 * the game, so dev/look/capture.mjs drives either.
 *
 * Keys: C camera · P autopilot · Q quality · H hud · R reset · L headlights.
 */
import '../../src/styles.css';
import { createRenderContext, FrameClock } from '../../src/render';
import { createAssetLoader } from '../../src/world';
import { CAR_ASSET_ID, createAutopilot, createCar } from '../../src/car';
import { createCameraDirector } from '../../src/camera';
import { createInput } from '../../src/input';
import { createHud } from '../../src/ui';
import { createFixedStepLoop, createFrameTimer } from '../../src/app/loop';
import { createPhysics } from '../../src/app/physics';
import { applySceneOverrides, arbitrateControls, CAMERA_FLASH, createRecoveryMonitor, createRoadTracker, describeBootError, parseBootOptions, type FrameSamples } from '../../src/app/boot';
import type { Action, FrameStats, SceneData } from '../../src/app/types';
import { SCENE_LAKE } from '../../src/config/scene-lake';
import { nextTier, QUALITY_TIERS, readStoredTier } from '../../src/config/quality';
import { buildLakeWorld, LAKE_VIEW_DISTANCE } from '../../src/route';
import { createLookHooks } from '../look/hooks';

const MANIFEST_URL = `${import.meta.env.BASE_URL}assets/manifest.json`;
const search = window.location.search;
const params = new URLSearchParams(search);
const options = parseBootOptions(search, readStoredTier());

function sceneFromUrl(): SceneData {
  const scene = applySceneOverrides(SCENE_LAKE, search);
  const wet = Number(params.get('wet'));
  return params.has('wet') && Number.isFinite(wet) ? { ...scene, wetness: Math.min(1, Math.max(0, wet)) } : scene;
}
const SCENE = sceneFromUrl();

const live = {
  ready: false, error: null as string | null, frames: 0, fps: 0, frameMs: 0, cpuMs: 0, physicsMs: 0, updateMs: 0, renderCpuMs: 0, gpuMs: null as number | null,
  renderScale: 1, drawCalls: 0, triangles: 0, speedKmh: 0, heightAboveRoad: 0, streaming: false, cuts: 0, bootMs: {} as Record<string, number>,
};
type Recorder = (frameMs: number, steps: number) => void;
const recorders = new Set<Recorder>();

async function main(): Promise<void> {
  document.title = 'Lake route · dev';
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const info = document.getElementById('route-info') as HTMLDivElement;
  const hud = createHud(document.body);
  const t0 = performance.now();
  let tMark = t0;
  const mark = (name: string): void => { const t = performance.now(); live.bootMs[name] = Math.round(t - tMark); tMark = t; };
  hud.loadingProgress(0.02, 'Starting the renderer');

  const assets = createAssetLoader(MANIFEST_URL);
  void assets.gltf(CAR_ASSET_ID).catch(() => undefined);
  const [render, physics] = await Promise.all([
    createRenderContext(canvas, { forceWebGL: options.forceWebGL, tier: options.tier, scene: SCENE, assets }),
    createPhysics(),
  ]);
  render.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
  mark('renderer');

  const world = await buildLakeWorld({
    scene: render.scene, physics, sceneData: SCENE, assets, tier: options.worldTier,
    onProgress: (f, label) => hud.loadingProgress(0.05 + 0.75 * f, label),
    createLamps: (lamps) => render.createLamps(lamps),
    skip: { dressing: params.get('kit') === '0', flora: params.get('flora') === '0' },
  });
  mark('world');

  hud.loadingProgress(0.84, 'Fetching the car');
  const road = world.road;
  const startDistance = road.wrap(options.spawnDistance ?? SCENE.road.spawnDistance);
  const car = await createCar({ scene: render.scene, physics, road, assets, spawnDistance: startDistance });
  const autopilot = createAutopilot(road);
  const clearStrip = Math.max(0.8, SCENE.forest.corridor - road.halfWidth);
  const cameras = createCameraDirector(
    { road, aspect: window.innerWidth / Math.max(1, window.innerHeight) },
    {
      initialMode: options.camera ?? 'tpv',
      far: LAKE_VIEW_DISTANCE,
      anchors: { clearance: clearStrip, tripodEdgeOffset: [Math.min(0.6, clearStrip * 0.4), Math.max(0.7, clearStrip - 0.25)] },
    },
  );
  render.setCamera(cameras.camera);
  cameras.onCut(() => { live.cuts += 1; render.resetHistory?.(); });
  const input = createInput(window);
  const loop = createFixedStepLoop();
  const tracker = createRoadTracker(road, startDistance);
  mark('car');

  car.syncVisual(1);
  const first = car.visualState();
  const firstCamera = cameras.update(first, car.cockpitAnchor, 0);
  tracker.update(first.position);
  world.update(0, firstCamera.position);
  render.setFocus(first.position);
  hud.loadingProgress(0.9, 'Warming up');
  await world.dressing?.warmup(render.diagnostics.renderer, cameras.camera).catch((error: unknown) => console.warn('[route] kit warm-up failed', error));
  await render.precompile();
  mark('compile');
  live.bootMs.total = Math.round(performance.now() - t0);
  const stats = world.stats();
  console.info(`[route] ready in ${live.bootMs.total} ms on ${render.backend} · tier ${render.tier}`, live.bootMs, stats.buildMs, stats.placement, stats.terrain);

  // ------------------------------------------------------------------ drive
  const timer = createFrameTimer();
  const clock = new FrameClock();
  const recovery = createRecoveryMonitor();
  let hudVisible = options.hud;
  let paused = false;
  let streamingStarted = false;
  let autopilotStartFrames = options.autopilot ? 180 : 0;
  hud.setVisible(hudVisible);
  info.style.display = hudVisible ? '' : 'none';

  loop.onStep((dt) => {
    const decision = arbitrateControls(input.read(), autopilot, () => car.state());
    if (decision.disengaged) hud.flash('Autopilot off');
    car.step(decision.controls, dt);
    physics.step();
  });
  const carTeleported = (distance: number): void => {
    tracker.reset(distance);
    tracker.update(car.state().position);
    recovery.reset();
    cameras.snap();
  };
  const resetCar = (message: string): void => {
    const p = car.state().position;
    const distance = Number.isFinite(p.x + p.y + p.z) ? road.closest(p).distance : tracker.distance;
    car.resetTo(distance);
    carTeleported(distance);
    hud.flash(message);
  };
  input.onAction((action: Action) => {
    switch (action) {
      case 'cycleCamera': hud.flash(CAMERA_FLASH[cameras.cycle()]); break;
      case 'toggleAutopilot':
        autopilotStartFrames = 0;
        autopilot.engaged = !autopilot.engaged;
        hud.flash(autopilot.engaged ? 'Autopilot on' : 'Autopilot off');
        break;
      case 'cycleQuality': {
        const next = nextTier(render.tier);
        paused = true;
        hud.flash(`Quality: ${QUALITY_TIERS[next].label}`);
        void render.setTier(next).catch((error: unknown) => console.error(error)).finally(() => { paused = false; timer.reset(); clock.resetTimestamp(); });
        break;
      }
      case 'toggleHud':
        hudVisible = !hudVisible;
        hud.setVisible(hudVisible);
        info.style.display = hudVisible ? '' : 'none';
        break;
      case 'resetCar': resetCar('Back on the road'); break;
      default: {
        const said = car.handleAction(action);
        if (action === 'toggleHeadlights') render.setHeadlights(car.headlights);
        if (said) hud.flash(said);
      }
    }
  });
  render.onDeviceLost((reason) => { live.error = reason; hud.deviceLost(() => location.reload()); });

  const look = createLookHooks({
    render, physics, road, car, cameras, autopilot, scene: SCENE,
    heightAt: (x, z) => world.heightAt(x, z),
    carTeleported,
    streamingDone: () => assets.streamingDone(),
    worldStats: () => world.stats(),
  });
  Object.defineProperty(window, '__stradaTest', { value: Object.freeze({ game: { render, physics, world, car, cameras, autopilot }, look, simulateDeviceLoss: () => render.diagnostics.simulateDeviceLoss() }), configurable: true });

  const onResize = (): void => {
    render.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
    cameras.setAspect(window.innerWidth / Math.max(1, window.innerHeight));
  };
  window.addEventListener('resize', onResize);
  onResize();

  const frameStats: FrameStats = { fps: 0, frameMs: 0, gpuMs: null, backend: render.backend, tier: render.tier, renderScale: 1, camera: cameras.mode, speedKmh: 0, autopilot: false, drawCalls: 0, triangles: 0 };
  let driveFrames = 0;
  let infoAt = 0;
  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    if (paused || look.holding) { timer.reset(); clock.resetTimestamp(); return; }
    const cpuStart = performance.now();
    const frameDt = timer.tick(now);
    const frameMs = clock.tick(now);
    const simPaused = look.simulationPaused;
    const alpha = simPaused ? 1 : loop.advance(frameDt);
    if (autopilotStartFrames > 0) {
      autopilotStartFrames -= 1;
      autopilot.engaged = true;
      if (autopilot.engaged) { autopilotStartFrames = 0; hud.flash('Autopilot on'); }
    }
    const tPhysics = performance.now();
    car.syncVisual(alpha);
    const state = car.visualState();
    const fix = tracker.update(state.position);
    const lost = recovery.update(state, world.heightAt(state.position.x, state.position.z), frameDt);
    if (lost !== null) resetCar('Car recovered');
    const directed = cameras.update(car.visualState(), car.cockpitAnchor, frameDt);
    const camera = look.camera ?? directed;
    world.update(frameDt, camera.position);
    // in the tunnel the sky's light does not reach the car or the road
    render.setSkyVisibility(1 - 0.92 * world.enclosureAt(road.closest(camera.position, fix.distance).distance));
    render.setFocus(look.focus ?? state.position);
    const tUpdate = performance.now();
    render.render(frameDt);
    const tRender = performance.now();

    const r = render.stats();
    frameStats.fps = clock.fps; frameStats.frameMs = clock.frameMs; frameStats.gpuMs = r.gpuMs; frameStats.tier = render.tier; frameStats.renderScale = r.renderScale;
    frameStats.camera = cameras.mode; frameStats.speedKmh = state.speedMps * 3.6; frameStats.autopilot = autopilot.engaged; frameStats.drawCalls = r.drawCalls; frameStats.triangles = r.triangles;
    hud.update(frameStats);
    driveFrames += 1;
    if (!streamingStarted && driveFrames >= 120) {
      streamingStarted = true;
      live.streaming = true;
      assets.startStreaming();
      void world.dressing?.streamLarge().catch(() => undefined);
    }
    live.frames += 1; live.fps = frameStats.fps; live.frameMs = frameStats.frameMs; live.cpuMs = performance.now() - cpuStart; live.physicsMs = tPhysics - cpuStart;
    live.updateMs = tUpdate - tPhysics; live.renderCpuMs = tRender - tUpdate; live.gpuMs = r.gpuMs; live.renderScale = r.renderScale; live.drawCalls = r.drawCalls;
    live.triangles = r.triangles; live.speedKmh = frameStats.speedKmh; live.heightAboveRoad = state.position.y - road.sample(fix.distance).position.y;
    if (!Number.isNaN(frameMs)) for (const record of [...recorders]) record(frameMs, simPaused ? 0 : loop.lastSteps);
    if (hudVisible && now - infoAt > 300) {
      infoAt = now;
      const section = world.sectionAt(fix.distance);
      const f = world.flora?.stats();
      info.textContent = `${section.name}  ·  ${fix.distance.toFixed(0)} / ${road.length.toFixed(0)} m  ·  lateral ${fix.lateral.toFixed(1)} m  ·  y ${state.position.y.toFixed(1)}\n${r.drawCalls} draws  ${(r.triangles / 1e6).toFixed(2)} M tris  ·  flora ${f ? `${f.drawn.near}/${f.drawn.mid}/${f.drawn.impostor}` : 'off'}`;
    }
  };
  hud.loadingDone();
  live.ready = true;
  requestAnimationFrame(frame);

  // the diagnostics the capture harness reads (as src/main.ts)
  Object.defineProperty(window, '__strada', {
    configurable: true,
    value: Object.freeze({
      get ready() { return live.ready; }, get error() { return live.error; }, get backend() { return render.backend; }, get tier() { return render.tier; }, worldTier: options.worldTier,
      get camera() { return cameras.mode; }, get autopilot() { return autopilot.engaged; }, get speedKmh() { return live.speedKmh; },
      get road() { return { length: road.length, halfWidth: road.halfWidth, distance: tracker.distance, lateral: tracker.lateral, travelled: tracker.travelled, maxAbsLateral: tracker.maxAbsLateral }; },
      get heightAboveRoad() { return live.heightAboveRoad; }, get frames() { return live.frames; }, get physicsSteps() { return physics.steps; }, get fps() { return live.fps; },
      get frameMs() { return live.frameMs; }, get gpuMs() { return live.gpuMs; }, get cpuMs() { return live.cpuMs; }, get physicsMs() { return live.physicsMs; }, get updateMs() { return live.updateMs; },
      get renderCpuMs() { return live.renderCpuMs; }, get renderScale() { return live.renderScale; }, get drawCalls() { return live.drawCalls; }, get triangles() { return live.triangles; },
      get streaming() { return live.streaming; }, get bootMs() { return { ...live.bootMs }; }, get cuts() { return live.cuts; },
      sample(seconds: number) {
        return new Promise<FrameSamples>((resolve) => {
          const out: FrameSamples = { frameMs: [], cpuMs: [], physicsMs: [], updateMs: [], renderCpuMs: [], gpuMs: [], renderScale: [], steps: [] };
          const end = performance.now() + Math.max(0, seconds) * 1000;
          const record: Recorder = (frameMs, steps) => {
            out.frameMs.push(frameMs); out.cpuMs.push(live.cpuMs); out.physicsMs.push(live.physicsMs); out.updateMs.push(live.updateMs); out.renderCpuMs.push(live.renderCpuMs);
            if (live.gpuMs !== null) out.gpuMs.push(live.gpuMs);
            out.renderScale.push(live.renderScale); out.steps.push(steps);
            if (performance.now() >= end) { recorders.delete(record); resolve(out); }
          };
          recorders.add(record);
        });
      },
    }),
  });
}

// window.__strada must exist before loading starts (the harness waits on it); main() replaces it when the drive begins
Object.defineProperty(window, '__strada', { configurable: true, value: { get ready() { return live.ready; }, get error() { return live.error; } } });
main().catch((error: unknown) => {
  console.error('[route] boot failed', error);
  live.error = error instanceof Error ? error.message : String(error);
  const hud = createHud(document.body);
  hud.loadingError(describeBootError(error), () => window.location.reload());
});
