/**
 * Node materials for the beech forest (TSL; WebGPU and WebGL2):
 *  - bark: opaque standard material (keeps early depth rejection), Bark005 with per-tree UV
 *    offsets, a trunk tint from SceneData and per-vertex moss;
 *  - leaves: a cheap alpha-tested Lambert material (foliage overdraw dominates the forest's cost):
 *    one spray-atlas fetch, recolouring to the scene's canopy palette, crown-volume normals and
 *    sun translucency;
 *  - both share TSL wind (main bend ∝ height², branch sway, leaf flutter) and a per-instance
 *    screen-door LOD cross-fade;
 *  - the instanced impostor-card material reading baked ImpostorAtlas views.
 */
import { Color, DoubleSide, FrontSide, MeshBasicNodeMaterial, MeshLambertNodeMaterial, MeshStandardNodeMaterial, Vector3, type DataTexture, type InstancedBufferAttribute, type NodeBuilder, type Texture } from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, cameraViewMatrix, cos, dot, float, fract, instancedBufferAttribute, interleavedGradientNoise, luminance, positionPrevious, normalLocal,
  mix, normalize, normalView, normalMap, positionGeometry, positionLocal, positionWorld, pow, screenCoordinate, select, sin, smoothstep,
  texture, time, uniform, uv, vec2, vec3, vec4, max, faceDirection, atan, floor, dFdx, dFdy,
} from 'three/tsl';
import type { F, V3, V4 } from '../materials/tsl-utils';
import { packNormal, unpackRG } from '../materials/tsl-utils';

/** Shared, per-frame forest uniforms (sun from the scene's light, wind). */
export class ForestUniforms {
  readonly sunDirection = uniform(new Vector3(0.3, 0.6, 0.7).normalize());
  /** sun colour × intensity, linear */
  readonly sunRadiance = uniform(new Color(1, 0.95, 0.85).multiplyScalar(3));
  /** sky and ground ambient irradiance for the cheap impostor lighting (linear) */
  readonly ambientSky = uniform(new Color(0.42, 0.48, 0.42));
  readonly ambientGround = uniform(new Color(0.16, 0.13, 0.08));
  /** fraction of direct sun reaching far crowns (they are not shadowed) */
  readonly impostorSun = uniform(0.5);
  /** LOD distances (m): LOD0 → LOD1 done by lod0, LOD1 → impostor done by lod1, over `band` */
  readonly lod0 = uniform(42);
  readonly lod1 = uniform(125);
  readonly band = uniform(10);
  readonly windDirection = uniform(new Vector3(0.82, 0, 0.57));
  readonly windStrength = uniform(0.35);
  /**
   * Position of the view camera that LOD fades are measured from (set by Forest.update()).
   * Integration fix: shadow passes (CSM cascades, the shaft light) render with the light's
   * camera, so `cameraPosition` there is ~100 m toward the sun and the near trees would collapse
   * out of every shadow map while far impostors filled it. Using the view position in every pass
   * makes each tree cast the shadow of the LOD the player actually sees.
   */
  readonly viewPosition = uniform(new Vector3());
}

export interface ForestLook {
  canopyColors: readonly string[];
  trunkColor: string;
  /** spray atlas mean colour, linear */
  sprayMean: readonly [number, number, number];
}

/** Leaf albedo scale: the palette is the perceived colour; real leaves reflect less and transmit. */
const LEAF_ALBEDO = 0.6;

const linearColor = (hex: string): Color => new Color(hex); // Color() converts sRGB hex to linear working space

/**
 * Per-frame LOD state of an instance at LOD distance `d` (see forest.ts lodDistance), computed in
 * the vertex stage: 1 drawn alone, p fading in, p - 1 fading out, -2 hidden (collapsed).
 */
export function lodState(u: ForestUniforms, level: 0 | 1 | 2, d: F, cutoff: F): F {
  const B = u.band as unknown as F, L0 = u.lod0 as unknown as F, L1 = u.lod1 as unknown as F;
  const fadeIn = (start: F): F => d.sub(start).div(B);
  const hidden = float(-2);
  if (level === 0) return select(d.lessThan(L0.sub(B)), float(1), select(d.lessThan(L0), fadeIn(L0.sub(B)).sub(1), hidden)) as unknown as F;
  if (level === 1) {
    return select(d.lessThan(L0.sub(B)), hidden,
      select(d.lessThan(L0), fadeIn(L0.sub(B)),
        select(d.lessThan(L1.sub(B)), float(1),
          select(d.lessThan(L1), fadeIn(L1.sub(B)).sub(1), hidden)))) as unknown as F;
  }
  return select(d.lessThan(L1.sub(B)), hidden,
    select(d.lessThan(L1), fadeIn(L1.sub(B)),
      select(d.lessThan(cutoff.sub(B)), float(1),
        select(d.lessThan(cutoff), fadeIn(cutoff.sub(B)).sub(1), hidden)))) as unknown as F;
}

/** The shaders' version of forest.ts lodDistance(), from the view camera in every pass. */
function lodDistanceNode(u: ForestUniforms, base: V3): F {
  const dvec = base.add(vec3(0, 12, 0)).sub(u.viewPosition as unknown as V3);
  return dvec.x.mul(dvec.x).add(dvec.y.mul(dvec.y).mul(0.25)).add(dvec.z.mul(dvec.z)).sqrt();
}

/** Screen-door cross-fade like `lodDither()`, driven per instance (state = p | p-1 | 1). */
export function instanceDither(state: F): ReturnType<typeof select> {
  const noise = interleavedGradientNoise(screenCoordinate.xy);
  return select(state.greaterThanEqual(0), noise.lessThan(state), noise.greaterThanEqual(state.add(1)));
}

/**
 * Final local position; also the previous-frame position for motion vectors. Instances are
 * re-bucketed between frames (an index is not the same tree twice), so per-instance previous
 * matrices would be wrong: static trees move only with the camera.
 */
function withStablePrevious(position: V3, yaw?: F): V3 {
  return Fn((builder: NodeBuilder) => {
    const p = position.toVar();
    // rotate the shading normal with the instance (what InstancedMesh does with its matrix)
    if (yaw) normalLocal.assign(yawToWorld(normalLocal, yaw));
    if ((builder as unknown as { needsPreviousData?: () => boolean }).needsPreviousData?.() === true) positionPrevious.assign(p);
    return p;
  })() as unknown as V3;
}

/** Rotates a tree-local direction by the instance yaw into world space. */
function yawToWorld(v: V3, yaw: F): V3 {
  const c = cos(yaw), s = sin(yaw);
  return vec3(v.x.mul(c).add(v.z.mul(s)), v.y, v.x.mul(s).negate().add(v.z.mul(c)));
}

function canopyTint(colors: readonly string[], a: F, b: F): V3 {
  const c = colors.map(linearColor);
  const pick = (i: number): V3 => vec3(c[i % c.length]!.r, c[i % c.length]!.g, c[i % c.length]!.b);
  // bilinear blend of the four main colours, occasional copper (the fifth)
  const base = mix(mix(pick(0), pick(1), a), mix(pick(2), pick(3), a), b);
  return mix(base, pick(4), smoothstep(0.9, 0.97, fract(a.mul(7.31).add(b.mul(3.17)))).mul(0.85));
}

/** Translucent glow of a leaf lit from behind by the sun, seen by the camera. */
function leafTransmission(u: ForestUniforms, albedo: V3, crownN: V3, exposure: F): V3 {
  // thin beech leaves transmit a good share of the light: a diffuse part whenever the crown side
  // faces the sun, plus a forward-scattering peak looking toward the sun (the photo's glow)
  const viewDir = normalize(positionWorld.sub(cameraPosition));
  const towardSun = pow(max(dot(viewDir, u.sunDirection), 0), 4);
  const sunSide = smoothstep(-0.4, 0.6, dot(crownN, u.sunDirection));
  const amount = towardSun.mul(0.85).add(0.22).mul(sunSide.mul(0.75).add(0.25)).mul(exposure.mul(0.6).add(0.4));
  return albedo.mul(u.sunRadiance).mul(amount).mul(1 / Math.PI);
}

export interface TreeMaterialOptions {
  /** instanced draw (wind, per-instance tint and fade); false for impostor baking */
  instanced: boolean;
  /** variant height in local units, for wind weights */
  height: number;
  /** per-instance attributes (required when instanced): (x, y, z, scale) and (tint, phase, impostor cut-off, yaw) */
  instancePos?: InstancedBufferAttribute;
  instanceData?: InstancedBufferAttribute;
  /** LOD level of these instances (0 or 1) */
  level?: 0 | 1;
}

export interface TreeMaps {
  barkDiff: Texture;
  barkNao: Texture;
  spray: DataTexture;
}

export interface TreeMaterials {
  bark: MeshStandardNodeMaterial;
  leaf: MeshLambertNodeMaterial;
}

export function createTreeMaterials(maps: TreeMaps, look: ForestLook, u: ForestUniforms, opts: TreeMaterialOptions): TreeMaterials {
  const treeA = attribute<'vec4'>('treeA', 'vec4');
  const treeB = attribute<'vec4'>('treeB', 'vec4');
  const instanced = opts.instanced && opts.instancePos && opts.instanceData;
  const inst: V4 = instanced ? instancedBufferAttribute(opts.instanceData!) as unknown as V4 : vec4(0.5, 0.3, 1, 0);
  const ipos: V4 = instanced ? instancedBufferAttribute(opts.instancePos!) as unknown as V4 : vec4(0, 0, 0, 1);
  const instTint = inst.x, instPhase = inst.y, instYaw = inst.w;
  const state = instanced ? lodState(u, opts.level ?? 0, lodDistanceNode(u, ipos.xyz), inst.z) : float(1);
  const instFade = state.toVarying('vLodState') as unknown as F;

  // ---------------- instance transform (yaw, uniform scale, translation) + wind
  let position: V3 | null = null;
  if (instanced) {
    const t = time;
    const h = positionGeometry.y.div(opts.height).clamp(0, 1.2);
    const phase = instPhase.mul(6.283);
    const gust = sin(t.mul(0.31).add(phase.mul(0.5))).mul(0.5).add(0.5);
    const bend = h.mul(h).mul(sin(t.mul(0.62).add(phase)).mul(0.6).add(sin(t.mul(1.37).add(phase.mul(1.7))).mul(0.4)).add(gust.mul(0.6)));
    const branch = treeA.y.mul(sin(t.mul(2.1).add(treeA.w.mul(6.283)).add(phase)).mul(0.07));
    const flutter = treeA.z.mul(sin(t.mul(7.3).add(positionGeometry.x.add(positionGeometry.z).mul(3.1)).add(treeA.w.mul(12.0))).mul(0.028));
    const offset = u.windDirection.mul(bend.mul(0.42).add(branch)).mul(u.windStrength).add(vec3(0, flutter.add(branch.mul(0.3)).mul(u.windStrength), 0));
    const world = ipos.xyz.add(yawToWorld(positionLocal, instYaw).mul(ipos.w)).add(offset.mul(ipos.w));
    // hidden instances collapse to a point: no rasterisation cost
    position = withStablePrevious(select(state.lessThan(-1.5), ipos.xyz, world) as unknown as V3, instYaw);
  }

  // ---------------- bark
  const bark = new MeshStandardNodeMaterial({ roughness: 0.86, metalness: 0, side: FrontSide });
  bark.name = opts.instanced ? 'forest/bark' : 'forest/bark-bake';
  const barkUv = uv().add(vec2(instTint.mul(7.31), instTint.mul(13.7)));
  const barkTex = texture(maps.barkDiff, barkUv).rgb;
  const barkNao = texture(maps.barkNao, barkUv);
  const trunk = linearColor(look.trunkColor);
  // Bark005's mean is ~0.17 linear: scale toward the scene's trunk colour, darker mossy patches
  const barkTint = vec3(trunk.r, trunk.g, trunk.b).div(0.17);
  const moss = treeB.x;
  bark.colorNode = mix(barkTex.mul(barkTint), vec3(0.075, 0.1, 0.035), moss.mul(0.6)).mul(barkNao.z.mul(0.5).add(0.5)).mul(instTint.mul(0.25).add(0.85));
  bark.normalNode = normalMap(packNormal(unpackRG(barkNao.xy)), float(1));
  bark.roughnessNode = mix(float(0.82), float(0.95), moss);
  if (position) bark.positionNode = position;
  if (instanced) bark.maskNode = instanceDither(instFade);

  // ---------------- leaves
  const leaf = new MeshLambertNodeMaterial({ side: DoubleSide });
  leaf.name = opts.instanced ? 'forest/leaves' : 'forest/leaves-bake';
  const spray = texture(maps.spray, uv());
  const mean = vec3(...look.sprayMean);
  const detail = luminance(spray.rgb).div(luminance(mean)).clamp(0.4, 1.5);
  const cardSeed = treeB.w;
  const tint = canopyTint(look.canopyColors, instanced ? instTint : float(0.5), cardSeed);
  const exposure = treeB.w.mul(0.7).add(0.3).clamp(0, 1);
  const leafColor = tint.mul(detail).mul(exposure.mul(0.3).add(0.8)).mul(LEAF_ALBEDO);
  leaf.colorNode = leafColor;
  leaf.opacityNode = spray.a;
  leaf.alphaTest = 0.5;
  const crownWorld = normalize(yawToWorld(treeB.xyz, instYaw));
  const crownView = normalize(cameraViewMatrix.mul(vec4(crownWorld, 0)).xyz);
  leaf.normalNode = normalize(mix(normalView.mul(faceDirection), crownView, 0.62));
  leaf.emissiveNode = leafTransmission(u, leafColor.div(LEAF_ALBEDO), crownWorld, exposure);
  if (position) leaf.positionNode = position;
  if (instanced) leaf.maskNode = instanceDither(instFade);

  return { bark, leaf };
}

export interface ImpostorBindings {
  albedo: { value: Texture };
  normal: { value: Texture };
  center: { value: Vector3 };
  halfWidth: { value: number };
  halfHeight: { value: number };
}

/**
 * Camera-facing cards for far trees. Geometry: card vertices with `uv` = card-space corner (0..1);
 * the tree's base position and scale come from `instPos`, tint/fade/yaw from `instData`.
 */
export function createImpostorMaterial(placeholder: Texture, azimuths: number, u: ForestUniforms, instancePos: InstancedBufferAttribute, instanceData: InstancedBufferAttribute): { material: MeshBasicNodeMaterial; bindings: ImpostorBindings } {
  // unlit material with cheap hand-rolled lighting: impostors cover a lot of pixels near the
  // horizon, so they skip the full light loop, IBL and shadow lookups
  const mat = new MeshBasicNodeMaterial({ side: DoubleSide });
  mat.name = 'forest/impostor';
  const inst = instancedBufferAttribute(instanceData) as unknown as V4;
  const ipos = instancedBufferAttribute(instancePos) as unknown as V4;
  const scale = ipos.w;
  const albedoMap = texture(placeholder);
  const normalMapTex = texture(placeholder);
  const centerU = uniform(new Vector3(0, 12, 0));
  const halfWidthU = uniform(6);
  const halfHeightU = uniform(14);
  const bindings: ImpostorBindings = { albedo: albedoMap, normal: normalMapTex, center: centerU, halfWidth: halfWidthU, halfHeight: halfHeightU };
  const corner = uv();
  const centre = ipos.xyz.add((centerU as unknown as V3).mul(scale));
  const toCam = cameraPosition.sub(centre);
  const flat = max(vec2(toCam.x, toCam.z).length(), 1e-4);
  const right = vec3(toCam.z, 0, toCam.x.negate()).div(flat);
  const x = corner.x.mul(2).sub(1);
  const y = corner.y.mul(2).sub(1);
  const hw = halfWidthU as unknown as F, hh = halfHeightU as unknown as F;
  const state = lodState(u, 2, lodDistanceNode(u, ipos.xyz), inst.z);
  const card = centre.add(right.mul(x.mul(hw).mul(scale))).add(vec3(0, y.mul(hh).mul(scale), 0));
  mat.positionNode = withStablePrevious(select(state.lessThan(-1.5), ipos.xyz, card) as unknown as V3);
  const fade = state.toVarying('vLodState') as unknown as F;

  // view selection in the tree's local frame (ImpostorAtlas: view i at azimuth i / n · 2π, atan2(x, z))
  const yaw = inst.w;
  const c = cos(yaw), s = sin(yaw);
  const lx = toCam.x.mul(c).sub(toCam.z.mul(s));
  const lz = toCam.x.mul(s).add(toCam.z.mul(c));
  const turn = atan(lx, lz).div(Math.PI * 2).mul(azimuths).add(azimuths).toVarying('vImpTurn');
  const view = floor(turn).mod(azimuths);
  const blend = fract(turn);
  // atlas views are stored from the top (render-target convention, as ImpostorAtlas samples them)
  const tileUv = vec2(corner.x, float(1).sub(corner.y));
  const uvA = vec2(view.add(tileUv.x), tileUv.y).div(vec2(azimuths, 1));
  const uvB = vec2(view.add(1).mod(azimuths).add(tileUv.x), tileUv.y).div(vec2(azimuths, 1));
  // dithered choice between the two nearest views keeps the silhouette crisp
  const pickB = interleavedGradientNoise(screenCoordinate.xy).lessThan(blend);
  const uvPick = select(pickB, uvB, uvA);
  // explicit gradients: the dithered view choice would otherwise blow up the mip selection
  const gx = dFdx(uvA), gy = dFdy(uvA);
  const albedo = albedoMap.sample(uvPick).grad(gx, gy) as unknown as V4;
  const nObj = (normalMapTex.sample(uvPick).grad(gx, gy) as unknown as V4).xyz.mul(2).sub(1);
  const nWorld = normalize(yawToWorld(nObj, yaw));
  const brightness = inst.x.mul(0.2).add(0.9);
  const base = albedo.rgb.mul(brightness);
  const ambient = mix(u.ambientGround as unknown as V3, u.ambientSky as unknown as V3, nWorld.y.mul(0.5).add(0.5));
  const direct = (u.sunRadiance as unknown as V3).mul(max(dot(nWorld, u.sunDirection), 0).mul(u.impostorSun).div(Math.PI));
  const glow = leafTransmission(u, base.div(LEAF_ALBEDO), nWorld, float(0.8)).mul(u.impostorSun);
  mat.colorNode = base.mul(ambient.add(direct)).add(glow);
  mat.opacityNode = albedo.a;
  mat.alphaTest = 0.5;
  mat.maskNode = instanceDither(fade);
  return { material: mat, bindings };
}
