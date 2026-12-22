/**
 * Tuning constants of the mixer and the master chain. SI units, frequencies in Hz, levels in dB
 * unless noted.
 *
 * What an engine sounds like is not here: each engine voice is a data record in
 * ./engine/voices.ts. Layer levels sit at the top of the layer files (./layers/*.ts).
 */

/**
 * Master chain (see master.ts). The `makeupTrimDb` values cancel the automatic makeup gain the
 * Web Audio compressor adds for these settings; they were measured, not guessed (docs/audio.md).
 */
export const MASTER = {
  /** bus compressor: only the loudest passages reach it, and gently */
  compressor: { thresholdDb: -14, kneeDb: 10, ratio: 2, attackS: 0.012, releaseS: 0.26, makeupTrimDb: -2.68 },
  /** peak limiter: idle unless something stacks up (a crash on top of a full-throttle engine) */
  limiter: { thresholdDb: -3, kneeDb: 0, ratio: 20, attackS: 0.0015, releaseS: 0.11, makeupTrimDb: -1.71 },
  /** soft clipper: linear below `kneeLin`, never above `ceilingLin` (-1.5 dBFS) */
  kneeLin: 0.62,
  ceilingLin: 0.84,
  /** fade-in after the first resume, seconds */
  fadeInS: 0.35,
  defaultVolume: 0.9,
} as const;

/** How long `update()` may be silent before the vehicle sounds fade out (paused, hidden tab). */
export const WATCHDOG = { rearmS: 0.2, holdS: 0.5, fadeS: 0.12 } as const;

/** `setPaused(true)`: time constant of the fade of the car's sounds (three of these is the fade), seconds. */
export const PAUSE_FADE_S = 0.02;

/** An explicit `gearShift()` and a `gear` change within this window count as one shift, seconds. */
export const SHIFT_DEDUPE_S = 0.2;

/**
 * A gearbox may report neutral (or anything that is not a forward gear) while it changes gear.
 * The shift is played when a forward gear comes back within this time of the last one, seconds.
 */
export const SHIFT_THROUGH_NEUTRAL_S = 0.6;

export const SPEED_OF_SOUND = 343;

/** Roadside camera: distance cues. */
export const DISTANCE = {
  /** distance at which the exterior mix is at reference level, metres */
  referenceM: 7,
  /** attenuation exponent (1 = inverse distance law; a little less keeps a far car audible) */
  exponent: 0.85,
  maxM: 260,
  /** a jump larger than this between two frames is a camera cut, not motion */
  cutM: 9,
} as const;

/**
 * Roadside camera: how the propagation delay (and with it the Doppler shift) is driven.
 * See ./doppler.ts.
 */
export const DOPPLER = {
  /** each frame's delay is scheduled this far ahead on the audio clock, seconds */
  leadS: 0.045,
  /** corner of the low-pass that rounds the frame-to-frame segments of the delay, Hz, and its Q in dB */
  smoothingHz: 11,
  smoothingQDb: -6.02,
  /** length of the crossfade between the two delay lines at a camera cut, seconds */
  cutFadeS: 0.03,
  /** time constant with which the audio clock is aligned to the frame clock, seconds */
  clockSmoothingS: 1.2,
  /** a disagreement between the two clocks larger than this is a pause, not jitter: re-align at once */
  clockResyncS: 0.12,
} as const;

/**
 * Mix of the engine stems for the two listening positions, dB. `exhaustWidth` is the gain of the
 * side signal (the difference of the two tailpipes) relative to their sum.
 */
export const ENGINE_MIX = {
  /** the two tailpipes are summed as 0.5 +- this: the nearer one is a little louder */
  nearPipeBias: 0.1,
  exterior: { exhaustDb: 0, intakeDb: -6, mechanicalDb: -4 },
  cockpit: { exhaustDb: -2, intakeDb: 2, mechanicalDb: 0, exhaustWidth: 0.25, boomHz: 135, boomDb: 4, intakeLowpassHz: 3000, shelfHz: 2600, shelfDb: -7 },
} as const;

export interface CameraMixPreset {
  /** exterior and cockpit bus levels (linear) */
  exterior: number;
  cockpit: number;
  /** wind heard by a camera travelling with the car, and the car's own air noise heard as it passes */
  windDirect: number;
  windPassBy: number;
  ambienceDb: number;
  ambienceLowpassHz: number;
  impactLowpassHz: number;
  /** share of the exterior bus sent to the forest reverb */
  reverbSend: number;
  /** stereo width of the exhaust outside the car: gain of the side signal, 0 = mono */
  exhaustWidth: number;
  /** apply distance attenuation, air absorption and propagation delay (Doppler) */
  distance: boolean;
}

export const CAMERA_MIX: Readonly<Record<'tpv' | 'fpv' | 'roadside', CameraMixPreset>> = {
  tpv: { exterior: 1, cockpit: 0, windDirect: 1, windPassBy: 0, ambienceDb: 0, ambienceLowpassHz: 18000, impactLowpassHz: 18000, reverbSend: 0.1, exhaustWidth: 0.55, distance: false },
  fpv: { exterior: 0, cockpit: 1, windDirect: 0, windPassBy: 0, ambienceDb: -7, ambienceLowpassHz: 3200, impactLowpassHz: 3200, reverbSend: 0.02, exhaustWidth: 0.55, distance: false },
  roadside: { exterior: 1, cockpit: 0, windDirect: 0, windPassBy: 0.5, ambienceDb: 1.5, ambienceLowpassHz: 18000, impactLowpassHz: 18000, reverbSend: 0.22, exhaustWidth: 0.35, distance: true },
};

/** The buses a player can balance (`AudioHandle.setVolume`). */
export const VOLUME_BUSES = ['engine', 'effects', 'ambience', 'ui'] as const;
