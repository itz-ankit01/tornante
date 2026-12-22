/** How long the landform takes per sample (route tools). */
import { test } from 'vitest';
import { LAKE_LANDFORM } from '../../../src/config/scene-lake';
import { createLandform } from '../../../src/route/landform';
import { noise2 } from '../../../src/route/noise';

test('landform cost', () => {
  const land = createLandform(LAKE_LANDFORM);
  const time = (label: string, n: number, fn: (i: number) => number): void => {
    let acc = 0;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) acc += fn(i);
    const ms = performance.now() - t0;
    console.log(`${label}: ${((ms / n) * 1e6).toFixed(0)} ns per call (${acc.toFixed(1)})`);
  };
  time('noise2', 2_000_000, (i) => noise2(i * 0.013, i * 0.007, 3));
  time('heightAt near (within 300 m of the shore)', 300_000, (i) => land.heightAt(560 + (i % 500) * 0.5, -600 + i * 0.004));
  time('heightAt far (mountains)', 300_000, (i) => land.heightAt(-3000 + (i % 500) * 4, -2600 + i * 0.01));
  time('heightAt lake', 300_000, (i) => land.heightAt(-200 + (i % 500) * 0.8, -300 + i * 0.002));
  time('base', 300_000, (i) => land.base(560 + (i % 500) * 0.5, -600 + i * 0.004));
  time('polar', 300_000, (i) => land.polar(560 + (i % 500) * 0.5, -600 + i * 0.004).s);
});
