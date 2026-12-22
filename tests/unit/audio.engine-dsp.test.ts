import { describe, expect, it, vi } from 'vitest';
import { BLIT_CENTRE, BLIT_PHASES, BLIT_TAPS, makeBlitTable } from '../../src/audio/engine/blit';
import { CALIBRATIONS, UNCALIBRATED, calibrationFor, lookup1d, lookup2d, rawExhaustDb, rawIntakeDb } from '../../src/audio/engine/calibration';
import { EngineDsp } from '../../src/audio/engine/dsp';
import { branchSpectrum } from '../../src/audio/engine/fallback';
import { Allpass, OnePole, PipeLoop, Svf } from '../../src/audio/engine/filters';
import type { EngineVoice } from '../../src/audio/engine/voice';
import { type EngineVoiceId, I6_TURBO, V12_NA, VOICES, VOICE_IDS } from '../../src/audio/engine/voices';
import { engineLoudnessDb, firingHz, pipeResonanceHz, rpmTo01 } from '../../src/audio/mapping';
import { Prng } from '../../src/audio/prng';
import { averageSpectrum, peakAbs, peakNear, rms, spectralCentroidHz, toDb } from '../../src/audio/tools/analysis';
import { timbreScore } from '../../src/audio/tools/timbre';

// these tests synthesise seconds of audio: allow for a busy machine
vi.setConfig({ testTimeout: 180_000 });

const FS = 44100;
const BLOCK = 128;

interface Rendered {
  stems: [Float32Array, Float32Array, Float32Array, Float32Array];
  mid: Float32Array;
  dsp: EngineDsp;
}

interface RenderOptions {
  voice?: EngineVoiceId | EngineVoice;
  sampleRate?: number;
  seed?: number;
  idleRpm?: number;
  redlineRpm?: number;
  setup?: (dsp: EngineDsp) => void;
}

/** Render `seconds` of the four stems; `control(dsp, t)` runs before every block. */
function render(seconds: number, control: (dsp: EngineDsp, t: number) => void, options: RenderOptions = {}): Rendered {
  const fs = options.sampleRate ?? FS;
  const dsp = new EngineDsp({ sampleRate: fs, seed: options.seed ?? 7, voice: options.voice, idleRpm: options.idleRpm, redlineRpm: options.redlineRpm });
  options.setup?.(dsp);
  const n = Math.round(seconds * fs);
  const stems: Rendered['stems'] = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK)] as const;
  for (let s = 0; s < n; s += BLOCK) {
    const frames = Math.min(BLOCK, n - s);
    control(dsp, s / fs);
    dsp.process(scratch[0], scratch[1], scratch[2], scratch[3], frames);
    for (let c = 0; c < 4; c++) stems[c]!.set(scratch[c]!.subarray(0, frames), s);
  }
  const mid = new Float32Array(n);
  for (let i = 0; i < n; i++) mid[i] = 0.5 * (stems[0][i]! + stems[1][i]!);
  return { stems, mid, dsp };
}

/** Hold a voice at an engine speed (rpm) and pedal position. */
function steady(rpm: number, throttle: number, seconds = 2.2, options: RenderOptions = {}): Rendered {
  return render(
    seconds,
    (dsp) => {
      dsp.rpm01 = rpmTo01(rpm, dsp.idleRpm, dsp.redlineRpm);
      dsp.throttle = throttle;
    },
    options,
  );
}

/** the exterior balance the mixer uses, mono */
function exteriorMono(r: Rendered, from: number): Float32Array {
  const n = r.mid.length - from;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = 0.6 * r.stems[0][from + i]! + 0.4 * r.stems[1][from + i]! + 0.5 * r.stems[2][from + i]! + 0.63 * r.stems[3][from + i]!;
  return out;
}

const cylindersOf = (voice: EngineVoiceId): number => VOICES[voice].cylinders;
/** an engine speed a given share of the way up the voice's range */
const at = (voice: EngineVoiceId, share: number): number => Math.round(VOICES[voice].idleRpm + share * (VOICES[voice].redlineRpm - VOICES[voice].idleRpm));

describe('band-limited impulses', () => {
  it('every kernel sums to one and peaks at its fractional position', () => {
    const table = makeBlitTable();
    expect(table.length).toBe((BLIT_PHASES + 1) * BLIT_TAPS);
    for (let p = 0; p <= BLIT_PHASES; p++) {
      let sum = 0;
      let best = 0;
      for (let j = 0; j < BLIT_TAPS; j++) {
        const h = table[p * BLIT_TAPS + j]!;
        sum += h;
        if (h > table[p * BLIT_TAPS + best]!) best = j;
      }
      expect(sum).toBeCloseTo(1, 5);
      // phase 0 peaks on the centre tap, the last phase one tap later
      expect(best).toBeGreaterThanOrEqual(BLIT_CENTRE);
      expect(best).toBeLessThanOrEqual(BLIT_CENTRE + 1);
    }
    // the last kernel is the first one delayed by exactly one sample
    for (let j = 1; j < BLIT_TAPS - 1; j++) expect(table[BLIT_PHASES * BLIT_TAPS + j]!).toBeCloseTo(table[j - 1]!, 2);
  });
});

describe('filters', () => {
  it('one-pole low-pass settles on DC and the high-pass removes it', () => {
    const lp = new OnePole();
    lp.setCutoff(200, FS);
    const hp = new OnePole();
    hp.setCutoff(200, FS);
    let a = 0;
    let b = 0;
    for (let i = 0; i < FS / 10; i++) {
      a = lp.lowpass(1);
      b = hp.highpass(1);
    }
    expect(a).toBeCloseTo(1, 4);
    expect(b).toBeCloseTo(0, 4);
  });

  it('state-variable filter: unity at DC for the low-pass, unity at the centre for the band-pass', () => {
    const low = new Svf();
    low.set(1000, 0.7, FS);
    let y = 0;
    for (let i = 0; i < 4000; i++) y = low.lowpass(1);
    expect(y).toBeCloseTo(1, 4);

    const band = new Svf();
    band.set(1000, 4, FS);
    let peak = 0;
    for (let i = 0; i < FS / 2; i++) {
      const out = band.bandpass(Math.sin((2 * Math.PI * 1000 * i) / FS));
      if (i > FS / 4) peak = Math.max(peak, Math.abs(out));
    }
    expect(peak).toBeCloseTo(1, 1);
    // an octave away a Q of 4 is well down
    const off = new Svf();
    off.set(1000, 4, FS);
    let offPeak = 0;
    for (let i = 0; i < FS / 2; i++) {
      const out = off.bandpass(Math.sin((2 * Math.PI * 2000 * i) / FS));
      if (i > FS / 4) offPeak = Math.max(offPeak, Math.abs(out));
    }
    expect(offPeak).toBeLessThan(0.25);
  });

  it('the pipe loop resonates at odd quarter waves and is quiet between them', () => {
    const response = (hz: number): number => {
      const pipe = new PipeLoop(1024);
      pipe.setDamping(20000, FS);
      pipe.feedback = 0.5;
      pipe.delay = 147; // resonances at odd multiples of FS / (2 * 147) = 150 Hz
      let peak = 0;
      for (let i = 0; i < FS / 2; i++) {
        const out = pipe.process(Math.sin((2 * Math.PI * hz * i) / FS));
        if (i > FS / 4) peak = Math.max(peak, Math.abs(out));
      }
      return peak;
    };
    // feedback g gives 1 / (1 - g) on a resonance and 1 / (1 + g) between two
    expect(response(150)).toBeCloseTo(2, 1);
    expect(response(450)).toBeCloseTo(2, 1);
    expect(response(300)).toBeCloseTo(1 / 1.5, 1);
    // the same thing from the acoustics: a 0.8 m pipe in gas at 480 m/s
    const e = V12_NA.exhaust;
    expect(pipeResonanceHz(V12_NA, 0.8, (480 - e.soundSpeedCold) / (e.soundSpeedHot - e.soundSpeedCold), 0)).toBeCloseTo(150, 6);
  });

  it('the silencer all-pass keeps the energy of a pulse and spreads it in time', () => {
    const stage = new Allpass(83);
    stage.gain = 0.55;
    const n = 4096;
    let energy = 0;
    let first = 0;
    let late = 0;
    for (let i = 0; i < n; i++) {
      const y = stage.process(i === 0 ? 1 : 0);
      energy += y * y;
      if (i === 0) first = y;
      if (i >= 83) late += y * y;
    }
    // all-pass: what goes in comes out, only later
    expect(energy).toBeCloseTo(1, 3);
    expect(first).toBeCloseTo(-0.55, 6);
    expect(late).toBeGreaterThan(0.6);
    // a gain of zero is a plain delay
    const plain = new Allpass(10);
    plain.gain = 0;
    const out: number[] = [];
    for (let i = 0; i < 12; i++) out.push(plain.process(i === 0 ? 1 : 0));
    expect(out[10]).toBeCloseTo(1, 9);
    expect(out[0]).toBeCloseTo(0, 9);
    plain.reset();
    expect(plain.process(0)).toBeCloseTo(0, 9);
  });
});

describe('loudness calibration tables', () => {
  it('interpolates between grid points and clamps outside the grid', () => {
    const rows = [1000, 2000, 4000];
    const cols = [0, 0.5, 1];
    const table = [0, 1, 2, 10, 11, 12, 20, 21, 22];
    expect(lookup2d(rows, cols, table, 1000, 0)).toBe(0);
    expect(lookup2d(rows, cols, table, 4000, 1)).toBe(22);
    expect(lookup2d(rows, cols, table, 1500, 0.25)).toBeCloseTo(5.5, 9);
    expect(lookup2d(rows, cols, table, 3000, 0.75)).toBeCloseTo(16.5, 9);
    // outside the grid the nearest edge is used, never an extrapolation
    expect(lookup2d(rows, cols, table, 10, -1)).toBe(0);
    expect(lookup2d(rows, cols, table, 99999, 5)).toBe(22);
    expect(lookup1d(rows, [3, 5, 9], 3000)).toBeCloseTo(7, 9);
    expect(lookup1d(rows, [3, 5, 9], 0)).toBe(3);
    expect(lookup1d(rows, [3, 5, 9], 1e6)).toBe(9);
  });

  it('every voice has measured tables of the right shape, indexed by engine speed in rpm', () => {
    for (const id of VOICE_IDS) {
      const cal = calibrationFor(id);
      const voice = VOICES[id];
      expect(cal).toBe(CALIBRATIONS[id]);
      const cols = cal.load.length;
      expect(cal.exhaustDb.length).toBe(cal.rpm.length * cols);
      expect(cal.fallbackExhaustDb.length).toBe(cal.rpm.length * cols);
      expect(cal.intakeDb.length).toBe(cal.rpm.length);
      expect(cal.fallbackIntakeDb.length).toBe(cal.rpm.length);
      // the rows are engine speeds, rising, and cover the voice's whole range with room to spare
      for (let i = 1; i < cal.rpm.length; i++) expect(cal.rpm[i]!).toBeGreaterThan(cal.rpm[i - 1]!);
      expect(cal.rpm[0]!).toBeLessThan(voice.idleRpm);
      expect(cal.rpm[cal.rpm.length - 1]!).toBeGreaterThan(voice.redlineRpm);
      // filled in (not the all-zero placeholder) and finite
      for (const table of [cal.exhaustDb, cal.intakeDb, cal.fallbackExhaustDb, cal.fallbackIntakeDb]) {
        expect(table.some((v) => v !== 0)).toBe(true);
        expect(table.every((v) => Number.isFinite(v))).toBe(true);
      }
      for (let i = 0; i < cal.rpm.length; i++) {
        for (let j = 0; j < cols; j++) expect(rawExhaustDb(cal, cal.rpm[i]!, cal.load[j]!)).toBeCloseTo(cal.exhaustDb[i * cols + j]!, 9);
        expect(rawIntakeDb(cal, cal.rpm[i]!)).toBeCloseTo(cal.intakeDb[i]!, 9);
        expect(rawIntakeDb(cal, cal.rpm[i]!, true)).toBeCloseTo(cal.fallbackIntakeDb[i]!, 9);
      }
      // more load is always more raw level
      for (let i = 0; i < cal.rpm.length; i++) for (let j = 1; j < cols; j++) expect(cal.exhaustDb[i * cols + j]!).toBeGreaterThan(cal.exhaustDb[i * cols + j - 1]!);
    }
    // a voice nobody measured passes through at unity
    expect(calibrationFor('steam')).toBe(UNCALIBRATED);
    expect(rawExhaustDb(UNCALIBRATED, 3000, 0.5)).toBe(0);
  });
});

describe('engine voices', () => {
  it('put their strongest low tone on the firing frequency or one of its first harmonics', () => {
    for (const id of VOICE_IDS) {
      for (const share of [0, 0.19, 0.36, 0.55, 0.8]) {
        const rpm = at(id, share);
        const r = steady(rpm, share === 0 ? 0 : 0.6, 2.2, { voice: id, setup: (dsp) => (dsp.wander = 0) });
        const expected = firingHz(rpm, cylindersOf(id));
        const fftSize = 16384;
        const mag = averageSpectrum(r.mid, fftSize, fftSize / 2, FS);
        // among the firing frequency and its next three harmonics, one stands at least 15 dB clear of the gaps between
        let best = 0;
        for (let h = 1; h <= 4; h++) {
          const line = peakNear(mag, FS, fftSize, expected * h, 0.012);
          expect(Math.abs(line.hz - expected * h) / (expected * h)).toBeLessThan(0.015);
          const gap = peakNear(mag, FS, fftSize, expected * (h + 0.37), 0.004).magnitude;
          best = Math.max(best, toDb(line.magnitude) - toDb(gap));
        }
        expect(best).toBeGreaterThan(15);
      }
    }
  });

  it('are not a tone: at idle and at a cruise the power is spread over many orders, with noise under them', () => {
    for (const id of VOICE_IDS) {
      for (const [share, throttle] of [
        [0, 0],
        [0.11, 0.1],
        [0.19, 0.12],
        [0.27, 0.15],
      ] as const) {
        const rpm = at(id, share);
        const r = steady(rpm, throttle, 5.2, { voice: id, setup: (dsp) => ((dsp.burble = 0), (dsp.wander = 0)) });
        const score = timbreScore(exteriorMono(r, Math.round(1.2 * FS)), FS, rpm, cylindersOf(id));
        // no single line carries the sound (it was two thirds of the whole mix before this rule existed)
        expect(score.strongestLineShare).toBeLessThan(0.62);
        // at least half a dozen orders within 20 dB of the strongest
        expect(score.linesWithin20Db).toBeGreaterThanOrEqual(6);
        // broadband noise is there, and stays under the tone
        expect(score.harmonicToNoiseDb).toBeGreaterThan(3);
        expect(score.harmonicToNoiseDb).toBeLessThan(18);
        // the level moves with every firing: nothing like a steady tone
        expect(score.envelopeFluctuation).toBeGreaterThan(0.08);
      }
    }
  });

  it('idle with a life of their own: the level moves at the cycle rate, without spikes', () => {
    for (const id of VOICE_IDS) {
      const rpm = VOICES[id].idleRpm;
      const r = steady(rpm, 0, 6, { voice: id });
      const from = Math.round(1.5 * FS);
      const score = timbreScore(exteriorMono(r, from), FS, rpm, cylindersOf(id));
      // each cylinder a little different: the pattern repeats once per engine cycle
      expect(score.cycleModulation).toBeGreaterThan(0.03);
      // smooth all the same: a purr, not a putter
      expect(toDb(peakAbs(r.mid.subarray(from))) - toDb(rms(r.mid, from))).toBeLessThan(16);
      expect(r.dsp.load).toBeCloseTo(VOICES[id].idle.load, 2);
      // and steady from one second to the next
      const seconds = [0, 1, 2, 3].map((q) => toDb(rms(r.mid, from + q * FS, from + (q + 1) * FS)));
      expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(2);
    }
  });

  it('keep the firing harmonics locked to engine speed', () => {
    for (const id of VOICE_IDS) {
      const rpm = at(id, 0.5);
      const r = steady(rpm, 1, 2.4, { voice: id, setup: (dsp) => (dsp.wander = 0) });
      const fftSize = 16384;
      const mag = averageSpectrum(r.mid, fftSize, fftSize / 2, FS);
      const f0 = firingHz(rpm, cylindersOf(id));
      for (let k = 1; k <= 3; k++) {
        const line = peakNear(mag, FS, fftSize, k * f0, 0.01);
        expect(Math.abs(line.hz - k * f0) / (k * f0)).toBeLessThan(0.006);
      }
    }
  });

  it('follow the designed loudness curve over their own range (tables not stale)', () => {
    for (const id of VOICE_IDS) {
      for (const [share, throttle] of [
        [0, 0],
        [0.2, 0.3],
        [0.34, 0.1],
        [0.5, 1],
        [0.75, 0.5],
        [0.9, 1],
        [0.6, 0],
      ] as const) {
        const rpm = at(id, share);
        const r = steady(rpm, throttle, 2.6, { voice: id, setup: (dsp) => (dsp.burble = 0) });
        const level = toDb(rms(r.mid, Math.round(1.2 * FS)));
        const target = engineLoudnessDb(VOICES[id], rpmTo01(rpm, VOICES[id].idleRpm, VOICES[id].redlineRpm), r.dsp.load);
        // the table holds the trend; harmonics crossing pipe resonances ripple around it
        expect(Math.abs(level - target)).toBeLessThan(4);
      }
    }
  });

  it('follow the same curve when a car runs them over a narrower rev range', () => {
    // the twelve over the six's range, and the six over a shorter one: the tables are indexed by
    // engine speed, so nothing about them depends on where the car's idle and redline are
    const cases: readonly (readonly [EngineVoiceId, number, number])[] = [
      ['v12-na', 800, 7200],
      ['i6-turbo', 700, 6500],
    ];
    for (const [id, idle, redline] of cases) {
      for (const [rpm01, throttle] of [
        [0.1, 0.2],
        [0.35, 0.15],
        [0.6, 1],
        [0.9, 0.6],
        [0.97, 1],
      ] as const) {
        const rpm = idle + rpm01 * (redline - idle);
        const r = steady(rpm, throttle, 2.6, { voice: id, idleRpm: idle, redlineRpm: redline, setup: (dsp) => (dsp.burble = 0) });
        expect(r.dsp.rpm).toBeGreaterThan(rpm * 0.98);
        expect(r.dsp.rpm).toBeLessThan(rpm * 1.02);
        const level = toDb(rms(r.mid, Math.round(1.2 * FS)));
        // the law is read at the position in the car's range
        const target = engineLoudnessDb(VOICES[id], rpm01, r.dsp.load);
        expect(Math.abs(level - target)).toBeLessThan(4);
      }
    }
  });

  it('get louder and brighter with load at the same engine speed', () => {
    for (const id of VOICE_IDS) {
      const fftSize = 8192;
      let lastLevel = -Infinity;
      let lastCentroid = 0;
      for (const throttle of [0.1, 0.4, 1]) {
        const r = steady(at(id, 0.5), throttle, 2.4, { voice: id });
        const level = toDb(rms(r.mid, FS));
        const centroid = spectralCentroidHz(averageSpectrum(r.mid, fftSize, fftSize / 2, FS), FS, fftSize);
        expect(level).toBeGreaterThan(lastLevel + 1.5);
        expect(centroid).toBeGreaterThan(lastCentroid * 1.03);
        lastLevel = level;
        lastCentroid = centroid;
      }
    }
  });

  it('get brighter with engine speed at the same load', () => {
    for (const id of VOICE_IDS) {
      const fftSize = 8192;
      const centroids = [0.15, 0.45, 0.85].map((share) => {
        const r = steady(at(id, share), 0.7, 2.4, { voice: id });
        return spectralCentroidHz(averageSpectrum(r.mid, fftSize, fftSize / 2, FS), FS, fftSize);
      });
      expect(centroids[1]!).toBeGreaterThan(centroids[0]! * 1.1);
      expect(centroids[2]!).toBeGreaterThan(centroids[1]! * 1.05);
    }
  });

  it('shut the intake with the throttle and keep the mechanical layer under the exhaust', () => {
    for (const id of VOICE_IDS) {
      const rpm = at(id, 0.6);
      const open = steady(rpm, 1, 2.4, { voice: id });
      const closed = steady(rpm, 0, 2.4, { voice: id, setup: (dsp) => (dsp.burble = 0) });
      const from = FS;
      expect(toDb(rms(open.stems[2], from)) - toDb(rms(closed.stems[2], from))).toBeGreaterThan(14);
      // induction is a real part of the full-throttle sound, but below the exhaust
      const exhaust = toDb(rms(open.mid, from));
      const intake = toDb(rms(open.stems[2], from));
      expect(intake).toBeLessThan(exhaust - 2);
      expect(intake).toBeGreaterThan(exhaust - 14);
      expect(toDb(rms(open.stems[3], from))).toBeLessThan(exhaust - 10);
      expect(rms(open.stems[3], from)).toBeGreaterThan(0);
    }
  });

  it('cut the ignition briefly on a full-throttle upshift and recover', () => {
    for (const id of VOICE_IDS) {
      let shifted = false;
      const r = render(
        2.4,
        (dsp, t) => {
          dsp.rpm01 = 0.8;
          dsp.throttle = 1;
          if (!shifted && t >= 2) {
            shifted = true;
            dsp.shift(1);
          }
        },
        { voice: id },
      );
      const window = (fromS: number, toS: number): number => toDb(rms(r.mid, Math.round(fromS * FS), Math.round(toS * FS)));
      const before = window(1.9, 2.0);
      const during = window(2.02, 2.05);
      const after = window(2.25, 2.38);
      expect(before - during).toBeGreaterThan(6);
      expect(Math.abs(after - before)).toBeLessThan(2.5);
    }
  });

  it('do not cut for a gentle part-throttle upshift', () => {
    let shifted = false;
    const r = render(1.8, (dsp, t) => {
      dsp.rpm01 = 0.5;
      dsp.throttle = 0.12;
      if (!shifted && t >= 1.4) {
        shifted = true;
        dsp.shift(1);
      }
    });
    const before = toDb(rms(r.mid, Math.round(1.2 * FS), Math.round(1.4 * FS)));
    const during = toDb(rms(r.mid, Math.round(1.42 * FS), Math.round(1.5 * FS)));
    expect(Math.abs(before - during)).toBeLessThan(3);
    expect(r.dsp.cut).toBeLessThan(0.05);
  });

  it('blip the throttle on a downshift: a nudge when cruising, a real blip after hard running', () => {
    const blip = (hardRunning: boolean): number => {
      let shifted = false;
      let peakLoad = 0;
      render(3.3, (dsp, t) => {
        // two seconds of either gentle or flat-out driving, then lift and shift down
        dsp.rpm01 = t < 2 ? (hardRunning ? 0.85 : 0.4) : 0.5;
        dsp.throttle = t < 2 ? (hardRunning ? 1 : 0.1) : 0;
        if (!shifted && t >= 3) {
          shifted = true;
          dsp.shift(-1);
        }
        if (t > 3) peakLoad = Math.max(peakLoad, dsp.load);
      });
      return peakLoad;
    };
    const gentle = blip(false);
    const hard = blip(true);
    expect(gentle).toBeGreaterThan(0.1);
    expect(gentle).toBeLessThan(0.3);
    expect(hard).toBeGreaterThan(gentle + 0.05);
    expect(hard).toBeLessThanOrEqual(0.55);
  });

  it('crackle on the overrun after hard running, and not when burble is off', () => {
    for (const id of VOICE_IDS) {
      const run = (burble: number): { peak: number; level: number; heat: number } => {
        let heat = 0;
        const r = render(
          3.4,
          (dsp, t) => {
            dsp.rpm01 = t < 2 ? 0.85 : 0.6;
            dsp.throttle = t < 2 ? 1 : 0;
            if (t < 2) heat = dsp.heat;
          },
          { voice: id, setup: (dsp) => (dsp.burble = burble) },
        );
        const from = Math.round(2.4 * FS);
        return { peak: peakAbs(r.mid.subarray(from)), level: rms(r.mid, from), heat };
      };
      const off = run(0);
      const on = run(0.9);
      expect(on.heat).toBeGreaterThan(0.4);
      // pops stand well clear of the coasting hum
      expect(toDb(on.peak) - toDb(off.peak)).toBeGreaterThan(5);
      expect(toDb(on.peak) - toDb(on.level)).toBeGreaterThan(12);
      // but stay below full scale
      expect(on.peak).toBeLessThan(0.95);
    }
  });

  it('do not crackle after gentle driving', () => {
    let heat = 0;
    const r = render(3.2, (dsp, t) => {
      dsp.rpm01 = t < 2 ? 0.4 : 0.38;
      dsp.throttle = t < 2 ? 0.12 : 0;
      heat = Math.max(heat, dsp.heat);
    });
    const from = Math.round(2.3 * FS);
    expect(heat).toBeLessThan(0.1);
    expect(toDb(peakAbs(r.mid.subarray(from))) - toDb(rms(r.mid, from))).toBeLessThan(16);
  });

  it('bounce on the rev limiter at the redline, or hold the cut for as long as the car says so', () => {
    let low = 1;
    let high = 0;
    render(1.4, (dsp, t) => {
      dsp.rpm01 = 1;
      dsp.throttle = 1;
      if (t > 0.8) {
        low = Math.min(low, dsp.cut);
        high = Math.max(high, dsp.cut);
      }
    });
    expect(high).toBeGreaterThan(0.8);
    expect(low).toBeLessThan(0.2);

    // the car's own limiter flag: the cut follows it exactly, whatever the revs
    const trace: number[] = [];
    const r = render(1.6, (dsp, t) => {
      dsp.rpm01 = 0.9;
      dsp.throttle = 1;
      dsp.limiter = t >= 1 && t < 1.3 ? 1 : 0;
      trace.push(dsp.cut);
    });
    const blockS = BLOCK / FS;
    expect(trace[Math.round(0.9 / blockS)]!).toBeLessThan(0.05);
    expect(trace[Math.round(1.2 / blockS)]!).toBeGreaterThan(0.95);
    expect(trace[Math.round(1.55 / blockS)]!).toBeLessThan(0.05);
    const level = (a: number, b: number): number => toDb(rms(r.mid, Math.round(a * FS), Math.round(b * FS)));
    expect(level(0.8, 1) - level(1.1, 1.3)).toBeGreaterThan(10);
  });

  it('slew engine speed instead of teleporting on a gear change', () => {
    const trace: number[] = [];
    // long enough at 6500 rpm to get there from idle, then a jump down as an upshift gives
    render(1.2, (dsp, t) => {
      dsp.rpm01 = t < 0.8 ? rpmTo01(6500) : rpmTo01(4500);
      dsp.throttle = 1;
      dsp.wander = 0;
      if (t >= 0.8) trace.push(dsp.rpm);
    });
    expect(trace[0]!).toBeGreaterThan(6400);
    // 10 ms after the jump the audible speed is still most of the way up
    const blockS = BLOCK / FS;
    expect(trace[Math.round(0.01 / blockS)]!).toBeGreaterThan(5900);
    expect(trace[trace.length - 1]!).toBeLessThan(4600);
    for (let i = 1; i < trace.length; i++) expect(trace[i]!).toBeLessThanOrEqual(trace[i - 1]! + 30);
  });

  it('are never quite still: engine speed and the resonances wander, and stop when told to', () => {
    const rpms: number[] = [];
    render(4, (dsp, t) => {
      dsp.rpm01 = 0.3;
      dsp.throttle = 0.2;
      if (t > 1.5) rpms.push(dsp.rpm);
    });
    const mean = rpms.reduce((a, b) => a + b, 0) / rpms.length;
    const spread = Math.sqrt(rpms.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rpms.length) / mean;
    // a fraction of a percent: enough to move the harmonics against the resonances, far too little to hear as pitch
    expect(spread).toBeGreaterThan(0.0003);
    expect(spread).toBeLessThan(0.006);
    const still: number[] = [];
    render(3, (dsp, t) => {
      dsp.rpm01 = 0.3;
      dsp.throttle = 0.2;
      dsp.wander = 0;
      if (t > 1.5) still.push(dsp.rpm);
    });
    expect(Math.max(...still) - Math.min(...still)).toBeLessThan(0.5);
  });

  it('are deterministic for a seed and different for another', () => {
    const control = (dsp: EngineDsp, t: number): void => {
      dsp.rpm01 = 0.3 + 0.4 * t;
      dsp.throttle = t < 0.5 ? 1 : 0;
    };
    for (const id of VOICE_IDS) {
      const a = render(1, control, { seed: 42, voice: id });
      const b = render(1, control, { seed: 42, voice: id });
      const c = render(1, control, { seed: 43, voice: id });
      expect(Array.from(a.stems[0].subarray(20000, 20200))).toEqual(Array.from(b.stems[0].subarray(20000, 20200)));
      expect(Array.from(a.stems[2].subarray(20000, 20200))).toEqual(Array.from(b.stems[2].subarray(20000, 20200)));
      expect(Array.from(a.stems[0].subarray(20000, 20200))).not.toEqual(Array.from(c.stems[0].subarray(20000, 20200)));
    }
    // and the two voices are different engines
    const six = render(1, control, { seed: 42, voice: 'i6-turbo' });
    const twelve = render(1, control, { seed: 42, voice: 'v12-na' });
    expect(Array.from(six.stems[0].subarray(20000, 20200))).not.toEqual(Array.from(twelve.stems[0].subarray(20000, 20200)));
  });

  it('sound the same at 44.1, 48 and 96 kHz', () => {
    for (const id of VOICE_IDS) {
      const rpm = at(id, 0.5);
      const f0 = firingHz(rpm, cylindersOf(id));
      const results = [44100, 48000, 96000].map((fs) => {
        const r = steady(rpm, 1, 2.2, { voice: id, sampleRate: fs, setup: (dsp) => (dsp.wander = 0) });
        const from = Math.round(1.1 * fs);
        const fftSize = 16384;
        const mag = averageSpectrum(r.mid, fftSize, fftSize / 2, from);
        return { level: toDb(rms(r.mid, from)), hz: peakNear(mag, fs, fftSize, f0, 0.02).hz, noise: toDb(rms(r.stems[3], from)) };
      });
      for (const result of results) {
        expect(Math.abs(result.level - results[0]!.level)).toBeLessThan(1.5);
        expect(Math.abs(result.hz - f0) / f0).toBeLessThan(0.012);
        // the noise layers are normalised per sample rate too
        expect(Math.abs(result.noise - results[0]!.noise)).toBeLessThan(2.5);
      }
    }
  });

  it('stay finite and bounded under abuse', () => {
    for (const id of VOICE_IDS) {
      const prng = new Prng(99);
      let peak = 0;
      let bad = 0;
      const r = render(
        6,
        (dsp, t) => {
          // random jumps, a shift now and then, and garbage inputs
          if (prng.next() < 0.05) dsp.rpm01 = prng.next() * 1.4 - 0.2;
          if (prng.next() < 0.08) dsp.throttle = prng.next() * 1.4 - 0.2;
          if (prng.next() < 0.02) dsp.shift(prng.next() < 0.5 ? 1 : -1);
          if (prng.next() < 0.03) dsp.limiter = prng.next() < 0.5 ? 1 : 0;
          if (t > 2 && t < 2.1) dsp.rpm01 = Number.NaN;
          if (t > 3 && t < 3.1) dsp.throttle = Number.POSITIVE_INFINITY;
          dsp.burble = 1;
        },
        { voice: id },
      );
      for (const stem of r.stems) {
        for (let i = 0; i < stem.length; i++) {
          const v = stem[i]!;
          if (!Number.isFinite(v)) bad++;
          else if (Math.abs(v) > peak) peak = Math.abs(v);
        }
      }
      expect(bad).toBe(0);
      expect(peak).toBeLessThan(4);
      expect(Number.isFinite(r.dsp.rpm)).toBe(true);
    }
  });

  it('reset() returns to a silent idle state', () => {
    const dsp = new EngineDsp({ sampleRate: FS, seed: 5 });
    const a = new Float32Array(BLOCK);
    const b = new Float32Array(BLOCK);
    const c = new Float32Array(BLOCK);
    const d = new Float32Array(BLOCK);
    dsp.rpm01 = 0.9;
    dsp.throttle = 1;
    for (let k = 0; k < 300; k++) dsp.process(a, b, c, d, BLOCK);
    expect(dsp.rpm).toBeGreaterThan(6000);
    expect(dsp.boost).toBeGreaterThan(0.5);
    dsp.reset();
    expect(dsp.rpm).toBe(I6_TURBO.idleRpm);
    expect(dsp.heat).toBe(0);
    expect(dsp.load).toBe(0);
    expect(dsp.boost).toBe(0);
    // zero frames is a no-op, not a crash
    dsp.process(a, b, c, d, 0);
    expect(dsp.voice).toBe(I6_TURBO);
  });

  it('honour the car\'s own idle and redline, and take a voice by id or as a record', () => {
    const dsp = new EngineDsp({ sampleRate: FS, voice: 'v12-na', idleRpm: 800, redlineRpm: 8000 });
    const a = new Float32Array(BLOCK);
    dsp.rpm01 = 1;
    dsp.throttle = 0.4;
    dsp.wander = 0;
    for (let k = 0; k < 400; k++) dsp.process(a, a, a, a, BLOCK);
    expect(dsp.rpm).toBeGreaterThan(7900);
    expect(dsp.rpm).toBeLessThan(8100);
    expect(dsp.voice).toBe(V12_NA);
    expect(new EngineDsp({ sampleRate: FS, voice: V12_NA }).voice).toBe(V12_NA);
    // an unknown id is the default voice, never a crash on the audio thread
    expect(new EngineDsp({ sampleRate: FS, voice: 'steam' }).voice).toBe(I6_TURBO);
    // a redline at or below idle is repaired
    expect(new EngineDsp({ sampleRate: FS, idleRpm: 900, redlineRpm: 500 }).redlineRpm).toBeGreaterThanOrEqual(1900);
  });

  it('render far faster than real time', () => {
    for (const id of VOICE_IDS) {
      const dsp = new EngineDsp({ sampleRate: 48000, seed: 3, voice: id });
      const a = new Float32Array(BLOCK);
      const b = new Float32Array(BLOCK);
      const c = new Float32Array(BLOCK);
      const d = new Float32Array(BLOCK);
      dsp.rpm01 = 0.8;
      dsp.throttle = 1;
      for (let k = 0; k < 400; k++) dsp.process(a, b, c, d, BLOCK); // warm up the JIT
      // Half a second of audio at a time, the best of eight: other work on the machine can slow any
      // one stretch down, but not all of them. Even a slow machine does this many times faster than
      // real time; the bound only catches an accident (an allocation or a loop gone quadratic).
      const blocks = Math.round((0.5 * 48000) / BLOCK);
      let best = Infinity;
      for (let run = 0; run < 8; run++) {
        const t0 = performance.now();
        for (let k = 0; k < blocks; k++) dsp.process(a, b, c, d, BLOCK);
        best = Math.min(best, performance.now() - t0);
      }
      expect(best).toBeLessThan(125);
    }
  });
});

describe('turbocharger', () => {
  it('lags the throttle, so the engine swells as it comes on boost', () => {
    const trace: { t: number; boost: number }[] = [];
    const r = render(3, (dsp, t) => {
      dsp.rpm01 = rpmTo01(3800);
      dsp.throttle = t < 1.5 ? 0.1 : 1;
      dsp.wander = 0;
      trace.push({ t, boost: dsp.boost });
    });
    const boostAt = (t: number): number => trace.find((p) => p.t >= t)!.boost;
    expect(boostAt(1.45)).toBeLessThan(0.2);
    // a tenth of a second after the pedal the turbo is still coming up; a second later it is there
    expect(boostAt(1.6)).toBeGreaterThan(0.1);
    expect(boostAt(1.6)).toBeLessThan(0.75);
    expect(boostAt(2.8)).toBeGreaterThan(0.95);
    for (let i = 1; i < trace.length; i++) if (trace[i]!.t > 1.5) expect(trace[i]!.boost).toBeGreaterThanOrEqual(trace[i - 1]!.boost - 1e-9);
    // heard: the exhaust right after the pedal is quieter than once the boost has arrived
    const level = (a: number, b: number): number => toDb(rms(r.mid, Math.round(a * FS), Math.round(b * FS)));
    expect(level(2.5, 2.9) - level(1.58, 1.7)).toBeGreaterThan(1);
  });

  it('whistles with boost and lets go when the throttle shuts', () => {
    const turbo = I6_TURBO.turbo!;
    const fftSize = 8192;
    const band = (x: Float32Array, from: number, to: number, lo: number, hi: number): number => {
      const mag = averageSpectrum(x, fftSize, fftSize / 2, from, to);
      let p = 0;
      for (let k = Math.ceil((lo * fftSize) / FS); (k * FS) / fftSize < hi; k++) p += mag[k]! * mag[k]!;
      return 10 * Math.log10(p + 1e-30);
    };
    let blowOffPeak = 0;
    let boostBefore = 0;
    const r = render(4.2, (dsp, t) => {
      dsp.rpm01 = rpmTo01(5000);
      dsp.throttle = t < 2.5 ? 1 : 0;
      dsp.burble = 0;
      if (t < 2.5) boostBefore = dsp.boost;
      else blowOffPeak = Math.max(blowOffPeak, dsp.blowOff);
    });
    expect(boostBefore).toBeGreaterThan(0.95);
    // on boost the intake stem has a line at the whistle's frequency that is not there off boost
    const on = band(r.stems[2], Math.round(1.6 * FS), Math.round(2.4 * FS), turbo.whistleHz[1] * 0.95, turbo.whistleHz[1] * 1.05);
    const off = band(r.stems[2], Math.round(3.6 * FS), Math.round(4.15 * FS), turbo.whistleHz[1] * 0.95, turbo.whistleHz[1] * 1.05);
    expect(on - off).toBeGreaterThan(15);
    // the valve opens with what boost there was, as a burst of hiss in the intake stem, then it is over
    expect(blowOffPeak).toBeGreaterThan(0.9);
    const hiss = (a: number, b: number): number => band(r.stems[2], Math.round(a * FS), Math.round(b * FS), 1200, 5000);
    expect(hiss(2.53, 2.72) - hiss(3.6, 4.15)).toBeGreaterThan(8);
    expect(r.dsp.blowOff).toBeLessThan(0.01);

    // a naturally aspirated voice has no boost and no valve
    let boost = 0;
    render(1.5, (dsp, t) => {
      dsp.rpm01 = 0.6;
      dsp.throttle = t < 1 ? 1 : 0;
      boost = Math.max(boost, dsp.boost, dsp.blowOff);
    }, { voice: 'v12-na' });
    expect(boost).toBe(0);
  });
});

describe('oscillator engine: the branch waves', () => {
  /** magnitude of harmonic m of the cycle frequency */
  const magnitude = (s: { real: Float32Array; imag: Float32Array }, m: number): number => Math.hypot(s.real[m]!, s.imag[m]!);

  it('put each exhaust branch on its own firing rate, with the in-between orders as the cylinders differ', () => {
    for (const id of VOICE_IDS) {
      const voice = VOICES[id];
      const perBranch = voice.cylinders / 2;
      for (const bank of [0, 1]) {
        const s = branchSpectrum(voice, bank, 77);
        expect(s.real.length).toBe(s.imag.length);
        expect(s.real[0]).toBe(0);
        expect(s.real.every((v) => Number.isFinite(v))).toBe(true);
        // the branch's own firing rate (cylinders / 2 per cycle) is its strongest line
        const own = magnitude(s, perBranch);
        for (let m = 1; m < perBranch; m++) expect(magnitude(s, m)).toBeLessThan(own);
        // the orders in between are there too, well below it: unequal cylinders, not a perfect train
        let between = 0;
        for (let m = 1; m < perBranch; m++) between = Math.max(between, magnitude(s, m));
        expect(between).toBeGreaterThan(own * 0.005);
        expect(between).toBeLessThan(own * 0.5);
      }
      // the two branches fire half a branch period apart: at the branch rate they are in antiphase,
      // at the engine's firing rate in phase
      const a = branchSpectrum(voice, 0, 77);
      const b = branchSpectrum(voice, 1, 77);
      const dot = (m: number): number => (a.real[m]! * b.real[m]! + a.imag[m]! * b.imag[m]!) / (magnitude(a, m) * magnitude(b, m));
      expect(dot(perBranch)).toBeLessThan(-0.8);
      expect(dot(voice.cylinders)).toBeGreaterThan(0.7);
    }
  });

  it('is the same wave for the same seed', () => {
    const a = branchSpectrum(I6_TURBO, 0, 5);
    const b = branchSpectrum(I6_TURBO, 0, 5);
    const c = branchSpectrum(I6_TURBO, 0, 6);
    expect(Array.from(a.real.subarray(0, 40))).toEqual(Array.from(b.real.subarray(0, 40)));
    expect(Array.from(a.real.subarray(0, 40))).not.toEqual(Array.from(c.real.subarray(0, 40)));
    expect(branchSpectrum(I6_TURBO, 0, 5, 64).real.length).toBe(65);
  });
});
