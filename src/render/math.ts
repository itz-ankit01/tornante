/**
 * Pure rendering math (no three.js, no DOM) so it can be unit-tested in Node.
 *
 * Conventions:
 * - World is Y-up. Sun direction follows config/scene-autumn.ts (shared with world/ and camera/):
 *   `Vector3.setFromSphericalCoords(1, 90° − elevation, azimuth)`, i.e. azimuth 0° = +Z,
 *   90° = +X, as in the three.js Sky example. Elevation is degrees above the horizon.
 * - "Pre-exposed" units: every light intensity and emitted radiance is multiplied by the camera
 *   exposure `1 / (1.2 · 2^EV100)` before rendering, so HDR buffers hold values around 0–10
 *   (half floats overflow at 65504 with raw photometric values).
 */
import type { Vec3 } from '../app/types';

const DEG = Math.PI / 180;

/** Unit vector pointing from the scene TO the sun (azimuth 0° = +Z, 90° = +X). */
export function sunDirection(azimuthDeg: number, elevationDeg: number): Vec3 {
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  const horizontal = Math.cos(el);
  return { x: Math.sin(az) * horizontal, y: Math.sin(el), z: Math.cos(az) * horizontal };
}

/** Photographic exposure for an EV100 (ISO 100, saturation-based, K = 12.5 → factor 1.2). */
export function ev100ToExposure(ev100: number): number {
  return 1 / (1.2 * 2 ** ev100);
}

/**
 * Resolves `SceneData.sun.illuminance` to a pre-exposed DirectionalLight intensity.
 * The field is in lux (clear-sky sun: 30 000–110 000). Values below 1000 cannot be
 * daylight lux and are treated as an already pre-exposed intensity (defensive).
 */
export function preExposedSunIntensity(illuminanceLux: number, ev100: number): number {
  if (!Number.isFinite(illuminanceLux) || illuminanceLux <= 0) return 0;
  if (illuminanceLux < 1000) return illuminanceLux;
  return illuminanceLux * ev100ToExposure(ev100);
}

/** Henyey–Greenstein phase function, normalised over the sphere (1/sr). */
export function henyeyGreenstein(cosTheta: number, g: number): number {
  const gg = Math.min(0.999, Math.max(-0.999, g));
  const denom = Math.max(1e-6, 1 + gg * gg - 2 * gg * cosTheta);
  return (1 - gg * gg) / (4 * Math.PI * denom ** 1.5);
}

/**
 * Snaps a coordinate (in light space) to the shadow-map texel grid so a moving shadow camera
 * doesn't make shadows and shafts shimmer.
 */
export function snapToTexel(value: number, texelSize: number): number {
  if (!(texelSize > 0)) return value;
  return Math.round(value / texelSize) * texelSize;
}

/**
 * Optical depth along a straight ray through exponential height fog with density
 * `density · exp(−falloff · (y − baseHeight))` per metre (closed-form integral).
 * Mirrors the TSL implementation in fog.ts.
 */
export function heightFogOpticalDepth(
  cameraY: number,
  pointY: number,
  distance: number,
  density: number,
  falloff: number,
  baseHeight: number,
): number {
  if (distance <= 0 || density <= 0) return 0;
  const k = Math.max(0, falloff);
  const atCamera = density * Math.exp(-k * (cameraY - baseHeight));
  const kdy = k * (pointY - cameraY);
  // (1 − e^(−kΔy)) / (kΔy) → 1 − kΔy/2 as kΔy → 0
  const shape = Math.abs(kdy) < 1e-4 ? 1 - kdy * 0.5 : (1 - Math.exp(-kdy)) / kdy;
  return atCamera * distance * shape;
}

/** Fraction of the surface colour replaced by fog (0 = clear, 1 = fully fogged). */
export function fogAmount(opticalDepth: number, distance: number, rangeNear: number, rangeFar: number): number {
  const height = 1 - Math.exp(-Math.max(0, opticalDepth));
  const t = rangeFar > rangeNear ? Math.min(1, Math.max(0, (distance - rangeNear) / (rangeFar - rangeNear))) : 0;
  const range = t * t * (3 - 2 * t);
  return 1 - (1 - height) * (1 - range);
}

/** Rec. 709 relative luminance of linear RGB. */
export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Parses '#rgb', '#rrggbb' or 'rrggbb' to sRGB components in [0, 1]. Returns null for
 * anything else (named colours are not supported on purpose: SceneData uses hex).
 */
export function parseHexColor(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (match === null) return null;
  let digits = match[1] ?? '';
  if (digits.length === 3) digits = digits.replace(/./g, (c) => c + c);
  const n = Number.parseInt(digits, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** sRGB transfer function → linear. */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** An equirectangular HDR image as linear float RGBA (row 0 = top = +Y). */
export interface EquirectImage {
  readonly width: number;
  readonly height: number;
  /** RGBA, length = width · height · 4 */
  readonly data: Float32Array;
}

/**
 * Chooses the luminance cap that removes the sun from an HDRI used only for image-based
 * lighting (the DirectionalLight already carries the sun). The cap is a multiple of a high
 * percentile so bright sky gaps survive while the few sun pixels do not.
 */
export function sunClampThreshold(image: EquirectImage, percentileRank = 0.995, multiple = 2): number {
  const n = image.width * image.height;
  if (n === 0) return 0;
  const lums = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    lums[i] = luminance(image.data[o] ?? 0, image.data[o + 1] ?? 0, image.data[o + 2] ?? 0);
  }
  lums.sort();
  const index = Math.min(n - 1, Math.max(0, Math.floor(percentileRank * (n - 1))));
  return (lums[index] ?? 0) * multiple;
}

/** Scales every texel brighter than `maxLuminance` down to it (hue preserved). In place. */
export function clampLuminance(image: EquirectImage, maxLuminance: number): number {
  let clamped = 0;
  const n = image.width * image.height;
  const d = image.data;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = d[o] ?? 0;
    const g = d[o + 1] ?? 0;
    const b = d[o + 2] ?? 0;
    const l = luminance(r, g, b);
    if (l > maxLuminance && l > 0) {
      const s = maxLuminance / l;
      d[o] = r * s;
      d[o + 1] = g * s;
      d[o + 2] = b * s;
      clamped++;
    }
  }
  return clamped;
}

/**
 * Irradiance (luminance-weighted) an upward-facing surface receives from an equirectangular
 * environment: E = Σ L · max(0, cos θ) · dω. A uniform radiance L over the upper hemisphere
 * gives π · L.
 */
export function upwardIrradiance(image: EquirectImage): number {
  const { width, height, data } = image;
  if (width === 0 || height === 0) return 0;
  const dPhi = (2 * Math.PI) / width;
  const dTheta = Math.PI / height;
  let total = 0;
  for (let y = 0; y < height; y++) {
    // polar angle from +Y at the texel centre
    const theta = (y + 0.5) * dTheta;
    const cosTheta = Math.cos(theta);
    if (cosTheta <= 0) continue;
    const solidAngle = Math.sin(theta) * dTheta * dPhi;
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      rowSum += luminance(data[o] ?? 0, data[o + 1] ?? 0, data[o + 2] ?? 0);
    }
    total += rowSum * cosTheta * solidAngle;
  }
  return total;
}

/** Irradiance per channel an upward-facing surface receives from an equirectangular environment. */
export function upwardIrradianceRgb(image: EquirectImage): [number, number, number] {
  const { width, height, data } = image;
  const out: [number, number, number] = [0, 0, 0];
  if (width === 0 || height === 0) return out;
  const dPhi = (2 * Math.PI) / width;
  const dTheta = Math.PI / height;
  for (let y = 0; y < height; y++) {
    const theta = (y + 0.5) * dTheta;
    const cosTheta = Math.cos(theta);
    if (cosTheta <= 0) break;
    const weight = cosTheta * Math.sin(theta) * dTheta * dPhi;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      out[0] += (data[o] ?? 0) * weight;
      out[1] += (data[o + 1] ?? 0) * weight;
      out[2] += (data[o + 2] ?? 0) * weight;
    }
  }
  return out;
}

/**
 * White-balance multipliers that take `strength` (0..1) of the colour cast of a light out of the
 * picture while keeping its luminance: a camera's automatic white balance, held back so that an
 * evening still looks like one.
 */
export function whiteBalanceFor(light: readonly [number, number, number], strength: number): [number, number, number] {
  const l = luminance(light[0], light[1], light[2]);
  if (!(l > 0) || !(light[0] > 0) || !(light[1] > 0) || !(light[2] > 0)) return [1, 1, 1];
  const s = Math.min(1, Math.max(0, strength));
  const gains: [number, number, number] = [(l / light[0]) ** s, (l / light[1]) ** s, (l / light[2]) ** s];
  // the balanced light keeps the luminance it had
  const after = luminance(light[0] * gains[0], light[1] * gains[1], light[2] * gains[2]);
  const k = l / after;
  return [gains[0] * k, gains[1] * k, gains[2] * k];
}

/** World direction of an equirect texel centre (row 0 = top = +Y), using three's equirectUV mapping. */
export function equirectDirection(x: number, y: number, width: number, height: number): Vec3 {
  const u = (x + 0.5) / width;
  const v = 1 - (y + 0.5) / height;
  const elevation = (v - 0.5) * Math.PI;
  const azimuth = (u - 0.5) * 2 * Math.PI;
  const c = Math.cos(elevation);
  return { x: c * Math.cos(azimuth), y: Math.sin(elevation), z: c * Math.sin(azimuth) };
}

export type Rgb = readonly [number, number, number];

export interface ForestEnvironmentParams {
  /** unit vector to the sun */
  readonly sunDirection: Vec3;
  /** linear colours */
  readonly canopyLow: Rgb;
  readonly canopyHigh: Rgb;
  readonly trunk: Rgb;
  readonly litter: Rgb;
  readonly sunTint: Rgb;
}

function smooth(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Procedural closed-canopy forest environment (relative radiance; calibrate with
 * environmentScale): translucent yellow-green canopy that glows towards the sun with small sky
 * gaps, dark trunks and undergrowth around the horizon, warm leaf litter below.
 */
export function forestEnvironmentImage(width: number, height: number, p: ForestEnvironmentParams): EquirectImage {
  const data = new Float32Array(width * height * 4);
  const sky: Rgb = [0.75, 0.86, 1.0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = equirectDirection(x, y, width, height);
      const up = d.y;
      const towardSun = Math.max(0, d.x * p.sunDirection.x + d.y * p.sunDirection.y + d.z * p.sunDirection.z);
      const glow = towardSun ** 6 * 2.4 + towardSun ** 48 * 6;
      const h = smooth(0.2, 0.9, up);
      const out: number[] = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const canopy = (p.canopyLow[c] ?? 0) + ((p.canopyHigh[c] ?? 0) - (p.canopyLow[c] ?? 0)) * h;
        const upper = canopy * 1.05 + (sky[c] ?? 0) * 0.35 + (p.sunTint[c] ?? 0) * glow;
        const horizon = (p.trunk[c] ?? 0) * 0.45;
        const ground = (p.litter[c] ?? 0) * 0.6;
        const above = horizon + (upper - horizon) * smooth(0.02, 0.45, up);
        out[c] = ground + (above - ground) * smooth(-0.25, 0.02, up);
      }
      const o = (y * width + x) * 4;
      data[o] = out[0] ?? 0;
      data[o + 1] = out[1] ?? 0;
      data[o + 2] = out[2] ?? 0;
      data[o + 3] = 1;
    }
  }
  return { width, height, data };
}

/**
 * Blends `overlay` into `base` (same size) with a weight that depends on elevation: `below`
 * under the horizon, `horizon` at it and `above` towards the zenith. In place on `base`.
 */
export function blendByElevation(base: EquirectImage, overlay: EquirectImage, below: number, horizon: number, above: number): void {
  if (base.width !== overlay.width || base.height !== overlay.height) throw new Error('blendByElevation: size mismatch');
  const { width, height } = base;
  for (let y = 0; y < height; y++) {
    const up = Math.sin((1 - (y + 0.5) / height - 0.5) * Math.PI);
    const w = up < 0 ? below + (horizon - below) * smooth(-0.3, 0, up) : horizon + (above - horizon) * smooth(0, 0.4, up);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const a = base.data[o + c] ?? 0;
        base.data[o + c] = a + ((overlay.data[o + c] ?? 0) - a) * w;
      }
    }
  }
}

/**
 * Replaces what lies below the horizon by the light a matt ground of the given albedo sends back
 * up under this sky (radiance = albedo · E / π per channel), blending over the last few degrees
 * above the nadir side of the horizon. In place.
 */
export function groundBounce(image: EquirectImage, albedo: number): void {
  const { width, height, data } = image;
  if (width === 0 || height === 0) return;
  const ground = upwardIrradianceRgb(image).map((e) => (Math.max(0, albedo) * e) / Math.PI);
  for (let y = 0; y < height; y++) {
    const elevationDeg = 90 - ((y + 0.5) / height) * 180;
    const w = 1 - smooth(-3, 0.5, elevationDeg);
    if (w <= 0) continue;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const a = data[o + c] ?? 0;
        data[o + c] = a + ((ground[c] ?? 0) - a) * w;
      }
    }
  }
}

export interface SkyGradientParams {
  /** unit vector to the sun */
  readonly sunDirection: Vec3;
  /** linear colours */
  readonly zenith: Rgb;
  readonly horizon: Rgb;
  readonly sunTint: Rgb;
  readonly groundAlbedo: number;
}

/**
 * A plain evening sky (relative radiance; calibrate with environmentScale): horizon colour
 * rising to the zenith colour, a glow towards the sun and a dark ground. Stands in for a
 * photographed sky until its HDR has loaded.
 */
export function skyGradientImage(width: number, height: number, p: SkyGradientParams): EquirectImage {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = equirectDirection(x, y, width, height);
      const towardSun = Math.max(0, d.x * p.sunDirection.x + d.y * p.sunDirection.y + d.z * p.sunDirection.z);
      const glow = towardSun ** 8 * 1.6;
      const rise = smooth(0, 0.7, d.y);
      const aboveHorizon = smooth(-0.05, 0.02, d.y);
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const sky = (p.horizon[c] ?? 0) + ((p.zenith[c] ?? 0) - (p.horizon[c] ?? 0)) * rise + (p.sunTint[c] ?? 0) * glow;
        const ground = (p.horizon[c] ?? 0) * p.groundAlbedo * 2;
        data[o + c] = ground + (sky - ground) * aboveHorizon;
      }
      data[o + 3] = 1;
    }
  }
  return { width, height, data };
}

/** Multiplies RGB of every texel by `scale`. In place. */
export function scaleImage(image: EquirectImage, scale: number): void {
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = (d[i] ?? 0) * scale;
    d[i + 1] = (d[i + 1] ?? 0) * scale;
    d[i + 2] = (d[i + 2] ?? 0) * scale;
  }
}

/**
 * Multiplier that makes an environment deliver `targetIrradiance` to an upward-facing surface.
 * Falls back to 1 for black or invalid images.
 */
export function environmentScale(measuredIrradiance: number, targetIrradiance: number): number {
  if (!(measuredIrradiance > 0) || !(targetIrradiance > 0)) return 1;
  return targetIrradiance / measuredIrradiance;
}

/**
 * Cascade ends as fractions of the shadow distance: each cascade ends at `ratio` of the next
 * one's end, the last at 1. A small ratio gives the first cascade a tight box around the car,
 * where a long evening shadow needs its texels.
 */
export function cascadeSplits(cascades: number, ratio: number): number[] {
  const n = Math.max(1, Math.floor(cascades));
  const r = Math.min(0.9, Math.max(0.05, ratio));
  const splits: number[] = [];
  for (let i = 0; i < n; i++) splits.push(i === n - 1 ? 1 : r ** (n - 1 - i));
  return splits;
}

/**
 * Whether something refreshed every `every` frames is due on `frame`: on the frames f with
 * f mod every = phase mod every. `phase` moves it off the frames of other such things
 * (`staggerPhases` chooses phases that spread the load).
 */
export function dueThisFrame(frame: number, every: number, phase: number): boolean {
  const period = Math.max(1, Math.floor(every));
  if (period === 1) return true;
  const offset = ((Math.floor(phase) % period) + period) % period;
  return ((Math.floor(frame) % period) + period) % period === offset;
}

/**
 * Frame offsets that spread things refreshed every `periods[i]` frames evenly over the frames:
 * thing i is due on the frames f with f mod periods[i] = offsets[i] (see `dueThisFrame`).
 * Shorter periods are placed first, each on the offset whose frames are least loaded so far, so
 * periods whose shares add up to one (2, 4, 4) put exactly one refresh on every frame.
 */
export function staggerPhases(periods: readonly number[]): number[] {
  const clean = periods.map((p) => Math.max(1, Math.floor(Number.isFinite(p) ? p : 1)));
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const cycle = Math.min(
    240,
    clean.reduce((l, p) => (l * p) / gcd(l, p), 1),
  );
  const load = new Array<number>(cycle).fill(0);
  const phases = new Array<number>(clean.length).fill(0);
  const order = clean.map((_, i) => i).sort((a, b) => (clean[a] ?? 1) - (clean[b] ?? 1) || a - b);
  for (const i of order) {
    const period = clean[i] ?? 1;
    if (period <= 1) continue;
    let bestPhase = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let phase = 0; phase < period; phase++) {
      let worst = 0;
      let sum = 0;
      for (let f = phase; f < cycle; f += period) {
        worst = Math.max(worst, load[f] ?? 0);
        sum += load[f] ?? 0;
      }
      const cost = worst * 1000 + sum;
      if (cost < bestCost) {
        bestCost = cost;
        bestPhase = phase;
      }
    }
    for (let f = bestPhase; f < cycle; f += period) load[f] = (load[f] ?? 0) + 1;
    phases[i] = bestPhase;
  }
  return phases;
}

/** Exponential moving average helper used by the frame timers. */
export function ema(previous: number, sample: number, alpha: number): number {
  return Number.isNaN(previous) ? sample : previous + (sample - previous) * alpha;
}
