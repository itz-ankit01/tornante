/**
 * Sparks, smoke and fire from a damaged car: three instanced billboards (one draw each), simulated
 * on the CPU (a few hundred particles at most) in world space. No lights are added (a new light
 * would recompile every lit material): sparks and flames are emissive and bloom, smoke is lit by
 * the scene like any surface (a soft sphere-like normal), so it is pale by day and dark at dusk.
 *
 *   const fx = createDamageFx(scene);
 *   fx.sparks(point, carVelocityAtPoint, push, slideSpeed, strength, dt);   // a scrape, per physics step
 *   fx.update(dt, car.matrixWorld, carVelocity, damage);                    // per frame (simulated time)
 *   fx.view(cameraPosition, inside);                                        // draw order against the glass
 *
 * The meshes are drawn from the start with one empty instance, so their pipelines are built with
 * everything else behind the loading screen (a crash never waits for a shader).
 */
import {
  AdditiveBlending,
  DoubleSide,
  DynamicDrawUsage,
  type Matrix4,
  InstancedBufferAttribute,
  InstancedMesh,
  MeshBasicNodeMaterial,
  MeshLambertNodeMaterial,
  NormalBlending,
  PlaneGeometry,
  type Scene,
  Vector3,
} from 'three/webgpu';
import { Fn, abs, cameraPosition, cos, cross, dot, float, fract, instancedBufferAttribute, length, max, mix, mx_noise_float, normalLocal, positionGeometry, saturate, select, sin, smoothstep, step, vec3, vec4 } from 'three/tsl';
import type { Vec3 } from '../app/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseNode = any;

export const FX = Object.freeze({
  sparks: 192,
  smoke: 44,
  flames: 56,
  /** sparks per second at a scrape: base + per m/s of sliding, times its strength */
  sparkRate: 90,
  sparkRatePerSpeed: 30,
  sparkLife: [0.18, 0.5] as const,
  /** emission of a fresh spark (pre-exposed units; a marker light is 30) */
  sparkGlow: 90,
  sparkWidth: 0.012,
  /** a streak is as long as the distance the spark covers in this time (motion blur), at least `sparkMinLength` */
  sparkShutter: 0.022,
  sparkMinLength: 0.04,
  /** smoke puffs per second: base + per unit of smoke */
  smokeRate: 3,
  smokeRatePerUnit: 13,
  smokeLife: [2.6, 4.6] as const,
  /** steam and thick smoke (linear albedo) */
  steam: [0.6, 0.61, 0.62] as const,
  soot: [0.07, 0.066, 0.062] as const,
  /** flames per second at a full fire (by the root of its strength: a small fire is still one fire, not five loose tongues) */
  flameRate: 110,
  /** embers thrown up out of a fire, per second */
  emberRate: 14,
  flameLife: [0.28, 0.6] as const,
  /** a flame's emission at its hottest (pre-exposed units; additive, so overlapping flames add up) */
  flameGlow: 1.5,
  /** broken pieces thrown off by a hit: how many at most, per unit of strength, how long they lie on the road */
  debris: 96,
  debrisPerHit: 34,
  debrisLife: 40,
  /** render order outside (after the car's glass, 8-10) and from the cabin (before it) */
  orderOutside: 12,
  orderInside: 4,
});

export interface DamageFxSources {
  readonly smoke01: number;
  readonly fire01: number;
  /** x of the front of the body in the car frame (the engine bay is just behind it) */
  readonly front: number;
}

export interface DamageFx {
  /** sparks where the body slides along something hard (all world space) */
  sparks(point: Vec3, velocity: Vec3, push: Vec3, slideSpeed: number, strength01: number, dt: number): void;
  /**
   * pieces thrown off by a hit (world space): where, the direction the car was pushed (they fly
   * that way, back off what was hit), the car's velocity, the hit's strength, the ground's height
   * there, the paint's linear colour and the share of the pieces that are lamp glass
   */
  debris(point: Vec3, push: Vec3, velocity: Vec3, strength01: number, groundY: number, paint: Vec3, glass: number): void;
  /** advances the particles by `dt` seconds of simulated time and emits smoke and flames */
  update(dt: number, car: Matrix4, velocity: Vec3, sources: DamageFxSources): void;
  /** the camera this frame: smoke is sorted back to front and drawn before or after the car's glass */
  view(camera: Vec3, inside: boolean): void;
  clear(): void;
  readonly live: { readonly sparks: number; readonly smoke: number; readonly flames: number; readonly debris: number };
  readonly meshes: readonly InstancedMesh[];
  dispose(): void;
}

interface Pool {
  readonly capacity: number;
  count: number;
  /** position xyz, velocity xyz, age, life, size0, size1, seed, kind-specific */
  readonly data: Float32Array;
}
const STRIDE = 12;

function pool(capacity: number): Pool {
  return { capacity, count: 0, data: new Float32Array(capacity * STRIDE) };
}

/** a particle slot (reusing the oldest when the pool is full) */
function take(p: Pool): number {
  if (p.count < p.capacity) return p.count++ * STRIDE;
  // full: overwrite the oldest (largest age / life)
  let worst = 0;
  let worstAge = -1;
  for (let i = 0; i < p.count; i++) {
    const o = i * STRIDE;
    const a = (p.data[o + 6] as number) / Math.max(1e-3, p.data[o + 7] as number);
    if (a > worstAge) {
      worstAge = a;
      worst = o;
    }
  }
  return worst;
}

/** removes dead particles (age ≥ life), keeping the rest packed */
function compact(p: Pool): void {
  let w = 0;
  for (let i = 0; i < p.count; i++) {
    const o = i * STRIDE;
    if ((p.data[o + 6] as number) >= (p.data[o + 7] as number)) continue;
    if (w !== i) p.data.copyWithin(w * STRIDE, o, o + STRIDE);
    w++;
  }
  p.count = w;
}

const rand = (a: number, b: number): number => a + (b - a) * Math.random();
/** linear colours of broken pieces */
const PLASTIC_PIECE: Vec3 = { x: 0.025, y: 0.025, z: 0.027 };
const GLASS_PIECE: Vec3 = { x: 0.5, y: 0.53, z: 0.56 };

interface Billboard {
  readonly mesh: InstancedMesh;
  readonly a: InstancedBufferAttribute;
  readonly b: InstancedBufferAttribute;
  readonly c: InstancedBufferAttribute;
}

function billboard(scene: Scene, name: string, capacity: number, build: (a: LooseNode, b: LooseNode, c: LooseNode) => MeshBasicNodeMaterial | MeshLambertNodeMaterial): Billboard {
  const geometry = new PlaneGeometry(1, 1);
  const a = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const b = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const c = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
  const material = build(instancedBufferAttribute(a), instancedBufferAttribute(b), instancedBufferAttribute(c));
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = name;
  // one empty instance (size 0) keeps the mesh drawn, so it is compiled with the rest of the scene
  mesh.count = 1;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = FX.orderOutside;
  scene.add(mesh);
  return { mesh, a, b, c };
}

function safeUnit(v: LooseNode, fallback: LooseNode): LooseNode {
  const d = dot(v, v);
  return select(d.greaterThan(1e-12), v.mul(d.max(1e-12).inverseSqrt()), fallback);
}

/** camera-facing axes at a world point */
function facing(centre: LooseNode): { toCam: LooseNode; right: LooseNode; up: LooseNode } {
  const toCam = safeUnit(cameraPosition.sub(centre), vec3(0, 0, 1));
  const right = safeUnit(cross(vec3(0, 1, 0), toCam), vec3(1, 0, 0));
  const up = cross(toCam, right);
  return { toCam, right, up };
}

/** white-yellow when fresh, orange, then dull red as it cools (heat 1 → 0) */
function heatColour(heat: LooseNode): LooseNode {
  const cool = mix(vec3(0.75, 0.1, 0.02), vec3(1, 0.42, 0.08), smoothstep(0.0, 0.5, heat));
  return mix(cool, vec3(1, 0.86, 0.58), smoothstep(0.5, 1, heat));
}

export function createDamageFx(scene: Scene): DamageFx {
  const sparks = pool(FX.sparks);
  const smoke = pool(FX.smoke);
  const flames = pool(FX.flames);
  const pieces = pool(FX.debris);
  let sparkCarry = 0;
  let smokeCarry = 0;
  let flameCarry = 0;
  let emberCarry = 0;

  // --- sparks: streaks along their velocity, additive ------------------------------------------
  const sparkMesh = billboard(scene, 'damage-sparks', FX.sparks, (a, b, c) => {
    const m = new MeshBasicNodeMaterial({ name: 'damage-sparks' });
    m.transparent = true;
    m.depthWrite = false;
    m.blending = AdditiveBlending;
    m.fog = false;
    m.toneMapped = false;
    const corner = positionGeometry.xy;
    m.positionNode = Fn(() => {
      const centre = a.xyz;
      const dir = safeUnit(c.xyz, vec3(0, 1, 0));
      const toCam = safeUnit(cameraPosition.sub(centre), vec3(0, 0, 1));
      const side = safeUnit(cross(dir, toCam), vec3(1, 0, 0));
      return centre.add(dir.mul(corner.y.mul(c.w))).add(side.mul(corner.x.mul(a.w)));
    })();
    const across = float(1).sub(corner.x.mul(2).pow(2));
    const tail = smoothstep(-0.5, 0.5, corner.y);
    m.colorNode = vec4(heatColour(b.x).mul(b.y).mul(saturate(across)).mul(tail), 1);
    return m;
  });

  // --- smoke: soft puffs lit by the scene (diffuse only: many puffs overlap on screen) ------------
  const smokeMesh = billboard(scene, 'damage-smoke', FX.smoke, (a, b, c) => {
    const m = new MeshLambertNodeMaterial({ name: 'damage-smoke' });
    m.transparent = true;
    m.depthWrite = false;
    m.blending = NormalBlending;
    const corner = positionGeometry.xy;
    m.positionNode = Fn(() => {
      const centre = a.xyz;
      const { toCam, right, up } = facing(centre);
      // a puff is lit like a ball: the corners lean away from the camera
      const k = corner.mul(2);
      normalLocal.assign(safeUnit(right.mul(k.x).add(up.mul(k.y)).add(toCam.mul(0.75)), toCam));
      return centre.add(right.mul(corner.x.mul(a.w))).add(up.mul(corner.y.mul(a.w)));
    })();
    m.colorNode = vec4(b.xyz, 1);
    const r = length(corner.mul(2));
    const wisp = mx_noise_float(vec3(corner.mul(3.1), c.x)) as LooseNode;
    const soft = float(1).sub(smoothstep(0.25, 1.0, r.add(wisp.mul(0.22))));
    m.opacityNode = saturate(soft.mul(b.w));
    return m;
  });

  // --- flames: tall soft blobs, additive ---------------------------------------------------------
  const flameMesh = billboard(scene, 'damage-flames', FX.flames, (a, b, c) => {
    const m = new MeshBasicNodeMaterial({ name: 'damage-flames' });
    m.transparent = true;
    m.depthWrite = false;
    m.blending = AdditiveBlending;
    m.fog = false;
    m.toneMapped = false;
    const corner = positionGeometry.xy;
    m.positionNode = Fn(() => {
      const centre = a.xyz;
      const { right, up } = facing(centre);
      return centre.add(right.mul(corner.x.mul(a.w))).add(up.mul(corner.y.mul(a.w.mul(c.y))));
    })();
    const k = corner.mul(2);
    const lick = mx_noise_float(vec3(k.x.mul(2.2), k.y.mul(1.4).sub(c.x.mul(3)), c.x)) as LooseNode;
    const shape = float(1).sub(smoothstep(0.2, 1.0, length(vec3(k.x.add(lick.mul(0.35).mul(k.y.add(1))).mul(mix(float(1.15), float(2.6), k.y.mul(0.5).add(0.5))), k.y.mul(0.85).add(0.15), 0)).add(lick.mul(0.35))));
    const core = smoothstep(0.35, 1.0, shape);
    const flame = mix(vec3(0.9, 0.16, 0.02), vec3(1, 0.42, 0.06), smoothstep(0.15, 0.7, b.x));
    const colour = mix(flame, vec3(1, 0.68, 0.22), core.mul(b.x).mul(0.55));
    m.colorNode = vec4(colour.mul(b.y).mul(max(shape, 0)), 1);
    return m;
  });

  // --- debris: small irregular pieces, tumbling in the air, lying flat once down -------------------
  const debrisMesh = billboard(scene, 'damage-debris', FX.debris, (a, b, c) => {
    const m = new MeshLambertNodeMaterial({ name: 'damage-debris' });
    // opaque cut-outs: nothing to sort, and they write depth
    m.alphaTest = 0.5;
    m.side = DoubleSide;
    const corner = positionGeometry.xy;
    m.positionNode = Fn(() => {
      const centre = a.xyz;
      const { toCam, right, up } = facing(centre);
      const landed = c.y;
      // lying on the road, turned about the vertical by its own angle
      const ang = c.x.mul(6.2831);
      const flatX = vec3(cos(ang), 0, sin(ang));
      const flatZ = vec3(sin(ang).negate(), 0, cos(ang));
      const flying = right.mul(corner.x).add(up.mul(corner.y));
      const lying = flatX.mul(corner.x).add(flatZ.mul(corner.y));
      normalLocal.assign(safeUnit(mix(toCam, vec3(0, 1, 0), landed), vec3(0, 1, 0)));
      return centre.add(mix(flying, lying, landed).mul(a.w));
    })();
    m.colorNode = vec4(b.xyz, 1);
    // a jagged shard, a different one each
    const k = corner.mul(2);
    const edge = abs(k.x).mul(mix(float(0.7), float(1.4), fract(c.x.mul(7.3)))).add(abs(k.y).mul(mix(float(0.6), float(1.3), fract(c.x.mul(13.1)))));
    const jag = (mx_noise_float(vec3(k.mul(1.7), c.x.mul(31))) as LooseNode).mul(0.35);
    m.opacityNode = step(edge.add(jag), float(1));
    return m;
  });

  const meshes = [sparkMesh, smokeMesh, flameMesh, debrisMesh];
  const v = new Vector3();
  const order: number[] = [];
  const dist: number[] = [];
  let camera: Vec3 = { x: 0, y: 0, z: 0 };
  let debrisColour: Vec3 = { x: 0.02, y: 0.1, z: 0.06 };
  let uploadedEmpty = [false, false, false, false];

  const local = (car: Matrix4, x: number, y: number, z: number): Vector3 => v.set(x, y, z).applyMatrix4(car);

  const integrate = (p: Pool, dt: number, gravity: number, drag: number, lift: number): void => {
    const d = p.data;
    const keep = Math.exp(-drag * dt);
    for (let i = 0; i < p.count; i++) {
      const o = i * STRIDE;
      d[o + 6] = (d[o + 6] as number) + dt;
      d[o + 4] = ((d[o + 4] as number) - gravity * dt + lift * dt) * keep;
      d[o + 3] = (d[o + 3] as number) * keep;
      d[o + 5] = (d[o + 5] as number) * keep;
      d[o] = (d[o] as number) + (d[o + 3] as number) * dt;
      d[o + 1] = (d[o + 1] as number) + (d[o + 4] as number) * dt;
      d[o + 2] = (d[o + 2] as number) + (d[o + 5] as number) * dt;
    }
    compact(p);
  };

  /** writes a pool into its mesh (an empty instance when there is nothing) */
  const upload = (which: number, p: Pool, fill: (o: number, i: number) => void, sortByDistance: boolean): void => {
    const bb = meshes[which] as Billboard;
    const A = bb.a.array as Float32Array;
    if (p.count === 0) {
      if (uploadedEmpty[which] === true) return;
      A.fill(0, 0, 4);
      bb.a.needsUpdate = true;
      bb.mesh.count = 1;
      uploadedEmpty[which] = true;
      return;
    }
    uploadedEmpty[which] = false;
    order.length = p.count;
    for (let i = 0; i < p.count; i++) order[i] = i;
    if (sortByDistance) {
      dist.length = p.count;
      for (let i = 0; i < p.count; i++) {
        const o = i * STRIDE;
        dist[i] = Math.hypot((p.data[o] as number) - camera.x, (p.data[o + 1] as number) - camera.y, (p.data[o + 2] as number) - camera.z);
      }
      order.sort((x, y) => (dist[y] as number) - (dist[x] as number));
    }
    for (let k = 0; k < p.count; k++) fill((order[k] as number) * STRIDE, k);
    bb.mesh.count = p.count;
    bb.a.needsUpdate = true;
    bb.b.needsUpdate = true;
    bb.c.needsUpdate = true;
  };

  const handle: DamageFx = {
    meshes: meshes.map((m) => m.mesh),
    get live() {
      return { sparks: sparks.count, smoke: smoke.count, flames: flames.count, debris: pieces.count };
    },

    sparks(point, velocity, push, slideSpeed, strength01, dt): void {
      const rate = (FX.sparkRate + FX.sparkRatePerSpeed * slideSpeed) * Math.min(1, Math.max(0, strength01));
      sparkCarry += rate * dt;
      const n = Math.min(24, Math.floor(sparkCarry));
      sparkCarry -= n;
      const d = sparks.data;
      for (let i = 0; i < n; i++) {
        const o = take(sparks);
        d[o] = point.x + rand(-0.02, 0.02);
        d[o + 1] = point.y + rand(-0.02, 0.02);
        d[o + 2] = point.z + rand(-0.02, 0.02);
        // torn off the car: part of its speed, thrown off the surface and up, spread
        const keep = rand(0.35, 0.9);
        const out = rand(0.8, 3);
        const spread = rand(1.2, 4.2);
        const ax = rand(-1, 1);
        const ay = rand(-0.2, 1);
        const az = rand(-1, 1);
        const al = Math.hypot(ax, ay, az) || 1;
        d[o + 3] = velocity.x * keep + push.x * out + (ax / al) * spread;
        d[o + 4] = velocity.y * keep + push.y * out + (ay / al) * spread + rand(0.5, 2.2);
        d[o + 5] = velocity.z * keep + push.z * out + (az / al) * spread;
        d[o + 6] = 0;
        d[o + 7] = rand(FX.sparkLife[0], FX.sparkLife[1]);
        d[o + 8] = FX.sparkWidth * rand(0.7, 1.4);
        d[o + 9] = 0;
        d[o + 10] = Math.random();
        d[o + 11] = 0;
      }
    },

    debris(point, push, velocity, strength01, groundY, paint, glass): void {
      const n = Math.min(FX.debris, Math.round(4 + FX.debrisPerHit * Math.min(1, Math.max(0, strength01))));
      const d = pieces.data;
      for (let i = 0; i < n; i++) {
        const o = take(pieces);
        d[o] = point.x + rand(-0.15, 0.15);
        d[o + 1] = Math.max(groundY + 0.05, point.y + rand(-0.1, 0.15));
        d[o + 2] = point.z + rand(-0.15, 0.15);
        // back off what was hit, up, scattered; a part of the car's own speed
        const out = rand(0.6, 3.2) * (0.5 + strength01);
        d[o + 3] = velocity.x * rand(0.2, 0.6) + push.x * out + rand(-1.6, 1.6);
        d[o + 4] = rand(0.8, 3.2) * (0.5 + strength01);
        d[o + 5] = velocity.z * rand(0.2, 0.6) + push.z * out + rand(-1.6, 1.6);
        d[o + 6] = 0;
        d[o + 7] = FX.debrisLife * rand(0.8, 1);
        d[o + 8] = rand(0.025, 0.07) * (Math.random() < 0.15 ? 2 : 1);
        d[o + 9] = groundY;
        d[o + 10] = Math.random();
        // what it is: lamp glass, paint, or black plastic
        const r = Math.random();
        d[o + 11] = r < glass ? 2 : r < glass + 0.45 ? 1 : 0;
      }
      debrisColour = paint;
    },

    update(dt, car, velocity, sources): void {
      const step = Math.min(0.1, Math.max(0, dt));
      if (step > 0) {
        integrate(sparks, step, 9.81, 1.2, 0);
        integrate(smoke, step, 0, 0.7, 0.35);
        integrate(flames, step, 0, 1.5, 1.2);
        // debris: falls, then lies where it landed
        {
          const d = pieces.data;
          for (let i = 0; i < pieces.count; i++) {
            const o = i * STRIDE;
            d[o + 6] = (d[o + 6] as number) + step;
            if ((d[o + 1] as number) <= (d[o + 9] as number) + 0.005 && (d[o + 4] as number) <= 0) continue; // lying
            d[o + 4] = (d[o + 4] as number) - 9.81 * step;
            d[o] = (d[o] as number) + (d[o + 3] as number) * step;
            d[o + 1] = (d[o + 1] as number) + (d[o + 4] as number) * step;
            d[o + 2] = (d[o + 2] as number) + (d[o + 5] as number) * step;
            if ((d[o + 1] as number) <= (d[o + 9] as number) + 0.005) {
              d[o + 1] = (d[o + 9] as number) + 0.005;
              d[o + 3] = 0;
              d[o + 4] = 0;
              d[o + 5] = 0;
            }
          }
          compact(pieces);
        }

        // smoke and steam from under the bonnet
        const s = sources.smoke01;
        const fire = sources.fire01;
        if (s > 0.02 || fire > 0.01) {
          smokeCarry += (FX.smokeRate + FX.smokeRatePerUnit * Math.max(s, fire)) * step;
          const n = Math.min(6, Math.floor(smokeCarry));
          smokeCarry -= n;
          const dark = Math.max(fire, Math.min(1, Math.max(0, (s - 0.45) / 0.45)));
          for (let i = 0; i < n; i++) {
            const o = take(smoke);
            const p = local(car, sources.front - rand(0.35, 0.9), rand(0.92, 1.05), rand(-0.38, 0.38));
            const d = smoke.data;
            d[o] = p.x;
            d[o + 1] = p.y;
            d[o + 2] = p.z;
            d[o + 3] = velocity.x * 0.35 + rand(-0.3, 0.3);
            d[o + 4] = velocity.y * 0.35 + rand(0.6, 1.1) + fire * 1.2;
            d[o + 5] = velocity.z * 0.35 + rand(-0.3, 0.3);
            d[o + 6] = 0;
            d[o + 7] = rand(FX.smokeLife[0], FX.smokeLife[1]);
            d[o + 8] = rand(0.22, 0.35);
            d[o + 9] = rand(1.0, 1.8) * (0.6 + 0.4 * Math.max(s, fire));
            d[o + 10] = Math.random() * 10;
            // peak opacity and darkness
            d[o + 11] = Math.min(0.8, 0.2 + 0.45 * s + 0.3 * fire) + Math.floor(dark * 100);
          }
        }
        if (fire > 0.01) {
          emberCarry += FX.emberRate * fire * step;
          const embers = Math.min(4, Math.floor(emberCarry));
          emberCarry -= embers;
          const d = sparks.data;
          for (let i = 0; i < embers; i++) {
            const o = take(sparks);
            const p = local(car, sources.front - rand(0.3, 0.8), rand(0.8, 1.1), rand(-0.4, 0.4));
            d[o] = p.x;
            d[o + 1] = p.y;
            d[o + 2] = p.z;
            d[o + 3] = velocity.x * 0.5 + rand(-1.2, 1.2);
            d[o + 4] = velocity.y * 0.5 + rand(3, 6.5);
            d[o + 5] = velocity.z * 0.5 + rand(-1.2, 1.2);
            d[o + 6] = 0;
            d[o + 7] = rand(0.5, 1.1);
            d[o + 8] = FX.sparkWidth * rand(0.6, 1.1);
            d[o + 9] = 0;
            d[o + 10] = Math.random();
            d[o + 11] = 0;
          }
          flameCarry += FX.flameRate * Math.sqrt(fire) * step;
          const n = Math.min(8, Math.floor(flameCarry));
          flameCarry -= n;
          for (let i = 0; i < n; i++) {
            const o = take(flames);
            // out of the gaps round the crushed bonnet, low on it
            const p = local(car, sources.front - rand(0.2, 0.85), rand(0.68, 0.86), rand(-0.5, 0.5));
            const d = flames.data;
            d[o] = p.x;
            d[o + 1] = p.y;
            d[o + 2] = p.z;
            d[o + 3] = velocity.x * 0.6 + rand(-0.2, 0.2);
            d[o + 4] = velocity.y * 0.6 + rand(0.5, 1.5);
            d[o + 5] = velocity.z * 0.6 + rand(-0.2, 0.2);
            d[o + 6] = 0;
            d[o + 7] = rand(FX.flameLife[0], FX.flameLife[1]);
            d[o + 8] = rand(0.3, 0.55) * (0.5 + 0.5 * Math.sqrt(fire));
            d[o + 9] = 0;
            d[o + 10] = Math.random() * 10;
            d[o + 11] = 0;
          }
        }
      }

      // --- to the GPU
      upload(0, sparks, (o, k) => {
        const d = sparks.data;
        const t = (d[o + 6] as number) / (d[o + 7] as number);
        const vx = d[o + 3] as number;
        const vy = d[o + 4] as number;
        const vz = d[o + 5] as number;
        const speed = Math.hypot(vx, vy, vz) || 1;
        const A = sparkMesh.a.array as Float32Array;
        const B = sparkMesh.b.array as Float32Array;
        const C = sparkMesh.c.array as Float32Array;
        A[k * 4] = d[o] as number;
        A[k * 4 + 1] = d[o + 1] as number;
        A[k * 4 + 2] = d[o + 2] as number;
        A[k * 4 + 3] = (d[o + 8] as number) * (1 - 0.5 * t);
        B[k * 4] = 1 - t;
        B[k * 4 + 1] = FX.sparkGlow * (1 - t) * (1 - t);
        B[k * 4 + 2] = 0;
        B[k * 4 + 3] = 0;
        C[k * 4] = vx / speed;
        C[k * 4 + 1] = vy / speed;
        C[k * 4 + 2] = vz / speed;
        C[k * 4 + 3] = Math.max(FX.sparkMinLength, speed * FX.sparkShutter);
      }, false);
      upload(1, smoke, (o, k) => {
        const d = smoke.data;
        const t = (d[o + 6] as number) / (d[o + 7] as number);
        const packed = d[o + 11] as number;
        const dark = Math.floor(packed) / 100;
        const peak = packed - Math.floor(packed);
        const A = smokeMesh.a.array as Float32Array;
        const B = smokeMesh.b.array as Float32Array;
        const C = smokeMesh.c.array as Float32Array;
        A[k * 4] = d[o] as number;
        A[k * 4 + 1] = d[o + 1] as number;
        A[k * 4 + 2] = d[o + 2] as number;
        A[k * 4 + 3] = (d[o + 8] as number) + ((d[o + 9] as number) - (d[o + 8] as number)) * Math.sqrt(t);
        // darker as it is thicker, paler as it thins out
        const grey = (i: number): number => (FX.steam[i] as number) + ((FX.soot[i] as number) - (FX.steam[i] as number)) * dark * (1 - 0.4 * t);
        B[k * 4] = grey(0);
        B[k * 4 + 1] = grey(1);
        B[k * 4 + 2] = grey(2);
        // fades in quickly, out slowly
        B[k * 4 + 3] = peak * Math.min(1, t * 8) * (1 - t) * (1 - t);
        C[k * 4] = d[o + 10] as number;
        C[k * 4 + 1] = 0;
        C[k * 4 + 2] = 0;
        C[k * 4 + 3] = 0;
      }, true);
      upload(2, flames, (o, k) => {
        const d = flames.data;
        const t = (d[o + 6] as number) / (d[o + 7] as number);
        const A = flameMesh.a.array as Float32Array;
        const B = flameMesh.b.array as Float32Array;
        const C = flameMesh.c.array as Float32Array;
        A[k * 4] = d[o] as number;
        A[k * 4 + 1] = d[o + 1] as number;
        A[k * 4 + 2] = d[o + 2] as number;
        // grows, then shrinks as it burns out
        A[k * 4 + 3] = (d[o + 8] as number) * (0.6 + 0.8 * Math.sin(Math.PI * Math.min(1, t * 1.1)));
        B[k * 4] = 1 - t;
        B[k * 4 + 1] = FX.flameGlow * (1 - t);
        B[k * 4 + 2] = 0;
        B[k * 4 + 3] = 0;
        C[k * 4] = (d[o + 10] as number) + t * 2;
        C[k * 4 + 1] = 1.7;
        C[k * 4 + 2] = 0;
        C[k * 4 + 3] = 0;
      }, true);
      upload(3, pieces, (o, k) => {
        const d = pieces.data;
        const A = debrisMesh.a.array as Float32Array;
        const B = debrisMesh.b.array as Float32Array;
        const C = debrisMesh.c.array as Float32Array;
        const left = (d[o + 7] as number) - (d[o + 6] as number);
        A[k * 4] = d[o] as number;
        A[k * 4 + 1] = d[o + 1] as number;
        A[k * 4 + 2] = d[o + 2] as number;
        // shrinks away in its last seconds
        A[k * 4 + 3] = (d[o + 8] as number) * Math.min(1, left / 1.5);
        const kind = d[o + 11] as number;
        const colour = kind === 2 ? GLASS_PIECE : kind === 1 ? debrisColour : PLASTIC_PIECE;
        B[k * 4] = colour.x;
        B[k * 4 + 1] = colour.y;
        B[k * 4 + 2] = colour.z;
        B[k * 4 + 3] = 0;
        C[k * 4] = d[o + 10] as number;
        C[k * 4 + 1] = (d[o + 1] as number) <= (d[o + 9] as number) + 0.006 && (d[o + 4] as number) === 0 ? 1 : 0;
        C[k * 4 + 2] = 0;
        C[k * 4 + 3] = 0;
      }, false);
    },

    // (debris is uploaded with the rest, below)
    view(position, inside): void {
      camera = { x: position.x, y: position.y, z: position.z };
      const order = inside ? FX.orderInside : FX.orderOutside;
      for (const m of meshes) m.mesh.renderOrder = order;
    },

    clear(): void {
      sparks.count = 0;
      smoke.count = 0;
      flames.count = 0;
      pieces.count = 0;
      sparkCarry = 0;
      smokeCarry = 0;
      flameCarry = 0;
      emberCarry = 0;
      uploadedEmpty = [false, false, false, false];
    },

    dispose(): void {
      for (const m of meshes) {
        m.mesh.removeFromParent();
        m.mesh.geometry.dispose();
        (m.mesh.material as MeshBasicNodeMaterial | MeshLambertNodeMaterial).dispose();
        m.mesh.dispose();
      }
    },
  };
  return handle;
}
