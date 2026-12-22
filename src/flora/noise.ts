/**
 * A small tiling value-noise image for moss, wetness and colour breakup (pure generator; the
 * renderer wraps it in a DataTexture). R = base noise, G = three-octave fractal noise, B = fine
 * noise, A = 255.
 */
export interface NoiseImage {
  readonly size: number;
  readonly data: Uint8Array;
}

function lattice(seed: number, size: number): Float32Array {
  const g = new Float32Array(size * size);
  let s = seed >>> 0;
  for (let i = 0; i < g.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    g[i] = s / 4294967296;
  }
  return g;
}

/** Tiling value noise in 0..1 at (x, y) with `cells` lattice cells across the tile. */
function valueNoise(grid: Float32Array, cells: number, x: number, y: number): number {
  const fx = x * cells, fy = y * cells;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const at = (ix: number, iy: number): number => grid[(((iy % cells) + cells) % cells) * cells + (((ix % cells) + cells) % cells)]!;
  const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

export function createNoiseImage(size = 128, seed = 20261222): NoiseImage {
  const g8 = lattice(seed, 8), g16 = lattice(seed + 1, 16), g32 = lattice(seed + 2, 32), g64 = lattice(seed + 3, 64);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      const n8 = valueNoise(g8, 8, u, v), n16 = valueNoise(g16, 16, u, v), n32 = valueNoise(g32, 32, u, v), n64 = valueNoise(g64, 64, u, v);
      const o = (y * size + x) * 4;
      data[o] = Math.round(n8 * 255);
      data[o + 1] = Math.round(Math.min(1, Math.max(0, n8 * 0.5 + n16 * 0.3 + n32 * 0.2)) * 255);
      data[o + 2] = Math.round(n64 * 255);
      data[o + 3] = 255;
    }
  }
  return { size, data };
}
