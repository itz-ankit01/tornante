/**
 * Shared TSL helpers for the roadside kit's node materials (WebGPU and WebGL2 backends).
 *
 * Geometry contract (three-geometry.ts): `uv`, `uv1` and `aData` (vec4) are always present.
 * Packed PBR maps (scripts/dressing/fetch-textures.mjs):
 *   nor: RG = OpenGL normal XY (Z rebuilt), B = roughness      aoh: R = ambient occlusion, G = height
 */
import type { Node, Texture } from 'three/webgpu';
import { abs, attribute, cameraViewMatrix, dot, float, max, normalWorldGeometry, pow, sqrt, texture, vec3, vec4 } from 'three/tsl';
import { grungeTexture } from './grunge';

export type F = Node<'float'>;
export type V2 = Node<'vec2'>;
export type V3 = Node<'vec3'>;
export type V4 = Node<'vec4'>;

/** Per-vertex material inputs (meaning documented by each material). */
export const aData = (): V4 => attribute<'vec4'>('aData', 'vec4');
export const uv1 = (): V2 => attribute<'vec2'>('uv1', 'vec2');

export interface PbrMaps {
  diff: Texture;
  /** RG = normal XY, B = roughness */
  nor: Texture;
  /** R = AO, G = height; optional */
  aoh?: Texture;
  /** metres covered by one repeat */
  tile: number;
}

/** The shared grunge texture at a UV: r blotches, g streaks along v, b cell ids, a grain. */
export const grunge = (uv: V2): V4 => texture(grungeTexture(), uv);

/** Tangent-space normal from packed RG (0..1). */
export function unpackRG(rg: V2, strength = 1): V3 {
  const xy = rg.mul(2).sub(1).mul(strength);
  return vec3(xy, sqrt(max(float(1).sub(dot(xy, xy)), 0.0001)));
}

export const saturate = (x: F): F => x.clamp(0, 1);
export const luminance = (c: V3): F => dot(c, vec3(0.2126, 0.7152, 0.0722));

/** A world-space normal as the view-space `normalNode` the node materials expect. */
export function worldNormalToView(n: V3): V3 {
  return cameraViewMatrix.mul(vec4(n, 0)).xyz.normalize();
}

export interface SurfaceSample {
  color: V3;
  /** world-space shading normal */
  normal: V3;
  roughness: F;
  ao: F;
  height: F;
}

/**
 * Triplanar PBR sampling with "whiteout" normal blending (Golus): three projections of the
 * packed maps along the world axes, weighted by the geometric normal. `sharp` tightens the blend.
 */
export function triplanar(maps: PbrMaps, position: V3, normalStrength = 1, sharp = 4, shift: readonly [number, number, number] = [0, 0, 0]): SurfaceSample {
  const n = normalWorldGeometry;
  const s = 1 / maps.tile;
  const p = position.add(vec3(shift[0], shift[1], shift[2])).mul(s);
  const w0 = pow(abs(n), vec3(sharp, sharp, sharp));
  const w = w0.div(w0.x.add(w0.y).add(w0.z));
  const uvX = p.zy, uvY = p.xz, uvZ = p.xy;

  const cX = texture(maps.diff, uvX), cY = texture(maps.diff, uvY), cZ = texture(maps.diff, uvZ);
  const color = cX.rgb.mul(w.x).add(cY.rgb.mul(w.y)).add(cZ.rgb.mul(w.z));

  const nX = texture(maps.nor, uvX), nY = texture(maps.nor, uvY), nZ = texture(maps.nor, uvZ);
  const tX = unpackRG(nX.xy, normalStrength), tY = unpackRG(nY.xy, normalStrength), tZ = unpackRG(nZ.xy, normalStrength);
  // whiteout: add the surface normal in each projection's tangent frame, keep its sign on the axis
  const wX = vec3(tX.xy.add(n.zy), abs(tX.z).mul(n.x));
  const wY = vec3(tY.xy.add(n.xz), abs(tY.z).mul(n.y));
  const wZ = vec3(tZ.xy.add(n.xy), abs(tZ.z).mul(n.z));
  const normal = wX.zyx.mul(w.x).add(wY.xzy.mul(w.y)).add(wZ.xyz.mul(w.z)).normalize();
  const roughness = nX.z.mul(w.x).add(nY.z.mul(w.y)).add(nZ.z.mul(w.z));

  let ao: F = float(1), height: F = float(0.5);
  if (maps.aoh) {
    const aX = texture(maps.aoh, uvX), aY = texture(maps.aoh, uvY), aZ = texture(maps.aoh, uvZ);
    const a = aX.xy.mul(w.x).add(aY.xy.mul(w.y)).add(aZ.xy.mul(w.z));
    ao = a.x;
    height = a.y;
  }
  return { color, normal, roughness, ao, height };
}

