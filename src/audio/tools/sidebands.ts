/**
 * Sidebands of a steady tone: how much of it has been shifted `offsetHz` up or down, which is
 * what a modulation at that rate leaves behind. Used to prove that the roadside camera's
 * propagation delay does not flutter at the frame rate. Development tooling.
 */
import { Fft, hannWindow } from './analysis';

export interface SidebandReading {
  /** frequency the carrier was found at, Hz */
  carrierHz: number;
  /** the stronger of the two sidebands, dB relative to the carrier */
  sidebandDb: number;
  /** median level between carrier and sideband, dB relative to the carrier: what "nothing there" reads */
  floorDb: number;
  /**
   * How far the carrier's pitch strays, Hz RMS: the power-weighted spread of the spectrum within
   * 25 Hz of the carrier. A perfectly steady tone reads a little under `resolutionHz` (the
   * analysis window's own width); a tone whose pitch wanders reads its RMS deviation.
   */
  wobbleHz: number;
  resolutionHz: number;
}

/**
 * @param x a stretch of signal holding one dominant tone near `expectedHz`
 * @param offsetHz distance of the sidebands looked for (for example the frame rate)
 * @param searchHz how far from `expectedHz` the carrier may sit (Doppler moves it)
 */
export function sidebands(x: Float32Array, sampleRate: number, expectedHz: number, offsetHz: number, searchHz = expectedHz * 0.25): SidebandReading {
  let size = 1 << 17;
  while (size > x.length && size > 1024) size >>= 1;
  const fft = new Fft(size);
  const window = hannWindow(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  // the middle of the stretch
  const start = Math.max(0, Math.floor((x.length - size) / 2));
  for (let i = 0; i < size; i++) re[i] = x[start + i]! * window[i]!;
  fft.forward(re, im);
  const binHz = sampleRate / size;
  const magnitude = (k: number): number => Math.hypot(re[k]!, im[k]!);
  const peakIn = (lo: number, hi: number): { k: number; m: number } => {
    let best = Math.max(1, Math.round(lo / binHz));
    const last = Math.min(size / 2 - 1, Math.round(hi / binHz));
    for (let k = best; k <= last; k++) if (magnitude(k) > magnitude(best)) best = k;
    return { k: best, m: magnitude(best) };
  };
  const carrier = peakIn(expectedHz - searchHz, expectedHz + searchHz);
  const carrierHz = carrier.k * binHz;
  const tolerance = Math.max(3 * binHz, offsetHz * 0.04);
  const upper = peakIn(carrierHz + offsetHz - tolerance, carrierHz + offsetHz + tolerance).m;
  const lower = peakIn(carrierHz - offsetHz - tolerance, carrierHz - offsetHz + tolerance).m;
  // the floor: median magnitude in the gap between the carrier's skirt and the sideband
  const gap: number[] = [];
  for (let k = Math.round((carrierHz + offsetHz * 0.35) / binHz); k <= Math.round((carrierHz + offsetHz * 0.65) / binHz); k++) gap.push(magnitude(k));
  gap.sort((a, b) => a - b);
  const floor = gap[Math.floor(gap.length / 2)] ?? 0;
  const db = (m: number): number => 20 * Math.log10(Math.max(m, 1e-30) / Math.max(carrier.m, 1e-30));
  // spread of the power around the carrier
  const reach = Math.max(4, Math.round(25 / binHz));
  let p0 = 0;
  let p1 = 0;
  for (let k = Math.max(1, carrier.k - reach); k <= Math.min(size / 2 - 1, carrier.k + reach); k++) {
    const p = magnitude(k) * magnitude(k);
    p0 += p;
    p1 += p * k;
  }
  const centre = p0 > 0 ? p1 / p0 : carrier.k;
  let p2 = 0;
  for (let k = Math.max(1, carrier.k - reach); k <= Math.min(size / 2 - 1, carrier.k + reach); k++) p2 += magnitude(k) * magnitude(k) * (k - centre) * (k - centre);
  const wobbleHz = p0 > 0 ? Math.sqrt(p2 / p0) * binHz : 0;
  return { carrierHz, sidebandDb: db(Math.max(upper, lower)), floorDb: db(floor), wobbleHz, resolutionHz: binHz };
}
