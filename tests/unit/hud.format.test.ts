import { describe, expect, it } from 'vitest';
import {
  FEET_PER_METRE,
  METRES_PER_MILE,
  MPS_TO_KMH,
  MPS_TO_MPH,
  clamp01,
  countdownSeconds,
  damageLevel,
  damagePercent,
  flashDurationMs,
  formatDistance,
  formatFps,
  formatGear,
  formatMode,
  formatMs,
  formatRouteLength,
  formatScale,
  formatSpeed,
  frameTimeGrade,
  perfText,
  progressPercent,
  speedIn,
  tierLabel,
  unitLabel,
  formatDuration,
} from '../../src/hud/format';

describe('hud/format — speed', () => {
  it('converts m/s to the display unit', () => {
    expect(speedIn(10, 'kmh')).toBeCloseTo(36, 10);
    expect(speedIn(10, 'mph')).toBeCloseTo(22.369, 3);
    expect(MPS_TO_KMH / MPS_TO_MPH).toBeCloseTo(1.609344, 6);
  });

  it('shows the magnitude: reversing never reads as a negative speed', () => {
    expect(speedIn(-5, 'kmh')).toBeCloseTo(18, 10);
    expect(formatSpeed(-5, 'kmh')).toBe('18');
    expect(formatSpeed(-0, 'kmh')).toBe('0');
  });

  it('rounds to whole numbers and clamps to three digits', () => {
    expect(formatSpeed(27.7, 'kmh')).toBe('100');
    expect(formatSpeed(27.7, 'mph')).toBe('62');
    expect(formatSpeed(1000, 'kmh')).toBe('999');
  });

  it('treats non-finite input as standstill', () => {
    expect(formatSpeed(Number.NaN, 'kmh')).toBe('0');
    expect(formatSpeed(Number.POSITIVE_INFINITY, 'mph')).toBe('0');
    expect(speedIn(Number.NaN, 'kmh')).toBe(0);
  });

  it('labels the units', () => {
    expect(unitLabel('kmh')).toBe('km/h');
    expect(unitLabel('mph')).toBe('mph');
  });
});

describe('hud/format — distance', () => {
  it('uses metres below a kilometre, to the nearest 10 (5 under 100 m)', () => {
    expect(formatDistance(0, 'kmh')).toEqual({ value: '0', unit: 'm' });
    expect(formatDistance(42, 'kmh')).toEqual({ value: '40', unit: 'm' });
    expect(formatDistance(47.6, 'kmh')).toEqual({ value: '50', unit: 'm' });
    expect(formatDistance(238, 'kmh')).toEqual({ value: '240', unit: 'm' });
    expect(formatDistance(994, 'kmh')).toEqual({ value: '990', unit: 'm' });
  });

  it('switches to kilometres without ever showing "1000 m"', () => {
    expect(formatDistance(996, 'kmh')).toEqual({ value: '1.0', unit: 'km' });
    expect(formatDistance(1000, 'kmh')).toEqual({ value: '1.0', unit: 'km' });
    expect(formatDistance(1249, 'kmh')).toEqual({ value: '1.2', unit: 'km' });
    expect(formatDistance(9940, 'kmh')).toEqual({ value: '9.9', unit: 'km' });
    expect(formatDistance(12_400, 'kmh')).toEqual({ value: '12', unit: 'km' });
  });

  it('uses feet below a tenth of a mile, then miles', () => {
    expect(formatDistance(10, 'mph')).toEqual({ value: '30', unit: 'ft' });
    expect(formatDistance(100, 'mph')).toEqual({ value: '350', unit: 'ft' });
    expect(formatDistance(0.09 * METRES_PER_MILE, 'mph')).toEqual({ value: '0.1', unit: 'mi' });
    expect(formatDistance(0.3 * METRES_PER_MILE, 'mph')).toEqual({ value: '0.3', unit: 'mi' });
    expect(formatDistance(2.46 * METRES_PER_MILE, 'mph')).toEqual({ value: '2.5', unit: 'mi' });
    expect(formatDistance(14.2 * METRES_PER_MILE, 'mph')).toEqual({ value: '14', unit: 'mi' });
  });

  it('never shows 500 ft or more — that is already a tenth of a mile', () => {
    for (let feet = 440; feet <= 540; feet += 4) {
      const text = formatDistance(feet / FEET_PER_METRE, 'mph');
      if (text.unit === 'ft') expect(Number(text.value)).toBeLessThan(500);
      else expect(text).toEqual({ value: '0.1', unit: 'mi' });
    }
  });

  it('clamps negative and non-finite distances to zero', () => {
    expect(formatDistance(-30, 'kmh')).toEqual({ value: '0', unit: 'm' });
    expect(formatDistance(Number.NaN, 'mph')).toEqual({ value: '0', unit: 'ft' });
  });

  it('formats route lengths with one decimal', () => {
    expect(formatRouteLength(1340, 'kmh')).toEqual({ value: '1.3', unit: 'km' });
    expect(formatRouteLength(3000, 'kmh')).toEqual({ value: '3.0', unit: 'km' });
    expect(formatRouteLength(3000, 'mph')).toEqual({ value: '1.9', unit: 'mi' });
    expect(formatRouteLength(Number.NaN, 'kmh')).toEqual({ value: '0.0', unit: 'km' });
  });
});

describe('hud/format — gear, mode, damage', () => {
  it('maps gear numbers to R, N and the forward gears', () => {
    expect(formatGear(-1)).toBe('R');
    expect(formatGear(-3)).toBe('R');
    expect(formatGear(0)).toBe('N');
    expect(formatGear(1)).toBe('1');
    expect(formatGear(7)).toBe('7');
    expect(formatGear(3.6)).toBe('4');
    expect(formatGear(Number.NaN)).toBe('–');
  });

  it('passes ready-made gear labels through, trimmed and upper-cased', () => {
    expect(formatGear('d')).toBe('D');
    expect(formatGear(' p ')).toBe('P');
    expect(formatGear('drive')).toBe('DR');
    expect(formatGear('')).toBe('–');
  });

  it('tidies the drive-mode text', () => {
    expect(formatMode('  Sport  ')).toBe('Sport');
    expect(formatMode('Grand   touring')).toBe('Grand touring');
    expect(formatMode('A very long mode name')).toBe('A very long mo');
    expect(formatMode('')).toBe('');
  });

  it('only reports damage once there is some', () => {
    expect(damageLevel(0)).toBe(0);
    expect(damageLevel(0.004)).toBe(0);
    expect(damageLevel(0.01)).toBe(1);
    expect(damageLevel(0.4)).toBe(2);
    expect(damageLevel(0.75)).toBe(3);
    expect(damageLevel(4)).toBe(3);
    expect(damageLevel(Number.NaN)).toBe(0);
    expect(damagePercent(0.637)).toBe(64);
    expect(damagePercent(-1)).toBe(0);
    expect(damagePercent(2)).toBe(100);
  });
});

describe('hud/format — performance line and misc', () => {
  it('formats frame times, fps and scale', () => {
    expect(formatMs(16.666)).toBe('16.7');
    expect(formatMs(123.4)).toBe('123');
    expect(formatMs(null)).toBe('n/a');
    expect(formatMs(0)).toBe('n/a');
    expect(formatFps(59.6)).toBe('60');
    expect(formatFps(0)).toBe('–');
    expect(formatScale(0.85)).toBe('85%');
    expect(formatScale(0)).toBe('–');
    expect(tierLabel('ultra')).toBe('Ultra');
  });

  it('grades the frame time against 60 and 30 fps', () => {
    expect(frameTimeGrade(16.7)).toBe('good');
    expect(frameTimeGrade(25)).toBe('ok');
    expect(frameTimeGrade(40)).toBe('slow');
    expect(frameTimeGrade(Number.NaN)).toBe('good');
  });

  it('builds the pieces of the performance line', () => {
    const text = perfText({ fps: 60.2, frameMs: 16.61, gpuMs: 4.24, backend: 'WebGPU', tier: 'high', renderScale: 1 });
    expect(text).toEqual({ fps: '60 fps', frame: '16.6 ms', gpu: 'GPU 4.2 ms', backend: 'WebGPU', tier: 'High', scale: '100%', grade: 'good' });
    const noGpu = perfText({ fps: 28, frameMs: 35.7, gpuMs: null, backend: 'WebGL2', tier: 'low', renderScale: 0.7 });
    expect(noGpu.gpu).toBe('GPU n/a');
    expect(noGpu.grade).toBe('slow');
    expect(noGpu.scale).toBe('70%');
  });

  it('clamps fractions and percentages', () => {
    expect(clamp01(-2)).toBe(0);
    expect(clamp01(0.4)).toBe(0.4);
    expect(clamp01(9)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(progressPercent(0.426)).toBe(43);
    expect(progressPercent(2)).toBe(100);
    expect(progressPercent(Number.NaN)).toBe(0);
  });

  it('keeps longer flash messages up a little longer, within bounds', () => {
    expect(flashDurationMs('Hi')).toBeLessThan(flashDurationMs('Autopilot disengaged'));
    expect(flashDurationMs('x'.repeat(500))).toBe(4200);
  });

  it('formats a drive time as minutes and seconds, and hours once there are any', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(9.4)).toBe('0:09');
    expect(formatDuration(59.99)).toBe('0:59');
    expect(formatDuration(60)).toBe('1:00');
    expect(formatDuration(134)).toBe('2:14');
    expect(formatDuration(3599)).toBe('59:59');
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3725)).toBe('1:02:05');
    // a sum of sixtieths that should be exactly ten seconds
    let total = 0;
    for (let i = 0; i < 600; i++) total += 1 / 60;
    expect(formatDuration(total)).toBe('0:10');
    expect(formatDuration(-5)).toBe('0:00');
    expect(formatDuration(Number.NaN)).toBe('0:00');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('0:00');
  });

  it('counts a recovery countdown in whole seconds, never showing 0 while it runs', () => {
    expect(countdownSeconds(5)).toBe(5);
    expect(countdownSeconds(4.2)).toBe(5);
    expect(countdownSeconds(0.01)).toBe(1);
    expect(countdownSeconds(0)).toBe(0);
    expect(countdownSeconds(-1)).toBe(0);
    expect(countdownSeconds(Number.NaN)).toBe(0);
  });
});
