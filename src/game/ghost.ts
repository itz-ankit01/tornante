/**
 * A lap as a ghost: when the car passed each point of the route, and how far from the centre line.
 * Small enough (about 540 characters) to travel in a link, so a friend races the lap itself and
 * not only its time. The same form keeps the player's own best lap in the browser.
 *
 * Pure: no DOM, no three.js.
 */
import type { GameStore } from './types';

/** metres of route between two points, about */
const STEP = 40;
/** the steps lateral positions are kept in, metres */
const LATERAL_UNIT = 0.05;
/** as for a best lap (best.ts): nobody drives a kilometre in less */
const MIN_SECONDS_PER_KM = 10;
const MAX_LAP_S = 3600;

export const GHOST_PREFIX = 'game.trial.ghost.';
/** the link's parameter */
export const RACE_PARAM = 'race';

export interface GhostLap {
  /** seconds on the clock at each point; the first is the start line, the last the finish */
  readonly times: readonly number[];
  /** metres right of the centre line */
  readonly lateral: readonly number[];
}

export const ghostTime = (lap: GhostLap): number => lap.times[lap.times.length - 1] ?? 0;
export const ghostPoints = (length: number): number => Math.max(2, Math.round(length / STEP) + 1);

export interface GhostRecorder {
  reset(): void;
  /** once a frame while the lap runs: metres past the start line, the lap's clock, the car's place across the road */
  record(offset: number, time: number, lateral: number): void;
  /** at the line; null when the lap was not seen from start to finish */
  finish(lapTime: number, lateral: number): GhostLap | null;
}

export function createGhostRecorder(length: number): GhostRecorder {
  const points = ghostPoints(length);
  const step = length / (points - 1);
  let times: number[] = [];
  let lateral: number[] = [];
  let last: { offset: number; time: number; lateral: number } | null = null;
  return {
    reset(): void {
      times = [];
      lateral = [];
      last = null;
    },
    record(offset: number, time: number, lat: number): void {
      const from = last ?? { offset: 0, time: 0, lateral: lat };
      // standing on the grid, or behind where the lap has got to
      if (offset > from.offset) {
        while (times.length < points - 1 && offset >= times.length * step && (times.length > 0 || offset > 0)) {
          const share = Math.min(1, Math.max(0, (times.length * step - from.offset) / (offset - from.offset)));
          times.push(from.time + (time - from.time) * share);
          lateral.push(from.lateral + (lat - from.lateral) * share);
        }
      }
      if (offset >= from.offset) last = { offset, time, lateral: lat };
    },
    finish(lapTime: number, lat: number): GhostLap | null {
      if (times.length !== points - 1 || !(lapTime > times[times.length - 1]!)) return null;
      return { times: [...times, lapTime], lateral: [...lateral, lat] };
    },
  };
}

export interface GhostPlace {
  /** metres past the start line (a little below zero before the line is crossed) */
  offset: number;
  lateral: number;
  /** metres to the right per metre forward, for the car's heading */
  drift: number;
  finished: boolean;
}

/** Where the ghost is at a time on the clock: a smooth curve through its points. */
export function ghostAt(lap: GhostLap, length: number, time: number, gridBehind: number, out: GhostPlace): GhostPlace {
  const { times, lateral } = lap;
  const n = times.length;
  const step = length / (n - 1);
  out.finished = time >= times[n - 1]!;
  out.drift = 0;
  if (time <= times[0]!) {
    // pulling away from the grid
    const share = times[0]! > 0 ? Math.max(0, time / times[0]!) : 1;
    out.offset = -gridBehind * (1 - share * share);
    out.lateral = lateral[0]!;
    return out;
  }
  if (out.finished) {
    out.offset = length;
    out.lateral = lateral[n - 1]!;
    return out;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= time) lo = mid;
    else hi = mid;
  }
  const t0 = times[lo]!, t1 = times[hi]!, h = t1 - t0;
  const u = (time - t0) / h;
  // speeds at the two ends, held to what keeps the ghost from ever rolling backwards
  const v = step / h;
  const speedAt = (i: number): number => Math.min(3 * v, i <= 0 ? v : i >= n - 1 ? v : (2 * step) / (times[i + 1]! - times[i - 1]!));
  const m0 = speedAt(lo) * h, m1 = speedAt(hi) * h;
  const u2 = u * u, u3 = u2 * u;
  out.offset = lo * step + (u3 - 2 * u2 + u) * m0 + (3 * u2 - 2 * u3) * step + (u3 - u2) * m1;
  const w = Math.min(1, Math.max(0, out.offset / step - lo));
  const s0 = (lateral[hi]! - lateral[Math.max(0, lo - 1)]!) / 2, s1 = (lateral[Math.min(n - 1, hi + 1)]! - lateral[lo]!) / 2;
  const w2 = w * w, w3 = w2 * w;
  out.lateral = (2 * w3 - 3 * w2 + 1) * lateral[lo]! + (w3 - 2 * w2 + w) * s0 + (3 * w2 - 2 * w3) * lateral[hi]! + (w3 - w2) * s1;
  out.drift = ((6 * w2 - 6 * w) * lateral[lo]! + (3 * w2 - 4 * w + 1) * s0 + (6 * w - 6 * w2) * lateral[hi]! + (3 * w2 - 2 * w) * s1) / step;
  return out;
}

/** version, then for each point the hundredths since the one before (2 bytes) and its place across the road (1) */
export function encodeGhost(lap: GhostLap): string {
  let bytes = '\u0001';
  let last = 0;
  lap.times.forEach((t, i) => {
    const at = Math.round(t * 100);
    const dt = Math.min(0xffff, Math.max(0, at - last));
    last += dt;
    const lat = Math.min(127, Math.max(-127, Math.round(lap.lateral[i]! / LATERAL_UNIT)));
    bytes += String.fromCharCode(dt >> 8, dt & 0xff, lat + 128);
  });
  return btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A ghost from a link or from storage, or null when it is damaged or belongs to another road. */
export function decodeGhost(code: string | null, length: number): GhostLap | null {
  const points = ghostPoints(length);
  if (code === null || !/^[\w-]+$/.test(code) || code.length !== Math.ceil(((1 + points * 3) * 4) / 3)) return null;
  let bytes: string;
  try {
    bytes = atob(code.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
  if (bytes.length !== 1 + points * 3 || bytes.charCodeAt(0) !== 1) return null;
  const times: number[] = [];
  const lateral: number[] = [];
  let at = 0;
  for (let i = 0; i < points; i++) {
    const o = 1 + i * 3;
    const dt = (bytes.charCodeAt(o) << 8) | bytes.charCodeAt(o + 1);
    if (dt === 0 && i > 0) return null;
    at += dt;
    times.push(at / 100);
    lateral.push((bytes.charCodeAt(o + 2) - 128) * LATERAL_UNIT);
  }
  const total = at / 100;
  if (total < (length / 1000) * MIN_SECONDS_PER_KM || total > MAX_LAP_S) return null;
  return { times, lateral };
}

/** The player's own best lap; `time` is the best lap's, so a ghost never outlives its record. */
export function loadGhost(store: GameStore | null, routeId: string, length: number, time: number | null): GhostLap | null {
  if (store === null || time === null) return null;
  try {
    const lap = decodeGhost(store.getItem(GHOST_PREFIX + routeId), length);
    return lap !== null && Math.abs(ghostTime(lap) - time) < 0.02 ? lap : null;
  } catch {
    return null;
  }
}

export function saveGhost(store: GameStore | null, routeId: string, lap: GhostLap): void {
  try {
    store?.setItem(GHOST_PREFIX + routeId, encodeGhost(lap));
  } catch {
    // storage blocked or full: the ghost lasts for this visit
  }
}

/** The link that lets a friend race a lap. `page` is the game's address; everything else in it is dropped. */
export function raceLink(page: string, lap: GhostLap, mood: string | null): string {
  const url = new URL(page);
  url.search = '';
  url.hash = '';
  if (mood !== null) url.searchParams.set('mood', mood);
  url.searchParams.set(RACE_PARAM, encodeGhost(lap));
  return url.toString();
}
