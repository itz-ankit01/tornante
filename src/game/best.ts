/**
 * The player's best time-trial lap per route, kept in the browser (localStorage).
 *
 * A record only counts for the route it was set on: the route id, its length to the metre and
 * the number of split points must all match, so a best lap never survives a change of the road.
 */
import type { GameStore } from './types';

export interface BestLap {
  /** seconds */
  readonly time: number;
  /** seconds from the start of the lap at each split point */
  readonly splits: readonly number[];
  /** when it was set, milliseconds since the epoch */
  readonly setAt: number;
}

export interface BestLapKey {
  readonly routeId: string;
  readonly length: number;
  readonly splitCount: number;
}

interface BestLapRecord {
  v: 1;
  route: string;
  length: number;
  time: number;
  splits: number[];
  setAt: number;
}

export const BEST_LAP_PREFIX = 'game.trial.best.';
/** nobody laps in under this many seconds per kilometre (360 km/h): such a record is corrupt */
const MIN_SECONDS_PER_KM = 10;

export function bestLapStorageKey(routeId: string): string {
  return `${BEST_LAP_PREFIX}${routeId}`;
}

export function encodeBestLap(key: BestLapKey, lap: BestLap): string {
  const record: BestLapRecord = { v: 1, route: key.routeId, length: Math.round(key.length), time: lap.time, splits: [...lap.splits], setAt: lap.setAt };
  return JSON.stringify(record);
}

/** Validates a stored record against the route as it is now; anything else yields null. */
export function decodeBestLap(raw: string | null, key: BestLapKey): BestLap | null {
  if (raw === null || raw === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Partial<Record<keyof BestLapRecord, unknown>>;
  if (r.v !== 1 || r.route !== key.routeId) return null;
  if (typeof r.length !== 'number' || Math.abs(r.length - key.length) > 1) return null;
  if (typeof r.time !== 'number' || !Number.isFinite(r.time)) return null;
  if (r.time < (key.length / 1000) * MIN_SECONDS_PER_KM) return null;
  if (!Array.isArray(r.splits) || r.splits.length !== key.splitCount) return null;
  let last = 0;
  for (const split of r.splits as unknown[]) {
    if (typeof split !== 'number' || !Number.isFinite(split) || split < last || split > r.time) return null;
    last = split;
  }
  const setAt = typeof r.setAt === 'number' && Number.isFinite(r.setAt) ? r.setAt : 0;
  return { time: r.time, splits: r.splits as number[], setAt };
}

export function loadBestLap(store: GameStore | null, key: BestLapKey): BestLap | null {
  if (store === null) return null;
  try {
    return decodeBestLap(store.getItem(bestLapStorageKey(key.routeId)), key);
  } catch {
    return null; // storage blocked: no best lap
  }
}

/** Best effort: returns false when storage is unavailable. */
export function saveBestLap(store: GameStore | null, key: BestLapKey, lap: BestLap): boolean {
  if (store === null) return false;
  try {
    store.setItem(bestLapStorageKey(key.routeId), encodeBestLap(key, lap));
    return true;
  } catch {
    return false;
  }
}
