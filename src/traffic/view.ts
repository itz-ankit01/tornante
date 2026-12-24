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
  Color, DynamicDrawUsage, InstancedBufferAttribute, InstancedInterleavedBuffer, InstancedMesh, Matrix4, type Material, Mesh, MeshBasicNodeMaterial, MeshPhysicalNodeMaterial, MeshStandardNodeMaterial,
  type Node, type Object3D, PlaneGeometry, Quaternion, type Scene, Sphere, type Texture, Vector3,
} from 'three/webgpu';
import {
  Fn, If, attribute, cross, dot, float, instancedBufferAttribute, instancedDynamicBufferAttribute, length, luminance, max, mix, normalLocal, positionGeometry, positionLocal, select, smoothstep, step, texture,
  varyingProperty, vec2, vec3, vec4,
} from 'three/tsl';
import type { TrafficVehicleInfo } from './config';
import { TRAFFIC_DAMAGE } from './damage';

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
  /**
   * per near instance, 12 floats in one buffer (WebGPU allows 8 vertex buffers a pipeline): the dent
   * (world centre, radius; world push × depth, 0) and broken lamps FL, FR, RL, RR
   */
  readonly nearDamage: InstancedInterleavedBuffer;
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

function safeUnit(v: Loose, fallback: Loose): Loose {
  const d = dot(v, v);
  return select(d.greaterThan(1e-12), v.mul(d.max(1e-12).inverseSqrt()), fallback);
}

/**
 * A traffic car's dent, the same for every near part of it (so they stay together): world space,
 * one dent per instance (`dentA` = centre, radius; `dentB` = push × depth), the normal rebuilt from
 * the dented surface. Also hands the fragment stage the car-frame position (which lamp corner) and
 * how dented the point is (scuffed paint).
 */
function dentNodes(dentA: V4, dentB: V4): { position: Loose; local: Loose; dent: Loose } {
  const local: Loose = varyingProperty('vec3', 'v_trafficLocal');
  const dent: Loose = varyingProperty('float', 'v_trafficDent');
  const a = dentA as Loose;
  const b = dentB as Loose;
  const field = (p: Loose): Loose => {
    const push = b.xyz;
    const depth = length(push);
    const dir = push.div(max(depth, 1e-5));
    const q = p.sub(a.xyz);
    const along = dot(q, dir);
    const r2 = max(a.w.mul(a.w), 1e-4);
    const s2 = dot(q, q).sub(along.mul(along)).div(r2).add(along.mul(along).div(r2.mul(2.56)));
    const w = max(float(1).sub(s2), 0);
    return w.mul(w);
  };
  const step3 = 0.02;
  const position = Fn(() => {
    // after instancing: world position and normal
    const p = vec3(positionLocal).toVar();
    const amount = float(0).toVar();
    If(a.w.greaterThan(0.01), () => {
      const n0 = safeUnit(normalLocal, vec3(0, 1, 0)).toVar();
      const ref = select(n0.y.abs().lessThan(0.9), vec3(0, 1, 0), vec3(1, 0, 0));
      const t1 = safeUnit(cross(n0, ref), vec3(1, 0, 0)).toVar();
      const t2 = cross(n0, t1).toVar();
      const w0 = field(p);
      const w1 = field(p.add(t1.mul(step3)));
      const w2 = field(p.add(t2.mul(step3)));
      const e1 = t1.mul(step3).add(b.xyz.mul(w1.sub(w0)));
      const e2 = t2.mul(step3).add(b.xyz.mul(w2.sub(w0)));
      normalLocal.assign(safeUnit(cross(e1, e2), n0));
      p.addAssign(b.xyz.mul(w0));
      amount.assign(w0.mul(smoothstep(0.0, 0.06, length(b.xyz))));
    });
    local.assign(positionGeometry);
    dent.assign(amount);
    return p;
  })();
  return { position, local, dent };
}

/** 1 for a working lamp, 0 for one on a broken corner (car frame: +X forward, -Z left) */
function lampAlive(local: Loose, broken: V4, info: TrafficVehicleInfo): Loose {
  const k = broken as Loose;
  const left = step(local.z, 0);
  const front = step(info.frontM * 0.4, local.x);
  const rear = step(local.x, -info.rearM * 0.4);
  const value = mix(k.y, k.x, left).mul(front).add(mix(k.w, k.z, left).mul(rear));
  return float(1).sub(smoothstep(TRAFFIC_DAMAGE.lampDead - 0.05, TRAFFIC_DAMAGE.lampDead, value));
}

/** floats per near instance in `nearDamage` */
const DAMAGE_STRIDE = 12;

export function buildPartMeshes(scene: Scene, root: Object3D, key: string, info: TrafficVehicleInfo, capacity: number, paintMask: Texture | null = null): PartMeshes {
  const nearPaint = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  const nearLamp = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const farPaint = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  const farLamp = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const paintNear = instancedBufferAttribute(nearPaint) as unknown as V3;
  const lampNear = instancedBufferAttribute(nearLamp) as unknown as V4;
  const paintFar = instancedBufferAttribute(farPaint) as unknown as V3;
  const lampFar = instancedBufferAttribute(farLamp) as unknown as V4;
  const nearDamage = new InstancedInterleavedBuffer(new Float32Array(capacity * DAMAGE_STRIDE), DAMAGE_STRIDE).setUsage(DynamicDrawUsage);
  const damageAttribute = (offset: number): V4 => instancedDynamicBufferAttribute(nearDamage as never, 'vec4', DAMAGE_STRIDE, offset) as unknown as V4;
  const dented = dentNodes(damageAttribute(0), damageAttribute(4));
  const broken = damageAttribute(8);
  /** scuffed and scratched where it was hit: rougher, less clear coat, and darker on light paint, lighter on dark */
  const scuff: Loose = smoothstep(0.05, 0.45, dented.dent);
  const scuffOf = (paint: Loose): Loose => mix(vec3(0.3, 0.3, 0.29), paint.mul(0.45), smoothstep(0.12, 0.3, luminance(paint)));

  const near: InstancedMesh[] = [];
  const add = (mesh: Mesh, material: Material, shadow: boolean, count = capacity, dents = true): InstancedMesh => {
    // every near part takes the car's dent, so the parts stay together
    if (dents) (material as unknown as { positionNode: Loose }).positionNode = dented.position;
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
      const painted = mix(t.xyz, paintNear.mul(shade), mask);
      m.colorNode = mix(painted, scuffOf(painted), scuff.mul(0.75));
      m.roughnessNode = mix(mix(float(0.55), float(0.32), mask), float(0.62), scuff);
      m.clearcoatNode = mask.mul(float(1).sub(scuff));
      if (l.normalMap) m.normalMap = l.normalMap;
    } else {
      m.colorNode = mix(paintNear, scuffOf(paintNear), scuff.mul(0.75));
      m.roughnessNode = mix(float(0.34), float(0.62), scuff);
      m.clearcoatNode = float(1).sub(scuff);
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
      m.emissiveNode = base.mul(lampGlow(base, lampNear)).mul(lampAlive(dented.local, broken, info));
      near.push(add(mesh, m, false));
    }
  }

  // --- the shade under it ------------------------------------------------------------------------
  // the road under a car sees almost no sky: without this a car in soft light seems to hover (the
  // player's own has its contact shadow in the render pipeline)
  {
    const L = (info.frontM + info.rearM) / 2, W = info.widthM / 2, middle = (info.frontM - info.rearM) / 2, pad = 0.55;
    const plane = new PlaneGeometry(2 * (L + pad), 2 * (W + pad)).rotateX(-Math.PI / 2).translate(middle, 0.05, 0);
    const m = new MeshBasicNodeMaterial({ name: `traffic-shade-${key}`, transparent: true, depthWrite: false });
    m.polygonOffset = true;
    m.polygonOffsetFactor = -3;
    m.polygonOffsetUnits = -6;
    m.colorNode = vec3(0, 0, 0);
    const at = positionGeometry.xz.sub(vec2(middle, 0)).abs().sub(vec2(L - 0.35, W - 0.3)).max(vec2(0, 0));
    m.opacityNode = float(1).sub(smoothstep(0, 0.85, at.length())).mul(0.82);
    const shade = add(new Mesh(plane, m), m, false, capacity, false);
    shade.name = `traffic-${key}-shade`;
    shade.receiveShadow = false;
    near.push(shade);
  }

  // --- wheel ----------------------------------------------------------------------------------
  let wheel: InstancedMesh | null = null;
  const wheelMeshes = meshesUnder(root, 'wheel');
  if (wheelMeshes.length > 0) {
    const m = new MeshStandardNodeMaterial({ name: `traffic-wheel-${key}`, metalness: 0.35, roughness: 0.7 });
    const c = vertexColour();
    // (road dust and brake dust: a clean white wheel cover glares against a car at dusk)
    m.colorNode = c.xyz.mul(vec3(0.55, 0.54, 0.52));
    m.roughnessNode = c.w.clamp(0.1, 1);
    wheel = add(wheelMeshes[0]!, m, true, capacity * 4, false);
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
    far = add(farMeshes[0]!, m, true, capacity, false);
  }

  const hubs = (['FL', 'FR', 'RL', 'RR'] as const).map((q) => new Vector3(...info.hubs[q]));
  return {
    key, info, near, wheel, far, nearPaint, nearLamp, nearDamage, farPaint, farLamp, capacity,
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
  /** the dent, world space: centre, radius (0 = none), push × depth */
  dentX: number; dentY: number; dentZ: number; dentR: number;
  pushX: number; pushY: number; pushZ: number;
  /** broken lamps, 0..1: FL, FR, RL, RR */
  brokenFL: number; brokenFR: number; brokenRL: number; brokenRR: number;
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
  const dmg = parts.nearDamage.array as Float32Array;
  const o = i * DAMAGE_STRIDE;
  dmg[o] = car.dentX;
  dmg[o + 1] = car.dentY;
  dmg[o + 2] = car.dentZ;
  dmg[o + 3] = car.dentR;
  dmg[o + 4] = car.pushX;
  dmg[o + 5] = car.pushY;
  dmg[o + 6] = car.pushZ;
  dmg[o + 7] = 0;
  dmg[o + 8] = car.brokenFL;
  dmg[o + 9] = car.brokenFR;
  dmg[o + 10] = car.brokenRL;
  dmg[o + 11] = car.brokenRR;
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
    parts.nearDamage.needsUpdate = true;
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
