/**
 * The car's visual model and its real-time materials (TSL node materials only; WebGPU and WebGL2).
 *
 * loadCarModel() loads a car glb, replaces every authored material with a node material from the
 * library below (chosen by MATERIAL NAME), sets the shadow flags and returns the nodes the rest of
 * the car code drives. The look is controlled through `CarMaterials` (`car.materials` in the game):
 *
 *   materials.setPaintColor('#0a5c43')        one paint for the whole car, any colour, at run time
 *   materials.setHeadlights(true)             daytime running lights -> dipped beam (tail lights follow)
 *   materials.brakeLevel.value = 0..1         brake lights (the car sets this every frame)
 *   materials.setIndicators('left')           'off' | 'left' | 'right' | 'hazard', flashing by themselves
 *   materials.setReverse(true)                reverse lamps
 *   materials.setBadgesVisible(false)         parts named badge_*, logo_*, plate_* (and their materials)
 *   materials.update(car.telemetry())         live instrument display (speed, gear, revs), brake, reverse
 *   materials.emissiveScale.value = k         one scale for every lamp and screen (match the exposure)
 *
 * glb contract (unchanged): vehicle frame +X forward, +Y up, +Z right, metres, origin on the ground
 * at mid-wheelbase. Required nodes: body, cockpit_camera, wheel_FL/FR/RL/RR (pivot at the wheel
 * centre, axle along local Z). Optional nodes: canopy_glass, cockpit, steering_wheel,
 * brake_FL/FR/RL/RR (calipers: steer with the wheel, do not spin), and any part named badge_*,
 * logo_* or plate_*.
 *
 * Material names: see CAR_MATERIAL_NAMES. A name the library does not know keeps its authored
 * colour, roughness, metalness and textures in a node material of its own (see convertAuthored).
 * Textures on a known name are kept too, each kind of material in its own way (see TexturePolicy):
 * interior and trim wear their maps, a textured tyre replaces the drawn one, lamps shine through
 * their artwork, wheels keep the library finish and take the map as shading, paint takes a panel
 * normal map and an occlusion map, glass takes nothing.
 * Everything is single-sided except the glass. Only the body and the wheels cast shadows.
 *
 * Procedural detail (paint flakes, carbon weave, tyre sidewalls, brake discs, lamp zones, the
 * instrument display) needs no texture coordinates: it is laid out in a rigid "part frame" in
 * metres that each mesh gets when the model is bound (the car frame, or the wheel's own frame for
 * the meshes of a wheel), so it survives any node transform in the file.
 */
import {
  AddEquation,
  Box3,
  BoxGeometry,
  CanvasTexture,
  CapsuleGeometry,
  Color,
  type ColorRepresentation,
  CustomBlending,
  CylinderGeometry,
  DoubleSide,
  FrontSide,
  Group,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
  Object3D,
  OneFactor,
  OneMinusSrcAlphaFactor,
  PhysicalLightingModel,
  Quaternion,
  SRGBColorSpace,
  type Texture,
  Vector3,
  Vector4,
} from 'three/webgpu';
import {
  abs,
  atan,
  clamp,
  clearcoatNormalView,
  cos,
  cross,
  dot,
  float,
  floor,
  fract,
  frontFacing,
  fwidth,
  inverseSqrt,
  length,
  luminance,
  materialColor,
  materialEmissive,
  max,
  mix,
  mod,
  mx_cell_noise_float,
  mx_cell_noise_vec3,
  normalGeometry,
  normalMap,
  normalView,
  normalViewGeometry,
  positionGeometry,
  positionView,
  positionViewDirection,
  saturate,
  select,
  sign,
  sin,
  smoothstep,
  specularF90,
  step,
  texture,
  time,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { AssetLoader } from '../app/types';
import { WHEEL_IDS } from './config';
import { RENDER_HINTS, rearViewReflection } from '../render';

// =================================================================================================
// Public names and defaults
// =================================================================================================

/** Asset-manifest id and URL of the built-in car (public/assets/car/strada-car.glb). */
export const CAR_ASSET_ID = 'strada-car';
export const CAR_ASSET_PATH = 'assets/car/strada-car.glb';

/** Steering-column axis in the vehicle frame, pointing at the driver (matches parts.STEER_AXIS). */
export const STEERING_COLUMN_AXIS = new Vector3(-0.9, 0.436, 0).normalize();
/** Yoke rotation per radian of average road-wheel angle. */
export const STEERING_WHEEL_RATIO = 3.2;

/** Deep metallic green in the spirit of BMW's Isle of Man Green (sRGB). */
export const DEFAULT_PAINT_COLOR = '#0b5f45';

/**
 * Every material name the library gives a tuned look. Other names that start with `wheel_`,
 * `badge_`, `logo_`, `plate_`, `light_front`, `light_rear`, `glass`, `lens` or `paint` join the
 * matching family; anything else goes through the authored-material fallback.
 */
export const CAR_MATERIAL_NAMES = [
  'paint',
  'carbon',
  'glass',
  'lens',
  'lens_smoke',
  'tyre',
  'wheel_gold',
  'wheel_dark',
  'wheel_silver',
  'brake_disc',
  'caliper',
  'trim_black',
  'plastic_black',
  'matte_black',
  'grille',
  'dark_chrome',
  'chrome',
  'metal_satin',
  'exhaust',
  'mirror',
  'interior',
  'leather',
  'screen',
  'light_front',
  'light_rear',
  'light_brake',
  'light_indicator',
  'light_reverse',
  'reflector_red',
  'underbody',
  'accent_bronze',
  'plate',
  'badge',
] as const;
export type CarMaterialName = (typeof CAR_MATERIAL_NAMES)[number];

/** Names used by earlier cars and common synonyms -> library name. */
const ALIASES: Readonly<Record<string, CarMaterialName>> = {
  lamp_lens: 'lens',
  lens_clear: 'lens',
  lens_red: 'lens_smoke',
  lamp_chrome: 'chrome',
  lamp_dark: 'plastic_black',
  steel: 'exhaust',
  alu: 'metal_satin',
  aluminium: 'metal_satin',
  tire: 'tyre',
  rubber: 'tyre',
  wheel: 'wheel_dark',
  rim: 'wheel_dark',
  wheel_black: 'wheel_dark',
  wheel_grey: 'wheel_dark',
  wheel_gray: 'wheel_dark',
  wheel_m: 'wheel_dark',
  plastic: 'plastic_black',
  trim: 'trim_black',
  seat: 'leather',
  seats: 'leather',
  carpet: 'interior',
  cabin: 'interior',
  display: 'screen',
  disc: 'brake_disc',
  brake_light: 'light_brake',
  indicator: 'light_indicator',
  light_turn: 'light_indicator',
  reverse_light: 'light_reverse',
  windshield: 'glass',
  windscreen: 'glass',
  window: 'glass',
  logo: 'badge',
  emblem: 'badge',
  number_plate: 'plate',
  licence_plate: 'plate',
  license_plate: 'plate',
};

/** Name prefixes that join a family when the exact name is unknown (checked in this order). */
const FAMILIES: readonly (readonly [RegExp, CarMaterialName])[] = [
  [/^(badge|logo|emblem)_/, 'badge'],
  [/^(plate|number_plate|licen[cs]e_plate)_/, 'plate'],
  [/^wheel_gold/, 'wheel_gold'],
  [/^wheel_silver/, 'wheel_silver'],
  [/^(wheel|rim)_/, 'wheel_dark'],
  [/^light_front/, 'light_front'],
  [/^light_rear/, 'light_rear'],
  [/^light_brake/, 'light_brake'],
  [/^(light_indicator|indicator_|light_turn)/, 'light_indicator'],
  [/^light_reverse/, 'light_reverse'],
  [/^lens_smoke/, 'lens_smoke'],
  [/^lens_/, 'lens'],
  [/^glass_/, 'glass'],
  [/^paint_/, 'paint'],
];

export type WheelFinish = 'auto' | 'dark' | 'gold' | 'silver';
export type IndicatorMode = 'off' | 'left' | 'right' | 'hazard';

export interface CarLookOptions {
  /** body colour (default: DEFAULT_PAINT_COLOR) */
  paintColor?: ColorRepresentation;
  /**
   * 'auto' (default): each wheel material name keeps its own finish (wheel_gold gold, any other
   * wheel name the dark M-wheel finish). Anything else forces that finish on every wheel material.
   */
  wheelFinish?: WheelFinish;
  /** caliper colour; default: the authored colour when it is a real colour, otherwise gloss black */
  caliperColor?: ColorRepresentation;
  /** leather colour; default: the authored colour when it is a real colour, otherwise a warm tan */
  leatherColor?: ColorRepresentation;
  /** speed unit of the instrument display (default 'kmh') */
  speedUnit?: 'kmh' | 'mph';
  /**
   * Where the amber indicator starts on the rear lamps, 0 (inner end) .. 1 (outer end) of each
   * lamp, and where the white reverse zone ends. Only used when the file has no dedicated
   * `light_indicator` / `light_reverse` material. Defaults 0.62 and 0.16.
   */
  rearIndicatorFrom?: number;
  rearReverseTo?: number;
}

/** What the look reads from the car's telemetry (a `VehicleTelemetry` fits; everything is optional). */
export interface CarLookTelemetry {
  readonly speedKmh?: number;
  readonly speedMps?: number;
  /** -1 reverse, 0 neutral, 1..n forward */
  readonly gear?: number;
  readonly rpm?: number;
  readonly redlineRpm?: number;
  /** revs as a fraction of the rev limit, 0..1 */
  readonly rpmLimit01?: number;
  readonly brakeLight?: number;
  readonly reversing?: boolean;
  readonly driveMode?: string;
}

/** What binding a model found: which library material each authored name got, and what was measured. */
export interface CarBindReport {
  /** authored material name -> library name, or 'authored' for the fallback */
  readonly materials: Readonly<Record<string, string>>;
  /** authored names that went through the fallback (not in the library) */
  readonly unknown: readonly string[];
  readonly meshes: number;
  readonly triangles: number;
  readonly shadowCasters: number;
  /** meshes in the badge / logo / plate group */
  readonly badges: number;
  /** meshes with the screen material; `liveDisplay` is true when one of them shows the instruments */
  readonly screens: number;
  readonly liveDisplay: boolean;
  /** optional contract nodes that are missing */
  readonly missingOptional: readonly string[];
  /** tyre radius per wheel (FL, FR, RL, RR) measured from the tyre meshes, 0 when there is none */
  readonly tyreRadius: readonly number[];
}

// =================================================================================================
// TSL helpers: guarded maths, the part frame, bump from a height gradient
// =================================================================================================

type FloatNode = Node<'float'>;
type Vec2Node = Node<'vec2'>;
type Vec3Node = Node<'vec3'>;

const TINY = 1e-12;

/** Unit vector, or `fallback` when the squared length is under `tiny`: never NaN. */
function safeNormalize(v: Vec3Node, fallback: Vec3Node, tiny = TINY): Vec3Node {
  const d = dot(v, v);
  return select(d.greaterThan(tiny), v.mul(inverseSqrt(max(d, tiny))), fallback);
}

/** a / b with the divisor kept away from zero (b is expected to be positive). */
function safeDiv(a: FloatNode, b: FloatNode, floorValue = 1e-5): FloatNode {
  return a.div(max(b, floorValue));
}

/** 1 around `centre` (half-width `w`), falling smoothly to 0. */
function ridge(x: FloatNode, centre: number, w: number): FloatNode {
  return smoothstep(centre - w, centre, x).mul(float(1).sub(smoothstep(centre, centre + w, x)));
}

/** A line at the middle of every unit cell of `x`: 1 on the line, 0 outside half-width `w`. */
function cellLine(x: FloatNode, w: number): FloatNode {
  return float(1).sub(smoothstep(w * 0.5, w, abs(fract(x).sub(0.5))));
}

/**
 * `mesh.userData` keys written by applyCarMaterials: the mesh-local -> part-frame Matrix4, and a
 * Vector4 whose meaning depends on the material (tyre: radius, bead radius, half width, mid z;
 * screen: shows the instruments, aspect, panel centre x, panel half width).
 */
export const CAR_PART_MATRIX_KEY = 'stradaPartMatrix';
export const CAR_PART_INFO_KEY = 'stradaPartInfo';
/** `mesh.userData` key: the part of the car a mesh belongs to ('body', 'wheel', 'brake', 'cabin', 'glass', 'other') */
export const CAR_PART_ZONE_KEY = 'stradaPartZone';
const PART_MATRIX = CAR_PART_MATRIX_KEY;
const PART_INFO = CAR_PART_INFO_KEY;
const IDENTITY = /*@__PURE__*/ new Matrix4();
const NO_INFO = /*@__PURE__*/ new Vector4(0, 0, 0, 0);

/** mesh-local -> part frame (metres): set per mesh by applyCarMaterials, identity otherwise */
const partMatrix = /*@__PURE__*/ uniform(new Matrix4()).onObjectUpdate(
  ({ object }) => (object?.userData[PART_MATRIX] as Matrix4 | undefined) ?? IDENTITY,
);
/** four numbers per mesh whose meaning depends on the material (tyre size, screen layout) */
const partInfo = /*@__PURE__*/ uniform(new Vector4()).onObjectUpdate(
  ({ object }) => (object?.userData[PART_INFO] as Vector4 | undefined) ?? NO_INFO,
);
/** position in the part frame, metres */
const partPosition: Vec3Node = /*@__PURE__*/ partMatrix.mul(vec4(positionGeometry, 1)).xyz.toVarying('v_stradaPartPosition');
const partNormalRaw: Vec3Node = /*@__PURE__*/ partMatrix.mul(vec4(normalGeometry, 0)).xyz.toVarying('v_stradaPartNormal');
/** unit normal in the part frame */
const partNormal: Vec3Node = /*@__PURE__*/ safeNormalize(partNormalRaw, vec3(0, 1, 0));

/**
 * View-space normal of a surface whose height (metres) changes by `dHdx`, `dHdy` per pixel.
 * Uses screen-space derivatives of the view position, so it needs no tangents or texture
 * coordinates. Call it only from a `normalNode` (there `normalView` is the geometric normal).
 */
export function bumpNormal(dHdx: FloatNode, dHdy: FloatNode): Vec3Node {
  const sx = positionView.dFdx();
  const sy = positionView.dFdy();
  const r1 = cross(sy, normalView);
  const r2 = cross(normalView, sx);
  const det = dot(sx, r1);
  const grad = r1.mul(dHdx).add(r2.mul(dHdy)).mul(sign(det));
  // both terms are of the order of a pixel's area in square metres (1e-8 up close): the guard
  // against a zero vector has to sit far below that
  return safeNormalize(normalView.mul(abs(det)).sub(grad), normalView, 1e-32);
}

/**
 * Same, from a height field (metres). Slopes are limited to `maxSlope` (rise over run), which
 * keeps the hard edge of a raised letter or a groove from turning into a speckle of wild normals.
 */
export function bumpFromHeight(height: FloatNode, maxSlope = 1.2): Vec3Node {
  const limit = length(positionView.dFdx()).add(length(positionView.dFdy())).mul(0.5 * maxSlope);
  return bumpNormal(clamp(height.dFdx(), limit.negate(), limit), clamp(height.dFdy(), limit.negate(), limit));
}

/** Schlick's weight (1 - cos)^5 against the geometric normal, both faces. */
function grazing(): FloatNode {
  const ndv = saturate(abs(dot(normalViewGeometry, positionViewDirection)));
  const k = float(1).sub(ndv);
  const k2 = k.mul(k);
  return k2.mul(k2).mul(k);
}

// =================================================================================================
// Shared uniforms of one car's look
// =================================================================================================

interface LookUniforms {
  readonly paintColor: ReturnType<typeof colorUniform>;
  readonly wheelDarkColor: ReturnType<typeof colorUniform>;
  readonly wheelGoldColor: ReturnType<typeof colorUniform>;
  readonly wheelSilverColor: ReturnType<typeof colorUniform>;
  readonly caliperColor: ReturnType<typeof colorUniform>;
  readonly leatherColor: ReturnType<typeof colorUniform>;
  readonly brakeLevel: ReturnType<typeof floatUniform>;
  readonly emissiveScale: ReturnType<typeof floatUniform>;
  /** 0 = daytime running lights, 1 = dipped beam */
  readonly headlights: ReturnType<typeof floatUniform>;
  readonly indicatorLeft: ReturnType<typeof floatUniform>;
  readonly indicatorRight: ReturnType<typeof floatUniform>;
  /** 1 = indicators lit without flashing (still captures) */
  readonly indicatorSteady: ReturnType<typeof floatUniform>;
  readonly reverse: ReturnType<typeof floatUniform>;
  /** 0 = every lamp and screen off (parked) */
  readonly power: ReturnType<typeof floatUniform>;
  /** |z| of the inner and outer ends of the rear lamps in the car frame, then 1 / (outer - inner) */
  readonly rearLamp: ReturnType<typeof vec4Uniform>;
  /** x: indicator start, y: reverse end (0..1 along the lamp), z: zone indicators on, w: zone reverse on */
  readonly rearZones: ReturnType<typeof vec4Uniform>;
  /** driver's eye height in the car frame, metres */
  readonly cabinEyeY: ReturnType<typeof floatUniform>;
  /** 1 when a live instrument texture exists */
  readonly displayLive: ReturnType<typeof floatUniform>;
  /** 1 while the camera that is drawing sits inside the cabin (updated per render by the look) */
  readonly cameraInside: ReturnType<typeof floatUniform>;
}

function colorUniform(value: ColorRepresentation) {
  return uniform(new Color(value));
}
function floatUniform(value: number) {
  return uniform(value);
}
function vec4Uniform(x: number, y: number, z: number, w: number) {
  return uniform(new Vector4(x, y, z, w));
}

// =================================================================================================
// Paint
// =================================================================================================

const PAINT = {
  /** the base coat is aluminium flake in pigment: mostly metallic, a little body colour */
  metalness: 0.9,
  roughness: 0.28,
  clearcoatRoughness: 0.025,
  /**
   * Reflectance of the clear coat face on. Lacquer is 0.04; a little more is what makes the body
   * read as wet and mirror its surroundings on screen (see CoatedLightingModel).
   */
  coatF0: 0.09,
  /** reflectance of the base coat at grazing angles (1 would be bare metal in air) */
  baseF90: 0.3,
  /** flake cell, metres */
  flakeSize: 0.0009,
  flakeTilt: 0.16,
} as const;

type AssignableNode = { mulAssign(value: Node | number): void };

/**
 * three's physical lighting with a stronger clear coat. The stock model fixes the coat's
 * reflectance at 0.04; this one rescales the coat's reflections to `coat` (face-on reflectance,
 * still 1 at grazing angles) and dims the base coat by what the coat now takes, so energy is kept.
 */
class CoatedLightingModel extends PhysicalLightingModel {
  constructor(private readonly coat: FloatNode) {
    super(true);
  }

  override finish(builder: NodeBuilder): void {
    const ndv = clearcoatNormalView.dot(positionViewDirection).clamp();
    const k = float(1).sub(ndv);
    const k2 = k.mul(k);
    const k5 = k2.mul(k2).mul(k);
    const stock = k5.mul(0.96).add(0.04); // never below 0.04: safe to divide by
    const wanted = mix(this.coat, float(1), k5);
    const gain = wanted.div(stock);
    (this.clearcoatSpecularDirect as unknown as AssignableNode).mulAssign(gain);
    (this.clearcoatSpecularIndirect as unknown as AssignableNode).mulAssign(gain);
    // (1 - wanted) / (1 - stock) is the constant (1 - coat) / 0.96: no division by a small number
    (builder.context as unknown as { outgoingLight: AssignableNode }).outgoingLight.mulAssign(float(1).sub(this.coat).div(0.96));
    super.finish(builder);
  }
}

/**
 * Physical material for a base coat under lacquer: the clear coat reflects `coatNode` face on
 * instead of the stock 0.04, and the base coat does not turn into a white mirror at grazing angles
 * (light reaches it through the lacquer, bent towards the normal, so it never sees those angles).
 * Without that the roof and bonnet take a milky veil of blurred sky under the sharp reflection.
 */
class CoatedPaintMaterial extends MeshPhysicalNodeMaterial {
  coatNode: ReturnType<typeof floatUniform> = floatUniform(PAINT.coatF0);

  override setupLightingModel(): PhysicalLightingModel {
    return new CoatedLightingModel(this.coatNode);
  }

  override setupSpecular(): void {
    super.setupSpecular();
    specularF90.assign(float(PAINT.baseF90));
  }
}

/**
 * Deep metallic paint: a tinted metallic base coat whose colour travels from a warm, bright face
 * to a dark, cool flop at grazing angles, sub-millimetre flakes that sparkle close up and fade
 * into a slightly broader highlight before they can shimmer, and a smooth clear coat on top that
 * mirrors the surroundings.
 */
function makePaint(u: LookUniforms): MeshPhysicalNodeMaterial {
  const m = new CoatedPaintMaterial({
    name: 'paint',
    metalness: PAINT.metalness,
    roughness: PAINT.roughness,
    clearcoat: 1,
    clearcoatRoughness: PAINT.clearcoatRoughness,
  });
  const base = u.paintColor.rgb;
  const ndv = saturate(dot(normalViewGeometry, positionViewDirection));
  const face = base.mul(vec3(1.15, 1.08, 0.9)).add(base.g.mul(vec3(0.04, 0.015, 0.0)));
  const flop = base.mul(vec3(0.2, 0.3, 0.42));
  m.colorNode = mix(flop, face, ndv.pow(1.1));

  setPaintNormals(m, null, 1);
  return m;
}

/**
 * The paint's two normals: the base coat's, tilted flake by flake, and the clear coat's, smooth.
 * Both start from the geometric normal, or from an authored normal map (panel detail) when the
 * model has one.
 */
function setPaintNormals(m: MeshPhysicalNodeMaterial, detail: Texture | null, scale: number): void {
  const smooth: Vec3Node = detail === null ? normalView : normalMap(texture(detail, uv()), vec2(scale, scale));
  const cells = partPosition.div(PAINT.flakeSize);
  const rnd = mx_cell_noise_vec3(cells);
  // resolved flakes only: one cell must cover about a pixel or more
  const near = float(1).sub(smoothstep(0.55, 1.5, length(fwidth(cells))));
  const tilt = rnd.mul(2).sub(1).mul(near.mul(PAINT.flakeTilt));
  m.normalNode = safeNormalize(smooth.add(tilt), normalView);
  m.roughnessNode = mix(float(PAINT.roughness + 0.045), float(PAINT.roughness), near);
  m.clearcoatNormalNode = smooth; // the clear coat stays smooth
  m.needsUpdate = true;
}

// =================================================================================================
// Carbon
// =================================================================================================

const CARBON = {
  /** tow width, metres */
  tow: 0.003,
  /** height of a tow's bulge, metres (exaggerated: the real one is a few hundredths of a millimetre) */
  relief: 0.00022,
  /** the weave's average colour (linear): what an authored carbon texture shades */
  mapTint: [0.0075, 0.0078, 0.0088],
} as const;

/**
 * 2x2 twill under a clear coat. The weave is laid out in the part frame on the dominant axis of the
 * normal; each tow bulges across its fibres (analytic slope, so there are no derivative spikes at
 * cell borders) and warp and weft differ in roughness. It fades to its average before it aliases.
 */
function makeCarbon(): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({
    name: 'carbon',
    metalness: 0,
    roughness: 0.36,
    // the weave under the lacquer is nearly black: most of what carbon reflects is the lacquer's own mirror
    specularIntensity: 0.45,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
  });
  const p = partPosition.div(CARBON.tow);
  const n = abs(partNormal);
  const useX = n.x.greaterThan(n.y).and(n.x.greaterThan(n.z));
  const useY = n.y.greaterThan(n.z).and(useX.not());
  const uv2: Vec2Node = select(useX, p.yz, select(useY, p.xz, p.xy));
  const cell = floor(uv2);
  const f = fract(uv2);
  const warp = mod(cell.x.add(cell.y), 4).lessThan(2);
  const across = select(warp, f.y, f.x);
  const coord = select(warp, uv2.y, uv2.x);
  const bulge = sin(across.mul(Math.PI));
  const slope = cos(across.mul(Math.PI));
  const aa = saturate(float(1.6).sub(length(fwidth(uv2)).mul(1.4)));
  // dH/dpixel = dH/dcoord * dcoord/dpixel; the clamp bounds the jump where the projection axis switches
  const k = slope.mul(CARBON.relief * Math.PI).mul(aa);
  m.normalNode = bumpNormal(clamp(coord.dFdx(), -2, 2).mul(k), clamp(coord.dFdy(), -2, 2).mul(k));
  m.clearcoatNormalNode = normalView;
  const shade = mix(float(0.55), select(warp, float(1.0), float(0.62)).mul(bulge.mul(0.45).add(0.55)), aa);
  m.colorNode = mix(vec3(0.0022, 0.0024, 0.0028), vec3(0.0125, 0.013, 0.0145), shade);
  m.roughnessNode = mix(float(0.36), select(warp, float(0.3), float(0.44)), aa);
  return m;
}

// =================================================================================================
// Glass and lamp lenses
// =================================================================================================

/**
 * Glass and lenses add their reflection at full strength and dim what is behind them by their
 * alpha: result = reflection + (1 - alpha) * background. That keeps reflections bright on a nearly
 * clear pane, which ordinary alpha blending cannot do.
 */
function coverageBlending(m: MeshPhysicalNodeMaterial): void {
  m.transparent = true;
  m.depthWrite = false;
  m.blending = CustomBlending;
  m.blendEquation = AddEquation;
  m.blendSrc = OneFactor;
  m.blendDst = OneMinusSrcAlphaFactor;
  m.premultipliedAlpha = false;
  // fog would be added unweighted by alpha; the player's car is always near the camera
  m.fog = false;
}

const GLASS = {
  /** share of the cabin's light the glass removes seen from outside, face on */
  tint: 0.5,
  /** the same seen from the driver's seat */
  insideTint: 0.05,
  insideReflection: 0.08,
} as const;

/**
 * Cabin glass, double-sided: from outside a light neutral tint with the cabin visible through it
 * and a mirror at grazing angles; from the driver's seat nearly clear, with a faint reflection.
 */
function makeGlass(u: LookUniforms): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({
    name: 'glass',
    color: new Color(0x000000),
    metalness: 0,
    roughness: 0.02,
    ior: 1.62,
    side: DoubleSide,
  });
  coverageBlending(m);
  const g = grazing();
  // a pane is seen from inside when its back faces the camera, and - whichever way a model's
  // inner glass shell happens to face - whenever the camera itself is in the cabin
  const fromInside = select(frontFacing, u.cameraInside, float(1));
  m.opacityNode = mix(mix(float(GLASS.tint), float(0.97), g), float(GLASS.insideTint), fromInside);
  m.specularIntensityNode = mix(float(1), float(GLASS.insideReflection), fromInside);
  return m;
}

/** Lamp cover: nearly invisible face on so the lamp shows, a clean reflection at an angle. */
function makeLens(name: string, tint: number, body: number): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({
    name,
    color: new Color(body),
    metalness: 0,
    roughness: 0.03,
    ior: 1.5,
    side: FrontSide,
  });
  coverageBlending(m);
  m.opacityNode = mix(float(tint), float(0.92), grazing());
  return m;
}

// =================================================================================================
// Tyres, wheels, brakes
// =================================================================================================

const TYRE = {
  /** letter cells around the tyre: two groups of ten letters */
  letterCells: 72,
  serrations: 190,
  shoulderSipes: 68,
  centreSipes: 46,
} as const;

/**
 * Rubber with a sidewall and a tread drawn in the wheel's own frame (z = axle), so the detail turns
 * with the wheel and needs no texture coordinates. partInfo = (tyre radius, bead radius, half
 * width, mid z), measured from the mesh when the model is bound; without it the tyre is plain.
 * Sidewall: rim protector, two fine ribs, a band of raised block lettering in two groups, shoulder
 * serrations. Tread: four circumferential grooves and slanted sipes. All of it fades out before it
 * gets finer than a pixel.
 */
function makeTyre(): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'tyre', color: new Color(0x1c1c1d), metalness: 0, roughness: 0.86 });
  const p = partPosition;
  const outer = partInfo.x;
  const bead = partInfo.y;
  const halfWidth = partInfo.z;
  const known = step(1e-3, outer);
  const r = length(p.xy);
  // 0..1 around the axle; on the axle itself x is nudged so atan never sees (0, 0)
  const turn = atan(p.y, p.x.add(step(r, 1e-6))).div(2 * Math.PI).add(0.5);
  const axial = abs(partNormal.z);
  const side = smoothstep(0.5, 0.8, axial).mul(known);
  const tread = float(1).sub(smoothstep(0.2, 0.5, axial)).mul(smoothstep(0.88, 0.95, safeDiv(r, outer))).mul(known);
  const rho = saturate(safeDiv(r.sub(bead), outer.sub(bead)));
  // metres per pixel: fine detail fades out between 1.2 mm and 4 mm
  const detail = float(1).sub(smoothstep(0.0012, 0.004, length(fwidth(p))));

  // --- sidewall
  const protector = ridge(rho, 0.1, 0.07).mul(0.0018);
  const ribs = ridge(rho, 0.33, 0.022).add(ridge(rho, 0.8, 0.022)).mul(0.0006);
  const q = turn.mul(TYRE.letterCells);
  const id = floor(q);
  const group = mod(id, TYRE.letterCells / 2);
  const inWord = step(2, group).mul(step(group, 11.5));
  const lu = fract(q).sub(0.14).div(0.72);
  const lv = rho.sub(0.44).div(0.22);
  const inGlyph = step(0, lu).mul(step(lu, 1)).mul(step(0, lv)).mul(step(lv, 1));
  const gx = floor(lu.mul(3));
  const gy = floor(lv.mul(5));
  const dots = mx_cell_noise_float(vec3(id.add(0.5), gx.add(gy.mul(3)).add(0.5), 7.5));
  const stem = step(gx, 0.5); // the left column is nearly always set: it reads as lettering, not noise
  const on = max(step(0.42, dots), stem.mul(step(0.12, dots)));
  const sx = fract(lu.mul(3));
  const sy = fract(lv.mul(5));
  const pixel = smoothstep(0.0, 0.07, sx).mul(smoothstep(1.0, 0.93, sx)).mul(smoothstep(0.0, 0.07, sy)).mul(smoothstep(1.0, 0.93, sy));
  const letters = inWord.mul(inGlyph).mul(on).mul(pixel).mul(detail);
  const serration = sin(turn.mul(2 * Math.PI * TYRE.serrations)).mul(0.5).add(0.5).mul(smoothstep(0.84, 0.9, rho)).mul(detail);
  const sideHeight = protector.add(ribs).add(letters.mul(0.0008)).add(serration.mul(0.0005)).mul(side);

  // --- tread
  const a = abs(safeDiv(p.z.sub(partInfo.w), halfWidth));
  const groove = (centre: number, w: number): FloatNode => float(1).sub(smoothstep(w * 0.55, w, abs(a.sub(centre))));
  const grooves = max(groove(0.2, 0.055), groove(0.58, 0.055));
  const shoulderSipes = cellLine(turn.mul(TYRE.shoulderSipes).add(a.mul(0.3)), 0.16).mul(step(0.66, a));
  const centreSipes = cellLine(turn.mul(TYRE.centreSipes).add(a.mul(0.9)), 0.1).mul(step(a, 0.5));
  const cut = saturate(grooves.add(shoulderSipes.add(centreSipes).mul(detail))).mul(tread);

  m.normalNode = bumpFromHeight(sideHeight.sub(cut.mul(0.004)));
  // dark grey, not black: in a dim scene a black tyre is a hole in the picture
  const rubber = vec3(0.015, 0.015, 0.016);
  m.colorNode = rubber.mul(mix(float(1), float(1.55), letters)).mul(mix(float(1), float(0.3), cut)).mul(mix(float(1), float(1.25), tread));
  m.roughnessNode = mix(float(0.84), float(0.7), letters).add(tread.mul(0.06));
  m.aoNode = float(1).sub(cut.mul(0.75));
  return m;
}

/** Painted alloy: a metallic base under a thin clear coat. The colour is a uniform (setWheelFinish). */
function makeWheel(name: string, colour: ReturnType<typeof colorUniform>, roughness: number, clearcoat: number, clearcoatRoughness: number): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({ name, metalness: 1, roughness, clearcoat, clearcoatRoughness });
  m.colorNode = colour.rgb;
  return m;
}

/** Cast-iron disc: concentric machining marks in the wheel frame (turning the wheel does not move them). */
function makeBrakeDisc(): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'brake_disc', color: new Color(0x77777b), metalness: 1, roughness: 0.42 });
  const rings = length(partPosition.xy).div(0.0011);
  const fine = float(1).sub(smoothstep(0.5, 1.4, fwidth(rings)));
  const grain = mx_cell_noise_float(vec2(rings, 3.5)).sub(0.5).mul(fine);
  m.colorNode = vec3(0.19, 0.19, 0.2).mul(grain.mul(0.24).add(1));
  m.roughnessNode = saturate(float(0.42).add(grain.mul(0.2)));
  return m;
}

// =================================================================================================
// Lamps
// =================================================================================================

/**
 * Emission (radiance in the renderer's pre-exposed units) before `emissiveScale`. The levels are
 * the render domain's guide for things that shine (EMISSIVE_GUIDE in src/render/lighting.ts: the
 * open sky is about 0.5 there and the glow starts near 2), so lamps bloom at dusk and are simply
 * bright in daylight. `emissiveScale` moves all of them together.
 */
const LAMP = {
  white: [0.86, 0.93, 1.0],
  // As pure as it gets. Measured in the game's dusk scene: at these levels the tone curve takes
  // the core of any lamp to orange-white whatever its colour (one per cent of green or none made no
  // visible difference), so the lamp's colour is carried by its halo.
  red: [1.0, 0.0005, 0.0],
  amber: [1.0, 0.3, 0.0],
  /** daytime running light / light guide with the dipped beam on */
  drl: 30,
  dipped: 64,
  /** running tail light / with the dipped beam on */
  // (higher, and the night's open exposure burns them out to white)
  tail: 6,
  tailWithHeadlights: 3,
  /** added on top of the tail light at full braking */
  brake: 32,
  indicator: 30,
  reverse: 26,
  /** indicator flashes per second */
  flashHz: 1.5,
  /** lamp artwork is squared (see withAuthoredMaps), which dims all but its brightest texels: this makes up for it */
  artworkGain: 1.6,
} as const;

interface LampNodes {
  /** 1 on the car's left (z < 0 in the car frame), 0 on its right */
  readonly left: FloatNode;
  /** 0/1: this side is indicating and the flasher is in its lit half */
  readonly flash: FloatNode;
  /** 0/1: this side is indicating at all */
  readonly indicating: FloatNode;
  /** everything on, scaled for the exposure */
  readonly gain: FloatNode;
}

function lampNodes(u: LookUniforms): LampNodes {
  const left = step(partPosition.z, 0);
  const indicating = mix(u.indicatorRight, u.indicatorLeft, left);
  const lit = max(step(0.5, fract(time.mul(LAMP.flashHz))), u.indicatorSteady);
  return { left, indicating, flash: indicating.mul(lit), gain: u.power.mul(u.emissiveScale) };
}

/**
 * Front light guides: daytime running lights, brighter with the dipped beam on. While a side
 * indicates, its guides go dark and flash amber instead (as on the real car).
 */
function makeLightFront(u: LookUniforms, lamp: LampNodes): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'light_front', color: new Color(0xc9ced4), metalness: 0, roughness: 0.25 });
  const white = vec3(...LAMP.white).mul(mix(float(LAMP.drl), float(LAMP.dipped), u.headlights));
  const amber = vec3(...LAMP.amber).mul(lamp.flash.mul(LAMP.indicator));
  m.emissiveNode = mix(white, amber, lamp.indicating).mul(lamp.gain);
  return m;
}

/**
 * Rear lamps: tail light, brake light on top of it, and - when the file has no dedicated
 * indicator or reverse material - an amber indicator zone at the outer end of each lamp and a
 * white reverse zone at the inner end.
 */
function makeLightRear(u: LookUniforms, lamp: LampNodes): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'light_rear', color: new Color(0x4a0606), metalness: 0, roughness: 0.25 });
  const s = saturate(abs(partPosition.z).sub(u.rearLamp.x).mul(u.rearLamp.z)); // 0 inner end .. 1 outer end
  const tail = vec3(...LAMP.red).mul(mix(float(LAMP.tail), float(LAMP.tailWithHeadlights), u.headlights).add(u.brakeLevel.mul(LAMP.brake)));
  const indicatorZone = smoothstep(u.rearZones.x.sub(0.015), u.rearZones.x.add(0.015), s).mul(u.rearZones.z);
  // not on a lamp that sits inside the span's inner end (a centre brake light stays red)
  const reverseZone = float(1).sub(smoothstep(u.rearZones.y.sub(0.015), u.rearZones.y.add(0.015), s)).mul(step(u.rearLamp.x.sub(0.03), abs(partPosition.z))).mul(u.rearZones.w);
  const amber = vec3(...LAMP.amber).mul(lamp.flash.mul(LAMP.indicator));
  const lit = mix(tail, amber, indicatorZone.mul(lamp.indicating));
  m.emissiveNode = mix(lit, vec3(...LAMP.white).mul(LAMP.reverse), reverseZone.mul(u.reverse)).mul(lamp.gain);
  return m;
}

function makeLamp(name: string, colour: number, emissive: Vec3Node): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name, color: new Color(colour), metalness: 0, roughness: 0.25 });
  m.emissiveNode = emissive;
  return m;
}

// =================================================================================================
// Cabin
// =================================================================================================

const CABIN = {
  /** sky seen at the top of the dashboard / in the footwell (scales image-based light) */
  skyHigh: 0.55,
  skyLow: 0.16,
  /**
   * Courtesy light: a faint, even light on every cabin surface (its colour times this), so the
   * cabin reads at dusk and in a tunnel as a car with its ambient lighting on does.
   */
  fill: 0.3,
  /**
   * With the camera in the cabin (the driver's view) the cabin is what the picture is about, as in
   * a dash camera's view: the light the glass lets in reaches more of it (sky), and the light the
   * seats, the dashboard and the occupants return to each other, which image-based light from the
   * sky cannot know about, stands in as an even fill, stronger from above than from below. It does
   * not depend on the car's power (it is daylight, not a lamp).
   */
  insideSkyHigh: 0.8,
  insideSkyLow: 0.42,
  insideFill: 0.5,
  /** share of the fill a surface facing straight down still gets, outside / inside */
  fillBelow: 0.25,
  insideFillBelow: 0.75,
  /**
   * Linear albedo the darkest trim is lifted to. The model's cabin is authored near black
   * (0.01: plastics, headlining, carpet), which no camera shows as anything but a hole; real black
   * trim and anthracite headlining return 3 to 5 % of the light.
   */
  albedoFloor: 0.04,
} as const;

/**
 * How much of the sky a cabin surface sees: open at the top of the dashboard and the seat backs,
 * closed in the footwell. Image-based light has no idea the roof exists; this stands in for it,
 * so trim does not mirror open sky and the cabin still reads.
 */
function cabinSky(u: LookUniforms): FloatNode {
  const below = smoothstep(0.1, 0.62, u.cabinEyeY.sub(partPosition.y)); // metres under the driver's eye
  const outside = mix(float(CABIN.skyHigh), float(CABIN.skyLow), below);
  const inside = mix(float(CABIN.insideSkyHigh), float(CABIN.insideSkyLow), below);
  return mix(outside, inside, u.cameraInside);
}

/**
 * Leather in any colour (a uniform): a soft sheen in a lighter shade of itself and a fine grain
 * (a cell pattern in the part frame) that is gone before it can shimmer.
 */
function makeLeather(u: LookUniforms): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({ name: 'leather', metalness: 0, roughness: 0.58, sheen: 1, sheenRoughness: 0.5 });
  m.colorNode = u.leatherColor.rgb;
  m.sheenNode = u.leatherColor.rgb.mul(0.45).add(0.03);
  const cells = partPosition.div(0.0016);
  const fine = float(1).sub(smoothstep(0.45, 1.3, length(fwidth(cells))));
  const grain = mx_cell_noise_float(cells).sub(0.5).mul(fine);
  m.roughnessNode = saturate(float(0.58).add(grain.mul(0.22)));
  m.normalNode = safeNormalize(normalView.add(mx_cell_noise_vec3(cells).sub(0.5).mul(fine.mul(0.1))), normalView);
  return m;
}

/** Silvered glass returns about this much of the light (the glass in front of the silver takes the rest). */
const MIRROR_REFLECTANCE = 0.85;

/**
 * Door and interior mirrors: the render's view behind the car where it reaches (render/rear-view.ts,
 * on the tiers that make one, while the camera is in the cabin), the environment like any polished
 * metal everywhere else.
 */
function makeMirror(): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'mirror', color: new Color(0xf2f2f2), metalness: 1, roughness: 0.02 });
  const rear = rearViewReflection();
  // the environment's reflection gives way to the rear view where that is shown
  m.colorNode = mix(vec3(MIRROR_REFLECTANCE), vec3(0), rear.weight).mul(float(1).sub(rear.pending.mul(0.8)));
  m.emissiveNode = rear.radiance.mul(MIRROR_REFLECTANCE);
  return m;
}

const SCREEN = {
  /** emission of white on the instrument display (below the bloom knee: readable, no halo) */
  level: 1.35,
  standby: 0.9,
  /** emission of white in a screen image that came with the model */
  artwork: 0.9,
} as const;

/**
 * Instrument and infotainment screens. partPosition.xy is -1..1 across the screen's face (x to the
 * driver's right, y up) and partInfo = (shows the instruments, aspect, x of the instrument panel's
 * centre, its half width) - both set per mesh when the model is bound, from the geometry alone.
 * The instruments come from a small canvas texture (drawn by the look, see InstrumentDisplay);
 * everything else shows the screen image the model came with, or a quiet stand-by gradient.
 */
function makeScreen(u: LookUniforms, display: Texture | null, artwork: Texture | null = null): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'screen', color: new Color(0x050607), metalness: 0, roughness: 0.16 });
  const st = partPosition.xy;
  const lit = u.power.mul(u.emissiveScale);
  let standby: Vec3Node;
  if (artwork !== null) {
    // the modeller drew this screen: show it, a little dimmer than the instruments
    standby = texture(artwork, uv()).rgb.mul(SCREEN.artwork);
  } else {
    // a cool glow that falls off to the edges, a thin status line near the top
    const edge = saturate(float(1).sub(max(abs(st.x), abs(st.y))));
    const glow = smoothstep(0.0, 0.5, edge);
    const bar = ridge(st.y, 0.8, 0.035).mul(smoothstep(0.92, 0.8, abs(st.x)));
    standby = vec3(0.05, 0.09, 0.12).mul(glow.mul(0.5).add(bar.mul(1.6))).mul(SCREEN.standby);
  }
  if (display === null) {
    m.emissiveNode = standby.mul(lit);
    return m;
  }
  const du = safeDiv(st.x.sub(partInfo.z), partInfo.w, 1e-3).mul(0.5).add(0.5);
  const dv = st.y.mul(0.5).add(0.5);
  const inside = step(0, du).mul(step(du, 1)).mul(step(0, dv)).mul(step(dv, 1)).mul(step(0.5, partInfo.x)).mul(u.displayLive);
  const image = texture(display, vec2(du, dv)).rgb;
  m.emissiveNode = mix(standby, image.mul(SCREEN.level), inside).mul(lit);
  return m;
}

const GRILLE = {
  /** diagonal pitch of the mesh, metres */
  pitch: 0.011,
  /** wire width as a share of the pitch */
  wire: 0.26,
} as const;

/**
 * Grille panels. With texture coordinates in metres (the car adapters write them when they replace
 * a wire lattice by a smooth panel) a diamond mesh is drawn in the material and fades to its
 * average tone before it aliases; without them it is a dark satin plastic.
 */
function makeGrille(withMesh: boolean): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ name: 'grille', color: new Color(0x0a0a0b), metalness: 0, roughness: 0.62 });
  m.aoNode = float(0.4);
  if (!withMesh) return m;
  const k = uv().div(GRILLE.pitch);
  const a = k.x.add(k.y);
  const b = k.x.sub(k.y);
  const wire = max(cellLine(a, GRILLE.wire), cellLine(b, GRILLE.wire));
  const aa = saturate(float(1.5).sub(length(fwidth(k)).mul(1.6)));
  const mask = mix(float(GRILLE.wire * 1.6), wire, aa);
  m.colorNode = mix(vec3(0.0012, 0.0012, 0.0013), vec3(0.02, 0.02, 0.022), mask);
  m.roughnessNode = mix(float(0.9), float(0.42), mask);
  m.metalnessNode = mask.mul(0.5);
  return m;
}

// =================================================================================================
// Instrument display (canvas texture; browsers only)
// =================================================================================================

interface DisplayState {
  speed: number;
  unit: string;
  gear: string;
  rev01: number;
  mode: string;
}

/** Draws the instrument panel into a canvas and keeps the texture current. No-op without a DOM. */
class InstrumentDisplay {
  readonly texture: CanvasTexture | null = null;
  private readonly canvas: HTMLCanvasElement | null = null;
  private readonly ctx: CanvasRenderingContext2D | null = null;
  private round = false;
  private readonly shown = { speed: -1, revStep: -1, gear: '', unit: '', mode: '', width: 0, height: 0 };
  private readonly last: DisplayState = { speed: 0, unit: 'km/h', gear: 'N', rev01: 0, mode: '' };
  private lastDraw = -1;

  constructor() {
    if (typeof document === 'undefined') return;
    const canvas = document.createElement('canvas');
    canvas.width = 768;
    canvas.height = 320;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    this.canvas = canvas;
    this.ctx = ctx;
    const tex = new CanvasTexture(canvas);
    tex.colorSpace = SRGBColorSpace;
    tex.anisotropy = 8;
    tex.name = 'strada-instrument-display';
    this.texture = tex;
    this.draw(this.last, true);
  }

  /** Chooses the layout for the panel's shape: a dial for a round or square face, a strip for a wide one. */
  setAspect(aspect: number): void {
    if (this.canvas === null) return;
    const round = aspect < 1.45;
    const width = round ? 512 : 768;
    const height = round ? 512 : Math.round(Math.min(384, Math.max(256, 768 / Math.max(1.45, aspect))));
    if (round === this.round && this.canvas.width === width && this.canvas.height === height) return;
    this.round = round;
    this.canvas.width = width;
    this.canvas.height = height;
    // a canvas loses its picture when it is resized, and the GPU copy has the old size
    this.texture?.dispose();
    this.draw(this.last, true);
  }

  draw(state: DisplayState, force = false): void {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (ctx === null || canvas === null || this.texture === null) return;
    const speed = Math.max(0, Math.min(999, Math.round(state.speed)));
    const rev = Math.max(0, Math.min(1, state.rev01));
    const revStep = Math.round(rev * 60);
    const shown = this.shown;
    // called every frame: compare numbers, build nothing unless something changed
    if (!force && shown.speed === speed && shown.revStep === revStep && shown.gear === state.gear && shown.unit === state.unit && shown.mode === state.mode && shown.width === canvas.width && shown.height === canvas.height) return;
    const now = typeof performance === 'undefined' ? 0 : performance.now();
    if (!force && this.lastDraw >= 0 && now - this.lastDraw < 50) return; // at most 20 redraws a second
    this.last.speed = state.speed;
    this.last.unit = state.unit;
    this.last.gear = state.gear;
    this.last.rev01 = state.rev01;
    this.last.mode = state.mode;
    shown.speed = speed;
    shown.revStep = revStep;
    shown.gear = state.gear;
    shown.unit = state.unit;
    shown.mode = state.mode;
    shown.width = canvas.width;
    shown.height = canvas.height;
    this.lastDraw = now;
    const w = canvas.width;
    const h = canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#020304';
    ctx.fillRect(0, 0, w, h);
    const font = (px: number, weight = 600): string => `${weight} ${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    const revColour = (t: number): string => (t >= 0.9 ? '#ff3b30' : t >= 0.78 ? '#ffb340' : '#e9eef2');
    ctx.textBaseline = 'alphabetic';
    if (this.round) {
      const cx = w / 2;
      const cy = h / 2;
      const radius = w * 0.41;
      const a0 = Math.PI * 0.78;
      const sweep = Math.PI * 1.44;
      ctx.lineCap = 'butt';
      const ticks = 48;
      for (let i = 0; i < ticks; i++) {
        const t = i / (ticks - 1);
        const a = a0 + sweep * t;
        const on = t <= rev + 1e-6;
        ctx.strokeStyle = on ? revColour(t) : t >= 0.9 ? '#4a1512' : '#1d2226';
        ctx.lineWidth = w * 0.014;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * radius * 0.86, cy + Math.sin(a) * radius * 0.86);
        ctx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
        ctx.stroke();
      }
      ctx.fillStyle = '#f4f7f9';
      ctx.textAlign = 'center';
      ctx.font = font(w * 0.3);
      ctx.fillText(String(speed), cx, cy + w * 0.07);
      ctx.fillStyle = '#8b959c';
      ctx.font = font(w * 0.07, 500);
      ctx.fillText(state.unit, cx, cy + w * 0.17);
      ctx.fillStyle = '#f4f7f9';
      ctx.font = font(w * 0.15);
      ctx.fillText(state.gear, cx, cy + w * 0.37);
    } else {
      const pad = w * 0.05;
      const top = h * 0.13;
      const barH = h * 0.085;
      const segments = 40;
      const gap = w * 0.004;
      const segW = (w - 2 * pad - gap * (segments - 1)) / segments;
      for (let i = 0; i < segments; i++) {
        const t = i / (segments - 1);
        const on = t <= rev + 1e-6;
        ctx.fillStyle = on ? revColour(t) : t >= 0.9 ? '#4a1512' : '#1a1f23';
        ctx.fillRect(pad + i * (segW + gap), top, segW, barH);
      }
      ctx.fillStyle = '#f4f7f9';
      ctx.textAlign = 'right';
      ctx.font = font(h * 0.56);
      const speedRight = w * 0.56;
      ctx.fillText(String(speed), speedRight, h * 0.84);
      ctx.fillStyle = '#8b959c';
      ctx.textAlign = 'left';
      ctx.font = font(h * 0.105, 500);
      ctx.fillText(state.unit, speedRight + w * 0.015, h * 0.84);
      // gear in a rounded box
      const bw = h * 0.42;
      const bx = w - pad - bw;
      const by = h * 0.38;
      const bh = h * 0.48;
      ctx.strokeStyle = '#5b666e';
      ctx.lineWidth = Math.max(2, h * 0.012);
      const rr = h * 0.05;
      ctx.beginPath();
      ctx.moveTo(bx + rr, by);
      ctx.arcTo(bx + bw, by, bx + bw, by + bh, rr);
      ctx.arcTo(bx + bw, by + bh, bx, by + bh, rr);
      ctx.arcTo(bx, by + bh, bx, by, rr);
      ctx.arcTo(bx, by, bx + bw, by, rr);
      ctx.closePath();
      ctx.stroke();
      ctx.fillStyle = '#f4f7f9';
      ctx.textAlign = 'center';
      ctx.font = font(h * 0.36);
      ctx.fillText(state.gear, bx + bw / 2, by + bh * 0.8);
      if (state.mode) {
        ctx.fillStyle = '#8b959c';
        ctx.textAlign = 'left';
        ctx.font = font(h * 0.085, 600);
        ctx.fillText(state.mode.toUpperCase(), pad, h * 0.42);
      }
    }
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture?.dispose();
  }
}

// =================================================================================================
// The library
// =================================================================================================

export interface CarMaterials {
  readonly paint: MeshPhysicalNodeMaterial;
  readonly carbon: MeshPhysicalNodeMaterial;
  readonly trim: MeshPhysicalNodeMaterial;
  /** the gold wheel finish (material name wheel_gold) */
  readonly gold: MeshPhysicalNodeMaterial;
  /** the dark M-wheel finish (material name wheel_dark and any other wheel_* name) */
  readonly wheelDark: MeshPhysicalNodeMaterial;
  readonly glass: MeshPhysicalNodeMaterial;
  readonly lens: MeshPhysicalNodeMaterial;
  readonly interior: MeshStandardNodeMaterial;
  readonly leather: MeshPhysicalNodeMaterial;
  readonly tyre: MeshStandardNodeMaterial;
  readonly disc: MeshStandardNodeMaterial;
  readonly caliper: MeshPhysicalNodeMaterial;
  readonly mirror: MeshStandardNodeMaterial;
  readonly lightFront: MeshStandardNodeMaterial;
  readonly lightRear: MeshStandardNodeMaterial;
  readonly screen: MeshStandardNodeMaterial;
  /** 0..1, drives the brake lights */
  readonly brakeLevel: { value: number };
  /** global multiplier for every emissive part (calibrate against the scene exposure) */
  readonly emissiveScale: { value: number };
  /** material name -> material (library names and their aliases) */
  readonly byName: ReadonlyMap<string, Material>;

  /** Body colour, any time. One paint material covers the whole car. */
  setPaintColor(color: ColorRepresentation): void;
  /** the current body colour as an sRGB hex string, for example '#0b5f45' */
  readonly paintColor: string;
  /** false: daytime running lights; true: dipped beam (brighter front, brighter tail lights) */
  setHeadlights(on: boolean): void;
  readonly headlights: boolean;
  /** Indicators flash by themselves; `steady` keeps them lit (for still pictures). */
  setIndicators(mode: IndicatorMode, steady?: boolean): void;
  readonly indicators: IndicatorMode;
  setReverse(on: boolean): void;
  /** false switches every lamp and screen off (a parked car) */
  setPower(on: boolean): void;
  /** Shows or hides everything named badge_*, logo_* or plate_* (nodes or materials). */
  setBadgesVisible(visible: boolean): void;
  readonly badgesVisible: boolean;
  setWheelFinish(finish: WheelFinish): void;
  setCaliperColor(color: ColorRepresentation): void;
  setLeatherColor(color: ColorRepresentation): void;
  setSpeedUnit(unit: 'kmh' | 'mph'): void;
  /**
   * Once a frame with the car's telemetry: feeds the instrument display (speed, gear, revs) and,
   * when the fields are present, the brake and reverse lamps.
   */
  update(telemetry: CarLookTelemetry): void;
  /** what the last applyCarMaterials() found, or null before a model is bound */
  readonly report: CarBindReport | null;
  dispose(): void;
}

type Zone = 'body' | 'wheel' | 'brake' | 'cabin' | 'glass' | 'other';

interface LibraryEntry {
  readonly name: CarMaterialName;
  readonly material: Material;
  /** false: never casts a shadow, wherever it is */
  readonly castShadow: boolean;
  /** draw order among see-through parts (0 = opaque) */
  readonly renderOrder: number;
  /** one material per authored material, built from it (badges, plates) */
  readonly perAuthored?: boolean;
  /** what happens when the authored material of this name carries textures (see TexturePolicy) */
  readonly textures: TexturePolicy;
  /**
   * 'replace' only: the linear colour the authored colour map shades instead of being the colour
   * itself. Carbon artwork comes in any brightness; under lacquer it has to stay nearly black.
   */
  readonly mapTint?: readonly [number, number, number];
}

/**
 * A modeller's textures are part of the design, so a library material does not throw them away.
 * When the authored material of a library name carries textures:
 *  - 'adopt'    a copy of the library material wears the authored colour, normal, roughness,
 *               metalness and occlusion maps (with the authored factors that scale them)
 *  - 'replace'  the library look is procedural (tyre lettering, disc rings, weave, grain): the copy
 *               drops that and wears the authored maps instead, keeping the library's gloss
 *  - 'tint'     wheels: the finish colour stays the library's (so a wheel name decides the finish
 *               and setWheelFinish works); the authored colour map only shades it, as detail
 *  - 'lamp'     the library's lamp logic lights up the authored lamp artwork
 *  - 'screen'   the library's screen shows the authored image at rest
 *  - 'detail'   paint: its colour is the library's, but an authored normal map (panel detail) and
 *               occlusion map are taken into the one paint material
 *  - 'ignore'   glass and lenses are always the library's
 * A texture with alpha becomes a cut-out, never a blend, so nothing has to be sorted.
 */
type TexturePolicy = 'adopt' | 'replace' | 'tint' | 'lamp' | 'screen' | 'detail' | 'ignore';

interface Internals {
  readonly uniforms: LookUniforms;
  readonly entries: Map<CarMaterialName, LibraryEntry>;
  readonly display: InstrumentDisplay;
  bind(root: Object3D): void;
}

const INTERNALS = new WeakMap<CarMaterials, Internals>();

/** dark: a mid-dark metallic grey rather than black, so the spokes still read against a dark road at dusk */
const WHEEL_COLOURS = { dark: 0x383b40, gold: 0xa88350, silver: 0xb9bcc0 } as const;

function cleanName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\.\d+$/, '') // Blender's duplicate suffix
    .replace(/[\s-]+/g, '_');
}

/** The library name an authored material name maps to, or null for the fallback. */
export function resolveCarMaterialName(name: string): CarMaterialName | null {
  const clean = cleanName(name);
  if ((CAR_MATERIAL_NAMES as readonly string[]).includes(clean)) return clean as CarMaterialName;
  const alias = ALIASES[clean];
  if (alias !== undefined) return alias;
  for (const [pattern, family] of FAMILIES) if (pattern.test(clean)) return family;
  return null;
}

interface ClassicLike {
  readonly isNodeMaterial?: boolean;
  readonly isMeshBasicMaterial?: boolean;
  readonly isMeshPhysicalMaterial?: boolean;
  readonly isMeshStandardMaterial?: boolean;
  color?: Color;
  roughness?: number;
  metalness?: number;
  map?: Texture | null;
  normalMap?: Texture | null;
  normalScale?: { x: number; y: number };
  roughnessMap?: Texture | null;
  metalnessMap?: Texture | null;
  aoMap?: Texture | null;
  aoMapIntensity?: number;
  emissive?: Color;
  emissiveIntensity?: number;
  emissiveMap?: Texture | null;
  alphaMap?: Texture | null;
  clearcoat?: number;
  clearcoatRoughness?: number;
  ior?: number;
  specularIntensity?: number;
  sheen?: number;
  sheenRoughness?: number;
  sheenColor?: Color;
  transmission?: number;
}

function sharpen(tex: Texture | null | undefined): void {
  if (!tex) return;
  tex.anisotropy = Math.max(tex.anisotropy, 8);
  tex.needsUpdate = true;
}

/**
 * The fallback: an authored (classic glTF) material becomes a node material that keeps its own
 * colour, roughness, metalness, textures, emission and transparency. Single-sided; emission
 * follows the shared `emissiveScale`; transmission (which this pipeline does not draw) becomes
 * plain transparency.
 */
function convertAuthored(source: Material, u: LookUniforms): Material {
  const src = source as Material & ClassicLike;
  if (src.isNodeMaterial === true) {
    src.side = FrontSide;
    return src;
  }
  if (src.isMeshBasicMaterial === true) {
    const basic = new MeshBasicNodeMaterial({ name: src.name });
    if (src.color) basic.color.copy(src.color);
    basic.map = src.map ?? null;
    basic.alphaMap = src.alphaMap ?? null;
    copyCommon(basic, src);
    return basic;
  }
  if (src.isMeshStandardMaterial !== true) return source; // lines, points, sprites: not ours to restyle
  const physical = src.isMeshPhysicalMaterial === true && ((src.clearcoat ?? 0) > 0 || (src.sheen ?? 0) > 0 || (src.specularIntensity ?? 1) !== 1 || (src.ior ?? 1.5) !== 1.5);
  const m = physical ? new MeshPhysicalNodeMaterial({ name: src.name }) : new MeshStandardNodeMaterial({ name: src.name });
  if (src.color) m.color.copy(src.color);
  m.roughness = Math.min(1, Math.max(0.03, src.roughness ?? 0.6));
  m.metalness = Math.min(1, Math.max(0, src.metalness ?? 0));
  m.map = src.map ?? null;
  m.normalMap = src.normalMap ?? null;
  if (src.normalScale) m.normalScale.set(src.normalScale.x, src.normalScale.y);
  m.roughnessMap = src.roughnessMap ?? null;
  m.metalnessMap = src.metalnessMap ?? null;
  m.aoMap = src.aoMap ?? null;
  m.aoMapIntensity = src.aoMapIntensity ?? 1;
  m.alphaMap = src.alphaMap ?? null;
  if (src.emissive) m.emissive.copy(src.emissive);
  m.emissiveIntensity = Math.min(src.emissiveIntensity ?? 1, 24);
  m.emissiveMap = src.emissiveMap ?? null;
  if (m instanceof MeshPhysicalNodeMaterial) {
    m.clearcoat = src.clearcoat ?? 0;
    m.clearcoatRoughness = src.clearcoatRoughness ?? 0;
    m.ior = Math.min(2.333, Math.max(1, src.ior ?? 1.5));
    m.specularIntensity = src.specularIntensity ?? 1;
    m.sheen = src.sheen ?? 0;
    m.sheenRoughness = src.sheenRoughness ?? 1;
    if (src.sheenColor) m.sheenColor.copy(src.sheenColor);
  }
  copyCommon(m, src);
  const transmission = src.transmission ?? 0;
  if (transmission > 0) {
    m.transparent = true;
    m.opacity = Math.min(m.opacity, 1 - 0.8 * Math.min(1, transmission));
  }
  if (m.transparent) m.depthWrite = false;
  const glows = m.emissiveMap !== null || m.emissive.r + m.emissive.g + m.emissive.b > 0;
  if (glows) m.emissiveNode = materialEmissive.mul(u.power.mul(u.emissiveScale));
  return m;
}

function copyCommon(target: Material, src: Material): void {
  target.opacity = src.opacity;
  target.transparent = src.transparent;
  target.alphaTest = src.alphaTest;
  target.vertexColors = src.vertexColors;
  target.side = FrontSide;
  target.visible = src.visible;
}

/**
 * Badges, logos and plates keep whatever the modeller gave them (their texture is the design) and
 * are made crisp: sharp texture filtering, a cut-out instead of a blend where the texture has
 * alpha, a small depth offset so a decal lying on the body never flickers, and no shadow.
 */
function makeDecal(source: Material, family: 'badge' | 'plate', u: LookUniforms): Material {
  const m = convertAuthored(source, u);
  const d = m as Material & ClassicLike;
  sharpen(d.map);
  sharpen(d.emissiveMap);
  sharpen(d.normalMap);
  if (d.transparent && d.map) {
    d.transparent = false;
    d.depthWrite = true;
    d.alphaTest = Math.max(d.alphaTest, 0.45);
  }
  m.polygonOffset = true;
  m.polygonOffsetFactor = -2;
  m.polygonOffsetUnits = -2;
  if (!d.map && d.color && typeof d.roughness === 'number' && typeof d.metalness === 'number') {
    // untextured: a plate is white reflective sheet, a badge is bright metal unless it has a colour of its own
    const c = d.color;
    const grey = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) < 0.04;
    if (family === 'plate' && grey) {
      c.set(0xe4e4df);
      d.metalness = 0;
      d.roughness = 0.4;
    } else if (family === 'badge' && grey && d.metalness < 0.5 && Math.max(c.r, c.g, c.b) > 0.2) {
      c.set(0xd9dadd);
      d.metalness = 1;
      d.roughness = 0.14;
    }
  }
  return m;
}

function hasMaps(m: ClassicLike): boolean {
  return Boolean(m.map || m.normalMap || m.roughnessMap || m.metalnessMap || m.aoMap || m.emissiveMap);
}

type Mappable = MeshStandardNodeMaterial & { sheenNode?: Node | null; sheen?: number };

/**
 * A copy of a library material that wears the authored material's textures. glTF multiplies each
 * map by its factor, so the factors come along with the maps they scale. `replace` drops the
 * library's procedural colour, relief and gloss pattern first; `tint` keeps the library colour and
 * lets the colour map shade it; `lamp` lets the lamp shine through its artwork.
 */
function withAuthoredMaps(library: Material, source: Material, mode: 'adopt' | 'replace' | 'tint' | 'lamp', mapTint?: readonly [number, number, number]): Material {
  const src = source as Material & ClassicLike;
  const m = library.clone() as Mappable;
  m.name = library.name;
  // each texel against the texture's own average (its smallest mip): a bright and a dark piece of
  // artwork both come out as the given colour with the artwork's detail
  const shadedBy = (map: Texture): FloatNode => {
    sharpen(map);
    const luma = vec3(0.2126, 0.7152, 0.0722);
    const drawn = dot(texture(map, uv()).rgb, luma);
    const average = dot(texture(map, uv()).level(float(16)).rgb, luma);
    return clamp(safeDiv(drawn, average, 0.02), 0.35, 2.2);
  };
  if (mode === 'replace') {
    m.normalNode = null;
    m.roughnessNode = null;
    m.metalnessNode = null;
    m.aoNode = null;
    if (m.sheenNode) {
      // a sheen in the texture's own colour is not known here: a faint neutral one
      m.sheenNode = null;
      m.sheen = 0.15;
    }
  }
  if (src.map && mode === 'tint' && m.colorNode !== null) {
    // the map shades the finish colour
    m.colorNode = (m.colorNode as Vec3Node).mul(shadedBy(src.map));
  } else if (src.map && mode === 'replace' && mapTint) {
    m.colorNode = vec3(...mapTint).mul(shadedBy(src.map));
  } else if (src.map) {
    m.map = src.map;
    m.colorNode = null; // the artwork carries the colour
    m.color.copy(src.color ?? new Color(0xffffff));
    sharpen(src.map);
    if (src.transparent || src.alphaTest > 0) {
      m.transparent = false;
      m.depthWrite = true;
      m.alphaTest = Math.max(src.alphaTest, 0.5);
    }
  } else if (mode === 'replace' && m.colorNode !== null) {
    // no colour map to replace a procedural colour with: the authored colour stands in
    m.colorNode = null;
    m.color.copy(src.color ?? new Color(0x202020));
  }
  if (src.normalMap) {
    m.normalMap = src.normalMap;
    if (src.normalScale) m.normalScale.set(src.normalScale.x, src.normalScale.y);
  }
  if (src.roughnessMap) {
    m.roughnessMap = src.roughnessMap;
    m.roughness = Math.min(1, Math.max(0.03, src.roughness ?? 1));
  }
  if (src.metalnessMap) {
    m.metalnessMap = src.metalnessMap;
    m.metalness = Math.min(1, Math.max(0, src.metalness ?? 1));
  }
  if (src.aoMap) {
    m.aoMap = src.aoMap;
    m.aoMapIntensity = src.aoMapIntensity ?? 1;
  }
  if (mode === 'lamp') {
    // the lamp's light comes through its artwork: an emissive map if it has one, else its colour map.
    // Squared, so the light guides and LEDs drawn bright get the full level while the lens around
    // them only glows (and a picture of a lit lamp does not turn into one flat glare).
    const art = src.emissiveMap ?? src.map ?? null;
    if (art && m.emissiveNode) {
      sharpen(art);
      const drawn = texture(art, uv()).rgb;
      m.emissiveNode = (m.emissiveNode as Vec3Node).mul(drawn.mul(drawn).mul(LAMP.artworkGain));
    }
  }
  return m;
}

/** A node material's colour as a "real colour" test: saturated enough to be a design choice. */
function isChromatic(c: Color): boolean {
  const hi = Math.max(c.r, c.g, c.b);
  const lo = Math.min(c.r, c.g, c.b);
  return hi > 0.04 && (hi - lo) / hi > 0.35;
}

export function createCarMaterials(options: CarLookOptions = {}): CarMaterials {
  const u: LookUniforms = {
    paintColor: colorUniform(options.paintColor ?? DEFAULT_PAINT_COLOR),
    wheelDarkColor: colorUniform(WHEEL_COLOURS.dark),
    wheelGoldColor: colorUniform(WHEEL_COLOURS.gold),
    wheelSilverColor: colorUniform(WHEEL_COLOURS.silver),
    caliperColor: colorUniform(options.caliperColor ?? 0x0f0f10),
    leatherColor: colorUniform(options.leatherColor ?? 0x6f4a31),
    brakeLevel: floatUniform(0),
    emissiveScale: floatUniform(1),
    headlights: floatUniform(0),
    indicatorLeft: floatUniform(0),
    indicatorRight: floatUniform(0),
    indicatorSteady: floatUniform(0),
    reverse: floatUniform(0),
    power: floatUniform(1),
    rearLamp: vec4Uniform(0, 1, 1, 0),
    rearZones: vec4Uniform(options.rearIndicatorFrom ?? 0.62, options.rearReverseTo ?? 0.16, 1, 1),
    cabinEyeY: floatUniform(0.95),
    displayLive: floatUniform(0),
    cameraInside: floatUniform(0),
  };
  // the glasshouse in the car frame, and the car it belongs to: the camera is "inside" within it
  let glassRoot: Object3D | null = null;
  const glassBox = new Box3();
  const cameraLocal = new Vector3();
  u.cameraInside.onRenderUpdate(({ camera }) => {
    if (glassRoot === null || !camera || glassBox.isEmpty()) return 0;
    cameraLocal.setFromMatrixPosition(camera.matrixWorld);
    glassRoot.worldToLocal(cameraLocal);
    return glassBox.containsPoint(cameraLocal) ? 1 : 0;
  });
  const display = new InstrumentDisplay();
  const lamp = lampNodes(u);
  const gain = lamp.gain;

  const paint = makePaint(u);
  const carbon = makeCarbon();
  const glass = makeGlass(u);
  const lens = makeLens('lens', 0.07, 0x000000);
  const lensSmoke = makeLens('lens_smoke', 0.42, 0x0a0101);
  const tyre = makeTyre();
  const gold = makeWheel('wheel_gold', u.wheelGoldColor, 0.36, 0.3, 0.12);
  const wheelDark = makeWheel('wheel_dark', u.wheelDarkColor, 0.3, 0.7, 0.07);
  const wheelSilver = makeWheel('wheel_silver', u.wheelSilverColor, 0.3, 0.5, 0.08);
  const disc = makeBrakeDisc();
  const caliper = new MeshPhysicalNodeMaterial({ name: 'caliper', metalness: 0.25, roughness: 0.32, clearcoat: 0.8, clearcoatRoughness: 0.06 });
  caliper.colorNode = u.caliperColor.rgb;
  const trim = new MeshPhysicalNodeMaterial({ name: 'trim_black', color: new Color(0x070708), metalness: 0, roughness: 0.28, clearcoat: 1, clearcoatRoughness: 0.04 });
  const plastic = new MeshStandardNodeMaterial({ name: 'plastic_black', color: new Color(0x131314), metalness: 0, roughness: 0.6 });
  const matte = new MeshStandardNodeMaterial({ name: 'matte_black', color: new Color(0x090909), metalness: 0, roughness: 0.82 });
  matte.aoNode = float(0.4);
  const grille = makeGrille(false);
  const darkChrome = new MeshStandardNodeMaterial({ name: 'dark_chrome', color: new Color(0x6c6c70), metalness: 1, roughness: 0.16 });
  const chrome = new MeshStandardNodeMaterial({ name: 'chrome', color: new Color(0xe6e7e9), metalness: 1, roughness: 0.07 });
  const metalSatin = new MeshStandardNodeMaterial({ name: 'metal_satin', color: new Color(0xa2a2a6), metalness: 1, roughness: 0.38 });
  const exhaust = new MeshStandardNodeMaterial({ name: 'exhaust', color: new Color(0x9a9188), metalness: 1, roughness: 0.3 });
  const mirror = makeMirror();
  const interior = new MeshStandardNodeMaterial({ name: 'interior', color: new Color(0x1b1b1d), metalness: 0, roughness: 0.86 });
  const leather = makeLeather(u);
  const screen = makeScreen(u, display.texture);
  const lightFront = makeLightFront(u, lamp);
  const lightRear = makeLightRear(u, lamp);
  const lightBrake = makeLamp('light_brake', 0x4a0606, vec3(...LAMP.red).mul(u.brakeLevel.mul(LAMP.brake)).mul(gain));
  const lightIndicator = makeLamp('light_indicator', 0x9a5a12, vec3(...LAMP.amber).mul(lamp.flash.mul(LAMP.indicator)).mul(gain));
  const lightReverse = makeLamp('light_reverse', 0xc9ced4, vec3(...LAMP.white).mul(u.reverse.mul(LAMP.reverse)).mul(gain));
  const reflector = new MeshPhysicalNodeMaterial({ name: 'reflector_red', color: new Color(0x8f0b0b), metalness: 0, roughness: 0.2, clearcoat: 1, clearcoatRoughness: 0.03 });
  const underbody = new MeshStandardNodeMaterial({ name: 'underbody', color: new Color(0x0c0c0c), metalness: 0, roughness: 0.9 });
  underbody.aoNode = float(0.35);
  const bronze = new MeshStandardNodeMaterial({ name: 'accent_bronze', color: new Color(0xa88350), metalness: 1, roughness: 0.4 });
  // families: these two are only used when a mesh has no authored material to build from
  const plate = new MeshStandardNodeMaterial({ name: 'plate', color: new Color(0xe4e4df), metalness: 0, roughness: 0.4 });
  const badge = new MeshStandardNodeMaterial({ name: 'badge', color: new Color(0xd9dadd), metalness: 1, roughness: 0.14 });

  const entries = new Map<CarMaterialName, LibraryEntry>();
  const add = (name: CarMaterialName, material: Material, textures: TexturePolicy, castShadow = true, renderOrder = 0, perAuthored = false, mapTint?: readonly [number, number, number]): void => {
    material.side = name === 'glass' ? DoubleSide : FrontSide;
    entries.set(name, { name, material, castShadow, renderOrder, perAuthored, textures, mapTint });
  };
  add('paint', paint, 'detail');
  add('carbon', carbon, 'replace', true, 0, false, CARBON.mapTint);
  add('glass', glass, 'ignore', false, 10);
  add('lens', lens, 'ignore', false, 9);
  add('lens_smoke', lensSmoke, 'ignore', false, 9);
  add('tyre', tyre, 'replace');
  add('wheel_gold', gold, 'tint');
  add('wheel_dark', wheelDark, 'tint');
  add('wheel_silver', wheelSilver, 'tint');
  add('brake_disc', disc, 'replace');
  add('caliper', caliper, 'adopt');
  add('trim_black', trim, 'adopt');
  add('plastic_black', plastic, 'adopt');
  add('matte_black', matte, 'adopt');
  add('grille', grille, 'adopt', false);
  add('dark_chrome', darkChrome, 'adopt');
  add('chrome', chrome, 'adopt');
  add('metal_satin', metalSatin, 'adopt');
  add('exhaust', exhaust, 'adopt');
  add('mirror', mirror, 'ignore');
  add('interior', interior, 'adopt');
  add('leather', leather, 'replace');
  add('screen', screen, 'screen', false);
  add('light_front', lightFront, 'lamp', false);
  add('light_rear', lightRear, 'lamp', false);
  add('light_brake', lightBrake, 'lamp', false);
  add('light_indicator', lightIndicator, 'lamp', false);
  add('light_reverse', lightReverse, 'lamp', false);
  add('reflector_red', reflector, 'adopt', false);
  add('underbody', underbody, 'adopt');
  add('accent_bronze', bronze, 'adopt');
  add('plate', plate, 'adopt', false, 0, true);
  add('badge', badge, 'adopt', false, 0, true);

  const byName = new Map<string, Material>();
  for (const [name, entry] of entries) byName.set(name, entry.material);
  for (const [alias, name] of Object.entries(ALIASES)) {
    const entry = entries.get(name);
    if (entry) byName.set(alias, entry.material);
  }

  /** materials this library made besides the named ones (cabin variants, conversions, decals) */
  const extras = new Set<Material>();
  const cabinVariants = new Map<Material, Material>();
  const converted = new Map<Material, Material>();
  let grilleMesh: MeshStandardNodeMaterial | null = null;
  let badgeMeshes: Mesh[] = [];
  let badgesVisible = true;
  let report: CarBindReport | null = null;
  let headlights = false;
  let indicators: IndicatorMode = 'off';
  let wheelFinish: WheelFinish = 'auto';
  let caliperFixed = options.caliperColor !== undefined;
  let leatherFixed = options.leatherColor !== undefined;
  let paintDetailed = false;
  let speedUnit: 'kmh' | 'mph' = options.speedUnit ?? 'kmh';
  const displayState: DisplayState = { speed: 0, unit: speedUnit === 'mph' ? 'mph' : 'km/h', gear: 'N', rev01: 0, mode: '' };
  const hex = new Color();

  const applyWheelFinish = (): void => {
    const all = wheelFinish === 'auto' ? null : WHEEL_COLOURS[wheelFinish];
    u.wheelDarkColor.value.set(all ?? WHEEL_COLOURS.dark);
    u.wheelGoldColor.value.set(all ?? WHEEL_COLOURS.gold);
    u.wheelSilverColor.value.set(all ?? WHEEL_COLOURS.silver);
    const shape = (m: MeshPhysicalNodeMaterial, own: WheelFinish): void => {
      const f = wheelFinish === 'auto' ? own : wheelFinish;
      m.roughness = f === 'gold' ? 0.36 : 0.3;
      m.clearcoat = f === 'gold' ? 0.3 : f === 'silver' ? 0.5 : 0.7;
      m.clearcoatRoughness = f === 'gold' ? 0.12 : 0.07;
    };
    shape(gold, 'gold');
    shape(wheelDark, 'dark');
    shape(wheelSilver, 'silver');
  };
  if (options.wheelFinish !== undefined) {
    wheelFinish = options.wheelFinish;
    applyWheelFinish();
  }

  /** The cabin's own copy of a material: lit by what little sky the cabin sees, never a sky mirror. */
  const cabinVariant = (material: Material): Material => {
    if (material === paint) return material; // one paint for the whole car
    // only lit node materials have sky light to take away (an unlit or a line material stays as it is)
    if ((material as { isMeshStandardNodeMaterial?: boolean }).isMeshStandardNodeMaterial !== true) return material;
    const known = cabinVariants.get(material);
    if (known) return known;
    const copy = material.clone() as MeshStandardNodeMaterial;
    copy.name = material.name;
    const sky = cabinSky(u);
    copy.aoNode = copy.aoNode === null ? sky : (copy.aoNode as FloatNode).mul(sky);
    // polished metal in a cabin reflects seats and trim, not sky: satin and a shade darker
    if (copy.metalness > 0.5 && copy.roughnessNode === null) {
      copy.roughness = Math.max(copy.roughness, 0.5);
      if (copy.colorNode === null) copy.color.multiplyScalar(0.6);
    }
    // near-black trim lifted to a dark grey (the hue kept, alpha untouched)
    const authored = (vec4 as unknown as (node: unknown) => Node<'vec4'>)(copy.colorNode ?? materialColor);
    const tint = authored.rgb.add(max(float(CABIN.albedoFloor).sub(luminance(authored.rgb)), 0));
    copy.colorNode = vec4(tint, authored.a);
    // more of it from above than from below, so shapes still turn
    // the inside fill stands in for daylight bounced round the cabin: at night there is next to none
    // (RENDER_HINTS.skyLight is about 1 in every mood but night; a brighter sky does not raise the fill)
    const strength = mix(u.power.mul(u.emissiveScale).mul(CABIN.fill), float(CABIN.insideFill).mul(RENDER_HINTS.skyLight.clamp(0.12, 1)), u.cameraInside);
    const below = mix(float(CABIN.fillBelow), float(CABIN.insideFillBelow), u.cameraInside);
    const fill = tint.mul(strength).mul(mix(below, float(1), partNormal.y.mul(0.5).add(0.5)));
    copy.emissiveNode = copy.emissiveNode === null ? fill : (copy.emissiveNode as Vec3Node).add(fill);
    cabinVariants.set(material, copy);
    extras.add(copy);
    return copy;
  };

  const produced = (m: Material): boolean => extras.has(m) || [...entries.values()].some((e) => e.material === m);

  /** The material a mesh gets for one authored material. */
  const materialFor = (authored: Material, zone: Zone, mesh: Mesh, seen: Record<string, string>, unknown: Set<string>): { material: Material; entry: LibraryEntry | null } => {
    if (produced(authored)) {
      const entry = [...entries.values()].find((e) => e.material === authored) ?? null;
      return { material: authored, entry };
    }
    const name = resolveCarMaterialName(authored.name);
    const label = authored.name || '(unnamed)';
    if (name === null) {
      seen[label] = 'authored';
      unknown.add(label);
      let made = converted.get(authored);
      if (!made) {
        made = convertAuthored(authored, u);
        converted.set(authored, made);
        if (made !== authored) extras.add(made);
      }
      return { material: zone === 'cabin' ? cabinVariant(made) : made, entry: null };
    }
    seen[label] = name;
    const entry = entries.get(name) as LibraryEntry;
    if (entry.perAuthored) {
      let made = converted.get(authored);
      if (!made) {
        made = makeDecal(authored, name === 'plate' ? 'plate' : 'badge', u);
        converted.set(authored, made);
        if (made !== authored) extras.add(made);
      }
      return { material: made, entry };
    }
    const classic = authored as Material & ClassicLike;
    // a real colour on the calipers or the leather is the modeller's choice: keep it
    if (name === 'caliper' && !caliperFixed && classic.color && isChromatic(classic.color)) u.caliperColor.value.copy(classic.color);
    if (name === 'leather' && !leatherFixed && classic.color && isChromatic(classic.color)) u.leatherColor.value.copy(classic.color);
    let material = entry.material;
    const textured = classic.isNodeMaterial !== true && hasMaps(classic) && mesh.geometry.hasAttribute('uv');
    const policy = entry.textures;
    if (textured && policy === 'detail') {
      // one paint for the whole car: the detail maps go into it, once
      if (!paintDetailed && (classic.normalMap || classic.aoMap)) {
        paintDetailed = true;
        if (classic.aoMap) {
          paint.aoMap = classic.aoMap;
          paint.aoMapIntensity = classic.aoMapIntensity ?? 1;
        }
        if (classic.normalMap) setPaintNormals(paint, classic.normalMap, classic.normalScale?.x ?? 1);
        paint.needsUpdate = true;
      }
    } else if (textured && policy !== 'ignore' && policy !== 'detail' && (policy !== 'screen' || Boolean(classic.emissiveMap ?? classic.map))) {
      let made = converted.get(authored);
      if (!made) {
        if (policy === 'screen') made = makeScreen(u, display.texture, classic.emissiveMap ?? classic.map ?? null);
        else made = withAuthoredMaps(entry.material, authored, policy, entry.mapTint);
        converted.set(authored, made);
        extras.add(made);
      }
      material = made;
    } else if (name === 'grille' && mesh.geometry.hasAttribute('uv')) {
      if (grilleMesh === null) {
        grilleMesh = makeGrille(true);
        extras.add(grilleMesh);
      }
      material = grilleMesh;
    }
    // the interior mirror stays a mirror (a cabin variant would make it satin trim)
    if (zone === 'cabin' && name !== 'glass' && name !== 'screen' && name !== 'mirror') material = cabinVariant(material);
    return { material, entry };
  };

  const zoneOf = (mesh: Object3D, root: Object3D, zones: Map<Object3D, Zone>): { zone: Zone; frame: Object3D } => {
    let zone: Zone = 'other';
    let frame: Object3D = root;
    for (let o: Object3D | null = mesh; o !== null && o !== root; o = o.parent) {
      const z = zones.get(o);
      if (z === undefined) continue;
      zone = z;
      // tyre and disc detail lives in the wheel's own frame (a caliper node has the same pivot and axle)
      if (z === 'wheel' || z === 'brake') frame = o;
      break;
    }
    return { zone, frame };
  };

  const isBadgeName = (name: string): boolean => /^(badge|logo|plate|emblem)(_|$)/.test(cleanName(name));

  const bind = (root: Object3D): void => {
    root.updateWorldMatrix(true, true);
    const rootInverse = new Matrix4().copy(root.matrixWorld).invert();
    const zones = new Map<Object3D, Zone>();
    const missingOptional: string[] = [];
    const mark = (name: string, zone: Zone, optional: boolean): Object3D | null => {
      const node = root.getObjectByName(name) ?? null;
      if (node) zones.set(node, zone);
      else if (optional) missingOptional.push(name);
      return node;
    };
    mark('body', 'body', false);
    mark('canopy_glass', 'glass', true);
    mark('cockpit', 'cabin', true);
    mark('steering_wheel', 'cabin', true);
    const wheelNodes = WHEEL_IDS.map((id) => mark(`wheel_${id}`, 'wheel', false));
    for (const id of WHEEL_IDS) mark(`brake_${id}`, 'brake', true);

    const eye = root.getObjectByName('cockpit_camera');
    const eyeCar = new Vector3(-0.3, 0.95, -0.37);
    if (eye) eyeCar.setFromMatrixPosition(eye.matrixWorld).applyMatrix4(rootInverse);
    u.cabinEyeY.value = eyeCar.y;

    const seen: Record<string, string> = {};
    const unknown = new Set<string>();
    const tyres: { mesh: Mesh; wheel: number }[] = [];
    const rearLamps: Mesh[] = [];
    const screens: Mesh[] = [];
    const panes: Mesh[] = [];
    badgeMeshes = [];
    let meshes = 0;
    let triangles = 0;
    let shadowCasters = 0;
    let dedicatedIndicator = false;
    let dedicatedReverse = false;

    root.traverse((obj) => {
      const mesh = obj as Mesh;
      if (!mesh.isMesh) return;
      meshes++;
      const geometry = mesh.geometry;
      const position = geometry.getAttribute('position');
      if (!position) return;
      triangles += (geometry.index ? geometry.index.count : position.count) / 3;
      if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
      const { zone, frame } = zoneOf(mesh, root, zones);
      const toPart = new Matrix4().copy(frame.matrixWorld).invert().multiply(mesh.matrixWorld);
      mesh.userData[PART_MATRIX] = toPart;
      // which part of the car the mesh belongs to (damage-look.ts dents the body and the glass only)
      mesh.userData[CAR_PART_ZONE_KEY] = zone;

      let entry: LibraryEntry | null = null;
      let badgeMaterial = false;
      const swap = (authored: Material): Material => {
        const result = materialFor(authored, zone, mesh, seen, unknown);
        if (result.material !== authored && !produced(authored)) authored.dispose();
        entry = result.entry ?? entry;
        if (result.entry?.perAuthored || isBadgeName(authored.name)) badgeMaterial = true;
        return result.material;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const chosen = entry as LibraryEntry | null;

      let badgeNode = false;
      for (let o: Object3D | null = mesh; o !== null && o !== root; o = o.parent) if (isBadgeName(o.name)) badgeNode = true;
      const isBadge = badgeMaterial || badgeNode;
      if (isBadge) {
        badgeMeshes.push(mesh);
        mesh.visible = badgesVisible;
      }

      const seeThrough = list.some((m) => m.transparent);
      const casts = (zone === 'body' || zone === 'wheel') && !seeThrough && !isBadge && (chosen === null || chosen.castShadow);
      mesh.castShadow = casts;
      mesh.receiveShadow = !seeThrough;
      if (casts) shadowCasters++;
      mesh.renderOrder = seeThrough ? Math.max(chosen?.renderOrder ?? 0, 8) : 0;

      const libraryName = chosen?.name ?? null;
      if (libraryName === 'tyre' && zone === 'wheel') tyres.push({ mesh, wheel: wheelNodes.indexOf(frame) });
      else if (libraryName === 'glass') panes.push(mesh);
      else if (libraryName === 'light_rear') rearLamps.push(mesh);
      else if (libraryName === 'screen') screens.push(mesh);
      else if (libraryName === 'light_indicator') dedicatedIndicator = true;
      else if (libraryName === 'light_reverse') dedicatedReverse = true;
    });

    // --- the glasshouse: the box round every pane, in the car frame
    glassRoot = root;
    glassBox.makeEmpty();
    const paneBox = new Box3();
    for (const mesh of panes) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) glassBox.union(paneBox.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.userData[PART_MATRIX] as Matrix4));
    }

    // --- tyres: radius, bead radius, half width and mid z per wheel, in the wheel frame
    const tyreRadius = [0, 0, 0, 0];
    const v = new Vector3();
    const perWheel = new Map<number, { outer: number; bead: number; zMin: number; zMax: number }>();
    for (const { mesh, wheel } of tyres) {
      const position = mesh.geometry.getAttribute('position');
      const toPart = mesh.userData[PART_MATRIX] as Matrix4;
      const dims = perWheel.get(wheel) ?? { outer: 0, bead: Infinity, zMin: Infinity, zMax: -Infinity };
      for (let i = 0; i < position.count; i++) {
        v.fromBufferAttribute(position, i).applyMatrix4(toPart);
        const r = Math.hypot(v.x, v.y);
        if (r > dims.outer) dims.outer = r;
        if (r < dims.bead) dims.bead = r;
        if (v.z < dims.zMin) dims.zMin = v.z;
        if (v.z > dims.zMax) dims.zMax = v.z;
      }
      perWheel.set(wheel, dims);
    }
    for (const { mesh, wheel } of tyres) {
      const dims = perWheel.get(wheel);
      if (!dims || !(dims.outer > 0.05) || !(dims.bead < dims.outer)) continue;
      // a tyre mesh that is solid to the hub has no bead to find: assume a low-profile sidewall
      const bead = dims.bead > dims.outer * 0.45 ? dims.bead : dims.outer * 0.72;
      mesh.userData[PART_INFO] = new Vector4(dims.outer, bead, Math.max(0.02, (dims.zMax - dims.zMin) / 2), (dims.zMax + dims.zMin) / 2);
      if (wheel >= 0) tyreRadius[wheel] = dims.outer;
    }

    // --- rear lamps: where each lamp starts and ends across the car. A lamp in the middle with a
    // gap to the outer ones (a high-level brake light) is not part of that span.
    const BIN = 0.01;
    const occupied: boolean[] = [];
    for (const mesh of rearLamps) {
      const position = mesh.geometry.getAttribute('position');
      const toCar = mesh.userData[PART_MATRIX] as Matrix4;
      for (let i = 0; i < position.count; i++) {
        const z = Math.abs(v.fromBufferAttribute(position, i).applyMatrix4(toCar).z);
        if (Number.isFinite(z) && z < 4) occupied[Math.floor(z / BIN)] = true;
      }
    }
    const outerBin = occupied.length - 1;
    let innerBin = occupied.findIndex((hit) => hit === true);
    if (innerBin >= 0) {
      // walk outwards from the middle: a run that ends in the inner third, then 10 cm of nothing, is a centre lamp
      let runEnd = innerBin;
      while (runEnd + 1 <= outerBin && occupied[runEnd + 1] === true) runEnd++;
      let next = runEnd + 1;
      while (next <= outerBin && occupied[next] !== true) next++;
      if (next <= outerBin && runEnd < outerBin * 0.33 && next - runEnd > 0.1 / BIN) innerBin = next;
    }
    const inner = innerBin >= 0 ? innerBin * BIN : 0;
    const outerEnd = innerBin >= 0 ? (outerBin + 1) * BIN : 0;
    if (outerEnd - inner > 0.02) u.rearLamp.value.set(inner, outerEnd, 1 / (outerEnd - inner), 0);
    else u.rearLamp.value.set(0, 1, 1, 0);
    u.rearZones.value.z = dedicatedIndicator ? 0 : 1;
    u.rearZones.value.w = dedicatedReverse ? 0 : 1;

    // --- screens: a frame across each face; the one in front of the driver shows the instruments
    let live = false;
    if (screens.length > 0) live = layoutScreens(screens, eyeCar, display);
    u.displayLive.value = live && display.texture !== null ? 1 : 0;

    report = {
      materials: seen,
      unknown: [...unknown].sort(),
      meshes,
      triangles: Math.round(triangles),
      shadowCasters,
      badges: badgeMeshes.length,
      screens: screens.length,
      liveDisplay: u.displayLive.value === 1,
      missingOptional,
      tyreRadius,
    };
  };

  const materials: CarMaterials = {
    paint,
    carbon,
    trim,
    gold,
    wheelDark,
    glass,
    lens,
    interior,
    leather,
    tyre,
    disc,
    caliper,
    mirror,
    lightFront,
    lightRear,
    screen,
    brakeLevel: u.brakeLevel,
    emissiveScale: u.emissiveScale,
    byName,
    setPaintColor(color: ColorRepresentation): void {
      u.paintColor.value.set(color);
    },
    get paintColor(): string {
      return `#${hex.copy(u.paintColor.value).getHexString()}`;
    },
    setHeadlights(on: boolean): void {
      headlights = on;
      u.headlights.value = on ? 1 : 0;
    },
    get headlights(): boolean {
      return headlights;
    },
    setIndicators(mode: IndicatorMode, steady = false): void {
      indicators = mode;
      u.indicatorLeft.value = mode === 'left' || mode === 'hazard' ? 1 : 0;
      u.indicatorRight.value = mode === 'right' || mode === 'hazard' ? 1 : 0;
      u.indicatorSteady.value = steady ? 1 : 0;
    },
    get indicators(): IndicatorMode {
      return indicators;
    },
    setReverse(on: boolean): void {
      u.reverse.value = on ? 1 : 0;
    },
    setPower(on: boolean): void {
      u.power.value = on ? 1 : 0;
    },
    setBadgesVisible(visible: boolean): void {
      badgesVisible = visible;
      for (const mesh of badgeMeshes) mesh.visible = visible;
    },
    get badgesVisible(): boolean {
      return badgesVisible;
    },
    setWheelFinish(finish: WheelFinish): void {
      wheelFinish = finish;
      applyWheelFinish();
    },
    setCaliperColor(color: ColorRepresentation): void {
      caliperFixed = true;
      u.caliperColor.value.set(color);
    },
    setLeatherColor(color: ColorRepresentation): void {
      leatherFixed = true;
      u.leatherColor.value.set(color);
    },
    setSpeedUnit(unit: 'kmh' | 'mph'): void {
      speedUnit = unit;
      displayState.unit = unit === 'mph' ? 'mph' : 'km/h';
    },
    update(t: CarLookTelemetry): void {
      if (typeof t.brakeLight === 'number') u.brakeLevel.value = Math.min(1, Math.max(0, t.brakeLight));
      if (typeof t.reversing === 'boolean') u.reverse.value = t.reversing ? 1 : 0;
      if (u.displayLive.value !== 1) return;
      const kmh = Math.abs(t.speedKmh ?? (t.speedMps ?? 0) * 3.6);
      displayState.speed = speedUnit === 'mph' ? kmh * 0.621371 : kmh;
      const gear = t.gear ?? 0;
      displayState.gear = gear < 0 ? 'R' : gear === 0 ? 'N' : String(gear);
      const rev = t.rpmLimit01 ?? (t.rpm !== undefined && t.redlineRpm ? t.rpm / t.redlineRpm : 0);
      displayState.rev01 = Number.isFinite(rev) ? rev : 0;
      displayState.mode = t.driveMode ?? '';
      display.draw(displayState);
    },
    get report(): CarBindReport | null {
      return report;
    },
    dispose(): void {
      for (const entry of entries.values()) entry.material.dispose();
      for (const m of extras) m.dispose();
      extras.clear();
      cabinVariants.clear();
      converted.clear();
      badgeMeshes = [];
      glassRoot = null;
      display.dispose();
    },
  };
  INTERNALS.set(materials, { uniforms: u, entries, display, bind });
  return materials;
}

/**
 * Fits a frame to each screen mesh from its geometry alone: x to the viewer's right, y up, both
 * -1..1 across the face. The screen nearest the driver's line of sight shows the instruments; on a
 * wide panel they take the part in front of the driver. Returns whether any screen shows them.
 */
function layoutScreens(screens: readonly Mesh[], eyeCar: Vector3, display: InstrumentDisplay): boolean {
  const UP = new Vector3(0, 1, 0);
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const ab = new Vector3();
  const ac = new Vector3();
  let best: { mesh: Mesh; score: number; centre: Vector3; right: Vector3; halfW: number; halfH: number } | null = null;
  for (const mesh of screens) {
    const geometry = mesh.geometry;
    const position = geometry.getAttribute('position');
    const index = geometry.index;
    const toCar = mesh.userData[PART_MATRIX] as Matrix4;
    const count = index ? index.count : position.count;
    const normal = new Vector3();
    const centroid = new Vector3();
    let area = 0;
    for (let i = 0; i + 2 < count; i += 3) {
      a.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(toCar);
      b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1).applyMatrix4(toCar);
      c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2).applyMatrix4(toCar);
      const n = ab.subVectors(b, a).cross(ac.subVectors(c, a)); // length = 2 * area
      const w = n.length();
      normal.add(n);
      centroid.addScaledVector(a, w / 3).addScaledVector(b, w / 3).addScaledVector(c, w / 3);
      area += w;
    }
    if (!(area > 1e-9) || normal.length() < area * 0.2) continue; // nothing to show, or not a face
    centroid.multiplyScalar(1 / area);
    normal.normalize();
    const right = new Vector3().crossVectors(UP, normal);
    if (right.length() < 0.2) right.set(0, 0, 1);
    right.normalize();
    const up = new Vector3().crossVectors(normal, right).normalize();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < position.count; i++) {
      a.fromBufferAttribute(position, i).applyMatrix4(toCar).sub(centroid);
      const x = a.dot(right);
      const y = a.dot(up);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const halfW = Math.max(1e-4, (maxX - minX) / 2);
    const halfH = Math.max(1e-4, (maxY - minY) / 2);
    const centre = centroid.clone().addScaledVector(right, (maxX + minX) / 2).addScaledVector(up, (maxY + minY) / 2);
    // car frame -> screen frame, scaled so the face spans -1..1
    const toScreen = new Matrix4().set(
      right.x / halfW, right.y / halfW, right.z / halfW, -centre.dot(right) / halfW,
      up.x / halfH, up.y / halfH, up.z / halfH, -centre.dot(up) / halfH,
      normal.x, normal.y, normal.z, -centre.dot(normal),
      0, 0, 0, 1,
    );
    mesh.userData[PART_MATRIX] = toScreen.multiply(toCar);
    mesh.userData[PART_INFO] = new Vector4(0, halfW / halfH, 0, 1);
    // the instruments sit ahead of the driver, facing back at them: the closer to the line of sight the better
    const ahead = centre.x - eyeCar.x;
    const facing = -normal.x;
    if (ahead <= 0.05 || facing < 0.25) continue;
    const lateral = Math.max(0, Math.abs(centre.z - eyeCar.z) - halfW);
    const score = lateral + Math.abs(centre.y - eyeCar.y) * 0.25 + ahead * 0.05;
    if (best === null || score < best.score) best = { mesh, score, centre, right, halfW, halfH };
  }
  if (best === null) return false;
  // on a wide panel the instruments take a 2.5:1 window in front of the driver
  const windowHalf = Math.min(best.halfW, best.halfH * 2.5);
  const offset = Math.min(best.halfW - windowHalf, Math.max(-(best.halfW - windowHalf), (eyeCar.z - best.centre.z) * best.right.z));
  best.mesh.userData[PART_INFO] = new Vector4(1, best.halfW / best.halfH, offset / best.halfW, windowHalf / best.halfW);
  display.setAspect(windowHalf / best.halfH);
  return true;
}

/**
 * Swaps every authored material for the library's (by name), gives each mesh its part frame and
 * shadow flags, measures the tyres, lamps and screens, and collects the badge group.
 */
export function applyCarMaterials(root: Object3D, mats: CarMaterials): void {
  const internals = INTERNALS.get(mats);
  if (!internals) throw new Error('applyCarMaterials: these materials were not made by createCarMaterials()');
  internals.bind(root);
}

// =================================================================================================
// The model
// =================================================================================================

export interface CarModel {
  readonly root: Object3D;
  /** FL, FR, RL, RR */
  readonly wheels: readonly [Object3D, Object3D, Object3D, Object3D];
  /** caliper nodes (steer with the wheel, do not spin) or null */
  readonly brakes: readonly (Object3D | null)[];
  /** driver-eye anchor: local -Z looks forward (+X of the car), +Y up — copy it onto a camera */
  readonly cockpitAnchor: Object3D;
  readonly steeringWheel: Object3D | null;
  readonly materials: CarMaterials;
  readonly source: 'gltf' | 'proxy';
  dispose(): void;
}

/** A car file that does not follow the node contract. `missing` lists the required nodes it lacks. */
export class CarModelError extends Error {
  constructor(
    readonly label: string,
    readonly missing: readonly string[],
    found: readonly string[],
  ) {
    super(
      `${label} does not follow the car model contract: required node${missing.length === 1 ? '' : 's'} ` +
        `${missing.map((n) => `"${n}"`).join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing. ` +
        `Required: ${REQUIRED_NODES.join(', ')}. Nodes in the file: ${found.length > 0 ? found.join(', ') : '(none)'}.`,
    );
    this.name = 'CarModelError';
  }
}

/** Nodes every car file must have (the rest of the contract is optional). */
export const REQUIRED_NODES: readonly string[] = ['body', 'cockpit_camera', ...WHEEL_IDS.map((id) => `wheel_${id}`)];

/** Anchor looks forward: rotate -Z onto +X (a -90 degree turn about +Y). */
const ANCHOR_FORWARD = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2);

function namedNodes(root: Object3D, limit = 40): string[] {
  const names: string[] = [];
  root.traverse((o) => {
    if (o !== root && o.name && names.length < limit && !(o as Mesh).isMesh) names.push(o.name);
  });
  if (names.length === 0) {
    root.traverse((o) => {
      if (o !== root && o.name && names.length < limit) names.push(o.name);
    });
  }
  return names;
}

/**
 * Wrap a loaded scene graph (glb or proxy) as a CarModel. Throws a CarModelError that names every
 * missing required node; optional parts (glass, cockpit, steering wheel, calipers, badges) may be absent.
 */
export function bindCarModel(root: Object3D, mats: CarMaterials, source: 'gltf' | 'proxy', label = 'The car model'): CarModel {
  const missing = REQUIRED_NODES.filter((name) => !root.getObjectByName(name));
  if (missing.length > 0) throw new CarModelError(label, missing, namedNodes(root));
  applyCarMaterials(root, mats);
  const wheels = WHEEL_IDS.map((id) => root.getObjectByName(`wheel_${id}`) as Object3D) as unknown as [Object3D, Object3D, Object3D, Object3D];
  const brakes = WHEEL_IDS.map((id) => root.getObjectByName(`brake_${id}`) ?? null);
  const cockpitAnchor = root.getObjectByName('cockpit_camera') as Object3D;
  cockpitAnchor.quaternion.copy(ANCHOR_FORWARD);
  const steeringWheel = root.getObjectByName('steering_wheel') ?? null;
  root.name = 'strada_car_model';
  return {
    root,
    wheels,
    brakes,
    cockpitAnchor,
    steeringWheel,
    materials: mats,
    source,
    dispose(): void {
      root.removeFromParent();
      const textures = new Set<Texture>();
      root.traverse((obj) => {
        const mesh = obj as Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          const c = m as Material & ClassicLike;
          for (const t of [c.map, c.normalMap, c.roughnessMap, c.metalnessMap, c.aoMap, c.emissiveMap, c.alphaMap]) if (t) textures.add(t);
        }
      });
      for (const t of textures) t.dispose();
      mats.dispose();
    },
  };
}

/**
 * A light procedural stand-in with the same node names and frame as the glb. Used in Node tests
 * and anywhere a real asset is unavailable; never shipped as the hero car.
 */
export function buildProxyModel(mats: CarMaterials): Object3D {
  const root = new Group();
  const car = new Group();
  car.name = 'strada_car';
  root.add(car);
  const body = new Mesh(new BoxGeometry(4.6, 0.5, 1.95), mats.paint);
  body.name = 'body';
  body.position.set(0, 0.45, 0);
  car.add(body);
  const glass = new Mesh(new CapsuleGeometry(0.5, 1.4, 4, 12), mats.glass);
  glass.name = 'canopy_glass';
  glass.rotation.z = Math.PI / 2;
  glass.position.set(0.1, 0.78, 0);
  car.add(glass);
  const cockpit = new Group();
  cockpit.name = 'cockpit';
  car.add(cockpit);
  const yoke = new Mesh(new BoxGeometry(0.04, 0.16, 0.3), mats.interior);
  yoke.name = 'steering_wheel';
  yoke.position.set(0.07, 0.64, 0);
  cockpit.add(yoke);
  const eye = new Object3D();
  eye.name = 'cockpit_camera';
  eye.position.set(-0.3, 0.9, 0);
  car.add(eye);
  const wheelGeo = new CylinderGeometry(0.36, 0.36, 0.28, 24).rotateX(Math.PI / 2);
  const pos: Record<string, [number, number]> = { FL: [1.375, -0.85], FR: [1.375, 0.85], RL: [-1.375, -0.85], RR: [-1.375, 0.85] };
  for (const id of WHEEL_IDS) {
    const [x, z] = pos[id] ?? [0, 0];
    const w = new Mesh(wheelGeo, [mats.tyre, mats.gold, mats.gold]);
    w.name = `wheel_${id}`;
    w.position.set(x, 0.36, z);
    car.add(w);
  }
  return root;
}

export interface LoadCarModelOptions {
  assets?: AssetLoader;
  /** absolute or base-relative URL of the glb (default: BASE_URL + CAR_ASSET_PATH) */
  url?: string;
  /** skip loading and use the procedural stand-in */
  proxy?: boolean;
  /** paint colour, wheel finish and the other look options (see CarLookOptions) */
  look?: CarLookOptions;
}

function defaultUrl(): string {
  const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
  return `${base}${CAR_ASSET_PATH}`;
}

export async function loadCarModel(options: LoadCarModelOptions = {}): Promise<CarModel> {
  const mats = createCarMaterials(options.look);
  if (options.proxy) return bindCarModel(buildProxyModel(mats), mats, 'proxy', 'The stand-in car');
  let scene: Object3D | null = null;
  let label = `Car model "${CAR_ASSET_ID}"`;
  try {
    if (options.assets) {
      try {
        scene = (await options.assets.gltf(CAR_ASSET_ID)).scene;
      } catch {
        scene = null; // id not in the manifest: load the file directly below
      }
    }
    if (!scene) {
      const url = options.url ?? defaultUrl();
      label = `Car model "${url}"`;
      try {
        scene = (await new GLTFLoader().loadAsync(url)).scene;
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${label} could not be loaded: ${reason}`, { cause });
      }
    }
    return bindCarModel(scene, mats, 'gltf', label);
  } catch (error) {
    mats.dispose();
    throw error;
  }
}
