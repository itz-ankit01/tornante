/**
 * Turns a render into numbers: levels, loudness, spectral centroid over time against engine
 * speed, and how closely the strongest engine harmonic follows the firing frequency.
 * Development tooling.
 */
import { SPEED_OF_SOUND } from '../config';
import { VOICES } from '../engine/voices';
import { firingHz, rpmFrom01, slewVoiceRpm } from '../mapping';
import { type LevelSummary, Stft, averageSpectrum, pearson, peakNear, rms, spectralCentroidHz, summariseLevels, toDb } from './analysis';
import { type DriveCycle, cycleFrameAt } from './drive-cycle';

export interface RenderReport {
  name: string;
  seconds: number;
  sampleRate: number;
  levels: LevelSummary;
  /** short-term RMS (100 ms windows), dBFS: quietest, median, loudest */
  shortTermDb: { min: number; median: number; max: number };
  /** frame centre times, seconds (46 ms hop) */
  time: number[];
  centroidHz: number[];
  rmsDb: number[];
  /** audible engine speed at the frame centres, rpm */
  rpm: number[];
  throttle: number[];
  /** Pearson correlation between spectral centroid and engine speed while on the throttle (tyres gripping) */
  centroidVsRpm: number;
  /** correlation between level (dB) and throttle */
  levelVsThrottle: number;
  /** firing-frequency tracking while on the throttle: frames in which the firing frequency or one of its first harmonics stands clear */
  tracking: { frames: number; tracked: number; medianErrorPercent: number; p90ErrorPercent: number };
  /** share of the long-term power in three bands, dB relative to the total: below 250 Hz, 250 Hz to 2.5 kHz, above 2.5 kHz */
  bandsDb: { low: number; mid: number; high: number };
  /**
   * Roadside renders: median pitch ratio (heard / emitted) approaching, divided by the same
   * receding, and the value the closing speeds predict. Each frame is compared with the engine
   * speed the car had when the sound left it.
   */
  doppler?: { measuredRatio: number; expectedRatio: number; approachSpeedMps: number; recedeSpeedMps: number; approachFrames: number; recedeFrames: number };
}

export function mono(left: Float32Array, right: Float32Array): Float32Array {
  const out = new Float32Array(Math.min(left.length, right.length));
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * (left[i]! + right[i]!);
  return out;
}

/** The engine speed the audio is actually producing: the cycle's rpm run through the audio-side slew. */
export function audibleRpm(cycle: DriveCycle, sampleRate: number, length: number, blockSize = 128): { time: Float32Array; rpm: Float32Array } {
  const blocks = Math.ceil(length / blockSize);
  const time = new Float32Array(blocks);
  const rpm = new Float32Array(blocks);
  const dt = blockSize / sampleRate;
  const car = cycle.car;
  const voice = VOICES[car.voice];
  let current: number = car.idleRpm;
  for (let b = 0; b < blocks; b++) {
    const t = b * dt;
    current = slewVoiceRpm(voice, current, rpmFrom01(cycleFrameAt(cycle, t).rpm01, car.idleRpm, car.redlineRpm), dt);
    time[b] = t;
    rpm[b] = current;
  }
  return { time, rpm };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

export function analyseRender(name: string, left: Float32Array, right: Float32Array, sampleRate: number, cycle: DriveCycle): RenderReport {
  const m = mono(left, right);
  const fftSize = 4096;
  const hop = 2048;
  const stft = new Stft(fftSize);
  const mag = new Float32Array(stft.bins);
  // a longer window for low engine speeds, where the orders are only a few hertz apart
  const longSize = 16384;
  const longStft = new Stft(longSize);
  const longMag = new Float32Array(longStft.bins);
  const audible = audibleRpm(cycle, sampleRate, m.length);
  const cylinders = VOICES[cycle.car.voice].cylinders;
  const rpmAt = (t: number): number => audible.rpm[Math.min(audible.rpm.length - 1, Math.max(0, Math.round((t * sampleRate) / 128)))]!;

  const time: number[] = [];
  const centroidHz: number[] = [];
  const rmsDb: number[] = [];
  const rpm: number[] = [];
  const throttle: number[] = [];
  const errors: number[] = [];
  const onCentroid: number[] = [];
  const onRpm: number[] = [];
  let candidates = 0;
  const roadside = cycle.frames.some((f) => f.cameraMode === 'roadside');
  const approach: number[] = [];
  const recede: number[] = [];
  const approachSpeeds: number[] = [];
  const recedeSpeeds: number[] = [];

  for (let start = 0; start + fftSize <= m.length; start += hop) {
    const t = (start + fftSize / 2) / sampleRate;
    stft.magnitudes(m, start, mag);
    const frame = cycleFrameAt(cycle, t);
    const r = rpmAt(t);
    const centroid = spectralCentroidHz(mag, sampleRate, fftSize);
    time.push(Math.round(t * 1000) / 1000);
    centroidHz.push(Math.round(centroid));
    rmsDb.push(Math.round(toDb(rms(m, start, start + fftSize)) * 10) / 10);
    rpm.push(Math.round(r));
    throttle.push(Math.round(frame.throttle * 100) / 100);
    // steady enough for a 93 ms window: skip the frames around a gear change
    const steady = Math.abs(rpmAt(t + 0.05) - rpmAt(t - 0.05)) < 0.045 * r;
    if (frame.throttle > 0.25 && steady) {
      // (a sliding tyre is brighter than any engine: leave those frames out of the timbre figure)
      if (frame.slip01 < 0.05) {
        onCentroid.push(centroid);
        onRpm.push(r);
      }
      const expected = firingHz(r, cylinders);
      if (!roadside) {
        // Below 160 Hz the orders of the engine are closer together than the short window can
        // separate: use the long one there, provided the engine holds its speed for that long.
        const slow = expected < 160;
        if (slow && Math.abs(rpmAt(t + 0.19) - rpmAt(t - 0.19)) > 0.03 * r) continue;
        candidates++;
        const spectrum = slow ? longStft.magnitudes(m, start + fftSize / 2 - longSize / 2, longMag) : mag;
        const size = slow ? longSize : fftSize;
        // The firing frequency, or its second or third harmonic where that stands clearer (at low
        // revs the fundamental of a six sits at the bottom of the band and its harmonics carry the note).
        let best = -1;
        for (let h = 1; h <= 3; h++) {
          const peak = peakNear(spectrum, sampleRate, size, expected * h, (slow ? 0.03 : 0.06) / Math.sqrt(h));
          // a real harmonic stands clear of its surroundings
          const floor = peakNear(spectrum, sampleRate, size, expected * (h + 0.25), slow ? 0.01 : 0.03).magnitude;
          if (peak.magnitude > 2 * floor) {
            const error = (Math.abs(peak.hz - expected * h) / (expected * h)) * 100;
            if (best < 0 || error < best) best = error;
          }
        }
        if (best >= 0) errors.push(best);
      } else {
        // What arrives now left the car a moment ago: find that moment (sound takes d / c to
        // arrive) and compare with the engine speed and closing speed the car had then.
        let emitted = t;
        for (let k = 0; k < 3; k++) emitted = t - cycleFrameAt(cycle, emitted).distanceM / SPEED_OF_SOUND;
        const source = cycleFrameAt(cycle, emitted);
        // near enough to stand clear of the forest, far enough that the closing speed is steady
        if (emitted > 0 && source.throttle > 0.25 && source.distanceM > 20 && source.distanceM < 75 && Math.abs(source.closingSpeedMps) > 15) {
          const emittedHz = firingHz(rpmAt(emitted), cylinders);
          const shifted = emittedHz * (1 + source.closingSpeedMps / SPEED_OF_SOUND);
          const peak = peakNear(mag, sampleRate, fftSize, shifted, 0.08);
          const floor = peakNear(mag, sampleRate, fftSize, shifted * 1.25, 0.03).magnitude;
          // the line must be a real one, not a bump in the noise
          if (peak.magnitude > 2 * floor) {
            const ratio = peak.hz / emittedHz;
            if (source.closingSpeedMps > 0) {
              approach.push(ratio);
              approachSpeeds.push(source.closingSpeedMps);
            } else {
              recede.push(ratio);
              recedeSpeeds.push(-source.closingSpeedMps);
            }
          }
        }
      }
    }
  }

  const shortTerm: number[] = [];
  const window = Math.round(0.1 * sampleRate);
  for (let s = 0; s + window <= m.length; s += window) shortTerm.push(toDb(Math.sqrt((rms(left, s, s + window) ** 2 + rms(right, s, s + window) ** 2) / 2)));

  // long-term band balance
  const average = averageSpectrum(m, fftSize, hop);
  const binHz = sampleRate / fftSize;
  let low = 0;
  let mid = 0;
  let high = 0;
  for (let k = 1; k < average.length; k++) {
    const p = average[k]! * average[k]!;
    const hz = k * binHz;
    if (hz < 250) low += p;
    else if (hz < 2500) mid += p;
    else high += p;
  }
  const total = low + mid + high + 1e-30;
  const share = (p: number): number => Math.round(10 * Math.log10((p + 1e-30) / total) * 10) / 10;

  const report: RenderReport = {
    name,
    seconds: Math.round((m.length / sampleRate) * 1000) / 1000,
    sampleRate,
    levels: summariseLevels(left, right, sampleRate),
    shortTermDb: { min: Math.min(...shortTerm), median: median(shortTerm), max: Math.max(...shortTerm) },
    time,
    centroidHz,
    rmsDb,
    rpm,
    throttle,
    centroidVsRpm: pearson(onCentroid, onRpm),
    levelVsThrottle: pearson(rmsDb, throttle),
    tracking: { frames: candidates, tracked: errors.length, medianErrorPercent: median(errors), p90ErrorPercent: percentile(errors, 0.9) },
    bandsDb: { low: share(low), mid: share(mid), high: share(high) },
  };
  if (roadside && approach.length > 2 && recede.length > 2) {
    const va = median(approachSpeeds);
    const vr = median(recedeSpeeds);
    report.doppler = {
      measuredRatio: median(approach) / median(recede),
      // a propagation delay that shortens at v m/s raises pitch by (1 + v/c); lengthening lowers it by (1 - v/c)
      expectedRatio: (1 + va / SPEED_OF_SOUND) / (1 - vr / SPEED_OF_SOUND),
      approachSpeedMps: va,
      recedeSpeedMps: vr,
      approachFrames: approach.length,
      recedeFrames: recede.length,
    };
  }
  return report;
}
