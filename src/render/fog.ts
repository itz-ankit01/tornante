/**
 * Haze: exponential height fog (closed-form integral along the view ray, so it thickens near the
 * ground and thins with height) combined with a range fog that hides the draw distance. The fog
 * colour is the in-scattered light: ambient sky light tinted by SceneData.fog.color plus
 * forward-scattered sunlight (Henyey–Greenstein), which makes the haze glow towards the sun.
 *
 * The same haze is laid over a photographed sky dome (`skyHaze`): looking out through the layer
 * at a low angle the optical depth is long, so the dome fades into the fog colour at the horizon
 * and distant geometry and sky meet in one tone.
 */
import { type Node, type UniformNode, Color } from 'three/webgpu';
import {
  abs,
  cameraPosition,
  dot,
  exp,
  float,
  fog,
  Fn,
  length,
  max,
  normalize,
  positionWorld,
  pow,
  select,
  smoothstep,
  uniform,
} from 'three/tsl';
import type { SceneData } from '../app/types';
import type { SunUniforms } from './lighting';
import { linearColorFromHex } from './lighting';

/** display-referred fog colour → pre-exposed radiance (relative to the ambient sky radiance) */
const FOG_AMBIENT_GAIN = 1.0;
/** fraction of the air that is sunlit, times its single-scattering albedo (shafts add the detail) */
const FOG_SUN_SCATTER = 0.035;
/** forward-scattering anisotropy of the haze */
const FOG_ANISOTROPY = 0.62;

export interface FogUniforms {
  readonly density: UniformNode<'float'>;
  readonly falloff: UniformNode<'float'>;
  readonly baseHeight: UniformNode<'float'>;
  readonly rangeNear: UniformNode<'float'>;
  readonly rangeFar: UniformNode<'float'>;
  readonly ambient: UniformNode<'color'>;
  /** share of the forward-scattered sun in the fog colour */
  readonly sunScatter: UniformNode<'float'>;
  /** strength of the haze over the sky dome relative to the haze over geometry */
  readonly skyHaze: UniformNode<'float'>;
}

export interface FogRig {
  readonly node: Node;
  readonly uniforms: FogUniforms;
  /** the fog colour seen along a world-space view direction */
  colorAlong(viewDirection: Node<'vec3'>): Node<'vec3'>;
  /** how much of the sky along a world-space view direction is replaced by the fog colour (0..1) */
  skyHaze(viewDirection: Node<'vec3'>): Node<'float'>;
  /** hide the world edge at this distance (metres); `Infinity` turns the range fog off */
  setDrawDistance(metres: number): void;
}

/** Henyey–Greenstein phase in TSL (1/sr). */
const phaseHGFn = Fn(([cosTheta, g]: [Node<'float'>, Node<'float'>]) => {
  const g2 = g.mul(g);
  const denom = max(float(1).add(g2).sub(g.mul(cosTheta).mul(2)), 1e-4);
  return float(1).sub(g2).div(pow(denom, 1.5).mul(4 * Math.PI));
});

export function phaseHG(cosTheta: Node, g: Node): Node<'float'> {
  return phaseHGFn(cosTheta as Node<'float'>, g as Node<'float'>) as unknown as Node<'float'>;
}

/**
 * @param ambientIrradiance pre-exposed irradiance of the sky on an upward surface (what the
 *                          image-based lighting delivers), which also lights the haze
 */
export function createFog(sceneData: SceneData, sun: SunUniforms, ambientIrradiance: number): FogRig {
  const ambientLevel = (Math.max(0, ambientIrradiance) * FOG_AMBIENT_GAIN) / Math.PI;
  const ambientColor = linearColorFromHex(sceneData.fog.color, '#b9c49a').multiplyScalar(ambientLevel);

  const uniforms: FogUniforms = {
    density: uniform(Math.max(0, sceneData.fog.density)),
    falloff: uniform(Math.max(0, sceneData.fog.heightFalloff)),
    baseHeight: uniform(sceneData.fog.baseHeight),
    rangeNear: uniform(250),
    rangeFar: uniform(700),
    ambient: uniform(new Color().copy(ambientColor)),
    sunScatter: uniform(FOG_SUN_SCATTER),
    skyHaze: uniform(0.5),
  };

  const densityAtCamera = (): Node<'float'> =>
    uniforms.density.mul(exp(uniforms.falloff.negate().mul(cameraPosition.y.sub(uniforms.baseHeight)))) as unknown as Node<'float'>;

  const factor = Fn(() => {
    const toFragment = positionWorld.sub(cameraPosition);
    const distance = length(toFragment);
    const kdy = uniforms.falloff.mul(toFragment.y);
    const safeKdy = select(abs(kdy).lessThan(1e-4), float(1e-4), kdy);
    const shape = select(abs(kdy).lessThan(1e-4), float(1).sub(kdy.mul(0.5)), float(1).sub(exp(safeKdy.negate())).div(safeKdy));
    const opticalDepth = max(densityAtCamera().mul(distance).mul(shape), 0);
    const height = float(1).sub(exp(opticalDepth.negate()));
    const range = smoothstep(uniforms.rangeNear, uniforms.rangeFar, distance);
    return float(1).sub(float(1).sub(height).mul(float(1).sub(range)));
  });

  const colorAlong = (viewDirection: Node<'vec3'>): Node<'vec3'> => {
    const cosTheta = dot(viewDirection, sun.direction);
    const sunScatter = sun.radiance.mul(phaseHG(cosTheta, float(FOG_ANISOTROPY)).mul(uniforms.sunScatter));
    return (uniforms.ambient as unknown as Node<'vec3'>).add(sunScatter) as unknown as Node<'vec3'>;
  };

  const skyHaze = (viewDirection: Node<'vec3'>): Node<'float'> => {
    // optical depth to infinity through the layer: ρ(camera) / (k · sin(elevation)); a layer
    // without falloff has no top, so it is given a nominal scale height of 400 m
    const scaleHeight = float(1).div(max(uniforms.falloff, 1 / 400));
    const sinElevation = max(viewDirection.y, 0.012);
    const opticalDepth = densityAtCamera().mul(scaleHeight).div(sinElevation).mul(uniforms.skyHaze);
    const above = float(1).sub(exp(opticalDepth.negate()));
    // below the horizon there is only haze
    return max(above, smoothstep(0.004, -0.03, viewDirection.y)) as unknown as Node<'float'>;
  };

  const color = Fn(() => colorAlong(normalize(positionWorld.sub(cameraPosition)) as unknown as Node<'vec3'>));
  const node = fog(color(), factor()) as unknown as Node;

  return {
    node,
    uniforms,
    colorAlong,
    skyHaze,
    setDrawDistance(metres: number): void {
      if (!Number.isFinite(metres)) {
        uniforms.rangeNear.value = 1e7;
        uniforms.rangeFar.value = 2e7;
        return;
      }
      uniforms.rangeFar.value = Math.max(50, metres);
      uniforms.rangeNear.value = Math.max(20, metres * 0.4);
    },
  };
}
