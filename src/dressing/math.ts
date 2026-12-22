/**
 * Small seeded random, hash and noise helpers for the roadside kit. Pure and deterministic
 * across runs and platforms (integer hashing only), so plans and meshes are reproducible from a
 * seed and unit-testable in Node.
 */

export const TAU = Math.PI * 2;

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
/** 0 → 1 → 0 bump across [a, b] with soft shoulders of width `w`. */
export const plateau = (a: number, b: number, w: number, x: number): number => smoothstep(a, a + w, x) * (1 - smoothstep(b - w, b, x));

/** mulberry32: a fast 32-bit seeded PRNG returning floats in [0, 1). */
export function createRng(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer hash of up to three ints and a seed → uint32. */
export function hashInt(x: number, y = 0, z = 0, seed = 0): number {
  let h = (Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x1b873593) ^ Math.imul(seed | 0, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Hash to [0, 1). */
export const hash01 = (x: number, y = 0, z = 0, seed = 0): number => hashInt(x, y, z, seed) / 4294967296;

const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);

/** 1D value noise in [0, 1], C2-continuous. */
export function noise1(x: number, seed = 0): number {
  const xi = Math.floor(x), xf = x - xi;
  return lerp(hash01(xi, 0, 0, seed), hash01(xi + 1, 0, 0, seed), fade(xf));
}

/** 2D value noise in [0, 1]. */
export function noise2(x: number, y: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  const u = fade(x - xi), v = fade(y - yi);
  const a = hash01(xi, yi, 0, seed), b = hash01(xi + 1, yi, 0, seed);
  const c = hash01(xi, yi + 1, 0, seed), d = hash01(xi + 1, yi + 1, 0, seed);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

/** 3D value noise in [0, 1]. */
export function noise3(x: number, y: number, z: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const u = fade(x - xi), v = fade(y - yi), w = fade(z - zi);
  const h = (i: number, j: number, k: number): number => hash01(xi + i, yi + j, zi + k, seed);
  const x00 = lerp(h(0, 0, 0), h(1, 0, 0), u), x10 = lerp(h(0, 1, 0), h(1, 1, 0), u);
  const x01 = lerp(h(0, 0, 1), h(1, 0, 1), u), x11 = lerp(h(0, 1, 1), h(1, 1, 1), u);
  return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w);
}

/** Fractal value noise in about [0, 1]. */
export function fbm2(x: number, y: number, seed = 0, octaves = 4, lacunarity = 2.03, gain = 0.5): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise2(x * f, y * f, seed + o * 1013);
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

export function fbm3(x: number, y: number, z: number, seed = 0, octaves = 4, lacunarity = 2.03, gain = 0.5): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3(x * f, y * f, z * f, seed + o * 1013);
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/** Ridged fractal noise in [0, 1]: sharp creases, good for fractured rock. */
export function ridged2(x: number, y: number, seed = 0, octaves = 3): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    const n = 1 - Math.abs(noise2(x * f, y * f, seed + o * 733) * 2 - 1);
    sum += amp * n * n;
    norm += amp;
    amp *= 0.5;
    f *= 2.07;
  }
  return sum / norm;
}

export interface Cell2 {
  /** distance to the nearest feature point */
  f1: number;
  /** distance to the second nearest */
  f2: number;
  /** stable id of the nearest cell, [0, 1) */
  id: number;
}

/** 2D cellular (Worley) noise with unit cells; `f2 - f1` is small along cell borders. */
export function worley2(x: number, y: number, seed = 0, out: Cell2 = { f1: 0, f2: 0, id: 0 }): Cell2 {
  const xi = Math.floor(x), yi = Math.floor(y);
  let f1 = Infinity, f2 = Infinity, id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j;
      const px = cx + hash01(cx, cy, 1, seed), py = cy + hash01(cx, cy, 2, seed);
      const d = Math.hypot(px - x, py - y);
      if (d < f1) { f2 = f1; f1 = d; id = hash01(cx, cy, 3, seed); }
      else if (d < f2) f2 = d;
    }
  }
  out.f1 = f1; out.f2 = f2; out.id = id;
  return out;
}

// ---------------------------------------------------------------- tiny vector helpers

export type V3 = [number, number, number];

export const v3 = (x = 0, y = 0, z = 0): V3 => [x, y, z];
export const add3 = (a: Readonly<V3>, b: Readonly<V3>): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a: Readonly<V3>, b: Readonly<V3>): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (a: Readonly<V3>, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const madd3 = (a: Readonly<V3>, b: Readonly<V3>, s: number): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot3 = (a: Readonly<V3>, b: Readonly<V3>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: Readonly<V3>, b: Readonly<V3>): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len3 = (a: Readonly<V3>): number => Math.hypot(a[0], a[1], a[2]);
export const norm3 = (a: Readonly<V3>): V3 => {
  const l = len3(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const lerp3 = (a: Readonly<V3>, b: Readonly<V3>, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/** Rotates `v` about unit `axis` by `angle` radians (Rodrigues). */
export function rotateAbout(v: Readonly<V3>, axis: Readonly<V3>, angle: number): V3 {
  const c = Math.cos(angle), s = Math.sin(angle);
  const d = dot3(axis, v);
  const cr = cross3(axis, v);
  return [
    v[0] * c + cr[0] * s + axis[0] * d * (1 - c),
    v[1] * c + cr[1] * s + axis[1] * d * (1 - c),
    v[2] * c + cr[2] * s + axis[2] * d * (1 - c),
  ];
}
