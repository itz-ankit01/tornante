import { describe, expect, it } from 'vitest';
import { DataTexture, DataUtils, FloatType, HalfFloatType, RGBAFormat } from 'three/webgpu';
import { sanitizeGrade, warmthBalance } from '../../src/render/grade';
import { ambientIrradiance, toEquirectImage } from '../../src/render/environment';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';

describe('sanitizeGrade (SceneData.grade semantics)', () => {
  it('reads exposure as EV compensation: 0 = metered', () => {
    expect(sanitizeGrade({ exposure: 0, contrast: 1, saturation: 1, warmth: 0 }).exposure).toBe(1);
    expect(sanitizeGrade({ exposure: 1, contrast: 1, saturation: 1, warmth: 0 }).exposure).toBe(2);
    expect(sanitizeGrade({ exposure: -2, contrast: 1, saturation: 1, warmth: 0 }).exposure).toBe(0.25);
  });

  it('clamps out-of-range and non-finite values', () => {
    const g = sanitizeGrade({ exposure: 40, contrast: 9, saturation: -1, warmth: 7 });
    expect(g.exposure).toBe(16);
    expect(g.contrast).toBe(1.6);
    expect(g.saturation).toBe(0);
    expect(g.warmth).toBe(1);
    const n = sanitizeGrade({ exposure: Number.NaN, contrast: Number.NaN, saturation: Number.NaN, warmth: Number.NaN });
    expect(n).toEqual({ exposure: 1, contrast: 1, saturation: 1, warmth: 0 });
  });

  it('accepts the autumn scene as authored', () => {
    const g = sanitizeGrade(SCENE_AUTUMN.grade);
    expect(g.exposure).toBeCloseTo(2 ** SCENE_AUTUMN.grade.exposure, 10);
    expect(g.contrast).toBeCloseTo(SCENE_AUTUMN.grade.contrast, 10);
    expect(g.warmth).toBeCloseTo(SCENE_AUTUMN.grade.warmth, 10);
  });
});

describe('warmthBalance', () => {
  const lum = ([r, g, b]: [number, number, number]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  it('is neutral at 0', () => {
    for (const c of warmthBalance(0)) expect(c).toBeCloseTo(1, 10);
  });

  it('warms (more red, less blue) for positive values and keeps luminance', () => {
    const [r, g, b] = warmthBalance(0.5);
    expect(r).toBeGreaterThan(1);
    expect(b).toBeLessThan(1);
    expect(lum([r, g, b])).toBeCloseTo(1, 10);
    const cool = warmthBalance(-0.5);
    expect(cool[2]).toBeGreaterThan(cool[0]);
  });
});

describe('environment decoding', () => {
  // a 2×2 equirect: top row bright (sky), bottom row dark (ground)
  const rows = [
    [5, 5, 5, 1, 5, 5, 5, 1],
    [0.1, 0.05, 0.02, 1, 0.1, 0.05, 0.02, 1],
  ];

  it('keeps the zenith in row 0 for HDRLoader-style textures (top row first, flipY = true)', () => {
    const half = new Uint16Array(rows.flat().map((v) => DataUtils.toHalfFloat(v)));
    const texture = new DataTexture(half, 2, 2, RGBAFormat, HalfFloatType);
    texture.flipY = true;
    const image = toEquirectImage(texture);
    expect(image).not.toBeNull();
    expect(image!.data[0]).toBeCloseTo(5, 2);
    expect(image!.data[8]).toBeCloseTo(0.1, 2);
  });

  it('reverses rows for bottom-up float textures (flipY = false)', () => {
    const data = new Float32Array([...rows[1]!, ...rows[0]!]);
    const texture = new DataTexture(data, 2, 2, RGBAFormat, FloatType);
    texture.flipY = false;
    const image = toEquirectImage(texture);
    expect(image!.data[0]).toBeCloseTo(5, 6);
    expect(image!.data[8]).toBeCloseTo(0.1, 6);
  });

  it('accepts RGB data and rejects unknown layouts', () => {
    const rgb = new Float32Array([1, 2, 3, 4, 5, 6]);
    const t = new DataTexture(rgb, 2, 1, RGBAFormat, FloatType);
    t.flipY = true;
    const image = toEquirectImage(t);
    expect(Array.from(image!.data)).toEqual([1, 2, 3, 1, 4, 5, 6, 1]);
    const bad = new DataTexture(new Float32Array(5), 2, 1, RGBAFormat, FloatType);
    expect(toEquirectImage(bad)).toBeNull();
  });

  it('targets a fifth of the sun for the ambient level, scaled by SceneData', () => {
    expect(ambientIrradiance(10, 1)).toBeCloseTo(2, 10);
    expect(ambientIrradiance(10, 0.5)).toBeCloseTo(1, 10);
    expect(ambientIrradiance(10, -1)).toBe(0);
  });
});
