/**
 * The village on the far shore: a photo-scanned harbour town (castle rock, church tower, quay and
 * houses climbing the hill), prepared by scripts/route/prep_village.py and packed by
 * scripts/route/pack-village.mjs into public/assets/route/village.glb (two levels of detail) and
 * one colour atlas (manifest id `route/village/diff`).
 *
 * The village's frame: metres, three.js axes, y = 0 at the scanned sea. It is placed by
 * LAKE_VILLAGE in config/scene-lake.ts: turned about +Y and set down `sink` metres so that its
 * own sea lies under our lake. The ground under and round it is laid into the landform from the
 * same data (src/route/village-data.json), so the terrain follows it and the trees keep off it.
 *
 * Seen from 300 m to 2 km it costs one draw call: the near level (about 40,000 triangles) inside
 * 650 m, the far one beyond. No shadows of its own. Its lit windows are lamps (see
 * `villageLamps`): the render lane's lamp field draws them, the mood decides how many glow.
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { type BufferGeometry, Group, Mesh, MeshStandardNodeMaterial, type Object3D, type Texture } from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import type { AssetLoader, Vec3 } from '../app/types';
import type { LakeLamp } from './lights';
import { hash01 } from './noise';

export interface VillagePlacement {
  /** world x, z of the frame's origin */
  x: number;
  z: number;
  /** world height of the frame's y = 0 (the scanned sea) */
  y: number;
  /** turn about +Y, degrees */
  rotationDeg: number;
}

/** What the landform and the lights read about the village (src/route/village-data.json). */
export interface VillageData {
  /** window points in the village frame, metres: [x, y, z] */
  lamps: readonly (readonly number[])[];
  /** triangles of each level of detail */
  triangles: readonly number[];
}

export const VILLAGE_TEXTURE = 'route/village/diff';
const NEAR_LEVEL_UNTIL = 650;
const HYSTERESIS = 40;

/** Frame → world. */
export function villageToWorld(p: VillagePlacement, x: number, y: number, z: number): Vec3 {
  const r = (p.rotationDeg * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return { x: p.x + x * c + z * s, y: p.y + y, z: p.z - x * s + z * c };
}

const WINDOW_COLORS = ['#ffcf8f', '#ffc078', '#ffdcae', '#ffe6c2', '#ffb35e', '#fff0d8'] as const;

/**
 * The village's lit windows, in world space: about three in four of the dark openings the
 * preparation found in its walls, warm and a little uneven, plus a lamp on the quay now and then.
 */
export function villageLamps(placement: VillagePlacement, data: VillageData, seed: number): LakeLamp[] {
  const out: LakeLamp[] = [];
  data.lamps.forEach((p, i) => {
    if (hash01(i, 1, 0, seed) > 0.74) return;
    const [x = 0, y = 0, z = 0] = p;
    const street = y < 6 && hash01(i, 2, 0, seed) < 0.35;
    out.push({
      position: villageToWorld(placement, x, street ? y + 1.2 : y, z),
      color: WINDOW_COLORS[Math.floor(hash01(i, 3, 0, seed) * WINDOW_COLORS.length)]!,
      radiance: street ? 30 + 24 * hash01(i, 4, 0, seed) : 6 + 10 * hash01(i, 4, 0, seed),
      radius: street ? 0.18 : 0.3 + 0.16 * hash01(i, 5, 0, seed),
    });
  });
  return out;
}

export interface Village {
  readonly group: Group;
  /** triangles drawn now (the levels in use, every placing) */
  readonly triangles: number;
  /** picks the level of detail for a camera position */
  update(cameraPosition: Vec3): void;
  /**
   * Light of its own, as a share of its colour (pre-exposed units): the scan's walls carry the
   * daylight they were photographed in, and seen from the east shore the village faces away from
   * the sun; this keeps its colours from sinking into the shade. The mood sets it.
   */
  setFill(fill: number): void;
  dispose(): void;
}

export interface VillageOptions {
  /** where the village stands: one placing or several (the same model and material, one draw each) */
  placements: readonly VillagePlacement[];
  assets: AssetLoader;
  /** the folder the assets are served from (default: Vite's BASE_URL + 'assets/') */
  assetsUrl?: string;
}

export async function createVillage(opts: VillageOptions): Promise<Village> {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const assetsUrl = opts.assetsUrl ?? `${env?.BASE_URL ?? '/'}assets/`;
  const [gltf, atlas] = await Promise.all([
    new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(`${assetsUrl}route/village.glb`),
    opts.assets.texture(VILLAGE_TEXTURE, { colorSpace: 'srgb' }),
  ]);
  const geometries: BufferGeometry[] = [];
  (gltf.scene as unknown as Object3D).traverse((o) => {
    const m = o as Mesh;
    if (m.isMesh === true) geometries[o.name.endsWith('lod1') ? 1 : 0] = m.geometry;
  });
  if (!geometries[0] || !geometries[1]) throw new Error('village: the model is missing a level of detail');
  const map: Texture = atlas;
  map.anisotropy = 4;
  const material = new MeshStandardNodeMaterial({ roughness: 0.86, metalness: 0 });
  material.name = 'route/village';
  const albedo = texture(map).rgb;
  const fill = uniform(0.2);
  material.colorNode = albedo;
  material.emissiveNode = albedo.mul(fill);

  const group = new Group();
  group.name = 'route/village';
  for (const g of geometries) g.computeBoundingSphere();
  const tris = geometries.map((g) => (g.index ? g.index.count / 3 : 0));
  const placings = opts.placements.map((placement, k) => {
    const node = new Group();
    node.name = `route/village-${k}`;
    node.position.set(placement.x, placement.y, placement.z);
    node.rotation.y = (placement.rotationDeg * Math.PI) / 180;
    const levels = geometries.map((g, i) => {
      const mesh = new Mesh(g, material);
      mesh.name = `route/village-${k}-lod${i}`;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.visible = i === 1;
      node.add(mesh);
      return mesh;
    });
    group.add(node);
    return { placement, levels, level: 1 };
  });
  group.updateMatrixWorld(true);
  return {
    group,
    get triangles(): number {
      return placings.reduce((sum, p) => sum + tris[p.level]!, 0);
    },
    update(camera: Vec3): void {
      for (const p of placings) {
        const d = Math.hypot(camera.x - p.placement.x, camera.y - p.placement.y, camera.z - p.placement.z);
        const next = p.level === 0 ? (d > NEAR_LEVEL_UNTIL + HYSTERESIS ? 1 : 0) : d < NEAR_LEVEL_UNTIL - HYSTERESIS ? 0 : 1;
        if (next === p.level) continue;
        p.level = next;
        p.levels.forEach((m, i) => { m.visible = i === next; });
      }
    },
    setFill(value: number): void {
      fill.value = Math.max(0, value);
    },
    dispose(): void {
      group.removeFromParent();
      for (const g of geometries) g.dispose();
      material.dispose();
    },
  };
}
