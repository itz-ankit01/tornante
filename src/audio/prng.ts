/**
 * Small seeded random source (xorshift32). Deterministic, allocation-free, and identical in the
 * AudioWorklet, on the main thread and in Node, so offline previews are reproducible.
 */
export class Prng {
  private s: number;

  constructor(seed = 0x9e3779b9) {
    this.s = seed | 0 || 0x6d2b79f5;
    // discard the first outputs: nearby seeds start out correlated
    for (let i = 0; i < 8; i++) this.next();
  }

  /** uniform in [0, 1) */
  next(): number {
    let s = this.s;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.s = s;
    return (s >>> 0) * 2.3283064365386963e-10;
  }

  /** uniform in [-1, 1) */
  bipolar(): number {
    return this.next() * 2 - 1;
  }

  /** uniform in [lo, hi) */
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  /** approximately normal, zero mean, unit variance (sum of four uniforms) */
  gauss(): number {
    return (this.next() + this.next() + this.next() + this.next() - 2) * 1.7320508075688772;
  }

  /** integer in [0, n) */
  int(n: number): number {
    return Math.min(n - 1, Math.floor(this.next() * n));
  }
}
