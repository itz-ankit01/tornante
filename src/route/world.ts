/**
 * buildLakeWorld: the lake route (Phase 2b) — the landform with the road built into it, the
 * lake, the wet road, the roadside kit placed from the road and the terrain, and the planting
 * handed to the flora library. Returns the WorldHandle the game drives.
 *
 * Layout comes from code (terrain, road, placement); what things are made of comes from scanned
 * materials and the flora library's models.
 */
import {
  BufferAttribute, BufferGeometry, ClampToEdgeWrapping, DataTexture, Group, LinearFilter, Mesh, MeshBasicNodeMaterial, NoColorSpace, type PerspectiveCamera, RGBAFormat,
  type Scene, Sphere, type Texture, UnsignedByteType, Vector3,
} from 'three/webgpu';
import type { AssetLoader, PhysicsContext, QualityTierName, SceneData, Vec3, WorldHandle } from '../app/types';
import { LAKE_GENERATED, LAKE_LANDFORM, LAKE_MOODS, LAKE_SECTIONS, LAKE_VILLAGE, LAKE_VILLAGES, lakeMoodOf, type LakeSectionId } from '../config/scene-lake';
import { buildDressing, cutProfile, occupiedStrips, type DressingHandle } from '../dressing';
import { createFlora, FLORA_TIERS, type Flora } from '../flora';
import { createRoadPath, type CatmullRomRoadPath } from '../world/road-path';
import { CoverMap } from './cover';
import { createFarTrees, layoutFarTrees } from './far-trees';
import { CORRIDOR, LakeGround, type Span } from './ground';
import { createLandform, type Landform } from './landform';
import { placeLamps, type LakeLamp } from './lights';
import { createLakeRoadMaterial } from './materials/road-material';
import { createTerrainMaterial } from './materials/terrain-material';
import { claddingChunks, layoutCladding } from './cladding';
import { placeFlora, type PlacementStats } from './placement';
import { buildRibbon, type AsphaltArrays } from './road-ribbon';
import { buildGridTile, GridLevel, insideRect, type TileArrays } from './terrain-grid';
import { createBoats, layoutBoats, type Boats } from './boats';
import { addRoadsideColliders, createRoadside, HAMLET_SPAN, planRoadside, type Roadside, type RoadsidePlan } from './roadside';
import { createStartLine, type StartLine } from './start-line';
import { createVillage, villageLamps, type Village, type VillagePlacement } from './village';
import VILLAGE_DATA from './village-data.json' with { type: 'json' };
import { createWater } from './water';

export interface LakeWorldContext {
  scene: Scene;
  physics: PhysicsContext;
  sceneData: SceneData;
  assets: AssetLoader;
  tier: QualityTierName;
  /** loading progress, 0..1, with a short label */
  onProgress?: (fraction: number, label: string) => void;
  /**
   * Draws the far-shore lights (the render lane's `createLamps`). Without it the world still
   * lists them in `lamps` and nothing is drawn.
   */
  createLamps?: (lamps: readonly LakeLamp[]) => unknown;
  /** leave the roadside kit, the planting or the scenery models (the village) out (dev pages, tests) */
  skip?: { dressing?: boolean; flora?: boolean; scenery?: boolean };
}

export interface LakeWorldStats {
  buildMs: Record<string, number>;
  road: { length: number; chunks: number; rows: number };
  terrain: { tiles: number; triangles: number; ribbonTriangles: number; colliderTriangles: number };
  dressing: ReturnType<DressingHandle['stats']> | null;
  flora: ReturnType<Flora['stats']> | null;
  placement: PlacementStats | null;
  lamps: number;
  /** cards standing in for the woods beyond the planted trees */
  farTrees: number;
  /** the far-shore village: triangles of the level drawn now (0 while it is not loaded) and its lit windows */
  village: { triangles: number; windows: number };
  /** the boats on the lake and where each is now (empty while they are not loaded) */
  boats: { kind: string; sailing: boolean; x: number; z: number }[];
  /** the roadside: placings drawn per model (near, far), their triangles, models that failed (null when left out) */
  roadside: ReturnType<Roadside['stats']> | null;
  /** bytes of the textures this world asked the loader for (small variants) */
  textureIds: readonly string[];
}

export interface LakeSection {
  id: LakeSectionId;
  name: string;
  /** road distance where it begins, metres */
  from: number;
}

export interface LakeWorld extends WorldHandle {
  readonly road: CatmullRomRoadPath;
  readonly root: Group;
  readonly ground: LakeGround;
  readonly landform: Landform;
  readonly dressing: DressingHandle | null;
  readonly flora: Flora | null;
  readonly sections: readonly LakeSection[];
  /** the far-shore lights and the village's windows, as the render lane's LampSpec */
  readonly lamps: readonly LakeLamp[];
  /** the village on the far shore (null until loaded, or when left out) */
  readonly village: Village | null;
  /** the boats, moored and sailing (null when left out or not loaded) */
  readonly boats: Boats | null;
  /** houses, farms, the hamlet and the things along the road (null when the scenery is left out) */
  readonly roadside: Roadside | null;
  /** the start/finish line: painted chequers and two timing posts */
  readonly startLine: StartLine;
  /** how far the scene asks to see: the camera's far plane must reach this, metres */
  readonly viewDistance: number;
  stats(): LakeWorldStats;
  /** the surface a car stands on at a world point: pavement, terrain, never below the water */
  heightAt(x: number, z: number): number;
  /** the section the road distance lies in */
  sectionAt(distance: number): LakeSection;
  /** 0 in the open … 1 deep in the tunnel, for dimming the sky's light there */
  enclosureAt(distance: number): number;
  /** the camera the planting's levels of detail follow (otherwise taken from the render pass) */
  setCamera(camera: PerspectiveCamera): void;
  dispose(): void;
}

/** The far plane the lake scene needs: the peaks stand up to 9 km away. */
export const LAKE_VIEW_DISTANCE = 12_000;

const TEXTURES = {
  meadowDiff: 'rocky_terrain_02/diff', meadowNao: 'rocky_terrain_02/nao',
  floorDiff: 'forrest_ground_01/diff', floorNao: 'forrest_ground_01/nao',
  needleDiff: 'forrest_ground_03/diff',
  rockDiff: 'aerial_rocks_02/diff', rockNao: 'aerial_rocks_02/nao',
  asphaltDiff: 'asphalt_02/diff', asphaltNr: 'asphalt_02/nr',
} as const;
/** The road's own layers (verge lane, road-material.ts): detail, macro, worn paint, leaves at the edges. */
const ROAD_LAYERS = { detail: 'road_detail/nr', macro: 'road_macro/m', lines: 'road_lines/opacity', leaves: 'dry_decay_leaves/diff' } as const;

interface TierSettings {
  /** multiplies every planting density */
  density: number;
  /** real trees are planted out to this distance from the road, metres */
  treeReach: number;
  /** metres between the rows of the road's ribbon */
  rowStep: number;
  /** scales the flora library's level-of-detail distances (the scene holds far more trees than its tiers assume) */
  floraDetail: number;
  /** metres between the far woods' cards inside the cover map (1.8 times as far apart outside it) */
  farCell: number;
  /** anisotropic filtering of the ground's scanned colour maps (their normal maps take half, the asphalt double) */
  anisotropy: number;
}
const TIERS: Readonly<Record<QualityTierName, TierSettings>> = {
  low: { density: 0.5, treeReach: 220, rowStep: 2.5, floraDetail: 0.5, farCell: 14, anisotropy: 1 },
  medium: { density: 0.75, treeReach: 300, rowStep: 2, floraDetail: 0.55, farCell: 11, anisotropy: 2 },
  high: { density: 1, treeReach: 380, rowStep: 2, floraDetail: 0.62, farCell: 9, anisotropy: 4 },
  ultra: { density: 1.15, treeReach: 480, rowStep: 2, floraDetail: 0.9, farCell: 8, anisotropy: 8 },
};

const SNOW_LINE = 880;
const TREE_LINE = 640;
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const smooth01 = (t: number): number => { const c = t <= 0 ? 0 : t >= 1 ? 1 : t; return c * c * (3 - 2 * c); };
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function groundGeometry(a: { positions: Float32Array; normals: Float32Array; surf: Float32Array; indices: Uint32Array }): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(a.positions, 3));
  g.setAttribute('normal', new BufferAttribute(a.normals, 3));
  const n = a.positions.length / 3;
  const uv = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { uv[i * 2] = a.positions[i * 3]!; uv[i * 2 + 1] = a.positions[i * 3 + 2]!; }
  g.setAttribute('uv', new BufferAttribute(uv, 2));
  g.setAttribute('aSurf', new BufferAttribute(a.surf, 4));
  g.setIndex(new BufferAttribute(a.indices, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

function asphaltGeometry(a: AsphaltArrays): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(a.positions, 3));
  g.setAttribute('normal', new BufferAttribute(a.normals, 3));
  g.setAttribute('uv', new BufferAttribute(a.uvs, 2));
  g.setAttribute('aRoad', new BufferAttribute(a.road, 2));
  g.setIndex(new BufferAttribute(a.indices, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** Distance to the road over a grid: exact near it, a chamfer distance further out. */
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

export async function buildLakeWorld(ctx: LakeWorldContext): Promise<LakeWorld> {
  const { scene, physics, sceneData, assets, tier } = ctx;
  const settings = TIERS[tier];
  const timings: Record<string, number> = {};
  let t0 = now();
  const mark = (name: string): void => { const t = now(); timings[name] = Math.round(t - t0); t0 = t; };
  const progress = async (fraction: number, label: string): Promise<void> => {
    ctx.onProgress?.(fraction, label);
    await pause(); // let the loading screen draw
  };

  const root = new Group();
  root.name = 'route';
  await progress(0.02, 'Surveying the road');

  // ---------------------------------------------------------------- road and ground
  const road = createRoadPath(sceneData.road);
  const land = createLandform(LAKE_LANDFORM);
  const level = sceneData.water?.level ?? land.level;
  const tunnels: Span[] = [LAKE_GENERATED.tunnel];
  const viaducts: Span[] = [LAKE_GENERATED.viaduct];
  const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: sceneData.road.shoulderWidth, tunnels, viaducts, level });
  mark('ground');

  // textures load while the terrain is worked out
  const tex = (id: string, colorSpace: 'srgb' | 'linear'): Promise<Texture> => assets.texture(id, { colorSpace });
  const texturesReady = Promise.all([
    tex(TEXTURES.meadowDiff, 'srgb'), tex(TEXTURES.meadowNao, 'linear'), tex(TEXTURES.floorDiff, 'srgb'), tex(TEXTURES.floorNao, 'linear'), tex(TEXTURES.needleDiff, 'srgb'),
    tex(TEXTURES.rockDiff, 'srgb'), tex(TEXTURES.rockNao, 'linear'), tex(TEXTURES.asphaltDiff, 'srgb'), tex(TEXTURES.asphaltNr, 'linear'),
  ]);
  texturesReady.catch(() => undefined); // reported where it is awaited
  // the road's own layers (verge lane, road-material.ts): fine aggregate, long-range stains, worn paint, leaves at the edges
  const roadLayersReady = Promise.all([tex(ROAD_LAYERS.detail, 'linear'), tex(ROAD_LAYERS.macro, 'linear'), tex(ROAD_LAYERS.lines, 'linear'), tex(ROAD_LAYERS.leaves, 'srgb')]);
  roadLayersReady.catch(() => undefined);
  // the village on the far shore streams in beside everything else; the road does not wait for it
  const villagePlacements: VillagePlacement[] = LAKE_VILLAGES.map((v) => ({ x: v.x, z: v.z, y: level - v.sink, rotationDeg: v.rotationDeg }));
  const villageReady: Promise<Village | null> = ctx.skip?.scenery === true
    ? Promise.resolve(null)
    : createVillage({ placements: villagePlacements, assets }).catch((error: unknown) => {
      console.warn('[route] the village did not load; the far shore has no village', error);
      return null;
    });

  // ---------------------------------------------------------------- terrain grids
  await progress(0.06, 'Raising the mountains');
  const { cx, cz } = LAKE_LANDFORM.lake;
  const g3 = new GridLevel({ minX: cx - 6976, minZ: cz - 6976, cell: 64, nx: 219, nz: 219 });
  g3.fill((x, z) => land.heightAt(x, z));
  const g2 = new GridLevel({ minX: cx - 2688, minZ: cz - 2688, cell: 32, nx: 169, nz: 169 });
  g2.fill((x, z) => land.heightAt(x, z));
  g2.joinTo(g3, 256);
  mark('farGrids');
  await progress(0.14, 'Shaping the shore');
  const rb = ground.field.bounds;
  const G1 = 8;
  const margin = 280;
  const g1MinX = Math.floor((rb.minX - margin) / G1) * G1, g1MinZ = Math.floor((rb.minZ - margin) / G1) * G1;
  const g1 = new GridLevel({ minX: g1MinX, minZ: g1MinZ, cell: G1, nx: Math.ceil((rb.maxX + margin - g1MinX) / G1) + 1, nz: Math.ceil((rb.maxZ + margin - g1MinZ) / G1) + 1 });
  g1.fill((x, z) => ground.heightAt(x, z));
  g1.joinTo(g2, 96);
  const gap = roadGapGrid(g1, ground);
  mark('nearGrid');
  /** distance from the road's centre line anywhere near the lake (bilinear on the fine grid) */
  const roadGap = (x: number, z: number): number => {
    const u = (x - g1.minX) / G1, v = (z - g1.minZ) / G1;
    if (u < 0 || v < 0 || u > g1.nx - 1 || v > g1.nz - 1) return 1e9;
    const i = Math.min(g1.nx - 2, Math.floor(u)), k = Math.min(g1.nz - 2, Math.floor(v));
    const fu = u - i, fv = v - k, o = k * g1.nx + i;
    return (gap[o]! * (1 - fu) + gap[o + 1]! * fu) * (1 - fv) + (gap[o + g1.nx]! * (1 - fu) + gap[o + g1.nx + 1]! * fu) * fv;
  };
  // the fine grid lies under the road's own ribbon of ground: sunk there, and not drawn where wholly covered
  const ribbonCover = road.halfWidth + 30; // the ribbon is on the grid's own surface from here out
  const covered = new Uint8Array(g1.nx * g1.nz);
  for (let k = 0; k < g1.nz; k++) {
    for (let i = 0; i < g1.nx; i++) {
      const o = k * g1.nx + i;
      if (gap[o]! >= ribbonCover + 12) continue;
      g1.sink[o] = 1.4 * (1 - smooth01((gap[o]! - ribbonCover) / 12));
      if (gap[o]! < ribbonCover - 2) covered[o] = 1;
    }
  }
  g2.sinkUnder(g1.rect, 64, 5);
  g3.sinkUnder(g2.rect, 192, 16);
  mark('sinks');

  // ---------------------------------------------------------------- the road's ribbon
  await progress(0.24, 'Building the road bed');
  const enclosure = (d: number): number => {
    for (const t of tunnels) if (d > t.from && d < t.to) return smooth01((Math.min(d - t.from, t.to - d) - 0.5) / 15.5);
    return 0;
  };
  // no overtaking through bends tighter than 170 m (and 35 m either side), nor in the tunnel
  const solid = new Uint8Array(Math.ceil(road.length / 2) + 1);
  for (let i = 0; i < solid.length; i++) {
    const d = i * 2;
    if (Math.abs(road.sample(d).curvature) > 1 / 170 || tunnels.some((t) => d > t.from - 20 && d < t.to + 20)) {
      for (let j = -17; j <= 17; j++) solid[(((i + j) % solid.length) + solid.length) % solid.length] = 1;
    }
  }
  const ribbon = buildRibbon(road, ground, {
    rowStep: settings.rowStep, chunkLength: 150, grid: g1, tunnels, viaducts, enclosure,
    solidCentre: (d) => solid[Math.min(solid.length - 1, Math.round(d / 2))] === 1,
  });
  mark('ribbon');
  await progress(0.34, 'Building the road bed');
  {
    const { RAPIER, world } = physics;
    const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
    world.createCollider(RAPIER.ColliderDesc.trimesh(ribbon.collider.positions, ribbon.collider.indices, flags).setFriction(1.0).setRestitution(0));
  }
  mark('collider');
  // the start/finish line the game modes time the lap at
  const startLine = createStartLine({ road, pavedHeight: (y, lateral) => ground.pavedHeight(y, lateral), spawnDistance: sceneData.road.spawnDistance, shoulderWidth: sceneData.road.shoulderWidth, physics });
  root.add(startLine.group);

  // ---------------------------------------------------------------- roadside kit
  await progress(0.4, 'Setting the roadside');
  let dressing: DressingHandle | null = null;
  if (ctx.skip?.dressing !== true) {
    // A guardrail belongs wherever the lake lies beside the road, however gently the bank falls
    // to it. The kit plans rails from drops, so its planner is shown a drop there (the builders
    // still stand everything on the real ground).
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
        // no guard rail through the hamlet: gentle ground, garden walls and front yards along the road
        const along = road.wrap(distance);
        if (along > HAMLET_SPAN.from - 6 && along < HAMLET_SPAN.to + 6 && a < 30) return Math.max(h, -0.8);
        if (a > ground.bench + 2.2 && a < ground.bench + 9 && waterBeside[lateral > 0 ? 1 : 0]![Math.min(bins - 1, Math.max(0, Math.floor(road.wrap(distance) / BIN)))] === 1) return Math.min(h, -2.6);
        return h;
      },
    };
    dressing = await buildDressing({
      scene, road, physics, tier, seed: sceneData.forest.seed,
      ground: (x, z) => ground.heightAt(x, z),
      planOptions: {
        scene: 'mountain', relief: planRelief, shoulderWidth: sceneData.road.shoulderWidth, designSpeedKmh: 70,
        viaducts: [LAKE_GENERATED.viaduct], tunnels: [LAKE_GENERATED.tunnel], dryStoneWalls: false,
        // rails for the water and for real drops, and round the hairpins; not round every easy bend
        rules: { railRadius: 42, verges: LAKE_MOODS[lakeMoodOf(sceneData)].surroundings === 'green' },
      },
      addToScene: false,
      // scanned cliffs stand in front of the kit's faces (cladding.ts)
      rockSetBack: ctx.skip?.flora === true ? 0 : 1.3,
      // by day the evening's dark stone went black wherever the sun did not reach it
      rockTone: LAKE_MOODS[lakeMoodOf(sceneData)].surroundings === 'green' ? 1.6 : 1,
    });
    root.add(dressing.root);
    // the kit sets its tunnel lamps against the sun, and this sun is a weak evening one: turned up,
    // the bore is lit as a road tunnel is
    dressing.setLampIntensity(7);
  }
  mark('dressing');

  // ---------------------------------------------------------------- houses and life along the road (roadside lane)
  // where everything stands, on the ground as drawn (the same blend as `surface` below); solid at once
  const roadsidePlan: RoadsidePlan | null = ctx.skip?.scenery === true ? null : planRoadside({
    road, level, seed: sceneData.forest.seed, bench: ground.bench, strips: dressing ? occupiedStrips(dressing.plan) : [],
    height: (x, z) => {
      const g = roadGap(x, z) - road.halfWidth;
      if (g >= 45) return g1.interp(x, z);
      const h = ground.heightAt(x, z);
      return g <= 30 ? h : h + (g1.interp(x, z) - h) * smooth01((g - 30) / 15);
    },
  });
  if (roadsidePlan) addRoadsideColliders(roadsidePlan, physics);
  mark('roadsidePlan');

  // ---------------------------------------------------------------- what grows where
  await progress(0.56, 'Planting the woods');
  const roadShoreCache = new Float32Array(360);
  for (let deg = 0; deg < 360; deg++) {
    // distance outside the shore of the innermost stretch of road at this bearing
    let best = 1e9;
    const th = (deg * Math.PI) / 180;
    for (let s = 6; s < 420; s += 4) {
      const [x, z] = land.pointAt(th, s);
      if (roadGap(x, z) < 6) { best = s; break; }
    }
    roadShoreCache[deg] = best;
  }
  // the overlook's clearing lies over its lay-by (the last of the ledges), wide enough that the view down the lake is open
  const overlook = LAKE_GENERATED.pads[LAKE_GENERATED.pads.length - 1] ?? road.sample(LAKE_GENERATED.overlook).position;
  const surroundings = LAKE_MOODS[lakeMoodOf(sceneData)].surroundings;
  const cover = new CoverMap({
    land, grid: g1, roadGap, seed: sceneData.forest.seed, treeLine: TREE_LINE, texel: 6, treeReach: settings.treeReach,
    roadShore: (deg) => roadShoreCache[((Math.round(deg) % 360) + 360) % 360]!,
    clearings: [{ x: overlook.x, z: overlook.z, radius: 50 }],
    // nothing grows through the village's houses
    masks: [(x, z) => land.insertCore(x, z), ...(roadsidePlan ? [roadsidePlan.treeMask] : [])],
  });
  const coverTexture = new DataTexture(cover.data, cover.nx, cover.nz, RGBAFormat, UnsignedByteType);
  coverTexture.name = 'route/cover';
  coverTexture.colorSpace = NoColorSpace;
  coverTexture.wrapS = coverTexture.wrapT = ClampToEdgeWrapping;
  coverTexture.minFilter = LinearFilter;
  coverTexture.magFilter = LinearFilter;
  coverTexture.generateMipmaps = false;
  coverTexture.needsUpdate = true;
  mark('cover');

  // ---------------------------------------------------------------- materials and meshes
  await progress(0.6, 'Laying the ground');
  const [meadowDiff, meadowNao, floorDiff, floorNao, needleDiff, rockDiff, rockNao, asphaltDiff, asphaltNr] = await texturesReady;
  // The ground is seen at a grazing angle nearly everywhere and its material reads these maps
  // some fifteen times a pixel, so the filtering is set by tier (the loader's default is 8).
  const filter = (t: Texture, anisotropy: number): void => {
    const a = Math.max(1, Math.min(8, Math.round(anisotropy)));
    if (t.anisotropy === a) return;
    t.anisotropy = a;
    t.needsUpdate = true;
  };
  for (const t of [meadowDiff, floorDiff, needleDiff, rockDiff]) filter(t, settings.anisotropy);
  for (const t of [meadowNao, floorNao, rockNao]) filter(t, settings.anisotropy / 2);
  filter(asphaltDiff, settings.anisotropy * 2);
  filter(asphaltNr, settings.anisotropy);
  mark('textures');
  const terrain = createTerrainMaterial(
    { meadowDiff, meadowNao, floorDiff, floorNao, needleDiff, rockDiff, rockNao, cover: coverTexture },
    { coverRect: [cover.rect.minX, cover.rect.minZ, cover.rect.maxX - cover.rect.minX, cover.rect.maxZ - cover.rect.minZ], waterLevel: level, snowLine: SNOW_LINE, treeLine: TREE_LINE, wetness: sceneData.wetness ?? 0, surroundings },
  );
  // the painted woods take over where the library's impostors fade out
  terrain.setCanopyFade(FLORA_TIERS[tier].far * settings.floraDetail * 0.55, FLORA_TIERS[tier].far * settings.floraDetail * 0.95);
  // ...and from there on the woods stand as cards, as they do wherever no real trees were planted
  const farTrees = createFarTrees(layoutFarTrees({ inner: g1, outer: g2, cover, level, treeLine: TREE_LINE, seed: sceneData.forest.seed, cellIn: settings.farCell, cellOut: settings.farCell * 1.8 }), { surroundings });
  farTrees.setFade(FLORA_TIERS[tier].far * settings.floraDetail * 0.8, FLORA_TIERS[tier].far * settings.floraDetail * 1.1);
  root.add(farTrees.group);
  mark('farTrees');
  const mask = dressing?.puddleMask();
  const [roadDetail, roadMacro, roadLines, roadLeaves] = await roadLayersReady;
  for (const t of [roadDetail, roadLines]) filter(t, settings.anisotropy * 2);
  filter(roadLeaves, settings.anisotropy);
  const roadMat = createLakeRoadMaterial({ asphaltDiff, asphaltNr, detail: roadDetail, macro: roadMacro, lines: roadLines, leaves: roadLeaves }, {
    halfWidth: road.halfWidth, length: road.length, wetness: sceneData.wetness ?? 0,
    puddles: mask ? { texture: mask.texture, from: mask.from, length: mask.length } : undefined,
  });

  let tiles = 0, terrainTriangles = 0, ribbonTriangles = 0;
  const addGround = (name: string, a: TileArrays | { positions: Float32Array; normals: Float32Array; surf: Float32Array; indices: Uint32Array }, receiveShadow: boolean): Mesh => {
    const mesh = new Mesh(groundGeometry(a), terrain.material);
    mesh.name = name;
    mesh.receiveShadow = receiveShadow;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    root.add(mesh);
    return mesh;
  };
  const roadGroup = new Group();
  roadGroup.name = 'route/road';
  ribbon.chunks.forEach((c, i) => {
    const a = new Mesh(asphaltGeometry(c.asphalt), roadMat.material);
    a.name = `route/asphalt-${i}`;
    a.receiveShadow = true;
    a.castShadow = false;
    a.matrixAutoUpdate = false;
    roadGroup.add(a);
    if (c.ground) {
      addGround(`route/verge-${i}`, c.ground, true);
      ribbonTriangles += c.ground.indices.length / 3;
    }
  });
  root.add(roadGroup);
  // the fine grid, in tiles; cells wholly under the ribbon or under deep water are left out
  const deep = level - 3;
  const TILE = 96;
  for (let k0 = 0; k0 < g1.nz - 1; k0 += TILE) {
    for (let i0 = 0; i0 < g1.nx - 1; i0 += TILE) {
      const tile = buildGridTile(g1, i0, Math.min(g1.nx - 1, i0 + TILE), k0, Math.min(g1.nz - 1, k0 + TILE), {
        hidden: (i, k) => {
          const o = k * g1.nx + i;
          if (covered[o] === 1 && covered[o + 1] === 1 && covered[o + g1.nx] === 1 && covered[o + g1.nx + 1] === 1) return true;
          const h = g1.heights;
          return h[o]! < deep && h[o + 1]! < deep && h[o + g1.nx]! < deep && h[o + g1.nx + 1]! < deep;
        },
        roadGap: (i, k) => Math.max(0, gap[k * g1.nx + i]! - road.halfWidth),
        skirt: 3,
      });
      if (!tile) continue;
      addGround(`route/ground-${i0}-${k0}`, tile, true);
      tiles++;
      terrainTriangles += tile.indices.length / 3;
    }
  }
  // The fine grid is solid too, wherever it is drawn: the road bed's collider ends 45 m beyond
  // the paved edge, and a car driven further into the wood used to fall through the world there
  // (dev/car/lab/offwood.lab.ts: 7 of 65 off-road drives). Same cells as the tiles above, same
  // diagonal as buildGridTile; about 80k triangles at Medium, built once.
  {
    const positions = new Float32Array(g1.nx * g1.nz * 3);
    for (let k = 0; k < g1.nz; k++) {
      for (let i = 0; i < g1.nx; i++) {
        const o = k * g1.nx + i;
        positions[o * 3] = g1.x(i);
        positions[o * 3 + 1] = g1.heights[o]! - g1.sink[o]!;
        positions[o * 3 + 2] = g1.z(k);
      }
    }
    const indices: number[] = [];
    const h = g1.heights;
    for (let k = 0; k < g1.nz - 1; k++) {
      for (let i = 0; i < g1.nx - 1; i++) {
        const a = k * g1.nx + i, b = a + 1, c = a + g1.nx, d = c + 1;
        if (covered[a] === 1 && covered[b] === 1 && covered[c] === 1 && covered[d] === 1) continue;
        if (h[a]! < deep && h[b]! < deep && h[c]! < deep && h[d]! < deep) continue;
        indices.push(a, c, b, b, c, d);
      }
    }
    if (indices.length > 0) {
      const { RAPIER, world } = physics;
      const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
      world.createCollider(RAPIER.ColliderDesc.trimesh(positions, Uint32Array.from(indices), flags).setFriction(1.0).setRestitution(0));
    }
  }
  // the coarser levels: only what the finer level does not cover, in a few big tiles
  const coarse = (lvl: GridLevel, finer: GridLevel, band: number, name: string, split: number, skirt: number): void => {
    const fr = finer.rect;
    const stepI = Math.ceil((lvl.nx - 1) / split), stepK = Math.ceil((lvl.nz - 1) / split);
    for (let k0 = 0; k0 < lvl.nz - 1; k0 += stepK) {
      for (let i0 = 0; i0 < lvl.nx - 1; i0 += stepI) {
        const tile = buildGridTile(lvl, i0, Math.min(lvl.nx - 1, i0 + stepI), k0, Math.min(lvl.nz - 1, k0 + stepK), {
          hidden: (i, k) => {
            // every corner well inside the finer level's footprint: it is drawn there instead
            const m = band + lvl.cell;
            return insideRect(fr, lvl.x(i), lvl.z(k)) > m && insideRect(fr, lvl.x(i + 1), lvl.z(k)) > m && insideRect(fr, lvl.x(i), lvl.z(k + 1)) > m && insideRect(fr, lvl.x(i + 1), lvl.z(k + 1)) > m;
          },
          skirt,
        });
        if (!tile) continue;
        addGround(`route/${name}-${i0}-${k0}`, tile, false);
        tiles++;
        terrainTriangles += tile.indices.length / 3;
      }
    }
  };
  coarse(g2, g1, 64, 'hills', 2, 0);
  coarse(g3, g2, 192, 'peaks', 2, 60);
  mark('meshes');

  // ---------------------------------------------------------------- the lake
  const lr = LAKE_LANDFORM.lake;
  const water = createWater({
    level,
    color: sceneData.water?.color ?? '#16303a',
    clarity: sceneData.water?.clarity ?? 0.4,
    waveHeight: sceneData.water?.waveHeight ?? 0.06,
    rect: { minX: lr.cx - lr.a * 1.75, maxX: lr.cx + lr.a * 1.3, minZ: lr.cz - lr.b * 1.3, maxZ: lr.cz + lr.b * 1.3 },
    depthAt: (x, z) => level - land.heightAt(x, z),
    seed: sceneData.forest.seed,
  });
  // a light evening breeze off the valley
  water.setWind(0.3, ((sceneData.sun.azimuthDeg + 180) * Math.PI) / 180);
  root.add(water.mesh);
  mark('water');

  // ---------------------------------------------------------------- the planting
  await progress(0.7, 'Planting the woods');
  /** height of the drawn terrain: the ribbon near the road, the grid's own triangles further out */
  const surface = (x: number, z: number): number => {
    const g = roadGap(x, z) - road.halfWidth;
    if (g >= 45) return g1.interp(x, z);
    const h = ground.heightAt(x, z);
    return g <= 30 ? h : h + (g1.interp(x, z) - h) * smooth01((g - 30) / 15);
  };
  let flora: Flora | null = null;
  let placement: PlacementStats | null = null;
  if (ctx.skip?.flora !== true) {
    try {
      flora = await createFlora({ scene, assets, tier, physics, wetness: sceneData.wetness ?? 0.5, palette: surroundings, onProgress: (f) => ctx.onProgress?.(0.7 + 0.18 * f, 'Planting the woods') });
    } catch (error) {
      // the road is drivable without its trees: say so and carry on
      console.warn('[route] the flora library did not load; the scene has no planting', error);
    }
    mark('floraLibrary');
    if (flora) {
      const keepOut = dressing ? occupiedStrips(dressing.plan).map((s) => ({ from: s.from, to: s.to, side: s.side, inner: s.inner, outer: s.outer })) : [];
      // (trees keep clear of a cutting's top edge; grass grows right up to it and hangs over)
      const grassKeepOut = dressing ? occupiedStrips(dressing.plan).map((s) => ({ from: s.from, to: s.to, side: s.side, inner: s.inner, outer: s.kind === 'rockFace' ? Math.max(s.inner, s.outer - 3) : s.outer })) : [];
      // the lay-by at the overlook is kept clear: cars stand there (gravel, laid by roadside/layout.ts; grass grows beyond it)
      const layBy = { from: LAKE_GENERATED.overlook - 18, to: LAKE_GENERATED.overlook + 18, side: 1 as const, inner: 0, outer: 11 };
      keepOut.push(layBy);
      grassKeepOut.push(layBy);
      // nature lane: the ground cover (grass, ferns, herbs, flowers) grows on the GPU all round the
      // camera on a raster of the drawn ground (src/flora/cover-field.ts), not one by one here
      // (in the autumn evening too, in its own tawny colours, beside the verge plants the look had)
      const groundCover = typeof flora.setGround === 'function';
      // (roadside lane: no planted trees in the hamlet, round the farms or under the power line)
      const placed = placeFlora({ ground, cover, species: flora.species, surface, roadGap, keepOut, plots: roadsidePlan?.keepOut ?? [], paved: (x, z) => roadsidePlan?.groundMask(x, z) ?? 0, tunnels, viaducts, seed: sceneData.forest.seed, density: settings.density, treeReach: settings.treeReach, vergePlants: !groundCover || surroundings === 'autumn', surroundings });
      for (const [id, batches] of placed.chunks) flora.addChunk(id, batches);
      placement = placed.stats;
      if (dressing) {
        const pieces = layoutCladding({
          faces: dressing.plan.rockFaces.map((r) => ({ ...r, heightAt: (d: number) => cutProfile(ground.relief, road.wrap(d), r.side, r.offset).height })),
          frameAt: (d, out) => road.frameAt(road.wrap(d), out as Parameters<typeof road.frameAt>[1]),
          surface, has: (id) => flora!.species.some((s) => s.id === id), seed: sceneData.forest.seed,
        });
        for (const [id, batches] of claddingChunks(pieces, sceneData.forest.seed)) flora.addChunk(id, batches, { solid: false });
      }
      if (roadsidePlan && roadsidePlan.garden.length > 0) {
        const bySpecies = new Map<string, typeof roadsidePlan.garden>();
        for (const g of roadsidePlan.garden) {
          if (!flora.species.some((s) => s.id === g.species)) continue;
          const l = bySpecies.get(g.species);
          if (l) l.push(g); else bySpecies.set(g.species, [g]);
        }
        flora.addChunk('garden', [...bySpecies].map(([species, l]) => ({
          species,
          transforms: Float32Array.from(l.flatMap((g) => [g.x, g.y, g.z, g.yaw, g.scale])),
          normals: Float32Array.from(l.flatMap(() => [0, 1, 0])),
          tints: Float32Array.from(l, (g) => (g.yaw * 7.3) % 1),
        })));
      }
      flora.setWind(0.25, ((sceneData.sun.azimuthDeg + 180) * Math.PI) / 180);
      flora.setDetailScale?.(settings.floraDetail);
      if (groundCover) {
        mark('placement');
        flora.setGround?.(cover.groundField({
          cell: 2, surface, roadGap, level, bench: ground.bench, insertCore: (x, z) => Math.max(land.insertCore(x, z), roadsidePlan?.groundMask(x, z) ?? 0), road, keepOut: grassKeepOut,
          spans: [...tunnels.map((t) => ({ from: t.from, to: t.to, margin: 5, halfWidth: 16 })), ...viaducts.map((v) => ({ from: v.from, to: v.to, margin: 3, halfWidth: road.halfWidth + 7 }))],
        }));
        mark('groundCover');
      }
      // nature lane: the far woods drawn from our own trees' impostor views
      if (surroundings === 'green') farTrees.setAtlases({ conifer: flora.impostorAtlas?.('fir-a') ?? null, broadleaf: flora.impostorAtlas?.('oak-b') ?? null });
    }
    mark('planting');
  }

  // ---------------------------------------------------------------- lights across the water
  const windows = villagePlacements.flatMap((p, i) => villageLamps(p, VILLAGE_DATA, sceneData.forest.seed + 17 * i));
  const lamps = [...placeLamps({ land, height: surface, roadGap, seed: sceneData.forest.seed }), ...windows, ...startLine.lamps, ...(roadsidePlan?.lamps ?? [])];
  if (lamps.length > 0) {
    const field = ctx.createLamps?.(lamps) as { uniforms?: { gain?: { value: number } } } | undefined;
    // the mood decides how many are lit: none by day, a few at the golden hour, all at dusk
    if (field?.uniforms?.gain) field.uniforms.gain.value = LAKE_MOODS[lakeMoodOf(sceneData)].lights;
  }
  // boats: in the village's harbour, off the east shore beside the road, and two sailing
  let boats: Boats | null = null;
  if (ctx.skip?.scenery !== true) {
    const fr = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };
    const shoreStops = [205, 340, 455, 575].map((d) => {
      road.frameAt(d, fr);
      // the lake lies on the driver's right on this shore
      return { x: fr.px + fr.rx * (road.halfWidth + 6), z: fr.pz + fr.rz * (road.halfWidth + 6), outX: fr.rx, outZ: fr.rz };
    });
    const specs = layoutBoats({ level, heightAt: (x, z) => land.heightAt(x, z), villageCore: (x, z) => land.insertCore(x, z), village: { x: LAKE_VILLAGE.x, z: LAKE_VILLAGE.z }, shoreStops, seed: sceneData.forest.seed });
    boats = await createBoats({ specs, level, assets, wind: LAKE_MOODS[lakeMoodOf(sceneData)].wind }).catch((error: unknown) => {
      console.warn('[route] the boats did not load; the lake has none', error);
      return null;
    });
    if (boats) root.add(boats.group);
  }
  const village = await villageReady;
  if (village) {
    village.setFill(LAKE_MOODS[lakeMoodOf(sceneData)].villageFill);
    root.add(village.group);
  }
  mark('village');
  // the roadside's models stream in beside everything else (roadside lane); the plan above is solid already
  const roadside: Roadside | null = roadsidePlan ? createRoadside({ plan: roadsidePlan, tier, height: surface, lights: LAKE_MOODS[lakeMoodOf(sceneData)].lights }) : null;
  if (roadside) root.add(roadside.group);

  // ---------------------------------------------------------------- the camera the planting follows
  // WorldHandle.update() is given a position only; the camera itself is taken from the render
  // pass through a triangle that is always drawn and covers nothing.
  let camera: PerspectiveCamera | null = null;
  let explicitCamera = false;
  const probeGeometry = new BufferGeometry();
  probeGeometry.setAttribute('position', new BufferAttribute(new Float32Array(9), 3));
  probeGeometry.boundingSphere = new Sphere(new Vector3(), 1);
  const probeMaterial = new MeshBasicNodeMaterial();
  probeMaterial.colorWrite = false;
  probeMaterial.depthWrite = false;
  probeMaterial.depthTest = false;
  probeMaterial.fog = false;
  const probe = new Mesh(probeGeometry, probeMaterial);
  probe.name = 'route/camera-probe';
  probe.frustumCulled = false;
  probe.castShadow = false;
  probe.onBeforeRender = (_renderer, _scene, cam) => {
    if (!explicitCamera && (cam as PerspectiveCamera).isPerspectiveCamera === true) camera = cam as PerspectiveCamera;
  };
  root.add(probe);

  root.updateMatrixWorld(true);
  scene.add(root);
  mark('finish');
  await progress(1, 'Ready');

  const sections: LakeSection[] = LAKE_SECTIONS.map((s) => ({ id: s.id, name: s.name, from: s.from }));
  const colliderTriangles = ribbon.collider.indices.length / 3;
  let disposed = false;

  return {
    road,
    root,
    ground,
    landform: land,
    dressing,
    flora,
    sections,
    lamps,
    village,
    boats,
    roadside,
    startLine,
    viewDistance: LAKE_VIEW_DISTANCE,
    update(dt: number, cameraPosition: Vec3): void {
      if (disposed) return;
      village?.update(cameraPosition);
      boats?.update(dt);
      roadside?.update(cameraPosition);
      dressing?.update(cameraPosition);
      if (flora && camera) flora.update(dt, camera);
    },
    stats(): LakeWorldStats {
      return {
        buildMs: { ...timings },
        road: { length: road.length, chunks: ribbon.chunks.length, rows: ribbon.rows },
        terrain: { tiles, triangles: terrainTriangles, ribbonTriangles, colliderTriangles },
        dressing: dressing?.stats() ?? null,
        flora: flora?.stats() ?? null,
        placement,
        lamps: lamps.length,
        farTrees: farTrees.trees,
        village: { triangles: village?.triangles ?? 0, windows: windows.length },
        boats: boats ? boats.positions().map((p, i) => ({ kind: boats!.specs[i]!.kind, sailing: boats!.specs[i]!.course !== undefined, x: Math.round(p.x), z: Math.round(p.z) })) : [],
        roadside: roadside?.stats() ?? null,
        textureIds: [...Object.values(TEXTURES), ...Object.values(ROAD_LAYERS)],
      };
    },
    heightAt: (x: number, z: number): number => ground.surfaceAt(x, z),
    sectionAt(distance: number): LakeSection {
      const d = road.wrap(distance);
      let current = sections[0]!;
      for (const s of sections) if (d >= s.from) current = s;
      return current;
    },
    enclosureAt: (distance: number): number => enclosure(road.wrap(distance)),
    setCamera(next: PerspectiveCamera): void {
      camera = next;
      explicitCamera = true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      root.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh && m.geometry) m.geometry.dispose();
      });
      terrain.material.dispose();
      roadMat.material.dispose();
      coverTexture.dispose();
      farTrees.dispose();
      water.dispose();
      probeMaterial.dispose();
      dressing?.dispose();
      flora?.dispose();
      village?.dispose();
      boats?.dispose();
      roadside?.dispose();
      startLine.dispose();
    },
  };
}
