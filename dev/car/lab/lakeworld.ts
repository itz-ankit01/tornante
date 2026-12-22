// The lake route's physical world, built in Node the way src/route/world.ts (buildLakeWorld) builds
// it: the road's ribbon (pavement, channel, shoulder and the ground within reach, one trimesh), the
// roadside kit's fixed boxes (guard rails, kerb ramps, walls, rock faces, posts) and, on request,
// the flora library's colliders (trunks, rocks, logs) where the route plants them. No GPU, no
// textures. Read-only use of the route, dressing and flora lanes' modules; keep in step with
// buildLakeWorld by hand (sections "terrain grids" .. "the planting").
//
// `terrain: 'full'` adds what the game does NOT have today, as a candidate fix for the route lane:
// the ribbon's ground from 30 m out to its drawn edge (45 m beyond the paved edge) and the fine
// terrain grid beyond it, both as the triangles that are drawn.
import RAPIER from '@dimforge/rapier3d-compat';
import { SOLVER_ITERATIONS } from '../../../src/app/physics';
import { PHYSICS_DT, type PhysicsContext, type QualityTierName } from '../../../src/app/types';
import { LAKE_GENERATED, LAKE_LANDFORM, lakeScene } from '../../../src/config/scene-lake';
import { DRESSING_TIERS, createDressingPlan, occupiedStrips } from '../../../src/dressing';
import { buildDressingGeometry, createDressingColliders } from '../../../src/dressing/dressing';
import type { ColliderBox } from '../../../src/dressing/mesh-builder';
import { RoadSurface } from '../../../src/dressing/road-profile';
import { isFloraIndex, type SpeciesRecord, toSpecies } from '../../../src/flora/catalog';
import { packBatch } from '../../../src/flora/chunks';
import { FloraColliders } from '../../../src/flora/colliders';
import { FLORA_TIERS, KIND_POLICY } from '../../../src/flora/tiers';
import type { FloraBatch } from '../../../src/flora/types';
import { CoverMap } from '../../../src/route/cover';
import { CORRIDOR, LakeGround, type Span } from '../../../src/route/ground';
import { createLandform, type Landform } from '../../../src/route/landform';
import { type KeepOut, placeFlora, type PlacementStats } from '../../../src/route/placement';
import { buildRibbon, type RibbonResult } from '../../../src/route/road-ribbon';
import { GridLevel } from '../../../src/route/terrain-grid';
import { type CatmullRomRoadPath, createRoadPath } from '../../../src/world/road-path';
import { readPublicText } from '../node';

/** buildLakeWorld's tier settings (src/route/world.ts TIERS): ribbon rows, planting density and reach */
const TIERS: Record<QualityTierName, { rowStep: number; density: number; treeReach: number }> = {
  low: { rowStep: 2.5, density: 0.5, treeReach: 220 },
  medium: { rowStep: 2, density: 0.75, treeReach: 300 },
  high: { rowStep: 2, density: 1, treeReach: 380 },
  ultra: { rowStep: 2, density: 1.15, treeReach: 480 },
};
const TREE_LINE = 640; // src/route/world.ts
const smooth01 = (t: number): number => { const c = t <= 0 ? 0 : t >= 1 ? 1 : t; return c * c * (3 - 2 * c); };

export interface LakeColliders {
  road: CatmullRomRoadPath;
  ribbon: { positions: Float32Array; indices: Uint32Array };
  boxes: ColliderBox[];
  spawnDistance: number;
  tier: QualityTierName;
  land: Landform;
  ground: LakeGround;
  /** the fine terrain grid as drawn (heights − sink) */
  grid: GridLevel;
  /** distance from the road's centre line, bilinear on the fine grid (as world.ts) */
  roadGap(x: number, z: number): number;
  /** the drawn ground's height at a point: the ribbon near the road, the grid further out (world.ts `surface`) */
  surface(x: number, z: number): number;
  ribbonResult: RibbonResult;
  keepOut: KeepOut[];
  level: number;
}

const cache = new Map<QualityTierName, LakeColliders>();

/** Distance to the road over a grid: exact near it, a chamfer distance further out (copy of world.ts roadGapGrid). */
function roadGapGrid(grid: GridLevel, ground: LakeGround): Float32Array {
  const { nx, nz, cell } = grid;
  const gap = new Float32Array(nx * nz).fill(1e9);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const b = ground.field.nearest(grid.x(i), grid.z(k), CORRIDOR.reach);
      if (b) gap[k * nx + i] = b.gap;
    }
  }
  const diag = cell * Math.SQRT2;
  const relax = (o: number, p: number, w: number): void => { if (gap[p]! + w < gap[o]!) gap[o] = gap[p]! + w; };
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const o = k * nx + i;
      if (i > 0) relax(o, o - 1, cell);
      if (k > 0) { relax(o, o - nx, cell); if (i > 0) relax(o, o - nx - 1, diag); if (i < nx - 1) relax(o, o - nx + 1, diag); }
    }
  }
  for (let k = nz - 1; k >= 0; k--) {
    for (let i = nx - 1; i >= 0; i--) {
      const o = k * nx + i;
      if (i < nx - 1) relax(o, o + 1, cell);
      if (k < nz - 1) { relax(o, o + nx, cell); if (i < nx - 1) relax(o, o + nx + 1, diag); if (i > 0) relax(o, o + nx - 1, diag); }
    }
  }
  return gap;
}

/** The lake's colliders as plain data (built once per process and tier; a few seconds of work). */
export function lakeColliders(tier: QualityTierName = 'low'): LakeColliders {
  const hit = cache.get(tier);
  if (hit) return hit;
  const settings = TIERS[tier];
  const sceneData = lakeScene('day');
  const road = createRoadPath(sceneData.road);
  const land = createLandform(LAKE_LANDFORM);
  const level = sceneData.water?.level ?? land.level;
  const tunnels: Span[] = [LAKE_GENERATED.tunnel];
  const viaducts: Span[] = [LAKE_GENERATED.viaduct];
  const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: sceneData.road.shoulderWidth, tunnels, viaducts, level });
  const { cx, cz } = LAKE_LANDFORM.lake;
  const g3 = new GridLevel({ minX: cx - 6976, minZ: cz - 6976, cell: 64, nx: 219, nz: 219 });
  g3.fill((x, z) => land.heightAt(x, z));
  const g2 = new GridLevel({ minX: cx - 2688, minZ: cz - 2688, cell: 32, nx: 169, nz: 169 });
  g2.fill((x, z) => land.heightAt(x, z));
  g2.joinTo(g3, 256);
  const rb = ground.field.bounds;
  const G1 = 8;
  const margin = 280;
  const g1MinX = Math.floor((rb.minX - margin) / G1) * G1, g1MinZ = Math.floor((rb.minZ - margin) / G1) * G1;
  const g1 = new GridLevel({ minX: g1MinX, minZ: g1MinZ, cell: G1, nx: Math.ceil((rb.maxX + margin - g1MinX) / G1) + 1, nz: Math.ceil((rb.maxZ + margin - g1MinZ) / G1) + 1 });
  g1.fill((x, z) => ground.heightAt(x, z));
  g1.joinTo(g2, 96);
  const gap = roadGapGrid(g1, ground);
  const roadGap = (x: number, z: number): number => {
    const u = (x - g1.minX) / G1, v = (z - g1.minZ) / G1;
    if (u < 0 || v < 0 || u > g1.nx - 1 || v > g1.nz - 1) return 1e9;
    const i = Math.min(g1.nx - 2, Math.floor(u)), k = Math.min(g1.nz - 2, Math.floor(v));
    const fu = u - i, fv = v - k, o = k * g1.nx + i;
    return (gap[o]! * (1 - fu) + gap[o + 1]! * fu) * (1 - fv) + (gap[o + g1.nx]! * (1 - fu) + gap[o + g1.nx + 1]! * fu) * fv;
  };
  const ribbonCover = road.halfWidth + 30;
  for (let k = 0; k < g1.nz; k++) {
    for (let i = 0; i < g1.nx; i++) {
      const o = k * g1.nx + i;
      if (gap[o]! >= ribbonCover + 12) continue;
      g1.sink[o] = 1.4 * (1 - smooth01((gap[o]! - ribbonCover) / 12));
    }
  }
  const enclosure = (d: number): number => {
    for (const t of tunnels) if (d > t.from && d < t.to) return smooth01((Math.min(d - t.from, t.to - d) - 0.5) / 15.5);
    return 0;
  };
  const ribbon = buildRibbon(road, ground, { rowStep: settings.rowStep, chunkLength: 150, grid: g1, tunnels, viaducts, enclosure, solidCentre: () => false });

  // roadside kit, as buildLakeWorld plans it
  const BIN = 4;
  const bins = Math.ceil(road.length / BIN);
  const waterBeside = [new Uint8Array(bins), new Uint8Array(bins)];
  const fr = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };
  for (let b = 0; b < bins; b++) {
    road.frameAt((b + 0.5) * BIN, fr);
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? -1 : 1;
      for (const off of [7, 14, 22, 31, 40]) {
        const lat = sign * (road.halfWidth + off);
        if (land.heightAt(fr.px + fr.rx * lat, fr.pz + fr.rz * lat) < level + 0.3) { waterBeside[s]![b] = 1; break; }
      }
    }
  }
  const planRelief = {
    heightAt(distance: number, lateral: number): number {
      const h = ground.relief.heightAt(distance, lateral);
      const a = Math.abs(lateral);
      if (a > ground.bench + 2.2 && a < ground.bench + 9 && waterBeside[lateral > 0 ? 1 : 0]![Math.min(bins - 1, Math.max(0, Math.floor(road.wrap(distance) / BIN)))] === 1) return Math.min(h, -2.6);
      return h;
    },
  };
  const seed = sceneData.forest.seed;
  const plan = createDressingPlan(road, seed, {
    scene: 'mountain', relief: planRelief, shoulderWidth: sceneData.road.shoulderWidth, designSpeedKmh: 70,
    viaducts: [LAKE_GENERATED.viaduct], tunnels: [LAKE_GENERATED.tunnel], dryStoneWalls: false,
    rules: { railRadius: 42 },
  });
  const roadSurface = new RoadSurface(road, { ground: (x, z) => ground.heightAt(x, z), shoulderWidth: sceneData.road.shoulderWidth });
  const built = buildDressingGeometry(plan, roadSurface, DRESSING_TIERS[tier], seed, {});
  const boxes: ColliderBox[] = [];
  for (const { parts } of built.chunks.all()) boxes.push(...parts.colliders);
  const keepOut: KeepOut[] = occupiedStrips(plan).map((s) => ({ from: s.from, to: s.to, side: s.side, inner: s.inner, outer: s.outer }));
  keepOut.push({ from: LAKE_GENERATED.overlook - 18, to: LAKE_GENERATED.overlook + 18, side: 1, inner: 0, outer: 32 });
  const surface = (x: number, z: number): number => {
    const g = roadGap(x, z) - road.halfWidth;
    if (g >= 45) return g1.interp(x, z);
    const h = ground.heightAt(x, z);
    return g <= 30 ? h : h + (g1.interp(x, z) - h) * smooth01((g - 30) / 15);
  };
  const result: LakeColliders = {
    road, ribbon: ribbon.collider, boxes, spawnDistance: sceneData.road.spawnDistance ?? 60, tier,
    land, ground, grid: g1, roadGap, surface, ribbonResult: ribbon, keepOut, level,
  };
  cache.set(tier, result);
  return result;
}

export interface LakePlanting {
  records: SpeciesRecord[];
  chunks: Map<string, FloraBatch[]>;
  stats: PlacementStats;
}

const plantingCache = new Map<QualityTierName, LakePlanting>();

/** What the route plants round the lake at a tier (src/route/placement.ts, as buildLakeWorld calls it). */
export function lakePlanting(tier: QualityTierName): LakePlanting {
  const hit = plantingCache.get(tier);
  if (hit) return hit;
  const lake = lakeColliders(tier);
  const { land, grid: g1, road, roadGap, ground } = lake;
  const sceneData = lakeScene('day');
  const settings = TIERS[tier];
  const index: unknown = JSON.parse(readPublicText('assets/flora/index.json'));
  if (!isFloraIndex(index)) throw new Error('lakeworld: public/assets/flora/index.json is not a flora index');
  const records = [...index.species];
  const roadShoreCache = new Float32Array(360);
  for (let deg = 0; deg < 360; deg++) {
    let best = 1e9;
    const th = (deg * Math.PI) / 180;
    for (let s = 6; s < 420; s += 4) {
      const [x, z] = land.pointAt(th, s);
      if (roadGap(x, z) < 6) { best = s; break; }
    }
    roadShoreCache[deg] = best;
  }
  const overlook = LAKE_GENERATED.pads[LAKE_GENERATED.pads.length - 1] ?? road.sample(LAKE_GENERATED.overlook).position;
  const cover = new CoverMap({
    land, grid: g1, roadGap, seed: sceneData.forest.seed, treeLine: TREE_LINE, texel: 6, treeReach: settings.treeReach,
    roadShore: (deg) => roadShoreCache[((Math.round(deg) % 360) + 360) % 360]!,
    clearings: [{ x: overlook.x, z: overlook.z, radius: 50 }],
  });
  const placed = placeFlora({
    ground, cover, species: records.map(toSpecies), surface: lake.surface, roadGap, keepOut: lake.keepOut,
    tunnels: [LAKE_GENERATED.tunnel], viaducts: [LAKE_GENERATED.viaduct], seed: sceneData.forest.seed, density: settings.density, treeReach: settings.treeReach,
  });
  void road;
  const planting = { records, chunks: placed.chunks, stats: placed.stats };
  plantingCache.set(tier, planting);
  return planting;
}

/** The ribbon's drawn ground from 30 m beyond the paved edge to its outer edge (45 m), skirt left out. */
function outerVerge(ribbon: RibbonResult): { positions: Float32Array; indices: Uint32Array } {
  const pos: number[] = [];
  const idx: number[] = [];
  for (const c of ribbon.chunks) {
    const g = c.ground;
    if (!g) continue;
    const P = g.positions, S = g.surf, I = g.indices;
    const remap = new Map<number, number>();
    const v = (i: number): number => {
      let j = remap.get(i);
      if (j === undefined) { j = pos.length / 3; pos.push(P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!); remap.set(i, j); }
      return j;
    };
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t]!, b = I[t + 1]!, d = I[t + 2]!;
      if (S[a * 4]! < 29.99 || S[b * 4]! < 29.99 || S[d * 4]! < 29.99) continue;
      // the skirt hangs straight down: no area in plan
      const ax = P[b * 3]! - P[a * 3]!, az = P[b * 3 + 2]! - P[a * 3 + 2]!, bx = P[d * 3]! - P[a * 3]!, bz = P[d * 3 + 2]! - P[a * 3 + 2]!;
      if (Math.abs(ax * bz - az * bx) < 1e-4) continue;
      idx.push(v(a), v(b), v(d));
    }
  }
  return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
}

const g = (grid: GridLevel): string => `${grid.nx}×${grid.nz} vertices, ${grid.cell} m cells`;

/** The fine terrain grid's drawn cells (world.ts: not those wholly under the ribbon or in deep water). */
function gridSurface(lake: LakeColliders): { positions: Float32Array; indices: Uint32Array } {
  const g = lake.grid;
  const ribbonCover = lake.road.halfWidth + 30;
  const deep = lake.level - 3;
  const pos = new Float32Array(g.nx * g.nz * 3);
  for (let k = 0; k < g.nz; k++) {
    for (let i = 0; i < g.nx; i++) {
      const o = k * g.nx + i;
      pos[o * 3] = g.x(i); pos[o * 3 + 1] = g.heights[o]! - g.sink[o]!; pos[o * 3 + 2] = g.z(k);
    }
  }
  const covered = (i: number, k: number): boolean => lake.roadGap(g.x(i), g.z(k)) < ribbonCover - 2;
  const idx: number[] = [];
  for (let k = 0; k < g.nz - 1; k++) {
    for (let i = 0; i < g.nx - 1; i++) {
      const a = k * g.nx + i, b = a + 1, c = a + g.nx, d = c + 1;
      if (covered(i, k) && covered(i + 1, k) && covered(i, k + 1) && covered(i + 1, k + 1)) continue;
      const h = g.heights;
      if (h[a]! < deep && h[b]! < deep && h[c]! < deep && h[d]! < deep) continue;
      idx.push(a, c, b, b, c, d);
    }
  }
  return { positions: pos, indices: Uint32Array.from(idx) };
}

export interface LakeWorldOptions {
  /** buildLakeWorld's tier: ribbon rows, kit, planting density and reach (default 'low', as the older labs) */
  tier?: QualityTierName;
  /** the flora library's colliders where the route plants them (default false) */
  flora?: boolean;
  /** 'game' (default): the ground collider the game builds; 'full': plus the ground out to the drawn edge and the terrain grid beyond */
  terrain?: 'game' | 'full';
}

export interface LakeLab {
  physics: PhysicsContext;
  lake: LakeColliders;
  /** what a collider is: 'ground' (the ribbon), 'verge' and 'terrain' (the 'full' additions), the kit's kinds, or 'flora:<species>' */
  kindOf(handle: number): string | undefined;
  /** the flora record behind a collider */
  floraOf(handle: number): SpeciesRecord | undefined;
  floraColliders: number;
  /** sizes of the 'full' terrain's colliders */
  terrainStats: string;
}

/** A Rapier world holding the lake's colliders. */
export function lakePhysics(options: LakeWorldOptions = {}): LakeLab {
  const tier = options.tier ?? 'low';
  const lake = lakeColliders(tier);
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = PHYSICS_DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  const physics: PhysicsContext = { RAPIER, world, step: () => world.step() };
  const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  const kinds = new Map<number, string>();
  const flora = new Map<number, SpeciesRecord>();
  const ribbon = world.createCollider(RAPIER.ColliderDesc.trimesh(lake.ribbon.positions, lake.ribbon.indices, flags).setFriction(1.0).setRestitution(0));
  kinds.set(ribbon.handle, 'ground');
  let terrainStats = '';
  if (options.terrain === 'full') {
    const t0 = Date.now();
    const verge = outerVerge(lake.ribbonResult);
    kinds.set(world.createCollider(RAPIER.ColliderDesc.trimesh(verge.positions, verge.indices, flags).setFriction(1.0).setRestitution(0)).handle, 'verge');
    const t1 = Date.now();
    const grid = gridSurface(lake);
    kinds.set(world.createCollider(RAPIER.ColliderDesc.trimesh(grid.positions, grid.indices, flags).setFriction(1.0).setRestitution(0)).handle, 'terrain');
    terrainStats = `verge 30-45 m: ${verge.indices.length / 3} triangles (${t1 - t0} ms with the collider); grid: ${grid.indices.length / 3} triangles, ${g(lake.grid)} (${Date.now() - t1} ms with the collider); ribbon collider ${lake.ribbon.indices.length / 3} triangles`;
  }
  const dressing = createDressingColliders(physics, lake.boxes);
  let floraColliders = 0;
  if (options.flora) {
    const planting = lakePlanting(tier);
    const byId = new Map(planting.records.map((r, i) => [r.id, i] as const));
    const fc = new FloraColliders(physics);
    for (const [id, batches] of planting.chunks) {
      const packed = [];
      for (const batch of batches) {
        const i = byId.get(batch.species);
        if (i === undefined) continue;
        const r = planting.records[i]!;
        const keep = KIND_POLICY[r.kind].scattered ? FLORA_TIERS[tier].plantDensity : 1;
        const p = packBatch(batch, i, { radius: r.radius, height: r.height, keep });
        if (p) packed.push(p);
      }
      floraColliders += fc.add(id, packed, planting.records, (c, r) => { kinds.set(c.handle, `flora:${r.id}`); flora.set(c.handle, r); });
    }
  }
  return {
    physics, lake, floraColliders, terrainStats,
    kindOf: (h) => kinds.get(h) ?? dressing.kindOf(h),
    floraOf: (h) => flora.get(h),
  };
}
