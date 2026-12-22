import { describe, expect, it, vi } from 'vitest';
import { IMPULSE_RESPONSE_SECONDS, SoundBank } from '../../src/audio/layers/data';
import {
  BIRD_CONTROL_RATE,
  CrunchBuilder,
  GlassBuilder,
  type Mode,
  ModalBuilder,
  birdPhrases,
  crackleLoop,
  crunchTexture,
  forestImpulseResponse,
  impactBody,
  impactBodyBuilder,
  impactCrunch,
  impactDebris,
  impactGlass,
  impactScrape,
  impactThump,
  slowRandom,
  uiSound,
  whiteNoise,
} from '../../src/audio/layers/synth';
import { IMPACT } from '../../src/audio/layers/oneshots';
import { SURFACE_MIX, surfaceMix } from '../../src/audio/layers/tyres';
import { Prng } from '../../src/audio/prng';
import { Stft, averageSpectrum, mean, peakAbs, rms, spectralCentroidHz } from '../../src/audio/tools/analysis';
import type { AudioSurface } from '../../src/audio/types';

// these tests synthesise seconds of audio: allow for a busy machine
vi.setConfig({ testTimeout: 120_000 });

const FS = 44100;
const allFinite = (x: Float32Array): boolean => x.every((v) => Number.isFinite(v));
const centroid = (x: Float32Array): number => spectralCentroidHz(averageSpectrum(x, 2048, 1024), FS, 2048);
const energy = (x: Float32Array, from = 0, to = x.length): number => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i]! * x[i]!;
  return sum;
};

describe('random source', () => {
  it('is deterministic, uniform and seed-sensitive', () => {
    const a = new Prng(123);
    const b = new Prng(123);
    const c = new Prng(124);
    const xs = Array.from({ length: 2000 }, () => a.next());
    expect(xs).toEqual(Array.from({ length: 2000 }, () => b.next()));
    expect(xs).not.toEqual(Array.from({ length: 2000 }, () => c.next()));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(xs.reduce((s, v) => s + v, 0) / xs.length).toBeCloseTo(0.5, 1);
    // seed 0 must not leave the generator stuck at zero
    const zero = new Prng(0);
    expect(new Set(Array.from({ length: 16 }, () => zero.next())).size).toBe(16);
    const g = new Prng(5);
    const gs = Array.from({ length: 4000 }, () => g.gauss());
    const m = gs.reduce((s, v) => s + v, 0) / gs.length;
    expect(m).toBeCloseTo(0, 1);
    expect(Math.sqrt(gs.reduce((s, v) => s + (v - m) * (v - m), 0) / gs.length)).toBeCloseTo(1, 1);
    const n = new Prng(9);
    for (let i = 0; i < 500; i++) {
      const k = n.int(7);
      expect(Number.isInteger(k) && k >= 0 && k < 7).toBe(true);
      const r = n.range(2, 3);
      expect(r >= 2 && r < 3).toBe(true);
    }
  });
});

describe('noise and control curves', () => {
  it('white noise is zero-mean, full-range and flat in level', () => {
    const x = whiteNoise(FS, new Prng(1));
    expect(peakAbs(x)).toBeLessThanOrEqual(1);
    expect(Math.abs(mean(x))).toBeLessThan(0.01);
    expect(rms(x)).toBeCloseTo(1 / Math.sqrt(3), 2);
  });

  it('the slow random curve stays in range and loops without a jump', () => {
    const x = slowRandom(256, new Prng(2));
    expect(peakAbs(x)).toBeCloseTo(1, 6);
    let largestStep = 0;
    for (let i = 1; i < x.length; i++) largestStep = Math.max(largestStep, Math.abs(x[i]! - x[i - 1]!));
    expect(Math.abs(x[0]! - x[x.length - 1]!)).toBeLessThanOrEqual(largestStep);
    // smooth: neighbouring points are close compared with the full range
    expect(largestStep).toBeLessThan(0.5);
  });
});

describe('surface textures', () => {
  it('are finite, at their target level, and leaves are brighter than gravel', () => {
    const leaves = crunchTexture('leaves', FS, 1.2, new Prng(3));
    const gravel = crunchTexture('gravel', FS, 1.2, new Prng(4));
    for (const t of [leaves, gravel]) {
      expect(allFinite(t.left) && allFinite(t.right)).toBe(true);
      expect(Math.sqrt((rms(t.left) ** 2 + rms(t.right) ** 2) / 2)).toBeCloseTo(0.1, 3);
      expect(t.left.length).toBe(Math.round(1.2 * FS));
    }
    expect(centroid(leaves.left)).toBeGreaterThan(1.5 * centroid(gravel.left));
  });

  it('built in small steps they come out identical to the one-go version', () => {
    const whole = crunchTexture('gravel', 24000, 1, new Prng(31));
    const builder = new CrunchBuilder('gravel', 24000, 1, new Prng(31));
    let steps = 0;
    while (!builder.step(40)) steps++;
    expect(steps).toBeGreaterThanOrEqual(3);
    // a finished builder stays finished and keeps its data
    expect(builder.step(40)).toBe(true);
    const stepped = builder.result();
    expect(Array.from(stepped.left.subarray(5000, 5200))).toEqual(Array.from(whole.left.subarray(5000, 5200)));
    expect(Array.from(stepped.right.subarray(20000, 20200))).toEqual(Array.from(whole.right.subarray(20000, 20200)));

    const glass = impactGlass(FS, new Prng(32));
    const glassBuilder = new GlassBuilder(FS, new Prng(32));
    let glassSteps = 1;
    while (!glassBuilder.step(100)) glassSteps++;
    expect(glassSteps).toBe(Math.ceil(GlassBuilder.SHARDS / 100));
    expect(Array.from(glassBuilder.result().left.subarray(3000, 3200))).toEqual(Array.from(glass.left.subarray(3000, 3200)));

    // a resonator bank built a few modes at a time is the same sound as one built in one go
    const whole2 = impactBody(FS, new Prng(33));
    const bodyBuilder = impactBodyBuilder(FS, new Prng(33));
    let bodySteps = 1;
    while (!bodyBuilder.step(20)) bodySteps++;
    expect(bodySteps).toBe(Math.ceil(bodyBuilder.modeCount / 20));
    expect(bodyBuilder.step(20)).toBe(true);
    expect(Array.from(bodyBuilder.result().left.subarray(2000, 2200))).toEqual(Array.from(whole2.left.subarray(2000, 2200)));
  });

  it('every surface has a mix and unknown surfaces fall back to asphalt', () => {
    const surfaces: AudioSurface[] = ['asphalt', 'wet', 'leaves', 'grass', 'gravel'];
    for (const s of surfaces) {
      const mix = surfaceMix(s);
      for (const value of Object.values(mix)) expect(value >= 0 && value <= 1.5).toBe(true);
    }
    expect(surfaceMix('ice' as AudioSurface)).toBe(SURFACE_MIX.asphalt);
    // dry asphalt squeals, loose surfaces scrub, wet roads hiss
    expect(SURFACE_MIX.asphalt.squeal).toBeGreaterThan(SURFACE_MIX.gravel.squeal);
    expect(SURFACE_MIX.gravel.scrub).toBeGreaterThan(SURFACE_MIX.asphalt.scrub);
    expect(SURFACE_MIX.wet.hiss).toBeGreaterThan(SURFACE_MIX.asphalt.hiss);
  });
});

describe('forest impulse response', () => {
  it('has unit energy per channel, starts quietly and dies away', () => {
    const ir = forestImpulseResponse(FS, IMPULSE_RESPONSE_SECONDS, new Prng(5));
    for (const c of [ir.left, ir.right]) {
      expect(allFinite(c)).toBe(true);
      expect(energy(c)).toBeCloseTo(1, 3);
      const n = c.length;
      // nothing in the first few milliseconds (the direct sound is the dry signal)
      expect(energy(c, 0, Math.round(0.008 * FS))).toBeLessThan(1e-4);
      // most of the energy arrives early, the last fifth is a whisper
      expect(energy(c, 0, Math.round(n * 0.4))).toBeGreaterThan(0.75);
      expect(energy(c, Math.round(n * 0.8))).toBeLessThan(0.01);
    }
    // the two channels are different rooms' worth of reflections
    let dot = 0;
    for (let i = 0; i < ir.left.length; i++) dot += ir.left[i]! * ir.right[i]!;
    expect(Math.abs(dot)).toBeLessThan(0.5);
  });
});

/** share of a signal's energy between two frequencies, from one long spectrum */
function bandShare(x: Float32Array, loHz: number, hiHz: number): number {
  const fftSize = 32768;
  const stft = new Stft(fftSize);
  const mag = stft.magnitudes(x, 0, new Float32Array(stft.bins));
  const binHz = FS / fftSize;
  let band = 0;
  let total = 0;
  for (let k = 1; k < mag.length; k++) {
    const p = mag[k]! * mag[k]!;
    total += p;
    if (k * binHz >= loHz && k * binHz < hiHz) band += p;
  }
  return band / total;
}

/** milliseconds a sound stays within `db` of its loudest 5 ms */
function millisecondsWithin(x: Float32Array, db: number): number {
  const hop = Math.round(0.005 * FS);
  const envelope: number[] = [];
  for (let i = 0; i + hop <= x.length; i += hop) envelope.push(rms(x, i, i + hop));
  const top = Math.max(...envelope);
  const at = envelope.indexOf(top);
  let last = at;
  for (let i = at; i < envelope.length; i++) if (envelope[i]! > top * Math.pow(10, -db / 20)) last = i;
  return (last - at) * 5;
}

describe('impacts', () => {
  it('each layer peaks at one, ends quietly and sits in its register', () => {
    const thump = impactThump(FS, new Prng(6));
    const body = impactBody(FS, new Prng(7));
    const crunch = impactCrunch(FS, new Prng(17));
    const scrape = impactScrape(FS, new Prng(18));
    const glass = impactGlass(FS, new Prng(8));
    const debris = impactDebris(FS, new Prng(9));
    const tail = Math.round(0.004 * FS);
    for (const x of [thump, body.left, body.right, crunch.left, crunch.right, scrape.left, scrape.right, glass.left, glass.right, debris.left, debris.right]) {
      expect(allFinite(x)).toBe(true);
      expect(peakAbs(x.subarray(x.length - tail))).toBeLessThan(0.05);
    }
    expect(peakAbs(thump)).toBeCloseTo(1, 5);
    for (const s of [body, crunch, scrape, glass, debris]) expect(Math.max(peakAbs(s.left), peakAbs(s.right))).toBeCloseTo(1, 5);
    // a thud is low, bodywork is in the middle, glass is high
    expect(centroid(thump)).toBeLessThan(400);
    expect(centroid(body.left)).toBeGreaterThan(centroid(thump));
    expect(centroid(glass.left)).toBeGreaterThan(3500);
    expect(centroid(glass.left)).toBeGreaterThan(centroid(crunch.left));
    // the thump is over quickly; debris keeps falling for a second
    expect(thump.length).toBeLessThan(0.5 * FS);
    expect(debris.left.length).toBeGreaterThan(FS);
    expect(energy(debris.left, Math.round(0.5 * FS))).toBeGreaterThan(0);
  });

  it('bodywork carries its weight between 150 Hz and 5 kHz, not in the sub-bass', () => {
    for (const seed of [7, 71]) {
      const body = impactBody(FS, new Prng(seed)).left;
      expect(bandShare(body, 0, 150)).toBeLessThan(0.08);
      expect(bandShare(body, 150, 5000)).toBeGreaterThan(0.85);
      // not a bell: the energy is spread over many resonances, not held by one
      const fftSize = 8192;
      const mag = averageSpectrum(body, fftSize, fftSize / 2);
      let strongest = 0;
      let total = 0;
      for (let k = 4; k < mag.length; k++) {
        const p = mag[k]! * mag[k]!;
        total += p;
        if (p > strongest) strongest = p;
      }
      expect(strongest / total).toBeLessThan(0.2);
      // a panel is damped: within 20 dB of its peak for less than a fifth of a second
      const within = millisecondsWithin(body, 20);
      expect(within).toBeGreaterThan(20);
      expect(within).toBeLessThan(200);
    }
  });

  it('the crumple goes on for most of a second and is brighter than the bodywork', () => {
    const crunch = impactCrunch(FS, new Prng(17)).left;
    expect(millisecondsWithin(crunch, 20)).toBeGreaterThan(300);
    expect(millisecondsWithin(crunch, 20)).toBeLessThanOrEqual(900);
    expect(bandShare(crunch, 0, 150)).toBeLessThan(0.05);
    expect(bandShare(crunch, 1000, 8000)).toBeGreaterThan(0.25);
    // many separate breaks: the level keeps jumping (a single ringing blow would decay smoothly)
    const hop = Math.round(0.005 * FS);
    let rises = 0;
    let previous = rms(crunch, 0, hop);
    for (let i = hop; i + hop <= Math.round(0.6 * FS); i += hop) {
      const level = rms(crunch, i, i + hop);
      if (level > previous * 1.4) rises++;
      previous = level;
    }
    expect(rises).toBeGreaterThan(8);
  });

  it('the scrape grinds: a second of rough mid-band noise that swells in and dies away', () => {
    const scrape = impactScrape(FS, new Prng(18));
    expect(scrape.left.length).toBeGreaterThan(1.2 * FS);
    expect(bandShare(scrape.left, 400, 6000)).toBeGreaterThan(0.8);
    // it does not start with a bang
    expect(rms(scrape.left, 0, Math.round(0.004 * FS))).toBeLessThan(0.3 * rms(scrape.left, Math.round(0.05 * FS), Math.round(0.15 * FS)));
    // stick-slip: the level flutters far more than steady noise would
    const hop = Math.round(0.004 * FS);
    const levels: number[] = [];
    for (let i = Math.round(0.05 * FS); i + hop <= Math.round(0.4 * FS); i += hop) levels.push(rms(scrape.left, i, i + hop));
    const average = levels.reduce((a, b) => a + b, 0) / levels.length;
    const deviation = Math.sqrt(levels.reduce((a, b) => a + (b - average) * (b - average), 0) / levels.length) / average;
    expect(deviation).toBeGreaterThan(0.25);
    // the two channels are two different drags
    let dot = 0;
    for (let i = 0; i < scrape.left.length; i++) dot += scrape.left[i]! * scrape.right[i]!;
    expect(Math.abs(dot) / Math.sqrt(energy(scrape.left) * energy(scrape.right))).toBeLessThan(0.3);
  });

  it('glass is hundreds of shards in a bright crash a fifth of a second long, then a trickle', () => {
    expect(GlassBuilder.SHARDS).toBeGreaterThanOrEqual(300);
    const glass = impactGlass(FS, new Prng(8)).left;
    expect(bandShare(glass, 2000, 22050)).toBeGreaterThan(0.85);
    // most of the energy is in the crash itself
    expect(energy(glass, 0, Math.round(0.25 * FS)) / energy(glass)).toBeGreaterThan(0.7);
    // and something is still tinkling half a second later
    expect(energy(glass, Math.round(0.5 * FS))).toBeGreaterThan(0);
    expect(millisecondsWithin(glass, 20)).toBeGreaterThan(80);
  });

  it('the mixer keeps the low thud at least 10 dB under the bodywork', () => {
    expect(IMPACT.bodyDb - IMPACT.thumpDb).toBeGreaterThanOrEqual(10);
    expect(IMPACT.bodyDb).toBeLessThan(0);
    for (const value of Object.values(IMPACT)) expect(value).toBeLessThan(0);
  });

  it('a resonator bank rings its modes, clips softly and can be built from any excitation', () => {
    const excitation = new Float32Array(Math.round(0.2 * FS));
    excitation[10] = 1;
    const modes: Mode[] = [
      { hz: 500, decayS: 0.02, amp: 1, pan: 0 },
      { hz: 1300, decayS: 0.01, amp: 0.5, pan: 1 },
    ];
    const builder = new ModalBuilder(FS, excitation, modes, 0.3, 0);
    expect(builder.modeCount).toBe(2);
    expect(builder.step(1)).toBe(false);
    expect(builder.step(1)).toBe(true);
    const out = builder.result();
    expect(Math.max(peakAbs(out.left), peakAbs(out.right))).toBeCloseTo(1, 5);
    // each mode went where it was panned, at its own frequency
    const hz = (x: Float32Array): number => {
      const mag = averageSpectrum(x, 4096, 2048);
      let best = 1;
      for (let k = 1; k < mag.length; k++) if (mag[k]! > mag[best]!) best = k;
      return (best * FS) / 4096;
    };
    expect(Math.abs(hz(out.left) - 500)).toBeLessThan(25);
    expect(Math.abs(hz(out.right) - 1300)).toBeLessThan(25);
    // silence in, silence out (and no division by zero)
    const silent = new ModalBuilder(FS, new Float32Array(1000), modes, 2, 0.5).result();
    expect(peakAbs(silent.left)).toBe(0);
  });

  it('the overrun crackle loop is sparse and does not click at the loop point', () => {
    const x = crackleLoop(FS, 4, new Prng(10));
    expect(peakAbs(x)).toBeCloseTo(1, 5);
    expect(allFinite(x)).toBe(true);
    // sparse: most of the loop is silent
    let quiet = 0;
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]!) < 0.01) quiet++;
    expect(quiet / x.length).toBeGreaterThan(0.5);
    expect(Math.abs(x[x.length - 1]!)).toBeLessThan(0.02);
    // a longer pop (a deeper-voiced engine) is still a loop of the same length
    expect(crackleLoop(FS, 4, new Prng(10), 0.0022, 0.008).length).toBe(x.length);
  });
});

describe('UI sounds', () => {
  it('are short, peak-normalised and end at silence', () => {
    for (const kind of ['click', 'confirm', 'back'] as const) {
      const x = uiSound(kind, FS);
      expect(allFinite(x)).toBe(true);
      expect(peakAbs(x)).toBeCloseTo(1, 5);
      expect(Math.abs(x[x.length - 1]!)).toBeLessThan(0.01);
      expect(x.length).toBeLessThan(0.5 * FS);
      // no thump at the start
      expect(Math.abs(x[0]!)).toBeLessThan(0.2);
    }
    expect(uiSound('click', FS).length).toBeLessThan(0.06 * FS);
    // confirm rises, back falls: compare the spectral centre of the two halves
    const half = (x: Float32Array, second: boolean): number => centroid(second ? x.subarray(Math.round(x.length * 0.3)) : x.subarray(0, Math.round(x.length * 0.2)));
    const confirm = uiSound('confirm', FS);
    const back = uiSound('back', FS);
    expect(half(confirm, true)).toBeGreaterThan(half(confirm, false));
    expect(half(back, true)).toBeLessThan(half(back, false));
  });
});

describe('birdsong phrases', () => {
  it('are well-formed curves in a bird-like range', () => {
    const phrases = birdPhrases(new Prng(11));
    expect(phrases.length).toBeGreaterThanOrEqual(8);
    const names = new Set(phrases.map((p) => p.name));
    for (const expected of ['two-note', 'trill', 'flute', 'rattle', 'coo', 'drum']) expect(names.has(expected)).toBe(true);
    for (const p of phrases) {
      expect(p.pitch.length).toBe(p.amp.length);
      expect(p.pitch.length).toBeGreaterThanOrEqual(2);
      expect(p.seconds).toBeCloseTo(p.pitch.length / BIRD_CONTROL_RATE, 9);
      expect(p.seconds).toBeGreaterThan(0.25);
      expect(p.seconds).toBeLessThan(4);
      expect(p.amp[0]).toBe(0);
      expect(p.amp[p.amp.length - 1]).toBe(0);
      expect(p.weight).toBeGreaterThan(0);
      expect(p.level).toBeGreaterThan(0);
      for (let i = 0; i < p.pitch.length; i++) {
        expect(p.pitch[i]! >= 300 && p.pitch[i]! <= 9500).toBe(true);
        expect(p.amp[i]! >= 0 && p.amp[i]! <= 1).toBe(true);
      }
      expect(Math.max(...p.amp)).toBeGreaterThan(0.3);
      // the voice never jumps in pitch while it is audible
      for (let i = 1; i < p.pitch.length; i++) {
        if (p.amp[i]! > 0.05 && p.amp[i - 1]! > 0.05) expect(Math.abs(Math.log2(p.pitch[i]! / p.pitch[i - 1]!))).toBeLessThan(0.08);
      }
    }
    // the coo is low, the trill high
    const meanPitch = (name: string): number => {
      const p = phrases.find((q) => q.name === name)!;
      let sum = 0;
      let w = 0;
      for (let i = 0; i < p.pitch.length; i++) {
        sum += p.pitch[i]! * p.amp[i]!;
        w += p.amp[i]!;
      }
      return sum / w;
    };
    expect(meanPitch('coo')).toBeLessThan(600);
    expect(meanPitch('trill')).toBeGreaterThan(3000);
  });

  it('are the same for the same seed', () => {
    const a = birdPhrases(new Prng(21));
    const b = birdPhrases(new Prng(21));
    expect(a.map((p) => Array.from(p.pitch.subarray(0, 50)))).toEqual(b.map((p) => Array.from(p.pitch.subarray(0, 50))));
  });
});

describe('sound bank', () => {
  it('finish() produces every buffer, deterministically', () => {
    const a = new SoundBank(22050, 7).finish();
    const b = new SoundBank(22050, 7).finish();
    expect(a.sampleRate).toBe(22050);
    // the surface textures are synthesised at a lower rate: their grains hold nothing up there
    expect(a.textureRate).toBeLessThan(a.sampleRate);
    expect(a.textureRate).toBeGreaterThanOrEqual(8000);
    expect(a.leaves.left.length).toBe(Math.round(2.4 * a.textureRate));
    expect(a.noise.left.length).toBe(a.noise.right.length);
    expect(a.thumps.length).toBe(2);
    expect(a.bodies.length).toBe(2);
    expect(a.crunches.length).toBe(2);
    expect(a.scrape.left.length).toBe(a.scrape.right.length);
    // the two bodywork hits are two different panels
    expect(Array.from(a.bodies[0]!.left.subarray(500, 564))).not.toEqual(Array.from(a.bodies[1]!.left.subarray(500, 564)));
    expect(a.birds.length).toBeGreaterThan(0);
    expect(Object.keys(a.ui).sort()).toEqual(['back', 'click', 'confirm']);
    expect(a.impulseResponse.left.length).toBe(Math.round(IMPULSE_RESPONSE_SECONDS * 22050));
    expect(Array.from(a.noise.left.subarray(0, 64))).toEqual(Array.from(b.noise.left.subarray(0, 64)));
    expect(Array.from(a.glass.left.subarray(0, 64))).toEqual(Array.from(b.glass.left.subarray(0, 64)));
    // the two noise channels are independent
    expect(Array.from(a.noise.left.subarray(0, 64))).not.toEqual(Array.from(a.noise.right.subarray(0, 64)));
  });

  it('is ready after finish(), and finish() after a cancelled warm-up still completes it', () => {
    const bank = new SoundBank(22050, 3);
    expect(bank.ready).toBe(false);
    bank.warmUp();
    bank.warmUp(); // idempotent
    bank.cancel();
    const data = bank.finish();
    expect(bank.ready).toBe(true);
    expect(data.debris.left.length).toBeGreaterThan(0);
    expect(bank.finish()).toBe(data);
  });

  it('can be built one small step at a time, to the same result', () => {
    const whole = new SoundBank(22050, 9).finish();
    const bank = new SoundBank(22050, 9);
    const steps = bank.pending;
    expect(steps).toBeGreaterThan(20);
    let done = 0;
    while (bank.step()) done++;
    expect(done).toBe(steps - 1);
    expect(bank.pending).toBe(0);
    expect(bank.ready).toBe(true);
    expect(bank.step()).toBe(false);
    const stepped = bank.finish();
    expect(Array.from(stepped.crunches[1]!.right.subarray(4000, 4064))).toEqual(Array.from(whole.crunches[1]!.right.subarray(4000, 4064)));
    expect(Array.from(stepped.scrape.left.subarray(9000, 9064))).toEqual(Array.from(whole.scrape.left.subarray(9000, 9064)));
  });

  it('re-synthesises the impulse response at another sample rate', () => {
    const bank = new SoundBank(22050, 3);
    expect(bank.impulseResponseAt(22050)).toBe(bank.finish().impulseResponse);
    const other = bank.impulseResponseAt(16000);
    expect(other.left.length).toBe(Math.round(IMPULSE_RESPONSE_SECONDS * 16000));
    expect(energy(other.left)).toBeCloseTo(1, 3);
  });
});
