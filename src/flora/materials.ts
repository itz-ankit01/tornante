/**
 * Node materials for the flora library (TSL; WebGPU and the WebGL2 fallback).
 *
 * Every material places its instances in the vertex stage from two per-instance vec4 streams
 * (see chunks.ts): A = (x, y, z, scale), B = (yaw, tint, lean.x, lean.z). The level of detail of
 * an instance is a function of its distance from the VIEW camera (a uniform, so shadow passes
 * agree with the main pass); levels cross-fade with a screen-door dither, and instances a level
 * does not draw collapse to a point in the vertex stage. Shadows come from a separate, very light
 * stand-in mesh per species that exists only in the shadow maps.
 *
 *  - wood and rock: MeshStandardNodeMaterial with the scanned colour, normal and roughness maps,
 *    moss by height and facing, darkening and gloss when wet;
 *  - foliage: MeshSSSNodeMaterial, two-sided and alpha-tested, with normals bent toward the
 *    crown's outward direction (soft volume), occlusion inside the crown and light transmitted
 *    through the leaves from each scene light (so back-lit crowns glow and shadows still apply);
 *  - impostors: camera-facing cards that read a baked atlas of views (colour, object-space
 *    normal, depth) and are lit by the same lights.
 *
 * All of them are ordinary lit materials: sun, sky light, fog and shadows come from the scene.
 * Per-species numbers are uniforms, not constants, so species share compiled pipelines.
 */
import {
  DoubleSide, FrontSide, MeshBasicNodeMaterial, MeshSSSNodeMaterial, MeshStandardNodeMaterial, Vector2, Vector3, Vector4,
  type NodeBuilder, type Texture,
} from 'three/webgpu';
import * as TSL from 'three/tsl';
import type { FloraKind } from './types';
import type { LodRanges } from './tiers';
import type { LookRecord, SpeciesRecord } from './catalog';

/**
 * TSL nodes are typed loosely here: @types/three 0.187 does not describe r188's node methods
 * precisely enough for long chains, and every graph below is exercised on both backends by the
 * dev page (dev/flora) instead.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;
const {
  Fn, attribute, bool, cameraPosition, cameraViewMatrix, cos, dFdx, dFdy, dot, faceDirection, float, floor, fract, frameId, interleavedGradientNoise, log2,
  max, mix, normalLocal, normalMap, normalView, normalWorld, normalize, positionGeometry, positionPrevious, positionWorld, screenCoordinate, select,
  sin, smoothstep, sqrt, texture, textureSize, uniform, uv, vec2, vec3, vec4, atan,
} = TSL as unknown as Record<string, N>;

/**
 * Where an instance's two vec4 streams come from: the per-instance attributes `instA` / `instB`
 * (the default), or nodes computed in the vertex stage (the ground-cover field, cover-field.ts).
 *   A = (x, y, z, scale)    B = (yaw, tint, lean.x, lean.z)
 */
export interface InstanceSource {
  readonly a: N;
  readonly b: N;
}

const attributeSource = (): InstanceSource => ({ a: attribute('instA', 'vec4'), b: attribute('instB', 'vec4') });

/**
 * Whether the screen-door dithers (level cross-fades, the impostors' view pick) change from frame
 * to frame. On the tiers with temporal anti-aliasing they must: a fixed pattern is a fixed
 * halftone the temporal filter cannot average, and it crawls over the crowns as the camera moves;
 * a pattern that moves every frame is resolved into a smooth fade. Without the temporal filter a
 * moving pattern would flicker, so the low tier keeps the fixed one. Set once, before the
 * materials are built.
 */
let temporalDither = false;
export function setTemporalDither(on: boolean): void {
  temporalDither = on;
}

/**
 * The leaves' and the wood's colours: 'green' for daylight, 'autumn' the warmer, brighter leaves and
 * the darker trunks of the evening look (config/scene-lake.ts Surroundings). Set once, before the
 * materials are built, like the dither.
 */
let palette: 'autumn' | 'green' = 'green';
export function setFloraPalette(name: 'autumn' | 'green'): void {
  palette = name;
}
export function floraPalette(): 'autumn' | 'green' {
  return palette;
}

/** Interleaved gradient noise in 0..1, shifted every frame when the dither is temporal. */
function ditherNoise(offset: N = null): N {
  const p: N = offset ? screenCoordinate.xy.add(offset) : screenCoordinate.xy;
  if (!temporalDither) return interleavedGradientNoise(p);
  // 5.588238 px a frame (Jimenez 2014): sixteen well-spread patterns before it repeats
  const shift: N = float(frameId).mod(16).floor().mul(5.588238);
  return interleavedGradientNoise(p.add(vec2(shift, shift)));
}

/** Per-frame uniforms shared by every flora material. */
export class FloraUniforms {
  /** position of the view camera: levels of detail are measured from it in every pass */
  readonly viewPosition: N = uniform(new Vector3());
  /**
   * the view camera's horizontal forward (x, z) and the cosine of the half-angle that bounds what it
   * sees across the ground, with a margin (-1: everything round it, as when it looks down)
   */
  readonly viewCone: N = uniform(new Vector3(0, 1, -1));
  readonly time: N = uniform(0);
  /** unit direction the wind blows toward, (x, z) */
  readonly windDir: N = uniform(new Vector2(0.8, 0.6));
  readonly windStrength: N = uniform(0.35);
  /** 0 dry .. 1 soaked: darker, glossier wood, rock and leaves */
  readonly wetness: N = uniform(0.5);
}

/** Per-species uniforms: level ranges and dimensions. */
export class SpeciesUniforms {
  /** nearEnd, nearBand, midEnd, midBand */
  readonly rangeA: N = uniform(new Vector4());
  /** farEnd, farBand, shadowEnd, height the distance is measured to */
  readonly rangeB: N = uniform(new Vector4());
  /** height, crown centre y, crown radius xz, crown radius y */
  readonly dims: N = uniform(new Vector4(1, 0.5, 0.5, 0.5));
  /** trunk bend, branch sway, leaf flutter (per metre of height, at wind strength 1) */
  readonly wind: N = uniform(new Vector3(0.02, 0.006, 0.02));
  /** foliage: transmission, normal bend toward the crown; solids: moss amount, desaturation */
  readonly look: N = uniform(new Vector4(0.6, 0.55, 0.3, 0));
  readonly leafTint: N = uniform(new Vector3(1, 1, 1));
  readonly woodTint: N = uniform(new Vector3(1, 1, 1));
  /** times the leaf picture repeats over a card: 2 halves the leaves (needs a repeating texture) */
  readonly leafRepeat: N = uniform(1);

  setRanges(r: LodRanges, centerY: number): void {
    const band = (b: number): number => Math.max(b, 1e-3);
    this.rangeA.value.set(r.nearEnd, band(r.nearBand), r.midEnd, band(r.midBand));
    this.rangeB.value.set(r.farEnd, band(r.farBand), r.shadowEnd, centerY);
  }
}

const WIND_BY_KIND: Readonly<Record<FloraKind, readonly [number, number, number]>> = {
  tree: [0.02, 0.006, 0.0016],
  sapling: [0.035, 0.012, 0.004],
  shrub: [0.03, 0.02, 0.012],
  plant: [0.2, 0.06, 0.03],
  grass: [0.28, 0.05, 0.02],
  rock: [0, 0, 0],
  cliff: [0, 0, 0],
  log: [0, 0, 0],
};

const LOOK_BY_KIND: Readonly<Record<FloraKind, Required<Pick<LookRecord, 'transmission' | 'bend' | 'moss'>>>> = {
  tree: { transmission: 0.6, bend: 0.55, moss: 0.35 },
  sapling: { transmission: 0.6, bend: 0.45, moss: 0.15 },
  shrub: { transmission: 0.55, bend: 0.4, moss: 0 },
  plant: { transmission: 0.5, bend: 0.3, moss: 0 },
  grass: { transmission: 0.5, bend: 0.5, moss: 0 },
  rock: { transmission: 0, bend: 0, moss: 0.55 },
  cliff: { transmission: 0, bend: 0, moss: 0.5 },
  log: { transmission: 0, bend: 0, moss: 0.5 },
};

/**
 * The birches' cards carry one picture of a spray a metre and more across, so each leaf was the size
 * of a hand: the picture is laid three times each way (its rim is clear, so the copies do not show a
 * join). The oaks' sprays are laid twice.
 */
export const leafRepeat = (id: string): number => (id.startsWith('birch') ? 3 : id.startsWith('oak') ? 2 : 1);

export function speciesUniforms(record: SpeciesRecord, ranges: LodRanges): SpeciesUniforms {
  const s = new SpeciesUniforms();
  const centerY = record.kind === 'plant' || record.kind === 'grass' ? 0 : record.height * 0.5;
  s.setRanges(ranges, centerY);
  s.dims.value.set(Math.max(record.height, 0.01), record.crown.centerY, Math.max(record.crown.radiusXZ, 0.01), Math.max(record.crown.radiusY, 0.01));
  const w = WIND_BY_KIND[record.kind];
  const response = record.look?.wind ?? 1;
  s.wind.value.set(w[0] * response, w[1] * response, w[2] * response);
  const look = LOOK_BY_KIND[record.kind];
  s.look.value.set(record.look?.transmission ?? look.transmission, record.look?.bend ?? look.bend, record.look?.moss ?? look.moss, record.look?.desaturate ?? 0);
  s.leafRepeat.value = leafRepeat(record.id);
  if (record.look?.leafTint) s.leafTint.value.set(...record.look.leafTint);
  if (record.look?.woodTint) s.woodTint.value.set(...record.look.woodTint);
  return s;
}

// ---------------------------------------------------------------------------------------------
// level of detail

const fadeOut = (d: N, end: N, band: N): N => select(d.lessThan(end.sub(band)), float(1), select(d.lessThan(end), d.sub(end.sub(band)).div(band).sub(1), float(-2)));
const fadeIn = (d: N, end: N, band: N): N => select(d.lessThan(end.sub(band)), float(-2), select(d.lessThan(end), d.sub(end.sub(band)).div(band), float(1)));

/** The shaders' version of tiers.ts `lodState()`. */
export function lodStateNode(s: SpeciesUniforms, level: 0 | 1 | 2, d: N): N {
  const A = s.rangeA, B = s.rangeB;
  if (level === 0) return fadeOut(d, A.x, A.y);
  if (level === 1) {
    const a = fadeIn(d, A.x, A.y);
    return select(a.lessThan(1), a, fadeOut(d, A.z, A.w));
  }
  const a = fadeIn(d, A.z, A.w);
  return select(a.lessThan(1), a, fadeOut(d, B.x, B.y));
}

/** Screen-door cross-fade: `state` of the pixels when fading in, the complement when fading out. */
export function ditherMask(state: N): N {
  const noise = ditherNoise();
  return select(state.greaterThanEqual(0), noise.lessThan(state), noise.greaterThanEqual(state.add(1)));
}

// ---------------------------------------------------------------------------------------------
// instance placement

const extras = (): N => attribute('_flora', 'vec4');

/** Rotation about +Y by `yaw` (what an instance matrix would do). */
function yawRotate(v: N, yaw: N): N {
  const c = cos(yaw), s = sin(yaw);
  return vec3(v.x.mul(c).add(v.z.mul(s)), v.y, v.z.mul(c).sub(v.x.mul(s)));
}

/** Rotation taking +Y to the unit vector `n` (shortest arc). */
function leanRotate(v: N, n: N): N {
  const k = float(1).div(n.y.add(1));
  return vec3(
    v.x.mul(float(1).sub(n.x.mul(n.x).mul(k))).add(v.y.mul(n.x)).sub(v.z.mul(n.x).mul(n.z).mul(k)),
    v.y.mul(n.y).sub(v.x.mul(n.x)).sub(v.z.mul(n.z)),
    v.z.mul(float(1).sub(n.z.mul(n.z).mul(k))).add(v.y.mul(n.z)).sub(v.x.mul(n.x).mul(n.z).mul(k)),
  );
}

function leanNormal(src: InstanceSource): N {
  const b = src.b;
  const nx = b.z, nz = b.w;
  return vec3(nx, sqrt(max(float(1).sub(nx.mul(nx)).sub(nz.mul(nz)), 0.0)), nz);
}

/** Distance from the view camera that the levels are selected by (see chunks.ts selectBatch). */
function lodDistance(u: FloraUniforms, s: SpeciesUniforms, scattered: boolean, src: InstanceSource): N {
  const a = src.a;
  const centre = a.xyz.add(vec3(0, s.rangeB.w.mul(a.w), 0));
  const d = centre.sub(u.viewPosition).length();
  if (!scattered) return d;
  // plants thin out over a ring instead of ending on a circle
  const h = fract(sin(dot(a.xz, vec2(12.9898, 78.233))).mul(43758.5453));
  return d.mul(mix(float(0.8), float(1.2), h));
}

/** World-space wind displacement of a vertex (before the instance scale). */
function windOffset(u: FloraUniforms, s: SpeciesUniforms, flutter: boolean, src: InstanceSource): N {
  const a = src.a;
  const x = extras();
  const p = positionGeometry;
  const height = s.dims.x;
  const hN = p.y.div(height).clamp(0, 1.2);
  const phaseI = fract(a.x.mul(0.137).add(a.z.mul(0.091))).mul(6.2832);
  const t = u.time;
  const dir = vec3(u.windDir.x, 0, u.windDir.y);
  // slow gusts travelling downwind
  const gust = sin(t.mul(0.37).sub(dot(a.xz, u.windDir).mul(0.045)).add(phaseI.mul(0.3))).mul(0.5).add(0.5);
  const bend = hN.mul(hN).mul(height).mul(s.wind.x).mul(gust.mul(0.7).add(0.3).add(sin(t.mul(0.9).add(phaseI)).mul(0.25)));
  const sway = sin(t.mul(1.6).add(x.z.mul(6.2832)).add(phaseI)).mul(x.y).mul(height).mul(s.wind.y).mul(gust.mul(0.6).add(0.4));
  let offset: N = dir.mul(bend.add(sway)).add(vec3(0, sway.mul(0.6), 0));
  if (flutter) {
    const f = sin(t.mul(7.0).add(x.z.mul(40.0)).add(p.x.add(p.z).mul(2.3))).mul(x.w).mul(height).mul(s.wind.z);
    offset = offset.add(vec3(f.mul(0.5), f, f.mul(-0.35)));
  }
  return offset.mul(u.windStrength);
}

export interface PlacementOptions {
  readonly level: 0 | 1 | 2;
  readonly kind: FloraKind;
  readonly scattered: boolean;
  /** leaf flutter (near foliage only) */
  readonly flutter: boolean;
}

interface Placement {
  /** value for `material.positionNode` */
  readonly position: N;
  /** value for `material.castShadowPositionNode` of the shadow stand-in */
  readonly shadowPosition: N;
  /** level state as a fragment varying */
  readonly state: N;
}

const LEANS: Readonly<Record<FloraKind, boolean>> = { tree: false, sapling: false, shrub: false, plant: true, grass: true, rock: true, cliff: false, log: true };

/** Instance transform, wind and level collapse for a mesh level. */
function placement(u: FloraUniforms, s: SpeciesUniforms, o: PlacementOptions, src: InstanceSource = attributeSource()): Placement {
  const a = src.a, b = src.b;
  const base = a.xyz, scale = a.w, yaw = b.x;
  const lean = LEANS[o.kind];
  const windy = WIND_BY_KIND[o.kind][0] > 0;
  const d = lodDistance(u, s, o.scattered, src);
  const state = lodStateNode(s, o.level, d);

  const worldOf = (): N => {
    let local: N = yawRotate(positionGeometry, yaw);
    if (lean) local = leanRotate(local, leanNormal(src));
    let w: N = base.add(local.mul(scale));
    if (windy) w = w.add(windOffset(u, s, o.flutter, src).mul(scale));
    return w;
  };

  const position = Fn((builder: NodeBuilder) => {
    const p = select(state.lessThan(-1.5), base, worldOf()).toVar();
    // the shading normal turns with the instance (what an instance matrix would do)
    let n: N = yawRotate(normalLocal, yaw);
    if (lean) n = leanRotate(n, leanNormal(src));
    normalLocal.assign(n);
    // instances are re-selected between frames, so there is no stable previous transform:
    // flora moves only with the camera in the velocity pass
    if ((builder as unknown as { needsPreviousData?: () => boolean }).needsPreviousData?.() === true) positionPrevious.assign(p);
    return p;
  })();

  // shadow pass: drawn in full up to the shadow distance, whatever level the main pass shows
  const shadowPosition = Fn(() => select(d.lessThan(s.rangeB.z), worldOf(), base))();

  return { position, shadowPosition, state: state.toVarying('vFloraLod') };
}

// ---------------------------------------------------------------------------------------------
// shared shading pieces

/** Alpha scaled up with the mip level so cut-out foliage keeps its coverage in the distance. */
function coverageAlpha(tex: N, uvNode: N, alpha: N, gain = 0.25): N {
  const px = uvNode.mul(vec2(textureSize(tex, 0)));
  const dx = dFdx(px), dy = dFdy(px);
  const lod = max(log2(max(dot(dx, dx), dot(dy, dy))).mul(0.5), 0.0);
  return alpha.mul(lod.mul(gain).add(1));
}

/** Per-instance colour variation of foliage: brightness and a warm–cool shift. */
function leafVariation(tint: N): N {
  if (palette === 'autumn') return mix(vec3(0.9, 1.0, 0.92), vec3(1.12, 1.03, 0.8), tint).mul(mix(float(0.86), float(1.1), fract(tint.mul(7.31))));
  // (round 4: the warm end and the bright end were lime in daylight)
  const warm = mix(vec3(0.88, 1.0, 0.95), vec3(1.06, 1.02, 0.84), tint);
  return warm.mul(mix(float(0.8), float(1.04), fract(tint.mul(7.31))));
}

export interface FloraMaterialInputs {
  readonly uniforms: FloraUniforms;
  readonly species: SpeciesUniforms;
  readonly kind: FloraKind;
  readonly level: 0 | 1;
  readonly scattered: boolean;
  readonly color: Texture;
  /** normal (R, G) + roughness (B); null draws with the geometry normal and `roughness` */
  readonly nr: Texture | null;
  readonly roughness: number;
  readonly noise: Texture;
  /** where the instances come from (default: the per-instance attributes) */
  readonly source?: InstanceSource;
}

export interface FloraMaterialHandle {
  readonly material: MeshStandardNodeMaterial;
  /** swaps the detail map in once it has streamed (no recompilation) */
  setDetail(nr: Texture): void;
}

const MOSS = vec3(0.07, 0.115, 0.03);
/** colour of light that has passed through a leaf, relative to its albedo */
const THROUGH = { green: vec3(0.95, 1.16, 0.6), autumn: vec3(1.1, 1.22, 0.55) } as const;

/** Wood (trunks, branches, logs) and rock. */
export function createSolidMaterial(i: FloraMaterialInputs): FloraMaterialHandle {
  const { uniforms: u, species: s } = i;
  const mat = new MeshStandardNodeMaterial({ metalness: 0, roughness: i.roughness, side: FrontSide });
  mat.name = `flora/solid-${i.kind}-${i.level}`;
  const src = i.source ?? attributeSource();
  const place = placement(u, s, { level: i.level, kind: i.kind, scattered: i.scattered, flutter: false }, src);
  mat.positionNode = place.position;
  mat.maskNode = ditherMask(place.state);
  mat.maskShadowNode = bool(true);

  const b = src.b;
  const x = extras();
  const tint: N = b.y.toVarying('vFloraTint');
  const occ: N = x.x.toVarying('vFloraOcc');
  const heightAbove: N = positionGeometry.y.mul(src.a.w).toVarying('vFloraH');
  const uvN = uv();
  const raw: N = texture(i.color, uvN).rgb;
  const albedo: N = mix(raw, vec3(dot(raw, vec3(0.2126, 0.7152, 0.0722))), s.look.w).mul(s.woodTint);
  const isRock = i.kind === 'rock' || i.kind === 'cliff';

  // moss: on upward faces of rock, on the lower trunk and the sheltered side of wood
  const nW: N = normalWorld;
  const pW: N = positionWorld;
  const n1: N = texture(i.noise, pW.xz.mul(isRock ? 0.19 : 0.9).add(pW.y.mul(0.31))).g;
  const n2: N = texture(i.noise, pW.xz.mul(1.7).add(pW.y.mul(0.9))).b;
  const facing: N = isRock ? smoothstep(0.25, 0.8, nW.y) : smoothstep(-0.5, 0.6, nW.x.mul(0.6).add(nW.z.mul(0.8))).mul(float(1).sub(smoothstep(0.4, 3.5, heightAbove))).add(smoothstep(0.5, 0.9, nW.y).mul(0.6));
  const moss: N = facing.mul(smoothstep(0.42, 0.62, n1.add(n2.mul(0.25)))).mul(s.look.z).clamp(0, 1);
  const wet: N = u.wetness;
  const dark: N = mix(float(1), float(0.68), wet.mul(float(1).sub(moss.mul(0.5))));
  const variation: N = mix(float(0.9), float(1.08), tint);
  // (the crown's baked occlusion darkened a trunk under a broad crown to a fifth of its colour:
  // the oaks' grey bark read as black rubber. Bark under a canopy is lit by the whole sky round it,
  // so wood takes less of it than rock)
  const plainOcc = isRock || palette === 'autumn';
  const occWeight = plainOcc ? 0.5 : 0.28;
  const col: N = mix(albedo.mul(dark), MOSS.mul(n2.mul(0.9).add(0.55)), moss.mul(0.85)).mul(variation).mul(occ.mul(occWeight).add(1 - occWeight));
  mat.colorNode = i.kind === 'cliff' && palette === 'green' ? col.mul(1.6) : col;
  // (a cliff beside a road is lit back by the road and the open ground before it, which the sky's
  // light alone leaves out: in shade it went black. The kit's own rock has the same lift)
  mat.aoNode = occ.mul(plainOcc ? 0.6 : 0.35).add(plainOcc ? 0.4 : 0.65).mul(i.kind === 'cliff' ? 1.6 : 1);

  let detail: N = null;
  if (i.nr) {
    detail = texture(i.nr, uvN);
    const xy = detail.xy.mul(2).sub(1);
    const z = sqrt(max(float(1).sub(dot(xy, xy)), 0.0));
    mat.normalNode = normalMap(vec3(xy, z).mul(0.5).add(0.5), float(1));
    const rough: N = mix(detail.z, float(0.95), moss);
    mat.roughnessNode = rough.mul(mix(float(1), float(0.5), wet.mul(smoothstep(-0.2, 0.7, nW.y)).mul(float(1).sub(moss))));
  } else {
    mat.roughnessNode = mix(float(i.roughness), float(0.95), moss).mul(mix(float(1), float(0.6), wet.mul(float(1).sub(moss))));
  }
  return {
    material: mat,
    setDetail(nr: Texture): void {
      if (detail) detail.value = nr;
    },
  };
}

/**
 * A card's leaf picture, a mip sharper than the screen asks for. Where it is laid several times over
 * the card, each copy is turned about its own middle by an angle of its own: laid straight, the
 * copies showed as a grid of equal stars. (A copy's rim is clear, so a turned one is not cut off; the
 * gradients are those of the unturned picture, turned along, or the joins would pick a tiny mip.)
 */
function sprays(map: Texture, uvN: N, tint: N, repeat: N): N {
  const cell: N = floor(uvN);
  const h: N = fract(sin(dot(cell.add(tint.mul(17).floor()), vec2(12.9898, 78.233))).mul(43758.5453));
  const angle: N = select(repeat.greaterThan(1.5), h.mul(Math.PI * 2), float(0));
  const c: N = cos(angle), sn: N = sin(angle);
  const turn = (v: N): N => vec2(v.x.mul(c).sub(v.y.mul(sn)), v.x.mul(sn).add(v.y.mul(c)));
  const at: N = select(repeat.greaterThan(1.5), turn(fract(uvN).sub(0.5)).add(0.5), uvN);
  return texture(map).sample(at).grad(turn(dFdx(uvN)).mul(0.5), turn(dFdy(uvN)).mul(0.5));
}

/** Leaves, needles, fronds, blades and petals. */
export function createFoliageMaterial(i: FloraMaterialInputs): FloraMaterialHandle {
  const { uniforms: u, species: s } = i;
  const mat = new MeshSSSNodeMaterial({ metalness: 0, roughness: 0.6, side: DoubleSide });
  mat.name = `flora/foliage-${i.kind}-${i.level}`;
  mat.shadowSide = DoubleSide;
  const src = i.source ?? attributeSource();
  const place = placement(u, s, { level: i.level, kind: i.kind, scattered: i.scattered, flutter: i.level === 0 }, src);
  mat.positionNode = place.position;
  mat.maskNode = ditherMask(place.state);
  mat.maskShadowNode = bool(true);

  const b = src.b;
  const x = extras();
  const tint: N = b.y.toVarying('vFloraTint');
  const occ: N = x.x.toVarying('vFloraOcc');
  const uvN = uv().mul(s.leafRepeat);
  // Crowns on the tiers with temporal anti-aliasing: the picture is read a mip sharper than the
  // screen asks for, and its cut-out edge is drawn through a threshold that moves every frame. The
  // temporal filter turns that into single leaves with sky between them; one fixed threshold on a
  // blurred, scaled-up alpha closed the gaps and a crown read as a few round blobs.
  const crown = temporalDither && i.kind !== 'plant' && i.kind !== 'grass';
  const map: N = crown ? sprays(i.color, uvN, tint, s.leafRepeat) : texture(i.color, uvN);
  const albedo: N = map.rgb.mul(s.leafTint).mul(leafVariation(tint));
  // leaves in the open are brighter than the ones the crown shades
  // (round 5: a crown's inner leaves are lit by the sky through it; at 0.45 whole trees read as black)
  const shade: N = occ.mul(0.4).add(0.6);
  const wetDark: N = mix(float(1), float(0.86), u.wetness);
  mat.colorNode = vec4(albedo.mul(shade).mul(wetDark), coverageAlpha(map, uvN, map.a, crown ? 0.08 : 0.25));
  mat.alphaTest = i.level === 0 ? 0.45 : 0.38;
  if (crown) mat.alphaTestNode = mix(float(0.16), float(0.72), ditherNoise(vec2(41, 23)));
  mat.aoNode = crown ? occ.mul(0.4).add(0.6) : occ.mul(0.55).add(0.45);

  // normals: the card's own normal (facing the viewer) bent toward the crown's outward direction
  const crownLocal: N = normalize(positionGeometry.sub(vec3(0, s.dims.y, 0)).div(vec3(s.dims.z, s.dims.w, s.dims.z)));
  const groundCover = i.kind === 'plant' || i.kind === 'grass';
  const outward: N = groundCover ? normalize(crownLocal.mul(0.5).add(vec3(0, 1, 0))) : crownLocal;
  const crownWorld: N = normalize(yawRotate(outward, b.x)).toVarying('vFloraCrown');
  const crownView: N = normalize(cameraViewMatrix.mul(vec4(crownWorld, 0)).xyz);
  mat.normalNode = normalize(mix(normalView.mul(faceDirection), crownView, s.look.y));

  mat.roughnessNode = mix(float(0.8), float(0.5), u.wetness);
  // light through the leaves: yellow-green, strongest looking toward the light
  const through: N = map.rgb.mul(s.leafTint).mul(THROUGH[palette]).mul(s.look.x).mul(occ.mul(0.6).add(0.4));
  mat.specularIntensityNode = float(0.35);
  mat.thicknessColorNode = through;
  mat.thicknessDistortionNode = float(0.35);
  // (a crown seen against the light: the sky behind it comes through the leaves too)
  mat.thicknessAmbientNode = float(crown ? 0.34 : 0.2);
  mat.thicknessAttenuationNode = float(1);
  mat.thicknessPowerNode = float(3);
  mat.thicknessScaleNode = float(1.2);
  return { material: mat, setDetail(): void { /* foliage uses its geometry normals */ } };
}

/**
 * The shadow stand-in: drawn into the shadow maps only. In every other pass all its vertices
 * collapse to the instance's base point, so it costs a little vertex work and no pixels.
 * `color` is the foliage texture whose alpha cuts the shadow out (null for solid rock).
 */
export function createShadowMaterial(i: { uniforms: FloraUniforms; species: SpeciesUniforms; kind: FloraKind; color: Texture | null }): MeshBasicNodeMaterial {
  const mat = new MeshBasicNodeMaterial({ side: DoubleSide });
  mat.name = `flora/shadow-${i.kind}`;
  mat.shadowSide = DoubleSide;
  mat.colorWrite = false;
  mat.depthWrite = false;
  mat.fog = false;
  const src = attributeSource();
  const place = placement(i.uniforms, i.species, { level: 1, kind: i.kind, scattered: false, flutter: false }, src);
  mat.positionNode = Fn(() => src.a.xyz)();
  mat.castShadowPositionNode = place.shadowPosition;
  if (i.color) {
    const uvN = uv();
    const map: N = texture(i.color, uvN);
    mat.colorNode = vec4(0, 0, 0, coverageAlpha(map, uvN, map.a));
    mat.alphaTest = 0.38;
  }
  return mat;
}

// ---------------------------------------------------------------------------------------------
// impostors

export interface ImpostorInputs {
  readonly uniforms: FloraUniforms;
  readonly species: SpeciesUniforms;
  readonly record: SpeciesRecord;
  readonly color: Texture;
  readonly normal: Texture;
}

/**
 * Camera-facing cards for the far level. The geometry is one quad whose `position.xy` is the
 * corner in −1..1; everything else comes from the instance streams and the baked atlas.
 */
export function createImpostorMaterial(i: ImpostorInputs): MeshSSSNodeMaterial {
  const { uniforms: u, species: s, record } = i;
  const imp = record.impostor;
  if (!imp) throw new Error(`flora: ${record.id} has no impostor`);
  const mat = new MeshSSSNodeMaterial({ metalness: 0, roughness: 0.7, side: DoubleSide });
  mat.name = `flora/impostor-${record.kind}`;
  const src = attributeSource();
  const a = src.a, b = src.b;
  const base = a.xyz, scale = a.w, yaw = b.x;
  const d = lodDistance(u, s, false, src);
  const state = lodStateNode(s, 2, d);

  // atlas layout as uniforms (shared pipeline across species)
  const grid: N = uniform(new Vector4(imp.cols, imp.rows, imp.views, 0));
  const card: N = uniform(new Vector4(imp.card[0] / 2, imp.card[1] / 2, imp.card[0] / imp.tileWorld[0], imp.card[1] / imp.tileWorld[1]));
  const centreY: N = uniform(imp.centerY);

  const corner: N = positionGeometry.xy; // −1..1
  const centre: N = base.add(vec3(0, centreY.mul(scale), 0));
  const toCam: N = cameraPosition.sub(centre);
  const flat: N = max(vec2(toCam.x, toCam.z).length(), 1e-4);
  const right: N = vec3(toCam.z, 0, toCam.x.negate()).div(flat);
  // the crown leans with the wind like the meshes do
  const top: N = corner.y.mul(0.5).add(0.5);
  const phaseI: N = fract(a.x.mul(0.137).add(a.z.mul(0.091))).mul(6.2832);
  const gust: N = sin(u.time.mul(0.37).sub(dot(a.xz, u.windDir).mul(0.045)).add(phaseI.mul(0.3))).mul(0.5).add(0.5);
  const bend: N = top.mul(top).mul(s.dims.x).mul(s.wind.x).mul(gust.mul(0.7).add(0.3).add(sin(u.time.mul(0.9).add(phaseI)).mul(0.25))).mul(u.windStrength);
  const world: N = centre
    .add(right.mul(corner.x.mul(card.x).mul(scale)))
    .add(vec3(0, corner.y.mul(card.y).mul(scale), 0))
    .add(vec3(u.windDir.x, 0, u.windDir.y).mul(bend.mul(scale)));
  mat.positionNode = Fn((builder: NodeBuilder) => {
    const p = select(state.lessThan(-1.5), base, world).toVar();
    if ((builder as unknown as { needsPreviousData?: () => boolean }).needsPreviousData?.() === true) positionPrevious.assign(p);
    return p;
  })();
  mat.maskNode = ditherMask(state.toVarying('vFloraLod'));

  // which baked view: the camera's azimuth in the instance's own frame
  const c = cos(yaw), sn = sin(yaw);
  const lx: N = toCam.x.mul(c).sub(toCam.z.mul(sn));
  const lz: N = toCam.x.mul(sn).add(toCam.z.mul(c));
  const turn: N = atan(lx.negate(), lz).div(Math.PI * 2).mul(grid.z).add(grid.z).toVarying('vFloraTurn');
  const viewA: N = floor(turn).mod(grid.z);
  const viewB: N = viewA.add(1).mod(grid.z);
  const blend: N = fract(turn);
  // position inside a tile: the card covers the middle `card.zw` of it
  const inTile: N = vec2(corner.x.mul(0.5).mul(card.z).add(0.5), corner.y.mul(0.5).mul(card.w).add(0.5)).toVarying('vFloraTile');
  const tileUv = (view: N): N => {
    const col = view.mod(grid.x);
    const row = floor(view.div(grid.x));
    // images are loaded bottom-up (v = 1 is the atlas's top row)
    return vec2(col.add(inTile.x).div(grid.x), float(1).sub(row.add(float(1).sub(inTile.y)).div(grid.y)));
  };
  const uvA: N = tileUv(viewA), uvB: N = tileUv(viewB);
  // a dithered choice between the two nearest views keeps silhouettes crisp; explicit gradients
  // because the choice would otherwise break the mip selection
  const pickB: N = ditherNoise(vec2(17, 5)).lessThan(smoothstep(0.3, 0.7, blend));
  const uvPick: N = select(pickB, uvB, uvA);
  const gx: N = dFdx(uvA), gy: N = dFdy(uvA);
  const colorTex: N = texture(i.color);
  const normalTex: N = texture(i.normal);
  const albedo: N = colorTex.sample(uvPick).grad(gx, gy);
  const packed: N = normalTex.sample(uvPick).grad(gx, gy);
  const nObj: N = packed.xyz.mul(2).sub(1);
  // the baked normals shade a far crown harder than the many small cards of the mesh levels do:
  // lean them toward the viewer and the sky so the levels agree when they cross-fade
  const nWorld: N = normalize(normalize(yawRotate(nObj, yaw)).add(normalize(toCam).mul(0.3)).add(vec3(0, 0.25, 0)));
  const tint: N = b.y.toVarying('vFloraTint');

  // deep texels (seen through gaps in the crown) are the shaded interior; the crown's own
  // occlusion is already in the baked colour
  const depth: N = packed.a;
  const occ: N = smoothstep(0.1, 0.6, depth).mul(0.5).add(0.5);
  const leaf: N = albedo.rgb.mul(s.leafTint).mul(leafVariation(tint));
  const px: N = uvA.mul(vec2(textureSize(colorTex, 0)));
  const ddx: N = dFdx(px), ddy: N = dFdy(px);
  const lod: N = max(log2(max(dot(ddx, ddx), dot(ddy, ddy))).mul(0.5), 0.0);
  // far crowns are not in the shadow maps: a flat factor stands in for the self-shadowing of the meshes
  mat.colorNode = vec4(leaf.mul(occ).mul(0.78).mul(mix(float(1), float(0.86), u.wetness)), albedo.a.mul(lod.mul(0.3).add(1)));
  mat.alphaTest = 0.4;
  mat.aoNode = occ;
  mat.normalNode = normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
  mat.roughnessNode = mix(float(0.72), float(0.5), u.wetness);
  mat.specularIntensityNode = float(0.35);
  // far crowns are not in the shadow maps: they take less of the transmitted light than the meshes
  mat.thicknessColorNode = albedo.rgb.mul(s.leafTint).mul(THROUGH[palette]).mul(s.look.x).mul(occ).mul(0.6);
  mat.thicknessDistortionNode = float(0.35);
  mat.thicknessAmbientNode = float(0.22);
  mat.thicknessAttenuationNode = float(1);
  mat.thicknessPowerNode = float(3);
  mat.thicknessScaleNode = float(1.2);
  return mat;
}
