/**
 * Signal analysis used to audit renders numerically: peak and true peak, RMS, loudness (LUFS),
 * spectra, spectral centroid over time and harmonic tracking. Development tooling — nothing in
 * the game imports this file, so it never reaches the shipped bundle.
 */

export function peakAbs(x: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]!);
    if (a > peak) peak = a;
  }
  return peak;
}

export function rms(x: Float32Array, start = 0, end = x.length): number {
  const a = Math.max(0, start);
  const b = Math.min(x.length, end);
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i++) sum += x[i]! * x[i]!;
  return Math.sqrt(sum / (b - a));
}

export function mean(x: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += x[i]!;
  return x.length ? sum / x.length : 0;
}

export function toDb(linear: number): number {
  return 20 * Math.log10(linear > 1e-12 ? linear : 1e-12);
}

export function countAtOrAbove(x: Float32Array, threshold: number): number {
  let n = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]!) >= threshold) n++;
  return n;
}

/**
 * Inter-sample ("true") peak by 4x windowed-sinc interpolation, as a streaming meter would see
 * it. Always >= the sample peak.
 */
export function truePeak(x: Float32Array, oversample = 4): number {
  const half = 8;
  const taps = half * 2;
  const kernels: Float32Array[] = [];
  for (let p = 1; p < oversample; p++) {
    const frac = p / oversample;
    const h = new Float32Array(taps);
    let sum = 0;
    for (let j = 0; j < taps; j++) {
      const t = j - (half - 1) - frac;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * t) / half);
      const s = Math.abs(t) < 1e-9 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      h[j] = s * w;
      sum += h[j]!;
    }
    for (let j = 0; j < taps; j++) h[j]! /= sum;
    kernels.push(h);
  }
  let peak = peakAbs(x);
  const n = x.length;
  for (let i = 0; i + taps <= n; i++) {
    for (const h of kernels) {
      let y = 0;
      for (let j = 0; j < taps; j++) y += x[i + j]! * h[j]!;
      const a = Math.abs(y);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/** Pearson correlation of two equally long series. */
export function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i]!;
    mb += b[i]!;
  }
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

/** Inter-channel correlation: 1 = mono, 0 = unrelated, -1 = out of phase. */
export function stereoCorrelation(left: Float32Array, right: Float32Array): number {
  return pearson(left, right);
}

/** Side / mid energy ratio in dB: -inf for mono, 0 for fully decorrelated equal-level channels. */
export function sideToMidDb(left: Float32Array, right: Float32Array): number {
  const n = Math.min(left.length, right.length);
  let mid = 0;
  let side = 0;
  for (let i = 0; i < n; i++) {
    const m = (left[i]! + right[i]!) * 0.5;
    const s = (left[i]! - right[i]!) * 0.5;
    mid += m * m;
    side += s * s;
  }
  return 10 * Math.log10((side + 1e-20) / (mid + 1e-20));
}

// ---------------------------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------------------------

/** In-place radix-2 FFT with precomputed tables. */
export class Fft {
  readonly size: number;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly rev: Uint32Array;

  constructor(size: number) {
    if (size < 2 || (size & (size - 1)) !== 0) throw new RangeError(`FFT size must be a power of two, got ${size}`);
    this.size = size;
    this.cos = new Float64Array(size / 2);
    this.sin = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / size);
      this.sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
    this.rev = new Uint32Array(size);
    let bits = 0;
    while (1 << bits < size) bits++;
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  forward(re: Float64Array, im: Float64Array): void {
    const n = this.size;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i]!;
      if (j > i) {
        const tr = re[i]!;
        re[i] = re[j]!;
        re[j] = tr;
        const ti = im[i]!;
        im[i] = im[j]!;
        im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const stride = n / len;
      for (let start = 0; start < n; start += len) {
        for (let k = 0; k < half; k++) {
          const c = this.cos[k * stride]!;
          const s = this.sin[k * stride]!;
          const a = start + k;
          const b = a + half;
          const xr = re[b]! * c + im[b]! * s;
          const xi = im[b]! * c - re[b]! * s;
          re[b] = re[a]! - xr;
          im[b] = im[a]! - xi;
          re[a] = re[a]! + xr;
          im[a] = im[a]! + xi;
        }
      }
    }
  }
}

export function hannWindow(size: number): Float64Array {
  const w = new Float64Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}

/**
 * Short-time magnitude spectra. Magnitudes are scaled so a full-scale sine reads 1.0 at its bin
 * (Hann window, coherent gain compensated).
 */
export class Stft {
  readonly fftSize: number;
  readonly bins: number;
  private readonly fft: Fft;
  private readonly window: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;

  constructor(fftSize: number) {
    this.fftSize = fftSize;
    this.bins = fftSize / 2 + 1;
    this.fft = new Fft(fftSize);
    this.window = hannWindow(fftSize);
    this.re = new Float64Array(fftSize);
    this.im = new Float64Array(fftSize);
  }

  /** Magnitude spectrum of `x[start .. start + fftSize)` (zero-padded past the end) into `out`. */
  magnitudes(x: Float32Array, start: number, out: Float32Array): Float32Array {
    const n = this.fftSize;
    const re = this.re;
    const im = this.im;
    for (let i = 0; i < n; i++) {
      const j = start + i;
      re[i] = j >= 0 && j < x.length ? x[j]! * this.window[i]! : 0;
      im[i] = 0;
    }
    this.fft.forward(re, im);
    const scale = 4 / n; // 2 / n for a one-sided spectrum, x2 for the Hann coherent gain of 0.5
    for (let k = 0; k < this.bins; k++) out[k] = Math.hypot(re[k]!, im[k]!) * scale;
    return out;
  }
}

/** Spectral centroid (Hz) of a magnitude spectrum, power-weighted, between two frequencies. */
export function spectralCentroidHz(mag: Float32Array, sampleRate: number, fftSize: number, loHz = 30, hiHz = sampleRate / 2): number {
  const binHz = sampleRate / fftSize;
  const k0 = Math.max(1, Math.ceil(loHz / binHz));
  const k1 = Math.min(mag.length - 1, Math.floor(hiHz / binHz));
  let num = 0;
  let den = 0;
  for (let k = k0; k <= k1; k++) {
    const p = mag[k]! * mag[k]!;
    num += p * k * binHz;
    den += p;
  }
  return den > 0 ? num / den : 0;
}

/** Strongest bin near `expectedHz` (within +-tolerance, relative), refined by a parabola. */
export function peakNear(mag: Float32Array, sampleRate: number, fftSize: number, expectedHz: number, tolerance = 0.06): { hz: number; magnitude: number } {
  const binHz = sampleRate / fftSize;
  const k0 = Math.max(1, Math.floor((expectedHz * (1 - tolerance)) / binHz));
  const k1 = Math.min(mag.length - 2, Math.ceil((expectedHz * (1 + tolerance)) / binHz));
  let best = k0;
  for (let k = k0; k <= k1; k++) if (mag[k]! > mag[best]!) best = k;
  const a = mag[best - 1] ?? 0;
  const b = mag[best]!;
  const c = mag[best + 1] ?? 0;
  const denom = a - 2 * b + c;
  const shift = Math.abs(denom) > 1e-20 ? (0.5 * (a - c)) / denom : 0;
  return { hz: (best + Math.max(-0.5, Math.min(0.5, shift))) * binHz, magnitude: b };
}

export interface SpectralTrack {
  /** frame centre times, seconds */
  time: Float32Array;
  centroidHz: Float32Array;
  rmsDb: Float32Array;
}

/** Centroid and RMS level per frame. */
export function spectralTrack(x: Float32Array, sampleRate: number, fftSize = 4096, hop = 2048): SpectralTrack {
  const frames = Math.max(0, Math.floor((x.length - fftSize) / hop) + 1);
  const stft = new Stft(fftSize);
  const mag = new Float32Array(stft.bins);
  const time = new Float32Array(frames);
  const centroidHz = new Float32Array(frames);
  const rmsDb = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    stft.magnitudes(x, start, mag);
    time[f] = (start + fftSize / 2) / sampleRate;
    centroidHz[f] = spectralCentroidHz(mag, sampleRate, fftSize);
    rmsDb[f] = toDb(rms(x, start, start + fftSize));
  }
  return { time, centroidHz, rmsDb };
}

/** Long-term average magnitude spectrum (power average over frames), full-scale sine = 1. */
export function averageSpectrum(x: Float32Array, fftSize = 8192, hop = fftSize / 2, start = 0, end = x.length): Float32Array {
  const stft = new Stft(fftSize);
  const mag = new Float32Array(stft.bins);
  const acc = new Float64Array(stft.bins);
  let frames = 0;
  for (let s = start; s + fftSize <= end; s += hop) {
    stft.magnitudes(x, s, mag);
    for (let k = 0; k < mag.length; k++) acc[k]! += mag[k]! * mag[k]!;
    frames++;
  }
  const out = new Float32Array(stft.bins);
  if (frames > 0) for (let k = 0; k < out.length; k++) out[k] = Math.sqrt(acc[k]! / frames);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Loudness (ITU-R BS.1770-4, integrated, gated)
// ---------------------------------------------------------------------------------------------

function kWeight(x: Float32Array, sampleRate: number): Float32Array {
  const out = new Float32Array(x.length);
  // stage 1: high shelf
  let K = Math.tan((Math.PI * 1681.974450955533) / sampleRate);
  const Vh = Math.pow(10, 3.999843853973347 / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let Q = 0.7071752369554196;
  let a0 = 1 + K / Q + K * K;
  const sb0 = (Vh + (Vb * K) / Q + K * K) / a0;
  const sb1 = (2 * (K * K - Vh)) / a0;
  const sb2 = (Vh - (Vb * K) / Q + K * K) / a0;
  const sa1 = (2 * (K * K - 1)) / a0;
  const sa2 = (1 - K / Q + K * K) / a0;
  // stage 2: high-pass
  K = Math.tan((Math.PI * 38.13547087602444) / sampleRate);
  Q = 0.5003270373238773;
  a0 = 1 + K / Q + K * K;
  const ha1 = (2 * (K * K - 1)) / a0;
  const ha2 = (1 - K / Q + K * K) / a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let u1 = 0;
  let u2 = 0;
  let v1 = 0;
  let v2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i]!;
    const y = sb0 * xi + sb1 * x1 + sb2 * x2 - sa1 * y1 - sa2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = y;
    const v = y - 2 * u1 + u2 - ha1 * v1 - ha2 * v2;
    u2 = u1;
    u1 = y;
    v2 = v1;
    v1 = v;
    out[i] = v;
  }
  return out;
}

/** Integrated loudness in LUFS of a mono or stereo signal (pass the same array twice for mono-as-stereo). */
export function integratedLufs(channels: readonly Float32Array[], sampleRate: number): number {
  if (channels.length === 0) return -Infinity;
  const weighted = channels.map((c) => kWeight(c, sampleRate));
  const n = Math.min(...weighted.map((c) => c.length));
  const block = Math.round(0.4 * sampleRate);
  const hop = Math.round(0.1 * sampleRate);
  const powers: number[] = [];
  for (let s = 0; s + block <= n; s += hop) {
    let p = 0;
    for (const c of weighted) {
      let sum = 0;
      for (let i = s; i < s + block; i++) sum += c[i]! * c[i]!;
      p += sum / block;
    }
    powers.push(p);
  }
  if (powers.length === 0) return -Infinity;
  const loud = (p: number): number => -0.691 + 10 * Math.log10(p > 1e-20 ? p : 1e-20);
  const absolute = powers.filter((p) => loud(p) > -70);
  if (absolute.length === 0) return -Infinity;
  const meanAbs = absolute.reduce((a, b) => a + b, 0) / absolute.length;
  const relativeGate = loud(meanAbs) - 10;
  const gated = absolute.filter((p) => loud(p) > relativeGate);
  if (gated.length === 0) return -Infinity;
  return loud(gated.reduce((a, b) => a + b, 0) / gated.length);
}

// ---------------------------------------------------------------------------------------------
// Whole-file summary
// ---------------------------------------------------------------------------------------------

export interface LevelSummary {
  samplePeak: number;
  samplePeakDb: number;
  truePeakDb: number;
  rmsDb: number;
  lufs: number;
  crestDb: number;
  dcOffset: number;
  /** samples at or above 0.999 of full scale */
  clippedSamples: number;
  correlation: number;
  sideToMidDb: number;
}

export function summariseLevels(left: Float32Array, right: Float32Array, sampleRate: number): LevelSummary {
  const peak = Math.max(peakAbs(left), peakAbs(right));
  const tp = Math.max(truePeak(left), truePeak(right));
  const power = (rms(left) ** 2 + rms(right) ** 2) / 2;
  const level = Math.sqrt(power);
  return {
    samplePeak: peak,
    samplePeakDb: toDb(peak),
    truePeakDb: toDb(tp),
    rmsDb: toDb(level),
    lufs: integratedLufs([left, right], sampleRate),
    crestDb: toDb(peak) - toDb(level),
    dcOffset: Math.max(Math.abs(mean(left)), Math.abs(mean(right))),
    clippedSamples: countAtOrAbove(left, 0.999) + countAtOrAbove(right, 0.999),
    correlation: stereoCorrelation(left, right),
    sideToMidDb: sideToMidDb(left, right),
  };
}
