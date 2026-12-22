/**
 * Minimal filters for the engine DSP. Plain classes with number fields so V8 inlines them in the
 * per-sample loop; nothing here allocates after construction.
 */

/** Keeps recursive state out of the denormal range (a no-op on ARM, a big win on x86). */
const ANTI_DENORMAL = 1e-20;

export class OnePole {
  z = 0;
  k = 1;

  setCutoff(hz: number, sampleRate: number): void {
    const f = hz < 1 ? 1 : hz > sampleRate * 0.49 ? sampleRate * 0.49 : hz;
    this.k = 1 - Math.exp((-2 * Math.PI * f) / sampleRate);
  }

  lowpass(x: number): number {
    this.z += this.k * (x - this.z) + ANTI_DENORMAL;
    return this.z;
  }

  highpass(x: number): number {
    this.z += this.k * (x - this.z) + ANTI_DENORMAL;
    return x - this.z;
  }

  reset(): void {
    this.z = 0;
  }
}

/**
 * Topology-preserving state-variable filter (trapezoidal integrators). Stable under fast cut-off
 * modulation, which the load- and rpm-tracking filters need.
 */
export class Svf {
  private ic1 = 0;
  private ic2 = 0;
  private a1 = 1;
  private a2 = 0;
  private a3 = 0;
  private k = 1;

  set(hz: number, q: number, sampleRate: number): void {
    const f = hz < 10 ? 10 : hz > sampleRate * 0.45 ? sampleRate * 0.45 : hz;
    const g = Math.tan((Math.PI * f) / sampleRate);
    this.k = 1 / (q > 0.05 ? q : 0.05);
    this.a1 = 1 / (1 + g * (g + this.k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }

  lowpass(x: number): number {
    const v3 = x - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1 + ANTI_DENORMAL;
    this.ic2 = 2 * v2 - this.ic2 + ANTI_DENORMAL;
    return v2;
  }

  /** band-pass with unity gain at the centre frequency */
  bandpass(x: number): number {
    const v3 = x - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1 + ANTI_DENORMAL;
    this.ic2 = 2 * v2 - this.ic2 + ANTI_DENORMAL;
    return this.k * v1;
  }

  reset(): void {
    this.ic1 = 0;
    this.ic2 = 0;
  }
}

/**
 * One exhaust pipe as a single waveguide loop: the pulse travels to the open tail, reflects
 * inverted and damped, and returns after the round-trip delay. Closed at the valve and open at
 * the tail, the loop resonates at odd quarter-wave frequencies, like the real pipe.
 */
export class PipeLoop {
  private readonly buffer: Float32Array;
  private readonly mask: number;
  private write = 0;
  private damp = 0;
  private dampK = 1;
  /** round-trip delay in samples (fractional) */
  delay = 64;
  /** reflection magnitude 0..1 */
  feedback = 0.5;

  constructor(maxDelaySamples: number) {
    let size = 64;
    while (size < maxDelaySamples + 4) size *= 2;
    this.buffer = new Float32Array(size);
    this.mask = size - 1;
  }

  setDamping(hz: number, sampleRate: number): void {
    this.dampK = 1 - Math.exp((-2 * Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate);
  }

  process(x: number): number {
    const d = this.delay < 2 ? 2 : this.delay > this.mask - 2 ? this.mask - 2 : this.delay;
    const whole = Math.floor(d);
    const frac = d - whole;
    const i0 = (this.write - whole) & this.mask;
    const i1 = (i0 - 1) & this.mask;
    const delayed = this.buffer[i0]! * (1 - frac) + this.buffer[i1]! * frac;
    this.damp += this.dampK * (delayed - this.damp) + ANTI_DENORMAL;
    const y = x - this.feedback * this.damp;
    this.buffer[this.write] = y;
    this.write = (this.write + 1) & this.mask;
    return y;
  }

  reset(): void {
    this.buffer.fill(0);
    this.damp = 0;
    this.write = 0;
  }
}

/**
 * Schroeder all-pass: every frequency passes at the same level but each is delayed differently,
 * so a sharp pulse comes out as a short cluster. Three of these in a row stand in for the chambers
 * and perforated tubes of a silencer, which is what turns a train of exhaust pops into a note.
 */
export class Allpass {
  private readonly buffer: Float32Array;
  private readonly mask: number;
  private readonly delay: number;
  private write = 0;
  /** 0 = no effect, towards 1 = longer smear */
  gain = 0.5;

  constructor(delaySamples: number) {
    const d = Math.max(1, Math.round(delaySamples));
    let size = 16;
    while (size < d + 1) size *= 2;
    this.buffer = new Float32Array(size);
    this.mask = size - 1;
    this.delay = d;
  }

  process(x: number): number {
    const delayed = this.buffer[(this.write - this.delay) & this.mask]!;
    const y = delayed - this.gain * x;
    this.buffer[this.write] = x + this.gain * y + ANTI_DENORMAL;
    this.write = (this.write + 1) & this.mask;
    return y;
  }

  reset(): void {
    this.buffer.fill(0);
    this.write = 0;
  }
}
