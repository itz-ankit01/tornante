/**
 * Pure helpers shared by the look harness: the browser-side hooks (hooks.ts), the Node scripts
 * (capture.mjs, board.mjs) and the tests (tests/e2e/look-logic.spec.ts).
 *
 * Node runs this file directly through type stripping (`import … from './lib.ts'`), so it uses
 * erasable TypeScript only: no enums, no parameter properties, no namespaces, and no imports.
 */

// ---------------------------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------------------------

/**
 * Chrome launch flags, the same as CHROME_ARGS in playwright.config.ts: WebGPU in new headless
 * Chrome on macOS (Metal adapter). tests/e2e/look-logic.spec.ts keeps the two lists in step.
 */
export const CHROME_ARGS: readonly string[] = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'];

// ---------------------------------------------------------------------------------------------
// Views, tiers and file names
// ---------------------------------------------------------------------------------------------

/** Every capture view, in capture order. See dev/look/README.md for what each one shows. */
export const VIEW_NAMES = ['photo', 'chase', 'chase-drive', 'cockpit', 'roadside', 'up', 'surface', 'verge', 'aerial'] as const;
export type ViewName = (typeof VIEW_NAMES)[number];

/**
 * The hero views of the lake route (`--scene lake`), in capture order: `title` a high
 * three-quarter rear view of the car at the lakeside, `chase-lake` the chase camera on the wet
 * road with the lake on one side and rock on the other, `chase-wood` in the wood toward the low
 * sun, then the viaduct, a hairpin, the cockpit, a roadside tripod, the vista from the overlook
 * and an aerial view of the lake.
 */
export const LAKE_VIEW_NAMES = ['title', 'chase-lake', 'chase-wood', 'viaduct', 'hairpin', 'cockpit', 'roadside', 'vista', 'aerial'] as const;
export type LakeViewName = (typeof LAKE_VIEW_NAMES)[number];

export const SCENE_NAMES = ['forest', 'lake'] as const;
export type SceneName = (typeof SCENE_NAMES)[number];

/** The capture views of a scene. */
export function viewNamesFor(scene: SceneName): readonly string[] {
  return scene === 'lake' ? LAKE_VIEW_NAMES : VIEW_NAMES;
}

export const TIER_NAMES = ['low', 'medium', 'high', 'ultra'] as const;
export type TierName = (typeof TIER_NAMES)[number];

export const BACKENDS = ['webgpu', 'webgl2'] as const;
export type BackendName = (typeof BACKENDS)[number];

/** CSS-pixel size of each capture (the PNG is this size times the device pixel ratio). */
export function viewSize(view: string): { width: number; height: number } {
  return view === 'photo' ? { width: 900, height: 1350 } : { width: 1600, height: 900 };
}

/** `high-photo.png`, or `high-photo-webgl2.png` for the fallback backend. */
export function captureFileName(tier: string, view: string, backend: BackendName): string {
  return `${tier}-${view}${backend === 'webgl2' ? '-webgl2' : ''}.png`;
}

/** `metrics.json`, or `metrics-webgl2.json` for the fallback backend. */
export function metricsFileName(backend: BackendName): string {
  return backend === 'webgl2' ? 'metrics-webgl2.json' : 'metrics.json';
}

/** `summary.md`, or `summary-webgl2.md` for the fallback backend. */
export function summaryFileName(backend: BackendName): string {
  return backend === 'webgl2' ? 'summary-webgl2.md' : 'summary.md';
}

/** Parses `all` or a comma-separated list against the allowed names; throws on anything else. */
export function parseList<T extends string>(value: string, allowed: readonly T[], what: string): T[] {
  const text = value.trim().toLowerCase();
  if (text === 'all') return [...allowed];
  if (text === '' || text === 'none') return [];
  const out: T[] = [];
  for (const raw of text.split(',')) {
    const name = raw.trim();
    if (name === '') continue;
    if (!(allowed as readonly string[]).includes(name)) {
      throw new Error(`unknown ${what} "${name}" (expected ${allowed.join(', ')} or all)`);
    }
    if (!out.includes(name as T)) out.push(name as T);
  }
  return out;
}

/** A tag is used in folder names: letters, digits, dot, dash and underscore only. */
export function sanitizeTag(tag: string): string {
  const clean = tag.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean === '' ? 'run' : clean;
}

// ---------------------------------------------------------------------------------------------
// Command-line arguments
// ---------------------------------------------------------------------------------------------

export interface ArgSpec {
  /** options that take a value: `--port 5183` or `--port=5183` */
  readonly values: readonly string[];
  /** options without a value: `--no-metrics` */
  readonly flags: readonly string[];
}

export interface ParsedArgs {
  readonly values: Record<string, string>;
  readonly flags: Record<string, boolean>;
  /** arguments that are not options */
  readonly positional: string[];
}

/** Strict parser: an unknown option or a missing value throws, so typos never pass silently. */
export function parseArgs(argv: readonly string[], spec: ArgSpec): ParsedArgs {
  const values: Record<string, string> = {};
  const flags: Record<string, boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (spec.flags.includes(name)) {
      if (eq >= 0) throw new Error(`--${name} takes no value`);
      flags[name] = true;
    } else if (spec.values.includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || (eq < 0 && value.startsWith('--'))) throw new Error(`--${name} needs a value`);
      values[name] = value;
    } else {
      throw new Error(`unknown option --${name}`);
    }
  }
  return { values, flags, positional };
}

/** A whole number in [min, max], or an error naming the option. */
export function parseInteger(text: string, what: string, min: number, max: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${what} must be a whole number from ${min} to ${max}, got "${text}"`);
  return value;
}

/** A finite number in [min, max], or an error naming the option. */
export function parseNumber(text: string, what: string, min: number, max: number): number {
  const value = Number(text);
  if (text.trim() === '' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${what} must be a number from ${min} to ${max}, got "${text}"`);
  return value;
}

/** `1440x900@2` → { width: 1440, height: 900, dpr: 2 } (the `@dpr` part is optional, default 1). */
export function parseViewport(text: string): { width: number; height: number; dpr: number } {
  const match = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(text.trim());
  if (match === null) throw new Error(`viewport must look like 1440x900@2, got "${text}"`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  const dpr = match[3] === undefined ? 1 : Number(match[3]);
  if (width < 64 || height < 64 || width > 8192 || height > 8192 || dpr < 0.5 || dpr > 4) throw new Error(`viewport out of range: "${text}"`);
  return { width, height, dpr };
}

// ---------------------------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------------------------

export interface Summary {
  readonly n: number;
  readonly mean: number;
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * Mean, extremes and nearest-rank percentiles of the finite values, rounded to 0.01.
 * Returns null when there is nothing to summarise (for example GPU ms on WebGL2).
 */
export function summarise(values: readonly number[]): Summary | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  const at = (p: number): number => sorted[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))] ?? Number.NaN;
  let sum = 0;
  for (const v of sorted) sum += v;
  return { n, mean: round2(sum / n), min: round2(sorted[0] ?? Number.NaN), p50: round2(at(0.5)), p95: round2(at(0.95)), max: round2(sorted[n - 1] ?? Number.NaN) };
}

// ---------------------------------------------------------------------------------------------
// Render passes
// ---------------------------------------------------------------------------------------------

/** One render call of a frame (a scene pass, a shadow map, a full-screen quad). */
export interface PassSample {
  readonly label: string;
  readonly kind: string;
  /** draw calls and triangles of this call alone, without the calls nested inside it */
  readonly drawCalls: number;
  readonly triangles: number;
  /** render-target size in pixels (0 when unknown) */
  readonly width: number;
  readonly height: number;
}

export interface PassTotals {
  readonly label: string;
  readonly kind: string;
  /** render calls merged into this row */
  calls: number;
  drawCalls: number;
  triangles: number;
  /** size of the largest target among the merged calls */
  width: number;
  height: number;
}

/** Merges the render calls of one frame by label, keeping the order of first appearance. */
export function aggregatePasses(samples: readonly PassSample[]): PassTotals[] {
  const rows = new Map<string, PassTotals>();
  for (const s of samples) {
    const row = rows.get(s.label);
    if (row === undefined) {
      rows.set(s.label, { label: s.label, kind: s.kind, calls: 1, drawCalls: s.drawCalls, triangles: s.triangles, width: s.width, height: s.height });
    } else {
      row.calls += 1;
      row.drawCalls += s.drawCalls;
      row.triangles += s.triangles;
      if (s.width * s.height > row.width * row.height) {
        row.width = s.width;
        row.height = s.height;
      }
    }
  }
  return [...rows.values()];
}

// ---------------------------------------------------------------------------------------------
// Camera poses on the road
// ---------------------------------------------------------------------------------------------

export interface V3 {
  x: number;
  y: number;
  z: number;
}

/** The road frame at a distance and lateral offset, as `look.roadPoint()` returns it. */
export interface RoadPoint {
  /** arc length along the road, metres */
  readonly distance: number;
  /** signed metres from the centre line, positive = right of travel */
  readonly lateral: number;
  /** the point on the road plane at that offset */
  readonly position: V3;
  /** unit, direction of travel */
  readonly tangent: V3;
  /** unit, to the right of travel */
  readonly right: V3;
  readonly up: V3;
  /** terrain height under the point (differs from position.y off the paved road) */
  readonly groundY: number;
  /** half the paved width, metres */
  readonly halfWidth: number;
}

/**
 * A free-camera pose, as `look.setFreeCamera()` takes it. Headings use the scene's sun-azimuth
 * convention: 0° looks along +Z, 90° along +X; a larger yaw turns the view to the left.
 */
export interface FreeCameraPose {
  position: V3;
  /** look-at point; when given it wins over yawDeg and pitchDeg */
  target?: V3;
  yawDeg?: number;
  /** degrees above the horizon */
  pitchDeg?: number;
  /** vertical field of view, degrees (default 60) */
  fovDeg?: number;
  /** near plane, metres (default 0.1) */
  near?: number;
  /** where the sun-shadow and shaft volumes centre (default: the camera position) */
  focus?: V3;
}

export interface RoadCameraSpec {
  /** metres above the reference surface */
  readonly height: number;
  /** `ground` (default) = the terrain under the point, `road` = the road plane */
  readonly above?: 'ground' | 'road';
  /** degrees to the left (+) of the road tangent */
  readonly yawOffsetDeg?: number;
  /** absolute heading; wins over yawOffsetDeg */
  readonly yawDeg?: number;
  readonly pitchDeg?: number;
  readonly fovDeg: number;
}

const DEG = Math.PI / 180;

/** Heading of a horizontal direction in degrees: 0 = +Z, 90 = +X. */
export function headingDeg(v: V3): number {
  return Math.atan2(v.x, v.z) / DEG;
}

/** Unit view direction for a heading and a pitch above the horizon. */
export function directionFromYawPitch(yawDeg: number, pitchDeg: number): V3 {
  const yaw = yawDeg * DEG;
  const pitch = pitchDeg * DEG;
  return { x: Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: Math.cos(yaw) * Math.cos(pitch) };
}

/** A camera standing at a road point: `height` above the ground or the road, aimed relative to the tangent. */
export function roadCameraPose(point: RoadPoint, spec: RoadCameraSpec): FreeCameraPose {
  const base = spec.above === 'road' ? point.position.y : point.groundY;
  return {
    position: { x: point.position.x, y: base + spec.height, z: point.position.z },
    yawDeg: spec.yawDeg ?? headingDeg(point.tangent) + (spec.yawOffsetDeg ?? 0),
    pitchDeg: spec.pitchDeg ?? 0,
    fovDeg: spec.fovDeg,
  };
}

/** Wraps a road distance into [0, length) on a closed road, clamps it on an open one. */
export function wrapDistance(distance: number, length: number, closed: boolean): number {
  if (!(length > 0)) return 0;
  if (!closed) return Math.min(length, Math.max(0, distance));
  const w = distance - length * Math.floor(distance / length);
  return w >= length ? 0 : w;
}

/** A roadside anchor as `look.roadsideAnchors()` lists it. */
export interface AnchorInfo {
  readonly index: number;
  readonly kind: string;
  /** road distance the anchor stands beside, metres */
  readonly station: number;
  /** metres of road before the station from which the car is in clear view */
  readonly visibleBefore: number;
}

/**
 * The tripod the roadside capture uses: the first one at or after `fromDistance` that can see a
 * car `approach` metres before it (searching forward around a closed loop). Null when there is none.
 */
export function pickRoadsideAnchor(anchors: readonly AnchorInfo[], fromDistance: number, approach: number, length: number, closed: boolean): AnchorInfo | null {
  let best: AnchorInfo | null = null;
  let bestAhead = Number.POSITIVE_INFINITY;
  for (const a of anchors) {
    if (a.kind !== 'tripod' || a.visibleBefore < approach) continue;
    let ahead = a.station - fromDistance;
    if (closed && length > 0) ahead -= length * Math.floor(ahead / length);
    if (ahead < 0) continue;
    if (ahead < bestAhead) {
      bestAhead = ahead;
      best = a;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Image statistics (for spotting broken captures and for comparing the key of two pictures)
// ---------------------------------------------------------------------------------------------

export interface ImageStats {
  /** mean Rec. 709 luma of the sRGB values, 0..255 */
  readonly mean: number;
  /** standard deviation of luma */
  readonly std: number;
  /** mean luma of the top, middle and bottom third of the picture */
  readonly thirds: readonly [number, number, number];
  /** share of pixels brighter than near-black (luma > 12) */
  readonly nonBlack: number;
  /** share of pixels in deep shadow (luma < 40) */
  readonly dark: number;
  /** share of pixels at or near white (luma ≥ 250) */
  readonly clipped: number;
  /** mean HSV saturation, 0..1 (0 = grey) */
  readonly saturation: number;
  /** mean red, green and blue, 0..255 */
  readonly rgb: readonly [number, number, number];
}

/** Statistics of RGBA pixel data laid out row by row from the top. */
export function imageStats(rgba: ArrayLike<number>, width: number, height: number): ImageStats {
  const count = width * height;
  if (!(count > 0) || rgba.length < count * 4) {
    return { mean: 0, std: 0, thirds: [0, 0, 0], nonBlack: 0, dark: 0, clipped: 0, saturation: 0, rgb: [0, 0, 0] };
  }
  let sum = 0;
  let squares = 0;
  let lit = 0;
  let dark = 0;
  let white = 0;
  let saturation = 0;
  let red = 0;
  let green = 0;
  let blue = 0;
  const bandSum = [0, 0, 0];
  const bandCount = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    const band = Math.min(2, Math.floor((y * 3) / height));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = rgba[i] ?? 0;
      const g = rgba[i + 1] ?? 0;
      const b = rgba[i + 2] ?? 0;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += luma;
      squares += luma * luma;
      if (luma > 12) lit += 1;
      if (luma < 40) dark += 1;
      if (luma >= 250) white += 1;
      const max = Math.max(r, g, b);
      if (max > 0) saturation += (max - Math.min(r, g, b)) / max;
      red += r;
      green += g;
      blue += b;
      bandSum[band] = (bandSum[band] ?? 0) + luma;
      bandCount[band] = (bandCount[band] ?? 0) + 1;
    }
  }
  const mean = sum / count;
  const share = (n: number): number => Math.round((n / count) * 1e4) / 1e4;
  const bandMean = (k: number): number => round2((bandSum[k] ?? 0) / Math.max(1, bandCount[k] ?? 0));
  return {
    mean: round2(mean),
    std: round2(Math.sqrt(Math.max(0, squares / count - mean * mean))),
    thirds: [bandMean(0), bandMean(1), bandMean(2)],
    nonBlack: share(lit),
    dark: share(dark),
    clipped: share(white),
    saturation: Math.round((saturation / count) * 1e3) / 1e3,
    rgb: [round2(red / count), round2(green / count), round2(blue / count)],
  };
}

/** Reasons a capture looks broken (empty when it looks like a picture). */
export function captureProblems(stats: ImageStats): string[] {
  const problems: string[] = [];
  if (stats.mean < 8) problems.push('black frame');
  else if (stats.nonBlack < 0.5) problems.push('mostly black');
  if (stats.mean > 247) problems.push('white frame');
  if (stats.std < 3) problems.push('flat image (no detail)');
  return problems;
}
