/**
 * The roadside: houses, farms, the hamlet of Pradello and the things along the road (see
 * layout.ts for where each stands), drawn and made solid.
 *
 *   planRoadside(input)        → RoadsidePlan   pure: where everything stands (layout.ts)
 *   addRoadsideColliders(plan, physics)          fixed boxes for the buildings, walls, poles, lamps
 *   createRoadside(options)    → Roadside       loads the models (public/assets/roadside/<key>.glb)
 *                                               and draws them
 *
 * Drawing: one instanced mesh per model and level of detail (near and far, chosen per placing from
 * the camera's distance every few frames; beyond the far distance nothing is drawn), so the whole
 * roadside costs about two draw calls per model in view. The ground pieces (plinths, yards and the
 * square, the wires) are merged into one mesh each.
 *
 * Lights: `setLights(level)`, 0 by day … 1 at night: the windows (each model's window mask, a share
 * of them lit per house, chosen per window) and the street lamps' glass glow; the lamps' halos are
 * the render lane's lamp field (plan.lamps, given to it by the world with the other lamps).
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import {
  BufferAttribute, BufferGeometry, CanvasTexture, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedMesh, LinearMipmapLinearFilter, Matrix4, Mesh,
  MeshStandardNodeMaterial, type MeshStandardMaterial, type Object3D, Quaternion, RepeatWrapping, SRGBColorSpace, type Texture, TextureLoader, Vector3,
} from 'three/webgpu';
import { luminance, attribute, float, floor, hash, instancedBufferAttribute, min, mix, normalMap, positionLocal, positionWorld, smoothstep, step, texture, uniform, uv, vec3 } from 'three/tsl';
import type { PhysicsContext, QualityTierName, Vec3 } from '../../app/types';
import { type Box, MODEL_CLASS, type ModelClass, type ModelKey, type ParkedCar, type Patch, type RoadsidePlan, ROADSIDE_MODELS, type Wire } from './layout';

export { planRoadside, HAMLET_NAME, HAMLET_SPAN, MODEL_CLASS, ROADSIDE_MODELS } from './layout';
export type { RoadsidePlan, RoadsidePlanInput, Placed, ModelKey, ModelInfo, Box, Patch, Wire, NameSign, ParkedCar } from './layout';

/** Near level inside the first distance, far level inside the second, nothing beyond (metres, Medium). */
const RANGES: Readonly<Record<ModelClass, readonly [number, number]>> = {
  building: [190, 1700],
  prop: [75, 320],
  small: [45, 130],
  line: [95, 650],
};
const TIER_RANGE: Readonly<Record<QualityTierName, number>> = { low: 0.7, medium: 1, high: 1.25, ultra: 1.5 };
/** colour of a lit window and of a street lamp's glass, linear */
const WINDOW_LIGHT = [1.0, 0.55, 0.22] as const;
/** brightness of a lit window close by, pre-exposed units (EMISSIVE_GUIDE.window is one across the lake) */
const WINDOW_RADIANCE = 0.8;
const LAMP_GLASS_RADIANCE = 9;

/** Fixed colliders for everything solid on the plan (call once; the boxes stay with the physics world). */
export function addRoadsideColliders(plan: RoadsidePlan, physics: PhysicsContext): number {
  const { RAPIER, world } = physics;
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  for (const b of plan.colliders) {
    q.setFromAxisAngle(up, b.rotY);
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(b.hx, b.hy, b.hz).setTranslation(b.x, b.y, b.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setFriction(0.7).setRestitution(0),
    );
  }
  return plan.colliders.length;
}

export interface RoadsideOptions {
  plan: RoadsidePlan;
  tier: QualityTierName;
  /** the ground as drawn (for laying the yards and the square on it) */
  height(x: number, z: number): number;
  /** night level to start with: 0 by day … 1 at night (the mood's `lights`) */
  lights?: number;
  /** folder the assets are served from (default: Vite's BASE_URL + 'assets/') */
  assetsUrl?: string;
}

export interface RoadsideStats {
  /** placings drawn now, near and far, per model */
  drawn: Record<string, [number, number]>;
  /** triangles of the models drawn now (not counting the ground pieces) */
  triangles: number;
  items: number;
  /** models that failed to load */
  failed: string[];
}

export interface Roadside {
  readonly group: Group;
  /** resolves when every model has loaded (or failed: see stats().failed) */
  readonly ready: Promise<void>;
  /** picks the levels of detail for a camera position (cheap: does the work every few calls) */
  update(cameraPosition: Vec3): void;
  /** 0 by day … 1 at night: windows and street lamps */
  setLights(level: number): void;
  readonly lights: number;
  stats(): RoadsideStats;
  dispose(): void;
}

interface ModelEntry {
  key: ModelKey;
  cls: ModelClass;
  /** indices into plan.items */
  members: number[];
  near: InstancedMesh | null;
  far: InstancedMesh | null;
  nearSeed: InstancedBufferAttribute | null;
  farSeed: InstancedBufferAttribute | null;
  /** current level of each member: 0 near, 1 far, 2 hidden */
  level: Uint8Array;
  triangles: [number, number];
}

const loadTexture = (url: string, srgb: boolean): Promise<Texture> =>
  new TextureLoader().loadAsync(url).then((t) => {
    t.wrapS = t.wrapT = RepeatWrapping;
    t.colorSpace = srgb ? SRGBColorSpace : '';
    t.anisotropy = 4;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
    return t;
  });

/**
 * The look of one model: its colour map, with grime rising a little from the ground and a touch of
 * damp at the foot of the walls; its normal map; windows lit at night through its window mask.
 */
function modelMaterial(source: MeshStandardMaterial, cls: ModelClass, windows: boolean, nightLevel: ReturnType<typeof float>, seedAttr: InstancedBufferAttribute): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = `roadside/${source.name}`;
  const map = source.map;
  const raw = map ? texture(map).rgb : vec3(source.color.r, source.color.g, source.color.b);
  // (how violet a texel is: red and blue both standing over the green)
  const violet = min(raw.r, raw.b).sub(raw.g).max(0);
  // (and the pink plaster of another becomes the ochre these lake houses are washed in)
  const base = cls === 'building' ? mix(raw, vec3(raw.r.mul(0.2).add(raw.g.mul(0.8))).mul(vec3(1.28, 1.06, 0.58)), smoothstep(0.015, 0.06, violet)) : raw;
  // weathering: the bottom of everything that stands on the ground is darker and browner (splash,
  // soil, damp); a building more so and higher up than a bench
  const reach = cls === 'building' ? 1.1 : cls === 'small' ? 0.18 : 0.45;
  const grime = smoothstep(float(reach), float(0), positionLocal.y).mul(cls === 'building' ? 0.42 : 0.25);
  const dirt = vec3(0.24, 0.2, 0.15);
  mat.colorNode = mix(base, base.mul(dirt.mul(2.2)), grime);
  if (source.normalMap) {
    mat.normalMap = source.normalMap;
    mat.normalScale.copy(source.normalScale);
  }
  mat.roughness = cls === 'line' ? 0.62 : 0.86;
  mat.metalness = 0;
  if (windows && source.emissiveMap) {
    const mask = texture(source.emissiveMap).r;
    // per placing: whole part = share of windows lit (percent), fraction = its own seed
    const code = instancedBufferAttribute(seedAttr) as unknown as ReturnType<typeof float>;
    const share = floor(code).div(100);
    const own = code.fract();
    // one window at a time is lit or dark: a cell of the atlas, hashed with the house's own seed
    const cell = floor(uv().mul(22));
    const h = hash(cell.x.add(cell.y.mul(53)).add(floor(own.mul(9973))));
    // lit or dark, and the lit ones not all alike: a lamp near the window or one further in
    const lit = step(h, share).mul(hash(cell.x.mul(7).add(cell.y.mul(29)).add(floor(own.mul(7919)))).mul(0.65).add(0.35));
    const warm = vec3(WINDOW_LIGHT[0], WINDOW_LIGHT[1], WINDOW_LIGHT[2]);
    const strength = cls === 'line' ? LAMP_GLASS_RADIANCE : WINDOW_RADIANCE;
    mat.emissiveNode = warm.mul(mask.mul(cls === 'line' ? float(1) : lit).mul(nightLevel).mul(strength));
    // glass is glossy by day
    mat.roughnessNode = mix(float(0.86), float(0.22), mask);
  }
  return mat;
}

/** A copy of a geometry with float attributes, transformed by `matrix`. */
function floatGeometry(src: BufferGeometry, matrix: Matrix4): BufferGeometry {
  const g = new BufferGeometry();
  for (const name of ['position', 'normal', 'uv'] as const) {
    const a = src.getAttribute(name);
    if (!a) continue;
    const out = new Float32Array(a.count * a.itemSize);
    for (let i = 0; i < a.count; i++) {
      out[i * a.itemSize] = a.getX(i);
      if (a.itemSize > 1) out[i * a.itemSize + 1] = a.getY(i);
      if (a.itemSize > 2) out[i * a.itemSize + 2] = a.getZ(i);
    }
    g.setAttribute(name, new BufferAttribute(out, a.itemSize));
  }
  if (src.index) g.setIndex(new BufferAttribute(Uint32Array.from(src.index.array as ArrayLike<number>), 1));
  g.applyMatrix4(matrix);
  g.computeBoundingSphere();
  return g;
}

/** A box with texture coordinates in metres on every face (for the stone plinths). */
function boxesGeometry(boxes: readonly Box[]): BufferGeometry {
  const pos: number[] = [], nor: number[] = [], uvs: number[] = [], idx: number[] = [];
  const faces: [number[], number[], number[]][] = [
    // normal, u axis, v axis (local)
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
  ];
  for (const b of boxes) {
    const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
    const h = [b.hx, b.hy, b.hz];
    const toWorld = (l: number[]): number[] => [b.x + l[0]! * c + l[2]! * s, b.y + l[1]!, b.z - l[0]! * s + l[2]! * c];
    const dirWorld = (l: number[]): number[] => [l[0]! * c + l[2]! * s, l[1]!, -l[0]! * s + l[2]! * c];
    for (const [n, u, v] of faces) {
      const o = pos.length / 3;
      const hu = Math.abs(u[0]!) * h[0]! + Math.abs(u[1]!) * h[1]! + Math.abs(u[2]!) * h[2]!;
      const hv = Math.abs(v[0]!) * h[0]! + Math.abs(v[1]!) * h[1]! + Math.abs(v[2]!) * h[2]!;
      const hn = Math.abs(n[0]!) * h[0]! + Math.abs(n[1]!) * h[1]! + Math.abs(n[2]!) * h[2]!;
      const nw = dirWorld(n);
      for (const [a, bb] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
        const l = [0, 1, 2].map((i) => n[i]! * hn + u[i]! * hu * a + v[i]! * hv * bb);
        pos.push(...toWorld(l));
        nor.push(...nw);
        // metres along the face; the world height for v keeps courses level between plinths
        uvs.push((a * hu + b.x * 0.37 + b.z * 0.61), toWorld(l)[1]!);
      }
      idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/**
 * Yards and the square, laid on the ground: a grid draped over the drawn terrain a few centimetres
 * above it, texture coordinates in world metres, and `aEdge` (metres inside the rectangle's edge)
 * for a ragged border where gravel meets grass.
 */
function patchesGeometry(patches: readonly Patch[], height: (x: number, z: number) => number, lift: number): BufferGeometry {
  const pos: number[] = [], nor: number[] = [], uvs: number[] = [], edge: number[] = [], idx: number[] = [];
  const STEP = 0.8;
  for (const p of patches) {
    const c = Math.cos(p.rotY), s = Math.sin(p.rotY);
    const nx = Math.max(2, Math.ceil((p.hx * 2) / STEP)), nz = Math.max(2, Math.ceil((p.hz * 2) / STEP));
    const o = pos.length / 3;
    for (let k = 0; k <= nz; k++) {
      for (let i = 0; i <= nx; i++) {
        const lx = -p.hx + (2 * p.hx * i) / nx, lz = -p.hz + (2 * p.hz * k) / nz;
        const x = p.x + lx * c + lz * s, z = p.z - lx * s + lz * c;
        const y = height(x, z) + lift;
        pos.push(x, y, z);
        const e = 0.6;
        const gx = height(x + e, z) - height(x - e, z), gz = height(x, z + e) - height(x, z - e);
        const l = Math.hypot(gx, 2 * e, gz);
        nor.push(-gx / l, (2 * e) / l, -gz / l);
        uvs.push(x, z);
        edge.push(Math.min(p.hx - Math.abs(lx), p.hz - Math.abs(lz)));
      }
    }
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const a = o + k * (nx + 1) + i, b = a + 1, cc = a + nx + 1, d = cc + 1;
        idx.push(a, cc, b, b, cc, d);
      }
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  g.setAttribute('aEdge', new BufferAttribute(new Float32Array(edge), 1));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/** The power line's wires: thin three-sided tubes along a hanging curve. */
function wiresGeometry(wires: readonly Wire[]): BufferGeometry {
  const pos: number[] = [], idx: number[] = [];
  const R = 0.014, SEG = 14;
  for (const w of wires) {
    const dx = w.b.x - w.a.x, dz = w.b.z - w.a.z;
    const len = Math.hypot(dx, dz) || 1;
    // across the wire (horizontal) and up
    const ax = -dz / len, az = dx / len;
    const o = pos.length / 3;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const x = w.a.x + dx * t, z = w.a.z + dz * t;
      const y = w.a.y + (w.b.y - w.a.y) * t - w.sag * 4 * t * (1 - t);
      for (let r = 0; r < 3; r++) {
        const an = (r / 3) * Math.PI * 2;
        pos.push(x + ax * Math.cos(an) * R, y + Math.sin(an) * R, z + az * Math.cos(an) * R);
      }
    }
    for (let i = 0; i < SEG; i++) {
      for (let r = 0; r < 3; r++) {
        const a = o + i * 3 + r, b = o + i * 3 + ((r + 1) % 3), c = a + 3, d = b + 3;
        idx.push(a, c, b, b, c, d);
      }
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** The hamlet's name sign: a white plate with a black border and the name; on its back, struck through. */
function nameSignMeshes(plan: RoadsidePlan): Group | null {
  if (plan.signs.length === 0) return null;
  const make = (struck: boolean): CanvasTexture | null => {
    const W = 512, H = 168;
    const canvas: HTMLCanvasElement | OffscreenCanvas | null = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: W, height: H }) : null;
    if (!canvas) return null;
    const g = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!g) return null;
    g.fillStyle = '#f2f1ec';
    g.fillRect(0, 0, W, H);
    g.strokeStyle = '#111';
    g.lineWidth = 9;
    g.strokeRect(14, 14, W - 28, H - 28);
    g.fillStyle = '#111';
    g.font = 'bold 82px "Helvetica Neue", Arial, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(plan.signs[0]!.name.toUpperCase(), W / 2, H / 2 + 4);
    if (struck) {
      g.strokeStyle = '#c8281e';
      g.lineWidth = 16;
      g.beginPath();
      g.moveTo(40, H - 30);
      g.lineTo(W - 40, 30);
      g.stroke();
    }
    const t = new CanvasTexture(canvas as HTMLCanvasElement);
    t.colorSpace = SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  };
  const front = make(false), back = make(true);
  if (!front || !back) return null;
  const group = new Group();
  group.name = 'roadside/signs';
  const plateGeo = new BufferGeometry();
  // a plate 1.3 × 0.43 m, its front toward +Z; drawn as two faces back to back
  const w = 0.65, h = 0.215, t = 0.012;
  plateGeo.setAttribute('position', new BufferAttribute(new Float32Array([-w, -h, t, w, -h, t, w, h, t, -w, h, t]), 3));
  plateGeo.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  plateGeo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  plateGeo.setIndex([0, 1, 2, 0, 2, 3]);
  const frontMat = new MeshStandardNodeMaterial({ map: front, roughness: 0.55 });
  const backMat = new MeshStandardNodeMaterial({ map: back, roughness: 0.55 });
  const postGeo = new BufferGeometry();
  {
    // a square steel post 5 cm across, 2.1 m tall, and the plate's edge
    const p: number[] = [], ix: number[] = [];
    const box = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): void => {
      const o = p.length / 3;
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) p.push(cx + sx * hx, cy + sy * hy, cz + sz * hz);
      ix.push(o, o + 1, o + 3, o, o + 3, o + 2, o + 4, o + 6, o + 7, o + 4, o + 7, o + 5, o, o + 4, o + 5, o, o + 5, o + 1, o + 2, o + 3, o + 7, o + 2, o + 7, o + 6, o, o + 2, o + 6, o, o + 6, o + 4, o + 1, o + 5, o + 7, o + 1, o + 7, o + 3);
    };
    box(-0.45, 1.05, -0.03, 0.025, 1.05, 0.025);
    box(0.45, 1.05, -0.03, 0.025, 1.05, 0.025);
    box(0, 1.8, 0, w + 0.01, h + 0.01, t * 0.9);
    postGeo.setAttribute('position', new BufferAttribute(new Float32Array(p), 3));
    postGeo.setIndex(ix);
    postGeo.computeVertexNormals();
  }
  const postMat = new MeshStandardNodeMaterial({ color: 0x8a8d90, roughness: 0.5, metalness: 0.6 });
  for (const s of plan.signs) {
    const node = new Group();
    node.position.set(s.x, s.y, s.z);
    node.rotation.y = s.rotY;
    const f = new Mesh(plateGeo, frontMat);
    f.position.y = 1.8;
    const b = new Mesh(plateGeo, backMat);
    b.position.y = 1.8;
    b.rotation.y = Math.PI;
    const post = new Mesh(postGeo, postMat);
    for (const m of [f, b, post]) { m.castShadow = true; m.receiveShadow = true; node.add(m); }
    group.add(node);
  }
  return group;
}

/**
 * Parked cars: the traffic lane's models (public/assets/traffic/<vehicle>.glb and traffic.json), standing
 * still: every part but the far level, the one wheel drawn at its four hubs, the body in the car's colour.
 */
async function createParkedCars(cars: readonly ParkedCar[], assetsUrl: string, loader: GLTFLoader): Promise<Group> {
  const group = new Group();
  group.name = 'roadside/parked';
  if (cars.length === 0) return group;
  const catalogue = (await fetch(`${assetsUrl}traffic/traffic.json`).then((r) => r.json())) as { vehicles: Record<string, { file: string; hubs: Record<string, readonly number[]> }> };
  const kinds = [...new Set(cars.map((c) => c.vehicle))];
  const models = new Map<string, Object3D>();
  await Promise.all(kinds.map(async (k) => {
    const info = catalogue.vehicles[k];
    if (!info) return;
    const gltf = await loader.loadAsync(`${assetsUrl}traffic/${info.file}`);
    models.set(k, gltf.scene as unknown as Object3D);
  }));
  for (const car of cars) {
    const src = models.get(car.vehicle);
    const info = catalogue.vehicles[car.vehicle];
    if (!src || !info) continue;
    const node = new Group();
    node.position.set(car.x, car.y, car.z);
    node.rotation.y = car.rotY;
    src.updateMatrixWorld(true);
    src.traverse((o) => {
      const m = o as Mesh;
      if (!m.isMesh || m.name === 'far' || /^far/.test(m.parent?.name ?? '')) return;
      const isWheel = m.name === 'wheel' || m.parent?.name === 'wheel';
      const material = (m.material as MeshStandardMaterial).clone();
      if (m.name === 'paint' || m.parent?.name === 'paint') {
        material.color.set(car.color);
        material.roughness = 0.38;
      }
      const placeAt = (hub: readonly number[] | null, flip: boolean): void => {
        const copy = new Mesh(m.geometry, material);
        copy.matrixAutoUpdate = false;
        const local = m.matrixWorld.clone();
        if (hub) {
          // the file's one wheel is centred on its own hub: put it at each hub, the right pair turned round
          const at = new Matrix4().makeTranslation(hub[0]!, hub[1]!, hub[2]!);
          if (flip) at.multiply(new Matrix4().makeRotationY(Math.PI));
          local.premultiply(at);
        }
        copy.matrix.copy(local);
        copy.castShadow = true;
        copy.receiveShadow = true;
        node.add(copy);
      };
      if (isWheel) {
        for (const [q, h] of Object.entries(info.hubs)) placeAt(h, q.endsWith('R'));
      } else placeAt(null, false);
    });
    group.add(node);
  }
  return group;
}

/** `?roadside=0` in the page's address draws none of it (for measuring what it costs); the colliders stay. */
const switchedOff = (): boolean => typeof location !== 'undefined' && new URLSearchParams(location.search).get('roadside') === '0';

export function createRoadside(opts: RoadsideOptions): Roadside {
  const { tier } = opts;
  const plan: RoadsidePlan = switchedOff() ? { ...opts.plan, items: [], parked: [], plinths: [], patches: [], wires: [], signs: [] } : opts.plan;
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const assetsUrl = opts.assetsUrl ?? `${env?.BASE_URL ?? '/'}assets/`;
  const group = new Group();
  group.name = 'roadside';
  const night = uniform(Math.max(0, Math.min(1, opts.lights ?? 0)));
  const nightNode = night as unknown as ReturnType<typeof float>;
  const rangeScale = TIER_RANGE[tier];
  const smallShadows = tier === 'high' || tier === 'ultra';
  const failed: string[] = [];
  const disposables: { dispose(): void }[] = [];

  // ---- the models, one entry per key used
  const entries = new Map<ModelKey, ModelEntry>();
  plan.items.forEach((p, i) => {
    let e = entries.get(p.key);
    if (!e) {
      e = { key: p.key, cls: MODEL_CLASS[p.key], members: [], near: null, far: null, nearSeed: null, farSeed: null, level: new Uint8Array(0), triangles: [0, 0] };
      entries.set(p.key, e);
    }
    e.members.push(i);
  });
  const matrices = plan.items.map((p) => {
    const m = new Matrix4();
    const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), p.rotY);
    m.compose(new Vector3(p.x, p.y, p.z), q, new Vector3(p.scale[0], p.scale[1], p.scale[2]));
    return m;
  });
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const loads = [...entries.values()].map(async (e) => {
    const info = ROADSIDE_MODELS[e.key]!;
    try {
      const gltf = await loader.loadAsync(`${assetsUrl}roadside/${info.file}`);
      const meshes: Mesh[] = [];
      (gltf.scene as unknown as Object3D).traverse((o) => { if ((o as Mesh).isMesh) meshes.push(o as Mesh); });
      const pick = (lod: number): Mesh | undefined => meshes.find((m) => m.name.endsWith(`lod${lod}`) || (m.parent?.name ?? '').endsWith(`lod${lod}`)) ?? meshes[lod] ?? meshes[0];
      const levels = [pick(0), pick(1)];
      const n = e.members.length;
      const make = (mesh: Mesh | undefined, lod: number): [InstancedMesh, InstancedBufferAttribute] | null => {
        if (!mesh) return null;
        // plain float attributes in metres (the file may carry quantised ones with the scale on
        // the node), with the node's own transform folded in
        mesh.updateWorldMatrix(true, false);
        const geometry = floatGeometry(mesh.geometry, mesh.matrixWorld);
        const seedAttr = new InstancedBufferAttribute(new Float32Array(n), 1);
        seedAttr.setUsage(DynamicDrawUsage);
        const source = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as MeshStandardMaterial;
        const material = modelMaterial(source, e.cls, info.windows, nightNode, seedAttr);
        const im = new InstancedMesh(geometry, material, n);
        im.name = `roadside/${e.key}-lod${lod}`;
        im.instanceMatrix.setUsage(DynamicDrawUsage);
        im.count = 0;
        im.frustumCulled = true;
        im.receiveShadow = true;
        im.castShadow = lod === 0 && (e.cls !== 'small' || smallShadows);
        e.triangles[lod] = geometry.index ? geometry.index.count / 3 : geometry.attributes.position!.count / 3;
        disposables.push(geometry, material);
        for (const t of [source.map, source.normalMap, source.emissiveMap]) if (t) disposables.push(t);
        group.add(im);
        return [im, seedAttr];
      };
      const near = make(levels[0], 0);
      const far = levels[1] && levels[1] !== levels[0] ? make(levels[1], 1) : null;
      e.near = near?.[0] ?? null;
      e.nearSeed = near?.[1] ?? null;
      e.far = far?.[0] ?? null;
      e.farSeed = far?.[1] ?? null;
      e.level = new Uint8Array(n).fill(255);
      dirty = true;
    } catch (error) {
      failed.push(e.key);
      console.warn(`[roadside] ${e.key} did not load`, error);
    }
  });
  let dirty = true;

  // ---- the stone plinths, the yards and the square, the wires, the name signs
  const ground = new Group();
  ground.name = 'roadside/ground';
  group.add(ground);
  const dressingTex = `${assetsUrl}dressing/textures/`;
  const texturesReady = Promise.all([
    loadTexture(`${dressingTex}broken_wall/broken_wall_diff_1k.webp`, true), loadTexture(`${dressingTex}broken_wall/broken_wall_nor_1k.jpg`, false),
    loadTexture(`${dressingTex}gravel_040/gravel_040_diff_1k.webp`, true), loadTexture(`${dressingTex}gravel_040/gravel_040_nor_1k.jpg`, false),
    loadTexture(`${assetsUrl}roadside/tex/cobble_diff.webp`, true), loadTexture(`${assetsUrl}roadside/tex/cobble_nor.webp`, false),
    loadTexture(`${assetsUrl}roadside/tex/lawn_diff.webp`, true), loadTexture(`${assetsUrl}roadside/tex/lawn_nor.webp`, false),
  ]).then(([stoneD, stoneN, gravelD, gravelN, cobbleD, cobbleN, lawnD, lawnN]) => {
    if (plan.plinths.length > 0) {
      const geo = boxesGeometry(plan.plinths);
      const mat = new MeshStandardNodeMaterial({ roughness: 0.9 });
      // texture coordinates are metres: one repeat of the stone every 2.6 m
      const st = uv().div(2.6);
      mat.colorNode = texture(stoneD, st).rgb.mul(0.92);
      mat.normalNode = normalMap(texture(stoneN, st));
      const mesh = new Mesh(geo, mat);
      mesh.name = 'roadside/plinths';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      ground.add(mesh);
      disposables.push(geo, mat);
    }
    for (const kind of ['lawn', 'gravel', 'cobble'] as const) {
      const list = plan.patches.filter((p) => p.kind === kind);
      if (list.length === 0) continue;
      const geo = patchesGeometry(list, opts.height, kind === 'lawn' ? 0.03 : 0.05);
      const tile = kind === 'gravel' ? 2.2 : kind === 'lawn' ? 2.1 : 2.6;
      const [d, n] = kind === 'gravel' ? [gravelD, gravelN] : kind === 'lawn' ? [lawnD, lawnN] : [cobbleD, cobbleN];
      const st = uv().div(tile);
      const mat = new MeshStandardNodeMaterial({ roughness: kind === 'cobble' ? 0.8 : 0.95 });
      const col = texture(d, st).rgb;
      // a ragged border: the gravel thins out into the grass over its last half metre
      const ragged = attribute('aEdge', 'float').add(hash(floor(positionWorld.x.mul(3)).add(floor(positionWorld.z.mul(3)).mul(131))).mul(0.45));
      mat.colorNode = kind === 'gravel' ? col.mul(vec3(0.92, 0.9, 0.86)) : kind === 'lawn' ? vec3(luminance(col)).mul(0.31).mul(vec3(0.62, 1.12, 0.3)).mul(0.5).add(col.mul(vec3(0.14, 0.36, 0.20)).mul(0.5)).mul(texture(lawnD, uv().div(17)).g.mul(4.29).clamp(0.75, 1.25)) : col;
      mat.opacityNode = smoothstep(float(0.05), float(0.3), ragged);
      mat.alphaTest = 0.5;
      mat.normalNode = normalMap(texture(n, st));
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = kind === 'lawn' ? -1 : -2;
      mat.polygonOffsetUnits = kind === 'lawn' ? -1 : -2;
      const mesh = new Mesh(geo, mat);
      mesh.name = `roadside/${kind}`;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      ground.add(mesh);
      disposables.push(geo, mat);
    }
    disposables.push(stoneD, stoneN, gravelD, gravelN, cobbleD, cobbleN, lawnD, lawnN);
  }).catch((error: unknown) => { failed.push('ground textures'); console.warn('[roadside] the ground textures did not load', error); });
  if (plan.wires.length > 0) {
    const geo = wiresGeometry(plan.wires);
    const mat = new MeshStandardNodeMaterial({ color: 0x1b1c1d, roughness: 0.45, metalness: 0.3 });
    const mesh = new Mesh(geo, mat);
    mesh.name = 'roadside/wires';
    mesh.castShadow = false;
    ground.add(mesh);
    disposables.push(geo, mat);
  }
  const signs = nameSignMeshes(plan);
  if (signs) group.add(signs);
  let parkedGroup: Group | null = null;
  const parkedReady = createParkedCars(plan.parked, assetsUrl, loader).then((g) => { parkedGroup = g; group.add(g); }).catch((error: unknown) => {
    failed.push('parked cars');
    console.warn('[roadside] the parked cars did not load', error);
  });

  // ---- levels of detail
  let calls = 0;
  let last = { x: Infinity, y: Infinity, z: Infinity };
  const choose = (camera: Vec3): void => {
    for (const e of entries.values()) {
      if (!e.near) continue;
      const [nearR, farR] = RANGES[e.cls];
      const n2 = (nearR * rangeScale) ** 2, f2 = (farR * rangeScale) ** 2;
      let changed = false;
      const next = new Uint8Array(e.members.length);
      e.members.forEach((idx, k) => {
        const p = plan.items[idx]!;
        const d2 = (p.x - camera.x) ** 2 + (p.y - camera.y) ** 2 + (p.z - camera.z) ** 2;
        // a little hysteresis so a placing at the edge does not flip every update
        const cur = e.level[k]!;
        const nearEdge = cur === 0 ? n2 * 1.1 : n2 * 0.9, farEdge = cur <= 1 ? f2 * 1.05 : f2 * 0.95;
        const lv = d2 < nearEdge ? 0 : d2 < farEdge && e.far ? 1 : 2;
        next[k] = lv;
        if (lv !== cur) changed = true;
      });
      if (!changed) continue;
      e.level = next;
      let cn = 0, cf = 0;
      e.members.forEach((idx, k) => {
        const lv = next[k]!;
        if (lv === 2) return;
        const im = lv === 0 ? e.near! : e.far!;
        const seeds = lv === 0 ? e.nearSeed! : e.farSeed!;
        const slot = lv === 0 ? cn++ : cf++;
        im.setMatrixAt(slot, matrices[idx]!);
        const p = plan.items[idx]!;
        seeds.setX(slot, Math.round(p.lights * 100) + Math.min(0.999, p.seed));
      });
      for (const [im, seeds, count] of [[e.near, e.nearSeed, cn], [e.far, e.farSeed, cf]] as const) {
        if (!im || !seeds) continue;
        im.count = count;
        im.visible = count > 0;
        im.instanceMatrix.needsUpdate = true;
        seeds.needsUpdate = true;
        if (count > 0) im.computeBoundingSphere();
      }
    }
  };

  const ready = Promise.all([...loads, texturesReady, parkedReady]).then(() => undefined);

  return {
    group,
    ready,
    get lights(): number {
      return night.value as number;
    },
    update(camera: Vec3): void {
      calls++;
      const moved = (camera.x - last.x) ** 2 + (camera.y - last.y) ** 2 + (camera.z - last.z) ** 2;
      if (!dirty && moved < 9 && calls % 12 !== 0) return;
      dirty = false;
      last = { x: camera.x, y: camera.y, z: camera.z };
      choose(camera);
      // the parked cars are drawn only near them
      if (parkedGroup) for (const c of (parkedGroup as Group).children) c.visible = (c.position.x - camera.x) ** 2 + (c.position.z - camera.z) ** 2 < (170 * rangeScale) ** 2;
    },
    setLights(level: number): void {
      night.value = Math.max(0, Math.min(1, level));
    },
    stats(): RoadsideStats {
      const drawn: Record<string, [number, number]> = {};
      let triangles = 0;
      for (const e of entries.values()) {
        const cn = e.near?.count ?? 0, cf = e.far?.count ?? 0;
        drawn[e.key] = [cn, cf];
        triangles += cn * e.triangles[0] + cf * e.triangles[1];
      }
      return { drawn, triangles, items: plan.items.length, failed: [...failed] };
    },
    dispose(): void {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
      signs?.traverse((o) => { const m = o as Mesh; if (m.isMesh) { m.geometry.dispose(); (m.material as MeshStandardNodeMaterial).map?.dispose(); (m.material as MeshStandardNodeMaterial).dispose(); } });
      // the parked cars share the traffic files' geometry; their materials are our own copies
      (parkedGroup as Group | null)?.traverse((o) => { const m = o as Mesh; if (m.isMesh) (m.material as MeshStandardMaterial).dispose(); });
    },
  };
}
