/**
 * A small tileable noise texture shared by the world's materials: per-pixel Perlin noise (many
 * calls per fragment on the forest floor) costs far more than one filtered texture fetch.
 *
 *   R: gradient noise, 8 cells per tile      G: fBm, 3 octaves from 4 cells per tile
 *   B: gradient noise, 16 cells per tile     A: fBm, 3 octaves from 8 cells per tile
 */
import { DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, RGBAFormat, UnsignedByteType } from 'three/webgpu';
import { hash2 } from '../noise';

export const NOISE_SIZE = 256;

/** Periodic gradient noise in about [-1, 1] with `period` cells across the unit square. */
export function periodicNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period, y = v * period;
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const g = (ix: number, iy: number, dx: number, dy: number): number => {
    const a = hash2(((ix % period) + period) % period, ((iy % period) + period) % period, seed) * Math.PI * 2;
    return Math.cos(a) * dx + Math.sin(a) * dy;
  };
  const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
  const n00 = g(xi, yi, xf, yf), n10 = g(xi + 1, yi, xf - 1, yf), n01 = g(xi, yi + 1, xf, yf - 1), n11 = g(xi + 1, yi + 1, xf - 1, yf - 1);
  const uu = fade(xf), vv = fade(yf);
  return ((n00 + uu * (n10 - n00)) * (1 - vv) + (n01 + uu * (n11 - n01)) * vv) * 1.4142;
}

/** RGBA8 noise channels (row 0 = v 0), tileable. Pure, for tests. */
export function noiseChannels(size = NOISE_SIZE, seed = 1234): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const to8 = (n: number): number => Math.max(0, Math.min(255, Math.round((n * 0.5 + 0.5) * 255)));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      const fbm = (base: number, s: number): number => (periodicNoise(u, v, base, s) * 0.57 + periodicNoise(u, v, base * 2, s + 1) * 0.29 + periodicNoise(u, v, base * 4, s + 2) * 0.14);
      const o = (y * size + x) * 4;
      data[o] = to8(periodicNoise(u, v, 8, seed));
      data[o + 1] = to8(fbm(4, seed + 10) * 1.25);
      data[o + 2] = to8(periodicNoise(u, v, 16, seed + 20));
      data[o + 3] = to8(fbm(8, seed + 30) * 1.25);
    }
  }
  return data;
}

let shared: DataTexture | null = null;

export function noiseTexture(): DataTexture {
  if (shared) return shared;
  const tex = new DataTexture(noiseChannels(), NOISE_SIZE, NOISE_SIZE, RGBAFormat, UnsignedByteType);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = NoColorSpace;
  tex.name = 'world/noise';
  tex.needsUpdate = true;
  shared = tex;
  return tex;
}
