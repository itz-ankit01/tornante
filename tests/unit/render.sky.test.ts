import { describe, expect, it, vi } from 'vitest';
import { type EquirectImage, equirectDirection, groundBounce, luminance, skyGradientImage, sunDirection, upwardIrradiance } from '../../src/render/math';
import { analyseSky, DOME_SKY_LUX, linearToHex, recommendSun, rotatedAzimuth, rotateEquirect, rotationForAzimuth, rotationToU } from '../../src/render/sky-analysis';
import { defaultSkyInfo, listSkies, skyInfo, sunForSky } from '../../src/render/sky-library';
import { excessImage } from '../../src/render/environment';
import { domeSunIntensity, DOME_SKY_IRRADIANCE } from '../../src/render/lighting';

const DEG = Math.PI / 180;

// These tests build small panoramas texel by texel. That takes a fraction of a second on an
// idle machine and many seconds on one that is rendering in several browsers at once.
vi.setConfig({ testTimeout: 60_000 });

/** A sky of uniform radiance with an optional small bright disc at an azimuth and elevation. */
function sky(width: number, height: number, radiance: [number, number, number], sun?: { azimuthDeg: number; elevationDeg: number; radiance: [number, number, number]; radiusDeg: number }): EquirectImage {
  const data = new Float32Array(width * height * 4);
  const s = sun ? sunDirection(sun.azimuthDeg, sun.elevationDeg) : null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = equirectDirection(x, y, width, height);
      const o = (y * width + x) * 4;
      let rgb = d.y >= 0 ? radiance : ([0.02, 0.02, 0.02] as [number, number, number]);
      if (s && sun && Math.acos(Math.min(1, d.x * s.x + d.y * s.y + d.z * s.z)) < sun.radiusDeg * DEG) rgb = sun.radiance;
      data.set([...rgb, 1], o);
    }
  }
  return { width, height, data };
}

describe('analyseSky', () => {
  it('finds a sun disc where it is, in the scene’s azimuth convention', () => {
    for (const [azimuth, elevation] of [
      [30, 20],
      [142, 8],
      [250, 45],
      [355, 12],
    ] as const) {
      const a = analyseSky(sky(512, 256, [0.5, 0.6, 0.9], { azimuthDeg: azimuth, elevationDeg: elevation, radiance: [9000, 8000, 6000], radiusDeg: 1.2 }));
      expect(a.hasSunDisc).toBe(true);
      expect(Math.abs(((a.sunAzimuthDeg - azimuth + 540) % 360) - 180)).toBeLessThan(1);
      expect(a.sunElevationDeg).toBeCloseTo(elevation, 0);
    }
  });

  it('separates the sun from the sky: the sky irradiance is that of the sky alone', () => {
    const plain = analyseSky(sky(512, 256, [1, 1, 1]));
    const withSun = analyseSky(sky(512, 256, [1, 1, 1], { azimuthDeg: 90, elevationDeg: 30, radiance: [20000, 20000, 20000], radiusDeg: 1 }));
    // a uniform sky of radiance 1 delivers π
    expect(plain.skyIrradiance).toBeCloseTo(Math.PI, 1);
    expect(withSun.skyIrradiance / plain.skyIrradiance).toBeGreaterThan(0.99);
    expect(withSun.skyIrradiance / plain.skyIrradiance).toBeLessThan(1.02);
    // the disc: radiance × solid angle of a 1° cap
    const cap = 2 * Math.PI * (1 - Math.cos(1 * DEG));
    expect(withSun.sunIlluminance / (20000 * cap)).toBeGreaterThan(0.85);
    expect(withSun.sunIlluminance / (20000 * cap)).toBeLessThan(1.15);
    expect(plain.hasSunDisc).toBe(false);
    expect(plain.sunIlluminance).toBeLessThan(1e-6);
  });

  it('reports the colour of the sun and of the horizon', () => {
    const a = analyseSky(sky(512, 256, [0.2, 0.3, 0.6], { azimuthDeg: 10, elevationDeg: 25, radiance: [5000, 2500, 500], radiusDeg: 1.5 }));
    expect(a.sunColor[0]).toBe(1);
    expect(a.sunColor[1]).toBeCloseTo(0.5, 1);
    expect(a.sunColor[2]).toBeCloseTo(0.1, 1);
    expect(a.horizonColor[2]).toBe(1);
    expect(a.horizonColor[0]).toBeCloseTo(1 / 3, 1);
    expect(a.luminance.p50).toBeCloseTo(luminance(0.2, 0.3, 0.6), 1);
  });

  it('falls back to the brightest glow when there is no disc', () => {
    const image = sky(512, 256, [0.3, 0.3, 0.4]);
    // a broad glow low at azimuth 200°, only twice the sky
    const g = sunDirection(200, 4);
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 512; x++) {
        const d = equirectDirection(x, y, 512, 256);
        const angle = Math.acos(Math.min(1, d.x * g.x + d.y * g.y + d.z * g.z)) / DEG;
        if (angle < 12) image.data.set([1.1 - angle * 0.03, 0.6, 0.3, 1], (y * 512 + x) * 4);
      }
    }
    const a = analyseSky(image);
    expect(a.hasSunDisc).toBe(false);
    expect(Math.abs(a.sunAzimuthDeg - 200)).toBeLessThan(6);
    expect(a.sunElevationDeg).toBeGreaterThan(0);
    expect(a.sunElevationDeg).toBeLessThan(12);
    expect(a.sunColor[0]).toBe(1);
  });
});

describe('dome rotation', () => {
  it('moves a feature from azimuth a to a + rotation', () => {
    expect(rotatedAzimuth(24.6, 115.4)).toBeCloseTo(140, 6);
    expect(rotatedAzimuth(350, 30)).toBeCloseTo(20, 6);
    expect(rotationForAzimuth(24.6, 140)).toBeCloseTo(115.4, 6);
    expect(rotationForAzimuth(350, 20)).toBeCloseTo(30, 6);
    expect(rotationForAzimuth(10, 300)).toBeCloseTo(-70, 6);
    expect(rotationToU(90)).toBeCloseTo(0.25, 6);
  });

  it('rotateEquirect turns the image the same way the dome shader does', () => {
    const image = sky(360, 180, [0.4, 0.5, 0.8], { azimuthDeg: 40, elevationDeg: 20, radiance: [7000, 6000, 5000], radiusDeg: 2.5 });
    for (const rotation of [0, 33, 117.5, -80, 400]) {
      const turned = analyseSky(rotateEquirect(image, rotation));
      const expected = rotatedAzimuth(40, rotation);
      expect(Math.abs(((turned.sunAzimuthDeg - expected + 540) % 360) - 180)).toBeLessThan(1.5);
      expect(turned.sunElevationDeg).toBeCloseTo(20, 0);
    }
  });

  it('keeps the light of the image', () => {
    const image = sky(256, 128, [0.4, 0.5, 0.8], { azimuthDeg: 300, elevationDeg: 50, radiance: [50, 40, 30], radiusDeg: 6 });
    expect(upwardIrradiance(rotateEquirect(image, 71.3))).toBeCloseTo(upwardIrradiance(image), 3);
  });
});

describe('recommendSun', () => {
  it('scales a measured sun against the nominal sky illuminance', () => {
    const a = analyseSky(sky(512, 256, [1, 1, 1], { azimuthDeg: 120, elevationDeg: 35, radiance: [20000, 20000, 20000], radiusDeg: 1 }));
    const r = recommendSun(a, { rotationDeg: 20 });
    expect(r.azimuthDeg).toBeCloseTo(140, 0);
    expect(r.elevationDeg).toBeCloseTo(35, 0);
    expect(r.illuminance).toBeCloseTo((DOME_SKY_LUX * a.sunIlluminance) / a.skyIrradiance, -2);
    expect(r.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('gives a sky without a disc a modest key light and a usable elevation', () => {
    const r = recommendSun(analyseSky(sky(256, 128, [0.5, 0.4, 0.4])), { minElevationDeg: 6, glowKey: 0.25 });
    expect(r.illuminance).toBe(DOME_SKY_LUX * 0.25);
    expect(r.elevationDeg).toBeGreaterThanOrEqual(6);
  });

  it('linearToHex encodes sRGB', () => {
    expect(linearToHex([1, 1, 1])).toBe('#ffffff');
    expect(linearToHex([0, 0, 0])).toBe('#000000');
    expect(linearToHex([0.21586, 0.21586, 0.21586])).toBe('#808080');
    expect(linearToHex([2, -1, 0.5])).toBe('#ff00bc');
  });
});

describe('sky library', () => {
  it('knows the prepared sky by its dome id, its HDR id and its key', () => {
    const skies = listSkies();
    const key = Object.keys(skies)[0];
    expect(key).toBeDefined();
    const info = skies[key as string];
    expect(info).toBeDefined();
    if (info === undefined) return;
    expect(skyInfo(info.dome)).toBe(info);
    expect(skyInfo(info.hdr)).toBe(info);
    expect(skyInfo(key as string)).toBe(info);
    expect(skyInfo('no-such-sky')).toBeNull();
    expect(info.vMin).toBeGreaterThanOrEqual(0);
    expect(info.vMin).toBeLessThan(0.5);
    expect(info.range).toBeGreaterThan(0);
  });

  it('sunForSky turns the sun with the dome', () => {
    const key = Object.keys(listSkies())[0] as string;
    const info = skyInfo(key);
    const at0 = sunForSky(key, 0);
    const at90 = sunForSky(key, 90);
    expect(at0).not.toBeNull();
    expect(at90).not.toBeNull();
    if (info === null || at0 === null || at90 === null) return;
    expect(at0.sun.azimuthDeg).toBeCloseTo(info.sunAzimuthDeg, 0);
    expect(((at90.sun.azimuthDeg - at0.sun.azimuthDeg + 360) % 360)).toBeCloseTo(90, 0);
    expect(at90.sun.illuminance).toBe(at0.sun.illuminance);
    expect(sunForSky('no-such-sky', 0)).toBeNull();
  });

  it('assumes a full panorama for an image it does not know', () => {
    const info = defaultSkyInfo('my/dome', 'my-hdr');
    expect(info.vMin).toBe(0);
    expect(info.range).toBe(1);
    expect(info.dome).toBe('my/dome');
  });
});

describe('light of a dome scene', () => {
  it('reads the sun against the nominal sky', () => {
    expect(domeSunIntensity(DOME_SKY_LUX)).toBeCloseTo(DOME_SKY_IRRADIANCE, 10);
    expect(domeSunIntensity(DOME_SKY_LUX * 5)).toBeCloseTo(DOME_SKY_IRRADIANCE * 5, 10);
    expect(domeSunIntensity(0)).toBe(0);
    expect(domeSunIntensity(Number.NaN)).toBe(0);
    expect(domeSunIntensity(-5)).toBe(0);
  });

  it('excessImage keeps only what the dome image cannot store', () => {
    const image: EquirectImage = { width: 2, height: 1, data: new Float32Array([0.5, 9, 12, 1, 8, 8.5, 3, 1]) };
    const excess = excessImage(image, 8);
    expect(Array.from(excess.data)).toEqual([0, 1, 4, 1, 0, 0.5, 0, 1]);
    expect(Array.from(image.data)).toEqual([0.5, 9, 12, 1, 8, 8.5, 3, 1]);
  });

  it('groundBounce replaces the lower hemisphere by the light the ground returns', () => {
    const image = sky(128, 64, [1, 0.5, 0.25]);
    const before = upwardIrradiance(image);
    groundBounce(image, 0.1);
    // the sky is untouched, so is what it delivers
    expect(upwardIrradiance(image)).toBeCloseTo(before, 2);
    const nadir = (63 * 128 + 5) * 4;
    // uniform sky of radiance L: E = πL, ground radiance = albedo · L
    expect(image.data[nadir]).toBeCloseTo(0.1, 2);
    expect(image.data[nadir + 1]).toBeCloseTo(0.05, 2);
    expect(image.data[nadir + 2]).toBeCloseTo(0.025, 2);
    const zenith = (0 * 128 + 5) * 4;
    expect(image.data[zenith]).toBe(1);
  });

  it('skyGradientImage is brighter towards the sun and dark below the horizon', () => {
    const image = skyGradientImage(128, 64, { sunDirection: sunDirection(90, 5), zenith: [0.2, 0.2, 0.5], horizon: [0.8, 0.5, 0.4], sunTint: [1, 0.6, 0.2], groundAlbedo: 0.1 });
    const at = (azimuthDeg: number, elevationDeg: number): number => {
      const d = sunDirection(azimuthDeg, elevationDeg);
      const u = Math.atan2(d.z, d.x) / (2 * Math.PI) + 0.5;
      const v = Math.asin(d.y) / Math.PI + 0.5;
      const x = Math.min(127, Math.floor(u * 128));
      const y = Math.min(63, Math.floor((1 - v) * 64));
      const o = (y * 128 + x) * 4;
      return luminance(image.data[o] ?? 0, image.data[o + 1] ?? 0, image.data[o + 2] ?? 0);
    };
    expect(at(90, 8)).toBeGreaterThan(at(270, 8));
    expect(at(0, 60)).toBeLessThan(at(0, 4));
    expect(at(0, -40)).toBeLessThan(at(0, 4) * 0.5);
  });
});
