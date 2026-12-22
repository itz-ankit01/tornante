import { describe, expect, it } from 'vitest';
import { CAMERA_MODES, QUALITY_TIER_ORDER } from '../../src/app/types';
import {
  backendLabel,
  cameraLabel,
  CONTROL_HINTS,
  flashDurationMs,
  formatCount,
  formatFps,
  formatMs,
  formatScale,
  formatSpeed,
  frameTimeGrade,
  progressPercent,
  tierLabel,
} from '../../src/ui/format';

describe('formatSpeed', () => {
  it('shows whole km/h', () => {
    expect(formatSpeed(0)).toBe('0');
    expect(formatSpeed(87.6)).toBe('88');
    expect(formatSpeed(219.4)).toBe('219');
  });

  it('never shows a minus sign or junk', () => {
    expect(formatSpeed(-0.2)).toBe('0');
    expect(formatSpeed(-12)).toBe('12');
    expect(formatSpeed(Number.NaN)).toBe('0');
    expect(formatSpeed(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatSpeed(12_345)).toBe('999');
  });
});

describe('timing readouts', () => {
  it('formats milliseconds with one decimal, n/a when unavailable', () => {
    expect(formatMs(16.666)).toBe('16.7');
    expect(formatMs(4)).toBe('4.0');
    expect(formatMs(123.4)).toBe('123');
    expect(formatMs(null)).toBe('n/a');
    expect(formatMs(0)).toBe('n/a');
    expect(formatMs(Number.NaN)).toBe('n/a');
  });

  it('formats fps as an integer, dash before the first measurement', () => {
    expect(formatFps(59.94)).toBe('60');
    expect(formatFps(0)).toBe('–');
    expect(formatFps(Number.NaN)).toBe('–');
  });

  it('grades frame times against 60 and 30 fps', () => {
    expect(frameTimeGrade(8)).toBe('good');
    expect(frameTimeGrade(16.7)).toBe('good');
    expect(frameTimeGrade(25)).toBe('ok');
    expect(frameTimeGrade(50)).toBe('slow');
    expect(frameTimeGrade(0)).toBe('good');
  });

  it('formats render scale and counts', () => {
    expect(formatScale(0.85)).toBe('85%');
    expect(formatScale(1)).toBe('100%');
    expect(formatScale(0)).toBe('–');
    expect(formatCount(950)).toBe('950');
    expect(formatCount(1234)).toBe('1.23k');
    expect(formatCount(12_400)).toBe('12.4k');
    expect(formatCount(2_300_000)).toBe('2.30M');
    expect(formatCount(-1)).toBe('–');
  });
});

describe('labels', () => {
  it('names every camera mode and tier', () => {
    for (const mode of CAMERA_MODES) expect(cameraLabel(mode).length).toBeGreaterThan(2);
    expect(cameraLabel('tpv')).toBe('Chase');
    expect(cameraLabel('fpv')).toBe('Cockpit');
    for (const tier of QUALITY_TIER_ORDER) expect(tierLabel(tier)).toMatch(/^[A-Z]/);
    expect(backendLabel('WebGPU')).toBe('WebGPU');
    expect(backendLabel('WebGL2')).toBe('WebGL2');
  });

  it('documents every control from the spec in the first-run hint', () => {
    const text = CONTROL_HINTS.map(([keys, action]) => `${keys} ${action}`).join(' | ');
    for (const key of ['W', 'S', 'A', 'D', 'Space', 'C', 'P', 'Q', 'H', 'R']) expect(text).toContain(key);
  });
});

describe('loading and flash helpers', () => {
  it('clamps progress to whole percents', () => {
    expect(progressPercent(0.426)).toBe(43);
    expect(progressPercent(-1)).toBe(0);
    expect(progressPercent(7)).toBe(100);
    expect(progressPercent(Number.NaN)).toBe(0);
  });

  it('keeps flashes readable but brief', () => {
    expect(flashDurationMs('Autopilot off')).toBeGreaterThanOrEqual(1400);
    expect(flashDurationMs('x'.repeat(500))).toBe(4000);
    expect(flashDurationMs('Quality: Ultra')).toBeGreaterThan(flashDurationMs('Hi'));
  });
});
