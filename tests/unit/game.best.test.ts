import { describe, expect, it } from 'vitest';
import { bestLapStorageKey, type BestLap, type BestLapKey, decodeBestLap, encodeBestLap, loadBestLap, saveBestLap, type GameStore } from '../../src/game';

const KEY: BestLapKey = { routeId: 'lake-mirolo', length: 5348.5, splitCount: 3 };
const LAP: BestLap = { time: 241.37, splits: [40.2, 110.9, 190.05], setAt: 1_800_000_000_000 };

describe('best lap record', () => {
  it('survives encoding and decoding', () => {
    expect(decodeBestLap(encodeBestLap(KEY, LAP), KEY)).toEqual(LAP);
  });

  it('is refused for another route, another length or another set of split points', () => {
    const raw = encodeBestLap(KEY, LAP);
    expect(decodeBestLap(raw, { ...KEY, routeId: 'beech-forest' })).toBeNull();
    expect(decodeBestLap(raw, { ...KEY, length: 5400 })).toBeNull();
    expect(decodeBestLap(raw, { ...KEY, splitCount: 4 })).toBeNull();
    // the same road measured a fraction of a metre differently is still the same road
    expect(decodeBestLap(raw, { ...KEY, length: 5348.9 })).toEqual(LAP);
  });

  it('is refused when it is malformed or impossible', () => {
    expect(decodeBestLap(null, KEY)).toBeNull();
    expect(decodeBestLap('', KEY)).toBeNull();
    expect(decodeBestLap('{', KEY)).toBeNull();
    expect(decodeBestLap('42', KEY)).toBeNull();
    const tamper = (change: Record<string, unknown>): string => JSON.stringify({ ...JSON.parse(encodeBestLap(KEY, LAP)), ...change });
    expect(decodeBestLap(tamper({ v: 2 }), KEY)).toBeNull();
    expect(decodeBestLap(tamper({ time: 'fast' }), KEY)).toBeNull();
    expect(decodeBestLap(tamper({ time: 3 }), KEY)).toBeNull(); // 5.3 km in three seconds
    expect(decodeBestLap(tamper({ splits: [40, 30, 190] }), KEY)).toBeNull(); // out of order
    expect(decodeBestLap(tamper({ splits: [40, 110, 300] }), KEY)).toBeNull(); // after the finish
    expect(decodeBestLap(tamper({ splits: [40, null, 190] }), KEY)).toBeNull();
  });

  it('is stored under a key of its route and read back from it', () => {
    const data = new Map<string, string>();
    const store: GameStore = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
    expect(loadBestLap(store, KEY)).toBeNull();
    expect(saveBestLap(store, KEY, LAP)).toBe(true);
    expect([...data.keys()]).toEqual([bestLapStorageKey('lake-mirolo')]);
    expect(loadBestLap(store, KEY)).toEqual(LAP);
  });

  it('copes with storage that is missing or throws', () => {
    expect(loadBestLap(null, KEY)).toBeNull();
    expect(saveBestLap(null, KEY, LAP)).toBe(false);
    const broken: GameStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadBestLap(broken, KEY)).toBeNull();
    expect(saveBestLap(broken, KEY, LAP)).toBe(false);
  });
});
