import { describe, expect, it, vi } from 'vitest';
import { SPEED_OF_SOUND } from '../../src/audio/config';
import { I6_TURBO, V12_NA, VOICES } from '../../src/audio/engine/voices';
import { firingHz } from '../../src/audio/mapping';
import {
  Fft,
  Stft,
  averageSpectrum,
  countAtOrAbove,
  integratedLufs,
  mean,
  peakAbs,
  peakNear,
  pearson,
  rms,
  sideToMidDb,
  spectralCentroidHz,
  spectralTrack,
  stereoCorrelation,
  summariseLevels,
  toDb,
  truePeak,
} from '../../src/audio/tools/analysis';
import { CRUISE_CYCLE, CYCLES, DEMO_CAR, DEMO_CARS, DRIVE_CYCLE, EVENTS_CYCLE, PASSBY_CYCLE, cycleDistanceAt, cycleEventsBetween, cycleFrameAt, demoCarFor, demoRpmFor, demoTorque, simulateDriveCycle } from '../../src/audio/tools/drive-cycle';
import { analyseRender, audibleRpm, mono } from '../../src/audio/tools/report';
import { sidebands } from '../../src/audio/tools/sidebands';
import { timbreScore } from '../../src/audio/tools/timbre';
import { drawText, renderSpectrogram, renderSpectrumPlot, renderWaveform, textWidth } from '../../src/audio/tools/spectrogram';
import { bytesToBase64, decodeWav16, encodeWav16 } from '../../src/audio/tools/wav';

// these tests synthesise seconds of audio: allow for a busy machine
vi.setConfig({ testTimeout: 120_000 });

const FS = 44100;
const sine = (hz: number, seconds: number, amplitude = 1, phase = 0, fs = FS): Float32Array => {
  const out = new Float32Array(Math.round(seconds * fs));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin(phase + (2 * Math.PI * hz * i) / fs);
  return out;
};

describe('levels', () => {
  it('measures peak, RMS, mean and clipping counts', () => {
    const x = sine(1000, 0.5, 0.5);
    expect(peakAbs(x)).toBeCloseTo(0.5, 3);
    expect(rms(x)).toBeCloseTo(0.5 / Math.SQRT2, 3);
    expect(toDb(rms(x))).toBeCloseTo(-9.03, 1);
    expect(Math.abs(mean(x))).toBeLessThan(1e-3);
    expect(countAtOrAbove(x, 0.999)).toBe(0);
    expect(countAtOrAbove(new Float32Array([0, 1, -1, 0.5]), 0.999)).toBe(2);
    expect(rms(new Float32Array(0))).toBe(0);
    expect(Number.isFinite(toDb(0))).toBe(true);
  });

  it('finds the inter-sample peak a sample meter misses', () => {
    // a sine at a quarter of the sample rate, sampled 45 degrees off its crests
    const x = sine(FS / 4, 0.1, 1, Math.PI / 4);
    expect(peakAbs(x)).toBeCloseTo(Math.SQRT1_2, 3);
    expect(truePeak(x)).toBeGreaterThan(0.97);
    expect(truePeak(x)).toBeLessThan(1.05);
    // and never reports less than the sample peak
    const y = sine(440, 0.1, 0.8);
    expect(truePeak(y)).toBeGreaterThanOrEqual(peakAbs(y));
    expect(truePeak(y)).toBeLessThan(0.82);
  });

  it('measures integrated loudness to BS.1770 reference values', () => {
    const tone = sine(997, 3, 1, 0, 48000);
    // a full-scale 997 Hz sine: -3.01 LUFS in one channel, 0 LUFS in two
    expect(integratedLufs([tone], 48000)).toBeCloseTo(-3.01, 1);
    expect(integratedLufs([tone, tone], 48000)).toBeCloseTo(0, 1);
    const quiet = sine(997, 3, 0.1, 0, 44100);
    expect(integratedLufs([quiet, quiet], 44100)).toBeCloseTo(-20, 1);
    expect(integratedLufs([new Float32Array(48000 * 2)], 48000)).toBe(-Infinity);
    expect(integratedLufs([], 48000)).toBe(-Infinity);
  });

  it('describes stereo width', () => {
    const a = sine(300, 0.5);
    const b = sine(300, 0.5, 1, Math.PI / 2);
    const inverted = a.map((v) => -v);
    expect(stereoCorrelation(a, a)).toBeCloseTo(1, 6);
    expect(stereoCorrelation(a, inverted)).toBeCloseTo(-1, 6);
    expect(Math.abs(stereoCorrelation(a, b))).toBeLessThan(0.02);
    expect(sideToMidDb(a, a)).toBeLessThan(-100);
    expect(sideToMidDb(a, b)).toBeCloseTo(0, 0);
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 12);
    expect(pearson([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 12);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBe(0);
  });

  it('summarises a stereo file', () => {
    const l = sine(440, 1, 0.5);
    const r = sine(440, 1, 0.25);
    const s = summariseLevels(l, r, FS);
    expect(s.samplePeak).toBeCloseTo(0.5, 3);
    expect(s.samplePeakDb).toBeCloseTo(-6.02, 1);
    expect(s.truePeakDb).toBeGreaterThanOrEqual(s.samplePeakDb - 1e-9);
    expect(s.clippedSamples).toBe(0);
    expect(s.crestDb).toBeGreaterThan(3);
    expect(s.correlation).toBeCloseTo(1, 6);
    expect(s.dcOffset).toBeLessThan(1e-3);
    expect(Number.isFinite(s.lufs)).toBe(true);
  });
});

describe('spectra', () => {
  it('FFT of a bin-centred sine puts all energy in that bin', () => {
    const n = 1024;
    const fft = new Fft(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 37 * i) / n);
    fft.forward(re, im);
    expect(Math.hypot(re[37]!, im[37]!)).toBeCloseTo(n / 2, 6);
    expect(Math.hypot(re[36]!, im[36]!)).toBeLessThan(1e-6);
    expect(Math.hypot(re[n - 37]!, im[n - 37]!)).toBeCloseTo(n / 2, 6);
    expect(() => new Fft(1000)).toThrow();
  });

  it('reads a full-scale sine as magnitude 1 and finds its frequency between bins', () => {
    const x = sine(1234.5, 1, 1);
    const stft = new Stft(4096);
    const mag = stft.magnitudes(x, 8000, new Float32Array(stft.bins));
    const peak = peakNear(mag, FS, 4096, 1230, 0.05);
    expect(peak.magnitude).toBeGreaterThan(0.85);
    expect(peak.magnitude).toBeLessThanOrEqual(1.01);
    expect(Math.abs(peak.hz - 1234.5)).toBeLessThan(1.5); // a tenth of a bin
    // out-of-range reads are zero-padded, not a crash
    expect(peakAbs(stft.magnitudes(x, x.length + 10, new Float32Array(stft.bins)))).toBe(0);
  });

  it('centroid sits on a pure tone and between two equal ones', () => {
    const stft = new Stft(4096);
    const one = stft.magnitudes(sine(2000, 0.5), 0, new Float32Array(stft.bins));
    expect(spectralCentroidHz(one, FS, 4096)).toBeCloseTo(2000, -1);
    const a = sine(1000, 0.5, 0.5);
    const b = sine(3000, 0.5, 0.5);
    const two = stft.magnitudes(a.map((v, i) => v + b[i]!), 0, new Float32Array(stft.bins));
    expect(spectralCentroidHz(two, FS, 4096)).toBeCloseTo(2000, -2);
    expect(spectralCentroidHz(new Float32Array(stft.bins), FS, 4096)).toBe(0);
  });

  it('tracks a rising tone over time', () => {
    const n = FS * 2;
    const x = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += (2 * Math.PI * (500 + (1500 * i) / n)) / FS;
      x[i] = 0.5 * Math.sin(phase);
    }
    const track = spectralTrack(x, FS);
    expect(track.time.length).toBe(track.centroidHz.length);
    expect(track.centroidHz[track.centroidHz.length - 1]!).toBeGreaterThan(track.centroidHz[0]! + 1000);
    expect(pearson(track.time, track.centroidHz)).toBeGreaterThan(0.99);
    expect(track.rmsDb[3]!).toBeCloseTo(-9.03, 0);
    const avg = averageSpectrum(x, 4096);
    expect(avg.length).toBe(2049);
    expect(peakAbs(avg)).toBeGreaterThan(0);
  });
});

describe('WAV files', () => {
  it('round-trips 16-bit stereo within one step', () => {
    const l = sine(440, 0.05, 0.7);
    const r = sine(660, 0.05, 0.3);
    const { bytes, clampedSamples } = encodeWav16([l, r], FS, false);
    expect(clampedSamples).toBe(0);
    expect(bytes.length).toBe(44 + l.length * 4);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('RIFF');
    const decoded = decodeWav16(bytes);
    expect(decoded.sampleRate).toBe(FS);
    expect(decoded.channels.length).toBe(2);
    for (let i = 0; i < l.length; i += 37) {
      expect(Math.abs(decoded.channels[0]![i]! - l[i]!)).toBeLessThan(1 / 16000);
      expect(Math.abs(decoded.channels[1]![i]! - r[i]!)).toBeLessThan(1 / 16000);
    }
  });

  it('dithers by at most one step and clamps instead of wrapping', () => {
    const silence = new Float32Array(2000);
    const dithered = decodeWav16(encodeWav16([silence], FS).bytes).channels[0]!;
    expect(peakAbs(dithered)).toBeLessThanOrEqual(1 / 32768 + 1e-9);
    const hot = new Float32Array([0, 1.5, -1.5, 0.5]);
    const { bytes, clampedSamples } = encodeWav16([hot], FS, false);
    expect(clampedSamples).toBe(2);
    const back = decodeWav16(bytes).channels[0]!;
    expect(back[1]).toBeCloseTo(1, 3);
    expect(back[2]).toBeCloseTo(-1, 3);
    expect(() => decodeWav16(new Uint8Array(64))).toThrow();
  });

  it('an 11 s stereo preview at 44.1 kHz fits under 2 MB', () => {
    const bytes = 44 + 11 * 44100 * 2 * 2;
    expect(bytes).toBeLessThan(2_000_000);
    expect(bytesToBase64(new Uint8Array([77, 97, 110]))).toBe('TWFu');
  });
});

describe('drive cycles', () => {
  it('the stand-in cars have sane torque curves and gearing', () => {
    // the six mirrors the player's car: its rev range, eight gears, a flat 650 Nm
    expect(DEMO_CAR).toBe(DEMO_CARS['i6-turbo']);
    expect(demoCarFor(undefined)).toBe(DEMO_CAR);
    expect(demoCarFor('v12-na')).toBe(DEMO_CARS['v12-na']);
    expect([DEMO_CAR.idleRpm, DEMO_CAR.redlineRpm]).toEqual([I6_TURBO.idleRpm, I6_TURBO.redlineRpm]);
    expect(DEMO_CAR.ratios.length).toBe(8);
    expect(demoTorque(4000)).toBeCloseTo(650, 6);
    expect(demoTorque(-5)).toBe(240);
    expect(demoTorque(20000)).toBe(0);
    expect(demoTorque(7500, DEMO_CARS['v12-na'])).toBeCloseTo(850, 6);
    expect(demoRpmFor(0, 10)).toBe(0);
    expect(demoRpmFor(-10, 5)).toBeCloseTo(demoRpmFor(10, 5), 9);
    // first gear reaches the full-throttle shift point at roughly 55 km/h (the six) and 90 km/h (the twelve)
    const firstGearKmh = (car: typeof DEMO_CAR): number => ((car.upshiftRpmFull * 2 * Math.PI * car.wheelRadius) / (60 * car.ratios[0]!)) * 3.6;
    expect(firstGearKmh(DEMO_CAR)).toBeGreaterThan(50);
    expect(firstGearKmh(DEMO_CAR)).toBeLessThan(65);
    expect(firstGearKmh(DEMO_CARS['v12-na'])).toBeGreaterThan(80);
    expect(firstGearKmh(DEMO_CARS['v12-na'])).toBeLessThan(100);
    for (const car of Object.values(DEMO_CARS)) {
      expect(car.upshiftRpmFull).toBeLessThan(car.redlineRpm);
      expect(car.downshiftRpm).toBeGreaterThan(car.idleRpm);
      for (let g = 1; g < car.ratios.length; g++) expect(car.ratios[g]!).toBeLessThan(car.ratios[g - 1]!);
    }
  });

  it('the drive cycle launches, shifts up under power and lifts off', () => {
    for (const voice of ['i6-turbo', 'v12-na'] as const) {
      const car = DEMO_CARS[voice];
      const cycle = simulateDriveCycle({ ...DRIVE_CYCLE, voice });
      expect(cycle.car).toBe(car);
      expect(cycle.frames.length).toBe(Math.round(DRIVE_CYCLE.duration / cycle.dt) + 1);
      for (const f of cycle.frames) {
        expect(f.rpm01 >= 0 && f.rpm01 <= 1).toBe(true);
        expect(f.speedMps).toBeGreaterThanOrEqual(0);
        expect(f.gear >= 1 && f.gear <= car.ratios.length).toBe(true);
        expect(f.throttle >= 0 && f.throttle <= 1).toBe(true);
        expect(f.slip01 >= 0 && f.slip01 <= 1).toBe(true);
        expect(f.rpm).toBeGreaterThanOrEqual(car.idleRpm);
        expect(f.rpm).toBeLessThanOrEqual(car.redlineRpm);
      }
      // idle first, then a launch
      expect(cycleFrameAt(cycle, 0.5).rpm).toBe(car.idleRpm);
      expect(cycleFrameAt(cycle, 0.5).speedMps).toBe(0);
      expect(cycleFrameAt(cycle, 3).speedMps).toBeGreaterThan(8);
      // the first shift is a full-throttle upshift near the redline
      const first = cycle.shifts[0]!;
      expect(first.from).toBe(1);
      expect(first.to).toBe(2);
      expect(first.t).toBeGreaterThan(2.5);
      expect(first.t).toBeLessThan(5);
      expect(cycleFrameAt(cycle, first.t - 0.02).rpm).toBeGreaterThan(car.upshiftRpmFull - 200);
      // engine speed drops by the ratio step across the shift
      expect(cycleFrameAt(cycle, first.t + 0.02).rpm / cycleFrameAt(cycle, first.t - 0.02).rpm).toBeCloseTo(car.ratios[1]! / car.ratios[0]!, 1);
      // lift-off (the box holds its gear on the overrun), braking with tyre slip, then a kick-down
      expect(cycleFrameAt(cycle, 7).throttle).toBe(0);
      expect(cycleFrameAt(cycle, 7).gear).toBe(cycleFrameAt(cycle, 6.3).gear);
      expect(cycleFrameAt(cycle, 8.1).slip01).toBeGreaterThan(0.4);
      expect(cycleFrameAt(cycle, 8.1).speedMps).toBeLessThan(cycleFrameAt(cycle, 7.4).speedMps);
      expect(cycle.shifts.some((s) => s.t > 9.8 && s.to < s.from)).toBe(true);
      // deterministic
      expect(simulateDriveCycle({ ...DRIVE_CYCLE, voice }).frames[1500]).toEqual(cycle.frames[1500]);
      expect(cycleFrameAt(cycle, -1)).toBe(cycle.frames[0]);
      expect(cycleFrameAt(cycle, 999)).toBe(cycle.frames[cycle.frames.length - 1]);
    }
    // the six shifts twice on the way up in the time the twelve shifts once: shorter gears, lower revs
    const six = simulateDriveCycle(DRIVE_CYCLE);
    expect(six.shifts.filter((s) => s.t < 6 && s.to > s.from).length).toBeGreaterThanOrEqual(2);
    expect(six.car.voice).toBe('i6-turbo');
  });

  it('the cruise cycle is a calm drive: part throttle, low revs, 60 to 90 km/h', () => {
    const cycle = simulateDriveCycle(CRUISE_CYCLE);
    for (const f of cycle.frames) {
      expect(f.throttle).toBeLessThan(0.5);
      expect(f.speedMps * 3.6).toBeGreaterThan(50);
      expect(f.speedMps * 3.6).toBeLessThan(95);
      expect(f.rpm).toBeLessThan(4200);
      expect(f.slip01).toBe(0);
    }
    // it accelerates gently through an upshift, then eases off
    expect(cycleFrameAt(cycle, 5).speedMps).toBeGreaterThan(cycleFrameAt(cycle, 2).speedMps + 2);
    expect(cycle.shifts.some((s) => s.to > s.from)).toBe(true);
    expect(cycleFrameAt(cycle, 8).throttle).toBe(0);
    expect(cycleFrameAt(cycle, 9).brake).toBeGreaterThan(0);
  });

  it('the pass-by cycle brings the car past the camera twice with the right closing speed', () => {
    const cycle = simulateDriveCycle(PASSBY_CYCLE);
    for (const pass of PASSBY_CYCLE.passes!) {
      const at = cycleFrameAt(cycle, pass.t);
      expect(at.distanceM).toBeCloseTo(pass.lateralM, 1);
      expect(Math.abs(at.closingSpeedMps)).toBeLessThan(2);
      const before = cycleFrameAt(cycle, pass.t - 1);
      const after = cycleFrameAt(cycle, pass.t + 1);
      expect(before.distanceM).toBeGreaterThan(20);
      // well before the pass it closes at nearly its road speed, afterwards it recedes
      expect(before.closingSpeedMps).toBeGreaterThan(0.95 * before.speedMps);
      expect(after.closingSpeedMps).toBeLessThan(-0.95 * after.speedMps);
      expect(before.cameraMode).toBe('roadside');
    }
    // closing speed is minus the rate of change of distance
    const t = 2;
    const numeric = -(cycleFrameAt(cycle, t + 0.05).distanceM - cycleFrameAt(cycle, t - 0.05).distanceM) / 0.1;
    expect(cycleFrameAt(cycle, t).closingSpeedMps).toBeCloseTo(numeric, 0);
    // the camera cut between the passes is a jump in distance
    const second = PASSBY_CYCLE.passes![1]!;
    expect(Math.abs(cycleFrameAt(cycle, second.from + 0.01).distanceM - cycleFrameAt(cycle, second.from - 0.01).distanceM)).toBeGreaterThan(20);
    expect(SPEED_OF_SOUND).toBe(343);
  });

  it('gives the distance between simulation steps by interpolation, but never across a cut', () => {
    const cycle = simulateDriveCycle(PASSBY_CYCLE);
    const t = 2 + cycle.dt * 0.4;
    const a = cycleFrameAt(cycle, 2).distanceM;
    const b = cycleFrameAt(cycle, 2 + cycle.dt).distanceM;
    expect(cycleDistanceAt(cycle, t)).toBeCloseTo(a + (b - a) * 0.4, 6);
    expect(cycleDistanceAt(cycle, 2)).toBeCloseTo(a, 9);
    // across the camera cut it is one side or the other, not a point in between
    const cut = PASSBY_CYCLE.passes![1]!.from;
    const before = cycleFrameAt(cycle, cut - cycle.dt).distanceM;
    const after = cycleFrameAt(cycle, cut + cycle.dt).distanceM;
    for (const x of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const d = cycleDistanceAt(cycle, cut - cycle.dt + x * 2 * cycle.dt);
      expect(Math.min(Math.abs(d - before), Math.abs(d - after))).toBeLessThan(0.5);
    }
    expect(cycleDistanceAt(cycle, -5)).toBe(cycle.frames[0]!.distanceM);
    expect(cycleDistanceAt(cycle, 1e6)).toBe(cycle.frames[cycle.frames.length - 1]!.distanceM);
  });

  it('the events cycle changes surface and lists its events in order', () => {
    const cycle = simulateDriveCycle(EVENTS_CYCLE);
    expect(cycleFrameAt(cycle, 5).surface).toBe('leaves');
    expect(cycleFrameAt(cycle, 6).surface).toBe('asphalt');
    const events = cycleEventsBetween(cycle, -1, EVENTS_CYCLE.duration);
    expect(events.filter((e) => e.type === 'impact').length).toBe(3);
    expect(events.filter((e) => e.type === 'ui').length).toBe(3);
    for (let i = 1; i < events.length; i++) expect(events[i]!.t).toBeGreaterThanOrEqual(events[i - 1]!.t);
    expect(cycleEventsBetween(cycle, 0.9, 0.9)).toEqual([]);
    expect(cycleEventsBetween(cycle, 0.8, 0.9).length).toBe(1);
    expect(Object.keys(CYCLES).sort()).toEqual(['cruise', 'drive', 'events', 'passby']);
    for (const def of Object.values(CYCLES)) expect(def.duration).toBe(11);
  });
});

describe('render report', () => {
  it('follows the audio-side slew when predicting the audible engine speed', () => {
    for (const voice of ['i6-turbo', 'v12-na'] as const) {
      const cycle = simulateDriveCycle({ ...DRIVE_CYCLE, voice });
      const track = audibleRpm(cycle, FS, FS * 11);
      expect(track.rpm[0]).toBeCloseTo(cycle.car.idleRpm, 0);
      // never jumps more than the slew allows in one block
      const dt = 128 / FS;
      const limit = Math.max(VOICES[voice].inertia.slewDownRpmPerS, VOICES[voice].inertia.slewUpRpmPerS) * dt;
      for (let i = 1; i < track.rpm.length; i++) expect(Math.abs(track.rpm[i]! - track.rpm[i - 1]!)).toBeLessThanOrEqual(limit + 1e-3);
      // between gear changes it trails the game's value by the smoothing lag and no more
      const at = Math.round(2.6 / dt);
      const game = cycleFrameAt(cycle, 2.6).rpm;
      expect(track.rpm[at]!).toBeLessThanOrEqual(game);
      expect(game - track.rpm[at]!).toBeLessThan(250);
    }
  });

  it('scores a synthetic tone that follows the firing frequency as tracked', () => {
    const cycle = simulateDriveCycle({ ...DRIVE_CYCLE, voice: 'v12-na' });
    const n = FS * 11;
    const track = audibleRpm(cycle, FS, n);
    const left = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const rpm = track.rpm[Math.min(track.rpm.length - 1, Math.floor(i / 128))]!;
      phase += (2 * Math.PI * firingHz(rpm, V12_NA.cylinders)) / FS;
      // louder on the throttle, with a harmonic that makes the tone brighter as revs rise
      const throttle = cycleFrameAt(cycle, i / FS).throttle;
      left[i] = (0.05 + 0.3 * throttle) * (Math.sin(phase) + (rpm / 30000) * Math.sin(3 * phase));
    }
    const report = analyseRender('synthetic', left, left, FS, cycle);
    expect(report.seconds).toBe(11);
    expect(report.tracking.frames).toBeGreaterThan(50);
    expect(report.tracking.tracked / report.tracking.frames).toBeGreaterThan(0.9);
    expect(report.tracking.medianErrorPercent).toBeLessThan(1);
    expect(report.centroidVsRpm).toBeGreaterThan(0.9);
    expect(report.levelVsThrottle).toBeGreaterThan(0.8);
    expect(report.levels.clippedSamples).toBe(0);
    expect(report.time.length).toBe(report.centroidHz.length);
    expect(report.doppler).toBeUndefined();
    // the tone lives between 250 Hz and 2.5 kHz for almost all of the cycle
    expect(report.bandsDb.mid).toBeGreaterThan(-1.5);
    expect(report.bandsDb.low).toBeLessThan(-6);
    expect(report.bandsDb.high).toBeLessThan(-6);
    expect(mono(left, left)[1000]).toBeCloseTo(left[1000]!, 9);
  });

  it('accepts a harmonic of the firing frequency where the fundamental is too low to stand clear', () => {
    // a six at a low cruise: the note is carried by the second and third harmonics
    const cycle = simulateDriveCycle(CRUISE_CYCLE);
    const n = FS * 11;
    const track = audibleRpm(cycle, FS, n);
    const x = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += (2 * Math.PI * firingHz(track.rpm[Math.min(track.rpm.length - 1, Math.floor(i / 128))]!, I6_TURBO.cylinders)) / FS;
      x[i] = 0.2 * Math.sin(2 * phase) + 0.1 * Math.sin(3 * phase);
    }
    const report = analyseRender('harmonics', x, x, FS, cycle);
    expect(report.tracking.frames).toBeGreaterThan(20);
    expect(report.tracking.tracked / report.tracking.frames).toBeGreaterThan(0.9);
    expect(report.tracking.medianErrorPercent).toBeLessThan(1);
  });
});

describe('timbre score', () => {
  const FIRING = 100; // a six at 2000 rpm
  const harmonics = (amps: readonly number[], seconds = 4): Float32Array => {
    const x = new Float32Array(Math.round(seconds * FS));
    for (let i = 0; i < x.length; i++) {
      let v = 0;
      for (let h = 0; h < amps.length; h++) v += amps[h]! * Math.sin((2 * Math.PI * FIRING * (h + 1) * i) / FS + h);
      x[i] = v;
    }
    return x;
  };

  it('reads a pure tone as one line carrying everything', () => {
    const score = timbreScore(sine(FIRING, 4, 0.3), FS, 2000, 6);
    expect(score.strongestLineShare).toBeGreaterThan(0.98);
    expect(score.strongestOrder).toBe(3);
    expect(score.firingLineShare).toBeGreaterThan(0.98);
    expect(score.linesWithin20Db).toBe(1);
    expect(score.harmonicToNoiseDb).toBeGreaterThan(25);
    expect(score.envelopeFluctuation).toBeLessThan(0.05);
    expect(score.centroidHz).toBeGreaterThan(95);
    expect(score.centroidHz).toBeLessThan(105);
    expect(score.bands.sub).toBeGreaterThan(0.98);
    expect(score.rmsDb).toBeCloseTo(toDb(0.3 / Math.SQRT2), 0);
  });

  it('counts the lines of a harmonic stack and where its power sits', () => {
    // six harmonics, each 3 dB below the one before
    const amps = [0, 1, 2, 3, 4, 5].map((k) => 0.2 * Math.pow(10, (-3 * k) / 20));
    const score = timbreScore(harmonics(amps), FS, 2000, 6);
    const total = amps.reduce((a, b) => a + b * b, 0);
    expect(score.strongestLineShare).toBeCloseTo((amps[0]! * amps[0]!) / total, 1);
    expect(score.firingSeriesShare).toBeGreaterThan(0.97);
    expect(score.otherOrdersShare).toBeLessThan(0.02);
    expect(score.linesWithin20Db).toBe(6);
    expect(score.topLines[0]!.order).toBe(3);
    expect(score.topLines[1]!.order).toBe(6);
    expect(score.topLines[1]!.db).toBeCloseTo(-3, 0);
    // 100 Hz is below 150 Hz, 200 to 600 Hz is the next band
    expect(score.bands.sub).toBeCloseTo((amps[0]! * amps[0]!) / total, 1);
    expect(score.bands.sub + score.bands.low + score.bands.mid + score.bands.high).toBeCloseTo(1, 2);
  });

  it('tells the orders between the firing harmonics from the firing series, and tone from noise', () => {
    const x = new Float32Array(4 * FS);
    // firing frequency plus the 1.5th order at half its amplitude, plus white noise 14 dB under
    let seed = 12345;
    const noiseAmp = 0.2 * Math.SQRT1_2 * Math.sqrt(1.25) * Math.pow(10, -14 / 20) * Math.sqrt(3);
    for (let i = 0; i < x.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      x[i] = 0.2 * Math.sin((2 * Math.PI * 100 * i) / FS) + 0.1 * Math.sin((2 * Math.PI * 50 * i) / FS) + noiseAmp * seed * 4.656612873077393e-10;
    }
    const score = timbreScore(x, FS, 2000, 6);
    expect(score.firingSeriesShare).toBeGreaterThan(0.7);
    expect(score.otherOrdersShare).toBeGreaterThan(0.15);
    expect(score.otherOrdersShare).toBeLessThan(0.25);
    // noise over the whole band up to 22 kHz, of which the score looks at 30 Hz to 16 kHz
    expect(score.harmonicToNoiseDb).toBeGreaterThan(13.5);
    expect(score.harmonicToNoiseDb).toBeLessThan(17);
    expect(score.noiseShare).toBeGreaterThan(0.015);
    expect(score.noiseShare).toBeLessThan(0.05);
  });

  it('measures how much the level moves, and at the engine-cycle rate', () => {
    // a 400 Hz tone whose level swings 30 % once per engine cycle (16.7 Hz at 2000 rpm)
    const x = sine(400, 4, 0.3);
    const cycleHz = 2000 / 120;
    for (let i = 0; i < x.length; i++) x[i]! *= 1 + 0.3 * Math.sin((2 * Math.PI * cycleHz * i) / FS);
    const score = timbreScore(x, FS, 2000, 6);
    expect(score.cycleModulation).toBeGreaterThan(0.25);
    expect(score.cycleModulation).toBeLessThan(0.35);
    expect(score.envelopeFluctuation).toBeGreaterThan(0.15);
    // the same tone held steady has neither
    const steadyScore = timbreScore(sine(400, 4, 0.3), FS, 2000, 6);
    expect(steadyScore.cycleModulation).toBeLessThan(0.02);
    // silence does not divide by zero
    const silent = timbreScore(new Float32Array(FS), FS, 2000, 6);
    expect(Number.isFinite(silent.harmonicToNoiseDb)).toBe(true);
    expect(silent.envelopeFluctuation).toBe(0);
  });
});

describe('sidebands', () => {
  it('finds the sidebands a modulation leaves and reads a clean tone as clean', () => {
    const n = 3 * FS;
    const clean = sine(900, 3, 0.25);
    const reading = sidebands(clean, FS, 900, 60);
    expect(reading.carrierHz).toBeCloseTo(900, 0);
    expect(reading.sidebandDb).toBeLessThan(-80);
    // a steady tone strays by less than the analysis can resolve
    expect(reading.wobbleHz).toBeLessThan(reading.resolutionHz);

    // frequency modulation at 60 Hz with a 9 Hz swing: sidebands at about (9 / 60) / 2 = -22.5 dB
    const wobbly = new Float32Array(n);
    for (let i = 0; i < n; i++) wobbly[i] = 0.25 * Math.sin((2 * Math.PI * 900 * i) / FS + (9 / 60) * Math.sin((2 * Math.PI * 60 * i) / FS));
    const modulated = sidebands(wobbly, FS, 900, 60);
    expect(modulated.sidebandDb).toBeGreaterThan(-24);
    expect(modulated.sidebandDb).toBeLessThan(-21);
    expect(modulated.floorDb).toBeLessThan(modulated.sidebandDb - 20);

    // a slow wander of the pitch does not make sidebands at 60 Hz; it is read as wobble instead:
    // 6 Hz of swing is 4.2 Hz RMS
    const wandering = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += (2 * Math.PI * (900 + 6 * Math.sin((2 * Math.PI * 3 * i) / FS))) / FS;
      wandering[i] = 0.25 * Math.sin(phase);
    }
    const wide = sidebands(wandering, FS, 900, 60);
    expect(wide.wobbleHz).toBeGreaterThan(3.8);
    expect(wide.wobbleHz).toBeLessThan(4.7);
    expect(wide.sidebandDb).toBeLessThan(-60);
    // the carrier is found where it is, not where it was expected
    expect(sidebands(sine(912, 3, 0.25), FS, 900, 60, 30).carrierHz).toBeCloseTo(912, 0);
  });
});

describe('plots', () => {
  it('renders a spectrogram, a spectrum and a waveform as opaque RGBA images', () => {
    const x = sine(1000, 0.5, 0.5);
    const spectrogram = renderSpectrogram(x, FS, { width: 200, height: 100, title: 'TEST 1K', overlays: [{ time: [0, 0.25, 0.5], hz: [1000, 1000, 1000], color: [255, 255, 255] }] });
    expect(spectrogram.width).toBe(260);
    expect(spectrogram.height).toBe(134);
    expect(spectrogram.data.length).toBe(spectrogram.width * spectrogram.height * 4);
    for (let i = 3; i < spectrogram.data.length; i += 4 * 97) expect(spectrogram.data[i]).toBe(255);
    // the tone's row is brighter than a row two octaves up
    const rowOf = (hz: number): number => 16 + Math.round((1 - Math.log(hz / 40) / Math.log(16000 / 40)) * 100);
    const brightness = (row: number): number => {
      let sum = 0;
      for (let c = 80; c < 180; c++) sum += spectrogram.data[(row * spectrogram.width + 52 + c) * 4]!;
      return sum;
    };
    expect(brightness(rowOf(1000))).toBeGreaterThan(2 * brightness(rowOf(4000)));

    const stft = new Stft(4096);
    const mag = stft.magnitudes(x, 0, new Float32Array(stft.bins));
    const plot = renderSpectrumPlot(mag, FS, 4096, { width: 200, height: 100, markersHz: [1000] });
    expect(plot.data.length).toBe(plot.width * plot.height * 4);
    const wave = renderWaveform([x.subarray(0, 441), x.subarray(0, 441)], FS, { width: 200, height: 60 });
    expect(wave.height).toBe(16 + 120 + 18);
    expect(textWidth('ABC')).toBe(24);
    // drawing off the edge is clipped, not a crash
    drawText(wave, 'EDGE 123', wave.width - 5, wave.height - 3);
  });
});
