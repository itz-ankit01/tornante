/**
 * Roadside kit dev page: the synthetic road (S-curves, a tight bend, a climb), a hillside terrain
 * from the same relief the plan reads, sky and a shadow-casting sun, and every element of the
 * kit. Plain WebGPURenderer (WebGL2 with ?renderer=webgl2) — not the game's render pipeline.
 *
 * Query: ?view=overview|guardrail|signs|rock|rockclose|lip|viaduct|spandrel|pier|tunnel|portal|wall|coping|retaining|kerb
 *              |clutter|heap|branch|chevrons|delineator|flare|turndown|puddle|drain|deck|bore   (some are aimed from the plan)
 *        ?cam=d,lateral,height&look=d,lateral,height&fov=deg   (road coordinates; overrides the view; &ground puts the camera's height above the terrain)
 *        ?tier=low|medium|high|ultra  ?renderer=webgl2  ?shot (hide the HUD)  ?trees=0  ?seed=n
 *        ?sun=azimuth,elevation  ?exposure=n  ?large=1 (2k textures)  ?hide=foliage,gravel (buckets)
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { AgXToneMapping, Group, PerspectiveCamera, Scene, Vector3, WebGPURenderer, type Object3D } from 'three/webgpu';
import type { PhysicsContext, QualityTierName } from '../../src/app/types';
import { buildDressing, createDressingPlan, createHillsideRelief, type DressingHandle, type DressingScene } from '../../src/dressing';
import { loadDressingTextures } from '../../src/dressing/kit';
import { buildGround, buildLighting, buildRoad, createDevTerrain, loadBorrowed } from './scene';
import { buildBackdropTrees } from './trees';
import { createDevRoad, DEV_ROAD_FEATURES } from '../../src/dressing/synthetic-road';

const params = new URLSearchParams(location.search);
const tier = (params.get('tier') ?? 'high') as QualityTierName;
const forceWebGL = params.get('renderer') === 'webgl2';
const seed = Number(params.get('seed') ?? 4242);
const hud = document.getElementById('hud')!;
if (params.has('shot')) document.body.classList.add('shot');

declare global {
  interface Window { __dressing?: Record<string, unknown> }
}
const state: Record<string, unknown> = { ready: false, errors: [] as string[] };
window.__dressing = state;
const fail = (e: unknown): void => { (state.errors as string[]).push(String(e instanceof Error ? e.stack ?? e.message : e)); hud.textContent = `error: ${String(e)}`; console.error(e); };
addEventListener('error', (e) => fail(e.error ?? e.message));
addEventListener('unhandledrejection', (e) => fail(e.reason));

/** The dev hillside: uphill to the right at first, level round the valley and the ridge, then uphill to the left. */
const smooth = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
export const devCrossSlope = (d: number): number =>
  0.62 * smooth(30, 62, d) * (1 - smooth(440, 475, d))
  - 0.6 * smooth(690, 720, d) * (1 - smooth(805, 835, d))
  - 0.24 * smooth(955, 985, d) * (1 - smooth(1075, 1100, d));

interface View {
  /** road distance, lateral, height above the road there (or above the ground when `onGround`) */
  cam: [number, number, number];
  look: [number, number, number];
  fov: number;
  /** half-size of the sun's shadow box, metres */
  extent?: number;
  /** the camera's height is measured from the terrain under it */
  onGround?: boolean;
}
const VIEWS: Record<string, View> = {
  overview: { cam: [228, -52, 30], look: [318, 2, 0], fov: 42, extent: 150 },
  guardrail: { cam: [698, 1.7, 0.95], look: [722, 4.3, 0.55], fov: 38, extent: 60 },
  railside: { cam: [259, -1.9, 1.0], look: [300, -4.4, 0.55], fov: 40, extent: 70 },
  signs: { cam: [303, 1.3, 1.3], look: [326, 3.6, 1.7], fov: 40, extent: 80 },
  rock: { cam: [146, -1.2, 1.6], look: [182, 7, 3.4], fov: 52, extent: 80 },
  rockclose: { cam: [168, 1.5, 1.5], look: [180, 7, 2.6], fov: 55, extent: 50 },
  lip: { cam: [200, -2, 5.5], look: [215, 7, 6.5], fov: 50, extent: 60 },
  viaduct: { cam: [572, -56, 2.4], look: [626, 0, -7], fov: 54, extent: 170, onGround: true },
  spandrel: { cam: [590, -16, -3], look: [612, -4.3, -2.5], fov: 45, extent: 120 },
  pier: { cam: [603, -15, 1.7], look: [617, -3.6, -8.5], fov: 58, extent: 120, onGround: true },
  tunnel: { cam: [816, 1.6, 1.4], look: [860, 0, 2.8], fov: 50, extent: 70 },
  portal: { cam: [841, 1.5, 1.5], look: [858, -0.4, 3.3], fov: 64, extent: 50 },
  chevrons: { cam: [372, 1.6, 1.25], look: [425, -2, 1.2], fov: 50, extent: 90 },
  kerb: { cam: [118, 1.9, 0.75], look: [127, 5.2, 0.15], fov: 45, extent: 30 },
  retaining: { cam: [1000, 1.0, 1.5], look: [1030, -6, 1.4], fov: 50, extent: 70 },
  wall: { cam: [1156, 0.5, 1.3], look: [1178, -6.2, 0.6], fov: 46, extent: 60 },
  // these three are re-aimed at what the plan actually placed (below); the numbers are the fallback
  clutter: { cam: [351.5, 1.7, 0.6], look: [356.3, 4.0, 0.1], fov: 42, extent: 20 },
  branch: { cam: [1167.6, 3.4, 0.55], look: [1171, 5.8, 0.12], fov: 40, extent: 20 },
  delineator: { cam: [311.2, 1.9, 0.85], look: [315, 3.95, 0.6], fov: 32, extent: 25 },
};

const triple0 = (key: string): [number, number, number] | null => {
  const v = params.get(key)?.split(',').map(Number);
  return v && v.length === 3 && v.every(Number.isFinite) ? (v as [number, number, number]) : null;
};

async function main(): Promise<void> {
  const renderer = new WebGPURenderer({ antialias: params.get('aa') !== '0', powerPreference: 'high-performance', forceWebGL });
  await renderer.init();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = Number(params.get('exposure') ?? 0.6);
  renderer.shadowMap.enabled = true;
  document.body.appendChild(renderer.domElement);
  const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';
  state.backend = backend;

  const scene = new Scene();
  const road = createDevRoad();
  const { viaduct, tunnel } = DEV_ROAD_FEATURES;
  const valleys = [{ ...viaduct, depth: 23 }], ridges = [{ ...tunnel, cover: 13 }];
  const relief = createHillsideRelief(road, seed, { crossSlope: devCrossSlope, valleys, ridges });
  const terrain = createDevTerrain(road, relief, { seed, valleys, ridges });
  // the dev road is a mountain road: the fullest set of rules (?scene=forest shows the quiet one)
  const sceneRules = (params.get('scene') ?? 'mountain') as DressingScene;
  const plan = createDressingPlan(road, seed, { scene: sceneRules, relief, viaducts: [viaduct], tunnels: [tunnel] });

  const [sunAz, sunEl] = (params.get('sun') ?? '205,34').split(',').map(Number) as [number, number];
  const lighting = buildLighting(scene, sunAz, sunEl, 4096);

  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const physics: PhysicsContext = { RAPIER, world, step: () => world.step() };

  // the kit, with its own loader; the scenery borrows the same texture objects for its soil
  const t0 = performance.now();
  const dressing: DressingHandle = await buildDressing({ scene, road, physics, tier, seed, plan, ground: terrain.ground });
  state.buildMs = Math.round(performance.now() - t0);
  // for tools that look inside (shoot.mjs, probes)
  state.dressing = dressing;
  state.scene = scene;
  if (params.has('large')) await dressing.streamLarge();
  // ?hide=foliage,gravel … switches whole buckets off, to look at what lies under them
  const hidden = (params.get('hide') ?? '').split(',').filter(Boolean);
  if (hidden.length) dressing.root.traverse((o) => {
    const m = o as { isMesh?: boolean; material?: { visible: boolean } };
    if (m.isMesh && m.material && hidden.some((h) => o.name.endsWith(`/${h}`))) m.material.visible = false;
  });

  const scenery = new Group();
  scenery.name = 'dev/scenery';
  const [borrowed, kit] = await Promise.all([loadBorrowed(), loadDressingTextures({ groups: ['scree'] })]);
  scenery.add(buildRoad(road, borrowed, { puddles: dressing.puddleMask(), enclosure: (d) => dressing.enclosureAt(d) }));
  for (const m of buildGround(road, terrain, borrowed, kit.textures, { tunnels: plan.tunnels })) scenery.add(m);
  // views that depend on where the plan put things
  const hw0 = road.halfWidth;
  const firstFlare = plan.guardrails.find((g) => g.startTerminal === 'flare');
  const lastTurndown = plan.guardrails.find((g) => g.endTerminal === 'turndown');
  const puddle = plan.clutter.puddles[0], drain = plan.drains[0];
  if (firstFlare) VIEWS.flare = { cam: [firstFlare.from + 6.5, firstFlare.side * (hw0 - 1.4), 0.95], look: [firstFlare.from + 0.3, firstFlare.side * firstFlare.offset, 0.5], fov: 42, extent: 25 };
  if (lastTurndown) VIEWS.turndown = { cam: [lastTurndown.to - 12, lastTurndown.side * (hw0 - 1.7), 1.0], look: [lastTurndown.to - 2.5, lastTurndown.side * lastTurndown.offset, 0.3], fov: 44, extent: 30 };
  if (puddle) VIEWS.puddle = { cam: [puddle.distance - 6, puddle.lateral * 0.25, 1.1], look: [puddle.distance + 0.5, puddle.lateral, 0], fov: 46, extent: 30 };
  if (drain) VIEWS.drain = { cam: [drain.distance - 2.6, drain.side * (hw0 - 1.1), 0.85], look: [drain.distance + 0.2, drain.side * drain.offset, -0.05], fov: 44, extent: 20 };
  const nearest = <T extends { distance: number }>(items: readonly T[], d: number): T | undefined => {
    let best: T | undefined;
    for (const it of items) if (!best || Math.abs(it.distance - d) < Math.abs(best.distance - d)) best = it;
    return best;
  };
  const post = nearest(plan.delineators.filter((x) => x.mount === 'post' && x.side === 1), 315);
  if (post) VIEWS.delineator = { cam: [post.distance - 3.8, post.side * (post.offset - 2.05), 0.85], look: [post.distance, post.side * post.offset, 0.6], fov: 32, extent: 25 };
  const drift = nearest(plan.clutter.leafDrifts.filter((x) => x.against === 'kerb' && x.side === 1 && x.length > 2.4), 354);
  if (drift) VIEWS.clutter = { cam: [drift.distance - 2.3, drift.side * (drift.offset - 1.83), 0.6], look: [drift.distance + 2.5, drift.side * (drift.offset + 0.47), 0.1], fov: 42, extent: 20 };
  if (drift) VIEWS.heap = { cam: [drift.distance - 1.5, drift.side * (drift.offset - 1.0), 0.38], look: [drift.distance + 0.9, drift.side * (drift.offset + 0.1), 0.04], fov: 40, extent: 12 };
  const fieldWall = plan.walls.find((w) => w.kind === 'drystone' && w.to - w.from > 30);
  if (fieldWall) VIEWS.coping = { cam: [fieldWall.from + 9, fieldWall.side * (fieldWall.offset - 2.0), 1.25], look: [fieldWall.from + 14, fieldWall.side * (fieldWall.offset + 0.25), 0.95], fov: 36, extent: 20 };
  // a branch out in the open, seen with the sun behind the camera
  // (and with no post between it and the lens)
  const clearOf = (x: { distance: number; side: number }, list: readonly { distance: number; side: number }[]): boolean => !list.some((p) => p.side === x.side && Math.abs(p.distance - x.distance) < 5);
  const branch = nearest(plan.clutter.branches.filter((x) => x.length > 1.5 && clearOf(x, plan.delineators) && clearOf(x, plan.signs) && !plan.guardrails.some((g) => g.side === x.side && x.distance > g.from - 3 && x.distance < g.to + 3) && !plan.rockFaces.some((g) => g.side === x.side && x.distance > g.from - 3 && x.distance < g.to + 3)), 1100);
  if (branch) {
    const sb = road.sample(branch.distance);
    const along = lighting.sunDirection.x * sb.tangent.x + lighting.sunDirection.z * sb.tangent.z, across = lighting.sunDirection.x * sb.right.x + lighting.sunDirection.z * sb.right.z;
    const n = Math.hypot(along, across) || 1;
    // the branch runs from its base along its yaw: aim at its middle
    const half = branch.length * 0.5;
    const midD = branch.distance + Math.cos(branch.yaw) * half, midL = branch.side * (branch.offset + Math.sin(branch.yaw) * half);
    VIEWS.branch = { cam: [midD + (along / n) * 3.3, midL + (across / n) * 3.3, 0.95], look: [midD, midL, 0.08], fov: 42, extent: 20 };
  }
  VIEWS.deck = { cam: [viaduct.from + 10, 1.7, 1.35], look: [viaduct.from + 60, 0.6, 0.9], fov: 52, extent: 90 };
  VIEWS.bore = { cam: [tunnel.from + 9, 1.6, 1.3], look: [tunnel.from + 45, 0, 1.7], fov: 60, extent: 60 };
  const viewName = params.get('view') ?? 'overview';
  const viewCam = (triple0('cam') ?? (VIEWS[viewName] ?? VIEWS.overview!).cam);
  if (params.get('trees') !== '0') {
    // no tree right in front of the lens
    const s0 = road.sample(viewCam[0]);
    const rh0 = Math.hypot(s0.right.x, s0.right.z) || 1;
    const avoid = [{ x: s0.position.x + (s0.right.x / rh0) * viewCam[1], z: s0.position.z + (s0.right.z / rh0) * viewCam[1], r: 16 }];
    const trees = await buildBackdropTrees(road, terrain, plan, seed, avoid);
    if (trees) scenery.add(trees);
  }
  scene.add(scenery);
  physics.step();

  // ---- camera, in road coordinates
  const camera = new PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 6000);
  const at = (d: number, lateral: number, height: number): Vector3 => {
    const s = road.sample(d);
    const rh = Math.hypot(s.right.x, s.right.z) || 1;
    return new Vector3(s.position.x + (s.right.x / rh) * lateral, s.position.y + height, s.position.z + (s.right.z / rh) * lateral);
  };
  const triple = triple0;
  const view = VIEWS[viewName] ?? VIEWS.overview!;
  const place = (cam: [number, number, number], look: [number, number, number], fov: number, extent: number, onGround = false): void => {
    camera.position.copy(at(...cam));
    if (onGround) camera.position.y = terrain.ground(camera.position.x, camera.position.z) + cam[2];
    camera.fov = fov;
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    const target = at(...look);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    // shadows cover what the camera looks at
    lighting.focus(target.clone().lerp(camera.position, 0.3), extent);
  };
  place(triple('cam') ?? view.cam, triple('look') ?? view.look, Number(params.get('fov') ?? view.fov), Number(params.get('extent') ?? view.extent ?? 90), params.has('ground') || (!params.has('cam') && view.onGround === true));
  addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });

  const info = (): { drawCalls: number; triangles: number } => {
    const r = renderer.info.render as unknown as { drawCalls?: number; calls?: number; triangles: number };
    return { drawCalls: r.drawCalls ?? r.calls ?? 0, triangles: r.triangles };
  };

  let frames = 0;
  let paused = false;
  const frame = (): void => {
    if (paused) return;
    dressing.update(camera.position);
    renderer.render(scene, camera);
    frames++;
    const i = info();
    state.frames = frames;
    state.render = i;
    if (frames % 20 === 0) {
      const st = dressing.stats();
      hud.textContent = `${backend} · ${tier}\ndraw ${i.drawCalls}  tris ${(i.triangles / 1e6).toFixed(2)}M\nkit: ${st.visibleMeshes}/${st.meshes} meshes, ${(st.visibleTriangles / 1000).toFixed(0)}k/${(st.triangles / 1000).toFixed(0)}k tris, ${st.colliders} colliders\nbuild ${state.buildMs} ms`;
    }
    if (frames === 12) state.ready = true;
  };
  renderer.setAnimationLoop(frame);

  state.stats = () => dressing.stats();
  /**
   * How long the first frame takes at each of a row of stations along the road (the frame that
   * first shows a chunk's clutter and its fine meshes has to make their pipelines, unless
   * `warm` did it beforehand through the handle's warmup).
   */
  state.hitch = async (warm: boolean, length = 1150, step = 90): Promise<unknown> => {
    paused = true;
    let warmMs = 0;
    if (warm) {
      const t = performance.now();
      await dressing.warmup(renderer, camera);
      warmMs = Math.round(performance.now() - t);
    }
    const device = (renderer.backend as { device?: { queue: { onSubmittedWorkDone(): Promise<void> } } }).device;
    const frames: number[] = [];
    for (let d = 20; d <= length; d += step) {
      place([d - 7, 1.6, 2.4], [d + 12, 1.6, 1.0], 60, 80);
      dressing.update(camera.position);
      const t = performance.now();
      renderer.render(scene, camera);
      if (device) await device.queue.onSubmittedWorkDone();
      else await new Promise((r) => requestAnimationFrame(() => r(null)));
      frames.push(Math.round((performance.now() - t) * 10) / 10);
    }
    paused = false;
    return { warm, warmMs, firstFrameMs: frames, worst: Math.max(...frames), total: Math.round(frames.reduce((x, y) => x + y, 0)) };
  };
  /** exercises the rest of the handle: warm-up, tier change, enclosure, collider kinds, lamps, the puddle mask, streaming, disposal */
  state.selfTest = async (): Promise<unknown> => {
    const mask = dressing.puddleMask();
    const image = mask.texture.image as { data: Uint8Array; width: number; height: number };
    let wet = 0;
    for (const v of image.data) if (v > 0) wet++;
    dressing.setRetroIntensity(2);
    const before = world.colliders.len();
    // warm-up leaves every mesh as it found it
    const shown = (): string => { let k = ''; dressing.root.traverse((o) => { k += o.visible ? '1' : '0'; k += o.frustumCulled ? 'c' : 'n'; }); return k; };
    const visBefore = shown();
    const tw = performance.now();
    await dressing.warmup(renderer, camera);
    const warmMs = Math.round(performance.now() - tw);
    const visAfterWarm = shown();
    // every collider of the world is the kit's here: each knows what it belongs to
    const kinds: Record<string, number> = {};
    const handles: number[] = [];
    world.colliders.forEach((c) => { const k = dressing.colliderKind(c.handle) ?? 'unknown'; kinds[k] = (kinds[k] ?? 0) + 1; handles.push(c.handle); });
    // a tier change rebuilds meshes and leaves the colliders alone
    const first = dressing.stats();
    const tt = performance.now();
    await dressing.setTier('low');
    const tierMs = Math.round(performance.now() - tt);
    dressing.update(camera.position);
    renderer.render(scene, camera);
    const low = dressing.stats();
    const handlesLow: number[] = [];
    world.colliders.forEach((c) => { handlesLow.push(c.handle); });
    await dressing.setTier(tier);
    dressing.update(camera.position);
    renderer.render(scene, camera);
    const back = dressing.stats();
    const enclosure = [tunnel.from - 5, tunnel.from + 4, (tunnel.from + tunnel.to) / 2, tunnel.to + 5].map((d) => Math.round(dressing.enclosureAt(d) * 100) / 100);
    dressing.setLampIntensity(0.5);
    dressing.setSunIntensity(13.7);
    await dressing.streamLarge();
    await new Promise((r) => setTimeout(r, 600));
    const afterStream = info();
    dressing.dispose();
    dressing.dispose();
    return {
      mask: { width: image.width, height: image.height, wet, from: mask.from, length: mask.length, across: mask.width },
      warmup: { ms: warmMs, visibilityRestored: visAfterWarm === visBefore },
      colliderKinds: kinds,
      tier: { changeMs: tierMs, trianglesHigh: first.triangles, trianglesLow: low.triangles, trianglesBack: back.triangles, collidersSame: JSON.stringify(handles) === JSON.stringify(handlesLow), colliders: [first.colliders, low.colliders, back.colliders], tierNow: dressing.tier },
      enclosure, lamps: dressing.lamps.length,
      collidersBefore: before, collidersAfter: world.colliders.len(), inScene: dressing.root.parent !== null, afterStream,
    };
  };
  /** the whole plan, for tools that look for where things are (shoot.mjs --plan) */
  state.fullPlan = () => plan;
  state.plan = () => ({
    length: plan.length, bends: plan.bends.length, guardrails: plan.guardrails, rockFaces: plan.rockFaces, walls: plan.walls, kerbs: plan.kerbs.length, drains: plan.drains.length,
    shoulders: plan.shoulders.length, signs: plan.signs.length, signList: plan.signs.map((s) => ({ d: Math.round(s.distance), side: s.side, plates: s.plates.map((p) => `${p.kind}${p.turn > 0 ? 'L' : p.turn < 0 ? 'R' : ''}${p.value || ''}@${p.facing}`) })),
    delineators: plan.delineators.length, viaducts: plan.viaducts, tunnels: plan.tunnels,
    clutter: { branches: plan.clutter.branches.length, leafDrifts: plan.clutter.leafDrifts.length, grassTufts: plan.clutter.grassTufts.length, puddles: plan.clutter.puddles.length },
  });

  /**
   * Draw calls and triangles of the kit alone along the first `length` metres: a chase camera
   * every `step` metres, scenery hidden, once with the sun's shadow pass and once without.
   */
  state.measure = async (length = 1000, step = 25): Promise<unknown> => {
    paused = true;
    const others: Object3D[] = scene.children.filter((o) => o !== dressing.root && !(o as { isLight?: boolean }).isLight);
    const was = others.map((o) => o.visible);
    for (const o of others) o.visible = false;
    const run = (shadows: boolean): { drawCalls: number[]; triangles: number[]; visibleTriangles: number[]; visibleMeshes: number[]; casters: number[] } => {
      lighting.sun.castShadow = shadows;
      const out = { drawCalls: [] as number[], triangles: [] as number[], visibleTriangles: [] as number[], visibleMeshes: [] as number[], casters: [] as number[] };
      for (let d = 10; d <= length; d += step) {
        place([d - 7, 1.6, 2.4], [d + 12, 1.6, 1.0], 60, 80);
        dressing.update(camera.position);
        // outside the animation loop the counters are not reset for us
        renderer.info.reset();
        renderer.render(scene, camera);
        const i = info(), st = dressing.stats();
        out.drawCalls.push(i.drawCalls); out.triangles.push(i.triangles); out.visibleTriangles.push(st.visibleTriangles); out.visibleMeshes.push(st.visibleMeshes);
        // meshes a shadow pass would draw as well (the renderer's counters leave that pass out)
        let casters = 0;
        dressing.root.traverse((o) => { if ((o as { isMesh?: boolean }).isMesh && o.castShadow && o.visible && o.parent?.visible) casters++; });
        out.casters.push(casters);
      }
      return out;
    };
    // the first pass also compiles pipelines; measure twice and keep the second
    run(true);
    const withShadows = run(true), without = run(false);
    lighting.sun.castShadow = true;
    others.forEach((o, i) => { o.visible = was[i]!; });
    paused = false;
    const sum = (a: number[]): { mean: number; max: number; min: number } => ({ mean: Math.round(a.reduce((x, y) => x + y, 0) / a.length), max: Math.max(...a), min: Math.min(...a) });
    // what was built for the stretch, whatever is shown
    let builtNear = 0, builtAll = 0;
    dressing.root.traverse((o) => {
      const m = o as { isMesh?: boolean; geometry?: { index: { count: number } | null; boundingSphere: { center: Vector3 } | null }; name: string };
      if (!m.isMesh || !m.geometry?.index || !m.geometry.boundingSphere) return;
      const c = road.closest(m.geometry.boundingSphere.center);
      if (c.distance > length) return;
      const tris = m.geometry.index.count / 3;
      builtAll += tris;
      if (!/Far$/.test(m.name)) builtNear += tris;
    });
    return {
      length, step, tier,
      kitOnly: { drawCalls: sum(without.drawCalls), triangles: sum(without.triangles), meshesShown: sum(without.visibleMeshes), trianglesShown: sum(without.visibleTriangles), shadowCastersShown: sum(without.casters) },
      kitWithShadowPass: { drawCalls: sum(withShadows.drawCalls), triangles: sum(withShadows.triangles) },
      built: { finest: builtNear, bothLevels: builtAll },
      stats: dressing.stats(),
    };
  };
}

main().catch(fail);
