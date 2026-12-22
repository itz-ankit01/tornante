/**
 * Band-limited impulses. Every combustion event lands between two samples; writing it as a
 * windowed-sinc kernel at its true fractional position keeps the pulse train free of the
 * aliasing and pitch jitter that nearest-sample impulses produce at 1 kHz firing rates.
 */

export const BLIT_TAPS = 16;
export const BLIT_PHASES = 64;
/** the impulse sits this many samples (plus the fractional phase) after the first tap */
export const BLIT_CENTRE = BLIT_TAPS / 2 - 1;

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < 32; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/**
 * Table of (BLIT_PHASES + 1) kernels of BLIT_TAPS taps each. Kernel p places a unit impulse at
 * BLIT_CENTRE + p / BLIT_PHASES samples; each kernel sums to 1 so the pulse area never depends
 * on the sub-sample phase. `cutoff` is relative to Nyquist.
 */
export function makeBlitTable(cutoff = 0.8, kaiserBeta = 7): Float32Array {
  const table = new Float32Array((BLIT_PHASES + 1) * BLIT_TAPS);
  const halfWidth = BLIT_TAPS / 2;
  const i0Beta = besselI0(kaiserBeta);
  for (let p = 0; p <= BLIT_PHASES; p++) {
    const frac = p / BLIT_PHASES;
    let sum = 0;
    for (let j = 0; j < BLIT_TAPS; j++) {
      const t = j - BLIT_CENTRE - frac;
      const u = t / halfWidth;
      const window = Math.abs(u) < 1 ? besselI0(kaiserBeta * Math.sqrt(1 - u * u)) / i0Beta : 0;
      const arg = Math.PI * cutoff * t;
      const sinc = Math.abs(arg) < 1e-9 ? 1 : Math.sin(arg) / arg;
      const h = cutoff * sinc * window;
      table[p * BLIT_TAPS + j] = h;
      sum += h;
    }
    for (let j = 0; j < BLIT_TAPS; j++) table[p * BLIT_TAPS + j]! /= sum;
  }
  return table;
}
