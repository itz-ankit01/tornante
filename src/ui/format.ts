/**
 * Pure formatting for the HUD (unit-tested in Node).
 */
import type { CameraMode, QualityTierName, RenderBackend } from '../app/types';

/** Whole km/h, never negative zero, clamped to a sane display range. */
export function formatSpeed(kmh: number): string {
  if (!Number.isFinite(kmh)) return '0';
  const rounded = Math.round(Math.min(999, Math.abs(kmh)));
  return String(rounded);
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

/** Compact counts: 950 → "950", 12 400 → "12.4k", 2 300 000 → "2.3M". */
export function formatCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '–';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

const CAMERA_LABELS: Readonly<Record<CameraMode, string>> = {
  tpv: 'Chase',
  fpv: 'Cockpit',
  roadside: 'Roadside',
};

export function cameraLabel(mode: CameraMode): string {
  return CAMERA_LABELS[mode] ?? mode;
}

const TIER_LABELS: Readonly<Record<QualityTierName, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  ultra: 'Ultra',
};

export function tierLabel(tier: QualityTierName): string {
  return TIER_LABELS[tier] ?? tier;
}

export function backendLabel(backend: RenderBackend): string {
  return backend;
}

/** Loading fraction → integer percent, clamped to [0, 100]; NaN counts as 0. */
export function progressPercent(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.round(Math.min(1, Math.max(0, fraction)) * 100);
}

/** Frame-time colour class: good ≤ 17.5 ms (60 fps), ok ≤ 34 ms (30 fps), else slow. */
export function frameTimeGrade(frameMs: number): 'good' | 'ok' | 'slow' {
  if (!Number.isFinite(frameMs) || frameMs <= 0) return 'good';
  if (frameMs <= 17.5) return 'good';
  if (frameMs <= 34) return 'ok';
  return 'slow';
}

/** Keyboard reference shown in the first-run hint, in display order. */
export const CONTROL_HINTS: readonly (readonly [keys: string, action: string])[] = [
  ['W / ↑', 'Throttle'],
  ['S / ↓', 'Brake · reverse'],
  ['A D / ← →', 'Steer'],
  ['Space', 'Brake (ABS)'],
  ['C', 'Camera'],
  ['P', 'Autopilot'],
  ['Q', 'Quality'],
  ['H', 'Hide HUD'],
  ['R', 'Reset car'],
];

/** How long a flash message stays fully visible, scaled gently with its length (ms). */
export function flashDurationMs(message: string): number {
  const base = 1400;
  const perChar = 35;
  return Math.min(4000, base + perChar * message.length);
}
