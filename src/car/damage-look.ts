/**
 * The damage drawn on the car's own materials (TSL node materials; WebGPU and WebGL2).
 *
 *   const look = installDamageLook(model.root, bodyShape);   // once, after the model is bound
 *   look.update(damage);                                      // once a frame (uploads only on change)
 *
 * Dents are vertex displacement on the GPU: every material on the body and the glass gets the same
 * `positionNode`, which pushes each vertex by the sum of the dents (`DamageModel.packDents`: a
 * centre, a radius and a push per dent) in the car frame (damage.ts `displacementAt` is the same
 * maths in plain JavaScript, without the folds), so neighbouring parts (paint, trim,
 * lamps, glass) move together and never part at their seams. Hard hits fold the metal (a coarse
 * noise scaled by the dent's crumple), the wheel arches keep their shape, and no point moves
 * further than that part of the car may (deep at the bumpers, shallow at the cabin). The normal is
 * rebuilt from the displaced surface by finite differences, so light and reflections follow the
 * dent. The same positionNode runs in the shadow pass (three uses it there), so shadows dent too.
 *
 * The paint gets creases (a ridged noise, as a bump), scuffed and hazy clear coat, scratches that
 * run the way the car slid, primer and bare metal where it was gouged or folded, and rub marks.
 * Trim scuffs. Lamps on a broken corner go dark and their glass cracks; a hard front hit cracks the
 * windscreen in a web from one point. Everything is driven by uniforms: nothing is compiled when a
 * hit happens (the pipelines are built with the car, behind the loading screen). With no damage
 * the extra work is one uniform test per vertex and per pixel.
 */
import { type Material, Matrix4, type Mesh, type Object3D, Vector3, Vector4 } from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  atan,
  cross,
  dot,
  float,
  floor,
  fract,
  fwidth,
  length,
  log,
  materialColor,
  materialRoughness,
  max,
  min,
  mix,
  mx_cell_noise_float,
  mx_noise_float,
  mx_noise_vec3,
  mx_worley_noise_vec2,
  normalGeometry,
  normalLocal,
  normalView,
  positionGeometry,
  positionLocal,
  saturate,
  select,
  sin,
  smoothstep,
  step,
  uniform,
  uniformArray,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { DAMAGE, type DamageBodyShape, type DamageModel, FIELD } from './damage';
import { CAR_PART_MATRIX_KEY, CAR_PART_ZONE_KEY, bumpFromHeight, resolveCarMaterialName } from './model';

/**
 * A TSL node whose value type the compiler does not track (the project's way, see
 * src/render/tsl-extras.ts): the shader compiler checks the types anyway.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseNode = any;

/** `mesh.userData` keys: 1 when the mesh dents, and the car-frame → mesh matrix */
export const DAMAGE_DEFORM_KEY = 'stradaDeform';
export const DAMAGE_INVERSE_KEY = 'stradaPartInverse';

export const DAMAGE_LOOK = Object.freeze({
  /** folds of crushed metal: noise frequency (1/m) and amplitude per metre of crumpled depth */
  foldFrequency: 4.5,
  foldGain: 0.35,
  /** finite-difference step for the dented normal, metres */
  normalStep: 0.015,
  /** creases: ridged noise frequency (1/m), height per metre of crumple (and its limit) */
  creaseFrequency: 7,
  creaseGain: 0.09,
  creaseMax: 0.012,
  /** scratches: pitch across them and segment length along them, metres */
  scratchPitch: 0.0011,
  scratchSegment: 0.08,
  /** lamps: a corner's lamps are those beyond this far ahead of the front axle / behind the rear axle */
  lampBeyondAxle: 0.25,
  /** radial cracks in a cracked windscreen */
  crackRays: 15,
  /** cracked glass of a lamp: shard size, metres */
  shard: 0.055,
});

/** colours (linear) of what shows under the paint */
const PRIMER = [0.19, 0.19, 0.185] as const;
const STEEL = [0.52, 0.52, 0.53] as const;
const SCRATCH = [0.34, 0.35, 0.35] as const;
const RUB = [0.04, 0.038, 0.035] as const;

/** library names whose meshes scuff like black trim */
const TRIM_NAMES = new Set(['trim_black', 'plastic_black', 'matte_black', 'carbon', 'grille', 'dark_chrome', 'chrome', 'exhaust', 'underbody', 'metal_satin']);
const LAMP_NAMES = new Set(['light_front', 'light_rear', 'light_brake', 'light_indicator', 'light_reverse']);
const LENS_NAMES = new Set(['lens', 'lens_smoke']);

export interface DamageLookReport {
  /** meshes that dent (body and glass) */
  readonly meshes: number;
  /** materials given the dent */
  readonly materials: number;
  readonly paint: number;
  readonly trim: number;
  readonly lamps: number;
  readonly lenses: number;
  readonly glass: number;
  /** materials on the body that already had a positionNode of their own (left undented) */
  readonly skipped: readonly string[];
  /** the windscreen as measured from the glass: centre, normal, up-slope, half its width, length up the slope */
  readonly windscreen: { centre: Vector3; normal: Vector3; up: Vector3; halfWidth: number; length: number } | null;
}

export interface DamageLook {
  readonly report: DamageLookReport;
  /** brings the uniforms up to date with the model (cheap when nothing changed) */
  update(model: DamageModel): void;
  /** the uniforms, for tests and tools */
  readonly uniforms: {
    readonly active: { value: number };
    readonly lamps: { value: Vector4 };
    readonly crack: { value: Vector4 };
    readonly dentA: readonly Vector4[];
    readonly dentB: readonly Vector4[];
  };
  dispose(): void;
}

const IDENTITY = new Matrix4();

function safeUnit(v: LooseNode, fallback: LooseNode): LooseNode {
  const d = dot(v, v);
  return select(d.greaterThan(1e-12), v.mul(d.max(1e-12).inverseSqrt()), fallback);
}

/** Measures the windscreen: the glass of `root` that faces forward, in the car frame. */
function measureWindscreen(meshes: readonly Mesh[]): DamageLookReport['windscreen'] {
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const n = new Vector3();
  const sumN = new Vector3();
  const sumC = new Vector3();
  let area = 0;
  let zMax = 0;
  const points: Vector3[] = [];
  for (const mesh of meshes) {
    const position = mesh.geometry.getAttribute('position');
    if (!position) continue;
    const index = mesh.geometry.index;
    const toCar = (mesh.userData[CAR_PART_MATRIX_KEY] as Matrix4 | undefined) ?? IDENTITY;
    const count = index ? index.count : position.count;
    for (let i = 0; i + 2 < count; i += 3) {
      a.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(toCar);
      b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1).applyMatrix4(toCar);
      c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2).applyMatrix4(toCar);
      n.subVectors(b, a).cross(new Vector3().subVectors(c, a));
      const w = n.length();
      if (!(w > 1e-10)) continue;
      n.divideScalar(w);
      // either winding: the windscreen faces forward and up
      if (n.x < 0) n.negate();
      if (n.x < 0.35 || Math.abs(n.z) > 0.6) continue;
      sumN.addScaledVector(n, w);
      sumC.addScaledVector(a, w / 3).addScaledVector(b, w / 3).addScaledVector(c, w / 3);
      area += w;
      zMax = Math.max(zMax, Math.abs(a.z), Math.abs(b.z), Math.abs(c.z));
      points.push(a.clone(), b.clone(), c.clone());
    }
  }
  if (!(area > 1e-6)) return null;
  const centre = sumC.divideScalar(area);
  const normal = sumN.normalize();
  // up the slope: across the car is +Z, so up is Z × normal
  const up = new Vector3(0, 0, 1).cross(normal).normalize();
  if (up.y < 0) up.negate();
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    const s = p.clone().sub(centre).dot(up);
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
  }
  return { centre, normal, up, halfWidth: zMax, length: Math.max(0.1, hi - lo) };
}

export function installDamageLook(root: Object3D, shape: DamageBodyShape): DamageLook {
  const L = DAMAGE_LOOK;
  const dentA = Array.from({ length: DAMAGE.maxDents }, () => new Vector4());
  const dentB = Array.from({ length: DAMAGE.maxDents }, () => new Vector4());
  const scrapeA = Array.from({ length: DAMAGE.maxScrapes }, () => new Vector4());
  const scrapeB = Array.from({ length: DAMAGE.maxScrapes }, () => new Vector4());
  const scrapeC = Array.from({ length: DAMAGE.maxScrapes }, () => new Vector4());
  const scrapeD = Array.from({ length: DAMAGE.maxScrapes }, () => new Vector4());
  const uDentA: LooseNode = uniformArray(dentA as unknown as never[], 'vec4');
  const uDentB: LooseNode = uniformArray(dentB as unknown as never[], 'vec4');
  const uScrapeA: LooseNode = uniformArray(scrapeA as unknown as never[], 'vec4');
  const uScrapeB: LooseNode = uniformArray(scrapeB as unknown as never[], 'vec4');
  const uScrapeC: LooseNode = uniformArray(scrapeC as unknown as never[], 'vec4');
  const uScrapeD: LooseNode = uniformArray(scrapeD as unknown as never[], 'vec4');
  const active = uniform(0);
  const lampsU = uniform(new Vector4());
  const lampsAny = uniform(0);
  const crackU = uniform(new Vector4());
  const screenNormal = uniform(new Vector3(1, 0, 0));
  const screenUp = uniform(new Vector3(0, 1, 0));

  // per mesh: car frame ↔ mesh, and whether it dents at all (a material may be shared with a wheel or the cabin)
  const toCar: LooseNode = uniform(new Matrix4()).onObjectUpdate(({ object }) => (object?.userData[CAR_PART_MATRIX_KEY] as Matrix4 | undefined) ?? IDENTITY);
  const toMesh: LooseNode = uniform(new Matrix4()).onObjectUpdate(({ object }) => (object?.userData[DAMAGE_INVERSE_KEY] as Matrix4 | undefined) ?? IDENTITY);
  const deformable: LooseNode = uniform(0).onObjectUpdate(({ object }) => (object?.userData[DAMAGE_DEFORM_KEY] === 1 ? 1 : 0));

  // vertex → fragment: (dent depth m, crumpled depth m, scrape 0..1, 0), the scratches' direction,
  // the undented car-frame position and normal (the paint's damage is laid out on the panel)
  const vDamage: LooseNode = varyingProperty('vec4', 'v_stradaDamage');
  const vAlong: LooseNode = varyingProperty('vec3', 'v_stradaDamageAlong');
  const vPart: LooseNode = varyingProperty('vec3', 'v_stradaDamagePart');
  const vNormal: LooseNode = varyingProperty('vec3', 'v_stradaDamageNormal');

  const archRadius = Math.max(0.3, shape.tyreRadius + FIELD.archMargin);

  /** displacement (xyz, metres, car frame) and crumpled depth (w) at a car-frame point */
  const field = Fn(([p]: [LooseNode]) => {
    const d = vec3(0, 0, 0).toVar();
    const crumple = float(0).toVar();
    Loop(DAMAGE.maxDents, ({ i }: { i: LooseNode }) => {
      const a = uDentA.element(i);
      const b = uDentB.element(i);
      const push = b.xyz;
      const depth = length(push);
      const dir = push.div(max(depth, 1e-5));
      const q = p.sub(a.xyz);
      const along = dot(q, dir);
      const r2 = max(a.w.mul(a.w), 1e-4);
      const s2 = dot(q, q).sub(along.mul(along)).div(r2).add(along.mul(along).div(r2.mul(FIELD.alongReach * FIELD.alongReach)));
      const w = max(float(1).sub(s2), 0);
      const bump = w.mul(w);
      d.addAssign(push.mul(bump));
      crumple.addAssign(depth.mul(b.w).mul(bump));
    });
    // crushed metal folds: it does not move as one sheet
    d.addAssign((mx_noise_vec3(p.mul(L.foldFrequency)) as LooseNode).mul(crumple.mul(L.foldGain)));
    // the wheel arches keep their shape (the tyres turn inside them)
    let keep: LooseNode = float(1);
    for (const w of shape.wheels) {
      const q = p.sub(vec3(w.x, w.y, w.z));
      const inPlane = float(1).sub(smoothstep(FIELD.archSideFrom, FIELD.archSideTo, abs(q.z)));
      const inside = float(1).sub(smoothstep(archRadius, archRadius + FIELD.archFade, length(q.xy)));
      keep = keep.mul(float(1).sub(inPlane.mul(inside)));
    }
    d.mulAssign(keep);
    // never deeper than that part of the car may go: the bumpers give, the cabin does not
    const front = mix(float(DAMAGE.capSide), float(DAMAGE.capFront), smoothstep(shape.frontAxle + FIELD.capFrontFrom, shape.frontAxle + FIELD.capFrontTo, p.x));
    const rear = mix(float(DAMAGE.capSide), float(DAMAGE.capRear), float(1).sub(smoothstep(shape.rearAxle + FIELD.capRearTo, shape.rearAxle + FIELD.capRearFrom, p.x)));
    const cap = max(front, rear);
    d.mulAssign(min(float(1), cap.div(max(length(d), 1e-5))));
    return vec4(d, crumple);
  });

  /** how much the scrapes cover a point (x) and the direction of the strongest one's scratches */
  const scraped = Fn(([p, n]: [LooseNode, LooseNode]) => {
    const best = float(0).toVar();
    const along = vec3(1, 0, 0).toVar();
    Loop(DAMAGE.maxScrapes, ({ i }: { i: LooseNode }) => {
      const a = uScrapeA.element(i);
      const b = uScrapeB.element(i);
      const c = uScrapeC.element(i);
      const e = uScrapeD.element(i);
      const ab = b.xyz.sub(a.xyz);
      const t = saturate(dot(p.sub(a.xyz), ab).div(max(dot(ab, ab), 1e-6)));
      const gap = length(p.sub(a.xyz.add(ab.mul(t))));
      const band = float(1).sub(smoothstep(a.w.mul(0.5), a.w.mul(1.6).add(0.02), gap));
      const facing = smoothstep(0.15, 0.55, dot(n, c.xyz));
      const w = band.mul(facing).mul(b.w);
      If(w.greaterThan(best), () => {
        best.assign(w);
        along.assign(e.xyz);
      });
    });
    return vec4(along, best);
  });

  const vertex = Fn(() => {
    const p0 = (toCar.mul(vec4(positionGeometry, 1)) as LooseNode).xyz.toVar();
    const n0 = safeUnit((toCar.mul(vec4(normalGeometry, 0)) as LooseNode).xyz, vec3(0, 1, 0)).toVar();
    const position = vec3(positionLocal).toVar();
    const damage = vec4(0).toVar();
    const along = vec3(1, 0, 0).toVar();
    If(active.mul(deformable).greaterThan(0.5), () => {
      const f0 = field(p0).toVar();
      const ref = select(abs(n0.y).lessThan(0.9), vec3(0, 1, 0), vec3(1, 0, 0));
      const t1 = safeUnit(cross(n0, ref), vec3(1, 0, 0)).toVar();
      const t2 = cross(n0, t1).toVar();
      const f1 = field(p0.add(t1.mul(L.normalStep)));
      const f2 = field(p0.add(t2.mul(L.normalStep)));
      const e1 = t1.mul(L.normalStep).add(f1.xyz.sub(f0.xyz));
      const e2 = t2.mul(L.normalStep).add(f2.xyz.sub(f0.xyz));
      const n1 = safeUnit(cross(e1, e2), n0);
      position.addAssign((toMesh.mul(vec4(f0.xyz, 0)) as LooseNode).xyz);
      normalLocal.assign(safeUnit((toMesh.mul(vec4(n1, 0)) as LooseNode).xyz, normalGeometry));
      const s = scraped(p0, n0);
      along.assign(s.xyz);
      damage.assign(vec4(length(f0.xyz), f0.w, s.w, 0));
    });
    vDamage.assign(damage);
    vAlong.assign(along);
    vPart.assign(p0);
    vNormal.assign(n0);
    return position;
  })();

  // --- the paint ------------------------------------------------------------------------------

  /** ridged noise: 1 on the fold lines of the crushed metal */
  const foldAt = (p: LooseNode): LooseNode => float(1).sub(abs(mx_noise_float(p.mul(L.creaseFrequency)) as LooseNode)).pow(3);

  /** (scuff, scratch, gouge or chip, rub mark), 0..1 each; zero work while the car is whole */
  const masks: LooseNode = Fn(() => {
    const out = vec4(0).toVar();
    If(active.greaterThan(0.5), () => {
      const p = vPart;
      const n = safeUnit(vNormal, vec3(0, 1, 0));
      const along = safeUnit(vAlong, vec3(1, 0, 0));
      const sw = saturate(vDamage.z);
      const crumple = smoothstep(0.004, 0.05, vDamage.y);
      const blot = (mx_noise_float(p.mul(11)) as LooseNode).mul(0.5).add(0.5);
      // where it was struck: the clear coat scuffed and rubbed, strongest at the middle of the dent
      const struck = smoothstep(0.01, 0.04, vDamage.x).mul(smoothstep(0.35, 0.8, (mx_noise_float(p.mul(24)) as LooseNode).mul(0.5).add(0.5).add((mx_noise_float(p.mul(61)) as LooseNode).mul(0.2))));
      const scuff: LooseNode = saturate(sw.mul(mix(float(0.55), float(1), blot)).add(crumple.mul(0.35).mul(blot)).add(struck.mul(0.75)));
      // fine scratches through the clear coat, running the way the car slid
      const across = safeUnit(cross(along, n), vec3(0, 1, 0));
      const u = dot(p, across).div(L.scratchPitch);
      const v = dot(p, along).div(L.scratchSegment);
      const lane = floor(u);
      const segment = floor(v.add((mx_cell_noise_float(vec2(lane, 3.7)) as LooseNode).mul(4)));
      const density = sw.mul(0.75);
      const has = step(float(1).sub(density), mx_cell_noise_float(vec2(lane, segment)) as LooseNode);
      const thin = float(1).sub(smoothstep(0.18, 0.42, abs(fract(u).sub(0.5))));
      const resolved = float(1).sub(smoothstep(0.5, 1.5, fwidth(u)));
      const fine = mix(density.mul(0.4), has.mul(thin), resolved);
      const us = dot(p, across).div(0.006);
      const vs = dot(p, along).div(0.3);
      const streakLane = floor(us);
      const streakHas = step(float(1).sub(sw.mul(0.42)), mx_cell_noise_float(vec2(streakLane, floor(vs.add((mx_cell_noise_float(vec2(streakLane, 1.9)) as LooseNode).mul(3))))) as LooseNode);
      const streakThin = float(1).sub(smoothstep(0.12, 0.4, abs(fract(us).sub(0.5))));
      const streakResolved = float(1).sub(smoothstep(0.6, 1.6, fwidth(us)));
      const streak = mix(sw.mul(0.42).mul(0.3), streakHas.mul(streakThin), streakResolved);
      const scratch = max(fine, streak.mul(0.85)).mul(smoothstep(0.03, 0.2, sw));
      // gouges to the metal where it scraped hard, chips where the metal folded
      const ug = u.div(9);
      const gougeHas = step(float(1).sub(sw.mul(0.16)), mx_cell_noise_float(vec2(floor(ug), floor(v.mul(0.35)))) as LooseNode);
      const gouge = gougeHas.mul(float(1).sub(smoothstep(0.15, 0.4, abs(fract(ug).sub(0.5))))).mul(smoothstep(0.35, 0.8, sw));
      const chip = step(0.82, mx_cell_noise_float(floor(p.div(0.025))) as LooseNode).mul(smoothstep(0.75, 0.95, foldAt(p))).mul(crumple);
      const rub = scuff.mul((mx_noise_float(p.mul(23)) as LooseNode).mul(0.35).add(0.65)).mul(0.6).add(struck.mul(0.35));
      out.assign(vec4(scuff, scratch, max(gouge, chip), rub));
    });
    return out;
  })();

  /** crease height, metres (a bump for the paint's normal) */
  const crease: LooseNode = Fn(() => {
    const h = float(0).toVar();
    If(active.greaterThan(0.5), () => {
      const cr = vDamage.y;
      const fold = foldAt(vPart);
      const wrinkle = mx_noise_float(vPart.mul(21)) as LooseNode;
      h.assign(min(cr.mul(L.creaseGain), L.creaseMax).mul(fold).add(wrinkle.mul(min(cr.mul(0.02), 0.0025))));
    });
    return h;
  })();

  /** the paint normal's tilt from the creases (view space; zero on a whole panel) */
  const creaseTilt = (): LooseNode => (bumpFromHeight(crease) as LooseNode).sub(normalView);

  const damagePaint = (m: Material): void => {
    const pm = m as unknown as {
      colorNode: LooseNode;
      roughnessNode: LooseNode;
      metalnessNode: LooseNode;
      normalNode: LooseNode;
      clearcoatNode: LooseNode;
      clearcoatRoughnessNode: LooseNode;
      clearcoatNormalNode: LooseNode;
      metalness: number;
      roughness: number;
      clearcoat: number;
      clearcoatRoughness: number;
    };
    const base = vec4(pm.colorNode ?? materialColor) as LooseNode;
    let c: LooseNode = base.rgb;
    c = mix(c, c.mul(0.55).add(vec3(0.11, 0.11, 0.105)), masks.x.mul(0.8));
    c = mix(c, vec3(...RUB), masks.w.mul(0.5));
    c = mix(c, vec3(...SCRATCH), masks.y.mul(0.95));
    c = mix(c, mix(vec3(...PRIMER), vec3(...STEEL), step(0.5, (mx_cell_noise_float as LooseNode)(floor(vPart.div(0.02))))), masks.z);
    pm.colorNode = vec4(c, base.a);
    const rough: LooseNode = pm.roughnessNode ?? float(pm.roughness);
    pm.roughnessNode = max(rough, max(mix(float(0.28), float(0.6), masks.x), max(masks.y.mul(0.45), masks.z.mul(0.7))));
    const metal: LooseNode = pm.metalnessNode ?? float(pm.metalness);
    // scratches and primer scatter light like a dielectric; bare steel stays metal
    pm.metalnessNode = mix(metal, float(0), max(masks.y, masks.x.mul(0.5)));
    const coat: LooseNode = pm.clearcoatNode ?? float(pm.clearcoat);
    pm.clearcoatNode = coat.mul(float(1).sub(max(masks.x.mul(0.75), max(masks.y.mul(0.9), masks.z))));
    const coatRough: LooseNode = pm.clearcoatRoughnessNode ?? float(pm.clearcoatRoughness);
    pm.clearcoatRoughnessNode = mix(coatRough, float(0.35), masks.x);
    const tilt = creaseTilt();
    pm.normalNode = safeUnit((pm.normalNode ?? normalView).add(tilt), normalView);
    pm.clearcoatNormalNode = safeUnit((pm.clearcoatNormalNode ?? normalView).add(tilt), normalView);
  };

  const damageTrim = (m: Material): void => {
    const tm = m as unknown as { colorNode: LooseNode; roughnessNode: LooseNode };
    const base = vec4(tm.colorNode ?? materialColor) as LooseNode;
    const scuff = max(masks.x.mul(0.55), masks.y.mul(0.3));
    tm.colorNode = vec4(mix(base.rgb, vec3(0.1, 0.1, 0.1), scuff), base.a);
    tm.roughnessNode = max((tm.roughnessNode ?? materialRoughness) as LooseNode, scuff.mul(0.8));
  };

  /** how broken the lamps of the corner a point belongs to are, 0..1 (0 for anything not at a corner) */
  const cornerBroken = (p: LooseNode): LooseNode => {
    const left = step(p.z, 0);
    const atFront = step(shape.frontAxle + L.lampBeyondAxle, p.x);
    const atRear = step(p.x, shape.rearAxle - L.lampBeyondAxle);
    const f = mix(lampsU.y, lampsU.x, left);
    const r = mix(lampsU.w, lampsU.z, left);
    return f.mul(atFront).add(r.mul(atRear));
  };

  const damageLamp = (m: Material): void => {
    const lm = m as unknown as { emissiveNode: LooseNode };
    if (lm.emissiveNode === null || lm.emissiveNode === undefined) return;
    const alive = float(1).sub(smoothstep(DAMAGE.lampDead - 0.04, DAMAGE.lampDead, cornerBroken(vPart)));
    lm.emissiveNode = (lm.emissiveNode as LooseNode).mul(alive);
  };

  /** the crack lines of a broken lamp's glass, 0..1 */
  const lensCrack: LooseNode = Fn(() => {
    const out = float(0).toVar();
    If(lampsAny.greaterThan(0.5), () => {
      const amount = smoothstep(DAMAGE.lampCracked - 0.05, DAMAGE.lampCracked + 0.15, cornerBroken(vPart));
      const f = mx_worley_noise_vec2(vPart.div(L.shard), 1) as LooseNode;
      const e = f.y.sub(f.x);
      const w = max(fwidth(e).mul(1.1), 0.012);
      out.assign(float(1).sub(smoothstep(w.mul(0.5), w.mul(1.5), e)).mul(amount));
    });
    return out;
  })();

  const damageLens = (m: Material): void => {
    const gm = m as unknown as { colorNode: LooseNode; opacityNode: LooseNode; roughnessNode: LooseNode; opacity: number; roughness: number };
    const base = vec4(gm.colorNode ?? materialColor) as LooseNode;
    gm.colorNode = vec4(mix(base.rgb, vec3(0.22, 0.22, 0.23), lensCrack), base.a);
    gm.opacityNode = max((gm.opacityNode ?? float(gm.opacity)) as LooseNode, lensCrack.mul(0.6));
    gm.roughnessNode = mix((gm.roughnessNode ?? float(gm.roughness)) as LooseNode, float(0.5), lensCrack);
  };

  /**
   * The windscreen's crack, 0..1: a crushed spot where it was struck, cracks running out of it in
   * all directions (of different lengths, a little wavy), and broken rings round it.
   */
  const screenCrack: LooseNode = Fn(() => {
    const out = float(0).toVar();
    If(crackU.w.greaterThan(0.001), () => {
      const level = crackU.w;
      const n = safeUnit(vNormal, vec3(0, 1, 0));
      const onScreen = smoothstep(0.82, 0.93, abs(dot(n, screenNormal)));
      const q = vPart.sub(crackU.xyz);
      const u = q.z;
      const v = dot(q, screenUp);
      const r = max(length(vec2(u, v)), 1e-4);
      const a = atan(v, u);
      const reach = float(0.12).add(level.mul(0.75));
      // a crack is about a millimetre wide, and never thinner than a pixel
      const w = max(max(fwidth(u), fwidth(v)).mul(0.55), 0.0004);
      // radial cracks: one per sector, jittered within it, each of its own length
      const sector = (2 * Math.PI) / L.crackRays;
      const wavy = a.add((mx_noise_float(vec2(r.mul(7), 1.3)) as LooseNode).mul(0.05));
      const k0 = floor(wavy.add(Math.PI).div(sector));
      const ray = (dk: number): LooseNode => {
        const k = k0.add(dk);
        const ak = k.add(0.5).add((mx_cell_noise_float(vec2(k, 7.1)) as LooseNode).sub(0.5).mul(0.7)).mul(sector).sub(Math.PI);
        const len = reach.mul((mx_cell_noise_float(vec2(k, 3.3)) as LooseNode).mul(0.9).add(0.45));
        const off = r.mul(abs(sin(wavy.sub(ak))));
        return float(1).sub(smoothstep(w.mul(0.6), w.mul(1.6), off)).mul(float(1).sub(smoothstep(len.mul(0.7), len, r)));
      };
      const rays = max(ray(0), max(ray(-1), ray(1)));
      // rings, spaced wider further out, broken into arcs
      const growth = 1.65;
      const lr = log(r.div(0.012)).div(Math.log(growth));
      const ring = floor(lr);
      const dRing = abs(fract(lr).sub(0.5)).mul(r).mul(Math.log(growth));
      const arc = step(0.42, (mx_noise_float(vec2(a.mul(2.3), ring.mul(1.7))) as LooseNode).mul(0.5).add(0.5));
      const rings = float(1).sub(smoothstep(w.mul(0.6), w.mul(1.6), dRing)).mul(arc).mul(step(1, ring)).mul(float(1).sub(smoothstep(reach.mul(0.45), reach.mul(0.8), r)));
      const star = float(1).sub(smoothstep(0.008, 0.03, r));
      out.assign(max(max(rays, rings), star).mul(onScreen));
    });
    return out;
  })();

  const damageGlass = (m: Material): void => {
    const gm = m as unknown as { colorNode: LooseNode; opacityNode: LooseNode; roughnessNode: LooseNode; opacity: number; roughness: number };
    const base = vec4(gm.colorNode ?? materialColor) as LooseNode;
    gm.colorNode = vec4(mix(base.rgb, vec3(0.26, 0.27, 0.28), screenCrack), base.a);
    gm.opacityNode = max((gm.opacityNode ?? float(gm.opacity)) as LooseNode, screenCrack.mul(0.55));
    gm.roughnessNode = mix((gm.roughnessNode ?? float(gm.roughness)) as LooseNode, float(0.55), screenCrack);
  };

  // --- install on the body's materials --------------------------------------------------------

  const bodyMaterials = new Set<Material>();
  const glassMeshes: Mesh[] = [];
  let meshes = 0;
  root.updateWorldMatrix(true, true);
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const zone = mesh.userData[CAR_PART_ZONE_KEY] as string | undefined;
    if (zone !== 'body' && zone !== 'glass') return;
    const toCarMatrix = (mesh.userData[CAR_PART_MATRIX_KEY] as Matrix4 | undefined) ?? IDENTITY;
    mesh.userData[DAMAGE_INVERSE_KEY] = toCarMatrix.clone().invert();
    mesh.userData[DAMAGE_DEFORM_KEY] = 1;
    meshes++;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      bodyMaterials.add(m);
      if (resolveCarMaterialName(m.name) === 'glass') glassMeshes.push(mesh);
    }
  });

  let paint = 0;
  let trim = 0;
  let lamps = 0;
  let lenses = 0;
  let glass = 0;
  let materials = 0;
  const skipped: string[] = [];
  for (const m of bodyMaterials) {
    const nm = m as Material & { isNodeMaterial?: boolean; positionNode: LooseNode };
    if (nm.isNodeMaterial !== true) continue;
    if (nm.positionNode !== null && nm.positionNode !== undefined) {
      skipped.push(m.name);
      continue;
    }
    nm.positionNode = vertex;
    materials++;
    const name = resolveCarMaterialName(m.name);
    if (name === 'paint') {
      damagePaint(m);
      paint++;
    } else if (name !== null && LAMP_NAMES.has(name)) {
      damageLamp(m);
      lamps++;
    } else if (name !== null && LENS_NAMES.has(name)) {
      damageLens(m);
      lenses++;
    } else if (name === 'glass') {
      damageGlass(m);
      glass++;
    } else if (name !== null && TRIM_NAMES.has(name)) {
      damageTrim(m);
      trim++;
    }
    m.needsUpdate = true;
  }

  const windscreen = measureWindscreen(glassMeshes);
  if (windscreen !== null) {
    screenNormal.value.copy(windscreen.normal);
    screenUp.value.copy(windscreen.up);
  }
  const report: DamageLookReport = { meshes, materials, paint, trim, lamps, lenses, glass, skipped, windscreen };

  const dentData = new Float32Array(DAMAGE.maxDents * 8);
  const scrapeData = new Float32Array(DAMAGE.maxScrapes * 16);
  let seen = -1;
  const crackCentre = new Vector3();

  return {
    report,
    uniforms: { active, lamps: lampsU, crack: crackU, dentA, dentB },
    update(model: DamageModel): void {
      if (model.version === seen) return;
      seen = model.version;
      model.packDents(dentData);
      for (let i = 0; i < DAMAGE.maxDents; i++) {
        const o = i * 8;
        (dentA[i] as Vector4).set(dentData[o] as number, dentData[o + 1] as number, dentData[o + 2] as number, dentData[o + 3] as number);
        (dentB[i] as Vector4).set(dentData[o + 4] as number, dentData[o + 5] as number, dentData[o + 6] as number, dentData[o + 7] as number);
      }
      model.packScrapes(scrapeData);
      for (let i = 0; i < DAMAGE.maxScrapes; i++) {
        const o = i * 16;
        (scrapeA[i] as Vector4).fromArray(scrapeData, o);
        (scrapeB[i] as Vector4).fromArray(scrapeData, o + 4);
        (scrapeC[i] as Vector4).fromArray(scrapeData, o + 8);
        (scrapeD[i] as Vector4).fromArray(scrapeData, o + 12);
      }
      active.value = model.dents.length > 0 || model.scrapes.length > 0 ? 1 : 0;
      const l = model.lamps;
      lampsU.value.set(l[0] ?? 0, l[1] ?? 0, l[2] ?? 0, l[3] ?? 0);
      lampsAny.value = Math.max(l[0] ?? 0, l[1] ?? 0, l[2] ?? 0, l[3] ?? 0) > DAMAGE.lampCracked - 0.05 ? 1 : 0;
      if (windscreen !== null && model.crack > 0) {
        // a little below the middle of the glass, on the side the hit came from
        crackCentre.copy(windscreen.centre).addScaledVector(windscreen.up, -0.12 * windscreen.length);
        crackCentre.z = model.crackPan * 0.55 * windscreen.halfWidth;
        crackU.value.set(crackCentre.x, crackCentre.y, crackCentre.z, model.crack);
      } else {
        crackU.value.set(0, 0, 0, 0);
      }
    },
    dispose(): void {
      // the materials belong to the car model (model.dispose() releases them); the uniforms hold nothing on the GPU of their own
      bodyMaterials.clear();
    },
  };
}
