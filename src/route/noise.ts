/**
 * Fast seeded noise for the lake route's landform and placement (pure, deterministic).
 *
 * The landform is evaluated hundreds of thousands of times while the world is built, so the
 * gradient noise here reads its gradients from a table instead of computing a sine and a cosine
 * per lattice corner.
 */

const TABLE = 1024;
const MASK = TABLE - 1;

/** Unit gradients round the circle, and a permutation; both fixed, the seed offsets the lattice. */
const GX = new Float32Array(TABLE);
const GY = new Float32Array(TABLE);
const PERM = new Uint16Array(TABLE * 2);
{
  // a fixed linear-congruential shuffle: the table is the same on every machine
  let state = 0x2545f491;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const order = new Uint16Array(TABLE);
  for (let i = 0; i < TABLE; i++) order[i] = i;
  for (let i = TABLE - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const t = order[i]!;
    order[i] = order[j]!;
    order[j] = t;
  }
  for (let i = 0; i < TABLE; i++) {
    const a = ((i + next()) / TABLE) * Math.PI * 2;
    GX[i] = Math.cos(a);
    GY[i] = Math.sin(a);
    PERM[i] = PERM[i + TABLE] = order[i]!;
  }
}

/** 2D gradient noise in about [-1, 1]; continuous with continuous first and second derivatives. */
export function noise2(x: number, y: number, seed = 0): number {
  const xf0 = Math.floor(x), yf0 = Math.floor(y);
  const fx = x - xf0, fy = y - yf0;
  const xi = (xf0 + seed * 131) & MASK, yi = (yf0 + seed * 71) & MASK;
  const xj = (xi + 1) & MASK, yj = (yi + 1) & MASK;
  const a = PERM[PERM[xi]! + yi]!, b = PERM[PERM[xj]! + yi]!, c = PERM[PERM[xi]! + yj]!, d = PERM[PERM[xj]! + yj]!;
  const n00 = GX[a]! * fx + GY[a]! * fy;
  const n10 = GX[b]! * (fx - 1) + GY[b]! * fy;
  const n01 = GX[c]! * fx + GY[c]! * (fy - 1);
  const n11 = GX[d]! * (fx - 1) + GY[d]! * (fy - 1);
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10), v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const nx0 = n00 + u * (n10 - n00), nx1 = n01 + u * (n11 - n01);
  return (nx0 + v * (nx1 - nx0)) * 1.4142;
}

/** Fractal noise, normalised to about [-1, 1]. */
export function fbm(x: number, y: number, seed: number, octaves: number, lacunarity = 2.03, gain = 0.5): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise2(x * f, y * f, seed + o * 17);
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/** Ridged fractal noise in 0..1: sharp crests where the noise crosses zero, each octave fading in the hollows. */
export function ridged(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0, amp = 0.5, f = 1, norm = 0, prev = 1;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(noise2(x * f, y * f, seed + o * 13));
    n *= n;
    sum += n * amp * prev;
    norm += amp;
    prev = Math.min(1, n * 1.6);
    amp *= 0.5;
    f *= 2.07;
  }
  return sum / norm;
}

/** Integer hash of up to three ints and a seed → [0, 1). */
export function hash01(a: number, b = 0, c = 0, seed = 0): number {
  let h = (Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** mulberry32: a seeded generator of floats in [0, 1). */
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

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
