import { describe, expect, it } from 'vitest';
import { countLabel, formatClock, formatDelta, formatLapTime, MODE_LABEL, MODE_OBJECTIVE } from '../../src/game';

describe('lap time text', () => {
  it('formats a finished lap as minutes, seconds and hundredths', () => {
    expect(formatLapTime(0)).toBe('0:00.00');
    expect(formatLapTime(9.994)).toBe('0:09.99');
    expect(formatLapTime(9.996)).toBe('0:10.00');
    expect(formatLapTime(59.999)).toBe('1:00.00');
    expect(formatLapTime(252.38)).toBe('4:12.38');
    expect(formatLapTime(725.05)).toBe('12:05.05');
    expect(formatLapTime(Number.NaN)).toBe('0:00.00');
    expect(formatLapTime(-3)).toBe('0:00.00');
  });

  it('formats the running clock in tenths, never ahead of the time', () => {
    expect(formatClock(0)).toBe('0:00.0');
    expect(formatClock(0.99)).toBe('0:00.9');
    expect(formatClock(59.99)).toBe('0:59.9');
    expect(formatClock(60)).toBe('1:00.0');
    expect(formatClock(252.38)).toBe('4:12.3');
    expect(formatClock(Number.POSITIVE_INFINITY)).toBe('0:00.0');
  });

  it('formats a difference with its sign', () => {
    expect(formatDelta(-0.42)).toBe('\u22120.42');
    expect(formatDelta(1.068)).toBe('+1.07');
    expect(formatDelta(0)).toBe('+0.00');
    expect(formatDelta(-0.001)).toBe('+0.00');
    expect(formatDelta(-12.5)).toBe('\u221212.50');
    expect(formatDelta(Number.NaN)).toBe('');
  });

  it('counts in words', () => {
    expect(countLabel(0, 'time', 'times')).toBe('None');
    expect(countLabel(1, 'time', 'times')).toBe('1 time');
    expect(countLabel(4, 'time', 'times')).toBe('4 times');
  });

  it('names each mode and says what to do in it', () => {
    expect(MODE_LABEL.tour).toBe('Tour');
    expect(MODE_LABEL.trial).toBe('Time trial');
    expect(MODE_OBJECTIVE.tour).toMatch(/start line/);
    expect(MODE_OBJECTIVE.trial).toMatch(/clock/);
  });
});
