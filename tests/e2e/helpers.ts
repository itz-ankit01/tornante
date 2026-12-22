/**
 * Shared helpers for the e2e specs: URLs per project, booting, waiting for frames, console
 * capture and image statistics (PNG decoding happens in the page, which has a decoder).
 */
import { expect, type Page, type TestInfo } from '@playwright/test';
import process from 'node:process';
import type { StradaDiagnostics } from '../../src/app/boot';

export const BOOT_TIMEOUT_MS = 6 * 60_000;

/** Screenshot directory (committed), relative to the repo root where Playwright runs. */
export const SCREENS_DIR = 'docs/screens';

export type Backend = 'WebGPU' | 'WebGL2';

export function expectedBackend(testInfo: TestInfo): Backend {
  return testInfo.project.name === 'webgl2' ? 'WebGL2' : 'WebGPU';
}

/** '' for the WebGPU project, '-webgl2' for the fallback (screenshot file suffix). */
export function backendSuffix(testInfo: TestInfo): string {
  return testInfo.project.name === 'webgl2' ? '-webgl2' : '';
}

/**
 * The scene the specs run on unless one names its own: the beech forest, or the lake with
 * `STRADA_E2E_SCENE=lake` (the game itself opens with the lake).
 */
export const E2E_SCENE: 'forest' | 'lake' = (process.env.STRADA_E2E_SCENE ?? '').trim().toLowerCase() === 'lake' ? 'lake' : 'forest';

/**
 * The game URL for this project (WebGL2 adds ?renderer=webgl2), on `E2E_SCENE` unless the spec
 * names a scene.
 */
export function gameUrl(testInfo: TestInfo, params: Record<string, string | number> = {}): string {
  const query = new URLSearchParams();
  if (testInfo.project.name === 'webgl2') query.set('renderer', 'webgl2');
  if (!('scene' in params)) query.set('scene', E2E_SCENE);
  for (const [key, value] of Object.entries(params)) query.set(key, String(value));
  const text = query.toString();
  return text === '' ? '/' : `/?${text}`;
}

export interface ConsoleLog {
  readonly errors: string[];
  readonly warnings: string[];
}

/** Collects console errors, warnings and uncaught page errors from now on. */
export function watchConsole(page: Page): ConsoleLog {
  const log: ConsoleLog = { errors: [], warnings: [] };
  page.on('console', (message) => {
    if (message.type() === 'error') log.errors.push(message.text());
    else if (message.type() === 'warning') log.warnings.push(message.text());
  });
  page.on('pageerror', (error) => log.errors.push(`uncaught: ${error.message}`));
  return log;
}

/** Navigates and waits until the loading screen is gone and the drive loop runs. */
export async function bootGame(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null,
    undefined,
    { timeout: BOOT_TIMEOUT_MS, polling: 250 },
  );
  expect(await page.evaluate(() => window.__strada?.error ?? null)).toBeNull();
}

/** Resolves after the game has rendered `count` more frames. */
export async function waitFrames(page: Page, count: number, timeoutMs = 120_000): Promise<void> {
  const start = await page.evaluate(() => window.__strada?.frames ?? 0);
  await page.waitForFunction((target) => (window.__strada?.frames ?? 0) >= target, start + count, { timeout: timeoutMs, polling: 100 });
}

/** A JSON-safe copy of the diagnostics. */
export async function diagnostics(page: Page): Promise<Omit<StradaDiagnostics, 'sample'>> {
  return page.evaluate(() => {
    const d = window.__strada;
    if (d === undefined) throw new Error('window.__strada is missing (not a dev build?)');
    return {
      ready: d.ready,
      error: d.error,
      backend: d.backend,
      tier: d.tier,
      worldTier: d.worldTier,
      camera: d.camera,
      autopilot: d.autopilot,
      speedKmh: d.speedKmh,
      road: d.road,
      heightAboveRoad: d.heightAboveRoad,
      frames: d.frames,
      physicsSteps: d.physicsSteps,
      fps: d.fps,
      frameMs: d.frameMs,
      gpuMs: d.gpuMs,
      cpuMs: d.cpuMs,
      physicsMs: d.physicsMs,
      updateMs: d.updateMs,
      renderCpuMs: d.renderCpuMs,
      renderScale: d.renderScale,
      drawCalls: d.drawCalls,
      triangles: d.triangles,
      streaming: d.streaming,
      bootMs: d.bootMs,
      cuts: d.cuts,
    };
  });
}

export interface ImageStats {
  /** mean Rec. 709 luma, 0..255 */
  readonly mean: number;
  /** standard deviation of luma */
  readonly std: number;
  /** share of pixels brighter than near-black */
  readonly nonBlack: number;
}

/** Luma statistics of a PNG screenshot, decoded and measured by the page itself. */
export async function imageStats(page: Page, png: { toString(encoding: 'base64'): string }): Promise<ImageStats> {
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = Math.max(1, Math.round((192 * image.height) / image.width));
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('no 2D context');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let sum = 0;
    let squares = 0;
    let lit = 0;
    const count = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const y = 0.2126 * (data[i] ?? 0) + 0.7152 * (data[i + 1] ?? 0) + 0.0722 * (data[i + 2] ?? 0);
      sum += y;
      squares += y * y;
      if (y > 12) lit += 1;
    }
    const mean = sum / count;
    return { mean, std: Math.sqrt(Math.max(0, squares / count - mean * mean)), nonBlack: lit / count };
  }, png.toString('base64'));
}
