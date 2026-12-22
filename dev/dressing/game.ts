/**
 * The roadside kit in the game's own world: the real road, terrain and forest (world lane), under
 * the real render pipeline (render lane: cascaded shadows, ambient occlusion, temporal
 * anti-aliasing, fog, sun shafts), with a free camera at the three places the game's cameras
 * stand. A dev page for looking at the kit where it will live — it changes nothing in the game
 * and is not part of it. Everything is used through the other lanes' public entries.
 *
 * Query: ?view=photo|chase|fpv|roadside   &d=<road distance>   (the stations default to things the plan placed)
 *        ?view=sign|chevron|drift|branch|post|rail|wall  &n=<index>   (aimed at the n-th such item of the plan)
 *        ?cam=d,lateral,height&look=d,lateral,height&fov=deg   (road coordinates; overrides the view)
 *        ?tier=low|medium|high|ultra  ?renderer=webgl2  ?shot (hide the HUD)
 *        ?rules=forest|mountain|open  (the plan's scene; default forest)
 *        ?worldsigns=1  (keep the world's own signs and posts; by default they are hidden, since the kit places them)
 *        ?pipeline=plain  (a plain renderer instead of the game's pipeline; also the fallback when that will not start)
 *        ?kit=0  (the world without the kit)   ?kit=hidden  (built but not drawn: the same view, before and after)   ?car=0
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { AgXToneMapping, Color, FogExp2, PerspectiveCamera, Raycaster, Scene, Vector3, WebGPURenderer } from 'three/webgpu';
import type { AssetLoader, PhysicsContext, QualityTierName } from '../../src/app/types';
import { PHYSICS_DT } from '../../src/app/types';
import { PHOTO_VIEW, SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { buildDressing, DEFAULT_ASSET_BASE, type DressingHandle, type DressingScene } from '../../src/dressing';
import { buildWorld, createAssetLoader } from '../../src/world';
import { buildLighting } from './scene';

const params = new URLSearchParams(location.search);
const tier = (params.get('tier') ?? 'high') as QualityTierName;
const hud = document.getElementById('hud')!;
if (params.has('shot')) document.body.classList.add('shot');

declare global {
  interface Window { __dressingGame?: Record<string, unknown> }
}
const state: Record<string, unknown> = { ready: false, errors: [] as string[] };
window.__dressingGame = state;
const fail = (e: unknown): void => { (state.errors as string[]).push(String(e instanceof Error ? e.stack ?? e.message : e)); hud.textContent = `error: ${String(e)}`; console.error(e); };
addEventListener('error', (e) => fail(e.error ?? e.message));
addEventListener('unhandledrejection', (e) => fail(e.reason));

const triple = (key: string): [number, number, number] | null => {
  const v = params.get(key)?.split(',').map(Number);
  return v && v.length === 3 && v.every(Number.isFinite) ? (v as [number, number, number]) : null;
};

/** What the page needs of a renderer: the game's render context, or a plain one standing in for it. */
interface Stage {
  readonly pipeline: 'game' | 'plain';
  readonly scene: Scene;
  readonly backend: string;
  readonly tier: string;
  setCamera(camera: PerspectiveCamera): void;
  setFocus(p: Vector3): void;
  resize(w: number, h: number, dpr: number): void;
  precompile(): Promise<void>;
  render(dt: number): void;
  stats(): { drawCalls: number; triangles: number; gpuMs?: number | null; renderScale?: number };
}

/** The game's own pipeline (render lane), through its public entry. */
async function gameStage(canvas: HTMLCanvasElement, forceWebGL: boolean, assets: AssetLoader): Promise<Stage> {
  const { createRenderContext } = await import('../../src/render');
  const render = await createRenderContext(canvas, { forceWebGL, tier, scene: SCENE_AUTUMN, assets });
  return {
    pipeline: 'game', scene: render.scene, backend: render.backend, tier: render.tier,
    setCamera: (c) => render.setCamera(c), setFocus: (p) => render.setFocus(p), resize: (w, h, dpr) => render.resize(w, h, dpr),
    precompile: () => render.precompile(), render: (dt) => render.render(dt), stats: () => render.stats(),
  };
}

/**
 * A plain renderer with the scene's sun, a sky and its fog: the same world and the same kit
 * without the game's post chain. For when the render lane is mid-change and will not start, and
 * for telling a fault of the kit's from one of the pipeline's (?pipeline=plain).
 */
async function plainStage(canvas: HTMLCanvasElement, forceWebGL: boolean): Promise<Stage> {
  const renderer = new WebGPURenderer({ canvas, antialias: true, powerPreference: 'high-performance', forceWebGL });
  await renderer.init();
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = Number(params.get('exposure') ?? 0.6);
  renderer.shadowMap.enabled = true;
  const scene = new Scene();
  const lighting = buildLighting(scene, SCENE_AUTUMN.sun.azimuthDeg, SCENE_AUTUMN.sun.elevationDeg, 4096);
  scene.fog = new FogExp2(new Color(SCENE_AUTUMN.fog.color), SCENE_AUTUMN.fog.density * 0.45);
  let camera: PerspectiveCamera | null = null;
  const focus = new Vector3();
  const info = (): { drawCalls: number; triangles: number } => {
    const r = renderer.info.render as unknown as { drawCalls?: number; calls?: number; triangles: number };
    return { drawCalls: r.drawCalls ?? r.calls ?? 0, triangles: r.triangles };
  };
  return {
    pipeline: 'plain', scene, backend: (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2', tier,
    setCamera: (c) => { camera = c; }, setFocus: (p) => { focus.copy(p); },
    resize: (w, h, dpr) => { renderer.setPixelRatio(dpr); renderer.setSize(w, h); },
    precompile: async () => { if (camera) await renderer.compileAsync(scene, camera); },
    render: () => { if (!camera) return; lighting.focus(focus, 70); renderer.render(scene, camera); },
    stats: info,
  };
}

async function main(): Promise<void> {
  let canvas = document.getElementById('view') as HTMLCanvasElement;
  const assets = createAssetLoader(`${import.meta.env.BASE_URL}assets/manifest.json`);
  // the kit's textures through a loader of the game's own kind, made on the kit's manifest
  const kitAssets = createAssetLoader(`${DEFAULT_ASSET_BASE}manifest.json`);
  await RAPIER.init();
  const rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  rapierWorld.timestep = PHYSICS_DT;
  const physics: PhysicsContext = { RAPIER, world: rapierWorld, step: () => rapierWorld.step() };

  const forceWebGL = params.get('renderer') === 'webgl2';
  let render: Stage;
  if (params.get('pipeline') === 'plain') {
    render = await plainStage(canvas, forceWebGL);
  } else {
    try {
      render = await gameStage(canvas, forceWebGL, assets);
    } catch (err) {
      // the render lane would not start (it is another team's, and may be mid-change): say so and
      // carry on with the plain renderer on a fresh canvas, so the kit can still be seen in the world
      state.pipelineError = String(err instanceof Error ? err.message : err);
      console.warn(`[dressing/game] the game's render context failed to start; using the plain renderer instead: ${state.pipelineError as string}`);
      const fresh = document.createElement('canvas');
      fresh.id = 'view';
      canvas.replaceWith(fresh);
      canvas = fresh;
      render = await plainStage(canvas, forceWebGL);
    }
  }
  render.resize(innerWidth, innerHeight, 1);
  state.backend = render.backend;
  state.pipeline = render.pipeline;
  const t0 = performance.now();
  const world = await buildWorld({ scene: render.scene, physics, sceneData: SCENE_AUTUMN, assets, tier });
  state.worldMs = Math.round(performance.now() - t0);
  const road = world.road;

  let dressing: DressingHandle | null = null;
  if (params.get('kit') !== '0') {
    const t1 = performance.now();
    dressing = await buildDressing({
      scene: render.scene, road, physics, tier, seed: SCENE_AUTUMN.forest.seed,
      ground: (x, z) => world.heightAt(x, z),
      assets: kitAssets,
      planOptions: { scene: (params.get('rules') ?? 'forest') as DressingScene, shoulderWidth: SCENE_AUTUMN.road.shoulderWidth },
    });
    state.kitMs = Math.round(performance.now() - t1);
    // the kit places the signs and the posts: the world's own stand down
    if (!params.has('worldsigns')) {
      const own = render.scene.getObjectByName('world/signs');
      if (own) own.visible = false;
      state.worldSignsHidden = own !== undefined;
    }
  }
  const plan = dressing?.plan;
  state.dressing = dressing;

  // ---- where to stand: road coordinates
  const at = (d: number, lateral: number, height: number): Vector3 => {
    const s = road.sample(d);
    return new Vector3(s.position.x + s.right.x * lateral, s.position.y + height, s.position.z + s.right.z * lateral);
  };
  const sign = plan?.signs.find((p) => p.plates.some((pl) => pl.kind === 'curve' || pl.kind === 'doubleBend') && p.side === 1);
  const d0 = Number(params.get('d') ?? (sign ? sign.distance - 22 : SCENE_AUTUMN.road.spawnDistance));
  const lane = SCENE_AUTUMN.road.laneWidth / 2;
  interface View { cam: [number, number, number]; look: [number, number, number]; fov: number }
  const views: Record<string, View> = {
    // the framing of the owner's reference photograph
    photo: (() => {
      const yaw = (PHOTO_VIEW.yawOffsetDeg * Math.PI) / 180, pitch = (PHOTO_VIEW.pitchDeg * Math.PI) / 180;
      return { cam: [PHOTO_VIEW.distance, PHOTO_VIEW.lateral, PHOTO_VIEW.height], look: [PHOTO_VIEW.distance + 30 * Math.cos(yaw), PHOTO_VIEW.lateral - 30 * Math.sin(yaw), PHOTO_VIEW.height + 30 * Math.tan(pitch)], fov: PHOTO_VIEW.fovDeg };
    })(),
    // behind and above the car, as the chase camera
    chase: { cam: [d0 - 6.5, lane, 2.1], look: [d0 + 14, lane, 0.9], fov: 60 },
    // the driver's eye
    fpv: { cam: [d0, lane - 0.36, 1.12], look: [d0 + 30, lane - 0.2, 0.9], fov: 70 },
    // a tripod on the clear strip beside the road
    roadside: { cam: [d0 + 16, road.halfWidth + 1.5, 1.4], look: [d0 - 6, lane * 0.4, 0.7], fov: 42 },
  };
  // views aimed at things the plan placed (the n-th of its kind; default the most telling one)
  if (plan) {
    const nth = Number(params.get('n') ?? -1);
    const pick = <T,>(list: readonly T[], best: (a: T, b: T) => number): T | undefined => (nth >= 0 ? list[nth % Math.max(1, list.length)] : [...list].sort(best)[0]);
    // an item's `offset` is metres from the centre line on its `side`
    // (by default one on the right: the camera then looks up the road, as a driver does)
    const warning = pick(plan.signs.filter((p) => p.plates.some((pl) => pl.kind === 'curve' || pl.kind === 'doubleBend')), (a, b) => (b.side - a.side) || (a.distance - b.distance));
    // a post on the right faces traffic coming up the road; one on the left faces those coming down it
    if (warning) views.sign = { cam: [warning.distance - warning.side * 9.5, warning.side * (warning.offset - 3.1), 1.45], look: [warning.distance, warning.side * warning.offset, 1.75], fov: 38 };
    const chevron = pick(plan.signs.filter((p) => p.plates.some((pl) => pl.kind === 'chevron')), (a, b) => a.distance - b.distance);
    if (chevron) views.chevron = { cam: [chevron.distance - chevron.side * 16, -chevron.side * lane, 1.3], look: [chevron.distance, chevron.side * chevron.offset, 1.1], fov: 40 };
    const drift = pick(plan.clutter.leafDrifts, (a, b) => b.length * b.width - a.length * a.width);
    if (drift) views.drift = { cam: [drift.distance - 3.4, drift.side * (drift.offset - 1.9), 0.75], look: [drift.distance + 0.4, drift.side * drift.offset, 0.03], fov: 46 };
    const branch = pick(plan.clutter.branches, (a, b) => b.length - a.length);
    if (branch) views.branch = { cam: [branch.distance - 2.6, branch.side * (branch.offset - 1.7), 0.7], look: [branch.distance, branch.side * branch.offset, 0.06], fov: 46 };
    const rail = pick(plan.guardrails, (a, b) => (b.to - b.from) - (a.to - a.from));
    if (rail) views.rail = { cam: [rail.from + 14, rail.side * (rail.offset - 2.2), 1.15], look: [rail.from + 30, rail.side * rail.offset, 0.6], fov: 50 };
    const wall = pick(plan.walls, (a, b) => (b.to - b.from) - (a.to - a.from));
    if (wall) views.wall = { cam: [wall.from + 4, wall.side * (wall.offset - 2.6), 1.2], look: [wall.from + 16, wall.side * wall.offset, 0.5], fov: 48 };
    const marker = pick(plan.delineators, (a, b) => a.distance - b.distance);
    if (marker) views.post = { cam: [marker.distance - 3.2, marker.side * (marker.offset - 1.8), 0.95], look: [marker.distance, marker.side * marker.offset, 0.6], fov: 40 };
    state.views = Object.keys(views);
  }
  const view = views[params.get('view') ?? 'chase'] ?? views.chase!;
  const camPos = triple('cam') ?? view.cam, lookPos = triple('look') ?? view.look;
  const camera = new PerspectiveCamera(Number(params.get('fov') ?? view.fov), innerWidth / innerHeight, 0.1, 4000);
  camera.position.copy(at(...camPos));
  camera.lookAt(at(...lookPos));
  camera.updateMatrixWorld();
  render.setCamera(camera);
  const focus = at(d0, lane, 0.5);
  render.setFocus(focus);

  // the car, standing in its lane (no driving here)
  if (params.get('car') !== '0') {
    try {
      const { createCar } = await import('../../src/car');
      const car = await createCar({ scene: render.scene, physics, road, assets, spawnDistance: road.wrap(d0) });
      car.syncVisual(1);
      state.car = true;
    } catch (err) {
      state.car = `not shown: ${String(err)}`;
    }
  }

  // ?kit=hidden : the kit is built (so the plan's views work) but not drawn — for a before/after pair
  if (dressing && params.get('kit') === 'hidden') dressing.root.visible = false;
  world.update(0, camera.position);
  dressing?.update(camera.position);
  // every pipeline, the kit's hidden meshes included, behind the "loading screen"
  const restore = dressing?.revealForCompile();
  await render.precompile();
  restore?.();
  world.update(0, camera.position);
  dressing?.update(camera.position);

  addEventListener('resize', () => { render.resize(innerWidth, innerHeight, 1); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });
  let frames = 0, last = performance.now();
  const worst: number[] = [];
  const frame = (): void => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    world.update(dt, camera.position);
    dressing?.update(camera.position);
    render.setFocus(focus);
    render.render(dt);
    frames++;
    if (frames > 30) worst.push(dt * 1000);
    state.frames = frames;
    if (frames % 20 === 0) {
      const r = render.stats();
      const k = dressing?.stats();
      hud.textContent = `${render.backend} · ${render.tier} · ${render.pipeline} pipeline\ndraw ${r.drawCalls}  tris ${(r.triangles / 1e6).toFixed(2)}M  gpu ${r.gpuMs?.toFixed(1) ?? 'n/a'} ms\nkit: ${k ? `${k.visibleMeshes}/${k.meshes} meshes, ${(k.visibleTriangles / 1000).toFixed(0)}k/${(k.triangles / 1000).toFixed(0)}k tris, ${k.colliders} colliders` : 'off'}`;
      state.render = r;
      state.kit = k ?? null;
      state.frameMs = worst.length ? { mean: +(worst.reduce((a, b) => a + b, 0) / worst.length).toFixed(2), max: +Math.max(...worst).toFixed(1), n: worst.length } : null;
    }
    // temporal anti-aliasing and the shafts settle over a second or so
    if (frames === 90) state.ready = true;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  /**
   * What the kit costs in this pipeline: the renderer's own counters (they include the shadow
   * cascades and every post pass) averaged over `frames` with the kit shown, then hidden.
   */
  state.cost = async (frames = 40): Promise<unknown> => {
    if (!dressing) return null;
    const run = async (on: boolean): Promise<{ drawCalls: number; triangles: number; gpuMs: number | null; frameMs: number }> => {
      dressing!.root.visible = on;
      const wait = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
      for (let i = 0; i < 12; i++) await wait();
      let dc = 0, tri = 0, gpu = 0, gpuN = 0;
      const t = performance.now();
      for (let i = 0; i < frames; i++) {
        await wait();
        const r = render.stats();
        dc += r.drawCalls; tri += r.triangles;
        if (r.gpuMs != null) { gpu += r.gpuMs; gpuN++; }
      }
      return { drawCalls: Math.round(dc / frames), triangles: Math.round(tri / frames), gpuMs: gpuN ? +(gpu / gpuN).toFixed(2) : null, frameMs: +((performance.now() - t) / frames).toFixed(2) };
    };
    const withKit = await run(true), without = await run(false), again = await run(true);
    dressing.root.visible = true;
    return { withKit, without, again, delta: { drawCalls: Math.round((withKit.drawCalls + again.drawCalls) / 2 - without.drawCalls), triangles: Math.round((withKit.triangles + again.triangles) / 2 - without.triangles) }, kit: dressing.stats() };
  };
  /**
   * How far what is drawn stands above (+) or below (−) the height the world reports, at a road
   * station and a signed lateral offset: the kit sets its clutter on `ground(x, z)`, so a drawn
   * surface that rides above it buries the clutter. Returns the hit meshes' names too.
   */
  state.groundProbe = (d: number, lateral: number): unknown => {
    const p = at(d, lateral, 0);
    const want = world.heightAt(p.x, p.z);
    const ray = new Raycaster(new Vector3(p.x, want + 30, p.z), new Vector3(0, -1, 0), 0, 60);
    const hits = ray.intersectObject(world.root, true).slice(0, 12);
    return { d, lateral, heightAt: +want.toFixed(4), hits: hits.map((h) => ({ name: h.object.name || h.object.parent?.name || h.object.type, above: +(h.point.y - want).toFixed(4) })) };
  };
  state.plan = plan ? {
    scene: plan.scene, guardrailM: plan.guardrails.reduce((a, g) => a + (g.to - g.from), 0), signs: plan.signs.length, delineators: plan.delineators.length,
    leafDrifts: plan.clutter.leafDrifts.length, branches: plan.clutter.branches.length, tufts: plan.clutter.grassTufts.length, walls: plan.walls.length,
    signAt: plan.signs.map((p) => Math.round(p.distance)),
  } : null;
}

main().catch(fail);
