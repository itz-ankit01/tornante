/**
 * Text for the game modes: lap times, differences, the one-line objective of a mode. Pure.
 */
import type { GameMode } from './types';

const MINUS = '\u2212';

function finite(seconds: number): number {
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/** "4:12.38" (minutes, seconds, hundredths), for a finished lap or a split. */
export function formatLapTime(seconds: number): string {
  const hundredths = Math.round(finite(seconds) * 100);
  const minutes = Math.floor(hundredths / 6000);
  const rest = hundredths - minutes * 6000;
  const whole = Math.floor(rest / 100);
  const frac = rest - whole * 100;
  return `${minutes}:${whole < 10 ? '0' : ''}${whole}.${frac < 10 ? '0' : ''}${frac}`;
}

/** "4:12.3" (tenths), for the running clock: hundredths would only flicker. */
export function formatClock(seconds: number): string {
  const tenths = Math.floor(finite(seconds) * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = tenths - minutes * 600;
  const whole = Math.floor(rest / 10);
  return `${minutes}:${whole < 10 ? '0' : ''}${whole}.${rest - whole * 10}`;
}

/** "−0.42" faster, "+1.07" slower, against a reference time. */
export function formatDelta(seconds: number): string {
  if (!Number.isFinite(seconds)) return '';
  const hundredths = Math.round(Math.abs(seconds) * 100);
  const whole = Math.floor(hundredths / 100);
  const frac = hundredths - whole * 100;
  const sign = seconds < 0 && hundredths > 0 ? MINUS : '+';
  return `${sign}${whole}.${frac < 10 ? '0' : ''}${frac}`;
}

export const MODE_LABEL: Readonly<Record<GameMode, string>> = Object.freeze({ tour: 'Tour', trial: 'Time trial' });

/** What the player is asked to do, in one sentence. */
export const MODE_OBJECTIVE: Readonly<Record<GameMode, string>> = Object.freeze({
  tour: 'Drive the loop from place to place. Cross the start line again to finish the lap.',
  trial: 'One lap against the clock from a standing start. Beat your best.',
});

/** "1 time" / "3 times" style counts for the summary. */
export function countLabel(count: number, one: string, many: string): string {
  const n = Math.max(0, Math.round(count));
  return n === 0 ? 'None' : `${n} ${n === 1 ? one : many}`;
}
