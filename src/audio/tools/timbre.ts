/**
 * How engine-like is a steady engine sound, in numbers. A running engine is not a tone: its
 * power is spread over many crank orders, it carries broadband noise, and its level moves with
 * every cycle. This scores a render at a known engine speed on exactly those points, so the
 * voices can be tuned (and regressions caught) without a pair of ears in the loop.
 * Development tooling.
 */
import { Fft, hannWindow, toDb } from './analysis';

export interface TimbreScore {
  rmsDb: number;
  crestDb: number;
  /** power-weighted mean frequency between 30 Hz and 16 kHz */
  centroidHz: number;
  /** share of the 30 Hz to 16 kHz power in the single strongest order line, 0..1 */
  strongestLineShare: number;
  /** crank order of that line (3 = three per revolution) */
  strongestOrder: number;
  /** share in the firing-frequency line alone */
  firingLineShare: number;
  /** share in the firing frequency and its multiples */
  firingSeriesShare: number;
  /** share in all the other half-order lines */
  otherOrdersShare: number;
  /** share that is in no line: combustion, flow and mechanical noise */
  noiseShare: number;
  harmonicToNoiseDb: number;
  /** how many order lines stand within 20 dB and within 30 dB of the strongest */
  linesWithin20Db: number;
  linesWithin30Db: number;
  /** standard deviation over mean of the 5 ms RMS envelope: 0 for a steady tone */
  envelopeFluctuation: number;
  /** envelope modulation at the engine-cycle rate (one per two revolutions), relative to the mean level */
  cycleModulation: number;
  /** shares of the power below 150 Hz, 150 to 600 Hz, 600 Hz to 2.5 kHz, and above */
  bands: { sub: number; low: number; mid: number; high: number };
  /** the strongest lines: crank order, frequency, level relative to the strongest in dB */
  topLines: { order: number; hz: number; db: number }[];
}

/** Power-average spectrum (not magnitude) with a Hann window: `bins` values of |X|^2. */
function averagePowerSpectrum(x: Float32Array, fftSize: number, hop: number): Float64Array {
  const fft = new Fft(fftSize);
  const window = hannWindow(fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const acc = new Float64Array(fftSize / 2 + 1);
  let frames = 0;
  for (let s = 0; s + fftSize <= x.length; s += hop) {
    for (let i = 0; i < fftSize; i++) {
      re[i] = x[s + i]! * window[i]!;
      im[i] = 0;
    }
    fft.forward(re, im);
    for (let k = 0; k < acc.length; k++) acc[k]! += re[k]! * re[k]! + im[k]! * im[k]!;
    frames++;
  }
  if (frames > 0) for (let k = 0; k < acc.length; k++) acc[k]! /= frames;
  return acc;
}

/**
 * Score a steady stretch of engine sound. `rpm` is the engine speed it was made at and
 * `cylinders` the number that fire per cycle; the signal should be at least a second long.
 */
export function timbreScore(x: Float32Array, sampleRate: number, rpm: number, cylinders: number): TimbreScore {
  let fftSize = 32768;
  while (fftSize > x.length && fftSize > 1024) fftSize /= 2;
  const power = averagePowerSpectrum(x, fftSize, fftSize / 4);
  const binHz = sampleRate / fftSize;
  const cycle = rpm / 120;
  const firing = cycle * cylinders;
  const top = Math.min(16000, sampleRate / 2 - binHz);

  const bandPower = (lo: number, hi: number): number => {
    let sum = 0;
    const k0 = Math.max(1, Math.ceil(lo / binHz));
    const k1 = Math.min(power.length - 1, Math.floor(hi / binHz));
    for (let k = k0; k <= k1; k++) sum += power[k]!;
    return sum;
  };
  const total = bandPower(30, top) + 1e-30;
  // Every multiple of the cycle frequency is a (half) crank order. Around each one, a narrow band
  // holds the line and the rest of the interval up to the neighbours holds only noise: the noise
  // found there is assumed to run under the line too, and is taken off it. Where the lines have
  // smeared into each other (high harmonics of an engine whose speed is never quite steady) the
  // estimate says "noise", which is also what the ear says.
  const lines: { order: number; hz: number; power: number }[] = [];
  let harmonic = 0;
  for (let k = 1; (k + 0.5) * cycle <= top; k++) {
    const hz = k * cycle;
    if (hz < 30) continue;
    const half = Math.min(Math.max(3 * binHz, hz * 0.006), 0.25 * cycle);
    const lineBand = bandPower(hz - half, hz + half);
    const interval = bandPower(hz - 0.5 * cycle, hz + 0.5 * cycle);
    const lineBins = Math.max(1, Math.floor((hz + half) / binHz) - Math.ceil((hz - half) / binHz) + 1);
    const intervalBins = Math.max(lineBins + 1, Math.floor((hz + 0.5 * cycle) / binHz) - Math.ceil((hz - 0.5 * cycle) / binHz) + 1);
    const density = Math.max(0, interval - lineBand) / (intervalBins - lineBins);
    const p = Math.max(0, lineBand - density * lineBins);
    harmonic += p;
    lines.push({ order: k / 2, hz, power: p });
  }
  harmonic = Math.min(harmonic, total);
  const noise = Math.max(total - harmonic, 1e-30);
  let firingSeries = 0;
  const firingOrder = cylinders / 2;
  for (const line of lines) {
    const multiple = line.order / firingOrder;
    if (Math.abs(multiple - Math.round(multiple)) < 1e-9) firingSeries += line.power;
  }
  firingSeries = Math.min(firingSeries, harmonic);
  const sorted = [...lines].sort((a, b) => b.power - a.power);
  const strongest = sorted[0] ?? { order: 0, hz: 0, power: 1e-30 };
  const within = (db: number): number => lines.filter((l) => 10 * Math.log10((l.power + 1e-30) / strongest.power) > -db).length;

  let centroid = 0;
  for (let k = Math.ceil(30 / binHz); k * binHz <= top; k++) centroid += power[k]! * k * binHz;
  centroid /= total;

  // envelope: RMS over 5 ms windows
  const hop = Math.max(1, Math.round(0.005 * sampleRate));
  const count = Math.floor(x.length / hop);
  const envelope = new Float64Array(count);
  let mean = 0;
  let sumSquares = 0;
  let peak = 0;
  for (let n = 0; n < count; n++) {
    let sum = 0;
    for (let i = n * hop; i < (n + 1) * hop; i++) {
      const v = x[i]!;
      sum += v * v;
      if (v > peak) peak = v;
      else if (-v > peak) peak = -v;
    }
    sumSquares += sum;
    envelope[n] = Math.sqrt(sum / hop);
    mean += envelope[n]!;
  }
  mean /= Math.max(1, count);
  let variance = 0;
  for (let n = 0; n < count; n++) variance += (envelope[n]! - mean) * (envelope[n]! - mean);
  const fluctuation = mean > 0 ? Math.sqrt(variance / Math.max(1, count)) / mean : 0;

  // modulation of the envelope at the cycle rate: a single-bin Fourier sum with a Hann window
  let re = 0;
  let im = 0;
  let windowSum = 0;
  const envelopeRate = sampleRate / hop;
  for (let n = 0; n < count; n++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / count);
    const phase = (2 * Math.PI * cycle * n) / envelopeRate;
    re += (envelope[n]! - mean) * w * Math.cos(phase);
    im -= (envelope[n]! - mean) * w * Math.sin(phase);
    windowSum += w;
  }
  const cycleModulation = mean > 0 && windowSum > 0 ? (2 * Math.hypot(re, im)) / windowSum / mean : 0;

  const rms = Math.sqrt(sumSquares / Math.max(1, count * hop));
  const round = (v: number, digits: number): number => {
    const k = 10 ** digits;
    return Math.round(v * k) / k;
  };
  return {
    rmsDb: round(toDb(rms), 1),
    crestDb: round(toDb(peak) - toDb(rms), 1),
    centroidHz: Math.round(centroid),
    strongestLineShare: round(strongest.power / total, 3),
    strongestOrder: strongest.order,
    firingLineShare: round((lines.find((l) => Math.abs(l.hz - firing) < 0.25 * cycle)?.power ?? 0) / total, 3),
    firingSeriesShare: round(firingSeries / total, 3),
    otherOrdersShare: round((harmonic - firingSeries) / total, 3),
    noiseShare: round(noise / total, 3),
    harmonicToNoiseDb: round(10 * Math.log10((harmonic + 1e-30) / noise), 1),
    linesWithin20Db: within(20),
    linesWithin30Db: within(30),
    envelopeFluctuation: round(fluctuation, 3),
    cycleModulation: round(cycleModulation, 3),
    bands: {
      sub: round(bandPower(30, 150) / total, 3),
      low: round(bandPower(150, 600) / total, 3),
      mid: round(bandPower(600, 2500) / total, 3),
      high: round(bandPower(2500, top) / total, 3),
    },
    topLines: sorted.slice(0, 10).map((l) => ({ order: l.order, hz: Math.round(l.hz), db: round(10 * Math.log10((l.power + 1e-30) / strongest.power), 1) })),
  };
}
