/**
 * Frame-time measurement for docs/perf.md (opt-in: STRADA_PERF=1, WebGPU project only).
 *
 *   STRADA_PERF=1 npx playwright test tests/e2e/perf.spec.ts --project=webgpu
 *
 * 1. Live run: high tier (or STRADA_PERF_TIER), autopilot, 20 s at 1280×720 CSS px × DPR 2 (2560×1440 device pixels,
 *    the budget's "~1440p internal" at render scale 1), dynamic render scale on: rAF frame ms,
 *    CPU ms per stage, GPU ms (timestamp queries), render scale, draw calls and triangles.
 * 2. Fixed scale: the same view with the render scale locked to 1.0 and to 0.6, measured as GPU
 *    throughput (frames rendered back to back, then wait for the GPU), independent of vsync.
 *
 * Results are printed and written to test-results/perf/<timestamp>.json.
 */
import { test } from '@playwright/test';
import process from 'node:process';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { FrameSamples } from '../../src/app/boot';
import { bootGame, diagnostics, gameUrl, waitFrames } from './helpers';

const RUN_SECONDS = 20;
/** tier to measure (STRADA_PERF_TIER=low|medium|high|ultra), high by default as the budget asks */
const TIER: string = typeof process.env.STRADA_PERF_TIER === 'string' ? process.env.STRADA_PERF_TIER : 'high';

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 });

interface Summary {
  readonly n: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

function summarise(values: readonly number[]): Summary {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n: 0, mean: Number.NaN, p50: Number.NaN, p95: Number.NaN, p99: Number.NaN, max: Number.NaN };
  const at = (p: number): number => sorted[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))] ?? Number.NaN;
  const round = (x: number): number => Math.round(x * 100) / 100;
  return { n, mean: round(sorted.reduce((a, b) => a + b, 0) / n), p50: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(sorted[n - 1] ?? Number.NaN) };
}

interface DebugRender {
  diagnostics: {
    lockRenderScale(scale: number | null): void;
    benchmark(frames: number): Promise<{ msPerFrame: number; cpuMsPerFrame: number }>;
  };
}

test(`perf: ${TIER} tier, 20 s autopilot run`, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'webgpu' || process.env.STRADA_PERF !== '1', 'set STRADA_PERF=1 and use the webgpu project');
  test.setTimeout(10 * 60_000);

  await bootGame(page, gameUrl(testInfo, { tier: TIER, autopilot: 1 }));
  await waitFrames(page, 120); // warm-up: pipelines, impostor bake, first streaming swaps
  const boot = await diagnostics(page);

  const live = await page.evaluate((s) => window.__strada!.sample(s), RUN_SECONDS);
  const after = await diagnostics(page);

  // fixed render scale: GPU throughput of the same view at 100 % and 60 % of 2560×1440
  const fixed = await page.evaluate(async () => {
    const game = window.__stradaTest?.game as { render: DebugRender } | undefined;
    if (game === undefined) return null;
    const out: Record<string, { msPerFrame: number; cpuMsPerFrame: number }> = {};
    for (const scale of [1, 0.6]) {
      game.render.diagnostics.lockRenderScale(scale);
      await new Promise((r) => setTimeout(r, 1500));
      out[String(scale)] = await game.render.diagnostics.benchmark(90);
    }
    game.render.diagnostics.lockRenderScale(null);
    return out;
  });

  const frame = summarise(live.frameMs);
  const result = {
    when: new Date().toISOString(),
    viewport: '1280x720 CSS @ DPR 2 (2560x1440 device px)',
    tier: after.tier,
    backend: after.backend,
    seconds: RUN_SECONDS,
    frames: live.frameMs.length,
    fps: Math.round((1000 / frame.mean) * 10) / 10,
    frameMs: frame,
    cpuMs: summarise(live.cpuMs),
    physicsMs: summarise(live.physicsMs),
    updateMs: summarise(live.updateMs),
    renderCpuMs: summarise(live.renderCpuMs),
    gpuMs: summarise(live.gpuMs),
    renderScale: summarise(live.renderScale),
    stepsPerFrame: summarise(live.steps),
    drawCalls: after.drawCalls,
    triangles: after.triangles,
    speedKmh: Math.round(after.speedKmh),
    travelledM: Math.round((after.road?.travelled ?? 0) - (boot.road?.travelled ?? 0)),
    bootMs: boot.bootMs,
    fixedScaleBurst: fixed,
  } satisfies Record<string, unknown>;

  const raw: FrameSamples = live;
  mkdirSync('test-results/perf', { recursive: true });
  const file = `test-results/perf/${result.when.replace(/[:.]/g, '-')}.json`;
  writeFileSync(file, JSON.stringify({ ...result, raw }, null, 2));
  console.log(JSON.stringify(result, null, 2));
  testInfo.annotations.push({ type: 'perf', description: file });
});
