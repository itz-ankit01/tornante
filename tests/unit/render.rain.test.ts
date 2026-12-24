import { describe, expect, it } from 'vitest';
import { Matrix4, PerspectiveCamera, Vector3 } from 'three/webgpu';
import { createRain, dropPosition, MAX_RAIN_STREAKS, RAIN, wrap } from '../../src/render/rain';
import { QUALITY_TIERS } from '../../src/config/quality';
import { isLakeMood, LAKE_MOOD_LABELS, LAKE_MOOD_NAMES, LAKE_MOODS, LAKE_SCENES, lakeWeather, parseLakeMood } from '../../src/config/scene-lake';
import { DOME_SKY_LUX } from '../../src/render/sky-analysis';

describe('falling rain', () => {
  it('wraps into the box from either side', () => {
    expect(wrap(5, 4)).toBeCloseTo(1, 9);
    expect(wrap(-1, 4)).toBeCloseTo(3, 9);
    expect(wrap(0, 4)).toBe(0);
  });

  it('keeps every drop where it is in the world while the box travels with the camera', () => {
    const size = RAIN.box;
    const seed: [number, number, number] = [0.31, 0.62, 0.17];
    const offset: [number, number, number] = [0.4, -3.1, 0.2];
    const a = dropPosition(seed, offset, [0, 1, 0], size);
    // the camera moves less than the distance to the drop's face of the box: the drop stays put
    const b = dropPosition(seed, offset, [1.5, 1.2, -2], size);
    for (let i = 0; i < 3; i++) expect(b[i]).toBeCloseTo(a[i]!, 9);
  });

  it('always draws a drop inside the box round its centre', () => {
    const size = RAIN.box;
    for (const centre of [[0, 0, 0], [1234.5, 87.2, -998.1], [-40, 3, 77]] as [number, number, number][]) {
      for (let k = 0; k < 50; k++) {
        const p = dropPosition([(k * 0.137) % 1, (k * 0.291) % 1, (k * 0.733) % 1], [k * 0.7, -k * 2.3, k * 0.1], centre, size);
        for (let i = 0; i < 3; i++) expect(Math.abs(p[i]! - centre[i]!)).toBeLessThanOrEqual(size[i]! / 2 + 1e-9);
      }
    }
  });

  it('falls, drifts and streaks against a still camera; drops sit on the glass only in the cabin', () => {
    const rain = createRain(0.75, QUALITY_TIERS.medium.rain);
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 2000);
    const frame = { camera, dt: 1 / 60, sky: { r: 0.2, g: 0.2, b: 0.21 }, beams: null, interior: 0, bufferHeight: 1080, car: null };
    for (let i = 0; i < 120; i++) rain.update(frame);
    const relative = rain.uniforms.relative.value as Vector3;
    expect(relative.y).toBeCloseTo(-RAIN.fallSpeed, 3);
    expect(rain.uniforms.screen.value).toBe(0);
    for (let i = 0; i < 5; i++) rain.update({ ...frame, interior: 1 });
    expect(rain.uniforms.screen.value).toBeCloseTo(0.75, 6);
    // sheltered (a tunnel): the glass dries off and no rain is drawn
    rain.setOpen(0);
    for (let i = 0; i < 240; i++) rain.update({ ...frame, interior: 1 });
    expect(rain.uniforms.open.value).toBeLessThan(0.01);
    expect(rain.uniforms.screen.value).toBeLessThan(0.01);
    rain.dispose();
  });

  it('leans towards a camera that drives into it', () => {
    const rain = createRain(1, QUALITY_TIERS.medium.rain);
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 2000);
    const frame = { camera, dt: 1 / 60, sky: { r: 0.2, g: 0.2, b: 0.2 }, beams: null, interior: 0, bufferHeight: 1080, car: { matrixWorld: new Matrix4(), min: new Vector3(-2, 0, -1), max: new Vector3(2, 1.4, 1) } };
    for (let i = 0; i < 120; i++) {
      camera.position.x += 25 / 60; // 90 km/h along +X
      camera.updateMatrixWorld();
      rain.update(frame);
    }
    const relative = rain.uniforms.relative.value as Vector3;
    expect(relative.x).toBeLessThan(-20);
    expect(rain.uniforms.airflow.value).toBeGreaterThan(0.95);
    // the drops on the glass run up it at speed
    const before = rain.uniforms.flow.value;
    camera.position.x += 25 / 60;
    rain.update(frame);
    expect(rain.uniforms.flow.value).toBeGreaterThan(before);
    rain.dispose();
  });

  it('draws more streaks on the higher tiers, never more than the geometry holds', () => {
    const order = ['low', 'medium', 'high', 'ultra'] as const;
    for (let i = 0; i < order.length; i++) {
      const r = QUALITY_TIERS[order[i]!].rain;
      expect(r.streaks).toBeGreaterThan(0);
      expect(r.streaks).toBeLessThanOrEqual(MAX_RAIN_STREAKS);
      if (i > 0) expect(r.streaks).toBeGreaterThan(QUALITY_TIERS[order[i - 1]!].rain.streaks);
    }
  });
});

describe('the lake’s times of day', () => {
  it('offers the evening first, then day, golden hour, rain and night, each with a label', () => {
    expect(LAKE_MOOD_NAMES).toEqual(['dusk', 'day', 'golden', 'rain', 'night']);
    for (const mood of LAKE_MOOD_NAMES) {
      expect(LAKE_MOOD_LABELS[mood].length).toBeGreaterThan(0);
      expect(isLakeMood(mood)).toBe(true);
      expect(parseLakeMood(mood.toUpperCase())).toBe(mood);
      expect(LAKE_SCENES[mood].id).toBe(`lake-mirolo-${mood}`);
    }
    expect(isLakeMood('storm')).toBe(false);
    expect(parseLakeMood('storm')).toBe('dusk');
  });

  it('rains, and is wet, only in the rain', () => {
    for (const mood of LAKE_MOOD_NAMES) {
      const weather = lakeWeather(mood);
      const scene = LAKE_SCENES[mood];
      if (mood === 'rain') {
        expect(weather.rain).toBeGreaterThan(0.3);
        expect(scene.wetness).toBeGreaterThan(0.5);
      } else {
        expect(weather.rain, mood).toBe(0);
        expect(scene.wetness, mood).toBe(0);
      }
    }
  });

  it('has the headlights on at dusk, in the rain and at night, and the beams carry the night', () => {
    expect(lakeWeather('dusk').headlights).toBe(true);
    expect(lakeWeather('rain').headlights).toBe(true);
    expect(lakeWeather('night').headlights).toBe(true);
    expect(lakeWeather('day').headlights).toBe(false);
    expect(lakeWeather('night').beams).toBeGreaterThan(lakeWeather('dusk').beams);
    // every lamp across the water is lit at night
    expect(LAKE_MOODS.night.lights).toBe(1);
  });

  it('lights the night land far less than the evening, with the moon as a key light over the sky', () => {
    const night = LAKE_SCENES.night;
    expect(night.environment.intensity).toBeLessThan(0.1);
    expect(LAKE_SCENES.dusk.environment.intensity).toBeGreaterThanOrEqual(1);
    expect(night.environment.intensity).toBeLessThan(LAKE_SCENES.dusk.environment.intensity * 0.1);
    // the moon against the night sky's own light: a key you can see, not a second sun
    const key = night.sun.illuminance / (DOME_SKY_LUX * night.environment.intensity);
    expect(key).toBeGreaterThan(1.5);
    expect(key).toBeLessThan(4);
    // and the exposure opens to meet the lamps
    expect(night.grade.exposure).toBeGreaterThan(LAKE_SCENES.dusk.grade.exposure);
  });
});
