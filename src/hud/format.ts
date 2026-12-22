/**
 * Pure formatting for the HUD: speed and distance in either unit system, gear and drive-mode
 * labels, and the performance readout. No DOM, unit-tested in Node.
 */
import type { FrameStats, QualityTierName } from '../app/types';
import type { HudUnits } from './types';

export const MPS_TO_KMH = 3.6;
export const MPS_TO_MPH = 2.2369362920544025;
export const METRES_PER_MILE = 1609.344;
export const FEET_PER_METRE = 3.280839895013123;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Speed magnitude in the display unit (km/h or mph). */
export function speedIn(mps: number, units: HudUnits): number {
  if (!Number.isFinite(mps)) return 0;
  return Math.abs(mps) * (units === 'mph' ? MPS_TO_MPH : MPS_TO_KMH);
}

/** Whole-number speed readout, clamped to three digits. */
export function formatSpeed(mps: number, units: HudUnits): string {
  return String(Math.min(999, Math.round(speedIn(mps, units))));
}

export function unitLabel(units: HudUnits): string {
  return units === 'mph' ? 'mph' : 'km/h';
}

export interface DistanceText {
  readonly value: string;
  readonly unit: string;
}

/**
 * A road distance as a short readout.
 * Metric: metres to the nearest 10 (5 under 100 m) below a kilometre, then kilometres.
 * Imperial: feet to the nearest 50 (10 under 100 ft) below a tenth of a mile, then miles.
 */
export function formatDistance(metres: number, units: HudUnits): DistanceText {
  const m = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  if (units === 'mph') {
    const miles = m / METRES_PER_MILE;
    if (miles < 0.095) {
      const feet = m * FEET_PER_METRE;
      const step = feet >= 100 ? 50 : 10;
      const rounded = Math.round(feet / step) * step;
      if (rounded < 500) return { value: String(rounded), unit: 'ft' };
    }
    if (miles < 9.95) return { value: Math.max(0.1, miles).toFixed(1), unit: 'mi' };
    return { value: String(Math.round(miles)), unit: 'mi' };
  }
  if (m < 995) {
    const step = m >= 100 ? 10 : 5;
    const rounded = Math.round(m / step) * step;
    if (rounded < 1000) return { value: String(rounded), unit: 'm' };
  }
  const km = m / 1000;
  if (km < 9.95) return { value: Math.max(1, km).toFixed(1), unit: 'km' };
  return { value: String(Math.round(km)), unit: 'km' };
}

/** Distance of the route already driven and its total, for labels such as "0.8 / 2.1 km". */
export function formatRouteLength(metres: number, units: HudUnits): DistanceText {
  const m = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  if (units === 'mph') return { value: (m / METRES_PER_MILE).toFixed(1), unit: 'mi' };
  return { value: (m / 1000).toFixed(1), unit: 'km' };
}

/** Gear label: -1 → R, 0 → N, 1.. → the number; strings pass through (upper-cased, two characters). */
export function formatGear(gear: number | string): string {
  if (typeof gear === 'string') {
    const text = gear.trim().toUpperCase();
    return text === '' ? '–' : text.slice(0, 2);
  }
  if (!Number.isFinite(gear)) return '–';
  const g = Math.round(gear);
  if (g < 0) return 'R';
  if (g === 0) return 'N';
  return String(Math.min(g, 99));
}

/** Drive-mode chip text: trimmed, single-spaced, at most 14 characters ('' hides the chip). */
export function formatMode(mode: string): string {
  if (typeof mode !== 'string') return '';
  return mode.trim().replace(/\s+/g, ' ').slice(0, 14);
}

/** Damage as a whole percentage, 0..100. */
export function damagePercent(damage01: number): number {
  return Math.round(clamp01(damage01) * 100);
}

/** 0 = hidden, 1 = light, 2 = heavy, 3 = critical. The indicator only appears from level 1. */
export function damageLevel(damage01: number): 0 | 1 | 2 | 3 {
  const d = clamp01(damage01);
  if (d < 0.005) return 0;
  if (d < 0.4) return 1;
  if (d < 0.75) return 2;
  return 3;
}

/** Milliseconds with one decimal ("16.7"), or "n/a" when unavailable. */
export function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'n/a';
  return ms >= 100 ? String(Math.round(ms)) : ms.toFixed(1);
}

/** Whole frames per second ("60"), "–" before the first measurement. */
export function formatFps(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return '–';
  return String(Math.round(Math.min(999, fps)));
}

/** Render scale as a percentage of native resolution ("85%"). */
export function formatScale(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return '–';
  return `${Math.round(scale * 100)}%`;
}

const TIER_LABELS: Readonly<Record<QualityTierName, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  ultra: 'Ultra',
};

export function tierLabel(tier: QualityTierName): string {
  return TIER_LABELS[tier] ?? String(tier);
}

/** Frame-time grade: good ≤ 17.5 ms (60 fps), ok ≤ 34 ms (30 fps), else slow. */
export function frameTimeGrade(frameMs: number): 'good' | 'ok' | 'slow' {
  if (!Number.isFinite(frameMs) || frameMs <= 0) return 'good';
  if (frameMs <= 17.5) return 'good';
  if (frameMs <= 34) return 'ok';
  return 'slow';
}

export interface PerfText {
  readonly fps: string;
  readonly frame: string;
  readonly gpu: string;
  readonly backend: string;
  readonly tier: string;
  readonly scale: string;
  readonly grade: 'good' | 'ok' | 'slow';
}

/** The pieces of the compact performance line: "60 fps · 16.7 ms · GPU 4.2 ms · WebGPU · High · 100%". */
export function perfText(stats: Pick<FrameStats, 'fps' | 'frameMs' | 'gpuMs' | 'backend' | 'tier' | 'renderScale'>): PerfText {
  const gpu = formatMs(stats.gpuMs);
  return {
    fps: `${formatFps(stats.fps)} fps`,
    frame: `${formatMs(stats.frameMs)}${formatMs(stats.frameMs) === 'n/a' ? '' : ' ms'}`,
    gpu: `GPU ${gpu}${gpu === 'n/a' ? '' : ' ms'}`,
    backend: stats.backend,
    tier: tierLabel(stats.tier),
    scale: formatScale(stats.renderScale),
    grade: frameTimeGrade(stats.frameMs),
  };
}

/** Loading fraction → integer percent, clamped to [0, 100]; NaN counts as 0. */
export function progressPercent(fraction: number): number {
  return Math.round(clamp01(fraction) * 100);
}

/** How long a flash message stays up, scaled gently with its length (ms). */
export function flashDurationMs(message: string): number {
  return Math.min(4200, 1500 + 34 * message.length);
}

/** A drive time as "m:ss", or "h:mm:ss" from an hour up. */
export function formatDuration(seconds: number): string {
  // (a sum of frame times that should be a whole second lands a hair under it)
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds + 1e-4) : 0;
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = s < 10 ? `0${s}` : String(s);
  if (h === 0) return `${m}:${ss}`;
  return `${h}:${m < 10 ? `0${m}` : m}:${ss}`;
}

/** Whole seconds left on a countdown, never below 1 while it is still running. */
export function countdownSeconds(secondsRemaining: number): number {
  if (!Number.isFinite(secondsRemaining)) return 0;
  return Math.max(0, Math.ceil(secondsRemaining - 1e-6));
}
