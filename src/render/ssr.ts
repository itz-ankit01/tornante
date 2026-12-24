/**
 * Screen-space reflections for smooth surfaces: puddles, the lake, wet asphalt, clear coat.
 *
 * One mirror ray per pixel, traced at reduced resolution through the depth of the scene pass
 * (three r188 `traceLinear`: uniform steps on screen, bisection of a crossing, a thickness test
 * against the ray), on the pixels whose `surface` roughness is low enough; everything else
 * leaves the trace early. Two sources:
 *
 *  - near field: the ray hits geometry on screen within `maxDistance` (the car over the wet road,
 *    the kerb and the rock face beside a puddle);
 *  - far field: the ray leaves without a hit, and the screen shows what lies in its direction at
 *    a distance (the sky dome, the peaks, the far shore). That pixel is taken as the reflection:
 *    exact at infinity, which is where a mirror ray that hit nothing nearby ends.
 *
 * The result (radiance × confidence, confidence) is composited by `reflectionComposite`: where
 * the confidence is 1 the reflection REPLACES the environment reflection the material added
 * itself; where it is 0 (off screen, facing the camera) the material's environment reflection
 * stays, so the fallback is the sky dome's own light. A rougher surface reads the result from a
 * coarser mip level: wind-ruffled water and damp asphalt get a soft reflection instead of a
 * mirror image broken up by their normal maps. Rays are jittered per pixel and frame and the
 * composite happens before temporal anti-aliasing, which integrates the jitter.
 */
import { type Node, type PerspectiveCamera, type Texture, type TextureNode, type UniformNode, Vector2 } from 'three/webgpu';
import {
  cross,
  distance,
  dot,
  exp2,
  float,
  Fn,
  fract,
  frameId,
  getViewPosition,
  If,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  length,
  luminance,
  max,
  min,
  mix,
  normalize,
  pmremTexture,
  pow,
  projectionDepth,
  reference,
  reflect,
  screenCoordinate,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { traceLinear } from 'three/addons/tsl/utils/traceLinear.js';
import type { ReflectionSettings } from '../config/quality';
import type { SurfaceBuffer } from './gbuffer';
import { ReducedPassNode } from './reduced-pass';
import { openWaterReflectance } from './surface-hints';
import { getScreenPositionAndDepth, type LooseNode } from './tsl-extras';

const GOLDEN = 0.61803398875;

export interface ReflectionUniforms {
  /** overall strength of the screen-space part (0 = environment only) */
  readonly strength: UniformNode<'float'>;
  /** metres a near-field ray travels */
  readonly maxDistance: UniformNode<'float'>;
  /** metres behind a surface that still count as that surface */
  readonly thickness: UniformNode<'float'>;
  /** reflected radiance is clamped to this luminance (keeps single hot pixels from sparkling) */
  readonly maxLuminance: UniformNode<'float'>;
  /** mip levels of blur per unit of roughness */
  readonly blur: UniformNode<'float'>;
  /** > 0 shows the reflection buffer instead of the image (diagnostics) */
  readonly debugView: UniformNode<'float'>;
}

export interface Reflections {
  /** rgb: reflected radiance × confidence, a: confidence; reduced resolution, with mip levels */
  readonly texture: TextureNode;
  readonly uniforms: ReflectionUniforms;
  readonly maxRoughness: number;
  dispose(): void;
}

export interface ReflectionInputs {
  /** lit colour of the scene pass */
  readonly color: TextureNode;
  readonly depth: TextureNode;
  readonly surface: SurfaceBuffer;
  readonly camera: PerspectiveCamera;
  readonly settings: ReflectionSettings;
}

/** 0 at the screen border, 1 a little inside it. */
function edgeFade(uvNode: LooseNode): LooseNode {
  const toEdge = min(min(uvNode.x, float(1).sub(uvNode.x)), min(uvNode.y, float(1).sub(uvNode.y)));
  return smoothstep(0, 0.07, toEdge);
}

export function createReflections(inputs: ReflectionInputs): Reflections {
  const { color, depth, surface, camera, settings } = inputs;
  const uniforms: ReflectionUniforms = {
    strength: uniform(1),
    maxDistance: uniform(settings.maxDistance),
    thickness: uniform(0.12),
    maxLuminance: uniform(24),
    blur: uniform(13),
    debugView: uniform(0),
  };
  const projection = uniform(camera.projectionMatrix);
  const projectionInverse = uniform(camera.projectionMatrixInverse);
  const near = reference('near', 'float', camera);
  const far = reference('far', 'float', camera);
  /** view-space size of one traced pixel at unit distance */
  const pixelAngle = uniform(0.001);
  const resolution = uniform(new Vector2(1, 1));
  const steps = Math.max(4, Math.round(settings.steps));
  const maxRoughness = settings.maxRoughness;

  const trace = Fn(() => {
    const uvNode = uv();
    const raw = depth.sample(uvNode).r.toVar();
    const rough = surface.roughnessAt(uvNode as unknown as Node<'vec2'>).toVar();
    const result = vec4(0).toVar();

    If(isBackgroundDepth(raw).not().and(rough.lessThan(surface.maxRoughnessAt(uvNode as unknown as Node<'vec2'>, maxRoughness))), () => {
      const d = projectionDepth(raw, near, far).toVar();
      const position = getViewPosition(uvNode, d, projectionInverse).toVar();
      const normal = surface.normalAt(uvNode as unknown as Node<'vec2'>).toVar();
      const incident = normalize(position).toVar();
      const ray = reflect(incident, normal).normalize().toVar();
      // a ray that returns towards the camera leaves the screen's knowledge
      const facing = smoothstep(0.3, -0.02, ray.z).toVar();

      If(facing.greaterThan(0.001), () => {
        const endView = position.add(ray.mul(uniforms.maxDistance)).toVar();
        If(endView.z.greaterThan(near.negate()), () => {
          const t = near.negate().sub(position.z).div(ray.z);
          endView.assign(position.add(ray.mul(t)));
        });
        // the ray in uv and projected depth, where it is a straight line, cut at the screen border
        const origin = vec3(uvNode, d).toVar();
        const rayEnd = getScreenPositionAndDepth(endView, projection).toVar();
        const extent = rayEnd.xy.sub(uvNode).toVar();
        const exitT = vec2(
          extent.x.greaterThanEqual(0).select(float(1).sub(uvNode.x), uvNode.x),
          extent.y.greaterThanEqual(0).select(float(1).sub(uvNode.y), uvNode.y),
        ).div(max(extent.abs(), 1e-9));
        const end = mix(origin, rayEnd, min(min(exitT.x, exitT.y), 1)).toVar();
        // a mirror shows every miss, so standing water gets twice the steps of a damp surface;
        // and no ray gets more steps than it has pixels
        const pixels = end.xy.sub(uvNode).mul(resolution).abs();
        const wanted = float(steps).mul(mix(float(2), float(1), smoothstep(0.04, 0.18, rough)));
        const stepCount = int(min(wanted, max(pixels.x, pixels.y).add(1))).toVar();
        const jitter = fract(interleavedGradientNoise(screenCoordinate.xy).add(float(frameId).mul(GOLDEN))).toVar();

        const rayPointAt = (s: LooseNode): LooseNode => getViewPosition(mix(origin.xy, end.xy, s), mix(origin.z, end.z, s), projectionInverse);
        const surfaceAt = (uvS: LooseNode, rawS: LooseNode): { viewPosition: LooseNode; background: LooseNode } => {
          const dS = projectionDepth(rawS, near, far);
          return { viewPosition: getViewPosition(uvS, dS, projectionInverse), background: isBackgroundDepth(dS) };
        };
        const awayFromRay = (point: LooseNode): LooseNode => cross(point.sub(position), point.sub(endView)).length().div(max(distance(endView, position), 1e-4));

        const hit = traceLinear(depth, origin, end, {
          steps: stepCount,
          parameter: (index: LooseNode) => index.add(jitter).div(float(stepCount)),
          near,
          far,
          refine: settings.refineSteps > 0,
          acceptHit: (uvS: LooseNode, s: LooseNode, rawS: LooseNode, lastS?: LooseNode) => {
            const at = surfaceAt(uvS, rawS);
            const footprint = at.viewPosition.z.negate().mul(pixelAngle).mul(3);
            const tight = max(footprint, uniforms.thickness);
            const tolerance = lastS !== undefined ? max(tight, distance(rayPointAt(lastS), rayPointAt(s))) : tight;
            return at.background
              .not()
              .and(awayFromRay(at.viewPosition).lessThanEqual(tolerance))
              .and(dot(ray, surface.normalAt(uvS)).lessThan(0));
          },
          refineHit: (uvS: LooseNode) => dot(ray, surface.normalAt(uvS)).lessThan(0),
        }) as { hit: LooseNode; uv: LooseNode; depth: LooseNode };

        If(hit.hit, () => {
          // no fade towards the end of the ray: what lies beyond it is the far field's
          result.assign(vec4(color.sample(hit.uv).rgb, edgeFade(hit.uv).mul(facing)));
        }).Else(() => {
          // far field: the screen pixel that lies in the ray's direction at infinity
          const clip = projection.mul(vec4(ray, 0)).toVar();
          If(clip.w.greaterThan(1e-4), () => {
            const ndc = clip.xy.div(clip.w);
            const uvFar = vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(0.5).add(0.5).oneMinus()).toVar();
            If(uvFar.greaterThan(vec2(0)).all().and(uvFar.lessThan(vec2(1)).all()), () => {
              const rawFar = depth.sample(uvFar).r;
              const atFar = surfaceAt(uvFar, rawFar);
              const distant = length(atFar.viewPosition).greaterThan(max(float(20), length(position).mul(2.5)));
              If(atFar.background.or(distant), () => {
                result.assign(vec4(color.sample(uvFar).rgb, edgeFade(uvFar).mul(facing)));
              });
            });
          });
        });
      });
    });

    const lum = max(luminance(result.rgb), 1e-4);
    const clamped = result.rgb.mul(min(uniforms.maxLuminance.div(lum), 1));
    // premultiplied, so that the mip levels average hits and misses correctly
    return vec4(max(clamped, 0).mul(result.a), result.a);
  })();

  const pass = new ReducedPassNode(trace as unknown as Node, [depth, color], settings.resolutionScale, 'Reflections / Trace', true);
  pass.onSize = (width, height) => {
    resolution.value.set(width, height);
    pixelAngle.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, height);
  };

  return {
    texture: pass.getTextureNode(),
    uniforms,
    maxRoughness,
    dispose(): void {
      pass.dispose();
    },
  };
}

export interface ReflectionCompositeInputs {
  readonly reflections: Reflections;
  readonly depth: TextureNode;
  readonly surface: SurfaceBuffer;
  readonly camera: PerspectiveCamera;
  /** scene.environment (PMREM) */
  readonly environment: Texture;
}

export interface ReflectionComposite {
  /** light to add to the scene colour at a uv: reflectance · (reflection − environment) · confidence */
  delta(uvNode: Node<'vec2'>): Node<'vec3'>;
  /** the traced buffer at a uv, for the diagnostic view: radiance × confidence */
  traced(uvNode: Node<'vec2'>): Node<'vec3'>;
  /** rebinds the environment after it was replaced */
  setEnvironment(texture: Texture): void;
}

/** Reflectance at normal incidence of a dielectric surface (water, a wet film, clear coat). */
const F0 = 0.04;

/**
 * The share of the environment a surface of this roughness reflects towards the viewer at this
 * angle: Karis' analytic fit of the split-sum terms (F0 · A + B), the same quantity three's
 * materials read from their DFG table. Using Schlick's Fresnel here instead would promise a
 * rough surface a mirror's reflection at grazing angles and take too much environment away.
 */
function environmentReflectance(rough: LooseNode, cosTheta: LooseNode): LooseNode {
  const r = vec4(-1, -0.0275, -0.572, 0.022).mul(rough).add(vec4(1, 0.0425, 1.04, -0.04));
  const a004 = min(r.x.mul(r.x), exp2(cosTheta.mul(-9.28))).mul(r.x).add(r.y);
  const ab = vec2(-1.04, 1.04).mul(a004).add(r.zw);
  return ab.x.mul(F0).add(ab.y);
}

export function reflectionComposite(inputs: ReflectionCompositeInputs): ReflectionComposite {
  const { reflections, depth, surface, camera } = inputs;
  const projectionInverse = uniform(camera.projectionMatrixInverse);
  const cameraWorld = uniform(camera.matrixWorld);
  const near = reference('near', 'float', camera);
  const far = reference('far', 'float', camera);
  let environmentTexture = inputs.environment;
  /** the PMREM lookup of the composite, once built */
  let environmentNode: { value: Texture } | null = null;

  return {
    delta(uvNode: Node<'vec2'>): Node<'vec3'> {
      return Fn(() => {
        const rough = surface.roughnessAt(uvNode).toVar();
        const limit = surface.maxRoughnessAt(uvNode, reflections.maxRoughness).toVar();
        const out = vec3(0).toVar();
        If(rough.lessThan(limit), () => {
          // a rougher surface reads a blurrier reflection; a mirror reads at least the first mip
          // level, which averages the per-frame jitter of neighbouring rays (in motion the temporal
          // filter drops a reflection's history, and the jitter showed as speckle on the car)
          const traced = reflections.texture.sample(uvNode).level(max(rough.mul(reflections.uniforms.blur), 1)).toVar();
          If(traced.a.greaterThan(0.002), () => {
            const d = projectionDepth(depth.sample(uvNode).r, near, far);
            const position = getViewPosition(uvNode, d, projectionInverse);
            const normal = surface.normalAt(uvNode).toVar();
            const incident = normalize(position).toVar();
            const cosTheta = max(dot(incident.negate(), normal), 0);
            // the lookup the material made: the mirror direction, pulled towards the normal with roughness
            const mirror = reflect(incident, normal);
            const lobe = normalize(mix(mirror, normal, pow(rough, 4)));
            // sampled with an explicit direction and roughness, like the materials' own environment lookup
            const environment = pmremTexture(environmentTexture, normalize(cameraWorld.mul(vec4(lobe, 0)).xyz), rough);
            environmentNode = environment as unknown as { value: Texture };
            const reflectance = environmentReflectance(rough, cosTheta);
            // rougher surfaces hand over to their environment reflection
            const gloss = float(1).sub(smoothstep(limit.mul(0.55), limit, rough));
            // (the share the material itself added: open water gives back less of the sky with distance)
            const share = mix(float(1), openWaterReflectance(length(position) as LooseNode), surface.openWaterAt(uvNode));
            const weight = reflectance.mul(share).mul(gloss).mul(reflections.uniforms.strength);
            out.assign(traced.rgb.sub((environment as LooseNode).mul(traced.a)).mul(weight));
          });
        });
        return out;
      })() as unknown as Node<'vec3'>;
    },
    traced(uvNode: Node<'vec2'>): Node<'vec3'> {
      return reflections.texture.sample(uvNode).rgb as unknown as Node<'vec3'>;
    },
    setEnvironment(texture: Texture): void {
      environmentTexture = texture;
      if (environmentNode !== null) environmentNode.value = texture;
    },
  };
}
