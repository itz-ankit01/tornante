import { describe, expect, it } from 'vitest';
import { QUALITY_TIER_ORDER, type QualityTierName } from '../../src/app/types';
import {
  AUTO_TIER_MAX_AGE_MS,
  chooseTier,
  createRenderScaleController,
  FLOOR_FRAME_MS,
  isQualityTierName,
  lowerTier,
  nextTier,
  parseTier,
  percentile,
  QUALITY_TIERS,
  readStoredTier,
  renderScaleOptionsFor,
  scaleCostFactor,
  storeTier,
  TARGET_FRAME_MS,
  TIER_SOURCE_STORAGE_KEY,
  TIER_STORAGE_KEY,
} from '../../src/config/quality';

function memoryStorage(initial: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? (data[key] ?? null) : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe('QUALITY_TIERS table', () => {
  it('has an entry for every tier name, keyed by its own name', () => {
    for (const name of QUALITY_TIER_ORDER) expect(QUALITY_TIERS[name].name).toBe(name);
  });

  it('is frozen deeply (consumers read, never mutate)', () => {
    expect(Object.isFrozen(QUALITY_TIERS)).toBe(true);
    expect(Object.isFrozen(QUALITY_TIERS.high.shadows)).toBe(true);
    expect(() => {
      (QUALITY_TIERS.high.shadows as { cascades: number }).cascades = 9;
    }).toThrow();
  });

  it('scales cost and fidelity monotonically from low to ultra', () => {
    const tiers = QUALITY_TIER_ORDER.map((n) => QUALITY_TIERS[n]);
    for (let i = 1; i < tiers.length; i++) {
      const prev = tiers[i - 1]!;
      const cur = tiers[i]!;
      expect(cur.relativeCost).toBeGreaterThan(prev.relativeCost);
      expect(cur.resolution.maxPixelRatio).toBeGreaterThanOrEqual(prev.resolution.maxPixelRatio);
      expect(cur.shadows.mapSize).toBeGreaterThanOrEqual(prev.shadows.mapSize);
      expect(cur.shadows.maxFar).toBeGreaterThanOrEqual(prev.shadows.maxFar);
      expect(cur.world.drawDistance).toBeGreaterThanOrEqual(prev.world.drawDistance);
    }
    expect(QUALITY_TIERS.high.relativeCost).toBe(1);
  });

  it('follows the spec: low tier uses FXAA/SMAA without GTAO; the others use TRAA', () => {
    expect(['fxaa', 'smaa']).toContain(QUALITY_TIERS.low.antialias);
    expect(QUALITY_TIERS.low.ao).toBeNull();
    for (const name of ['medium', 'high', 'ultra'] as const) expect(QUALITY_TIERS[name].antialias).toBe('traa');
    // medium gives up GTAO and screen-space reflections for 60 fps (frame-rate lane, 2026-12-22)
    for (const name of ['high', 'ultra'] as const) {
      expect(QUALITY_TIERS[name].ao?.resolutionScale).toBeLessThanOrEqual(0.5);
      expect(QUALITY_TIERS[name].reflections).not.toBeNull();
    }
  });

  it('keeps CSM within 3–4 cascades and a few hundred metres on the shadowed tiers', () => {
    for (const name of ['medium', 'high', 'ultra'] as const) {
      const s = QUALITY_TIERS[name].shadows;
      expect(s.cascades).toBeGreaterThanOrEqual(3);
      expect(s.cascades).toBeLessThanOrEqual(4);
      expect(s.maxFar).toBeGreaterThanOrEqual(100);
      expect(s.maxFar).toBeLessThanOrEqual(400);
    }
  });

  it('gives every godrays tier a shaft shadow map and a positive volume', () => {
    for (const name of QUALITY_TIER_ORDER) {
      const shafts = QUALITY_TIERS[name].shafts;
      if (shafts.mode === 'godrays') {
        expect(shafts.shadowMapSize).toBeGreaterThan(0);
        expect(shafts.extent).toBeGreaterThan(0);
        expect(shafts.steps).toBeGreaterThanOrEqual(8);
      }
      expect(shafts.resolutionScale).toBeGreaterThan(0);
      expect(shafts.resolutionScale).toBeLessThanOrEqual(1);
    }
  });

  it('has sane render-scale bounds', () => {
    for (const name of QUALITY_TIER_ORDER) {
      const r = QUALITY_TIERS[name].resolution;
      expect(r.minScale).toBeGreaterThan(0);
      expect(r.minScale).toBeLessThanOrEqual(r.maxScale);
      expect(r.maxScale).toBeLessThanOrEqual(1);
    }
  });
});

describe('tier names', () => {
  it('cycles low → medium → high → ultra → low', () => {
    expect(nextTier('low')).toBe('medium');
    expect(nextTier('medium')).toBe('high');
    expect(nextTier('high')).toBe('ultra');
    expect(nextTier('ultra')).toBe('low');
  });

  it('parses user input leniently and rejects anything else', () => {
    expect(parseTier('HIGH')).toBe('high');
    expect(parseTier('  ultra ')).toBe('ultra');
    expect(parseTier('auto')).toBeNull();
    expect(parseTier('')).toBeNull();
    expect(parseTier(null)).toBeNull();
    expect(parseTier(3)).toBeNull();
    expect(isQualityTierName('medium')).toBe(true);
    expect(isQualityTierName('Medium')).toBe(false);
  });
});

describe('tier persistence', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    expect(readStoredTier(storage)).toBeNull();
    storeTier('ultra', storage);
    expect(storage.data[TIER_STORAGE_KEY]).toBe('ultra');
    expect(readStoredTier(storage)).toBe('ultra');
  });

  it('ignores garbage values and missing storage', () => {
    expect(readStoredTier(memoryStorage({ [TIER_STORAGE_KEY]: 'extreme' }))).toBeNull();
    expect(readStoredTier(null)).toBeNull();
    expect(() => storeTier('low', null)).not.toThrow();
  });

  it('survives storage that throws (private mode, blocked cookies)', () => {
    const hostile: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredTier(hostile)).toBeNull();
    expect(() => storeTier('high', hostile)).not.toThrow();
  });

  it("keeps the player's own choice for good", () => {
    const storage = memoryStorage();
    storeTier('medium', storage, 'user', 1_000);
    expect(storage.data[TIER_SOURCE_STORAGE_KEY]).toBe('user');
    expect(readStoredTier(storage, 1_000 + AUTO_TIER_MAX_AGE_MS * 50)).toBe('medium');
  });

  it("forgets the benchmark's choice after a few days, so one bad moment does not stick", () => {
    const storage = memoryStorage();
    storeTier('low', storage, 'auto', 5_000);
    expect(readStoredTier(storage, 5_000 + AUTO_TIER_MAX_AGE_MS - 1)).toBe('low');
    expect(readStoredTier(storage, 5_000 + AUTO_TIER_MAX_AGE_MS + 1)).toBeNull();
    // a clock that went backwards is not trusted either
    expect(readStoredTier(storage, 4_000)).toBeNull();
  });

  it('stores the benchmark as the source unless told otherwise, and reads tiers stored by older builds', () => {
    const storage = memoryStorage();
    storeTier('high', storage, undefined, 42);
    expect(storage.data[TIER_SOURCE_STORAGE_KEY]).toBe('auto:42');
    // no source key at all: a build from before the source was recorded
    expect(readStoredTier(memoryStorage({ [TIER_STORAGE_KEY]: 'ultra' }), 1e15)).toBe('ultra');
    expect(readStoredTier(memoryStorage({ [TIER_STORAGE_KEY]: 'ultra', [TIER_SOURCE_STORAGE_KEY]: 'auto:nonsense' }), 10)).toBeNull();
  });
});

describe('percentile', () => {
  it('interpolates between ranks', () => {
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([10, 20], 0.75)).toBeCloseTo(17.5);
    expect(percentile([7], 0.9)).toBe(7);
    expect(Number.isNaN(percentile([], 0.5))).toBe(true);
  });
});

describe('scaleCostFactor', () => {
  it('is 1 at full scale and falls with the pixel count, never below the share that is not pixels', () => {
    expect(scaleCostFactor(1)).toBe(1);
    expect(scaleCostFactor(0.8)).toBeLessThan(1);
    expect(scaleCostFactor(0.8)).toBeGreaterThan(0.64);
    expect(scaleCostFactor(0)).toBeGreaterThan(0.2);
    expect(scaleCostFactor(0.5)).toBeLessThan(scaleCostFactor(0.8));
  });
});

describe('chooseTier (warm-up benchmark)', () => {
  const steady = (ms: number, n = 40): number[] => Array.from({ length: n }, (_, i) => ms + ((i % 5) - 2) * 0.01);
  const HEADROOM = 0.9;
  /** the slowest measurement at `benchmark` for which `tier` still qualifies */
  const limit = (tier: QualityTierName, benchmark: QualityTierName = 'high'): number => {
    const t = QUALITY_TIERS[tier];
    return ((1000 / t.autoFps) * HEADROOM * QUALITY_TIERS[benchmark].relativeCost) / (t.relativeCost * scaleCostFactor(t.resolution.comfortScale));
  };

  it('requires of every tier its own frame rate at its comfort scale', () => {
    for (const tier of ['medium', 'high', 'ultra'] as const) {
      const edge = limit(tier);
      const picked = chooseTier(steady(edge * 0.97), { source: 'gpu' });
      expect(QUALITY_TIER_ORDER.indexOf(picked)).toBeGreaterThanOrEqual(QUALITY_TIER_ORDER.indexOf(tier));
    }
    // just too slow for high: something lower
    expect(QUALITY_TIER_ORDER.indexOf(chooseTier(steady(limit('high') * 1.05), { source: 'gpu' }))).toBeLessThan(QUALITY_TIER_ORDER.indexOf('high'));
  });

  it('promotes to ultra only where ultra holds 60 fps', () => {
    expect(chooseTier(steady(limit('ultra') * 0.9), { source: 'gpu' })).toBe('ultra');
    expect(chooseTier(steady(limit('ultra') * 1.1), { source: 'gpu' })).toBe('high');
    expect(QUALITY_TIERS.ultra.autoFps).toBe(60);
  });

  it('asks 60 fps of high and medium for the automatic choice (high holds 45 once chosen by hand)', () => {
    // a fanless machine that only just holds 45 on high at a cool start falls below it as it heats
    expect(QUALITY_TIERS.high.targetFps).toBe(45);
    expect(QUALITY_TIERS.high.autoFps).toBe(60);
    expect(QUALITY_TIERS.medium.autoFps).toBe(60);
    expect(chooseTier(steady(limit('high') * 0.98), { source: 'gpu' })).toBe('high');
  });

  it('steps down as the benchmark gets slower', () => {
    expect(chooseTier(steady(limit('high') * 1.1), { source: 'gpu' })).toBe('medium');
    expect(chooseTier(steady(limit('medium') * 1.1), { source: 'gpu' })).toBe('low');
    expect(chooseTier(steady(400), { source: 'gpu' })).toBe('low');
  });

  it('treats vsync-locked rAF frames at the budget as proof the benchmark tier holds', () => {
    expect(chooseTier(steady(16.7), { source: 'frame', benchmarkTier: 'ultra' })).toBe('ultra');
    expect(chooseTier(steady(16.7), { source: 'frame', benchmarkTier: 'medium' })).not.toBe('low');
  });

  it('scales predictions by the tier the benchmark ran at', () => {
    const edge = limit('high', 'medium');
    expect(chooseTier(steady(edge * 0.97), { source: 'gpu', benchmarkTier: 'medium' })).toBe('high');
    expect(chooseTier(steady(edge * 1.05), { source: 'gpu', benchmarkTier: 'medium' })).toBe('medium');
  });

  it('discards warm-up samples (shader compiles) before judging', () => {
    const ms = limit('high') * 0.95;
    const samples = [400, 250, 120, 90, 60, ...steady(ms, 40)];
    expect(chooseTier(samples, { source: 'gpu' })).toBe('high');
  });

  it('is robust to a few spikes (uses the 75th percentile)', () => {
    const samples = steady(limit('high') * 0.95, 40);
    samples[20] = 90;
    samples[30] = 70;
    expect(chooseTier(samples, { source: 'gpu' })).toBe('high');
  });

  it('takes the fastest of a few bursts: other work on the machine only ever slows one down', () => {
    const ms = limit('high') * 0.95;
    expect(chooseTier([ms * 3, ms, ms * 1.8, ms * 2.5], { source: 'burst' })).toBe('high');
    // two bursts are enough to judge, one is not
    expect(chooseTier([ms, ms * 4], { source: 'burst' })).toBe('high');
    expect(chooseTier([ms], { source: 'burst' })).toBe('medium');
  });

  it('falls back to medium without enough valid samples', () => {
    expect(chooseTier([])).toBe('medium');
    expect(chooseTier([NaN, -1, Infinity, 5])).toBe('medium');
  });

  it('honours a custom budget', () => {
    expect(chooseTier(steady(limit('ultra') * 1.6), { source: 'gpu', targetMs: 1000 / 30 })).toBe('ultra');
  });
});

describe('lowerTier', () => {
  it('steps down one tier and stops at the bottom', () => {
    expect(lowerTier('ultra')).toBe('high');
    expect(lowerTier('high')).toBe('medium');
    expect(lowerTier('medium')).toBe('low');
    expect(lowerTier('low')).toBeNull();
  });
});

describe('render-scale controller', () => {
  const run = (
    controller: ReturnType<typeof createRenderScaleController>,
    frameMs: number,
    seconds: number,
    startMs: number,
    gpuMs: number | null = null,
  ): number => {
    let t = startMs;
    const end = startMs + seconds * 1000;
    while (t < end) {
      t += Math.max(frameMs, 1);
      controller.update(frameMs, gpuMs, t);
    }
    return t;
  };

  it('starts at the maximum scale by default', () => {
    expect(createRenderScaleController({ min: 0.6, max: 1 }).scale).toBe(1);
    expect(createRenderScaleController({ min: 0.6, max: 1, initial: 0.8 }).scale).toBe(0.8);
  });

  it('holds steady at 60 fps (inside the hysteresis band)', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    run(c, TARGET_FRAME_MS, 10, 0);
    expect(c.scale).toBe(1);
  });

  it('lowers the scale when frames are over budget, never below the minimum', () => {
    const c = createRenderScaleController({ min: 0.6, max: 1 });
    run(c, 25, 20, 0);
    expect(c.scale).toBe(0.6);
  });

  it('reacts within a second to a sustained overload', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    let t = 0;
    let changedAt = -1;
    while (t < 2000 && changedAt < 0) {
      t += 22;
      if (c.update(22, null, t)) changedAt = t;
    }
    expect(changedAt).toBeGreaterThan(0);
    expect(changedAt).toBeLessThan(1000);
    expect(c.scale).toBeLessThan(1);
  });

  it('reacts faster below the 30 fps floor than slightly over budget', () => {
    const firstChange = (frameMs: number): number => {
      const c = createRenderScaleController({ min: 0.5, max: 1 });
      let t = 0;
      while (t < 5000) {
        t += frameMs;
        if (c.update(frameMs, null, t)) return t;
      }
      return Number.POSITIVE_INFINITY;
    };
    expect(firstChange(FLOOR_FRAME_MS + 10)).toBeLessThan(firstChange(18.5));
  });

  it('raises the scale again only after a sustained period of headroom', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1, initial: 0.7 });
    const t = run(c, 9, 1.2, 0);
    expect(c.scale).toBe(0.7); // not yet: needs 1.5 s of headroom
    run(c, 9, 15, t);
    expect(c.scale).toBe(1);
  });

  it('does not oscillate around the target', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    let changes = 0;
    let t = 0;
    for (let i = 0; i < 3000; i++) {
      // GPU load proportional to pixel count: 18 ms at full resolution
      const ms = 18 * c.scale * c.scale;
      t += Math.max(ms, TARGET_FRAME_MS);
      if (c.update(ms, ms, t)) changes++;
    }
    expect(changes).toBeLessThanOrEqual(3);
    expect(c.scale).toBeGreaterThanOrEqual(0.85);
    expect(c.scale).toBeLessThan(1);
  });

  it('prefers GPU timings over vsync-quantised frame deltas', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1, initial: 0.7 });
    // rAF says 16.7 (locked) but the GPU only needs 8 ms: there is headroom
    run(c, TARGET_FRAME_MS, 15, 0, 8);
    expect(c.scale).toBe(1);
  });

  it('does not lower the scale for a GPU that slowed its clock to fit the frame (frames on time)', () => {
    // Apple GPUs clock down when a frame has slack: 15 to 17 ms of measured GPU time with every
    // frame on time at 60 Hz is work that takes far less at full clock
    const c = createRenderScaleController({ min: 0.5, max: 1, initial: 0.8 });
    let t = 0;
    let lowest = c.scale;
    for (let i = 0; i < 1200; i++) {
      t += TARGET_FRAME_MS;
      c.update(TARGET_FRAME_MS, 15.5 + (i % 7) * 0.25, t);
      lowest = Math.min(lowest, c.scale);
    }
    // never lower; with every frame on time it may probe upwards
    expect(lowest).toBe(0.8);
  });

  it('climbs back from the floor on frames that stay on time, whatever a clocked-down GPU reads (lead, 2026-12-23)', () => {
    // Medium at 0.6 after the hitches of the drive's start: 60 fps, the GPU timer at 16 to 17 ms
    const c = createRenderScaleController({ ...renderScaleOptionsFor(QUALITY_TIERS.medium), initial: 0.8 });
    c.reset();
    let t = 0;
    for (let i = 0; i < 40; i++) {
      t += 40;
      c.update(40, 38, t); // slower than 30 fps: down at once, grace or not
    }
    const low = c.scale;
    expect(low).toBeLessThan(0.75);
    let reachedAt = Number.NaN;
    for (let i = 0; i < 60 * 90; i++) {
      t += TARGET_FRAME_MS;
      c.update(TARGET_FRAME_MS, 16.3 + (i % 5) * 0.2, t);
      if (Number.isNaN(reachedAt) && c.scale >= 0.8 - 1e-6) reachedAt = t;
    }
    expect(c.scale).toBeGreaterThanOrEqual(0.9);
    // within a minute of the hitches, not never
    expect(reachedAt).toBeLessThan(60_000);
  });

  it('probes rarely where the load really is near the budget', () => {
    // frames are on time at 0.85 and late above it, while the GPU timer reads 16.4 ms throughout
    const c = createRenderScaleController({ min: 0.6, max: 1, initial: 0.85 });
    let t = 0;
    let ups = 0;
    for (let i = 0; i < 60 * 120; i++) {
      const frame = c.scale > 0.85 + 1e-6 ? 21 : TARGET_FRAME_MS;
      t += frame;
      const before = c.scale;
      c.update(frame, 16.4, t);
      if (c.scale > before) ups++;
    }
    // the first probe after 3 s, the next ones 25 s and 50 s after leaving: at most four in two minutes
    expect(ups).toBeLessThanOrEqual(4);
    expect(c.scale).toBe(0.85);
  });

  it('lowers the scale when the GPU time is far over budget and frames begin to slip', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    // frames just over the budget, not yet "late" by themselves; the GPU time says why
    run(c, 17.4, 2, 0, 26);
    expect(c.scale).toBeLessThan(1);
  });

  it('ignores a GPU time that the delivered frames contradict (a timer that reads wrong)', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    run(c, TARGET_FRAME_MS, 10, 0, 80);
    expect(c.scale).toBe(1);
  });

  it('does not keep returning to a scale it had to leave', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1, initial: 0.9 });
    // the GPU timer promises room (DVFS), but at 0.95 and above frames are late
    let t = 0;
    let changes = 0;
    for (let i = 0; i < 60 * 30; i++) {
      const late = c.scale > 0.9 + 1e-6;
      const frame = late ? 24 : TARGET_FRAME_MS;
      t += frame;
      if (c.update(frame, 13, t)) changes++;
    }
    // one probe up, one step back, then it waits (20 s, then 40 s, ...)
    expect(changes).toBeLessThanOrEqual(4);
    expect(c.scale).toBe(0.9);
  });

  it('does not hold the scales it passed on a quick way down against it (hitches at the start)', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    let t = 0;
    // two seconds of hitches (textures streaming in): it comes down fast
    for (let i = 0; i < 60; i++) {
      t += 33.4;
      c.update(33.4, 30, t);
    }
    const low = c.scale;
    expect(low).toBeLessThan(0.8);
    // then the frames are on time with room to spare: it climbs back within seconds, not minutes
    for (let i = 0; i < 60 * 12; i++) {
      t += TARGET_FRAME_MS;
      c.update(TARGET_FRAME_MS, 9, t);
    }
    expect(c.scale).toBeGreaterThan(low + 0.15);
  });

  it('gives the start of a drive a grace period for hitches, but not for a collapse', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    c.reset();
    // shaders and textures settling: late frames, still faster than 30 fps
    run(c, 22, 3, 0, 15);
    expect(c.scale).toBe(1);
    c.reset();
    // slower than 30 fps is not a hitch: down at once
    run(c, 45, 1, 0, 40);
    expect(c.scale).toBeLessThan(1);
  });

  it('climbs while the GPU time is just under the budget and frames are on time (a clocked-down GPU)', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1, initial: 0.6 });
    run(c, TARGET_FRAME_MS, 20, 0, 16);
    expect(c.scale).toBeGreaterThan(0.8);
  });

  it('ignores pauses and garbage samples', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    expect(c.update(5000, null, 100)).toBe(false);
    expect(c.update(Number.NaN, null, 200)).toBe(false);
    expect(c.update(-3, null, 300)).toBe(false);
    expect(c.scale).toBe(1);
  });

  it('quantises scales to limit render-target reallocations', () => {
    const c = createRenderScaleController({ min: 0.5, max: 1 });
    run(c, 21, 3, 0);
    expect(Math.round(c.scale * 20)).toBeCloseTo(c.scale * 20, 6);
  });

  it('reports struggling when the minimum scale still misses 30 fps', () => {
    const c = createRenderScaleController({ min: 0.6, max: 1 });
    run(c, 60, 12, 0);
    expect(c.scale).toBe(0.6);
    expect(c.struggling).toBe(true);
    c.reset();
    expect(c.struggling).toBe(false);
  });

  it('clamps to new bounds and resets cleanly', () => {
    const c = createRenderScaleController({ min: 0.6, max: 1 });
    c.setBounds(0.75, 0.9);
    expect(c.scale).toBe(0.9);
    c.reset(0.5);
    expect(c.scale).toBe(0.75);
    expect(Number.isNaN(c.smoothedMs)).toBe(true);
  });

  it('accepts every tier’s bounds', () => {
    for (const name of QUALITY_TIER_ORDER as readonly QualityTierName[]) {
      const r = QUALITY_TIERS[name].resolution;
      const c = createRenderScaleController({ min: r.minScale, max: r.maxScale });
      expect(c.scale).toBe(r.maxScale);
    }
  });

  describe('with a comfort scale (a tier that settles for less than 60 fps)', () => {
    /** GPU load of a frame that takes `fullMs` at scale 1 and follows the pixel count */
    const drive = (c: ReturnType<typeof createRenderScaleController>, fullMs: number, frames = 4000): void => {
      let t = 0;
      for (let i = 0; i < frames; i++) {
        const ms = fullMs * scaleCostFactor(c.scale);
        t += Math.max(ms, TARGET_FRAME_MS);
        c.update(ms, ms, t);
      }
    };
    const high = (): ReturnType<typeof createRenderScaleController> => createRenderScaleController(renderScaleOptionsFor(QUALITY_TIERS.high));

    it('gives up resolution down to the comfort scale to hold 60 fps', () => {
      const c = high();
      // 19 ms at full resolution: 60 fps is within reach above the comfort scale
      drive(c, 19);
      expect(c.scale).toBeGreaterThanOrEqual(QUALITY_TIERS.high.resolution.comfortScale);
      expect(c.scale).toBeLessThan(1);
      expect(19 * scaleCostFactor(c.scale)).toBeLessThanOrEqual(TARGET_FRAME_MS * 1.07);
    });

    it('stops at the comfort scale while the tier’s own frame rate holds there', () => {
      const c = high();
      const comfort = QUALITY_TIERS.high.resolution.comfortScale;
      // too slow for 60 fps at the comfort scale, fast enough for 45
      const fullMs = (1000 / 50) / scaleCostFactor(comfort);
      drive(c, fullMs);
      expect(c.scale).toBeCloseTo(comfort, 6);
    });

    it('goes below the comfort scale only when the tier’s own frame rate is lost', () => {
      const c = high();
      const comfort = QUALITY_TIERS.high.resolution.comfortScale;
      const fullMs = (1000 / 36) / scaleCostFactor(comfort);
      drive(c, fullMs);
      expect(c.scale).toBeLessThan(comfort);
      expect(c.scale).toBeGreaterThanOrEqual(QUALITY_TIERS.high.resolution.minScale);
    });

    it('does not bounce between the two budgets at the comfort scale', () => {
      const c = high();
      const comfort = QUALITY_TIERS.high.resolution.comfortScale;
      const fullMs = (1000 / 50) / scaleCostFactor(comfort);
      let changes = 0;
      let t = 0;
      for (let i = 0; i < 6000; i++) {
        const ms = fullMs * scaleCostFactor(c.scale);
        t += Math.max(ms, TARGET_FRAME_MS);
        if (c.update(ms, ms, t)) changes++;
      }
      expect(changes).toBeLessThanOrEqual(5);
      expect(c.scale).toBeCloseTo(comfort, 6);
    });

    it('takes new targets on a tier change', () => {
      const c = high();
      const medium = renderScaleOptionsFor(QUALITY_TIERS.medium);
      c.setBounds(medium.min, medium.max);
      c.setTargets(medium);
      c.reset(medium.max);
      // medium defends 60 fps all the way down
      drive(c, (1000 / 50) / scaleCostFactor(QUALITY_TIERS.medium.resolution.comfortScale));
      expect(c.scale).toBeLessThan(QUALITY_TIERS.medium.resolution.comfortScale);
    });
  });
});
