import { describe, expect, it } from 'vitest';
import {
  bestLapStorageKey,
  createGameSession,
  decodeBestLap,
  type GameEvent,
  type GameFrame,
  type GameRoute,
  type GameSession,
  type GameStore,
  type LapSummary,
  rateLap,
  splitPoints,
} from '../../src/game';

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

const LENGTH = 1200;
const START = 64;
const GRID = 60;
const HALF_WIDTH = 3.4;

const ROUTE: GameRoute = {
  id: 'test-loop',
  name: 'Test loop',
  length: LENGTH,
  closed: true,
  startDistance: START,
  gridDistance: GRID,
  landmarks: [
    { name: 'Line', distance: START },
    { name: 'Wood', distance: START + 300 },
    { name: 'Bridge', distance: START + 700 },
    { name: 'Hill', distance: START + 1000 },
  ],
};

function memoryStore(): GameStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

interface Driver {
  readonly session: GameSession;
  readonly events: GameEvent[];
  position: number;
  /** drives `metres` along the route at `speed` m/s, in frames of `dt` seconds */
  drive(metres: number, speed?: number, extra?: Partial<GameFrame>): void;
  /** lets `seconds` pass without moving */
  wait(seconds: number, extra?: Partial<GameFrame>): void;
  laps(): LapSummary[];
}

function driver(store: GameStore | null = null, at = GRID, now = () => 1_000_000): Driver {
  const session = createGameSession({ route: ROUTE, store, now });
  const events: GameEvent[] = [];
  session.onEvent((event) => events.push(event));
  const dt = 1 / 60;
  const wrap = (d: number): number => ((d % LENGTH) + LENGTH) % LENGTH;
  const d: Driver = {
    session,
    events,
    position: at,
    drive(metres, speed = 30, extra = {}) {
      const step = speed * dt * Math.sign(metres);
      const frames = Math.round(Math.abs(metres) / Math.abs(step));
      for (let i = 0; i < frames; i++) {
        d.position = wrap(d.position + step);
        session.update({ dt, routeDistance: d.position, lateral: HALF_WIDTH / 2, halfWidth: HALF_WIDTH, speedMps: speed * Math.sign(metres), autopilot: false, ...extra });
      }
    },
    wait(seconds, extra = {}) {
      const frames = Math.round(seconds / dt);
      for (let i = 0; i < frames; i++) {
        session.update({ dt, routeDistance: d.position, lateral: HALF_WIDTH / 2, halfWidth: HALF_WIDTH, speedMps: 0, autopilot: false, ...extra });
      }
    },
    laps: () => events.flatMap((event) => (event.type === 'lap' ? [event.summary] : [])),
  };
  return d;
}

// ---------------------------------------------------------------------------------------------
// tour
// ---------------------------------------------------------------------------------------------

describe('tour', () => {
  it('does nothing before a mode is started', () => {
    const d = driver();
    expect(d.session.phase).toBe('idle');
    d.drive(LENGTH + 100);
    expect(d.events).toEqual([]);
    expect(d.session.lapTime).toBe(0);
  });

  it('sums up a lap when the car comes round to the line: time, average and top speed', () => {
    const d = driver();
    d.session.startTour(GRID);
    expect(d.session.mode).toBe('tour');
    expect(d.session.phase).toBe('running');
    d.drive(600, 20);
    d.drive(500, 40);
    expect(d.laps()).toEqual([]);
    d.drive(120, 20); // over the line (the lap is 1204 m from the grid)
    const [lap] = d.laps();
    expect(lap).toBeDefined();
    expect(lap!.mode).toBe('tour');
    expect(lap!.lap).toBe(1);
    expect(lap!.full).toBe(true);
    expect(lap!.distance).toBeCloseTo(LENGTH + (START - GRID), 0);
    // 600 m at 20, 500 m at 40, the last 104 m at 20
    expect(lap!.time).toBeCloseTo(600 / 20 + 500 / 40 + 104 / 20, 1);
    expect(lap!.averageMps).toBeCloseTo(lap!.distance / lap!.time, 6);
    expect(lap!.topSpeedMps).toBe(40);
    expect(lap!.offRoad).toBe(0);
    expect(lap!.resets).toBe(0);
    expect(lap!.rating).toBe('clean');
    expect(lap!.best).toBeNull();
    expect(lap!.splits).toEqual([]);
    // the next lap is under way, with the clock already running from the line
    expect(d.session.lap).toBe(2);
    expect(d.session.phase).toBe('running');
    expect(d.session.lapTime).toBeGreaterThan(0);
    expect(d.session.lapTime).toBeLessThan(1.2);
    expect(d.session.lastSummary).toBe(lap);
  });

  it('times the line crossing inside the frame, not at its end', () => {
    const a = driver(null, START);
    a.session.startTour(START);
    const b = createGameSession({ route: ROUTE });
    const laps: LapSummary[] = [];
    b.onEvent((event) => void (event.type === 'lap' && laps.push(event.summary)));
    b.startTour(START);
    // the same lap at 30 m/s, once in frames of 1/60 s and once in coarse frames of 0.25 s
    a.drive(LENGTH + 30, 30);
    let position = START;
    for (let i = 0; i < 170; i++) {
      position = (position + 7.5) % LENGTH;
      b.update({ dt: 0.25, routeDistance: position, lateral: 0, halfWidth: HALF_WIDTH, speedMps: 30, autopilot: false });
    }
    expect(a.laps()[0]!.time).toBeCloseTo(LENGTH / 30, 2);
    expect(laps[0]!.time).toBeCloseTo(LENGTH / 30, 2);
  });

  it('counts moments off the road once each, and ignores a wheel over the edge', () => {
    const d = driver();
    d.session.startTour(GRID);
    d.drive(100);
    d.drive(30, 30, { lateral: HALF_WIDTH + 1.5 }); // one second off: counts
    d.drive(100);
    d.drive(4, 30, { lateral: HALF_WIDTH + 1.5 }); // 0.13 s: does not
    d.drive(100);
    d.drive(60, 30, { lateral: -(HALF_WIDTH + 3) }); // the other side
    d.drive(900);
    const [lap] = d.laps();
    expect(lap!.offRoad).toBe(2);
    expect(lap!.rating).toBe('tidy');
  });

  it('counts resets and impacts and resets the counts for the next lap', () => {
    const d = driver();
    d.session.startTour(GRID);
    d.drive(300);
    d.session.noteReset();
    d.session.noteReset();
    d.session.noteImpact();
    d.session.noteImpact();
    d.drive(950);
    const [first] = d.laps();
    expect(first!.resets).toBe(2);
    expect(first!.impacts).toBe(2);
    expect(first!.rating).toBe('rough');
    d.drive(LENGTH + 10);
    const second = d.laps()[1]!;
    expect(second.lap).toBe(2);
    expect(second.resets).toBe(0);
    expect(second.impacts).toBe(0);
    expect(second.rating).toBe('clean');
    expect(second.time).toBeCloseTo(LENGTH / 30, 1);
  });

  it('marks a lap joined part of the way round', () => {
    const d = driver(null, START + 900);
    d.session.startTour(START + 900);
    d.drive(320);
    const [lap] = d.laps();
    expect(lap!.full).toBe(false);
    expect(lap!.distance).toBeCloseTo(300, -1);
    // and the lap after it is a full one
    d.drive(LENGTH);
    expect(d.laps()[1]!.full).toBe(true);
  });

  it('says so once when the car drives the wrong way, and the lap still needs every metre', () => {
    const d = driver();
    d.session.startTour(GRID);
    d.drive(200);
    d.drive(-120); // back over where it came from
    expect(d.events.filter((event) => event.type === 'wrongWay').length).toBe(1);
    d.drive(-30);
    expect(d.events.filter((event) => event.type === 'wrongWay').length).toBe(1);
    expect(d.laps()).toEqual([]);
    d.drive(150 + LENGTH - 200 - 10); // forward again, to 10 m short of the line
    expect(d.laps()).toEqual([]);
    d.drive(20);
    expect(d.laps().length).toBe(1);
  });

  it('does not count a jump ahead, and tells the app once', () => {
    const d = driver();
    d.session.startTour(GRID);
    d.drive(100);
    d.position = START + 500; // a short cut
    d.drive(30);
    expect(d.events.filter((event) => event.type === 'offCourse').length).toBe(1);
    // a reset from there goes back to where the route was left, not on from the short cut
    expect(d.session.resetTarget(d.position)).toBeCloseTo(GRID + 100, 0);
    expect(d.session.resetTarget(GRID + 80)).toBeCloseTo(GRID + 80, 6);
    d.drive(700); // on round and over the line: no lap, the first 400 m were never driven
    expect(d.laps()).toEqual([]);
    expect(d.events.filter((event) => event.type === 'offCourse').length).toBe(1);
    expect(d.events.filter((event) => event.type === 'wrongWay').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// time trial
// ---------------------------------------------------------------------------------------------

describe('time trial', () => {
  it('counts down three, two, one, holds the car, then starts the clock', () => {
    const d = driver();
    d.session.startTrial();
    expect(d.session.mode).toBe('trial');
    expect(d.session.phase).toBe('countdown');
    expect(d.session.holdCar).toBe(true);
    expect(d.events).toEqual([{ type: 'countdown', seconds: 3 }]);
    d.wait(1.02);
    d.wait(1);
    expect(d.events.map((event) => (event.type === 'countdown' ? event.seconds : event.type))).toEqual([3, 2, 1]);
    expect(d.session.countdown).toBeGreaterThan(0.9);
    expect(d.session.lapTime).toBe(0);
    d.wait(1);
    expect(d.events.at(-1)).toEqual({ type: 'go' });
    expect(d.session.phase).toBe('running');
    expect(d.session.holdCar).toBe(false);
    expect(d.session.countdown).toBe(0);
    d.wait(0.5);
    expect(d.session.lapTime).toBeCloseTo(0.5, 1);
  });

  function trialLap(d: Driver, speed: number, extra: Partial<GameFrame> = {}): LapSummary {
    d.position = GRID;
    d.session.startTrial();
    d.wait(3.05);
    const before = d.laps().length;
    d.drive(LENGTH + (START - GRID) + speed / 20, speed, extra);
    const lap = d.laps()[before];
    if (lap === undefined) throw new Error('the trial lap did not finish');
    return lap;
  }

  it('takes split times in order and finishes with a result; the first clean lap is the best', () => {
    const store = memoryStore();
    const d = driver(store);
    const lap = trialLap(d, 30);
    const splits = splitPoints(ROUTE);
    expect(splits.map((split) => split.name)).toEqual(['Wood', 'Bridge', 'Hill']);
    const seen = d.events.flatMap((event) => (event.type === 'split' ? [event] : []));
    expect(seen.map((event) => event.index)).toEqual([0, 1, 2]);
    expect(seen.map((event) => event.split.name)).toEqual(['Wood', 'Bridge', 'Hill']);
    // 4 m of run-up from the grid, then each split at its offset, at 30 m/s
    expect(seen[0]!.split.time).toBeCloseTo((4 + 300) / 30, 1);
    expect(seen[2]!.split.time).toBeCloseTo((4 + 1000) / 30, 1);
    expect(seen.every((event) => event.split.delta === null)).toBe(true);

    expect(lap.mode).toBe('trial');
    expect(lap.time).toBeCloseTo((LENGTH + 4) / 30, 1);
    expect(lap.splits.map((split) => split.name)).toEqual(['Wood', 'Bridge', 'Hill']);
    expect(lap.best).toEqual({ time: lap.time, previous: null, isNew: true });
    expect(lap.unrecorded).toBeNull();
    expect(d.session.phase).toBe('finished');
    expect(d.session.lapTime).toBe(lap.time);
    expect(d.session.best?.time).toBe(lap.time);

    // kept in the store, readable by a new session
    const raw = store.data.get(bestLapStorageKey(ROUTE.id)) ?? null;
    expect(decodeBestLap(raw, { routeId: ROUTE.id, length: LENGTH, splitCount: 3 })?.time).toBe(lap.time);
    expect(createGameSession({ route: ROUTE, store }).best?.time).toBe(lap.time);

    // nothing more happens after the finish until the next start
    const count = d.events.length;
    d.drive(200);
    expect(d.events.length).toBe(count);
  });

  it('compares the next lap with the best one, split by split', () => {
    const store = memoryStore();
    const d = driver(store);
    const first = trialLap(d, 30);
    d.events.length = 0;
    const slower = trialLap(d, 25);
    const splits = d.events.flatMap((event) => (event.type === 'split' ? [event.split] : []));
    expect(splits.length).toBe(3);
    for (const split of splits) expect(split.delta).toBeGreaterThan(0);
    expect(splits[0]!.delta).toBeCloseTo(304 / 25 - 304 / 30, 1);
    expect(slower.best).toEqual({ time: first.time, previous: first.time, isNew: false });
    expect(d.session.best?.time).toBe(first.time);

    d.events.length = 0;
    const faster = trialLap(d, 40);
    const quick = d.events.flatMap((event) => (event.type === 'split' ? [event.split] : []));
    for (const split of quick) expect(split.delta).toBeLessThan(0);
    expect(faster.best).toEqual({ time: faster.time, previous: first.time, isNew: true });
    expect(d.session.best?.time).toBe(faster.time);
    expect(d.session.splitDelta).toBeLessThan(0);
  });

  it('does not record a lap the autopilot drove part of', () => {
    const store = memoryStore();
    const d = driver(store);
    d.position = GRID;
    d.session.startTrial();
    d.wait(3.05);
    d.drive(400, 30, { autopilot: true });
    d.drive(LENGTH - 400 + 10, 60);
    const [lap] = d.laps();
    expect(lap!.assisted).toBe(true);
    expect(lap!.unrecorded).toBe('autopilot');
    expect(lap!.best).toBeNull();
    expect(d.session.best).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it('keeps the clock running through a reset, and a reset cannot gain ground', () => {
    const d = driver();
    d.position = GRID;
    d.session.startTrial();
    d.wait(3.05);
    d.drive(500, 30);
    const time = d.session.lapTime;
    // the car leaves the road and asks to be put back 200 m further on: it goes back to 500 m
    const target = d.session.resetTarget(GRID + 700);
    expect(target).toBeCloseTo(GRID + 500, 0);
    d.session.noteReset();
    d.position = target;
    d.wait(2);
    expect(d.session.lapTime).toBeCloseTo(time + 2, 1);
    d.drive(LENGTH - 500 + 10, 30);
    const [lap] = d.laps();
    expect(lap!.resets).toBe(1);
    expect(lap!.time).toBeCloseTo((LENGTH + 4) / 30 + 2, 0);
  });

  it('cannot be finished by turning round at the start and crossing the line backwards', () => {
    const d = driver();
    d.position = GRID;
    d.session.startTrial();
    d.wait(3.05);
    d.drive(30);
    d.drive(-80);
    d.drive(120);
    expect(d.laps()).toEqual([]);
    expect(d.session.phase).toBe('running');
  });

  it('ignores a stored best lap that belongs to another road', () => {
    const store = memoryStore();
    const d = driver(store);
    trialLap(d, 30);
    const longer: GameRoute = { ...ROUTE, length: LENGTH + 40 };
    expect(createGameSession({ route: longer, store }).best).toBeNull();
    const fewer: GameRoute = { ...ROUTE, landmarks: ROUTE.landmarks.slice(0, 3) };
    expect(createGameSession({ route: fewer, store }).best).toBeNull();
  });

  it('a new start throws away the lap under way', () => {
    const d = driver();
    d.position = GRID;
    d.session.startTrial();
    d.wait(3.05);
    d.drive(400);
    d.session.noteReset();
    d.position = GRID;
    d.session.startTrial();
    expect(d.session.phase).toBe('countdown');
    expect(d.session.lapTime).toBe(0);
    d.wait(3.05);
    d.drive(LENGTH + 10);
    expect(d.laps()[0]!.resets).toBe(0);
  });
});

describe('rating', () => {
  it('is clean with nothing, tidy with a little, rough with more', () => {
    expect(rateLap(0, 0, 0)).toBe('clean');
    expect(rateLap(1, 0, 1)).toBe('tidy');
    expect(rateLap(2, 1, 0)).toBe('rough');
  });
});
