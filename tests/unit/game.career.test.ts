import { describe, expect, it } from 'vitest';
import { CAREER_STORAGE_KEY, CHALLENGES, createCareer, createOvertakeCounter, type LapSummary, type MedalEvent, PAINTS } from '../../src/game';

const memory = () => {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};
const lap = (over: Partial<LapSummary> = {}): LapSummary => ({
  mode: 'tour', lap: 1, routeName: 'x', time: 300, distance: 5300, full: true, averageMps: 17, topSpeedMps: 40, offRoad: 0, resets: 0, impacts: 0,
  assisted: false, rating: 'clean', splits: [], best: null, unrecorded: null, ...over,
});

describe('challenges', () => {
  it('gives medals once, unlocks paint, and remembers both', () => {
    const store = memory();
    const career = createCareer({ store });
    const events: MedalEvent[] = [];
    career.onMedal((e) => events.push(e));
    career.noteLap(lap(), 'dusk');
    expect(events.map((e) => `${e.challenge.id}:${e.medal}`)).toEqual(['laps:bronze', 'clean:bronze', 'skies:bronze']);
    expect(events.flatMap((e) => e.unlocked.map((p) => p.id))).toEqual(['granite', 'lake']);
    career.noteLap(lap({ rating: 'rough' }), 'dusk');
    expect(career.medals).toBe(3);
    expect(career.setPaint('lake')).toBe(true);
    expect(career.setPaint('aurum')).toBe(false);
    const again = createCareer({ store });
    expect(again.medals).toBe(3);
    expect(again.paint.id).toBe('lake');
  });

  it('gives nothing for laps the autopilot drove or that were joined half way', () => {
    const career = createCareer();
    career.noteLap(lap({ assisted: true }), 'dusk');
    career.noteLap(lap({ full: false }), 'dusk');
    career.drive({ dt: 1, speedMps: 70, offRoad: false, autopilot: true });
    expect(career.medals).toBe(0);
  });

  it('wins every medal between two figures at once: a fast first lap is gold', () => {
    const career = createCareer();
    career.noteLap(lap({ mode: 'trial', time: 205 }), 'dusk');
    expect(career.status().find((s) => s.challenge.id === 'trial')).toMatchObject({ won: 3, next: null, progress: 1 });
  });

  it('counts a best lap set before there were medals', () => {
    expect(createCareer({ bestLap: 245 }).status().find((s) => s.challenge.id === 'trial')?.won).toBe(2);
  });

  it('starts the drive without a mistake again after a hit or a wheel off the road', () => {
    const career = createCareer();
    const drive = (seconds: number, offRoad = false): void => career.drive({ dt: seconds, speedMps: 20, offRoad, autopilot: false });
    const won = (): number => career.status().find((s) => s.challenge.id === 'smooth')!.won;
    drive(90);
    career.noteMistake();
    drive(90);
    drive(0.1, true);
    drive(90);
    expect(won()).toBe(0);
    drive(15);
    expect(won()).toBe(1);
  });

  it('counts each place and each sky once', () => {
    const career = createCareer();
    expect(career.notePhoto('A')).toBe(true);
    expect(career.notePhoto('A')).toBe(false);
    career.noteLap(lap(), 'day');
    career.noteLap(lap(), 'day');
    expect(career.status().find((s) => s.challenge.id === 'skies')?.value).toBe('1');
  });

  it('starts afresh from a damaged record and never keeps a locked paint', () => {
    for (const raw of ['{', 'null', '{"v":2}', '{"v":1,"figures":{"laps":"9"},"paint":"aurum","skies":7}']) {
      const store = memory();
      store.setItem(CAREER_STORAGE_KEY, raw);
      const career = createCareer({ store });
      expect(career.medals).toBe(0);
      expect(career.paint.id).toBe('pine');
    }
  });

  it('can unlock every paint, with targets that get harder', () => {
    expect(Math.max(...PAINTS.map((p) => p.medals))).toBeLessThanOrEqual(CHALLENGES.length * 3);
    for (const c of CHALLENGES) {
      const [a, b, d] = c.targets;
      expect(c.unit === 'lapTime' ? a > b && b > d : a < b && b < d, c.id).toBe(true);
    }
  });
});

describe('overtakes', () => {
  const car = (s: number, over: object = {}) => ({ id: 1, dir: 1 as const, s, v: 15, jumped: false, ...over });
  it('counts a car going the same way as it falls behind, also across the start line', () => {
    const o = createOvertakeCounter(1000);
    expect(o.update(0.1, 990, 30, [car(995)])).toBe(0);
    expect(o.update(0.1, 994, 30, [car(996)])).toBe(0);
    expect(o.update(0.1, 998, 30, [car(997.5)])).toBe(1);
    expect(o.update(0.1, 2, 30, [car(998)])).toBe(0);
  });
  it('does not count oncoming cars, a reset past a car, or the same car straight away again', () => {
    const o = createOvertakeCounter(1000);
    o.update(0.1, 100, 30, [car(102, { dir: -1 })]);
    expect(o.update(0.1, 103, 30, [car(101, { dir: -1 })])).toBe(0);
    o.update(0.1, 100, 30, [car(120)]);
    expect(o.update(0.1, 125, 30, [car(120)])).toBe(0);
    o.update(0.1, 200, 30, [car(201)]);
    expect(o.update(0.1, 203, 30, [car(202)])).toBe(1);
    o.update(0.1, 204, 10, [car(205)]);
    expect(o.update(0.1, 208, 30, [car(206)])).toBe(0);
  });
});
