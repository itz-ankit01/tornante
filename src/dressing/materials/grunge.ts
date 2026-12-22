/**
 * A small tileable "grunge" texture shared by the kit's materials — blotches, drip streaks,
 * crystalline cells and fine grain — so weathering costs one or two filtered fetches per
 * fragment instead of procedural noise.
 *
 *   R: fractal blotches (4 cells per tile, 4 octaves)
 *   G: streaks running along v (drips, rain tracks)
 *   B: flat-shaded cells (zinc spangle, prism facets): a random value per cell
 *   A: fine grain (48 cells per tile)
 */
import { DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, RGBAFormat, UnsignedByteType } from 'three/webgpu';
import { hash01 } from '../math';

export const GRUNGE_SIZE = 256;

const fade = (t: number): number => t * t * (3 - 2 * t);

/** Periodic value noise in [0, 1] with `px` × `py` cells across the unit square. */
export function periodicValue(u: number, v: number, px: number, py: number, seed: number): number {
  const x = u * px, y = v * py;
  const xi = Math.floor(x), yi = Math.floor(y);
  const tx = fade(x - xi), ty = fade(y - yi);
  const h = (i: number, j: number): number => hash01(((i % px) + px) % px, ((j % py) + py) % py, 0, seed);
  const a = h(xi, yi), b = h(xi + 1, yi), c = h(xi, yi + 1), d = h(xi + 1, yi + 1);
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
}

/** Periodic cellular noise: the random id of the nearest of `cells` × `cells` jittered points. */
export function periodicCellId(u: number, v: number, cells: number, seed: number): number {
  const x = u * cells, y = v * cells;
  const xi = Math.floor(x), yi = Math.floor(y);
  let best = Infinity, id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j;
      const wx = ((cx % cells) + cells) % cells, wy = ((cy % cells) + cells) % cells;
      const px = cx + hash01(wx, wy, 1, seed), py = cy + hash01(wx, wy, 2, seed);
      const d = (px - x) ** 2 + (py - y) ** 2;
      if (d < best) { best = d; id = hash01(wx, wy, 3, seed); }
    }
  }
  return id;
}

/** RGBA8 channels, row 0 = v 0. Pure, for tests. */
export function grungeChannels(size = GRUNGE_SIZE, seed = 977): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const to8 = (n: number): number => Math.max(0, Math.min(255, Math.round(n * 255)));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size, v = (y + 0.5) / size;
      const blotch = periodicValue(u, v, 4, 4, seed) * 0.5 + periodicValue(u, v, 8, 8, seed + 1) * 0.26 + periodicValue(u, v, 16, 16, seed + 2) * 0.15 + periodicValue(u, v, 32, 32, seed + 3) * 0.09;
      // streaks: fine across (u), long along (v)
      const streak = periodicValue(u, v, 40, 2, seed + 10) * 0.55 + periodicValue(u, v, 96, 5, seed + 11) * 0.3 + periodicValue(u, v, 24, 9, seed + 12) * 0.15;
      const o = (y * size + x) * 4;
      data[o] = to8((blotch - 0.5) * 1.6 + 0.5);
      data[o + 1] = to8((streak - 0.5) * 1.7 + 0.5);
      data[o + 2] = to8(periodicCellId(u, v, 28, seed + 20));
      data[o + 3] = to8(periodicValue(u, v, 48, 48, seed + 30) * 0.6 + periodicValue(u, v, 128, 128, seed + 31) * 0.4);
    }
  }
  return data;
}

let shared: DataTexture | null = null;
/** how many kits are alive: the texture goes when the last one does */
let users = 0;

export function grungeTexture(): DataTexture {
  if (shared) return shared;
  const tex = new DataTexture(grungeChannels(), GRUNGE_SIZE, GRUNGE_SIZE, RGBAFormat, UnsignedByteType);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.colorSpace = NoColorSpace;
  tex.name = 'dressing/grunge';
  tex.needsUpdate = true;
  shared = tex;
  return tex;
}

/** A kit that uses the shared texture says so, and gives it back when it is disposed. */
export function retainGrunge(): void {
  users++;
}

export function releaseGrunge(): void {
  users = Math.max(0, users - 1);
  if (users > 0) return;
  shared?.dispose();
  shared = null;
}

/** How many kits hold the shared texture (for tests). */
export const grungeUsers = (): number => users;
