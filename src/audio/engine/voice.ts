/**
 * An engine voice as data.
 *
 * Everything that makes one engine sound different from another is in this record: how many
 * cylinders fire and into which exhaust branch, how unequal they are, how hard the exhaust pulse
 * is at each load, the pipes and resonances it passes through, whether a turbocharger sits in the
 * way, and how loud the result should be. The synthesis code (./dsp.ts for the AudioWorklet,
 * ./fallback.ts for the oscillator engine) reads a voice and contains no numbers of its own.
 *
 * A voice is designed over its own rev range (`idleRpm` .. `redlineRpm`). A car may run it over a
 * narrower range (its own idle and redline); timbre and the loudness tables are tied to absolute
 * engine speed, so they stay valid.
 *
 * The voices themselves are in ./voices.ts; their measured loudness tables are in ./calibration.ts.
 */

/** resonance: centre (Hz), Q, gain (linear, added to the direct signal) */
export type Formant = readonly [hz: number, q: number, gain: number];

export interface ExhaustSpec {
  /**
   * How much of its own branch each tailpipe keeps after the crossover (1 = two separate
   * exhausts, 0 = fully merged).
   */
  readonly bankSeparation: number;
  /** strength of each branch's pulses (branch 0, branch 1) */
  readonly bankGain: readonly [number, number];
  /**
   * Extra travel time of each branch to the point where they meet, seconds. Unequal paths put the
   * two branches' harmonics in and out of step across the spectrum: the growl of an engine with
   * unequal-length manifolds.
   */
  readonly bankDelayS: readonly [number, number];
  /** effective acoustic length of the two tailpipe runs, metres */
  readonly pipeLengthM: readonly [number, number];
  /** speed of sound in the exhaust gas, cold and hot, m/s */
  readonly soundSpeedCold: number;
  readonly soundSpeedHot: number;
  /** open-end reflection magnitude at light and full load */
  readonly reflectionLight: number;
  readonly reflectionFull: number;
  readonly loopLowpassHz: number;
  /**
   * Silencer: three all-pass stages per tailpipe (delays in seconds) that spread each pulse into a
   * short cluster without changing the spectrum. `gain` at idle and at full load: closed up and
   * round at idle, more direct when the engine is working. Give both tailpipes the same delays:
   * the two carry mostly the same sound, and different phase on each side would comb the sum.
   */
  readonly silencer: { readonly delaysS: readonly [readonly [number, number, number], readonly [number, number, number]]; readonly gainIdle: number; readonly gainLoad: number };
  /** three fixed resonances per tailpipe (collector, silencer shell, tip) */
  readonly formants: readonly [readonly [Formant, Formant, Formant], readonly [Formant, Formant, Formant]];
  /** pulse strength of each cylinder (index = cylinder), about 1 */
  readonly cylinderGain: readonly number[];
  /** runner travel time of each cylinder to its collector, seconds */
  readonly cylinderDelayS: readonly number[];
  /** random part added to both on top, per engine built (1 sigma, relative; seconds peak) */
  readonly cylinderGainSpread: number;
  readonly cylinderDelaySpreadS: number;
  /** how much larger the cylinder-to-cylinder differences are at idle than under load (0 = same) */
  readonly idleSpreadBoost: number;
  /** slow drift of each cylinder's strength (1 sigma, relative) and its time scale, seconds */
  readonly cylinderDrift: number;
  readonly cylinderDriftS: number;
  /** cycle-to-cycle variation of pulse strength (1 sigma) at light and full load */
  readonly cycleJitterLight: number;
  readonly cycleJitterFull: number;
  /** combustion phasing scatter in degrees of crank (1 sigma) at light and full load, capped in time */
  readonly phasingJitterLightDeg: number;
  readonly phasingJitterFullDeg: number;
  readonly phasingJitterMaxS: number;
  /** pumping pulse left when no fuel burns (overrun, ignition cut) */
  readonly pumpingLevel: number;
  /** radiation from the tailpipe: a small opening is a poor radiator of low frequencies */
  readonly highpassHz: number;
  /** corner of the pulse's 6 dB/octave tilt: (baseHz + hzPerRpm * rpm) * (loadFloor + loadGain * load) */
  readonly tilt: { readonly baseHz: number; readonly hzPerRpm: number; readonly loadFloor: number; readonly loadGain: number };
  /**
   * cut-off of the 12 dB/octave low-pass on the pulse:
   * baseHz + speedHz * speed + loadHz * load^loadExponent * (speedFloor + (1 - speedFloor) * speed)
   */
  readonly blowdown: { readonly baseHz: number; readonly speedHz: number; readonly loadHz: number; readonly loadExponent: number; readonly speedFloor: number; readonly qBase: number; readonly qLoad: number };
  /** gain into the saturation stage: base + load * loadGain * (1 - speedShare + speedShare * speed) */
  readonly drive: { readonly base: number; readonly loadGain: number; readonly speedShare: number };
  /** asymmetry of the saturation (even harmonics), per unit load */
  readonly bias: number;
  /** flow noise carried by each pulse: amount relative to the pulse at no load and per unit load, and its band */
  readonly rasp: { readonly base: number; readonly load: number; readonly lowHz: number; readonly highHz: number };
  /** steady turbulence in the pipe: level (linear, relative to a full-strength pulse) at no load and per unit of flow */
  readonly roar: { readonly base: number; readonly flow: number; readonly hz: number; readonly q: number };
  /** jet noise at the tailpipe at high flow: level at full flow, flow exponent, band centre */
  readonly jet: { readonly level: number; readonly exponent: number; readonly hz: number };
}

export interface IntakeSpec {
  /** fixed airbox and runner resonances */
  readonly formants: readonly [Formant, Formant, Formant];
  readonly highpassHz: number;
  /** induction level relative to the exhaust at full throttle, dB */
  readonly relativeDb: number;
  /** the pulse low-pass tracks this multiple of the firing frequency */
  readonly lowpassRatio: number;
  /** what still gets past a closed throttle plate (linear) */
  readonly closedLevel: number;
  /** air hiss at full flow (linear) */
  readonly hiss: number;
}

export interface TurboSpec {
  /** spool time constants, seconds: building boost at low and high revs, and coasting down */
  readonly spoolUpLowS: number;
  readonly spoolUpHighS: number;
  readonly spoolDownS: number;
  /** engine speed (0..1 of the voice's range) where boost starts and where it is complete */
  readonly boostFrom: number;
  readonly boostFull: number;
  /** share of full-load pulse strength that is there before any boost */
  readonly offBoostStrength: number;
  /** compressor whistle: frequency at rest and at full boost, level at full boost (dBFS before the mixer) */
  readonly whistleHz: readonly [number, number];
  readonly whistleDb: number;
  /** rush of air through compressor and pipework: band centre at rest and at full boost, level at full boost */
  readonly whooshHz: readonly [number, number];
  readonly whooshDb: number;
  /** diverter valve when the throttle shuts under boost: level at full boost, length, flutter rate */
  readonly blowOffDb: number;
  readonly blowOffS: number;
  readonly blowOffFlutterHz: number;
  /** boost needed for the valve to be heard at all */
  readonly blowOffThreshold: number;
}

export interface MechanicalSpec {
  /** gear or chain mesh orders of the crank */
  readonly whineOrders: readonly [number, number];
  /** whine level, dBFS: at idle, added at the redline, added at full load */
  readonly whineDb: readonly [number, number, number];
  readonly tickBandsHz: readonly [number, number];
  /** valve and injector tick level, dBFS: at idle and added at the redline */
  readonly tickDb: readonly [number, number];
  /** how unequal the ticks of the cylinders are (0 = identical) */
  readonly tickSpread: number;
}

export interface OverrunSpec {
  /** heat (0..1) charges under load and discharges on the overrun; crackle needs heat */
  readonly heatRiseS: number;
  readonly heatFallS: number;
  /** peak crackles per second at full heat and full `burble` */
  readonly crackleRate: number;
  /** late, soft burns per second on the overrun at full heat and full `burble` */
  readonly burbleRate: number;
  /** overrun sounds start this far above idle and are complete this far above it, rpm */
  readonly fromAboveIdleRpm: number;
  readonly fullAboveIdleRpm: number;
  /** loudness of a full-strength pop in its stem (linear) */
  readonly popLevel: number;
  /** length of the pop's pressure pulse and of its crack of noise, seconds */
  readonly popS: number;
  readonly crackS: number;
}

export interface ShiftSpec {
  /** ignition cut for an upshift under full load, seconds */
  readonly cutAttackS: number;
  readonly cutHoldS: number;
  readonly cutReleaseS: number;
  /** how hard the first cylinders bark when they relight after the cut (0 = a seamless hand-over) */
  readonly crack: number;
  /** rev-match blip for a downshift: length and pedal equivalent */
  readonly blipS: number;
  readonly blipLoad: number;
}

/**
 * Target loudness of the exhaust as it is heard (the two stems summed), RMS dBFS before the
 * master chain: baseDb + rpmDb * rpm01^rpmExponent + loadDb * load^loadExponent, where rpm01 is
 * the position in the car's own rev range.
 */
export interface LoudnessSpec {
  readonly baseDb: number;
  readonly rpmDb: number;
  readonly rpmExponent: number;
  readonly loadDb: number;
  readonly loadExponent: number;
}

export interface EngineVoice {
  readonly id: string;
  /** shown in the bench */
  readonly label: string;
  readonly cylinders: number;
  /**
   * Firing order as cylinder indices. Consecutive firings are 720 / cylinders degrees of crank
   * apart; which branch each cylinder feeds (`bankOf`) decides how evenly each branch fires.
   */
  readonly firingOrder: readonly number[];
  /** exhaust branch (0 or 1) of each cylinder */
  readonly bankOf: readonly (0 | 1)[];
  readonly aspiration: 'natural' | 'turbo';
  /** the rev range the voice is designed and measured over */
  readonly idleRpm: number;
  readonly redlineRpm: number;
  readonly idle: {
    /** fuelling the idle controller adds when the pedal is closed (fraction of full load) */
    readonly load: number;
    /** the controller fuels up to this far above idle; a closed pedal cuts fuel this far above idle */
    readonly fuelAboveIdleRpm: number;
    readonly cutAboveIdleRpm: number;
    /** slow hunting of the idle speed, rpm (peak) */
    readonly huntRpm: number;
  };
  /** audio-side engine inertia: how fast the audible rpm may follow the game's rpm */
  readonly inertia: { readonly slewUpRpmPerS: number; readonly slewDownRpmPerS: number; readonly smoothingS: number };
  /** rev limiter: above this rpm01 with the pedal down the ignition is cut in bursts */
  readonly limiter: { readonly rpm01: number; readonly hz: number };
  /** small, slow random movement of engine speed at all times (1 sigma, relative) and its time scale */
  readonly speedWander: number;
  readonly speedWanderS: number;
  /** slow random movement of the resonances and of the pulse hardness (1 sigma, relative) */
  readonly timbreWander: number;
  readonly exhaust: ExhaustSpec;
  readonly intake: IntakeSpec;
  readonly turbo: TurboSpec | null;
  readonly mechanical: MechanicalSpec;
  readonly overrun: OverrunSpec;
  readonly shift: ShiftSpec;
  readonly loudness: LoudnessSpec;
}

/**
 * Checks a voice record for the mistakes that would otherwise show up as silence or a crash on
 * the audio thread. Returns the problems found (empty when the voice is usable).
 */
export function validateVoice(voice: EngineVoice): string[] {
  const problems: string[] = [];
  const n = voice.cylinders;
  if (!Number.isInteger(n) || n < 1 || n > 16) problems.push(`cylinders must be an integer from 1 to 16, got ${n}`);
  if (voice.firingOrder.length !== n) problems.push(`firingOrder has ${voice.firingOrder.length} entries for ${n} cylinders`);
  if ([...voice.firingOrder].sort((a, b) => a - b).some((c, i) => c !== i)) problems.push('firingOrder must list every cylinder index exactly once');
  if (voice.bankOf.length !== n) problems.push(`bankOf has ${voice.bankOf.length} entries for ${n} cylinders`);
  if (voice.bankOf.some((b) => b !== 0 && b !== 1)) problems.push('bankOf entries must be 0 or 1');
  if (voice.exhaust.cylinderGain.length !== n) problems.push(`exhaust.cylinderGain has ${voice.exhaust.cylinderGain.length} entries for ${n} cylinders`);
  if (voice.exhaust.cylinderDelayS.length !== n) problems.push(`exhaust.cylinderDelayS has ${voice.exhaust.cylinderDelayS.length} entries for ${n} cylinders`);
  if (!(voice.redlineRpm > voice.idleRpm + 1000)) problems.push('redlineRpm must be more than 1000 rpm above idleRpm');
  if (!(voice.idleRpm >= 300)) problems.push('idleRpm must be at least 300');
  if ((voice.aspiration === 'turbo') !== (voice.turbo !== null)) problems.push('aspiration and turbo disagree');
  for (const side of voice.exhaust.formants) {
    for (const [hz, q, gain] of side) if (!(hz > 20 && q > 0.1 && gain >= 0)) problems.push(`bad exhaust formant ${hz}, ${q}, ${gain}`);
  }
  for (const [hz, q, gain] of voice.intake.formants) if (!(hz > 20 && q > 0.1 && gain >= 0)) problems.push(`bad intake formant ${hz}, ${q}, ${gain}`);
  for (const length of voice.exhaust.pipeLengthM) if (!(length > 0.1 && length < 6)) problems.push(`pipe length ${length} m is not plausible`);
  for (const r of [voice.exhaust.reflectionLight, voice.exhaust.reflectionFull]) if (!(r > 0 && r < 0.95)) problems.push(`reflection ${r} must be between 0 and 0.95`);
  return problems;
}
