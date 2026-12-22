import { describe, expect, it } from 'vitest';
import { alphaCoverage, buildCoverageMips, composeSprayAtlas, fillTransparentColor, type LeafSource, type RgbaImage } from '../../src/world/forest/leaf-spray';

/** A synthetic "photo": six elliptical yellow leaves laid out like LeafSet007. */
function syntheticLeaves(size = 256): LeafSource {
  const color = new Uint8Array(size * size * 4);
  const alpha = new Uint8Array(size * size * 4);
  const leaves = [[30, 230, 505, 205], [518, 191, 988, 198], [30, 562, 493, 541], [537, 574, 956, 528], [74, 862, 519, 845], [542, 852, 975, 822]].map((l) => l.map((v) => (v / 1024) * size));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      color[o] = 220; color[o + 1] = 190; color[o + 2] = 40; color[o + 3] = 255;
      let a = 0;
      for (const [sx, sy, tx, ty] of leaves) {
        const ax = tx! - sx!, ay = ty! - sy!, L = Math.hypot(ax, ay);
        const u = ((x - sx!) * ax + (y - sy!) * ay) / (L * L);
        const w = (-(x - sx!) * ay + (y - sy!) * ax) / L;
        const half = 0.24 * L * Math.sin(Math.PI * Math.min(1, Math.max(0, (u - 0.1) / 0.9)));
        if (u > 0.1 && u < 1 && Math.abs(w) < half) a = 255;
      }
      alpha[o] = alpha[o + 1] = alpha[o + 2] = a; alpha[o + 3] = 255;
    }
  }
  return { width: size, height: size, color, alpha, topDown: true };
}

describe('leaf spray atlas', () => {
  const atlas = composeSprayAtlas(syntheticLeaves(), { size: 256, grid: 2, seed: 7 });

  it('composes dense sprays with a sensible mean leaf colour', () => {
    expect(atlas.grid).toBe(2);
    expect(atlas.image.width).toBe(256);
    expect(atlas.coverage).toBeGreaterThan(0.2);
    expect(atlas.coverage).toBeLessThan(0.85);
    expect(atlas.meanColor[0]).toBeGreaterThan(atlas.meanColor[2]); // yellow leaves
  });

  it('is deterministic for a seed', () => {
    const again = composeSprayAtlas(syntheticLeaves(), { size: 256, grid: 2, seed: 7 });
    expect(again.image.data.every((v, i) => v === atlas.image.data[i])).toBe(true);
  });

  it('has a full mip chain that preserves alpha-test coverage', () => {
    expect(atlas.mips.length).toBe(9); // 256 → 1
    const base = alphaCoverage(atlas.image, 0.5);
    for (const m of atlas.mips.slice(1, 6)) expect(Math.abs(alphaCoverage(m, 0.5) - base)).toBeLessThan(0.06);
  });

  it('naive box mips would lose coverage (the reason for the scaling)', () => {
    // a sparse checker of opaque texels: plain averaging drops below the 0.5 alpha test
    const n = 64;
    const data = new Uint8Array(n * n * 4);
    for (let i = 0; i < n * n; i++) if ((i * 7) % 5 === 0) data[i * 4 + 3] = 255;
    const img: RgbaImage = { width: n, height: n, data };
    const mips = buildCoverageMips(img, 0.5);
    expect(alphaCoverage(mips[2]!, 0.5)).toBeGreaterThan(alphaCoverage(img, 0.5) * 0.6);
  });

  it('fills transparent texels with leaf colour (no dark fringes)', () => {
    const img: RgbaImage = { width: 4, height: 1, data: new Uint8Array([200, 150, 30, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) };
    fillTransparentColor(img, [0.5, 0.5, 0.1]);
    expect(img.data[4]).toBe(200); // dilated from the covered neighbour
    expect(img.data[12]).toBe(Math.round(0.5 * 255)); // mean colour beyond the dilation
  });
});
