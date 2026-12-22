/**
 * Loudness calibration of the engine voices.
 *
 * The synthesis is physical in spirit: pulse rate, pulse hardness and pipe resonances set the raw
 * level, which spans far more than a game mix can use. For each voice a table records the raw RMS
 * level of the exhaust as it is heard (the two tailpipe stems summed and halved) on a grid of
 * engine speed and combustion load; the engine divides it out and applies the voice's designed
 * loudness law instead, so loudness follows the law while timbre stays physical.
 *
 * The tables are indexed by absolute engine speed (rpm), not by a position in the rev range:
 * pipe resonances sit at fixed frequencies, so a car that runs a voice over a narrower rev range
 * still reads the right level.
 *
 * Regenerate after changing a voice:
 *   node dev/audio/lab.mjs calibrate --voice i6-turbo --write          (AudioWorklet model)
 *   node dev/audio/render.mjs --calibrate-fallback --voice i6-turbo --write   (oscillator engine)
 * (tests/unit/audio.engine-dsp.test.ts fails when a table is stale).
 */

export interface VoiceCalibration {
  /** engine speeds of the rows, rpm, ascending */
  readonly rpm: readonly number[];
  /** combustion loads of the columns, 0..1, ascending */
  readonly load: readonly number[];
  /** raw exhaust level of the AudioWorklet model, dB; rows follow `rpm`, columns follow `load` */
  readonly exhaustDb: readonly number[];
  /** raw intake level at full throttle, dB, along `rpm` */
  readonly intakeDb: readonly number[];
  /** the same two tables for the oscillator engine */
  readonly fallbackExhaustDb: readonly number[];
  readonly fallbackIntakeDb: readonly number[];
}

export const CAL_LOAD: readonly number[] = [0, 0.08, 0.2, 0.45, 0.7, 1];

// ---- i6-turbo -----------------------------------------------------------------------------------

export const I6_TURBO_RPM: readonly number[] = [550, 800, 1100, 1500, 2000, 2600, 3300, 4100, 5000, 6000, 7000, 7800];

// prettier-ignore
export const I6_TURBO_EXHAUST_DB: readonly number[] = [
  -56.77, -51.02, -45.36, -37.73, -32.57, -28.07,
  -56.1, -49.91, -44.1, -36.45, -31.34, -26.88,
  -55.14, -48.28, -42.28, -34.55, -29.44, -25.06,
  -53.72, -46.17, -40.04, -32.38, -27.37, -23.1,
  -52.56, -44.33, -37.86, -29.88, -24.72, -20.36,
  -51.65, -42.7, -35.72, -27.12, -21.62, -17.04,
  -51.88, -42.44, -35.05, -25.85, -19.88, -14.92,
  -50.06, -40.19, -32.76, -23.78, -18.12, -13.51,
  -48.57, -38.41, -30.91, -22.02, -16.57, -12.26,
  -49.54, -39.06, -31.2, -21.85, -16.17, -11.74,
  -50.33, -40.09, -32.28, -22.72, -16.56, -11.62,
  -49.45, -39.29, -31.66, -22.62, -16.99, -12.39,
];
// prettier-ignore
export const I6_TURBO_INTAKE_DB: readonly number[] = [-14.18, -12.59, -11.22, -9.9, -8.72, -7.56, -6.76, -6.63, -5.47, -4.07, -4.53, -5.51];
// prettier-ignore
export const I6_TURBO_FALLBACK_EXHAUST_DB: readonly number[] = [
  -31.58, -28.69, -25.25, -20.1, -16.58, -13.68,
  -29.63, -26.68, -23.16, -18, -14.56, -11.81,
  -27.76, -24.85, -21.3, -16.22, -12.88, -10.24,
  -26.82, -23.83, -20.3, -15.14, -11.87, -9.38,
  -24.83, -21.94, -18.49, -13.76, -10.78, -8.6,
  -24.49, -21.54, -18.07, -13.34, -10.45, -8.27,
  -23.89, -20.81, -17.33, -12.73, -9.87, -7.82,
  -23.34, -20.12, -16.57, -11.86, -8.95, -6.85,
  -23.18, -19.75, -16.02, -11.17, -8.28, -6.2,
  -23, -19.44, -15.58, -10.77, -7.9, -5.95,
  -23.86, -20.15, -16.13, -11.19, -8.31, -6.4,
  -24.4, -20.64, -16.57, -11.58, -8.67, -6.75,
];
// prettier-ignore
export const I6_TURBO_FALLBACK_INTAKE_DB: readonly number[] = [-11.07, -7.35, -3.64, -1.73, -1.57, -1.75, -1.65, -1.36, 0.08, 2.33, 1.42, 0.06];

// ---- v12-na -------------------------------------------------------------------------------------

export const V12_NA_RPM: readonly number[] = [700, 950, 1500, 2200, 3000, 3700, 4400, 5100, 5800, 6500, 7200, 8600, 10000, 11000, 12000];

// prettier-ignore
export const V12_NA_EXHAUST_DB: readonly number[] = [
  -55.05, -46.72, -41.55, -35.68, -31.91, -28.63,
  -54.53, -46.07, -40.91, -35.08, -31.32, -28.05,
  -53.47, -44.43, -39.13, -33.2, -29.44, -26.18,
  -54.01, -44.51, -38.9, -32.55, -28.47, -24.99,
  -53.07, -43.06, -37.48, -31.36, -27.5, -24.19,
  -52.01, -41.68, -36.06, -29.93, -26.05, -22.74,
  -52.4, -41.76, -35.9, -29.42, -25.37, -21.96,
  -53.47, -42.76, -36.85, -30.15, -25.72, -21.9,
  -51.05, -40.15, -34.49, -28.43, -24.66, -21.44,
  -50.05, -38.89, -33, -26.7, -22.91, -19.73,
  -51.75, -40.5, -34.41, -27.53, -23.12, -19.45,
  -51.95, -40.8, -34.88, -28.32, -24.01, -20.2,
  -52.92, -41.74, -35.43, -28.18, -23.57, -19.7,
  -52.02, -41.19, -35.25, -28.68, -24.04, -19.67,
  -51.37, -40.55, -34.62, -27.94, -23.67, -19.84,
];
// prettier-ignore
export const V12_NA_INTAKE_DB: readonly number[] = [-10.59, -9.36, -8, -6.58, -6.23, -4.52, -3.51, -4.75, -5.87, -6.24, -6.01, -4.38, -4.83, -5.77, -6.31];
// prettier-ignore
export const V12_NA_FALLBACK_EXHAUST_DB: readonly number[] = [
  -25.63, -24.7, -23.46, -21.34, -19.64, -17.99,
  -25.85, -24.92, -23.67, -21.48, -19.71, -17.97,
  -23.78, -22.88, -21.69, -19.55, -17.83, -16.17,
  -25.53, -24.53, -23.08, -20.7, -18.78, -16.94,
  -25.64, -24.63, -23.15, -20.69, -18.74, -16.93,
  -25.55, -24.46, -23.01, -20.55, -18.59, -16.76,
  -24.69, -23.64, -22.23, -19.85, -17.95, -16.16,
  -24.96, -23.9, -22.4, -19.96, -18.02, -16.21,
  -24.89, -23.78, -22.33, -19.88, -17.95, -16.15,
  -24.37, -23.23, -21.76, -19.31, -17.43, -15.65,
  -24.66, -23.5, -21.98, -19.4, -17.5, -15.7,
  -26.11, -24.88, -23.27, -20.52, -18.47, -16.51,
  -26.63, -25.34, -23.64, -20.77, -18.65, -16.64,
  -26.18, -24.9, -23.12, -20.22, -18.11, -16.17,
  -25.6, -24.32, -22.56, -19.68, -17.6, -15.71,
];
// prettier-ignore
export const V12_NA_FALLBACK_INTAKE_DB: readonly number[] = [-1.87, -1.83, -2.25, -2.05, -1.42, 0.81, 2.55, 0.64, -0.65, -0.97, -0.63, 1.76, 0.82, -0.64, -1.31];

// ---- lookup -------------------------------------------------------------------------------------

export const CALIBRATIONS: Readonly<Record<string, VoiceCalibration>> = {
  'i6-turbo': {
    rpm: I6_TURBO_RPM,
    load: CAL_LOAD,
    exhaustDb: I6_TURBO_EXHAUST_DB,
    intakeDb: I6_TURBO_INTAKE_DB,
    fallbackExhaustDb: I6_TURBO_FALLBACK_EXHAUST_DB,
    fallbackIntakeDb: I6_TURBO_FALLBACK_INTAKE_DB,
  },
  'v12-na': {
    rpm: V12_NA_RPM,
    load: CAL_LOAD,
    exhaustDb: V12_NA_EXHAUST_DB,
    intakeDb: V12_NA_INTAKE_DB,
    fallbackExhaustDb: V12_NA_FALLBACK_EXHAUST_DB,
    fallbackIntakeDb: V12_NA_FALLBACK_INTAKE_DB,
  },
};

/** A table of zeros with the right shape, for a voice that has not been measured (raw levels pass through). */
export const UNCALIBRATED: VoiceCalibration = {
  rpm: [500, 20000],
  load: [0, 1],
  exhaustDb: [0, 0, 0, 0],
  intakeDb: [0, 0],
  fallbackExhaustDb: [0, 0, 0, 0],
  fallbackIntakeDb: [0, 0],
};

export function calibrationFor(voiceId: string): VoiceCalibration {
  return CALIBRATIONS[voiceId] ?? UNCALIBRATED;
}

function bracket(axis: readonly number[], x: number): number {
  const last = axis.length - 1;
  if (x <= axis[0]!) return 0;
  if (x >= axis[last]!) return last - 1;
  let i = 0;
  while (i < last - 1 && x > axis[i + 1]!) i++;
  return i;
}

/**
 * Bilinear lookup in a (rows x columns) table. Outside the grid the nearest edge value is used.
 * Allocation-free: this runs on the audio thread once per block.
 */
export function lookup2d(rows: readonly number[], cols: readonly number[], table: readonly number[], row: number, col: number): number {
  const n = cols.length;
  const i = bracket(rows, row);
  const j = bracket(cols, col);
  const r0 = rows[i]!;
  const r1 = rows[i + 1]!;
  const c0 = cols[j]!;
  const c1 = cols[j + 1]!;
  const tr = Math.min(1, Math.max(0, (row - r0) / (r1 - r0)));
  const tc = Math.min(1, Math.max(0, (col - c0) / (c1 - c0)));
  const a = table[i * n + j]!;
  const b = table[i * n + j + 1]!;
  const c = table[(i + 1) * n + j]!;
  const d = table[(i + 1) * n + j + 1]!;
  return (a + (b - a) * tc) * (1 - tr) + (c + (d - c) * tc) * tr;
}

/** Linear lookup along one axis, clamped at the ends. */
export function lookup1d(axis: readonly number[], table: readonly number[], x: number): number {
  const i = bracket(axis, x);
  const x0 = axis[i]!;
  const x1 = axis[i + 1]!;
  const t = Math.min(1, Math.max(0, (x - x0) / (x1 - x0)));
  const a = table[i]!;
  return a + (table[i + 1]! - a) * t;
}

/** Raw exhaust level (dB) of a voice at an engine speed (rpm) and combustion load. */
export function rawExhaustDb(cal: VoiceCalibration, rpm: number, load: number, fallback = false): number {
  return lookup2d(cal.rpm, cal.load, fallback ? cal.fallbackExhaustDb : cal.exhaustDb, rpm, load);
}

/** Raw intake level (dB) of a voice at full throttle at an engine speed (rpm). */
export function rawIntakeDb(cal: VoiceCalibration, rpm: number, fallback = false): number {
  return lookup1d(cal.rpm, fallback ? cal.fallbackIntakeDb : cal.intakeDb, rpm);
}
