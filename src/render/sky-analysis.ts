/**
 * Measurements on an equirectangular HDR sky: where the sun (or the brightest glow) is, what
 * colour and strength it has relative to the rest of the sky, and the colour of the horizon.
 * Scene authors use it (through `scripts/assets/render-sky.mjs sun <file.hdr>`) to fill in
 * `SceneData.sun` and `SceneData.skyDome.rotationDeg`; the render context uses the same numbers
 * to calibrate the image-based lighting.
 *
 * Pure and self-contained (no value imports), so Node scripts can import this file directly.
 *
 * Conventions (shared with math.ts):
 * - row 0 of the image is the zenith, three's equirect mapping: u = atan2(z, x) / 2π + 0.5;
 * - azimuth 0° = +Z, 90° = +X; elevation is degrees above the horizon;
 * - a dome rotation of R degrees about +Y (like Object3D.rotation.y) moves every feature of the
 *   sky from azimuth a to azimuth a + R.
 */
import type { EquirectImage } from './math';

export type Rgb3 = [number, number, number];

export interface SkyAnalysis {
  /** azimuth of the sun, or of the brightest glow, in the unrotated image */
  readonly sunAzimuthDeg: number;
  readonly sunElevationDeg: number;
  /** true when a sun disc (energy far above the sky) is in the image */
  readonly hasSunDisc: boolean;
  /** linear colour of the sun or glow, brightest channel = 1 */
  readonly sunColor: Rgb3;
  /** luminance above which a texel counts as sun rather than sky */
  readonly sunCap: number;
  /** illuminance on a surface facing the sun from everything above the cap (image units · sr) */
  readonly sunIlluminance: number;
  /** irradiance on an upward-facing surface from the sky below the cap (image units · sr) */
  readonly skyIrradiance: number;
  /** linear mean colour of the band just above the horizon, brightest channel = 1 */
  readonly horizonColor: Rgb3;
  /** mean luminance of that band */
  readonly horizonLuminance: number;
  /** solid-angle-weighted luminance of the upper hemisphere */
  readonly luminance: { readonly mean: number; readonly p50: number; readonly p90: number; readonly p99: number; readonly p999: number; readonly max: number };
}

export interface SkyAnalysisOptions {
  /** the cap is this multiple of the 99.5th luminance percentile of the upper hemisphere (default 2.5) */
  readonly capMultiple?: number;
  /** elevation range of the horizon band in degrees (default 1.5 to 9) */
  readonly horizonBand?: readonly [number, number];
}

const DEG = Math.PI / 180;
const LOG_MIN = -14;
const LOG_MAX = 22;
const BINS = 4096;

function lum(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wrapDegrees(deg: number): number {
  const d = deg % 360;
  return d < 0 ? d + 360 : d;
}

function normaliseColor(r: number, g: number, b: number): Rgb3 {
  const m = Math.max(r, g, b);
  return m > 0 ? [r / m, g / m, b / m] : [1, 1, 1];
}

/** Weighted percentile from a log-luminance histogram (accurate to about 0.6 %). */
function histogramPercentile(hist: Float64Array, total: number, p: number): number {
  if (!(total > 0)) return 0;
  const target = total * Math.min(1, Math.max(0, p));
  let acc = 0;
  for (let i = 0; i < BINS; i++) {
    acc += hist[i] ?? 0;
    if (acc >= target) return 2 ** (LOG_MIN + ((i + 0.5) / BINS) * (LOG_MAX - LOG_MIN));
  }
  return 2 ** LOG_MAX;
}

/** Direction of an equirect texel centre: azimuth 0° = +Z, 90° = +X. */
function texelDirection(x: number, y: number, width: number, height: number): { x: number; y: number; z: number } {
  const elevation = (0.5 - (y + 0.5) / height) * Math.PI;
  const angle = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
  const c = Math.cos(elevation);
  return { x: c * Math.cos(angle), y: Math.sin(elevation), z: c * Math.sin(angle) };
}

export function analyseSky(image: EquirectImage, options: SkyAnalysisOptions = {}): SkyAnalysis {
  const { width, height, data } = image;
  const capMultiple = options.capMultiple ?? 2.5;
  const [bandLow, bandHigh] = options.horizonBand ?? [1.5, 9];
  const dPhi = (2 * Math.PI) / Math.max(1, width);
  const dTheta = Math.PI / Math.max(1, height);
  const upperRows = Math.floor(height / 2);

  // pass 1: luminance statistics of the upper hemisphere, weighted by solid angle
  const hist = new Float64Array(BINS);
  let weightTotal = 0;
  let lumTotal = 0;
  let lumMax = 0;
  for (let y = 0; y < upperRows; y++) {
    const theta = (y + 0.5) * dTheta;
    const solid = Math.sin(theta) * dTheta * dPhi;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const l = lum(data[o] ?? 0, data[o + 1] ?? 0, data[o + 2] ?? 0);
      if (!(l > 0)) {
        weightTotal += solid;
        continue;
      }
      const bin = Math.min(BINS - 1, Math.max(0, Math.floor(((Math.log2(l) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * BINS)));
      hist[bin] = (hist[bin] ?? 0) + solid;
      weightTotal += solid;
      lumTotal += l * solid;
      if (l > lumMax) lumMax = l;
    }
  }
  const p50 = histogramPercentile(hist, weightTotal, 0.5);
  const p90 = histogramPercentile(hist, weightTotal, 0.9);
  const p99 = histogramPercentile(hist, weightTotal, 0.99);
  const p995 = histogramPercentile(hist, weightTotal, 0.995);
  const p999 = histogramPercentile(hist, weightTotal, 0.999);
  const sunCap = p995 * capMultiple;

  // pass 2: energy above the cap (the sun), sky irradiance below it, the brightest glow and the horizon band
  let sunE = 0;
  const sunDir = [0, 0, 0];
  const sunRgb = [0, 0, 0];
  let glowW = 0;
  const glowDir = [0, 0, 0];
  const glowRgb = [0, 0, 0];
  let skyE = 0;
  let bandW = 0;
  let bandL = 0;
  const bandRgb = [0, 0, 0];
  for (let y = 0; y < upperRows; y++) {
    const theta = (y + 0.5) * dTheta;
    const cosTheta = Math.cos(theta);
    const solid = Math.sin(theta) * dTheta * dPhi;
    const elevationDeg = 90 - theta / DEG;
    const inBand = elevationDeg >= bandLow && elevationDeg <= bandHigh;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const r = data[o] ?? 0;
      const g = data[o + 1] ?? 0;
      const b = data[o + 2] ?? 0;
      const l = lum(r, g, b);
      const capped = Math.min(l, sunCap);
      skyE += capped * cosTheta * solid;
      if (inBand) {
        // the sun itself is not part of the horizon haze
        const s = l > 0 ? capped / l : 0;
        bandW += solid;
        bandL += capped * solid;
        bandRgb[0] = (bandRgb[0] ?? 0) + r * s * solid;
        bandRgb[1] = (bandRgb[1] ?? 0) + g * s * solid;
        bandRgb[2] = (bandRgb[2] ?? 0) + b * s * solid;
      }
      if (l > sunCap) {
        const w = (l - sunCap) * solid;
        const d = texelDirection(x, y, width, height);
        const share = (l - sunCap) / l;
        sunE += w;
        sunDir[0] = (sunDir[0] ?? 0) + d.x * w;
        sunDir[1] = (sunDir[1] ?? 0) + d.y * w;
        sunDir[2] = (sunDir[2] ?? 0) + d.z * w;
        sunRgb[0] = (sunRgb[0] ?? 0) + r * share * solid;
        sunRgb[1] = (sunRgb[1] ?? 0) + g * share * solid;
        sunRgb[2] = (sunRgb[2] ?? 0) + b * share * solid;
      }
      if (l >= p995) {
        const w = l * solid;
        const d = texelDirection(x, y, width, height);
        glowW += w;
        glowDir[0] = (glowDir[0] ?? 0) + d.x * w;
        glowDir[1] = (glowDir[1] ?? 0) + d.y * w;
        glowDir[2] = (glowDir[2] ?? 0) + d.z * w;
        glowRgb[0] = (glowRgb[0] ?? 0) + r * solid;
        glowRgb[1] = (glowRgb[1] ?? 0) + g * solid;
        glowRgb[2] = (glowRgb[2] ?? 0) + b * solid;
      }
    }
  }

  // a sun disc carries a meaningful share of the light; otherwise fall back to the glow
  const hasSunDisc = skyE > 0 && sunE / skyE > 0.05;
  const dir = hasSunDisc ? sunDir : glowDir;
  const rgb = hasSunDisc ? sunRgb : glowRgb;
  const len = Math.hypot(dir[0] ?? 0, dir[1] ?? 0, dir[2] ?? 0);
  let azimuth = 0;
  let elevation = 0;
  if (len > 0 && (hasSunDisc ? sunE : glowW) > 0) {
    const dx = (dir[0] ?? 0) / len;
    const dy = (dir[1] ?? 0) / len;
    const dz = (dir[2] ?? 0) / len;
    elevation = Math.asin(Math.min(1, Math.max(-1, dy))) / DEG;
    azimuth = wrapDegrees(Math.atan2(dx, dz) / DEG);
  }

  return {
    sunAzimuthDeg: azimuth,
    sunElevationDeg: elevation,
    hasSunDisc,
    sunColor: normaliseColor(rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0),
    sunCap,
    sunIlluminance: sunE,
    skyIrradiance: skyE,
    horizonColor: normaliseColor(bandRgb[0] ?? 0, bandRgb[1] ?? 0, bandRgb[2] ?? 0),
    horizonLuminance: bandW > 0 ? bandL / bandW : 0,
    luminance: { mean: weightTotal > 0 ? lumTotal / weightTotal : 0, p50, p90, p99, p999, max: lumMax },
  };
}

/** World azimuth of a sky feature after the dome was rotated by `rotationDeg` about +Y. */
export function rotatedAzimuth(imageAzimuthDeg: number, rotationDeg: number): number {
  return wrapDegrees(imageAzimuthDeg + rotationDeg);
}

/** The dome rotation that puts a feature found at `imageAzimuthDeg` at `worldAzimuthDeg`. */
export function rotationForAzimuth(imageAzimuthDeg: number, worldAzimuthDeg: number): number {
  const r = wrapDegrees(worldAzimuthDeg - imageAzimuthDeg);
  return r > 180 ? r - 360 : r;
}

/**
 * Horizontal texture offset that realises a dome rotation: the sky seen along world direction
 * d is the image along d rotated back by `rotationDeg`, which in equirect space is u + offset.
 */
export function rotationToU(rotationDeg: number): number {
  return rotationDeg / 360;
}

/** A copy of the image rotated by `rotationDeg` about +Y (a horizontal shift with linear filtering). */
export function rotateEquirect(image: EquirectImage, rotationDeg: number): EquirectImage {
  const { width, height, data } = image;
  const out = new Float32Array(data.length);
  const shift = rotationToU(rotationDeg) * width;
  const whole = Math.floor(shift);
  const frac = shift - whole;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = (((x + whole) % width) + width) % width;
      const x1 = (x0 + 1) % width;
      const a = (row + x0) * 4;
      const b = (row + x1) * 4;
      const o = (row + x) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = (data[a + c] ?? 0) * (1 - frac) + (data[b + c] ?? 0) * frac;
    }
  }
  return { width, height, data: out };
}

function linearToSrgb(c: number): number {
  const v = Math.min(1, Math.max(0, c));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

/** '#rrggbb' of a linear colour (clamped to [0, 1]). */
export function linearToHex(color: readonly [number, number, number]): string {
  return `#${color.map((c) => Math.round(linearToSrgb(c) * 255).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The nominal illuminance of every photographed sky, in lux, on an upward-facing surface with
 * `environment.intensity` = 1. HDR files carry no absolute scale, so the render context fixes
 * one: `SceneData.sun.illuminance` is read against it. A sun of DOME_SKY_LUX is as strong as the
 * whole sky; a clear midday sun is about five times that; a low sun in haze a fraction of it.
 */
export const DOME_SKY_LUX = 10_000;

export interface SunRecommendation {
  /** for SceneData.sun.azimuthDeg with the given dome rotation */
  readonly azimuthDeg: number;
  /** measured elevation, raised to `minElevationDeg` so shadows keep a usable length */
  readonly elevationDeg: number;
  /** for SceneData.sun.illuminance (lux against DOME_SKY_LUX) */
  readonly illuminance: number;
  /** for SceneData.sun.color */
  readonly color: string;
  /** a fog colour taken from the horizon band */
  readonly fogColor: string;
}

export interface SunRecommendationOptions {
  readonly rotationDeg?: number;
  /** default 5° */
  readonly minElevationDeg?: number;
  /** key-light strength relative to the sky when the image has no sun disc (default 0.55) */
  readonly glowKey?: number;
}

/** SceneData values that agree with the sky. */
export function recommendSun(analysis: SkyAnalysis, options: SunRecommendationOptions = {}): SunRecommendation {
  const rotation = options.rotationDeg ?? 0;
  const minElevation = options.minElevationDeg ?? 5;
  const ratio = analysis.hasSunDisc && analysis.skyIrradiance > 0 ? analysis.sunIlluminance / analysis.skyIrradiance : (options.glowKey ?? 0.55);
  return {
    azimuthDeg: Math.round(rotatedAzimuth(analysis.sunAzimuthDeg, rotation) * 10) / 10,
    elevationDeg: Math.round(Math.max(minElevation, analysis.sunElevationDeg) * 10) / 10,
    illuminance: Math.round(DOME_SKY_LUX * ratio),
    color: linearToHex(analysis.sunColor),
    fogColor: linearToHex(analysis.horizonColor),
  };
}
