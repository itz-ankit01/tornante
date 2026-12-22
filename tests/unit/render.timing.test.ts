import { describe, expect, it } from 'vitest';
import { FrameClock, GpuTimeSampler, type GpuTimerLike } from '../../src/render/timing';

describe('FrameClock', () => {
  it('needs two timestamps before it reports a delta', () => {
    const clock = new FrameClock();
    expect(Number.isNaN(clock.tick(1000))).toBe(true);
    expect(clock.fps).toBe(0);
    expect(clock.tick(1016.7)).toBeCloseTo(16.7, 6);
    expect(clock.frameMs).toBeCloseTo(16.7, 6);
    expect(clock.fps).toBeCloseTo(59.88, 1);
  });

  it('smooths towards a steady frame rate', () => {
    const clock = new FrameClock();
    let t = 0;
    clock.tick(t);
    for (let i = 0; i < 200; i++) clock.tick((t += 8.33));
    expect(clock.fps).toBeCloseTo(120, 0);
  });

  it('treats long gaps as pauses, not frames', () => {
    const clock = new FrameClock();
    clock.tick(0);
    clock.tick(16);
    expect(Number.isNaN(clock.tick(5000))).toBe(true);
    expect(clock.frameMs).toBeCloseTo(16, 6);
    expect(Number.isNaN(clock.lastFrameMs)).toBe(true);
  });

  it('can forget the previous timestamp after the loop paused', () => {
    const clock = new FrameClock();
    clock.tick(0);
    clock.tick(16);
    clock.resetTimestamp();
    expect(Number.isNaN(clock.tick(100))).toBe(true);
    expect(clock.tick(117)).toBeCloseTo(17, 6);
  });
});

function fakeTimer(results: (number | null)[]): GpuTimerLike & { begins: number; pending: ((v: { delta: number } | null) => void)[] } {
  const timer = {
    begins: 0,
    pending: [] as ((v: { delta: number } | null) => void)[],
    begin(): void {
      timer.begins++;
    },
    end(): Promise<{ delta: number } | null> {
      return new Promise((resolve) => timer.pending.push(resolve));
    },
    resolveNext(): void {
      const resolve = timer.pending.shift();
      const value = results.shift();
      resolve?.(value === null || value === undefined ? null : { delta: value });
    },
  };
  return timer;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('GpuTimeSampler', () => {
  it('reports null without a timer (no timestamp-query)', () => {
    const sampler = new GpuTimeSampler(null);
    sampler.begin();
    sampler.end();
    expect(sampler.supported).toBe(false);
    expect(sampler.ms).toBeNull();
  });

  it('smooths resolved GPU durations', async () => {
    const timer = fakeTimer([10, 12, 11]);
    const sampler = new GpuTimeSampler(timer, 4);
    for (let i = 0; i < 3; i++) {
      sampler.begin();
      sampler.end();
    }
    expect(sampler.ms).toBeNull();
    for (let i = 0; i < 3; i++) (timer as unknown as { resolveNext(): void }).resolveNext();
    await flush();
    expect(sampler.lastMs).toBe(11);
    expect(sampler.ms).toBeGreaterThan(10);
    expect(sampler.ms).toBeLessThan(12);
  });

  it('bounds the readbacks in flight', () => {
    const timer = fakeTimer([]);
    const sampler = new GpuTimeSampler(timer, 2);
    for (let i = 0; i < 5; i++) {
      sampler.begin();
      sampler.end();
    }
    expect(timer.begins).toBe(2);
  });

  it('ignores null and absurd results', async () => {
    const timer = fakeTimer([null, 5000, 9]);
    const sampler = new GpuTimeSampler(timer, 4);
    for (let i = 0; i < 3; i++) {
      sampler.begin();
      sampler.end();
      (timer as unknown as { resolveNext(): void }).resolveNext();
    }
    await flush();
    expect(sampler.ms).toBe(9);
  });

  it('stops measuring after the timer throws', () => {
    const timer: GpuTimerLike = {
      begin(): void {
        throw new Error('no timestamp support');
      },
      end: () => Promise.resolve(null),
    };
    const sampler = new GpuTimeSampler(timer);
    sampler.begin();
    sampler.end();
    expect(sampler.supported).toBe(false);
    expect(sampler.ms).toBeNull();
  });
});
