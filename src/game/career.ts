/**
 * What the player works towards: eight challenges with a bronze, a silver and a gold medal each,
 * and the garage's paints, which medals unlock. Kept in the browser (localStorage).
 *
 * Only driving by hand counts; the autopilot earns nothing (a photo may be taken with it on).
 * Pure: no DOM, no three.js. The app feeds it (src/app/play.ts, src/app/photo.ts) and shows it
 * (src/app/garage.ts).
 */
import { formatLapTime } from './format';
import type { GameStore, LapSummary } from './types';

export const CAREER_STORAGE_KEY = 'game.career';

export type ChallengeId = 'laps' | 'clean' | 'trial' | 'speed' | 'overtakes' | 'smooth' | 'skies' | 'postcards';
export type Medal = 'bronze' | 'silver' | 'gold';
export const MEDALS: readonly Medal[] = Object.freeze(['bronze', 'silver', 'gold']);
export const MEDAL_LABEL: Readonly<Record<Medal, string>> = Object.freeze({ bronze: 'Bronze', silver: 'Silver', gold: 'Gold' });

type Unit = 'count' | 'lapTime' | 'kmh' | 'km';

export interface Challenge {
  readonly id: ChallengeId;
  readonly name: string;
  readonly goal: string;
  readonly unit: Unit;
  /** bronze, silver, gold */
  readonly targets: readonly [number, number, number];
}

/**
 * The lap times come from the road itself: driven at 0.33 g in the bends a lap takes about 4:27,
 * at 0.5 g 3:37, at 0.7 g 3:05 (and at the car's limit 2:41).
 */
export const CHALLENGES: readonly Challenge[] = Object.freeze([
  { id: 'laps', name: 'Round the lake', goal: 'Finish full laps', unit: 'count', targets: [1, 5, 20] },
  { id: 'clean', name: 'Not a scratch', goal: 'Finish laps without a contact, a reset or a wheel off the road', unit: 'count', targets: [1, 3, 10] },
  { id: 'trial', name: 'Against the clock', goal: 'Set a time trial lap', unit: 'lapTime', targets: [310, 250, 210] },
  { id: 'speed', name: 'Flat out', goal: 'Reach a top speed', unit: 'kmh', targets: [140, 175, 205] },
  { id: 'overtakes', name: 'Coming through', goal: 'Overtake other cars', unit: 'count', targets: [5, 25, 100] },
  { id: 'smooth', name: 'Smooth hands', goal: 'Drive this far without a contact or leaving the road', unit: 'km', targets: [2, 6, 15] },
  { id: 'skies', name: 'Five skies', goal: 'Finish a lap in different times of day', unit: 'count', targets: [1, 3, 5] },
  { id: 'postcards', name: 'Postcards', goal: 'Take photos at different places round the lake', unit: 'count', targets: [1, 4, 7] },
] satisfies Challenge[]);

export interface Paint {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  /** medals needed */
  readonly medals: number;
}

export const DEFAULT_PAINT_ID = 'pine';
/** The first is the car's own paint, as its model has it (`color` only draws its swatch). */
export const PAINTS: readonly Paint[] = Object.freeze([
  { id: DEFAULT_PAINT_ID, name: 'Pine', color: '#0b5f45', medals: 0 },
  { id: 'chalk', name: 'Chalk', color: '#d8d9d6', medals: 0 },
  { id: 'night', name: 'Night', color: '#0b0c10', medals: 0 },
  { id: 'granite', name: 'Granite', color: '#5a6066', medals: 1 },
  { id: 'lake', name: 'Lake', color: '#0b3f8f', medals: 3 },
  { id: 'cherry', name: 'Cherry', color: '#8f0a12', medals: 5 },
  { id: 'larch', name: 'Larch', color: '#c9a010', medals: 8 },
  { id: 'ember', name: 'Ember', color: '#c93f08', medals: 11 },
  { id: 'gentian', name: 'Gentian', color: '#3b1a86', medals: 14 },
  { id: 'glacier', name: 'Glacier', color: '#3f93b0', medals: 18 },
  { id: 'aurum', name: 'Aurum', color: '#a87a2c', medals: 24 },
]);

export interface ChallengeStatus {
  readonly challenge: Challenge;
  /** medals won, 0..3 */
  readonly won: number;
  /** the player's figure so far ("3", "4:12.38", "162 km/h"), or '' before the first */
  readonly value: string;
  /** the next medal's target, or '' once gold is won */
  readonly target: string;
  readonly next: Medal | null;
  /** 0..1 towards the next medal */
  readonly progress: number;
}

export interface MedalEvent {
  readonly challenge: Challenge;
  readonly medal: Medal;
  /** paints this medal unlocked */
  readonly unlocked: readonly Paint[];
}

export interface CareerDrive {
  /** simulated seconds (0 while held) */
  readonly dt: number;
  readonly speedMps: number;
  readonly offRoad: boolean;
  readonly autopilot: boolean;
}

export interface Career {
  readonly medals: number;
  readonly maxMedals: number;
  readonly paint: Paint;
  status(): ChallengeStatus[];
  /** the challenge closest to its next medal, for "what next" lines; null when all are gold */
  nearest(): ChallengeStatus | null;
  unlocked(paint: Paint): boolean;
  /** Returns false when the paint is still locked or unknown. */
  setPaint(id: string): boolean;
  drive(frame: CareerDrive): void;
  /** a contact, or the car put back on the road: the run without a mistake starts again */
  noteMistake(): void;
  noteLap(summary: LapSummary, mood: string): void;
  noteOvertake(): void;
  /** returns true when this place had no photo yet */
  notePhoto(place: string): boolean;
  save(): void;
  onMedal(cb: (event: MedalEvent) => void): () => void;
}

interface CareerRecord {
  v: 1;
  figures: Record<string, number>;
  skies: string[];
  places: string[];
  paint: string;
}

/** simulated seconds between saves while a long-distance figure grows */
const SAVE_EVERY_S = 10;
/** slower than this is standing about, not a drive without a mistake, m/s */
const SMOOTH_MIN_SPEED = 5;

const MAX_LIST = 32;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((s): s is string => typeof s === 'string' && s.length < 64))].slice(0, MAX_LIST) : [];

function load(store: GameStore | null): CareerRecord {
  const blank: CareerRecord = { v: 1, figures: {}, skies: [], places: [], paint: DEFAULT_PAINT_ID };
  try {
    const raw = store?.getItem(CAREER_STORAGE_KEY) ?? null;
    if (raw === null) return blank;
    const value = JSON.parse(raw) as Partial<Record<keyof CareerRecord, unknown>> | null;
    if (value === null || typeof value !== 'object' || value.v !== 1) return blank;
    const figures = (typeof value.figures === 'object' && value.figures !== null ? value.figures : {}) as Record<string, unknown>;
    for (const { id } of CHALLENGES) {
      const n = figures[id];
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) blank.figures[id] = n;
    }
    blank.skies = strings(value.skies);
    blank.places = strings(value.places);
    if (typeof value.paint === 'string') blank.paint = value.paint;
    return blank;
  } catch {
    return blank; // storage blocked or a damaged record: a fresh start
  }
}

export function formatFigure(unit: Unit, value: number): string {
  if (unit === 'lapTime') return formatLapTime(value);
  if (unit === 'kmh') return `${Math.floor(value)} km/h`;
  if (unit === 'km') return `${(Math.floor(value * 10) / 10).toFixed(1)} km`;
  return String(Math.floor(value));
}

/** Medals won with a figure: more is better, except for a lap time. */
export function medalsFor(challenge: Challenge, value: number | undefined): number {
  if (value === undefined) return 0;
  return challenge.targets.filter((t) => (challenge.unit === 'lapTime' ? value <= t : value >= t)).length;
}

export function createCareer(options: { readonly store?: GameStore | null; readonly bestLap?: number | null } = {}): Career {
  const store = options.store ?? null;
  const record = load(store);
  const figures = record.figures;
  // a best lap set before there were medals counts
  if (options.bestLap != null && !(figures.trial !== undefined && figures.trial <= options.bestLap)) figures.trial = options.bestLap;
  const listeners = new Set<(event: MedalEvent) => void>();
  let run = 0;
  let sinceSave = 0;

  const wonIn = (c: Challenge): number => medalsFor(c, figures[c.id]);
  const total = (): number => CHALLENGES.reduce((n, c) => n + wonIn(c), 0);
  const find = (id: string): Paint | undefined => PAINTS.find((p) => p.id === id);
  if ((find(record.paint)?.medals ?? Number.POSITIVE_INFINITY) > total()) record.paint = DEFAULT_PAINT_ID;

  const save = (): void => {
    sinceSave = 0;
    try {
      store?.setItem(CAREER_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // storage blocked or full: the medals last for this visit
    }
  };

  /** A new figure, kept if it is better; medals it wins are announced one by one. */
  const put = (id: ChallengeId, value: number, saveNow = true): void => {
    const c = CHALLENGES.find((x) => x.id === id)!;
    const old = figures[id];
    if (!(value > 0 && value < Number.POSITIVE_INFINITY) || (old !== undefined && (c.unit === 'lapTime' ? value >= old : value <= old))) return;
    const before = wonIn(c);
    const medalsBefore = total();
    figures[id] = value;
    const after = wonIn(c);
    if (saveNow || after > before) save();
    for (let i = before; i < after; i++) {
      const count = medalsBefore + (i - before) + 1;
      const event: MedalEvent = { challenge: c, medal: MEDALS[i]!, unlocked: PAINTS.filter((p) => p.medals === count) };
      for (const cb of Array.from(listeners)) cb(event);
    }
  };
  const add = (id: ChallengeId): void => put(id, (figures[id] ?? 0) + 1);

  const statusOf = (challenge: Challenge): ChallengeStatus => {
    const value = figures[challenge.id];
    const won = wonIn(challenge);
    const target = challenge.targets[won];
    const progress = target === undefined ? 1 : value === undefined ? 0 : challenge.unit === 'lapTime' ? target / value : value / target;
    return {
      challenge,
      won,
      value: value === undefined ? '' : formatFigure(challenge.unit, value),
      target: target === undefined ? '' : formatFigure(challenge.unit, target),
      next: MEDALS[won] ?? null,
      progress: Math.min(1, Math.max(0, progress)),
    };
  };

  return {
    get medals() {
      return total();
    },
    maxMedals: CHALLENGES.length * MEDALS.length,
    get paint() {
      return find(record.paint) ?? PAINTS[0]!;
    },
    status: () => CHALLENGES.map(statusOf),
    nearest(): ChallengeStatus | null {
      const open = CHALLENGES.map(statusOf).filter((s) => s.next !== null);
      return open.reduce<ChallengeStatus | null>((best, s) => (best === null || s.progress > best.progress ? s : best), null);
    },
    unlocked: (paint) => total() >= paint.medals,
    setPaint(id: string): boolean {
      const paint = find(id);
      if (paint === undefined || total() < paint.medals) return false;
      record.paint = id;
      save();
      return true;
    },
    drive(frame: CareerDrive): void {
      if (!(frame.dt > 0)) return;
      if (frame.autopilot || frame.offRoad) {
        run = 0;
        return;
      }
      if (!Number.isFinite(frame.speedMps)) return;
      put('speed', Math.floor(frame.speedMps * 3.6), false);
      if (frame.speedMps >= SMOOTH_MIN_SPEED) {
        run += frame.speedMps * frame.dt;
        put('smooth', run / 1000, false);
      }
      sinceSave += frame.dt;
      if (sinceSave >= SAVE_EVERY_S) save();
    },
    noteMistake(): void {
      run = 0;
    },
    noteLap(summary: LapSummary, mood: string): void {
      if (summary.assisted || !summary.full) return;
      add('laps');
      if (summary.rating === 'clean') add('clean');
      if (summary.mode === 'trial') put('trial', summary.time);
      if (!record.skies.includes(mood)) {
        record.skies.push(mood);
        put('skies', record.skies.length);
      }
    },
    noteOvertake: () => add('overtakes'),
    notePhoto(place: string): boolean {
      if (record.places.includes(place)) return false;
      record.places.push(place);
      put('postcards', record.places.length);
      return true;
    },
    save,
    onMedal(cb): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

/** Another car as the overtake counter sees it (traffic/sim.ts TrafficCarState fits). */
export interface OvertakeCar {
  readonly id: number;
  readonly dir: 1 | -1;
  /** road distance, metres */
  readonly s: number;
  readonly v: number;
  readonly jumped: boolean;
}

/** closer than this along the road the other car is being passed, not jumped past, metres */
const OVERTAKE_RANGE = 40;
/** the same car counts again only after this long, seconds */
const OVERTAKE_AGAIN_S = 60;

/** Counts cars going the player's way that fall from in front of the player to behind. */
export function createOvertakeCounter(length: number): { update(dt: number, distance: number, speedMps: number, cars: readonly OvertakeCar[]): number } {
  const ahead = new Map<number, number>();
  const counted = new Map<number, number>();
  let time = 0;
  return {
    update(dt, distance, speedMps, cars): number {
      if (!(dt > 0)) return 0;
      time += dt;
      let passed = 0;
      for (const car of cars) {
        let gap = (car.s - distance) % length;
        if (gap > length / 2) gap -= length;
        if (gap < -length / 2) gap += length;
        const before = ahead.get(car.id);
        if (car.dir !== 1 || car.jumped || Math.abs(gap) > OVERTAKE_RANGE) {
          ahead.delete(car.id);
          continue;
        }
        ahead.set(car.id, gap);
        // (a reset or a restart moves the player further than any frame of driving does)
        if (before === undefined || before <= 0 || gap > 0 || before - gap > 5 || speedMps <= car.v || speedMps < 5) continue;
        if (time - (counted.get(car.id) ?? Number.NEGATIVE_INFINITY) < OVERTAKE_AGAIN_S) continue;
        counted.set(car.id, time);
        passed += 1;
      }
      return passed;
    },
  };
}
