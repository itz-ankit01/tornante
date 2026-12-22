import { describe, expect, it } from 'vitest';
import {
  blendByElevation,
  clampLuminance,
  ema,
  environmentScale,
  type EquirectImage,
  equirectDirection,
  ev100ToExposure,
  fogAmount,
  forestEnvironmentImage,
  henyeyGreenstein,
  heightFogOpticalDepth,
  luminance,
  parseHexColor,
  preExposedSunIntensity,
  scaleImage,
  snapToTexel,
  srgbToLinear,
  sunClampThreshold,
  sunDirection,
  upwardIrradiance,
} from '../../src/render/math';

const length3 = (v: { x: number; y: number; z: number }): number => Math.hypot(v.x, v.y, v.z);

function uniformImage(width: number, height: number, rgb: [number, number, number]): EquirectImage {
  const data = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([...rgb, 1], i * 4);
  return { width, height, data };
}

describe('sunDirection (azimuth 0° = +Z, 90° = +X, as config/scene-autumn.ts)', () => {
  it('is a unit vector pointing up by the elevation', () => {
    const d = sunDirection(112, 34);
    expect(length3(d)).toBeCloseTo(1, 10);
    expect(d.y).toBeCloseTo(Math.sin((34 * Math.PI) / 180), 10);
  });

  it('matches Vector3.setFromSphericalCoords(1, 90° − elevation, azimuth)', () => {
    for (const [az, el] of [
      [0, 30],
      [90, 10],
      [112, 34],
      [250, 60],
    ] as const) {
      const phi = ((90 - el) * Math.PI) / 180;
      const theta = (az * Math.PI) / 180;
      const expected = { x: Math.sin(phi) * Math.sin(theta), y: Math.cos(phi), z: Math.sin(phi) * Math.cos(theta) };
      const d = sunDirection(az, el);
      expect(d.x).toBeCloseTo(expected.x, 10);
      expect(d.y).toBeCloseTo(expected.y, 10);
      expect(d.z).toBeCloseTo(expected.z, 10);
    }
  });

  it('places azimuth 0° along +Z and 90° along +X', () => {
    expect(sunDirection(0, 0).z).toBeCloseTo(1, 10);
    expect(sunDirection(90, 0).x).toBeCloseTo(1, 10);
    expect(sunDirection(0, 90).y).toBeCloseTo(1, 10);
  });
});

describe('exposure', () => {
  it('follows the photographic EV100 relation', () => {
    expect(ev100ToExposure(0)).toBeCloseTo(1 / 1.2, 10);
    expect(ev100ToExposure(15) / ev100ToExposure(14)).toBeCloseTo(0.5, 10);
  });

  it('pre-exposes the sun from lux into a half-float-friendly range', () => {
    const intensity = preExposedSunIntensity(95_000, 12.5);
    expect(intensity).toBeGreaterThan(5);
    expect(intensity).toBeLessThan(20);
  });

  it('treats sub-1000 values as already pre-exposed and rejects garbage', () => {
    expect(preExposedSunIntensity(3, 13)).toBe(3);
    expect(preExposedSunIntensity(0, 13)).toBe(0);
    expect(preExposedSunIntensity(Number.NaN, 13)).toBe(0);
    expect(preExposedSunIntensity(-5, 13)).toBe(0);
  });
});

describe('Henyey–Greenstein phase', () => {
  const integrate = (g: number): number => {
    // ∫ p dω = 2π ∫ p(cosθ) d(cosθ)
    const n = 20_000;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const mu = -1 + (2 * (i + 0.5)) / n;
      sum += henyeyGreenstein(mu, g);
    }
    return 2 * Math.PI * sum * (2 / n);
  };

  it('is normalised over the sphere', () => {
    for (const g of [0, 0.3, 0.72, -0.4]) expect(integrate(g)).toBeCloseTo(1, 2);
  });

  it('is isotropic for g = 0 and peaks forward for g > 0', () => {
    expect(henyeyGreenstein(0.3, 0)).toBeCloseTo(1 / (4 * Math.PI), 10);
    expect(henyeyGreenstein(1, 0.72)).toBeGreaterThan(henyeyGreenstein(0, 0.72) * 20);
    expect(henyeyGreenstein(-1, 0.72)).toBeLessThan(henyeyGreenstein(0, 0.72));
  });

  it('stays finite at the extremes', () => {
    expect(Number.isFinite(henyeyGreenstein(1, 1))).toBe(true);
    expect(Number.isFinite(henyeyGreenstein(-1, -1))).toBe(true);
  });
});

describe('snapToTexel', () => {
  it('snaps to the texel grid and is idempotent', () => {
    expect(snapToTexel(1.26, 0.5)).toBe(1.5);
    expect(snapToTexel(-1.26, 0.5)).toBe(-1.5);
    expect(snapToTexel(snapToTexel(7.31, 0.117), 0.117)).toBeCloseTo(snapToTexel(7.31, 0.117), 12);
  });

  it('moves a shadow camera by whole texels only', () => {
    const texel = 120 / 1024;
    const a = snapToTexel(10.04, texel);
    const b = snapToTexel(10.09, texel);
    expect(Math.abs(b - a) % texel).toBeCloseTo(0, 9);
  });

  it('passes values through for a non-positive texel size', () => {
    expect(snapToTexel(3.3, 0)).toBe(3.3);
  });
});

describe('height fog', () => {
  it('reduces to a constant-density integral on level rays', () => {
    const tau = heightFogOpticalDepth(1.5, 1.5, 100, 0.01, 0.05, 1.5);
    expect(tau).toBeCloseTo(1, 6);
  });

  it('matches numeric integration on sloped rays', () => {
    const density = 0.0065;
    const falloff = 0.045;
    const base = 0;
    const cameraY = 2;
    const pointY = 30;
    const distance = 120;
    let numeric = 0;
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const y = cameraY + ((pointY - cameraY) * (i + 0.5)) / n;
      numeric += density * Math.exp(-falloff * (y - base)) * (distance / n);
    }
    expect(heightFogOpticalDepth(cameraY, pointY, distance, density, falloff, base)).toBeCloseTo(numeric, 6);
  });

  it('is thicker looking down into the valley than up into the canopy', () => {
    const down = heightFogOpticalDepth(10, 0, 80, 0.01, 0.1, 0);
    const up = heightFogOpticalDepth(10, 20, 80, 0.01, 0.1, 0);
    expect(down).toBeGreaterThan(up);
  });

  it('combines height and range fog without exceeding 1', () => {
    expect(fogAmount(0, 10, 250, 700)).toBe(0);
    expect(fogAmount(100, 10, 250, 700)).toBeCloseTo(1, 6);
    expect(fogAmount(0, 1000, 250, 700)).toBe(1);
    const mid = fogAmount(0.5, 400, 250, 700);
    expect(mid).toBeGreaterThan(1 - Math.exp(-0.5));
    expect(mid).toBeLessThan(1);
  });

  it('returns zero for degenerate inputs', () => {
    expect(heightFogOpticalDepth(0, 0, 0, 0.01, 0.1, 0)).toBe(0);
    expect(heightFogOpticalDepth(0, 0, 50, 0, 0.1, 0)).toBe(0);
  });
});

describe('colour helpers', () => {
  it('parses hex colours', () => {
    expect(parseHexColor('#ff8000')).toEqual([1, 128 / 255, 0]);
    expect(parseHexColor('fff')).toEqual([1, 1, 1]);
    expect(parseHexColor('#12345')).toBeNull();
    expect(parseHexColor('green')).toBeNull();
  });

  it('decodes sRGB', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 10);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214, 3);
  });

  it('computes Rec.709 luminance', () => {
    expect(luminance(1, 1, 1)).toBeCloseTo(1, 10);
    expect(luminance(0, 1, 0)).toBeCloseTo(0.7152, 10);
  });

  it('smooths with an EMA that seeds from the first sample', () => {
    expect(ema(Number.NaN, 10, 0.1)).toBe(10);
    expect(ema(10, 20, 0.1)).toBeCloseTo(11, 10);
  });
});

describe('equirect environment processing', () => {
  it('maps texel centres to directions with row 0 at the zenith (three equirectUV)', () => {
    const w = 64;
    const h = 32;
    const top = equirectDirection(10, 0, w, h);
    const bottom = equirectDirection(10, h - 1, w, h);
    expect(top.y).toBeGreaterThan(0.99);
    expect(bottom.y).toBeLessThan(-0.99);
    // u = 0.5 + atan2(z, x) / 2π: the centre column looks along +X
    const centre = equirectDirection(w / 2, h / 2, w, h);
    expect(centre.x).toBeGreaterThan(0.99);
    expect(length3(equirectDirection(3, 7, w, h))).toBeCloseTo(1, 10);
  });

  it('measures π·L of upward irradiance for a uniform sky', () => {
    const image = uniformImage(256, 128, [2, 2, 2]);
    expect(upwardIrradiance(image)).toBeCloseTo(2 * Math.PI, 1);
  });

  it('ignores the lower hemisphere when measuring upward irradiance', () => {
    const image = uniformImage(128, 64, [0, 0, 0]);
    for (let y = 32; y < 64; y++) for (let x = 0; x < 128; x++) image.data.set([50, 50, 50, 1], (y * 128 + x) * 4);
    expect(upwardIrradiance(image)).toBeCloseTo(0, 6);
  });

  it('removes a sun hot spot but keeps the sky', () => {
    const image = uniformImage(256, 128, [1, 1, 1]);
    image.data.set([60_000, 55_000, 50_000, 1], (20 * 256 + 100) * 4);
    const threshold = sunClampThreshold(image);
    expect(threshold).toBeGreaterThan(1);
    expect(threshold).toBeLessThan(10);
    const clamped = clampLuminance(image, threshold);
    expect(clamped).toBe(1);
    const o = (20 * 256 + 100) * 4;
    expect(luminance(image.data[o]!, image.data[o + 1]!, image.data[o + 2]!)).toBeCloseTo(threshold, 3);
    // hue preserved
    expect(image.data[o]! / image.data[o + 2]!).toBeCloseTo(60_000 / 50_000, 6);
  });

  it('calibrates an environment to a target irradiance', () => {
    const image = uniformImage(128, 64, [0.5, 0.5, 0.5]);
    const target = 1.2;
    scaleImage(image, environmentScale(upwardIrradiance(image), target));
    expect(upwardIrradiance(image)).toBeCloseTo(target, 2);
    expect(environmentScale(0, 1)).toBe(1);
    expect(environmentScale(2, Number.NaN)).toBe(1);
  });

  it('builds a closed-canopy forest: bright towards the sun, dark trunks at the horizon, warm litter below', () => {
    const sun = sunDirection(112, 34);
    const image = forestEnvironmentImage(128, 64, {
      sunDirection: sun,
      canopyLow: [0.4, 0.5, 0.1],
      canopyHigh: [0.5, 0.6, 0.12],
      trunk: [0.15, 0.17, 0.13],
      litter: [0.2, 0.1, 0.04],
      sunTint: [1, 0.9, 0.7],
    });
    const at = (dir: { x: number; y: number; z: number }): number => {
      // nearest texel for a direction
      const u = Math.atan2(dir.z, dir.x) / (2 * Math.PI) + 0.5;
      const v = Math.asin(Math.max(-1, Math.min(1, dir.y))) / Math.PI + 0.5;
      const x = Math.min(127, Math.floor(u * 128));
      const y = Math.min(63, Math.floor((1 - v) * 64));
      const o = (y * 128 + x) * 4;
      return luminance(image.data[o]!, image.data[o + 1]!, image.data[o + 2]!);
    };
    const towardSun = at(sun);
    const awayFromSun = at({ x: -sun.x, y: sun.y, z: -sun.z });
    const horizon = at({ x: 1, y: 0.01, z: 0 });
    const ground = at({ x: 0, y: -1, z: 0 });
    expect(towardSun).toBeGreaterThan(awayFromSun * 2);
    expect(awayFromSun).toBeGreaterThan(horizon);
    expect(horizon).toBeGreaterThan(0);
    // litter is warm: red over blue
    const o = (63 * 128 + 5) * 4;
    expect(image.data[o]!).toBeGreaterThan(image.data[o + 2]!);
    expect(ground).toBeGreaterThan(0);
  });

  it('blends by elevation with the requested weights', () => {
    const base = uniformImage(64, 32, [0, 0, 0]);
    const overlay = uniformImage(64, 32, [1, 1, 1]);
    blendByElevation(base, overlay, 0.2, 0.5, 0.8);
    expect(base.data[0]!).toBeCloseTo(0.8, 2); // zenith row
    expect(base.data[(31 * 64) * 4]!).toBeCloseTo(0.2, 2); // nadir row
    const horizonRow = base.data[(16 * 64) * 4]!;
    expect(horizonRow).toBeGreaterThan(0.45);
    expect(horizonRow).toBeLessThan(0.6);
    expect(() => blendByElevation(base, uniformImage(8, 4, [1, 1, 1]), 0, 0, 0)).toThrow();
  });
});
