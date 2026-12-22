/**
 * Shared TSL helpers for the world's node materials (WebGPU and WebGL2 backends).
 */
import type { Node, Texture } from 'three/webgpu';
import { cos, dot, float, mix, sin, smoothstep, sqrt, texture, vec2, vec3, max } from 'three/tsl';
import { noiseTexture } from './noise-texture';

export type F = Node<'float'>;
export type V2 = Node<'vec2'>;
export type V3 = Node<'vec3'>;
export type V4 = Node<'vec4'>;

/** Rotates a 2D vector by `angle` radians. */
export function rotate2(v: V2, angle: F): V2 {
  const c = cos(angle), s = sin(angle);
  return vec2(v.x.mul(c).sub(v.y.mul(s)), v.x.mul(s).add(v.y.mul(c)));
}

/** Tangent-space normal from a packed RG (0..1) normal: z rebuilt from x, y. */
export function unpackRG(rg: V2): V3 {
  const xy = rg.mul(2).sub(1);
  return vec3(xy, sqrt(max(float(1).sub(dot(xy, xy)), 0)));
}

/** Packs a tangent-space normal back to 0..1 for `normalMap()`. */
export const packNormal = (n: V3): V3 => n.mul(0.5).add(0.5);

/** Gradient noise in [0, 1] with unit-sized features (one fetch of the shared noise texture). */
export function noise01(p: V2): F {
  return texture(noiseTexture(), p.div(8)).r;
}

/** Fractal noise in roughly [0, 1] (3 octaves, unit base features; one texture fetch). */
export function fbm01(p: V2): F {
  return texture(noiseTexture(), p.div(4)).g;
}


/** Anti-aliased step: 1 where `x` < `edge` with a pixel-wide ramp of width `aa`. */
export function aaBelow(x: F, edge: F | number, aa: F): F {
  const e: F = typeof edge === 'number' ? float(edge) : edge;
  return float(1).sub(smoothstep(e.sub(aa), e.add(aa), x));
}

/**
 * Two-sample anti-tiling: the texture at `uv` blended with a rotated, offset sample using a
 * low-frequency noise mask, so repeats are hard to spot. Returns the blended colour and the blend
 * weight (to blend matching maps identically).
 */
export function antiTileWeight(uvWorld: V2, scale: number): F {
  return smoothstep(0.35, 0.65, noise01(uvWorld.mul(scale)));
}

export function sampleAntiTiled(map: Texture, uv: V2, w: F, angle = 1.9, offset: [number, number] = [0.37, 0.71]): V4 {
  const a = texture(map, uv);
  const b = texture(map, rotate2(uv, float(angle)).add(vec2(offset[0], offset[1])));
  return mix(a, b, w);
}

/** Samples a packed normal-map (RG = normal) with the same anti-tiling as `sampleAntiTiled`,
 * rotating the second sample's normal back into the surface frame. Returns (normal, blue channel). */
export function sampleNormalAntiTiled(map: Texture, uv: V2, w: F, angle = 1.9, offset: [number, number] = [0.37, 0.71]): { n: V3; b: F } {
  const a = texture(map, uv);
  const b = texture(map, rotate2(uv, float(angle)).add(vec2(offset[0], offset[1])));
  const na = unpackRG(a.xy);
  const nbRaw = unpackRG(b.xy);
  // the second sample was taken in a frame rotated by `angle`: rotate its xy back
  const nb = vec3(rotate2(nbRaw.xy, float(-angle)), nbRaw.z);
  return { n: mix(na, nb, w).normalize(), b: mix(a.z, b.z, w) };
}



