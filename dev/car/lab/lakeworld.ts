// The lake route's physical world, built in Node the way src/route/world.ts (buildLakeWorld) builds
// it: the road's ribbon (pavement, channel, shoulder and the ground within reach, one trimesh) and
// the roadside kit's fixed boxes (guard rails, kerb ramps, walls, rock faces, posts). No GPU, no
// textures, no flora. Read-only use of the route and dressing lanes' modules; keep in step with
// buildLakeWorld by hand (lines "road and ground" .. "roadside kit").
import RAPIER from '@dimforge/rapier3d-compat';
import { SOLVER_ITERATIONS } from '../../../src/app/physics';
import { PHYSICS_DT, type PhysicsContext, type QualityTierName } from '../../../src/app/types';
import { LAKE_GENERATED, LAKE_LANDFORM, lakeScene } from '../../../src/config/scene-lake';
import { DRESSING_TIERS, createDressingPlan } from '../../../src/dressing';
import { buildDressingGeometry, createDressingColliders } from '../../../src/dressing/dressing';
import type { ColliderBox } from '../../../src/dressing/mesh-builder';
import { RoadSurface } from '../../../src/dressing/road-profile';
import { CORRIDOR, LakeGround, type Span } from '../../../src/route/ground';
import { createLandform } from '../../../src/route/landform';
import { buildRibbon } from '../../../src/route/road-ribbon';
import { GridLevel } from '../../../src/route/terrain-grid';
import { type CatmullRomRoadPath, createRoadPath } from '../../../src/world/road-path';

const ROW_STEP: Record<QualityTierName, number> = { low: 2.5, medium: 2, high: 1.5, ultra: 1.5 };
const smooth01 = (t: number): number => { const c = t <= 0 ? 0 : t >= 1 ? 1 : t; return c * c * (3 - 2 * c); };

export interface LakeColliders {
  road: CatmullRomRoadPath;
  ribbon: { positions: Float32Array; indices: Uint32Array };
  boxes: ColliderBox[];
  spawnDistance: number;
}

let cached: LakeColliders | null = null;

/** The lake's colliders as plain data (built once per process; about a second of work). */
export function lakeColliders(): LakeColliders {
  if (cached) return cached;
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
  // only the sink under the ribbon matters to the collider (its outer edge is drawn onto g1)
  const ribbonCover = road.halfWidth + 30;
  for (let k = 0; k < g1.nz; k++) {
    for (let i = 0; i < g1.nx; i++) {
      const b = ground.field.nearest(g1.x(i), g1.z(k), CORRIDOR.reach);
      const gap = b ? b.gap : 1e9;
      if (gap >= ribbonCover + 12) continue;
      g1.sink[k * g1.nx + i] = 1.4 * (1 - smooth01((gap - ribbonCover) / 12));
    }
  }
  const enclosure = (d: number): number => {
    for (const t of tunnels) if (d > t.from && d < t.to) return smooth01((Math.min(d - t.from, t.to - d) - 0.5) / 15.5);
    return 0;
  };
  const ribbon = buildRibbon(road, ground, { rowStep: ROW_STEP.low, chunkLength: 150, grid: g1, tunnels, viaducts, enclosure, solidCentre: () => false });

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
  const surface = new RoadSurface(road, { ground: (x, z) => ground.heightAt(x, z), shoulderWidth: sceneData.road.shoulderWidth });
  const built = buildDressingGeometry(plan, surface, DRESSING_TIERS.low, seed, {});
  const boxes: ColliderBox[] = [];
  for (const { parts } of built.chunks.all()) boxes.push(...parts.colliders);
  cached = { road, ribbon: ribbon.collider, boxes, spawnDistance: sceneData.road.spawnDistance ?? 60 };
  return cached;
}

/** A Rapier world holding the lake's colliders. */
export function lakePhysics(): { physics: PhysicsContext; lake: LakeColliders; kindOf(handle: number): string | undefined } {
  const lake = lakeColliders();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = PHYSICS_DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  const physics: PhysicsContext = { RAPIER, world, step: () => world.step() };
  const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  const ribbon = world.createCollider(RAPIER.ColliderDesc.trimesh(lake.ribbon.positions, lake.ribbon.indices, flags).setFriction(1.0).setRestitution(0));
  const dressing = createDressingColliders(physics, lake.boxes);
  return { physics, lake, kindOf: (h) => (h === ribbon.handle ? 'ground' : dressing.kindOf(h)) };
}
