/**
 * buildDressing: turns a DressingPlan into the scene — a few merged meshes per road chunk and
 * material, fixed colliders, and a handle that swaps levels of detail by distance.
 *
 * Draw-call shape: each ~150 m chunk has at most one mesh per bucket (elements/parts.ts); a
 * chunk shows either its fine or its coarse steel and rock, clutter only when close, and nothing
 * past the tier's range. Structures (viaduct, tunnel) are chunks of their own, seen from afar.
 *
 * Physics does not depend on the quality tier: the colliders are made once, from the plan, and
 * `setTier` rebuilds meshes only.
 */
import {
  DataTexture, type Camera, type DirectionalLight, Group, LinearFilter, LinearMipmapLinearFilter, Mesh, NoColorSpace, RedFormat, RepeatWrapping, ClampToEdgeWrapping,
  RGBAFormat, SRGBColorSpace, UnsignedByteType, Vector3, type Light, type Material, type Object3D,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import type { PhysicsContext, QualityTierName, Vec3 } from '../app/types';
import { loadDressingTextures, type DressingTextureGroup, type DressingTextures, type DressingTextureSet } from './assets';
import { buildBranch, buildGrassTuft, buildLeafDrift } from './elements/clutter';
import { buildDelineator } from './elements/delineators';
import { buildGuardrail } from './elements/guardrail';
import { buildDrain, buildKerb, buildShoulder } from './elements/kerbs';
import { BUCKETS, ChunkSet, type BucketName, type Parts } from './elements/parts';
import { UPSTAND_EDGE_RADIUS } from './elements/ramps';
import { buildRockFace } from './elements/rock';
import { buildSignPost } from './elements/signs';
import { boreEnclosure, buildTunnel } from './elements/tunnel';
import { buildViaduct } from './elements/viaduct';
import { buildDryStoneWall, buildRetainingWall } from './elements/walls';
import { createConcreteMaterial } from './materials/concrete';
import { createFoliageMaterial } from './materials/foliage';
import { createGlowMaterial } from './materials/glow';
import { createGravelMaterial } from './materials/gravel';
import { releaseGrunge, retainGrunge } from './materials/grunge';
import { createLitterMaterial } from './materials/litter';
import { createMasonryMaterial } from './materials/masonry';
import { createRockMaterial, LAMP_COLOR } from './materials/rock';
import { createSheetMaterial, SUN_REFERENCE } from './materials/sheet';
import { createSteelMaterial } from './materials/steel';
import { createWoodMaterial } from './materials/wood';
import type { ColliderBox } from './mesh-builder';
import { createDressingPlan } from './plan';
import { puddleMaskData } from './puddle-mask';
import { reliefFromGround } from './relief';
import { RoadSurface } from './road-profile';
import { cellUv, drawSignAtlas, layoutSignAtlas, plateKey } from './sign-atlas';
import { toGeometry } from './three-geometry';
import { chunkLod, DRESSING_TIERS, type DressingTier } from './tiers';
import type {
  DressingColliderKind, DressingColliderOptions, DressingContext, DressingHandle, DressingPlan, DressingScene, DressingStats, Facing, PipelineCompiler, PuddleMask, Side, TunnelLamp,
} from './types';

/** Texture groups each bucket's material samples. */
const BUCKET_TEXTURES: Record<BucketName, readonly DressingTextureGroup[]> = {
  steelNear: [], steelFar: [], sheet: [],
  rockNear: ['rockA', 'rockB'], rockFar: ['rockA', 'rockB'],
  drystone: ['drystone'], retaining: ['retaining'], ashlar: ['ashlar'], concrete: ['concrete'],
  gravel: ['gravel', 'scree', 'litter'], litter: ['litter'], foliage: ['foliage'], wood: ['branches'], glow: [],
};

type Range = 'near' | 'far' | 'all' | 'clutter';
const BUCKET_RANGE: Record<BucketName, Range> = {
  steelNear: 'near', steelFar: 'far', sheet: 'all',
  rockNear: 'near', rockFar: 'far',
  drystone: 'all', retaining: 'all', ashlar: 'all', concrete: 'all',
  // (the gravel bucket is the verge strip, the shoulders and the aprons: ground, not clutter; it
  // would show its chunk's edge popping in at the clutter range)
  gravel: 'all', litter: 'clutter', foliage: 'clutter', wood: 'clutter', glow: 'all',
};

/** Brightness of the tunnel lamps' light at the reference sun (see materials/sheet.ts SUN_REFERENCE). */
const LAMP_BASE = 1.5;

interface ChunkEntry {
  name: string;
  group: Group;
  center: Vector3;
  radius: number;
  /** structures are landmarks: seen from much farther than verge furniture */
  landmark: boolean;
  meshes: { mesh: Mesh; range: Range; triangles: number }[];
  near: boolean;
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const COLLIDER_SURFACE: Record<ColliderBox['kind'], { friction: number; restitution: number }> = {
  guardrail: { friction: 0.35, restitution: 0.18 },
  wall: { friction: 0.6, restitution: 0.05 },
  rock: { friction: 0.7, restitution: 0.05 },
  parapet: { friction: 0.6, restitution: 0.05 },
  deck: { friction: 0.9, restitution: 0 },
  tunnel: { friction: 0.7, restitution: 0.05 },
  post: { friction: 0.5, restitution: 0.1 },
  kerb: { friction: 0.9, restitution: 0 },
};

/**
 * Kerb ramps (and the other upstands' ramps) have their edges rounded by this much, metres: where
 * one slab's end stands a little above its neighbour's top, a car's floor sliding along the kerb
 * rides over the rounded edge instead of catching on a square one. The box keeps its outer size
 * (ramps.ts lays the slabs out for this radius).
 */
const KERB_EDGE_RADIUS = UPSTAND_EDGE_RADIUS;

function wanted(kind: ColliderBox['kind'], o: DressingColliderOptions): boolean {
  switch (kind) {
    case 'guardrail': return o.guardrails !== false;
    case 'wall': return o.walls !== false;
    case 'rock': return o.rockFaces !== false;
    case 'parapet': case 'deck': case 'tunnel': return o.structures !== false;
    case 'post': return o.signPosts !== false;
    case 'kerb': return o.kerbs !== false;
  }
}

export interface DressingColliders {
  readonly count: number;
  /** what a collider belongs to, by its Rapier handle; undefined when it is not one of these */
  kindOf(colliderHandle: number): DressingColliderKind | undefined;
  remove(): void;
}

/** Kinds laid end to end along the road: a car slides along their faces, over the joints. */
const RUNS: ReadonlySet<DressingColliderKind> = new Set<DressingColliderKind>(['guardrail', 'wall', 'rock', 'parapet', 'tunnel']);
/** how far a run's piece reaches past its box at each end, and how far its faces have closed in by there, metres:
 * steeper than any lead at a rail's end stands to its rail (14°), or the wedge would point into the road */
const JOINT_REACH = 0.28;
const JOINT_TAPER = 0.14;

/**
 * A box of a run as a hull: the box, and past each end a wedge whose faces draw back inside the
 * next piece. With square ends, a car leaning a few millimetres into a rail could be caught by the
 * end face of the next bay and stopped dead by a joint nobody can see.
 */
function runHull(h: Readonly<ColliderBox['half']>): Float32Array {
  const tip = Math.max(0.004, h[2] - JOINT_TAPER);
  const out: number[] = [];
  for (const y of [-h[1], h[1]]) for (const x of [-1, 1]) for (const z of [-1, 1]) out.push(x * h[0], y, z * h[2], x * (h[0] + JOINT_REACH), y, z * tip);
  return new Float32Array(out);
}

/** Creates fixed colliders for the boxes; returns their handles for lookup and disposal. */
export function createDressingColliders(physics: PhysicsContext, boxes: readonly ColliderBox[], options: DressingColliderOptions = {}): DressingColliders {
  const { RAPIER, world } = physics;
  const made: ReturnType<typeof world.createCollider>[] = [];
  const kinds = new Map<number, DressingColliderKind>();
  for (const b of boxes) {
    if (!wanted(b.kind, options)) continue;
    const s = COLLIDER_SURFACE[b.kind];
    const round = b.kind === 'kerb' ? Math.min(KERB_EDGE_RADIUS, 0.8 * Math.min(b.half[0], b.half[1], b.half[2])) : 0;
    const hull = RUNS.has(b.kind) && b.alone !== true ? RAPIER.ColliderDesc.convexHull(runHull(b.half)) : null;
    const desc = (hull ?? (round > 0 ? RAPIER.ColliderDesc.roundCuboid(b.half[0] - round, b.half[1] - round, b.half[2] - round, round) : RAPIER.ColliderDesc.cuboid(b.half[0], b.half[1], b.half[2])))
      .setTranslation(b.center[0], b.center[1], b.center[2])
      .setRotation({ x: b.quat[0], y: b.quat[1], z: b.quat[2], w: b.quat[3] })
      .setFriction(s.friction)
      .setRestitution(s.restitution);
    const c = world.createCollider(desc);
    made.push(c);
    kinds.set(c.handle, b.kind);
  }
  return {
    get count() { return made.length; },
    kindOf: (h) => kinds.get(h),
    remove(): void {
      for (const c of made) world.removeCollider(c, false);
      made.length = 0;
      kinds.clear();
    },
  };
}

interface Built {
  chunks: ChunkSet;
  counts: DressingStats['counts'];
  lamps: TunnelLamp[];
  ms: number;
}

/**
 * The plan as geometry for a tier: every element built into the chunk set's mesh builders (and
 * its colliders listed, the same at every tier). Pure CPU work — no textures, no GPU — so it also
 * runs in Node.
 */
export function buildDressingGeometry(plan: DressingPlan, surface: RoadSurface, tier: DressingTier, seed: number, colliders: DressingColliderOptions = {}, rockSetBack = 0): Built {
  const t0 = now();
  const road = surface.road;
  const layout = layoutSignAtlas(plan.signs.flatMap((p) => p.plates.map(plateKey)));
  const rect = (key: string) => cellUv(layout, key);
  const rightHand = plan.driveSide === 'right';
  const nearSide = (facing: Facing): Side => ((rightHand ? 1 : -1) * facing) as Side;
  const shown = (item: { rank?: number }): boolean => item.rank === undefined || item.rank < tier.clutter;

  const chunks = new ChunkSet(road.length, road.closed, tier.chunkLength);
  const counts: DressingStats['counts'] = { guardrailMetres: 0, guardrailPosts: 0, signs: plan.signs.length, delineators: 0, rockFaceMetres: 0, wallMetres: 0, kerbMetres: 0, viaducts: plan.viaducts.length, tunnels: plan.tunnels.length };
  for (const run of plan.guardrails) {
    const r = buildGuardrail(run, surface, chunks, { seed, tufts: tier.postTufts, sections: tier.railSections, hardware: tier.railHardware });
    counts.guardrailMetres += r.length;
    counts.guardrailPosts += r.posts;
  }
  for (const post of plan.signs) buildSignPost(post, surface, chunks.at(post.distance), { seed, rect });
  for (const item of plan.delineators) {
    if (buildDelineator(item, surface, chunks.at(item.distance), { seed, rect, nearSide, guardrails: plan.guardrails, roadLength: road.length, closed: road.closed })) counts.delineators++;
  }
  for (const run of plan.rockFaces) counts.rockFaceMetres += buildRockFace(run, surface, chunks, { seed, step: tier.rockStep, stones: tier.rockStones, growth: tier.growth, setBack: rockSetBack }).length;
  for (const run of plan.walls) {
    const r = run.kind === 'retaining' ? buildRetainingWall(run, surface, chunks, { seed, copings: tier.stoneDetail }) : buildDryStoneWall(run, surface, chunks, { seed, copings: tier.stoneDetail });
    counts.wallMetres += r.length;
  }
  for (const run of plan.kerbs) {
    const drains = plan.drains.filter((d) => d.side === run.side && (d.distance >= run.from && d.distance <= run.to || d.distance + road.length >= run.from && d.distance + road.length <= run.to)).map((d) => (d.distance >= run.from ? d.distance : d.distance + road.length));
    counts.kerbMetres += buildKerb(run, surface, chunks, { seed, colliders: colliders.kerbs !== false, drains }).length;
  }
  for (const item of plan.drains) buildDrain(item, surface, chunks, seed);
  for (const run of plan.shoulders) buildShoulder(run, surface, chunks);
  plan.viaducts.forEach((v, i) => buildViaduct(v, surface, chunks.extra(`viaduct-${i}`), { seed, depth: v.depth, corbels: tier.stoneDetail, growth: tier.growth }));
  const lamps: TunnelLamp[] = [];
  plan.tunnels.forEach((t, i) => {
    const res = buildTunnel(t, surface, chunks.extra(`tunnel-${i}`), { seed, rect, nearSide, growth: tier.growth, cover: 12 });
    for (const p of res.lamps) lamps.push({ position: { x: p[0], y: p[1], z: p[2] }, color: LAMP_COLOR });
  });
  for (const item of plan.clutter.branches) if (shown(item)) buildBranch(item, surface, chunks.at(item.distance), tier.branches);
  for (const item of plan.clutter.leafDrifts) if (shown(item)) buildLeafDrift(item, surface, chunks.at(item.distance), seed);
  for (const item of plan.clutter.grassTufts) if (shown(item)) buildGrassTuft(item, surface, chunks.at(item.distance), seed);
  return { chunks, counts, lamps, ms: now() - t0 };
}

/** 0 in the open … 1 deep in a tunnel of the plan, at a road distance. */
export function tunnelEnclosure(plan: Pick<DressingPlan, 'tunnels' | 'length' | 'closed'>, distance: number): number {
  let e = 0;
  for (const t of plan.tunnels) {
    for (const shift of plan.closed ? [0, plan.length, -plan.length] : [0]) {
      const x = distance + shift - t.from;
      if (x > 0 && x < t.to - t.from) e = Math.max(e, boreEnclosure(x, t.to - t.from));
    }
  }
  return e;
}

/**
 * What colours the fallen leaves, by the country: a linear multiplier on the scans (which are of
 * last year's leaves — tan and grey-brown). A wood that is shedding now lies in copper and gold,
 * and brown leaves among those read as pebbles; on a mountain road or in open country the few
 * leaves there are have blown in and lain a while, and keep the scans' own colour.
 */
export const LEAF_TINT: Readonly<Record<DressingScene, readonly [number, number, number]>> = {
  forest: [1.7, 1.25, 0.72],
  // (leaves that have lain a while in a gutter are a dull brown; the scan's own colour reads as a
  // rusty line along the kerb from the driving seat)
  mountain: [1.12, 1.0, 0.78],
  open: [1.12, 1.03, 0.9],
};

export async function buildDressing(ctx: DressingContext): Promise<DressingHandle> {
  const t0 = now();
  let tierName: QualityTierName = ctx.tier;
  const { road, seed } = ctx;
  const surface = new RoadSurface(road, { ground: ctx.ground, shoulderWidth: ctx.planOptions?.shoulderWidth, groundSlack: ctx.groundSlack });
  const plan: DressingPlan = ctx.plan ?? createDressingPlan(road, seed, {
    ...ctx.planOptions,
    relief: ctx.planOptions?.relief ?? (ctx.ground ? reliefFromGround(road, ctx.ground) : undefined),
  });
  const colliderOptions = ctx.colliders ?? {};
  let built = buildDressingGeometry(plan, surface, DRESSING_TIERS[tierName], seed, colliderOptions, ctx.rockSetBack);

  // ---- the sign atlas: one cell per distinct plate
  const layout = layoutSignAtlas(plan.signs.flatMap((p) => p.plates.map(plateKey)));
  const atlasTexture = new DataTexture(drawSignAtlas(layout), layout.size, layout.size, RGBAFormat, UnsignedByteType);
  atlasTexture.name = 'dressing/sign-atlas';
  atlasTexture.colorSpace = SRGBColorSpace;
  atlasTexture.generateMipmaps = true;
  atlasTexture.minFilter = LinearMipmapLinearFilter;
  atlasTexture.magFilter = LinearFilter;
  atlasTexture.anisotropy = 8;
  atlasTexture.needsUpdate = true;

  // ---- materials: only for the buckets that have geometry, and only their textures are fetched
  retainGrunge();
  const lamp = uniform(LAMP_BASE);
  const leafTint = uniform(new Vector3(...(ctx.leafTint ?? LEAF_TINT[plan.scene ?? 'forest'])));
  const sheet = createSheetMaterial(atlasTexture, layout.size);
  const steel = createSteelMaterial(lamp);
  const textureSets: DressingTextureSet[] = [];
  const tex: DressingTextures = {};
  const loaded = new Set<DressingTextureGroup>();
  const materials: Partial<Record<BucketName, Material>> = {};
  const need = <T,>(value: T | undefined | null, what: string): T => {
    if (value === undefined || value === null) throw new Error(`dressing: "${what}" was not loaded`);
    return value;
  };
  let rock: Material | null = null;
  const make: Record<BucketName, () => Material> = {
    steelNear: () => steel, steelFar: () => steel, sheet: () => sheet.material,
    rockNear: () => (rock ??= createRockMaterial(need(tex.rockA, 'rockA'), need(tex.rockB, 'rockB'), lamp, ctx.rockTone).material),
    rockFar: () => (rock ??= createRockMaterial(need(tex.rockA, 'rockA'), need(tex.rockB, 'rockB'), lamp, ctx.rockTone).material),
    drystone: () => createMasonryMaterial(need(tex.drystone, 'drystone'), { name: 'drystone', moss: 1.15, normal: 1.25, joints: 0.25 }),
    retaining: () => createMasonryMaterial(need(tex.retaining, 'retaining'), { name: 'retaining', tint: [0.95, 0.95, 0.93], moss: 1, normal: 1.15, joints: 0.3 }),
    ashlar: () => createMasonryMaterial(need(tex.ashlar, 'ashlar'), { name: 'ashlar', tint: [1.0, 0.97, 0.92], moss: 0.75, normal: 1.45, jointSpacing: 0.46, joints: 0.6 }),
    concrete: () => createConcreteMaterial(need(tex.concrete, 'concrete'), lamp),
    gravel: () => createGravelMaterial(need(tex.gravel, 'gravel'), need(tex.scree, 'scree'), tex.litter),
    litter: () => createLitterMaterial(need(tex.litter, 'litter'), leafTint),
    foliage: () => createFoliageMaterial(need(tex.foliage, 'foliage'), tex.foliageNormal, leafTint),
    wood: () => createWoodMaterial(need(tex.branches, 'branches')),
    glow: () => createGlowMaterial(lamp),
  };
  /** Loads what the buckets in use still lack, and makes their materials. */
  const ensureMaterials = async (chunks: ChunkSet): Promise<void> => {
    const used = new Set<BucketName>();
    for (const { parts } of chunks.all()) for (const b of BUCKETS) if (parts[b].triangleCount > 0) used.add(b);
    const groups = new Set<DressingTextureGroup>();
    for (const b of used) for (const g of BUCKET_TEXTURES[b]) if (!loaded.has(g)) groups.add(g);
    if (groups.size > 0) {
      const set = await loadDressingTextures({ assets: ctx.assets, base: ctx.assetBase, groups });
      textureSets.push(set);
      Object.assign(tex, set.textures);
      for (const g of groups) loaded.add(g);
    }
    for (const b of used) materials[b] ??= make[b]();
  };
  await ensureMaterials(built.chunks);

  // ---- meshes
  const root = new Group();
  root.name = 'dressing';
  let entries: ChunkEntry[] = [];
  let byKind: Record<string, number> = {};
  let triangles = 0;
  const mount = (b: Built, tier: DressingTier): ColliderBox[] => {
    const castsShadow: Record<BucketName, boolean> = {
      steelNear: tier.shadows.steel, steelFar: tier.shadows.steel, sheet: tier.shadows.sheet,
      rockNear: tier.shadows.rock, rockFar: tier.shadows.rock,
      drystone: tier.shadows.masonry, retaining: tier.shadows.masonry, ashlar: tier.shadows.masonry,
      concrete: false, gravel: false, litter: false, foliage: false, wood: tier.shadows.wood, glow: false,
    };
    const boxes: ColliderBox[] = [];
    entries = [];
    byKind = {};
    triangles = 0;
    for (const { name, parts } of b.chunks.all()) {
      boxes.push(...parts.colliders);
      for (const [k, v] of Object.entries(parts.kinds)) byKind[k] = (byKind[k] ?? 0) + v;
      const entry = meshesOf(name, parts, materials as Record<BucketName, Material>, castsShadow);
      if (!entry) continue;
      for (const m of entry.meshes) triangles += m.triangles;
      root.add(entry.group);
      entries.push(entry);
    }
    root.updateMatrixWorld(true);
    return boxes;
  };
  const unmount = (): void => {
    for (const e of entries) {
      for (const m of e.meshes) m.mesh.geometry.dispose();
      e.group.removeFromParent();
    }
    entries = [];
  };
  const boxes = mount(built, DRESSING_TIERS[tierName]);
  if (ctx.addToScene !== false) ctx.scene.add(root);

  const colliders = ctx.physics ? createDressingColliders(ctx.physics, boxes, colliderOptions) : null;
  let buildMs = now() - t0;

  // ---- level of detail
  const apply = (e: ChunkEntry, d: number): void => {
    const lod = chunkLod(d, DRESSING_TIERS[tierName], e.landmark, e.near);
    e.near = lod.near;
    e.group.visible = lod.visible;
    for (const m of e.meshes) m.mesh.visible = m.range === 'near' ? lod.near : m.range === 'far' ? !lod.near : m.range === 'clutter' ? lod.clutter : true;
  };
  const p = new Vector3();
  let seen = false;
  const update = (cameraPosition: Vec3): void => {
    p.set(cameraPosition.x, cameraPosition.y, cameraPosition.z);
    seen = true;
    for (const e of entries) apply(e, Math.max(0, e.center.distanceTo(p) - e.radius));
    trackSun();
  };
  /** Before the first update, everything is at its coarse level; afterwards, where the camera last was. */
  const settle = (): void => {
    if (seen) for (const e of entries) apply(e, Math.max(0, e.center.distanceTo(p) - e.radius));
    else for (const e of entries) apply(e, DRESSING_TIERS[tierName].nearDistance * 2);
  };

  // the reflectors glint when the sun is behind the viewer, and by as much as the sun is bright:
  // follow the scene's shadow-casting sun
  let sun: DirectionalLight | null = null;
  let sunSearch = 0;
  let sunOverride: number | null = null;
  let lampIntensity = 1;
  const sunPos = new Vector3(), sunTarget = new Vector3();
  const trackSun = (): void => {
    if (!sun && sunSearch-- <= 0) {
      sunSearch = 90;
      ctx.scene.traverse((o: Object3D) => {
        const l = o as Light;
        if (!sun && (l as DirectionalLight).isDirectionalLight && l.castShadow) sun = l as DirectionalLight;
      });
    }
    let intensity = SUN_REFERENCE;
    if (sun) {
      sun.getWorldPosition(sunPos);
      sun.target.getWorldPosition(sunTarget);
      sunPos.sub(sunTarget);
      if (sunPos.lengthSq() > 1e-8) sheet.sunDirection.value.copy(sunPos.normalize());
      intensity = sun.visible ? sun.intensity : 0;
    }
    if (sunOverride !== null) intensity = sunOverride;
    sheet.sunRadiance.value = intensity / SUN_REFERENCE;
    // the lamps are tuned against the reference sun: a scene exposed for a brighter one needs them brighter by as much
    lamp.value = LAMP_BASE * lampIntensity * Math.max(0.25, intensity / SUN_REFERENCE);
  };
  settle();

  let mask: PuddleMask | null = null;
  let disposed = false;
  let retier: Promise<void> = Promise.resolve();
  /** compileAsync skips what is hidden or off screen: show it all, in view or not, until told otherwise */
  const revealForCompile = (): (() => void) => {
    const was: { o: Object3D; visible: boolean; culled: boolean }[] = [];
    root.traverse((o) => {
      was.push({ o, visible: o.visible, culled: o.frustumCulled });
      o.visible = true;
      o.frustumCulled = false;
    });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const w of was) { w.o.visible = w.visible; w.o.frustumCulled = w.culled; }
    };
  };

  return {
    root,
    plan,
    get tier() { return tierName; },
    update,
    stats(): DressingStats {
      let visibleTriangles = 0, meshes = 0, visibleMeshes = 0;
      for (const e of entries) {
        for (const m of e.meshes) {
          meshes++;
          if (e.group.visible && m.mesh.visible) { visibleMeshes++; visibleTriangles += m.triangles; }
        }
      }
      return { triangles, visibleTriangles, meshes, visibleMeshes, chunks: entries.length, colliders: colliders?.count ?? 0, buildMs, byKind: { ...byKind }, counts: { ...built.counts } };
    },
    setTier(next: QualityTierName): Promise<void> {
      // one at a time, in the order asked
      retier = retier.then(async () => {
        if (disposed || next === tierName) return;
        const t1 = now();
        const tier = DRESSING_TIERS[next];
        const nextBuilt = buildDressingGeometry(plan, surface, tier, seed, colliderOptions, ctx.rockSetBack);
        await ensureMaterials(nextBuilt.chunks);
        if (disposed) return;
        unmount();
        built = nextBuilt;
        tierName = next;
        // (its colliders are the ones already in the world)
        mount(built, tier);
        settle();
        buildMs = now() - t1;
      });
      return retier;
    },
    revealForCompile,
    async warmup(renderer: PipelineCompiler, camera: Camera): Promise<void> {
      if (disposed) return;
      const restore = revealForCompile();
      try {
        await renderer.compileAsync(root, camera, ctx.scene);
      } finally {
        restore();
      }
    },
    puddleMask(): PuddleMask {
      if (!mask) {
        // a plan cut to a window gets a mask of just that stretch, at full resolution
        const from = plan.window?.from ?? 0, span = plan.window ? plan.window.to - plan.window.from : plan.length;
        const whole = !plan.window;
        const puddles = whole ? plan.clutter.puddles : plan.clutter.puddles.map((q) => {
          let d = q.distance - from;
          if (plan.closed) d = ((d % plan.length) + plan.length) % plan.length;
          return { ...q, distance: d };
        });
        const m = puddleMaskData(puddles, span, plan.halfWidth, whole && plan.closed);
        const texture = new DataTexture(m.data, m.across, m.along, RedFormat, UnsignedByteType);
        texture.name = 'dressing/puddle-mask';
        texture.colorSpace = NoColorSpace;
        texture.minFilter = LinearFilter;
        texture.magFilter = LinearFilter;
        texture.generateMipmaps = false;
        texture.wrapS = ClampToEdgeWrapping;
        texture.wrapT = whole && plan.closed ? RepeatWrapping : ClampToEdgeWrapping;
        texture.needsUpdate = true;
        mask = { texture, from, length: span, width: plan.halfWidth * 2, size: { along: m.along, across: m.across } };
      }
      return mask;
    },
    enclosureAt: (distance: number): number => tunnelEnclosure(plan, distance),
    get lamps() { return built.lamps; },
    setLampIntensity(value: number): void {
      lampIntensity = Math.max(0, value);
      trackSun();
    },
    setRetroIntensity(value: number): void {
      sheet.retro.value = value;
    },
    setSunIntensity(value: number | null): void {
      sunOverride = value;
      trackSun();
    },
    colliderKind: (h: number) => colliders?.kindOf(h),
    streamLarge: async (): Promise<void> => {
      for (const set of [...textureSets]) await set.streamLarge();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      unmount();
      for (const m of new Set(Object.values(materials))) m.dispose();
      steel.dispose();
      sheet.material.dispose();
      atlasTexture.dispose();
      mask?.texture.dispose();
      for (const set of textureSets) set.dispose();
      releaseGrunge();
      colliders?.remove();
    },
  };
}

function meshesOf(name: string, parts: Parts, materials: Record<BucketName, Material>, castsShadow: Record<BucketName, boolean>): ChunkEntry | null {
  const group = new Group();
  group.name = `dressing/${name}`;
  const meshes: ChunkEntry['meshes'] = [];
  const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity);
  for (const bucket of BUCKETS) {
    const builder = parts[bucket];
    if (builder.triangleCount === 0) continue;
    const data = builder.build();
    const geometry = toGeometry(data);
    const mesh = new Mesh(geometry, materials[bucket]);
    mesh.name = `dressing/${name}/${bucket}`;
    mesh.castShadow = castsShadow[bucket];
    mesh.receiveShadow = bucket !== 'glow';
    mesh.matrixAutoUpdate = false;
    // light on the road draws after the road and the gravel that lie under it
    if (bucket === 'glow') mesh.renderOrder = 2;
    group.add(mesh);
    meshes.push({ mesh, range: BUCKET_RANGE[bucket], triangles: data.triangleCount });
    if (geometry.boundingBox) { min.min(geometry.boundingBox.min); max.max(geometry.boundingBox.max); }
  }
  if (meshes.length === 0) return null;
  const center = min.clone().add(max).multiplyScalar(0.5);
  return { name, group, center, radius: center.distanceTo(max), landmark: name.startsWith('viaduct') || name.startsWith('tunnel'), meshes, near: false };
}
