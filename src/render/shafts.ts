/**
 * Sun shafts.
 *
 * Primary (`godrays`): a shadow-map raymarch of the camera ray through the dedicated, low-resolution
 * shaft light (lighting.ts) whose shadow camera follows the focus. Every step asks "is this point
 * of air sunlit?" (one hardware depth-compare tap), so light only accumulates where it passes
 * between canopy holes and around trunks. Details:
 * - the shadow transform is affine (orthographic), so the ray's endpoints are transformed once and
 *   interpolated — no matrix work per step;
 * - steps are jittered per pixel and per frame (interleaved gradient noise + golden-ratio frame
 *   offset) and the result is composited BEFORE TRAA, so the temporal filter integrates the jitter;
 * - in-scattered light is attenuated by the haze's extinction on its way to the camera;
 * - samples are taken in uniform control flow (no texture compare inside a branch).
 * A bilateral blur cleans the reduced-resolution result, then `shaftComposite` upsamples it
 * depth-aware (the edge search of three's `depthAwareBlend`) and ADDS sunlight with a
 * forward-scattering Henyey–Greenstein phase, so shafts are strongest looking into the sun.
 * (`depthAwareBlend` itself lerps towards a constant colour, which darkens the bright sky and
 * canopy behind the shafts and cannot apply a per-pixel phase.)
 *
 * three's `godrays()` (GodraysNode) was the first choice; with this directional shaft light in r188
 * it accumulated optical depth without any canopy occlusion (the shadow map itself was verified by
 * lighting the scene with it), so this purpose-built raymarch replaced it — see the lane report.
 *
 * Fallback (`radial`): a screen-space radial blur of a sun mask (sky pixels near the sun) towards
 * the sun's screen position — cheap, works anywhere, used on the low tier.
 */
import { type Camera, type DepthTexture, type DirectionalLight, HalfFloatType, type Node, type TextureNode, type UniformNode, Vector3 } from 'three/webgpu';
import {
  abs,
  array,
  dot,
  exp,
  float,
  Fn,
  fract,
  frameId,
  getViewPosition,
  If,
  int,
  interleavedGradientNoise,
  length,
  Loop,
  luminance,
  max,
  min,
  mix,
  normalize,
  perspectiveDepthToViewZ,
  reference,
  rtt,
  screenCoordinate,
  smoothstep,
  step,
  texture,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  viewZToOrthographicDepth,
} from 'three/tsl';
import { bilateralBlur } from 'three/addons/tsl/display/BilateralBlurNode.js';
import { radialBlur } from 'three/addons/tsl/display/radialBlur.js';
import type { ShaftSettings } from '../config/quality';
import type { SunUniforms } from './lighting';
import { phaseHG } from './fog';
import { ReducedPassNode } from './reduced-pass';

/** Tunables shared by both techniques (uniforms, so the sandbox can adjust them live). */
export interface ShaftUniforms {
  /** overall brightness of the in-scattered light */
  readonly strength: UniformNode<'float'>;
  /** scattering coefficient of the sunlit air, 1/m */
  readonly scattering: UniformNode<'float'>;
  /** forward-scattering anisotropy (0 = isotropic, 0.9 = tight glow around the sun) */
  readonly anisotropy: UniformNode<'float'>;
  /** share of isotropic scattering mixed in so shafts stay visible from the side */
  readonly isotropicMix: UniformNode<'float'>;
  /** diagnostics: > 0 shows the shaft optical depth × this value instead of the image */
  readonly debugView: UniformNode<'float'>;
}

/**
 * @param strength 1 for a daytime sun. At dusk the sun is a fraction of the sky, and shafts that
 *                 follow it physically would not show: a scene under a photographed sky passes
 *                 a larger value and gets the warm glow between the trunks.
 */
export function createShaftUniforms(strength = 1): ShaftUniforms {
  return {
    strength: uniform(strength),
    scattering: uniform(0.0011),
    anisotropy: uniform(0.72),
    isotropicMix: uniform(0.1),
    debugView: uniform(0),
  };
}

export interface RaymarchedShafts {
  /** blurred optical depth of sunlit air along each pixel's ray (r), reduced resolution */
  readonly amount: TextureNode;
  /** syncs the camera position and the bound shadow texture (call once per frame, before rendering) */
  update(): void;
  dispose(): void;
}

const GOLDEN = 0.61803398875;

/**
 * Raymarches the shaft light's shadow map from the camera to the visible surface (at most
 * 0.8 × `settings.extent` metres) at `settings.resolutionScale`, then bilateral-blurs the result.
 * `extinction` (1/m) attenuates light scattered far from the camera.
 */
export function createShaftRaymarch(
  depth: TextureNode,
  camera: Camera,
  shaftLight: DirectionalLight,
  settings: ShaftSettings,
  shaft: ShaftUniforms,
  extinction: Node<'float'>,
): RaymarchedShafts {
  const shadow = shaftLight.shadow;
  const depthTexture = shadow.map?.depthTexture ?? null;
  if (depthTexture === null) throw new Error('shafts: the shaft light has no shadow map yet');
  const shadowDepth = texture(depthTexture as DepthTexture);
  const shadowMatrix = uniform(shadow.matrix);
  const projectionInverse = uniform(camera.projectionMatrixInverse);
  const cameraWorld = uniform(camera.matrixWorld);
  const cameraPosition = uniform(new Vector3());
  const maxDistance = uniform(settings.extent * 0.8);
  const steps = Math.max(4, Math.round(settings.steps));

  const march = Fn(() => {
    const uvNode = uv();
    const sceneDepth = depth.sample(uvNode).r;
    const viewPosition = getViewPosition(uvNode, sceneDepth, projectionInverse);
    const surface = cameraWorld.mul(vec4(viewPosition, 1)).xyz;
    const toSurface = surface.sub(cameraPosition);
    const rayLength = min(length(toSurface), maxDistance);
    const end = cameraPosition.add(normalize(toSurface).mul(rayLength));
    // orthographic shadow transform: affine, so interpolate the transformed endpoints
    const s0 = shadowMatrix.mul(vec4(cameraPosition, 1)).xyz;
    const s1 = shadowMatrix.mul(vec4(end, 1)).xyz;
    const jitter = fract(interleavedGradientNoise(screenCoordinate.xy).add(float(frameId).mul(GOLDEN)));
    const lit = float(0).toVar();
    Loop(steps, ({ i }: { i: Node<'int'> }) => {
      const t = float(i).add(jitter).div(steps);
      const p = mix(s0, s1, t);
      const coord = vec3(p.x, p.y.oneMinus(), p.z);
      // 1 inside the shadow frustum, 0 outside (no branch around the compare sample)
      const inside = step(0, coord.x).mul(step(coord.x, 1)).mul(step(0, coord.y)).mul(step(coord.y, 1)).mul(step(coord.z, 1));
      const sunlit = shadowDepth.sample(coord.xy).compare(coord.z).r;
      // light scattered at distance d reaches the camera attenuated by the haze
      lit.addAssign(sunlit.mul(inside).mul(exp(extinction.negate().mul(t.mul(rayLength)))));
    });
    const optical = lit.mul(rayLength.div(steps)).mul(shaft.scattering);
    return vec4(optical, optical, optical, 1);
  })();

  const rawPass = new ReducedPassNode(march as unknown as Node, [depth], settings.resolutionScale, 'Sun shafts / Raymarch');
  const raw = rawPass.getTextureNode();
  const blurred = settings.blurSigma > 0 ? bilateralBlur(raw as unknown as Node<'vec4'>, float(1), settings.blurSigma, 0.35) : null;
  const amount = blurred !== null ? blurred.getTextureNode() : raw;

  return {
    amount,
    update(): void {
      cameraPosition.value.setFromMatrixPosition(camera.matrixWorld);
      // three re-creates the shadow map when shadow settings change: keep the binding current
      const current = shaftLight.shadow.map?.depthTexture ?? null;
      if (current !== null && shadowDepth.value !== current) shadowDepth.value = current;
    },
    dispose(): void {
      rawPass.dispose();
      blurred?.dispose();
    },
  };
}

/** Per-pixel world-space view direction for post-processing quads (uses the scene camera's matrices). */
function makeViewDirection(camera: Camera): (uvNode: Node<'vec2'>) => Node<'vec3'> {
  const projectionInverse = uniform(camera.projectionMatrixInverse);
  const worldMatrix = uniform(camera.matrixWorld);
  return (uvNode) => {
    const viewPosition = getViewPosition(uvNode, float(1), projectionInverse);
    return normalize(worldMatrix.mul(vec4(viewPosition, 0)).xyz);
  };
}

const POISSON = [
  [0.493393, 0.394269],
  [0.798547, 0.885922],
  [0.259143, 0.650754],
  [0.605322, 0.023588],
  [-0.574681, 0.137452],
  [-0.430397, -0.638423],
  [-0.849487, -0.366258],
  [0.170621, -0.569941],
] as const;

export interface ShaftScatter {
  /** sunlight scattered towards the camera along the pixel's ray: add it to the scene colour */
  light(uvNode: Node<'vec2'>): Node<'vec3'>;
  /** the optical depth behind it (diagnostics) */
  optical(uvNode: Node<'vec2'>): Node<'float'>;
}

/**
 * The shaft in-scattering to add to the scene colour. The reduced-resolution shaft texture is
 * sampled away from depth edges (three's depthAwareBlend edge search) to avoid halos around trunks.
 */
export function shaftScatter(amount: TextureNode, depth: TextureNode, camera: Camera, sun: SunUniforms, shaft: ShaftUniforms, edgeTaps: 0 | 4 | 8 = 8): ShaftScatter {
  const viewDirection = makeViewDirection(camera);
  const cameraNear = reference('near', 'float', camera);
  const cameraFar = reference('far', 'float', camera);

  const opticalAt = (uvNode: Node<'vec2'>): Node<'float'> => {
    // the glow is soft: without the edge search it only halos a little around near trunks
    if (edgeTaps === 0) return amount.sample(uvNode).r as unknown as Node<'float'>;
    return Fn(() => {
      const centerViewZ = perspectiveDepthToViewZ(depth.sample(uvNode).r, cameraNear, cameraFar);
      const centerDepth = viewZToOrthographicDepth(centerViewZ, cameraNear, cameraFar).toVar();
      const resolution = vec2(textureSize(depth) as unknown as Node<'ivec2'>);
      const pixel = vec2(1).div(resolution);
      const radius = float(2);

      const pushDir = vec2(0).toVar();
      const count = float(0).toVar();
      // four taps: one from each side of the disc
      const taps = edgeTaps === 4 ? [POISSON[0], POISSON[4], POISSON[5], POISSON[7]] : POISSON;
      const disk = array(taps.map(([x, y]) => vec2(x, y)));
      Loop(edgeTaps, ({ i }: { i: Node<'int'> }) => {
        const offset = disk.element(i).mul(radius);
        const sampleViewZ = perspectiveDepthToViewZ(depth.sample(uvNode.add(offset.mul(pixel))).r, cameraNear, cameraFar);
        const sampleDepth = viewZToOrthographicDepth(sampleViewZ, cameraNear, cameraFar);
        If(abs(sampleDepth.sub(centerDepth)).lessThan(centerDepth.mul(0.05)), () => {
          pushDir.addAssign(offset);
          count.addAssign(1);
        });
      });
      const avg = pushDir.div(max(count, 1));
      const len = avg.length();
      const sampleUv = len.greaterThan(1e-4).select(uvNode.add(avg.div(len).mul(2).mul(pixel)), uvNode);
      return amount.sample(sampleUv).r;
    })() as unknown as Node<'float'>;
  };

  return {
    optical: opticalAt,
    light(uvNode: Node<'vec2'>): Node<'vec3'> {
      const cosTheta = dot(viewDirection(uvNode), sun.direction);
      const phase = mix(phaseHG(cosTheta, shaft.anisotropy), float(1 / (4 * Math.PI)), shaft.isotropicMix);
      return sun.radiance.mul(phase.mul(opticalAt(uvNode)).mul(shaft.strength)) as unknown as Node<'vec3'>;
    },
  };
}

export interface RadialShafts {
  /** light to add to the scene colour */
  readonly light: Node<'vec4'>;
  dispose(): void;
}

/**
 * Screen-space fallback: sky pixels around the sun, radially blurred towards it.
 * `depth` must be the depth of the same pass as `sceneColor`.
 */
export function createRadialShafts(
  sceneColor: TextureNode,
  depth: TextureNode,
  sun: SunUniforms,
  shaft: ShaftUniforms,
  settings: ShaftSettings,
): RadialShafts {
  const mask = Fn(() => {
    const uvNode = uv();
    const isSky = smoothstep(0.9995, 1.0, depth.sample(uvNode).r);
    const size = vec2(textureSize(depth) as unknown as Node<'ivec2'>);
    const aspect = size.x.div(size.y);
    const delta = uvNode.sub(sun.screenUv).mul(vec2(aspect, 1));
    const glow = exp(dot(delta, delta).mul(-9));
    const brightness = min(luminance(sceneColor.sample(uvNode).rgb), 3);
    return vec4(vec3(isSky.mul(glow).mul(brightness)), 1);
  })();
  const maskTexture = rtt(mask, null, null, { type: HalfFloatType, resolutionScale: settings.resolutionScale });
  const blurred = radialBlur(maskTexture, {
    center: sun.screenUv,
    weight: float(0.9),
    decay: float(0.965),
    count: int(settings.steps),
    exposure: float(2.2),
  });
  // rays fade with screen distance from the sun, as crepuscular rays do
  const falloff = Fn(() => {
    const size = vec2(textureSize(depth) as unknown as Node<'ivec2'>);
    const delta = uv().sub(sun.screenUv).mul(vec2(size.x.div(size.y), 1));
    return exp(dot(delta, delta).mul(-2.5));
  })();
  const tint = sun.radiance.mul(shaft.strength).mul(sun.screenVisibility).mul(0.008);
  const light = vec4((blurred as Node<'vec4'>).r.mul(falloff).mul(tint), 0) as unknown as Node<'vec4'>;
  return {
    light,
    dispose(): void {
      maskTexture.dispose();
    },
  };
}
