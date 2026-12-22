/**
 * Drawing the traffic: per vehicle, one instanced mesh per part (paint, trim, chrome, textured
 * trim, glass, lamps), one for the wheel (four instances a car) and one for the far level of
 * detail. Cars near the camera are packed into the near meshes' first instances every frame,
 * the rest into the far mesh: a handful of draw calls whatever the number of cars, and no
 * per-frame allocation.
 *
 * Per instance: the body colour (paint and far meshes) and the lamps (head, tail, brake,
 * indicator), read in the node materials. A lamp's kind comes from its own colour and side: white
 * or yellow in front is a headlight, red at the rear tail and brake, amber an indicator.
 */
import {
  Color, DynamicDrawUsage, InstancedBufferAttribute, InstancedMesh, Matrix4, type Material, type Mesh, MeshPhysicalNodeMaterial, MeshStandardNodeMaterial,
  type Node, type Object3D, Quaternion, type Scene, Sphere, type Texture, Vector3,
} from 'three/webgpu';
import { attribute, float, instancedBufferAttribute, luminance, max, mix, positionLocal, smoothstep, texture, vec3 } from 'three/tsl';
import type { TrafficVehicleInfo } from './config';

type F = Node<'float'>;
type V3 = Node<'vec3'>;
type V4 = Node<'vec4'>;

/** lamp intensities (pre-exposed emissive units; see the render domain's EMISSIVE_GUIDE) */
export const LAMP_LEVELS = {
  /** dipped beam lens seen from ahead, at dusk / daytime running light by day */
  headNight: 120,
  headDay: 5,
  tail: 12,
  brake: 45,
  indicator: 30,
} as const;

export interface PartMeshes {
  readonly key: string;
  readonly info: TrafficVehicleInfo;
  /** near-detail parts: all share the near packing */
  readonly near: InstancedMesh[];
  readonly wheel: InstancedMesh | null;
  readonly far: InstancedMesh | null;
  /** per near instance: paint (linear rgb) and lamps (head, tail, brake, indicator) */
  readonly nearPaint: InstancedBufferAttribute;
  readonly nearLamp: InstancedBufferAttribute;
  readonly farPaint: InstancedBufferAttribute;
  readonly farLamp: InstancedBufferAttribute;
  readonly capacity: number;
  /** filled this frame */
  nearCount: number;
  wheelCount: number;
  farCount: number;
  readonly nearBounds: Sphere;
  readonly farBounds: Sphere;
  readonly wheelBounds: Sphere;
  /** the wheel's rest position at each hub, car frame */
  readonly hubs: readonly Vector3[];
}

function meshesUnder(root: Object3D, name: string): Mesh[] {
  const node = root.getObjectByName(name);
  const out: Mesh[] = [];
  node?.traverse((o) => {
    if ((o as Mesh).isMesh) out.push(o as Mesh);
  });
  return out;
}

/** the colour and maps the loader gave a part */
interface Loaded {
  color: Color;
  map: Texture | null;
  normalMap: Texture | null;
  roughnessMap: Texture | null;
  metalnessMap: Texture | null;
  roughness: number;
  metalness: number;
}

function loaded(material: Material | Material[]): Loaded {
  const m = (Array.isArray(material) ? material[0] : material) as Material & Partial<Loaded> & { color?: Color };
  return {
    color: m.color?.clone() ?? new Color(1, 1, 1),
    map: m.map ?? null,
    normalMap: m.normalMap ?? null,
    roughnessMap: m.roughnessMap ?? null,
    metalnessMap: m.metalnessMap ?? null,
    roughness: m.roughness ?? 0.5,
    metalness: m.metalness ?? 0,
  };
}

const vertexColour = (): V4 => attribute<'vec4'>('color', 'vec4') as unknown as V4;

/**
 * How brightly a lamp of colour `c` glows on side `front` given the instance's lamp levels:
 * white/yellow in front → headlight; red → tail plus brake; amber → indicator; white at the rear → off (reverse).
 */
function lampGlow(c: V3, lamps: V4): F {
  const redness = smoothstep(0.12, 0.3, c.x.sub(max(c.y, c.z).mul(1.6)));
  const amber = smoothstep(0.08, 0.2, c.y.sub(c.z)).mul(smoothstep(0.2, 0.4, c.x.sub(c.z))).mul(float(1).sub(redness));
  const white = float(1).sub(max(redness, amber));
  const front = smoothstep(-0.2, 0.2, positionLocal.x);
  const head = white.mul(lamps.x).mul(front);
  const rear = redness.mul(lamps.y.add(lamps.z)).mul(float(1).sub(front));
  const blink = amber.mul(lamps.w);
  return head.add(rear).add(blink) as unknown as F;
}

export function buildPartMeshes(scene: Scene, root: Object3D, key: string, info: TrafficVehicleInfo, capacity: number, paintMask: Texture | null = null): PartMeshes {
  const nearPaint = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  const nearLamp = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const farPaint = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  const farLamp = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const paintNear = instancedBufferAttribute(nearPaint) as unknown as V3;
  const lampNear = instancedBufferAttribute(nearLamp) as unknown as V4;
  const paintFar = instancedBufferAttribute(farPaint) as unknown as V3;
  const lampFar = instancedBufferAttribute(farLamp) as unknown as V4;

  const near: InstancedMesh[] = [];
  const add = (mesh: Mesh, material: Material, shadow: boolean, count = capacity): InstancedMesh => {
    const inst = new InstancedMesh(mesh.geometry, material, count);
    inst.name = `traffic-${key}-${mesh.name}`;
    inst.instanceMatrix.setUsage(DynamicDrawUsage);
    inst.count = 0;
    inst.visible = false;
    inst.castShadow = shadow;
    inst.receiveShadow = true;
    inst.matrixAutoUpdate = false;
    inst.frustumCulled = true;
    scene.add(inst);
    return inst;
  };

  // --- paint ---------------------------------------------------------------------------------
  for (const mesh of meshesUnder(root, 'paint')) {
    const l = loaded(mesh.material);
    const m = new MeshPhysicalNodeMaterial({ name: `traffic-paint-${key}`, metalness: 0.15, roughness: 0.34, clearcoat: 1, clearcoatRoughness: 0.06 });
    if (l.map !== null && info.paintRef !== null && paintMask !== null) {
      // the paint is painted into the texture: the mask says where; keep the texture's own shading
      const t = texture(l.map) as unknown as V4;
      const mask = (texture(paintMask) as unknown as V4).x;
      const ref = new Color().setRGB(info.paintRef[0], info.paintRef[1], info.paintRef[2]);
      ref.convertSRGBToLinear();
      const refLum = Math.max(0.01, 0.2126 * ref.r + 0.7152 * ref.g + 0.0722 * ref.b);
      const shade = (luminance(t.xyz) as unknown as F).div(refLum).clamp(0.55, 1.6);
      m.colorNode = mix(t.xyz, paintNear.mul(shade), mask);
      m.roughnessNode = mix(float(0.55), float(0.32), mask);
      m.clearcoatNode = mask;
      if (l.normalMap) m.normalMap = l.normalMap;
    } else {
      m.colorNode = paintNear;
    }
    near.push(add(mesh, m, true));
  }

  // --- trims baked into vertex colours (alpha = roughness) -------------------------------------
  for (const [name, metal] of [['trim', 0], ['chrome', 1]] as const) {
    for (const mesh of meshesUnder(root, name)) {
      const m = new MeshStandardNodeMaterial({ name: `traffic-${name}-${key}`, metalness: metal, roughness: 0.6 });
      const c = vertexColour();
      m.colorNode = c.xyz;
      m.roughnessNode = c.w.clamp(0.06, 1);
      near.push(add(mesh, m, true));
    }
  }

  // --- textured trims kept as they are ----------------------------------------------------------
  for (const mesh of meshesUnder(root, 'keep')) {
    const l = loaded(mesh.material);
    const m = new MeshStandardNodeMaterial({ name: `traffic-trimtex-${key}`, color: l.color, map: l.map, normalMap: l.normalMap, roughnessMap: l.roughnessMap, metalnessMap: l.metalnessMap, roughness: l.roughness, metalness: l.metalness });
    near.push(add(mesh, m, true));
  }

  // --- glass ----------------------------------------------------------------------------------
  for (const mesh of meshesUnder(root, 'glass')) {
    const m = new MeshPhysicalNodeMaterial({ name: `traffic-glass-${key}`, color: new Color(0.012, 0.016, 0.02), metalness: 0, roughness: 0.04, transparent: true, opacity: 0.72, clearcoat: 1, clearcoatRoughness: 0.02 });
    near.push(add(mesh, m, false));
  }

  // --- lamps ----------------------------------------------------------------------------------
  for (const name of info.lamps) {
    for (const mesh of meshesUnder(root, name)) {
      const l = loaded(mesh.material);
      const hasColour = mesh.geometry.getAttribute('color') !== undefined;
      const base: V3 = l.map !== null ? ((texture(l.map) as unknown as V4).xyz as unknown as V3) : hasColour ? (vertexColour().xyz as unknown as V3) : vec3(l.color.r, l.color.g, l.color.b);
      const m = new MeshStandardNodeMaterial({ name: `traffic-lamp-${key}`, metalness: 0, roughness: 0.18 });
      m.colorNode = base.mul(0.45);
      m.emissiveNode = base.mul(lampGlow(base, lampNear));
      near.push(add(mesh, m, false));
    }
  }

  // --- wheel ----------------------------------------------------------------------------------
  let wheel: InstancedMesh | null = null;
  const wheelMeshes = meshesUnder(root, 'wheel');
  if (wheelMeshes.length > 0) {
    const m = new MeshStandardNodeMaterial({ name: `traffic-wheel-${key}`, metalness: 0.2, roughness: 0.7 });
    const c = vertexColour();
    m.colorNode = c.xyz;
    m.roughnessNode = c.w.clamp(0.1, 1);
    wheel = add(wheelMeshes[0]!, m, true, capacity * 4);
  }

  // --- far ------------------------------------------------------------------------------------
  let far: InstancedMesh | null = null;
  const farMeshes = meshesUnder(root, 'far');
  if (farMeshes.length > 0) {
    const m = new MeshStandardNodeMaterial({ name: `traffic-far-${key}`, metalness: 0.1, roughness: 0.45 });
    const c = vertexColour();
    const paintMask = smoothstep(0.75, 0.9, c.w);
    const lampMask = smoothstep(0.3, 0.42, c.w).mul(float(1).sub(paintMask));
    const colour = mix(c.xyz, paintFar, paintMask) as unknown as V3;
    m.colorNode = colour;
    m.emissiveNode = c.xyz.mul(lampGlow(c.xyz as unknown as V3, lampFar)).mul(lampMask);
    far = add(farMeshes[0]!, m, true);
  }

  const hubs = (['FL', 'FR', 'RL', 'RR'] as const).map((q) => new Vector3(...info.hubs[q]));
  return {
    key, info, near, wheel, far, nearPaint, nearLamp, farPaint, farLamp, capacity,
    nearCount: 0, wheelCount: 0, farCount: 0,
    nearBounds: new Sphere(), farBounds: new Sphere(), wheelBounds: new Sphere(), hubs,
  };
}

// ------------------------------------------------------------------------------------------------
// per-frame packing
// ------------------------------------------------------------------------------------------------

const m4 = new Matrix4();
const q = new Quaternion();
const qWheel = new Quaternion();
const qTurn = new Quaternion();
const p = new Vector3();
const one = new Vector3(1, 1, 1);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);
const local = new Vector3();

export interface CarDraw {
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
  /** linear rgb */
  r: number; g: number; b: number;
  head: number; tail: number; brake: number; indicator: number;
  /** wheel spin (rad) and front-wheel steer (rad, + = left) */
  spin: number;
  steer: number;
}

export function beginFrame(parts: PartMeshes): void {
  parts.nearCount = 0;
  parts.wheelCount = 0;
  parts.farCount = 0;
}

/** bounds that grow to take in a point (a sphere kept as min/max until finishFrame) */
const nearBox = new Map<PartMeshes, { min: Vector3; max: Vector3 }>();
const farBox = new Map<PartMeshes, { min: Vector3; max: Vector3 }>();

function grow(map: Map<PartMeshes, { min: Vector3; max: Vector3 }>, parts: PartMeshes, first: boolean, x: number, y: number, z: number): void {
  let b = map.get(parts);
  if (b === undefined) {
    b = { min: new Vector3(), max: new Vector3() };
    map.set(parts, b);
  }
  if (first) {
    b.min.set(x, y, z);
    b.max.set(x, y, z);
  } else {
    b.min.set(Math.min(b.min.x, x), Math.min(b.min.y, y), Math.min(b.min.z, z));
    b.max.set(Math.max(b.max.x, x), Math.max(b.max.y, y), Math.max(b.max.z, z));
  }
}

export function pushNear(parts: PartMeshes, car: CarDraw): void {
  const i = parts.nearCount;
  if (i >= parts.capacity) return;
  q.set(car.qx, car.qy, car.qz, car.qw);
  p.set(car.x, car.y, car.z);
  m4.compose(p, q, one);
  for (const mesh of parts.near) mesh.setMatrixAt(i, m4);
  parts.nearPaint.setXYZ(i, car.r, car.g, car.b);
  parts.nearLamp.setXYZW(i, car.head, car.tail, car.brake, car.indicator);
  grow(nearBox, parts, i === 0, car.x, car.y, car.z);
  parts.nearCount = i + 1;
  if (parts.wheel === null) return;
  // the wheels: spin about the axle (Z), the front pair steered about Y; the right pair turned round
  for (let w = 0; w < 4; w++) {
    const right = w === 1 || w === 3;
    const front = w < 2;
    const hub = parts.hubs[w]!;
    // a right-hand wheel is the left one turned 180° about Y, so it spins the other way about its own Z
    qWheel.setFromAxisAngle(Z, right ? car.spin : -car.spin);
    if (right) {
      qTurn.setFromAxisAngle(Y, Math.PI);
      qWheel.premultiply(qTurn);
    }
    if (front && car.steer !== 0) {
      qTurn.setFromAxisAngle(Y, car.steer);
      qWheel.premultiply(qTurn);
    }
    qWheel.premultiply(q);
    local.copy(hub).applyQuaternion(q);
    p.set(car.x + local.x, car.y + local.y, car.z + local.z);
    m4.compose(p, qWheel, one);
    parts.wheel.setMatrixAt(parts.wheelCount, m4);
    parts.wheelCount += 1;
  }
}

export function pushFar(parts: PartMeshes, car: CarDraw): void {
  const i = parts.farCount;
  if (i >= parts.capacity || parts.far === null) return;
  q.set(car.qx, car.qy, car.qz, car.qw);
  p.set(car.x, car.y, car.z);
  m4.compose(p, q, one);
  parts.far.setMatrixAt(i, m4);
  parts.farPaint.setXYZ(i, car.r, car.g, car.b);
  parts.farLamp.setXYZW(i, car.head, car.tail, car.brake, car.indicator);
  grow(farBox, parts, i === 0, car.x, car.y, car.z);
  parts.farCount = i + 1;
}

function fitSphere(box: { min: Vector3; max: Vector3 } | undefined, sphere: Sphere, pad: number): void {
  if (box === undefined) return;
  sphere.center.copy(box.min).add(box.max).multiplyScalar(0.5);
  sphere.radius = box.min.distanceTo(box.max) / 2 + pad;
}

export function finishFrame(parts: PartMeshes): void {
  const pad = parts.info.lengthM * 0.6 + 1;
  fitSphere(nearBox.get(parts), parts.nearBounds, pad);
  fitSphere(farBox.get(parts), parts.farBounds, pad);
  for (const mesh of parts.near) {
    mesh.count = parts.nearCount;
    mesh.visible = parts.nearCount > 0;
    if (mesh.visible) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = parts.nearBounds;
    }
  }
  if (parts.nearCount > 0) {
    parts.nearPaint.needsUpdate = true;
    parts.nearLamp.needsUpdate = true;
  }
  if (parts.wheel !== null) {
    parts.wheel.count = parts.wheelCount;
    parts.wheel.visible = parts.wheelCount > 0;
    if (parts.wheel.visible) {
      parts.wheel.instanceMatrix.needsUpdate = true;
      parts.wheel.boundingSphere = parts.nearBounds;
    }
  }
  if (parts.far !== null) {
    parts.far.count = parts.farCount;
    parts.far.visible = parts.farCount > 0;
    if (parts.far.visible) {
      parts.far.instanceMatrix.needsUpdate = true;
      parts.far.boundingSphere = parts.farBounds;
      parts.farPaint.needsUpdate = true;
      parts.farLamp.needsUpdate = true;
    }
  }
}
