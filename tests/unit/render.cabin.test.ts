import { describe, expect, it } from 'vitest';
import { CABIN_BOX, inCabin } from '../../src/render/context';
import { listSkies, skyInfo } from '../../src/render/sky-library';
import { DOME_LOOK, sanitizeGrade } from '../../src/render/grade';
import { QUALITY_TIERS } from '../../src/config/quality';
import { LAKE_MOOD_NAMES, LAKE_MOODS, lakeSky } from '../../src/config/scene-lake';

/** The BMW M4 as measured in the game (dev/cargame report): origin on the road at mid-wheelbase. */
const M4 = { length: 4.778, width: 1.879, height: 1.407, centerOffset: -0.11, groundOffset: 0 };

describe('cabin test of the render context (the exposure opens in the cabin)', () => {
  it('counts the driver’s eye and the rear seats as inside', () => {
    expect(inCabin(M4, { x: -0.324, y: 1.125, z: -0.374 })).toBe(true); // cockpit camera
    expect(inCabin(M4, { x: -0.324, y: 1.125, z: 0.374 })).toBe(true); // passenger side
    expect(inCabin(M4, { x: -1.2, y: 1.0, z: 0.3 })).toBe(true); // rear seat
  });

  it('counts every outside view as outside, the bonnet camera included', () => {
    // bonnet: 0.4 L behind the front bumper, 0.89 H up (src/camera/views.ts)
    const front = M4.centerOffset + M4.length / 2;
    expect(inCabin(M4, { x: front - 0.4 * M4.length, y: 0.89 * M4.height, z: 0 })).toBe(false);
    expect(inCabin(M4, { x: -5.15, y: 2.18, z: -0.04 })).toBe(false); // chase
    expect(inCabin(M4, { x: -6.21, y: 2.8, z: -2.39 })).toBe(false); // top three-quarter
    expect(inCabin(M4, { x: -0.3, y: 1.1, z: -2.5 })).toBe(false); // beside the door
    expect(inCabin(M4, { x: -0.3, y: 1.6, z: 0 })).toBe(false); // above the roof
  });

  it('is a box inside the car', () => {
    expect(CABIN_BOX.back).toBeLessThan(CABIN_BOX.front);
    expect(CABIN_BOX.low).toBeLessThan(CABIN_BOX.high);
    expect(CABIN_BOX.high).toBeLessThan(1);
    expect(CABIN_BOX.side).toBeLessThan(0.5);
  });
});

describe('sky library: the moods’ own skies and their suggestions', () => {
  it('holds the first sky of every lake mood, so no mood falls back to another one', () => {
    for (const mood of LAKE_MOOD_NAMES) {
      expect(skyInfo(LAKE_MOODS[mood].skies[0]!), mood).not.toBeNull();
      expect(lakeSky(mood).placeholder, mood).toBe(false);
    }
  });

  it('suggests a sun, a dome exposure and a grade for every sky, within what the render context accepts', () => {
    for (const [key, info] of Object.entries(listSkies())) {
      const sun = info.suggestedSun;
      expect(sun, key).toBeDefined();
      expect(sun!.illuminance, key).toBeGreaterThan(0);
      expect(sun!.elevationDeg, key).toBeGreaterThanOrEqual(2);
      expect(sun!.color, key).toMatch(/^#[0-9a-f]{6}$/);
      expect(sun!.fogColor, key).toMatch(/^#[0-9a-f]{6}$/);
      // a sky that lights the land less (night) shows its dome darker by the same factor; beyond
      // that the dome sits within three stops of its light
      const environment = info.suggestedEnvironment ?? 1;
      expect(environment, key).toBeGreaterThan(0);
      // a sky may light the land a little more than the reference (open shade in the evening), never much
      expect(environment, key).toBeLessThanOrEqual(1.5);
      expect(Math.abs((info.suggestedDomeExposure ?? 0) - Math.log2(environment)), key).toBeLessThanOrEqual(3);
      // the visible dome's exposure (with the dome look's own stops) stays inside SkyDome's clamp
      expect(Math.abs((info.suggestedDomeExposure ?? 0) + DOME_LOOK.domeStops), key).toBeLessThanOrEqual(6);
      const grade = info.suggestedGrade;
      expect(grade, key).toBeDefined();
      // the values pass the grade's own clamps unchanged
      const clamped = sanitizeGrade(grade!);
      expect(Math.log2(clamped.exposure), key).toBeCloseTo(grade!.exposure, 6);
      expect(clamped.contrast, key).toBe(grade!.contrast);
      expect(clamped.saturation, key).toBe(grade!.saturation);
      expect(clamped.warmth, key).toBe(grade!.warmth);
      for (const field of Object.keys(info.suggestedLook ?? {})) expect(Object.keys(DOME_LOOK), `${key}.${field}`).toContain(field);
    }
  });

  it('keeps the evening exactly as it was tuned in round 1', () => {
    const dusk = skyInfo('the_sky_is_on_fire');
    expect(dusk?.suggestedGrade).toEqual({ exposure: 0.7, contrast: 1.06, saturation: 1.04, warmth: 0.08 });
    expect(dusk?.suggestedDomeExposure ?? 0).toBe(0);
    expect(dusk?.suggestedLook).toBeUndefined();
  });
});

describe('mirrors per tier', () => {
  it('render a view behind the car on Medium and up, small and at a reduced rate below Ultra', () => {
    expect(QUALITY_TIERS.low.mirrors).toBeNull();
    for (const name of ['medium', 'high', 'ultra'] as const) {
      const m = QUALITY_TIERS[name].mirrors;
      expect(m, name).not.toBeNull();
      expect(m!.width * m!.height, name).toBeLessThanOrEqual(512 * 256);
      expect(m!.every, name).toBeGreaterThanOrEqual(1);
    }
    expect(QUALITY_TIERS.medium.mirrors!.every).toBeGreaterThanOrEqual(2);
  });
});
