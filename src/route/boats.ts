/**
 * Boats on the lake: rowing boats and a sloop moored in and off the village's harbour, a few
 * rowing boats pulled up along the east shore where the road runs by the water, and two sloops
 * sailing slowly round the lake. All of them ride the water: a slow bob, a little pitch and roll,
 * and the sailing ones heel away from the wind.
 *
 * The models are prepared by scripts/route/prep_boats.py and packed by pack-boats.mjs into
 * public/assets/route/boats.glb (a 9 m sloop, about 6,000 triangles, and a 4.2 m rowing boat,
 * about 2,000) with one shared colour atlas (manifest id `route/boats/diff`). Each kind is one
 * instanced draw; the boats are placed by `layoutBoats` (pure) and moved by `createBoats`.
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { type BufferGeometry, DynamicDrawUsage, Euler, Group, InstancedMesh, Matrix4, MeshStandardNodeMaterial, type Object3D, Quaternion, Vector3 } from 'three/webgpu';
import type { AssetLoader } from '../app/types';
import { hash01 } from './noise';

export type BoatKind = 'sloop' | 'rowboat';

/** A boat at rest (moored) or under way (sailing round an ellipse). */
export interface BoatSpec {
  kind: BoatKind;
  /** world x, z of a moored boat, or the centre of a sailing boat's course */
  x: number;
  z: number;
  /** heading of a moored boat: radians about +Y, 0 = bow toward +x */
  yaw: number;
  /** a sailing boat's course: semi-axes along x and z (metres), speed (m/s), starting phase */
  course?: { a: number; b: number; speed: number; phase: number };
  /** phase of its bob, 0..1 */
  seed: number;
}

export interface BoatLayoutInput {
  /** water level */
  level: number;
  /** ground (or lake bed) height at a point */
  heightAt(x: number, z: number): number;
  /** 0 … 1: under the village's own structures */
  villageCore(x: number, z: number): number;
  /** the village frame's origin: the harbour is searched round it */
  village: { x: number; z: number };
  /** points on the road, with the direction toward the lake (unit), where rowing boats lie off the shore */
  shoreStops: readonly { x: number; z: number; outX: number; outZ: number }[];
  seed: number;
}

const depthAt = (input: BoatLayoutInput, x: number, z: number): number => input.level - input.heightAt(x, z);

/**
 * Where the boats are. Moored rowing boats: in water 0.8 to 4 m deep within 14 m of the village's
 * quays and rocks, at least 9 m apart; a moored sloop in deeper water off the harbour; rowing
 * boats off the east shore; two sloops sailing.
 */
export function layoutBoats(input: BoatLayoutInput): BoatSpec[] {
  const out: BoatSpec[] = [];
  const { village, seed } = input;
  // ---- the harbour: a lattice round the village, kept where the water is shallow and the village near
  const near = (x: number, z: number, r: number): boolean => {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (input.villageCore(x + Math.cos(a) * r, z + Math.sin(a) * r) > 0.5 && input.heightAt(x + Math.cos(a) * r, z + Math.sin(a) * r) > input.level - 0.2) return true;
    }
    return false;
  };
  const spots: { x: number; z: number; score: number; toLand: number }[] = [];
  for (let gz = -190; gz <= 190; gz += 5) {
    for (let gx = -190; gx <= 190; gx += 5) {
      const x = village.x + gx + (hash01(gx, gz, 1, seed) - 0.5) * 3, z = village.z + gz + (hash01(gx, gz, 2, seed) - 0.5) * 3;
      const d = depthAt(input, x, z);
      if (d < 0.8 || d > 4) continue;
      // clear water round the boat itself
      let clear = true;
      for (let k = 0; k < 6 && clear; k++) {
        const a = (k / 6) * Math.PI * 2;
        if (depthAt(input, x + Math.cos(a) * 3.2, z + Math.sin(a) * 3.2) < 0.5) clear = false;
      }
      if (!clear || !near(x, z, 14)) continue;
      // which way the land is: moored bow in
      let lx = 0, lz = 0;
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        const h = input.heightAt(x + Math.cos(a) * 12, z + Math.sin(a) * 12);
        if (h > input.level) { lx += Math.cos(a); lz += Math.sin(a); }
      }
      spots.push({ x, z, score: hash01(gx, gz, 3, seed), toLand: Math.atan2(lz, lx) });
    }
  }
  spots.sort((p, q) => p.score - q.score);
  const moored: typeof spots = [];
  for (const s of spots) {
    if (moored.length >= 7) break;
    if (moored.every((m) => Math.hypot(m.x - s.x, m.z - s.z) > 9)) moored.push(s);
  }
  moored.forEach((s, i) => {
    // bow toward the land (yaw 0 = +x, turning toward -z as three.js turns about +Y)
    out.push({ kind: 'rowboat', x: s.x, z: s.z, yaw: -s.toLand + (hash01(i, 4, 0, seed) - 0.5) * 0.5, seed: hash01(i, 5, 0, seed) });
  });
  // ---- a sloop at anchor off the harbour, in 4 to 12 m of water, 40 to 110 m from the village
  for (let k = 0; k < 64; k++) {
    const a = hash01(k, 6, 0, seed) * Math.PI * 2, r = 40 + 70 * hash01(k, 7, 0, seed);
    const x = village.x + Math.cos(a) * r, z = village.z + Math.sin(a) * r;
    const d = depthAt(input, x, z);
    if (d < 4 || d > 12 || input.villageCore(x, z) > 0) continue;
    let clear = true;
    for (let j = 0; j < 8 && clear; j++) {
      const b = (j / 8) * Math.PI * 2;
      if (depthAt(input, x + Math.cos(b) * 7, z + Math.sin(b) * 7) < 1.5) clear = false;
    }
    if (!clear) continue;
    out.push({ kind: 'sloop', x, z, yaw: hash01(k, 8, 0, seed) * Math.PI * 2, seed: hash01(k, 9, 0, seed) });
    break;
  }
  // ---- rowing boats off the east shore, beside the road
  input.shoreStops.forEach((p, i) => {
    for (let s = 2; s < 60; s += 1) {
      const x = p.x + p.outX * s, z = p.z + p.outZ * s;
      if (depthAt(input, x, z) < 0.7) continue;
      const bx = x + p.outX * 2.5, bz = z + p.outZ * 2.5;
      // lying along the shore, the bow toward the land a little
      const along = Math.atan2(p.outZ, p.outX) + Math.PI / 2;
      out.push({ kind: 'rowboat', x: bx, z: bz, yaw: -(along + (hash01(i, 10, 0, seed) - 0.5) * 0.8), seed: hash01(i, 11, 0, seed) });
      break;
    }
  });
  // ---- three sloops sailing: one a couple of hundred metres off the east shore, where the road
  // runs by the water, one off the village, one in the north of the lake under the overlook
  out.push({ kind: 'sloop', x: 250, z: 120, yaw: 0, course: { a: 100, b: 300, speed: 2.6, phase: 0.15 }, seed: 0.31 });
  out.push({ kind: 'sloop', x: -120, z: 300, yaw: 0, course: { a: 180, b: 140, speed: -2.1, phase: 0.62 }, seed: 0.77 });
  out.push({ kind: 'sloop', x: -100, z: -350, yaw: 0, course: { a: 220, b: 190, speed: 2.3, phase: 0.4 }, seed: 0.52 });
  return out;
}

export interface Boats {
  readonly group: Group;
  readonly specs: readonly BoatSpec[];
  /** where each boat is now (world x, z), in the order of `specs` */
  positions(): { x: number; z: number }[];
  update(dt: number): void;
  dispose(): void;
}

export interface BoatsOptions {
  specs: readonly BoatSpec[];
  level: number;
  assets: AssetLoader;
  /** the folder the assets are served from (default: Vite's BASE_URL + 'assets/') */
  assetsUrl?: string;
  /** wind strength 0..1: how much the boats move */
  wind?: number;
}

export const BOATS_TEXTURE = 'route/boats/diff';

export async function createBoats(opts: BoatsOptions): Promise<Boats> {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const assetsUrl = opts.assetsUrl ?? `${env?.BASE_URL ?? '/'}assets/`;
  const [gltf, atlas] = await Promise.all([
    new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(`${assetsUrl}route/boats.glb`),
    opts.assets.texture(BOATS_TEXTURE, { colorSpace: 'srgb' }),
  ]);
  const geometry: Partial<Record<BoatKind, BufferGeometry>> = {};
  (gltf.scene as unknown as Object3D).traverse((o) => {
    const m = o as unknown as { isMesh?: boolean; geometry: BufferGeometry };
    if (m.isMesh === true && (o.name === 'sloop' || o.name === 'rowboat')) geometry[o.name] = m.geometry;
  });
  if (!geometry.sloop || !geometry.rowboat) throw new Error('boats: the model is missing a boat');
  atlas.anisotropy = 4;
  const material = new MeshStandardNodeMaterial({ map: atlas, roughness: 0.55, metalness: 0 });
  material.name = 'route/boats';
  const group = new Group();
  group.name = 'route/boats';
  const byKind: Record<BoatKind, number[]> = { sloop: [], rowboat: [] };
  opts.specs.forEach((s, i) => byKind[s.kind].push(i));
  const meshes: Partial<Record<BoatKind, InstancedMesh>> = {};
  for (const kind of ['sloop', 'rowboat'] as const) {
    const count = byKind[kind].length;
    if (count === 0) continue;
    const mesh = new InstancedMesh(geometry[kind]!, material, count);
    mesh.name = `route/boats-${kind}`;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    // they move: the whole lake is their bounding volume, so never culled as a group
    mesh.frustumCulled = false;
    group.add(mesh);
    meshes[kind] = mesh;
  }
  const wind = Math.max(0.1, Math.min(1, opts.wind ?? 0.3));
  let t = 0;
  const m4 = new Matrix4(), q = new Quaternion(), e = new Euler(0, 0, 0, 'YXZ'), p = new Vector3(), one = new Vector3(1, 1, 1);
  const where = opts.specs.map((s) => ({ x: s.x, z: s.z }));
  const place = (): void => {
    for (const kind of ['sloop', 'rowboat'] as const) {
      const mesh = meshes[kind];
      if (!mesh) continue;
      byKind[kind].forEach((i, slot) => {
        const s = opts.specs[i]!;
        const w = s.seed * Math.PI * 2;
        let x = s.x, z = s.z, yaw = s.yaw, heel = 0;
        if (s.course) {
          // round an ellipse at a steady speed (by its mean radius), the bow along the course
          const c = s.course;
          const mean = Math.PI * (3 * (c.a + c.b) - Math.sqrt((3 * c.a + c.b) * (c.a + 3 * c.b)));
          const u = (c.phase + (t * c.speed) / mean) * Math.PI * 2;
          x = s.x + Math.cos(u) * c.a;
          z = s.z + Math.sin(u) * c.b;
          const dx = -Math.sin(u) * c.a * Math.sign(c.speed), dz = Math.cos(u) * c.b * Math.sign(c.speed);
          yaw = -Math.atan2(dz, dx);
          heel = (0.12 + 0.1 * wind) * Math.sign(c.speed);
        }
        where[i]!.x = x;
        where[i]!.z = z;
        const size = kind === 'sloop' ? 1 : 0.55;
        const bob = (0.03 + 0.06 * wind) * size;
        const y = opts.level + Math.sin(t * 1.1 + w) * bob + Math.sin(t * 0.47 + w * 2) * bob * 0.6;
        // the bow is the model's +x: turning about x heels it (roll), about z pitches it
        e.set(heel + Math.sin(t * 0.9 + w) * (0.03 + 0.03 * wind) / size, yaw, Math.sin(t * 0.83 + w * 3) * 0.02 * wind);
        q.setFromEuler(e);
        p.set(x, y, z);
        m4.compose(p, q, one);
        mesh.setMatrixAt(slot, m4);
      });
      mesh.instanceMatrix.needsUpdate = true;
    }
  };
  place();
  return {
    group,
    specs: opts.specs,
    positions: () => where.map((w) => ({ ...w })),
    update(dt: number): void {
      t += Math.min(0.1, Math.max(0, dt));
      place();
    },
    dispose(): void {
      group.removeFromParent();
      for (const m of Object.values(meshes)) m?.dispose();
      geometry.sloop?.dispose();
      geometry.rowboat?.dispose();
      material.dispose();
    },
  };
}
