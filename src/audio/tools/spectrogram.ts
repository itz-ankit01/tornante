/**
 * Spectrogram and spectrum plots rendered straight into RGBA pixels (no canvas needed, so the
 * same code draws in Node and in the browser). Development tooling for auditing renders by eye:
 * harmonic tracks, formant bands, shift gaps and crackles are all visible at a glance.
 */
import { Stft } from './analysis';

export interface Image {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, row-major */
  data: Uint8ClampedArray;
}

export interface Overlay {
  time: ArrayLike<number>;
  hz: ArrayLike<number>;
  /** RGB */
  color: readonly [number, number, number];
}

export interface SpectrogramOptions {
  width?: number;
  height?: number;
  minHz?: number;
  maxHz?: number;
  minDb?: number;
  maxDb?: number;
  fftSize?: number;
  title?: string;
  overlays?: readonly Overlay[];
}

// 3x5 pixel font, rows top to bottom, 3 bits per row.
const FONT: Record<string, readonly number[]> = {
  '0': [7, 5, 5, 5, 7], '1': [2, 6, 2, 2, 7], '2': [7, 1, 7, 4, 7], '3': [7, 1, 7, 1, 7], '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7], '6': [7, 4, 7, 5, 7], '7': [7, 1, 2, 2, 2], '8': [7, 5, 7, 5, 7], '9': [7, 5, 7, 1, 7],
  A: [2, 5, 7, 5, 5], B: [6, 5, 6, 5, 6], C: [3, 4, 4, 4, 3], D: [6, 5, 5, 5, 6], E: [7, 4, 6, 4, 7],
  F: [7, 4, 6, 4, 4], G: [3, 4, 5, 5, 3], H: [5, 5, 7, 5, 5], I: [7, 2, 2, 2, 7], J: [1, 1, 1, 5, 2],
  K: [5, 6, 4, 6, 5], L: [4, 4, 4, 4, 7], M: [5, 7, 7, 5, 5], N: [6, 5, 5, 5, 5], O: [2, 5, 5, 5, 2],
  P: [6, 5, 6, 4, 4], Q: [2, 5, 5, 6, 3], R: [6, 5, 6, 5, 5], S: [3, 4, 2, 1, 6], T: [7, 2, 2, 2, 2],
  U: [5, 5, 5, 5, 7], V: [5, 5, 5, 5, 2], W: [5, 5, 7, 7, 5], X: [5, 5, 2, 5, 5], Y: [5, 5, 2, 2, 2],
  Z: [7, 1, 2, 4, 7], '.': [0, 0, 0, 0, 2], '-': [0, 0, 7, 0, 0], ':': [0, 2, 0, 2, 0], '/': [1, 1, 2, 4, 4],
  '%': [5, 1, 2, 4, 5], '=': [0, 7, 0, 7, 0], '+': [0, 2, 7, 2, 0], ',': [0, 0, 0, 2, 4], '(': [1, 2, 2, 2, 1],
  ')': [4, 2, 2, 2, 4],
};

// "inferno"-like colour stops
const STOPS: readonly (readonly [number, number, number])[] = [
  [0, 0, 4],
  [31, 12, 72],
  [85, 15, 109],
  [136, 34, 106],
  [186, 54, 85],
  [227, 89, 51],
  [249, 140, 10],
  [249, 201, 50],
  [252, 255, 164],
];

function colourMap(t: number, out: Uint8ClampedArray, offset: number): void {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const a = STOPS[i]!;
  const b = STOPS[i + 1]!;
  out[offset] = a[0] + (b[0] - a[0]) * f;
  out[offset + 1] = a[1] + (b[1] - a[1]) * f;
  out[offset + 2] = a[2] + (b[2] - a[2]) * f;
  out[offset + 3] = 255;
}

function setPixel(img: Image, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  img.data[o] = r;
  img.data[o + 1] = g;
  img.data[o + 2] = b;
  img.data[o + 3] = 255;
}

export function drawText(img: Image, text: string, x: number, y: number, scale = 2, color: readonly [number, number, number] = [215, 220, 210]): void {
  let cx = x;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT[ch];
    if (glyph) {
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 3; col++) {
          if (glyph[row]! & (4 >> col)) {
            for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) setPixel(img, cx + col * scale + sx, y + row * scale + sy, color[0], color[1], color[2]);
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

export function textWidth(text: string, scale = 2): number {
  return text.length * 4 * scale;
}

function formatHz(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}K` : `${hz}`;
}

const FREQ_TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];

/** Log-frequency spectrogram of a mono signal with axes, title and optional frequency overlays. */
export function renderSpectrogram(x: Float32Array, sampleRate: number, options: SpectrogramOptions = {}): Image {
  const plotW = options.width ?? 1200;
  const plotH = options.height ?? 520;
  const minHz = options.minHz ?? 40;
  const maxHz = Math.min(options.maxHz ?? 16000, sampleRate / 2);
  const minDb = options.minDb ?? -100;
  const maxDb = options.maxDb ?? -10;
  const fftSize = options.fftSize ?? 4096;
  const left = 52;
  const top = 16;
  const bottom = 18;
  const right = 8;
  const img: Image = { width: left + plotW + right, height: top + plotH + bottom, data: new Uint8ClampedArray((left + plotW + right) * (top + plotH + bottom) * 4) };
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 14;
    img.data[i + 1] = 15;
    img.data[i + 2] = 17;
    img.data[i + 3] = 255;
  }
  const duration = x.length / sampleRate;
  const stft = new Stft(fftSize);
  const mag = new Float32Array(stft.bins);
  const binHz = sampleRate / fftSize;
  const logMin = Math.log(minHz);
  const logSpan = Math.log(maxHz) - logMin;
  // bin range covered by each pixel row
  const rowLo = new Float32Array(plotH);
  const rowHi = new Float32Array(plotH);
  for (let r = 0; r < plotH; r++) {
    const f0 = Math.exp(logMin + ((plotH - 1 - r) / plotH) * logSpan);
    const f1 = Math.exp(logMin + ((plotH - r) / plotH) * logSpan);
    rowLo[r] = f0 / binHz;
    rowHi[r] = f1 / binHz;
  }
  for (let c = 0; c < plotW; c++) {
    const centre = Math.round(((c + 0.5) / plotW) * x.length);
    stft.magnitudes(x, centre - fftSize / 2, mag);
    for (let r = 0; r < plotH; r++) {
      const lo = rowLo[r]!;
      const hi = rowHi[r]!;
      let m: number;
      if (hi - lo < 1) {
        const k = Math.min(mag.length - 2, Math.floor((lo + hi) / 2));
        const f = (lo + hi) / 2 - k;
        m = mag[k]! + (mag[k + 1]! - mag[k]!) * Math.max(0, Math.min(1, f));
      } else {
        m = 0;
        const k1 = Math.min(mag.length - 1, Math.ceil(hi));
        for (let k = Math.floor(lo); k <= k1; k++) if (mag[k]! > m) m = mag[k]!;
      }
      const db = 20 * Math.log10(m > 1e-12 ? m : 1e-12);
      colourMap((db - minDb) / (maxDb - minDb), img.data, ((top + r) * img.width + left + c) * 4);
    }
  }
  const yOf = (hz: number): number => top + Math.round((1 - (Math.log(hz) - logMin) / logSpan) * plotH);
  for (const tick of FREQ_TICKS) {
    if (tick < minHz || tick > maxHz) continue;
    const y = yOf(tick);
    for (let px = left - 4; px < left; px++) setPixel(img, px, y, 200, 200, 200);
    for (let px = left; px < left + plotW; px += 6) setPixel(img, px, y, 90, 90, 90);
    const label = formatHz(tick);
    drawText(img, label, left - 6 - textWidth(label), y - 4);
  }
  const stepS = duration > 20 ? 5 : duration > 6 ? 1 : 0.5;
  for (let t = 0; t <= duration + 1e-6; t += stepS) {
    const px = left + Math.round((t / duration) * plotW);
    for (let py = top + plotH; py < top + plotH + 4; py++) setPixel(img, px, py, 200, 200, 200);
    const label = `${Math.round(t * 10) / 10}`;
    drawText(img, label, px - textWidth(label) / 2, top + plotH + 6);
  }
  for (const overlay of options.overlays ?? []) {
    const n = Math.min(overlay.time.length, overlay.hz.length);
    for (let i = 0; i < n; i++) {
      const hz = overlay.hz[i]!;
      if (!(hz >= minHz && hz <= maxHz)) continue;
      const px = left + Math.round((overlay.time[i]! / duration) * plotW);
      if (px < left || px >= left + plotW) continue;
      setPixel(img, px, yOf(hz), overlay.color[0], overlay.color[1], overlay.color[2]);
    }
  }
  if (options.title) drawText(img, options.title, left, 3);
  return img;
}

export interface CurvePlotOptions {
  width?: number;
  height?: number;
  minHz?: number;
  maxHz?: number;
  minDb?: number;
  maxDb?: number;
  title?: string;
  /** vertical markers (for example expected harmonics) */
  markersHz?: readonly number[];
}

/** Magnitude spectrum (full-scale sine = 1) as a dB curve over a log-frequency axis. */
export function renderSpectrumPlot(mag: Float32Array, sampleRate: number, fftSize: number, options: CurvePlotOptions = {}): Image {
  const plotW = options.width ?? 1200;
  const plotH = options.height ?? 420;
  const minHz = options.minHz ?? 30;
  const maxHz = Math.min(options.maxHz ?? 16000, sampleRate / 2);
  const minDb = options.minDb ?? -110;
  const maxDb = options.maxDb ?? -10;
  const left = 52;
  const top = 16;
  const bottom = 18;
  const right = 8;
  const img: Image = { width: left + plotW + right, height: top + plotH + bottom, data: new Uint8ClampedArray((left + plotW + right) * (top + plotH + bottom) * 4) };
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 14;
    img.data[i + 1] = 15;
    img.data[i + 2] = 17;
    img.data[i + 3] = 255;
  }
  const binHz = sampleRate / fftSize;
  const logMin = Math.log(minHz);
  const logSpan = Math.log(maxHz) - logMin;
  const xOf = (hz: number): number => left + Math.round(((Math.log(hz) - logMin) / logSpan) * plotW);
  const yOf = (db: number): number => top + Math.round((1 - (Math.min(maxDb, Math.max(minDb, db)) - minDb) / (maxDb - minDb)) * plotH);
  for (let db = Math.ceil(minDb / 10) * 10; db <= maxDb; db += 10) {
    const y = yOf(db);
    for (let px = left; px < left + plotW; px += 4) setPixel(img, px, y, 60, 60, 60);
    const label = `${db}`;
    drawText(img, label, left - 6 - textWidth(label), y - 4);
  }
  for (const tick of FREQ_TICKS) {
    if (tick < minHz || tick > maxHz) continue;
    const px = xOf(tick);
    for (let py = top; py < top + plotH; py += 4) setPixel(img, px, py, 60, 60, 60);
    const label = formatHz(tick);
    drawText(img, label, px - textWidth(label) / 2, top + plotH + 6);
  }
  for (const hz of options.markersHz ?? []) {
    if (hz < minHz || hz > maxHz) continue;
    const px = xOf(hz);
    for (let py = top; py < top + 10; py++) setPixel(img, px, py, 90, 200, 255);
  }
  for (let c = 0; c < plotW; c++) {
    const f0 = Math.exp(logMin + (c / plotW) * logSpan);
    const f1 = Math.exp(logMin + ((c + 1) / plotW) * logSpan);
    const k0 = Math.max(1, Math.floor(f0 / binHz));
    const k1 = Math.min(mag.length - 1, Math.max(k0, Math.ceil(f1 / binHz)));
    let m = 0;
    for (let k = k0; k <= k1; k++) if (mag[k]! > m) m = mag[k]!;
    const y = yOf(20 * Math.log10(m > 1e-12 ? m : 1e-12));
    for (let py = y; py < top + plotH; py++) {
      const shade = py === y ? 255 : 70;
      setPixel(img, left + c, py, py === y ? 255 : 40, py === y ? 190 : 80 + (shade >> 3), py === y ? 60 : 110);
    }
  }
  if (options.title) drawText(img, options.title, left, 3);
  return img;
}

export interface WaveformOptions {
  width?: number;
  height?: number;
  /** full-scale value of the vertical axis (default: the signal's own peak, rounded up) */
  range?: number;
  title?: string;
}

/** Time-domain plot of a short stretch of signal: one or more traces stacked vertically. */
export function renderWaveform(traces: readonly Float32Array[], sampleRate: number, options: WaveformOptions = {}): Image {
  const plotW = options.width ?? 1200;
  const rowH = options.height ?? 180;
  const left = 52;
  const top = 16;
  const bottom = 18;
  const right = 8;
  const rows = Math.max(1, traces.length);
  const img: Image = { width: left + plotW + right, height: top + rowH * rows + bottom, data: new Uint8ClampedArray((left + plotW + right) * (top + rowH * rows + bottom) * 4) };
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 14;
    img.data[i + 1] = 15;
    img.data[i + 2] = 17;
    img.data[i + 3] = 255;
  }
  let peak = 0;
  for (const trace of traces) for (let i = 0; i < trace.length; i++) peak = Math.max(peak, Math.abs(trace[i]!));
  const range = options.range ?? (peak > 0 ? peak * 1.1 : 1);
  const n = traces[0]?.length ?? 0;
  for (let r = 0; r < rows; r++) {
    const trace = traces[r]!;
    const mid = top + r * rowH + rowH / 2;
    for (let px = left; px < left + plotW; px += 3) setPixel(img, px, Math.round(mid), 60, 60, 60);
    let prevY = Math.round(mid);
    for (let c = 0; c < plotW; c++) {
      const i0 = Math.floor((c / plotW) * n);
      const i1 = Math.max(i0 + 1, Math.floor(((c + 1) / plotW) * n));
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = i0; i < i1 && i < n; i++) {
        const v = trace[i]!;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (lo === Infinity) continue;
      const yHi = Math.round(mid - (Math.max(-range, Math.min(range, hi)) / range) * (rowH / 2 - 4));
      const yLo = Math.round(mid - (Math.max(-range, Math.min(range, lo)) / range) * (rowH / 2 - 4));
      const a = Math.min(yHi, prevY);
      const b = Math.max(yLo, prevY);
      for (let y = a; y <= b; y++) setPixel(img, left + c, y, 255, 190, 60);
      prevY = Math.round((yHi + yLo) / 2);
    }
    drawText(img, `${(20 * Math.log10(range > 1e-9 ? range : 1e-9)).toFixed(0)}DB`, 2, top + r * rowH + 4);
  }
  const duration = n / sampleRate;
  const stepS = duration > 0.5 ? 0.1 : duration > 0.05 ? 0.01 : 0.001;
  for (let t = 0; t <= duration + 1e-9; t += stepS) {
    const px = left + Math.round((t / duration) * plotW);
    for (let py = top + rowH * rows; py < top + rowH * rows + 4; py++) setPixel(img, px, py, 200, 200, 200);
    const label = `${Math.round(t * 1000)}`;
    drawText(img, label, px - textWidth(label) / 2, top + rowH * rows + 6);
  }
  if (options.title) drawText(img, options.title, left, 3);
  return img;
}
