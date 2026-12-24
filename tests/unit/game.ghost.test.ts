import { describe, expect, it } from 'vitest';
import { createGhostRecorder, decodeGhost, encodeGhost, ghostAt, type GhostLap, type GhostPlace, ghostPoints, ghostTime, loadGhost, raceLink, RACE_PARAM, saveGhost } from '../../src/game';

const LENGTH = 5348.5;
const place = (): GhostPlace => ({ offset: 0, lateral: 0, drift: 0, finished: false });

/** a lap with speeds between 12 and 36 m/s, driven at 60 frames a second */
function drive(): { lap: GhostLap; truth: { t: number; s: number; lat: number }[] } {
  const rec = createGhostRecorder(LENGTH);
  const truth: { t: number; s: number; lat: number }[] = [];
  let s = -4;
  let t = 0;
  while (true) {
    const v = Math.min(3 + 5 * t, 24 + 12 * Math.sin(s / 130));
    const lat = 1.6 * Math.sin(s / 90);
    rec.record(Math.max(0, s), t, lat);
    truth.push({ t, s, lat });
    if (s + v / 60 >= LENGTH) {
      const lap = rec.finish(t + (LENGTH - s) / v, lat);
      expect(lap).not.toBeNull();
      return { lap: lap!, truth };
    }
    s += v / 60;
    t += 1 / 60;
  }
}

describe('ghost', () => {
  const { lap, truth } = drive();

  it('follows the lap it recorded and never rolls backwards', () => {
    let last = -10;
    for (const p of truth) {
      const g = ghostAt(lap, LENGTH, p.t, 4, place());
      expect(g.offset).toBeGreaterThanOrEqual(last - 1e-9);
      last = g.offset;
      if (p.s > 80) {
        expect(Math.abs(g.offset - p.s)).toBeLessThan(0.8);
        expect(Math.abs(g.lateral - p.lat)).toBeLessThan(0.15);
      }
    }
    expect(ghostAt(lap, LENGTH, 0, 4, place()).offset).toBe(-4);
    expect(ghostAt(lap, LENGTH, ghostTime(lap) + 1, 4, place()).finished).toBe(true);
  });

  it('fits a link and comes back the same', () => {
    const code = encodeGhost(lap);
    expect(code.length).toBeLessThan(600);
    const back = decodeGhost(code, LENGTH)!;
    expect(ghostTime(back)).toBeCloseTo(ghostTime(lap), 1);
    back.times.forEach((t, i) => expect(Math.abs(t - lap.times[i]!)).toBeLessThan(0.011));
    const url = new URL(raceLink('https://example.com/play/?tier=low#x', lap, 'day'));
    expect(url.pathname).toBe('/play/');
    expect([...url.searchParams.keys()]).toEqual(['mood', RACE_PARAM]);
    expect(decodeGhost(url.searchParams.get(RACE_PARAM), LENGTH)).toEqual(back);
  });

  it('refuses codes that are damaged, from another road or impossibly quick', () => {
    const code = encodeGhost(lap);
    for (const bad of [null, '', 'x', code.slice(1), `${code.slice(0, -1)}!`, 'A'.repeat(code.length)]) expect(decodeGhost(bad, LENGTH)).toBeNull();
    expect(decodeGhost(code, 3000)).toBeNull();
    const n = ghostPoints(LENGTH);
    expect(decodeGhost(encodeGhost({ times: Array.from({ length: n }, (_, i) => i * 0.1), lateral: Array(n).fill(0) }), LENGTH)).toBeNull();
  });

  it('gives no ghost for a lap it did not see whole', () => {
    const rec = createGhostRecorder(LENGTH);
    rec.record(0, 0, 0);
    rec.record(900, 30, 0);
    expect(rec.finish(200, 0)).toBeNull();
  });

  it('is kept only beside the best lap it belongs to', () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    saveGhost(store, 'r', lap);
    expect(loadGhost(store, 'r', LENGTH, ghostTime(lap))).not.toBeNull();
    expect(loadGhost(store, 'r', LENGTH, ghostTime(lap) - 1)).toBeNull();
    expect(loadGhost(store, 'r', LENGTH, null)).toBeNull();
  });
});
