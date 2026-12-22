/**
 * Everything that is synthesised once into a buffer: noise, surface textures, the forest's
 * impulse response, impacts, UI sounds and birdsong phrases. Pure functions of a sample rate and
 * a seeded random source — no Web Audio here, so the unit tests can check every buffer.
 *
 * All of it is original: no recordings, no samples.
 */
import { Prng } from '../prng';

export interface StereoBuffer {
  left: Float32Array;
  right: Float32Array;
}

function normalisePeak(channels: readonly Float32Array[], target: number): void {
  let peak = 0;
  for (const c of channels) for (let i = 0; i < c.length; i++) if (Math.abs(c[i]!) > peak) peak = Math.abs(c[i]!);
  if (peak <= 0) return;
  const k = target / peak;
  for (const c of channels) for (let i = 0; i < c.length; i++) c[i]! *= k;
}

function normaliseRms(channels: readonly Float32Array[], target: number): void {
  let sum = 0;
  let n = 0;
  for (const c of channels) {
    for (let i = 0; i < c.length; i++) sum += c[i]! * c[i]!;
    n += c.length;
  }
  if (sum <= 0 || n === 0) return;
  const k = target / Math.sqrt(sum / n);
  for (const c of channels) for (let i = 0; i < c.length; i++) c[i]! *= k;
}

/** One-pole coefficient for a corner frequency. */
function pole(hz: number, sampleRate: number): number {
  return 1 - Math.exp((-2 * Math.PI * hz) / sampleRate);
}

/** a ring is followed for this many time constants (-60 dB) */
const RING_DECAYS = 6.9;

/**
 * Add `amp * exp(-k / decay) * sin(phase + w k)` from sample `start` on, by a two-pole recurrence
 * (three flops per sample instead of an exp and a sin). Stops once the ring has faded by 60 dB,
 * easing out over its last tenth so the stop cannot click.
 */
function addRing(left: Float32Array, right: Float32Array | null, start: number, w: number, decaySamples: number, amp: number, phase: number, gainL: number, gainR: number): void {
  const r = Math.exp(-1 / decaySamples);
  const a1 = 2 * r * Math.cos(w);
  const a2 = -r * r;
  let y1 = (amp * Math.sin(phase - w)) / r;
  let y2 = (amp * Math.sin(phase - 2 * w)) / (r * r);
  const span = Math.ceil(decaySamples * RING_DECAYS);
  const end = Math.min(left.length, start + span);
  const fadeFrom = start + Math.floor(span * 0.9);
  const fadeK = 1 / (span - Math.floor(span * 0.9));
  for (let i = start < 0 ? 0 : start; i < end; i++) {
    let y = a1 * y1 + a2 * y2;
    y2 = y1;
    y1 = y;
    if (i >= fadeFrom) y *= 1 - (i - fadeFrom) * fadeK;
    left[i]! += y * gainL;
    if (right) right[i]! += y * gainR;
  }
}

// ---------------------------------------------------------------------------------------------
// Noise
// ---------------------------------------------------------------------------------------------

/** Uniform white noise in [-1, 1). Loops without a seam (noise has no continuity to break). */
export function whiteNoise(length: number, prng: Prng): Float32Array {
  const out = new Float32Array(length);
  // a 32-bit linear congruential generator, inline: a quarter of a million samples in a millisecond
  let state = (prng.next() * 0x7fffffff) | 1;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    out[i] = state * 4.656612873077393e-10;
  }
  return out;
}

/**
 * A slow random control curve in [-1, 1]: `points` values of a smoothed random walk whose ends
 * meet, meant to be played back far below its nominal rate as a gust / wobble LFO.
 */
export function slowRandom(points: number, prng: Prng): Float32Array {
  const raw = new Float32Array(points);
  for (let i = 0; i < points; i++) raw[i] = prng.bipolar();
  const out = new Float32Array(points);
  // circular smoothing (three passes of a 5-tap box) keeps the loop seamless
  let src = raw;
  let dst = out;
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < points; i++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += src[(i + k + points) % points]!;
      dst[i] = sum / 5;
    }
    const swap = src;
    src = dst;
    dst = swap;
  }
  if (src !== out) out.set(src);
  normalisePeak([out], 1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Surface textures (loops)
// ---------------------------------------------------------------------------------------------

export type CrunchKind = 'leaves' | 'gravel';

/**
 * A seamless loop of many tiny grains: dry leaves crackling under a tyre, or gravel. Grains that
 * run past the end wrap to the start. Built in steps so no single step holds the main thread for
 * long: call `step()` until it returns true, then `result()`.
 *
 * Grains hold nothing above a few kilohertz, so the texture is synthesised at whatever rate the
 * caller gives (the sound bank uses half the output rate) and the browser resamples on playback.
 */
export class CrunchBuilder {
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly leaves: boolean;
  private readonly sampleRate: number;
  private readonly prng: Prng;
  private readonly total: number;
  private made = 0;
  private finished = false;

  constructor(kind: CrunchKind, sampleRate: number, seconds: number, prng: Prng) {
    const length = Math.round(seconds * sampleRate);
    this.left = new Float32Array(length);
    this.right = new Float32Array(length);
    this.leaves = kind === 'leaves';
    this.sampleRate = sampleRate;
    this.prng = prng;
    this.total = Math.round(seconds * (this.leaves ? 360 : 170));
  }

  /** Add up to `grains` more grains. Returns true once the texture is complete. */
  step(grains: number): boolean {
    if (this.finished) return true;
    const { left, right, leaves, sampleRate, prng } = this;
    const length = left.length;
    const hpK = pole(leaves ? 900 : 380, sampleRate);
    const lpK = pole(leaves ? 3800 : 2600, sampleRate);
    const attack = Math.max(2, Math.round(0.0003 * sampleRate));
    const until = Math.min(this.total, this.made + grains);
    for (; this.made < until; this.made++) {
      const start = prng.int(length);
      const decay = (leaves ? prng.range(0.0015, 0.008) : prng.range(0.004, 0.018)) * sampleRate;
      // followed for four and a half time constants (-39 dB), easing out over the last fifth
      const size = Math.min(length, Math.ceil(decay * 4.5));
      const fadeFrom = Math.floor(size * 0.8);
      const fadeK = 1 / (size - fadeFrom);
      const u = prng.next();
      const amp = 0.3 + 0.7 * u * u;
      const pan = prng.next();
      const gl = Math.cos((pan * Math.PI) / 2) * amp;
      const gr = Math.sin((pan * Math.PI) / 2) * amp;
      // a stone now and then rings; a leaf never does
      const ring = !leaves && prng.next() < 0.18 ? prng.range(1100, 3000) : 0;
      const ringPhase = prng.next() * Math.PI * 2;
      // (only where the ring fits before the loop point: a ring cut off there would click)
      if (ring > 0 && start + decay * RING_DECAYS < length) addRing(left, right, start, (2 * Math.PI * ring) / sampleRate, decay, 0.5 * amp, ringPhase, gl / amp, gr / amp);
      let hp = 0;
      let lp = 0;
      let lp2 = 0;
      let env = 1;
      const envK = Math.exp(-1 / decay);
      let noise = (prng.next() * 0x7fffffff) | 1;
      for (let i = 0; i < size; i++) {
        noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
        const n = noise * 4.656612873077393e-10;
        hp += hpK * (n - hp);
        lp += lpK * (n - hp - lp);
        lp2 += lpK * (lp - lp2); // two poles on top: grains crunch rather than hiss
        let v = lp2 * env;
        if (i < attack) v *= i / attack;
        else if (i >= fadeFrom) v *= 1 - (i - fadeFrom) * fadeK;
        env *= envK;
        const j = start + i < length ? start + i : start + i - length;
        left[j]! += v * gl;
        right[j]! += v * gr;
      }
    }
    if (this.made >= this.total) {
      normaliseRms([left, right], 0.1);
      this.finished = true;
    }
    return this.finished;
  }

  result(): StereoBuffer {
    while (!this.step(1 << 30));
    return { left: this.left, right: this.right };
  }
}

/** The whole texture in one go (see `CrunchBuilder` for the stepwise form). */
export function crunchTexture(kind: CrunchKind, sampleRate: number, seconds: number, prng: Prng): StereoBuffer {
  return new CrunchBuilder(kind, sampleRate, seconds, prng).result();
}

/**
 * A loop of sparse exhaust pops for the oscillator engine's overrun (the worklet engine makes
 * its own, event by event): each pop is a short pressure pulse plus a crack of noise. Mono,
 * peak 1; pops never straddle the loop point.
 */
export function crackleLoop(sampleRate: number, seconds: number, prng: Prng, popS = 0.0011, crackS = 0.006): Float32Array {
  const length = Math.round(seconds * sampleRate);
  const out = new Float32Array(length);
  const pops = Math.round(seconds * 7);
  const lpK = pole(4200, sampleRate);
  const popK = Math.exp(-1 / (popS * sampleRate));
  const crackK = Math.exp(-1 / (crackS * sampleRate));
  const size = Math.round(0.05 * sampleRate);
  for (let k = 0; k < pops; k++) {
    const start = prng.int(length - size - 1);
    const u = prng.next();
    const amp = 0.3 + 0.7 * u * u;
    let pop = amp;
    let crack = amp * 2;
    let lp = 0;
    for (let i = 0; i < size; i++) {
      lp += lpK * (prng.bipolar() * crack - lp);
      out[start + i]! += pop + lp;
      pop *= popK;
      crack *= crackK;
    }
  }
  normalisePeak([out], 1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Forest impulse response
// ---------------------------------------------------------------------------------------------

/**
 * How a sound hangs between tree trunks: a handful of early reflections off nearby trunks, then
 * a thin, quickly darkening diffuse tail. Each channel has unit energy, so the send gain alone
 * sets the reverb level.
 */
export function forestImpulseResponse(sampleRate: number, seconds: number, prng: Prng): StereoBuffer {
  const length = Math.round(seconds * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const channels = [left, right];
  const rt60 = 0.7;
  const decayK = Math.exp(-1 / ((rt60 / 6.91) * sampleRate));
  const hpK = pole(260, sampleRate);
  const onset = 0.045 * sampleRate;
  for (let c = 0; c < 2; c++) {
    const out = channels[c]!;
    let lp = 0;
    let hp = 0;
    let env = 1;
    let lpK = pole(7400, sampleRate);
    for (let i = 0; i < length; i++) {
      // the tail fades in after the first reflections and loses its top as it decays
      if ((i & 63) === 0) lpK = pole(6500 * Math.exp(-i / (0.5 * sampleRate)) + 900, sampleRate);
      const fadeIn = i < onset ? i / onset : 1;
      lp += lpK * (prng.bipolar() + prng.bipolar() - lp);
      hp += hpK * (lp - hp);
      out[i] = (lp - hp) * env * fadeIn * fadeIn;
      env *= decayK;
    }
    let energy = 0;
    for (let i = 0; i < length; i++) energy += out[i]! * out[i]!;
    const k = 0.8 / Math.sqrt(energy > 0 ? energy : 1);
    for (let i = 0; i < length; i++) out[i]! *= k;
  }
  // early reflections off nearby trunks: discrete, sparse, on alternating sides, later ones duller
  const reflections = 14;
  for (let r = 0; r < reflections; r++) {
    const t = 0.016 + 0.125 * Math.pow((r + prng.next()) / reflections, 1.4);
    const index = Math.round(t * sampleRate);
    const amp = (0.34 * Math.exp(-t / 0.09) * (prng.next() < 0.5 ? -1 : 1)) / (1 + r * 0.05);
    const pan = prng.next();
    const width = Math.max(2, Math.round((0.00012 + 0.0009 * t) * sampleRate));
    for (let k = 0; k < width && index + k < length; k++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 0.5)) / width);
      left[index + k]! += (amp * w * Math.cos((pan * Math.PI) / 2) * 2) / width;
      right[index + k]! += (amp * w * Math.sin((pan * Math.PI) / 2) * 2) / width;
    }
  }
  for (const c of channels) {
    let energy = 0;
    for (let i = 0; i < length; i++) energy += c[i]! * c[i]!;
    const k = 1 / Math.sqrt(energy > 0 ? energy : 1);
    for (let i = 0; i < length; i++) c[i]! *= k;
  }
  return { left, right };
}

// ---------------------------------------------------------------------------------------------
// Impacts
// ---------------------------------------------------------------------------------------------

/** One resonance of a struck object. */
export interface Mode {
  hz: number;
  /** time constant of its decay, seconds */
  decayS: number;
  amp: number;
  /** 0 = left, 1 = right */
  pan: number;
}

/**
 * A struck or crumpling object: an excitation (blows, cracks) driving a bank of resonances, the
 * sum pushed into soft clipping so it crashes rather than chimes. With a few dozen closely spaced
 * inharmonic modes and short decays this is sheet metal and plastic, not a bell.
 *
 * The bank is the costly part, so it is built in steps: call `step()` until it returns true, then
 * `result()`. Stereo, peak 1.
 */
export class ModalBuilder {
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly excitation: Float32Array;
  private readonly exciteEnd: number;
  private readonly modes: readonly Mode[];
  private readonly sampleRate: number;
  private readonly drive: number;
  private readonly direct: number;
  private made = 0;
  private finished = false;

  /**
   * @param excitation mono, as long as the sound
   * @param drive how far into the clipper the loudest moment is pushed (1 = barely, 3 = hard)
   * @param direct share of the excitation itself heard next to the resonances (the crack of the blow)
   */
  constructor(sampleRate: number, excitation: Float32Array, modes: readonly Mode[], drive: number, direct: number) {
    this.sampleRate = sampleRate;
    this.excitation = excitation;
    this.left = new Float32Array(excitation.length);
    this.right = new Float32Array(excitation.length);
    this.modes = modes;
    this.drive = drive;
    this.direct = direct;
    let last = 0;
    for (let i = 0; i < excitation.length; i++) if (excitation[i] !== 0) last = i;
    this.exciteEnd = last;
  }

  get modeCount(): number {
    return this.modes.length;
  }

  /** Run up to `count` more modes. Returns true once all are in. */
  step(count: number): boolean {
    if (this.finished) return true;
    const { left, right, excitation, sampleRate } = this;
    const length = left.length;
    const until = Math.min(this.modes.length, this.made + count);
    for (; this.made < until; this.made++) {
      const mode = this.modes[this.made]!;
      const w = (2 * Math.PI * mode.hz) / sampleRate;
      const r = Math.exp(-1 / (mode.decayS * sampleRate));
      const a1 = 2 * r * Math.cos(w);
      const a2 = -r * r;
      // an impulse into this resonator rings with amplitude `amp`
      const b = mode.amp * Math.sin(w);
      const gl = Math.cos((mode.pan * Math.PI) / 2);
      const gr = Math.sin((mode.pan * Math.PI) / 2);
      const end = Math.min(length, this.exciteEnd + Math.ceil(mode.decayS * sampleRate * RING_DECAYS));
      let y1 = 0;
      let y2 = 0;
      for (let i = 0; i < end; i++) {
        const y = a1 * y1 + a2 * y2 + b * excitation[i]!;
        y2 = y1;
        y1 = y;
        left[i]! += y * gl;
        right[i]! += y * gr;
      }
    }
    if (this.made >= this.modes.length) {
      const direct = this.direct;
      if (direct > 0) {
        for (let i = 0; i <= this.exciteEnd; i++) {
          left[i]! += direct * excitation[i]!;
          right[i]! += direct * excitation[i]!;
        }
      }
      // nothing here belongs below the lowest panel resonance: take the blows' own thump out
      const hpK = pole(120, sampleRate);
      let hpL = 0;
      let hpR = 0;
      for (let i = 0; i < length; i++) {
        hpL += hpK * (left[i]! - hpL);
        hpR += hpK * (right[i]! - hpR);
        left[i]! -= hpL;
        right[i]! -= hpR;
      }
      // soft clipping glues the modes together and adds the grit of something giving way
      let peak = 0;
      for (let i = 0; i < length; i++) {
        const a = Math.abs(left[i]!);
        const b = Math.abs(right[i]!);
        if (a > peak) peak = a;
        if (b > peak) peak = b;
      }
      const k = peak > 0 ? this.drive / peak : 1;
      const fade = Math.max(2, Math.round(0.006 * sampleRate));
      for (let i = 0; i < length; i++) {
        const tail = i >= length - fade ? (length - 1 - i) / fade : 1;
        left[i] = Math.tanh(left[i]! * k) * tail;
        right[i] = Math.tanh(right[i]! * k) * tail;
      }
      normalisePeak([left, right], 1);
      this.finished = true;
    }
    return this.finished;
  }

  result(): StereoBuffer {
    while (!this.step(1 << 30));
    return { left: this.left, right: this.right };
  }
}

/** Add one blow to an excitation: a short pressure pulse and the crack of noise that comes with it. */
function addBlow(excitation: Float32Array, sampleRate: number, start: number, amp: number, crackS: number, prng: Prng): void {
  const pulse = Math.max(2, Math.round(0.00018 * sampleRate));
  for (let k = 0; k < pulse && start + k < excitation.length; k++) excitation[start + k]! += amp * 0.5 * (1 - Math.cos((2 * Math.PI * (k + 0.5)) / pulse));
  const size = Math.ceil(crackS * 5 * sampleRate);
  const envK = Math.exp(-1 / (crackS * sampleRate));
  let env = 0.7 * amp;
  for (let k = 0; k < size && start + k < excitation.length; k++) {
    excitation[start + k]! += env * prng.bipolar();
    env *= envK;
  }
}

/** Resonances of a car body panel: a few weighty low ones, then a dense inharmonic spread. */
function panelModes(prng: Prng): Mode[] {
  const modes: Mode[] = [];
  // the panel's own thunk
  for (let k = 0; k < 6; k++) {
    modes.push({ hz: prng.range(170, 460), decayS: prng.range(0.045, 0.1), amp: prng.range(0.6, 1), pan: prng.range(0.3, 0.7) });
  }
  for (let k = 0; k < 66; k++) {
    const hz = 300 * Math.pow(4800 / 300, prng.next());
    modes.push({
      hz,
      decayS: prng.range(0.012, 0.045) * (1 + 1.2 * Math.exp(-hz / 700)),
      amp: prng.range(0.25, 1) * Math.pow(hz / 300, -0.08),
      pan: prng.next(),
    });
  }
  return modes;
}

/**
 * Bodywork taking a hit: two or three blows a few milliseconds apart ring the panel. This is the
 * sound of every impact; its weight sits between 200 Hz and 4 kHz. Stereo, peak 1.
 */
export function impactBodyBuilder(sampleRate: number, prng: Prng): ModalBuilder {
  const excitation = new Float32Array(Math.round(0.5 * sampleRate));
  addBlow(excitation, sampleRate, Math.round(0.002 * sampleRate), 1, 0.0022, prng);
  addBlow(excitation, sampleRate, Math.round(prng.range(0.009, 0.015) * sampleRate), 0.55, 0.002, prng);
  addBlow(excitation, sampleRate, Math.round(prng.range(0.024, 0.036) * sampleRate), 0.3, 0.0018, prng);
  return new ModalBuilder(sampleRate, excitation, panelModes(prng), 2.4, 0.6);
}

export function impactBody(sampleRate: number, prng: Prng): StereoBuffer {
  return impactBodyBuilder(sampleRate, prng).result();
}

/**
 * Panels and plastic giving way after a hard hit: a burst of small breaks, dense at first and
 * thinning out over most of a second, each ringing short, bright modes. Stereo, peak 1.
 */
export function impactCrunchBuilder(sampleRate: number, prng: Prng): ModalBuilder {
  const seconds = 0.9;
  const excitation = new Float32Array(Math.round(seconds * sampleRate));
  // breaks arrive at random, 150 a second at first, a dozen a second by the end
  let t = 0.001;
  while (t < seconds - 0.12) {
    const rate = 12 + 140 * Math.exp(-t / 0.2);
    const u = prng.next();
    const strength = (0.25 + 0.75 * u * u) * (0.3 + 0.7 * Math.exp(-t / 0.35));
    addBlow(excitation, sampleRate, Math.round(t * sampleRate), strength, prng.range(0.0008, 0.004), prng);
    t += -Math.log(1 - prng.next() * 0.999) / rate;
  }
  const modes: Mode[] = [];
  for (let k = 0; k < 64; k++) {
    const hz = 260 * Math.pow(6200 / 260, prng.next());
    modes.push({ hz, decayS: prng.range(0.005, 0.026), amp: prng.range(0.25, 1) * Math.pow(hz / 300, -0.2), pan: prng.next() });
  }
  return new ModalBuilder(sampleRate, excitation, modes, 2.8, 0.5);
}

export function impactCrunch(sampleRate: number, prng: Prng): StereoBuffer {
  return impactCrunchBuilder(sampleRate, prng).result();
}

/** The weight under a hit: a short, pitch-dropping thud. Kept well below the bodywork. Mono, peak 1. */
export function impactThump(sampleRate: number, prng: Prng): Float32Array {
  const length = Math.round(0.36 * sampleRate);
  const out = new Float32Array(length);
  const lpK = pole(260, sampleRate);
  const hpK = pole(70, sampleRate);
  const toneK = Math.exp(-1 / (0.055 * sampleRate));
  const noiseK = Math.exp(-1 / (0.03 * sampleRate));
  const dropK = Math.exp(-1 / (0.03 * sampleRate));
  const attack = Math.max(2, Math.round(0.002 * sampleRate));
  let phase = 0;
  let lp = 0;
  let hp = 0;
  let tone = 1;
  let noise = 2.4;
  let drop = 90;
  for (let i = 0; i < length; i++) {
    phase += (2 * Math.PI * (62 + drop)) / sampleRate;
    lp += lpK * (prng.bipolar() - lp);
    hp += hpK * (lp - hp);
    const fade = i >= length - 256 ? (length - 1 - i) / 256 : 1;
    out[i] = (i < attack ? i / attack : 1) * (Math.sin(phase) * tone + (lp - hp) * noise) * fade;
    tone *= toneK;
    noise *= noiseK;
    drop *= dropK;
  }
  normalisePeak([out], 1);
  return out;
}

/**
 * Metal and plastic dragged over the road after the hit: noise that sticks and slips (a rough,
 * irregular flutter) through a few wandering resonances. It swells in over a few hundredths of a
 * second and grinds down over a second; the player hears as much of it as the hit deserves.
 * Stereo, peak 1.
 */
export function impactScrape(sampleRate: number, prng: Prng): StereoBuffer {
  const length = Math.round(1.4 * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const channels = [left, right];
  const attack = 0.03 * sampleRate;
  for (let c = 0; c < 2; c++) {
    const out = channels[c]!;
    // three resonances, each a pair of one-pole filters wide, wandering a little as the wreck moves
    const centres = [prng.range(700, 1000), prng.range(1700, 2400), prng.range(3100, 4200)];
    const weights = [1, 0.8, 0.5];
    const lp = [0, 0, 0];
    const hp = [0, 0, 0];
    // stick-slip: the drag grabs and lets go 60 to 140 times a second, never regularly
    let grab = 0;
    let grabTarget = 1;
    let untilNext = 0;
    const grabK = pole(260, sampleRate);
    let wander = 0;
    const k6 = new Float64Array(6);
    // nothing of a scrape lives below a few hundred hertz: take the band skirts off
    const floorK = pole(420, sampleRate);
    let floor1 = 0;
    // and its top is grit, not hiss
    const topK = pole(5200, sampleRate);
    let top1 = 0;
    let top2 = 0;
    for (let i = 0; i < length; i++) {
      if (untilNext <= 0) {
        grabTarget = 0.15 + 0.85 * prng.next() * prng.next();
        untilNext = sampleRate / prng.range(60, 140);
      }
      untilNext--;
      grab += grabK * (grabTarget - grab);
      if ((i & 255) === 0) wander = 0.92 * wander + 0.08 * prng.bipolar();
      const n = prng.bipolar();
      let v = 0;
      for (let k = 0; k < 3; k++) {
        const hz = centres[k]! * (1 + 0.25 * wander);
        // (recomputing two exponentials every sample would be the whole cost: every 64th is plenty)
        if ((i & 63) === 0) {
          k6[2 * k] = pole(hz * 1.35, sampleRate);
          k6[2 * k + 1] = pole(hz * 0.7, sampleRate);
        }
        lp[k] = lp[k]! + k6[2 * k]! * (n - lp[k]!);
        hp[k] = hp[k]! + k6[2 * k + 1]! * (lp[k]! - hp[k]!);
        v += weights[k]! * (lp[k]! - hp[k]!);
      }
      floor1 += floorK * (v - floor1);
      v -= floor1;
      top1 += topK * (v - top1);
      top2 += topK * (top1 - top2);
      v = top2;
      const t = i / sampleRate;
      const envelope = (i < attack ? i / attack : 1) * Math.exp(-t / 0.42) * (i >= length - 512 ? (length - 1 - i) / 512 : 1);
      out[i] = v * grab * envelope;
    }
  }
  normalisePeak([left, right], 1);
  return { left, right };
}

/**
 * Glass letting go: a bright crash a fifth of a second long, with hundreds of shards ringing in
 * it, then a thinning shower of pings. Stereo, peak 1. The pings are the costly part, so like the
 * surface textures it is built in steps: call `step()` until it returns true, then `result()`.
 */
export class GlassBuilder {
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly sampleRate: number;
  private readonly prng: Prng;
  private made = 0;
  private finished = false;
  static readonly SHARDS = 340;

  constructor(sampleRate: number, prng: Prng) {
    const length = Math.round(1.15 * sampleRate);
    this.left = new Float32Array(length);
    this.right = new Float32Array(length);
    this.sampleRate = sampleRate;
    this.prng = prng;
  }

  /** Add up to `shards` more pings. Returns true once the sound is complete. */
  step(shards: number): boolean {
    if (this.finished) return true;
    const { left, right, sampleRate, prng } = this;
    const until = Math.min(GlassBuilder.SHARDS, this.made + shards);
    const top = Math.min(11500, sampleRate * 0.45);
    for (; this.made < until; this.made++) {
      // two thirds break in the crash itself (the first fifth of a second); the rest trickle down
      const early = prng.next() < 0.66;
      const t = early ? 0.2 * prng.next() * prng.next() + 0.001 : Math.min(1.05, 0.2 - 0.26 * Math.log(1 - prng.next() * 0.96));
      const start = Math.round(t * sampleRate);
      const hz = prng.range(2400, top);
      const decay = prng.range(0.003, early ? 0.014 : 0.03) * sampleRate;
      const amp = prng.range(0.25, 1) * (early ? 1 : Math.exp(-(t - 0.2) / 0.4));
      const pan = prng.next();
      const gl = Math.cos((pan * Math.PI) / 2);
      const gr = Math.sin((pan * Math.PI) / 2);
      const w = (2 * Math.PI * hz) / sampleRate;
      addRing(left, right, start, w, decay, amp, 0, gl, gr);
      // a shard is a plate, not a string: its second partial is not a harmonic
      addRing(left, right, start, w * prng.range(1.31, 1.62), decay * 0.7, 0.5 * amp, 0, gl, gr);
    }
    if (this.made >= GlassBuilder.SHARDS) {
      // the crash itself: a burst of high-passed noise under the shards
      const hpK = pole(2800, sampleRate);
      const envK = Math.exp(-1 / (0.05 * sampleRate));
      const attack = Math.max(2, Math.round(0.0008 * sampleRate));
      let env = 9;
      let hpL = 0;
      let hpR = 0;
      const crash = Math.round(0.3 * sampleRate);
      for (let k = 0; k < crash; k++) {
        const e = env * (k < attack ? k / attack : 1);
        env *= envK;
        const a = prng.bipolar();
        const b = prng.bipolar();
        hpL += hpK * (a - hpL);
        hpR += hpK * (b - hpR);
        left[k]! += (a - hpL) * e;
        right[k]! += (b - hpR) * e;
      }
      // hundreds of overlapping shards add up to far more than one: bring the pile back in range softly
      let peak = 0;
      for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]!), Math.abs(right[i]!));
      const k = peak > 0 ? 2.2 / peak : 1;
      for (let i = 0; i < left.length; i++) {
        left[i] = Math.tanh(left[i]! * k);
        right[i] = Math.tanh(right[i]! * k);
      }
      normalisePeak([left, right], 1);
      this.finished = true;
    }
    return this.finished;
  }

  result(): StereoBuffer {
    while (!this.step(GlassBuilder.SHARDS));
    return { left: this.left, right: this.right };
  }
}

/** The whole glass sound in one go (see `GlassBuilder` for the stepwise form). */
export function impactGlass(sampleRate: number, prng: Prng): StereoBuffer {
  return new GlassBuilder(sampleRate, prng).result();
}

/** Bits skittering away over the road: sparse clatters, slowing and fading. Stereo, peak 1. */
export function impactDebris(sampleRate: number, prng: Prng): StereoBuffer {
  const length = Math.round(1.35 * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  let t = 0.03;
  let gap = 0.018;
  while (t < 1.25) {
    const start = Math.round(t * sampleRate);
    const decay = prng.range(0.004, 0.02) * sampleRate;
    const centre = prng.range(800, 4600);
    const bpK = pole(centre, sampleRate);
    const hpK = pole(centre * 0.45, sampleRate);
    const pan = prng.next();
    const gl = Math.cos((pan * Math.PI) / 2);
    const gr = Math.sin((pan * Math.PI) / 2);
    const envK = Math.exp(-1 / decay);
    let env = prng.range(0.35, 1) * Math.exp(-t / 0.5);
    let lp = 0;
    let hp = 0;
    const size = Math.min(length - start, Math.ceil(decay * 6));
    for (let k = 0; k < size; k++) {
      const n = prng.bipolar();
      lp += bpK * (n - lp);
      hp += hpK * (lp - hp);
      const v = (lp - hp) * env;
      env *= envK;
      left[start + k]! += v * gl;
      right[start + k]! += v * gr;
    }
    t += gap * prng.range(0.5, 1.6);
    gap *= 1.16;
  }
  normalisePeak([left, right], 1);
  return { left, right };
}

// ---------------------------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------------------------

export type UiSoundKind = 'click' | 'confirm' | 'back';

function bellNote(out: Float32Array, sampleRate: number, startS: number, hz: number, decayS: number, level: number): void {
  const start = Math.round(startS * sampleRate);
  const partials: readonly (readonly [number, number, number])[] = [
    [1, 1, 1],
    [2.0, 0.22, 0.6],
    [3.01, 0.1, 0.4],
    [4.2, 0.04, 0.25],
  ];
  const note = new Float32Array(out.length - start);
  for (const [ratio, amp, decayScale] of partials) addRing(note, null, 0, (2 * Math.PI * hz * ratio) / sampleRate, decayS * decayScale * sampleRate, amp, 0, 1, 1);
  // a 3 ms raised-cosine attack takes the click off the start
  const attack = Math.max(2, Math.round(0.003 * sampleRate));
  for (let i = 0; i < note.length; i++) {
    const a = i < attack ? 0.5 - 0.5 * Math.cos((Math.PI * i) / attack) : 1;
    out[start + i]! += level * a * note[i]!;
  }
}

/** Restrained interface sounds: a soft tick, a rising two-note chime, a falling one. Mono, peak 1. */
export function uiSound(kind: UiSoundKind, sampleRate: number): Float32Array {
  if (kind === 'click') {
    const out = new Float32Array(Math.round(0.05 * sampleRate));
    const prng = new Prng(0xc11c);
    for (let i = 0; i < out.length; i++) {
      const t = i / sampleRate;
      const attack = 1 - Math.exp(-t / 0.0004);
      out[i] =
        attack * (0.8 * Math.exp(-t / 0.0055) * Math.sin(2 * Math.PI * 1850 * t) + 0.25 * Math.exp(-t / 0.0025) * Math.sin(2 * Math.PI * 3700 * t)) +
        0.12 * prng.bipolar() * Math.exp(-t / 0.0007);
    }
    normalisePeak([out], 1);
    return out;
  }
  const out = new Float32Array(Math.round((kind === 'confirm' ? 0.42 : 0.36) * sampleRate));
  if (kind === 'confirm') {
    bellNote(out, sampleRate, 0, 783.99, 0.075, 0.8);
    bellNote(out, sampleRate, 0.085, 1174.66, 0.09, 1);
  } else {
    bellNote(out, sampleRate, 0, 659.25, 0.06, 0.9);
    bellNote(out, sampleRate, 0.075, 493.88, 0.075, 0.85);
  }
  // fade the last 20 ms so the buffer ends at zero
  const fade = Math.round(0.02 * sampleRate);
  for (let k = 0; k < fade; k++) out[out.length - 1 - k]! *= k / fade;
  normalisePeak([out], 1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Birdsong
// ---------------------------------------------------------------------------------------------

export interface BirdPhrase {
  name: string;
  /** frequency curve, Hz, one point per millisecond */
  pitch: Float32Array;
  /** amplitude curve 0..1, same length, zero at both ends */
  amp: Float32Array;
  seconds: number;
  /** relative level of this singer */
  level: number;
  /** how often this phrase is chosen, relative */
  weight: number;
}

/** control points per second of the phrase curves */
export const BIRD_CONTROL_RATE = 1000;

class PhraseBuilder {
  private pitch: number[] = [];
  private amp: number[] = [];
  private lastHz = 2000;

  rest(seconds: number): this {
    const n = Math.max(1, Math.round(seconds * BIRD_CONTROL_RATE));
    for (let i = 0; i < n; i++) {
      this.pitch.push(this.lastHz);
      this.amp.push(0);
    }
    return this;
  }

  /**
   * One note gliding from `fromHz` to `toHz`. `shape` 0 = percussive (fast attack, decaying),
   * 1 = sung (slow attack, held). Optional vibrato in Hz rate and relative depth.
   */
  note(seconds: number, fromHz: number, toHz: number, level: number, shape = 0.5, vibratoHz = 0, vibratoDepth = 0): this {
    const n = Math.max(4, Math.round(seconds * BIRD_CONTROL_RATE));
    const attack = Math.max(2, Math.round(n * (0.06 + 0.24 * shape)));
    const release = Math.max(2, Math.round(n * (0.5 - 0.22 * shape)));
    // glide into the note from wherever the voice was, so the oscillator never jumps while audible
    for (let i = 0; i < n; i++) {
      const x = i / (n - 1);
      let hz = fromHz * Math.pow(toHz / fromHz, x);
      if (vibratoHz > 0) hz *= 1 + vibratoDepth * Math.sin((2 * Math.PI * vibratoHz * i) / BIRD_CONTROL_RATE);
      let a = 1;
      if (i < attack) a = 0.5 - 0.5 * Math.cos((Math.PI * i) / attack);
      if (i >= n - release) a *= 0.5 + 0.5 * Math.cos((Math.PI * (i - (n - release))) / release);
      this.pitch.push(hz);
      this.amp.push(a * level);
    }
    this.lastHz = toHz;
    // the pitch written during the preceding rest is already inaudible; retune it to this note
    for (let i = this.pitch.length - n - 1; i >= 0 && this.amp[i] === 0; i--) this.pitch[i] = fromHz;
    return this;
  }

  build(name: string, level: number, weight: number): BirdPhrase {
    this.rest(0.004);
    const pitch = Float32Array.from(this.pitch);
    const amp = Float32Array.from(this.amp);
    amp[0] = 0;
    amp[amp.length - 1] = 0;
    return { name, pitch, amp, seconds: pitch.length / BIRD_CONTROL_RATE, level, weight };
  }
}

/**
 * A small cast of woodland singers, each a parametric phrase with seeded variation. They are our
 * own inventions in the manner of common songbird shapes (two-note callers, descending trills,
 * fluting thrush phrases, rattles, a soft low coo, a woodpecker's drum roll).
 */
export function birdPhrases(prng: Prng): BirdPhrase[] {
  const phrases: BirdPhrase[] = [];

  // two-note caller: "tee-chu tee-chu tee-chu"
  for (let v = 0; v < 2; v++) {
    const b = new PhraseBuilder().rest(0.01);
    const high = prng.range(4200, 5300);
    const low = high * prng.range(0.7, 0.78);
    const repeats = 3 + prng.int(3);
    for (let r = 0; r < repeats; r++) {
      const swell = 0.7 + 0.3 * Math.sin((Math.PI * (r + 0.5)) / repeats);
      b.note(0.085, high * 1.02, high * 0.985, swell, 0.3).rest(0.022);
      b.note(0.11, low * 1.015, low * 0.97, swell * 0.85, 0.3).rest(0.05);
    }
    phrases.push(b.build('two-note', 0.9, 1.2));
  }

  // descending trill: quick down-slurred notes sliding down the scale
  for (let v = 0; v < 2; v++) {
    const b = new PhraseBuilder().rest(0.01);
    const notes = 9 + prng.int(6);
    const top = prng.range(5900, 6900);
    const bottom = prng.range(3500, 4100);
    for (let k = 0; k < notes; k++) {
      const x = k / (notes - 1);
      const hz = top * Math.pow(bottom / top, x);
      const swell = Math.sin(Math.PI * (0.12 + 0.82 * x));
      b.note(0.05 + 0.02 * x, hz * 1.08, hz * 0.86, 0.45 + 0.55 * swell, 0.15).rest(0.024 + 0.012 * x);
    }
    phrases.push(b.build('trill', 0.8, 1));
  }

  // fluting phrase: a few slow, sung notes with a little vibrato
  for (let v = 0; v < 3; v++) {
    const b = new PhraseBuilder().rest(0.01);
    const notes = 3 + prng.int(3);
    let hz = prng.range(1900, 2700);
    for (let k = 0; k < notes; k++) {
      const next = hz * prng.range(0.82, 1.24);
      const dur = prng.range(0.16, 0.33);
      b.note(dur, hz, hz + (next - hz) * prng.range(0.1, 0.5), prng.range(0.7, 1), 0.85, prng.range(5, 7.5), 0.012).rest(prng.range(0.05, 0.16));
      hz = Math.min(3300, Math.max(1600, next));
    }
    phrases.push(b.build('flute', 1, 1.4));
  }

  // rattle: a fast run of identical down-slurs, then one rising flourish
  {
    const b = new PhraseBuilder().rest(0.01);
    const notes = 10 + prng.int(7);
    const hz = prng.range(4600, 5400);
    for (let k = 0; k < notes; k++) b.note(0.03, hz, hz * 0.8, 0.5 + (0.5 * k) / notes, 0.1).rest(0.02);
    b.rest(0.03).note(0.13, hz * 0.78, hz * 1.22, 1, 0.5);
    phrases.push(b.build('rattle', 0.75, 0.8));
  }

  // low coo: five soft hoots, the second one long
  {
    const b = new PhraseBuilder().rest(0.02);
    const hz = prng.range(440, 500);
    const pattern: readonly (readonly [number, number, number])[] = [
      [0.27, 0.8, 0.1],
      [0.43, 1, 0.11],
      [0.25, 0.75, 0.22],
      [0.25, 0.8, 0.09],
      [0.3, 0.7, 0.1],
    ];
    for (const [dur, level, gap] of pattern) b.note(dur, hz * 0.95, hz * 1.03, level, 1).rest(gap);
    phrases.push(b.build('coo', 1.5, 0.55));
  }

  // drum roll on a trunk: very short knocks, slightly accelerating
  {
    const b = new PhraseBuilder().rest(0.01);
    const knocks = 13 + prng.int(6);
    const hz = prng.range(880, 1060);
    let gap = 0.05;
    for (let k = 0; k < knocks; k++) {
      const level = Math.sin(Math.PI * (0.15 + (0.8 * k) / knocks));
      b.note(0.014, hz * 1.04, hz * 0.96, 0.4 + 0.6 * level, 0).rest(Math.max(0.02, gap - 0.014));
      gap *= 0.985;
    }
    phrases.push(b.build('drum', 1.1, 0.35));
  }

  return phrases;
}
