/**
 * The audio graph: layers, the cockpit / exterior / roadside mixes, and the master chain.
 *
 *   engine stems ──► exterior mix ─┐
 *   tyres (exterior) ──────────────┼─► two propagation delays ─► air low-pass ─► distance ─► [exterior]─┐
 *   car's own air noise ───────────┘   (roadside only: this is where Doppler comes from)                 │
 *   engine stems ──► cockpit mix (cabin low-pass, boom) ─┐                                               ├─► vehicle gate ─┐
 *   tyres (cabin), wind (cabin) ─────────────────────────┴─────────────────────────────────► [cockpit] ─┤                 │
 *   wind (travelling camera) ─────────────────────────────────────────────────────────────► [wind] ────┘                 │
 *   forest bed, birds ─► cabin low-pass ─► [ambience] ────────────────────────────────────────────────────────────────────┤
 *   impacts ─► cabin low-pass ────────────────────────────────────────────────────────────────────────────────────────────┤
 *   exterior, impacts, birds ─► forest reverb ────────────────────────────────────────────────────────────────────────────┤
 *                                                                                                                         ▼
 *                              UI ──────────────────────────────────────────────────────► (+) ◄── bus compressor ◄── world
 *                                                                                          ▼
 *                                                      limiter ─► soft clipper ─► master volume ─► output   (./master.ts)
 *
 * The vehicle gate is a dead-man's switch on the audio clock: every `update()` re-arms a fade-out
 * a little in the future, so if the game stops calling (tab hidden, crashed) the engine never
 * drones on, without any timer. `setPaused(true)` shuts the same gate at once. Ambience, impacts
 * and UI are not gated, so a title screen or a pause menu still has its forest and its clicks.
 *
 * Four buses can be balanced by the player (`setBusVolume`): engine, effects (tyres, wind,
 * impacts), ambience and UI.
 */
import type { CameraMode } from '../app/types';
import { CAMERA_MIX, type CameraMixPreset, DISTANCE, DOPPLER, ENGINE_MIX, MASTER, PAUSE_FADE_S, WATCHDOG } from './config';
import { DelayTracker, type DelayLinePort } from './doppler';
import { createMasterChain } from './master';
import type { EngineSource } from './engine/source';
import type { EngineVoice } from './engine/voice';
import { type Ambience, createAmbience } from './layers/ambience';
import type { SoundData } from './layers/data';
import { type Impacts, type UiSounds, createImpacts, createUiSounds } from './layers/oneshots';
import type { StereoBuffer } from './layers/synth';
import { type TyreLayer, createTyres } from './layers/tyres';
import { type WindLayer, createWind } from './layers/wind';
import {
  airAbsorptionHz,
  cabinCutoffHz,
  clamp01,
  combustionLoad,
  dbToGain,
  distanceGain,
  finiteOr,
  propagationDelayS,
  rpmFrom01,
  volumeToGain,
  windLevel,
} from './mapping';
import { ParamBank, Smooth, TAU_FAST, TAU_MEDIUM, TAU_QUICK, TAU_SLOW, biquad, chain, gainNode, lfoBuffer, monoBuffer, stereoBuffer } from './nodes';
import { Prng } from './prng';
import type { AmbienceId, AudioBus, FrameState, UiSound } from './types';

export interface AudioGraph {
  readonly context: BaseAudioContext;
  /** the last node before the destination (for meters and analysers) */
  readonly master: GainNode;
  attachEngine(engine: EngineSource, now: number): void;
  detachEngine(): void;
  /** which engine the car has: the mixer needs it to follow the engine's load */
  setEngine(voice: EngineVoice, idleRpm: number, redlineRpm: number): void;
  /**
   * One frame. `now` is the context's currentTime; `frameTime` is the same moment on a steadier
   * clock (see ./doppler.ts), used only where timing shapes the sound.
   */
  update(frame: FrameState, now: number, frameTime: number): void;
  shift(direction: 1 | -1, now: number): void;
  impact(strength01: number, now: number, pan: number): void;
  ui(sound: UiSound, now: number): void;
  setAmbience(id: AmbienceId, now: number): void;
  setMaster(volume01: number, muted: boolean, now: number, immediate?: boolean): void;
  setBusVolume(bus: AudioBus, volume01: number, now: number): void;
  /** shut (or release) the car's sounds; ambience, impacts and UI carry on */
  setPaused(paused: boolean, now: number): void;
  /** fade the whole mix in from silence (first start, or after a suspend) */
  fadeIn(volume01: number, muted: boolean, now: number): void;
  /** the looping noise and slow-random buffers, for the oscillator engine */
  readonly buffers: { noise: AudioBuffer; lfo: AudioBuffer };
  /** run the scheduler of the layers that keep time themselves (birdsong) */
  tick(now: number): void;
  /** false once the browser has refused to schedule birdsong (the rest of the forest still plays) */
  readonly birdsHealthy: boolean;
  dispose(): void;
}

export interface GraphOptions {
  voice: EngineVoice;
  idleRpm: number;
  redlineRpm: number;
  seed: number;
  ambience: AmbienceId;
  /** impulse response at the context's own sample rate */
  impulseResponse: StereoBuffer;
  /** development: hear one layer alone, and / or take the master dynamics out of the path */
  debug?: GraphDebug;
}

export type LayerName = 'engine' | 'tyres' | 'wind' | 'ambience' | 'impacts' | 'ui' | 'reverb';

export interface GraphDebug {
  /** hear one layer alone; 'tone' silences every layer and leaves only `testToneHz` */
  solo?: LayerName | 'tone';
  /** connect the mix straight to the output: no compressor, limiter, trim or clipper */
  bypassMaster?: boolean;
  /**
   * Put a steady sine of this frequency where the car is (on the exterior bus, ahead of the
   * propagation delay): a clean carrier for measuring what the roadside camera does to pitch.
   */
  testToneHz?: number;
}

/** which player-facing bus each layer belongs to */
const BUS_OF_LAYER: Readonly<Record<Exclude<LayerName, 'reverb'>, AudioBus>> = {
  engine: 'engine',
  tyres: 'effects',
  wind: 'effects',
  impacts: 'effects',
  ambience: 'ambience',
  ui: 'ui',
};

function cameraPreset(mode: CameraMode): CameraMixPreset {
  return CAMERA_MIX[mode] ?? CAMERA_MIX.tpv;
}

export function createGraph(ctx: BaseAudioContext, data: SoundData, options: GraphOptions): AudioGraph {
  const fsData = data.sampleRate;
  const noise = stereoBuffer(ctx, data.noise.left, data.noise.right, fsData);
  const lfoA = lfoBuffer(ctx, data.lfoA);
  const lfoB = lfoBuffer(ctx, data.lfoB);
  const leaves = stereoBuffer(ctx, data.leaves.left, data.leaves.right, data.textureRate);
  const gravel = stereoBuffer(ctx, data.gravel.left, data.gravel.right, data.textureRate);
  const prng = new Prng(options.seed ^ 0x2c1b3d);
  const stereoOf = (b: StereoBuffer): AudioBuffer => stereoBuffer(ctx, b.left, b.right, fsData);

  // every parameter that follows the car frame by frame lives in this bank
  const bank = new ParamBank();

  // ---- layers ----
  const tyres: TyreLayer = createTyres(ctx, { noise, lfo: lfoA, leaves, gravel }, bank);
  const wind: WindLayer = createWind(ctx, { noise, lfo: lfoB }, bank);
  const ambience: Ambience = createAmbience(ctx, { noise, lfoA, lfoB, leaves }, data.birds, prng);
  const impacts: Impacts = createImpacts(
    ctx,
    {
      thumps: data.thumps.map((b) => monoBuffer(ctx, b, fsData)),
      bodies: data.bodies.map(stereoOf),
      crunches: data.crunches.map(stereoOf),
      scrape: stereoOf(data.scrape),
      glass: stereoOf(data.glass),
      debris: stereoOf(data.debris),
    },
    prng,
  );
  const ui: UiSounds = createUiSounds(ctx, {
    click: monoBuffer(ctx, data.ui.click, fsData),
    confirm: monoBuffer(ctx, data.ui.confirm, fsData),
    back: monoBuffer(ctx, data.ui.back, fsData),
  });

  // One trim per layer: the bus volume the player set, and (in the bench) the solo switch.
  const solo = options.debug?.solo;
  const trims: { bus: AudioBus; audible: number; gain: AudioParam }[] = [];
  const trim = (layer: Exclude<LayerName, 'reverb'>): GainNode => {
    const audible = solo === undefined || solo === layer ? 1 : 0;
    const node = gainNode(ctx, audible);
    trims.push({ bus: BUS_OF_LAYER[layer], audible, gain: node.gain });
    return node;
  };
  const tyresExterior = chain(tyres.exterior, trim('tyres'));
  const tyresCabin = chain(tyres.cabin, trim('tyres'));
  const windExterior = chain(wind.exterior, trim('wind'));
  const windCabin = chain(wind.cabin, trim('wind'));
  const ambienceDry = chain(ambience.output, trim('ambience'));
  const ambienceWet = chain(ambience.reverbSend, trim('ambience'));
  const impactsOut = chain(impacts.output, trim('impacts'));
  const uiOut = chain(ui.output, trim('ui'));
  const engineTrim = trim('engine');
  const engineTrimCabin = trim('engine');

  // ---- engine inputs (the engine itself arrives later: the worklet loads asynchronously) ----
  const exhaustLIn = gainNode(ctx, 1);
  const exhaustRIn = gainNode(ctx, 1);
  const intakeIn = gainNode(ctx, 1);
  const mechanicalIn = gainNode(ctx, 1);
  const engineFade = gainNode(ctx, 0);
  const engineFadeCabin = gainNode(ctx, 0);

  // The two tailpipes as mid and side. Their sum (mid) is the engine's note; their difference
  // (side) holds what the two pipes do not share (each side's own share of the two exhaust
  // branches, its own pipe and its own noise) and, sent to the two channels in opposite polarity,
  // gives the image its width. The side is high-passed so bass stays mono. (The nearer tailpipe
  // is a little louder, so the two never quite merge into one.)
  const mid = gainNode(ctx, 1);
  chain(exhaustLIn, gainNode(ctx, 0.5 + ENGINE_MIX.nearPipeBias), mid);
  chain(exhaustRIn, gainNode(ctx, 0.5 - ENGINE_MIX.nearPipeBias), mid);
  const side = biquad(ctx, 'highpass', 260, 0.7);
  chain(exhaustLIn, gainNode(ctx, 0.5), side);
  chain(exhaustRIn, gainNode(ctx, -0.5), side);

  // exterior mix: exhaust wide, intake and mechanics in the centre
  const extMerge = ctx.createChannelMerger(2);
  const extSide = gainNode(ctx, 0);
  side.connect(extSide);
  extSide.connect(extMerge, 0, 0);
  chain(extSide, gainNode(ctx, -1)).connect(extMerge, 0, 1);
  const extCentre = gainNode(ctx, 1);
  mid.connect(extCentre);
  chain(intakeIn, gainNode(ctx, dbToGain(ENGINE_MIX.exterior.intakeDb)), extCentre);
  chain(mechanicalIn, gainNode(ctx, dbToGain(ENGINE_MIX.exterior.mechanicalDb)), extCentre);
  extCentre.connect(extMerge, 0, 0);
  extCentre.connect(extMerge, 0, 1);
  chain(extMerge, gainNode(ctx, dbToGain(ENGINE_MIX.exterior.exhaustDb)), engineFade, engineTrim);

  // cockpit mix: exhaust narrow and behind a bulkhead, intake and mechanics close
  const cab = ENGINE_MIX.cockpit;
  const cabMerge = ctx.createChannelMerger(2);
  const cabSide = gainNode(ctx, cab.exhaustWidth);
  side.connect(cabSide);
  cabSide.connect(cabMerge, 0, 0);
  chain(cabSide, gainNode(ctx, -1)).connect(cabMerge, 0, 1);
  mid.connect(cabMerge, 0, 0);
  mid.connect(cabMerge, 0, 1);
  const cabinLowpass = biquad(ctx, 'lowpass', 1400, 0.65);
  chain(cabMerge, cabinLowpass, biquad(ctx, 'lowshelf', cab.boomHz, 0.7, cab.boomDb), gainNode(ctx, dbToGain(cab.exhaustDb)), engineFadeCabin);
  const cabCentre = ctx.createChannelMerger(2);
  const cabIntake = chain(intakeIn, biquad(ctx, 'lowpass', cab.intakeLowpassHz, 0.6), gainNode(ctx, dbToGain(cab.intakeDb)));
  const cabMech = chain(mechanicalIn, gainNode(ctx, dbToGain(cab.mechanicalDb)));
  for (const node of [cabIntake, cabMech]) {
    node.connect(cabCentre, 0, 0);
    node.connect(cabCentre, 0, 1);
  }
  cabCentre.connect(engineFadeCabin);
  engineFadeCabin.connect(engineTrimCabin);

  // ---- exterior vehicle bus with distance cues ----
  const extVehicle = gainNode(ctx, 1);
  engineTrim.connect(extVehicle);
  tyresExterior.connect(extVehicle);
  const windPassBy = gainNode(ctx, 0);
  chain(windExterior, windPassBy, extVehicle);
  let testTone: OscillatorNode | null = null;
  if (options.debug?.testToneHz) {
    testTone = ctx.createOscillator();
    testTone.frequency.value = options.debug.testToneHz;
    chain(testTone, gainNode(ctx, 0.25), extVehicle);
    testTone.start();
  }
  // Two propagation delays (see ./doppler.ts). Each delay time is its base, which only ever
  // jumps while the line is silent, plus an offset that follows the car: a constant source whose
  // value is scheduled as straight lines from frame to frame, rounded off by a low-pass.
  const delayed = gainNode(ctx, 1);
  const linePorts: DelayLinePort[] = [];
  const offsetSources: ConstantSourceNode[] = [];
  for (let k = 0; k < 2; k++) {
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0;
    const level = gainNode(ctx, k === 0 ? 1 : 0);
    chain(extVehicle, delay, level, delayed);
    const offset = ctx.createConstantSource();
    offset.offset.value = 0;
    // (a low-pass's Q is in decibels in Web Audio: -6 dB is the critically damped one, no overshoot)
    chain(offset, biquad(ctx, 'lowpass', DOPPLER.smoothingHz, DOPPLER.smoothingQDb)).connect(delay.delayTime);
    offset.start();
    offsetSources.push(offset);
    linePorts.push({
      setBase: (seconds, when) => {
        delay.delayTime.setValueAtTime(seconds, when);
      },
      rampOffset: (seconds, when) => {
        offset.offset.linearRampToValueAtTime(seconds, when);
      },
      holdOffset: (seconds, when) => {
        offset.offset.setValueAtTime(seconds, when);
      },
      fade: (target, when, fadeS) => {
        level.gain.setTargetAtTime(target, when, fadeS / 3);
      },
    });
  }
  const tracker = new DelayTracker([linePorts[0]!, linePorts[1]!], { leadS: DOPPLER.leadS, cutFadeS: DOPPLER.cutFadeS });
  const airLowpass = biquad(ctx, 'lowpass', 18000, 0.5);
  const distance = gainNode(ctx, 1);
  const extOut = gainNode(ctx, 1);
  chain(delayed, airLowpass, distance, extOut);

  // ---- cockpit bus ----
  const cockpitOut = gainNode(ctx, 0);
  // trim, glass and carpet soak up the top end of everything heard inside
  const cabinShelf = biquad(ctx, 'highshelf', ENGINE_MIX.cockpit.shelfHz, 0.7, ENGINE_MIX.cockpit.shelfDb);
  engineTrimCabin.connect(cabinShelf);
  tyresCabin.connect(cabinShelf);
  windCabin.connect(cabinShelf);
  cabinShelf.connect(cockpitOut);

  const windOut = gainNode(ctx, 1);
  windExterior.connect(windOut);

  // ---- vehicle gate (dead-man's switch and pause) ----
  const vehicleGate = gainNode(ctx, 0);
  extOut.connect(vehicleGate);
  cockpitOut.connect(vehicleGate);
  windOut.connect(vehicleGate);

  // ---- world bus ----
  const world = gainNode(ctx, 1);
  vehicleGate.connect(world);
  const ambienceLowpass = biquad(ctx, 'lowpass', 18000, 0.5);
  const ambienceGain = gainNode(ctx, 1);
  chain(ambienceDry, ambienceLowpass, ambienceGain, world);
  // impacts are not behind the vehicle gate: a crash rings out even if the game pauses on it
  const impactLowpass = biquad(ctx, 'lowpass', 18000, 0.5);
  const impactGain = gainNode(ctx, 1);
  chain(impactsOut, impactLowpass, impactGain, world);

  // ---- forest reverb ----
  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = stereoBuffer(ctx, options.impulseResponse.left, options.impulseResponse.right, ctx.sampleRate);
  const reverbIn = gainNode(ctx, 1);
  chain(reverbIn, convolver, gainNode(ctx, solo === undefined || solo === 'reverb' ? 1 : 0), world);
  const vehicleSend = gainNode(ctx, 0.1);
  // the car's echo in the trees stops with the car
  const reverbGate = gainNode(ctx, 0);
  chain(extOut, vehicleSend, reverbGate, reverbIn);
  chain(impactGain, gainNode(ctx, 0.22), reverbIn);
  chain(ambienceWet, reverbIn);

  // ---- master chain ----
  const master = gainNode(ctx, 0);
  if (options.debug?.bypassMaster) {
    // measurement path: the buses as they are, before any dynamics
    world.connect(master);
    uiOut.connect(master);
  } else {
    const chainNodes = createMasterChain(ctx);
    world.connect(chainNodes.worldInput);
    uiOut.connect(chainNodes.uiInput);
    chainNodes.output.connect(master);
  }
  master.connect(ctx.destination);

  // ---- parameter drivers ----
  const EXT_OUT = bank.add(extOut.gain, 1, TAU_FAST);
  const COCKPIT_OUT = bank.add(cockpitOut.gain, 0, TAU_FAST);
  const WIND_OUT = bank.add(windOut.gain, 1, TAU_FAST);
  const WIND_PASS_BY = bank.add(windPassBy.gain, 0, TAU_FAST);
  const VEHICLE_SEND = bank.add(vehicleSend.gain, 0.1, TAU_FAST);
  const AMBIENCE_GAIN = bank.add(ambienceGain.gain, 1, TAU_SLOW);
  const AMBIENCE_LOWPASS = bank.add(ambienceLowpass.frequency, 18000, TAU_FAST);
  const IMPACT_LOWPASS = bank.add(impactLowpass.frequency, 18000, TAU_FAST);
  const IMPACT_GAIN = bank.add(impactGain.gain, 1, TAU_QUICK);
  const WIDTH = bank.add(extSide.gain, 0, TAU_FAST);
  const CABIN_LOWPASS = bank.add(cabinLowpass.frequency, 1400, TAU_MEDIUM);
  const AIR = bank.add(airLowpass.frequency, 18000, TAU_MEDIUM);
  const DISTANCE_GAIN = bank.add(distance.gain, 1, TAU_QUICK);
  const sMaster = new Smooth(master.gain, 0, 0.02);

  let engine: EngineSource | null = null;
  let voice = options.voice;
  let camera: CameraMode | null = null;
  let preset = cameraPreset('tpv');
  // per-frame numeric state lives in a typed array: closure-held numbers are boxed on every write
  const LAST_DISTANCE = 0;
  const LAST_ARM = 1;
  const IDLE_RPM = 2;
  const REDLINE_RPM = 3;
  const mem = new Float64Array([DISTANCE.referenceM, -1, options.idleRpm, options.redlineRpm]);
  const busVolume: Record<AudioBus, number> = { engine: 1, effects: 1, ambience: 1, ui: 1 };
  /** the gate on the car's direct sound and the one on its echo in the trees: they open and shut together */
  const gates: readonly AudioParam[] = [vehicleGate.gain, reverbGate.gain];
  let paused = false;
  let disposed = false;

  /** point the camera-dependent targets at a preset; `flush()` crossfades to them */
  const applyCamera = (mode: CameraMode): void => {
    camera = mode;
    preset = cameraPreset(mode);
    const t = bank.next;
    t[EXT_OUT] = preset.exterior;
    t[COCKPIT_OUT] = preset.cockpit;
    t[WIND_OUT] = preset.windDirect;
    t[WIND_PASS_BY] = preset.windPassBy;
    t[VEHICLE_SEND] = preset.reverbSend;
    t[AMBIENCE_LOWPASS] = preset.ambienceLowpassHz;
    t[IMPACT_LOWPASS] = preset.impactLowpassHz;
    t[WIDTH] = preset.exhaustWidth;
  };
  // the chase camera's mix is in place before the first frame, with nothing to fade from
  applyCamera('tpv');
  for (const slot of [EXT_OUT, COCKPIT_OUT, WIND_OUT, WIND_PASS_BY, VEHICLE_SEND, AMBIENCE_LOWPASS, IMPACT_LOWPASS, WIDTH]) bank.jump(slot, bank.next[slot]!, 0);

  ambience.set(options.ambience, 0);

  return {
    context: ctx,
    master,
    buffers: { noise, lfo: lfoA },
    get birdsHealthy(): boolean {
      return ambience.birdsHealthy;
    },

    attachEngine(source: EngineSource, now: number): void {
      if (disposed) return;
      if (engine) this.detachEngine();
      engine = source;
      source.exhaustL.connect(exhaustLIn);
      source.exhaustR.connect(exhaustRIn);
      source.intake.connect(intakeIn);
      source.mechanical.connect(mechanicalIn);
      for (const g of [engineFade.gain, engineFadeCabin.gain]) {
        g.cancelScheduledValues(now);
        g.setValueAtTime(0, now);
        g.linearRampToValueAtTime(1, now + 0.25);
      }
    },

    detachEngine(): void {
      if (!engine) return;
      try {
        engine.exhaustL.disconnect(exhaustLIn);
        engine.exhaustR.disconnect(exhaustRIn);
        engine.intake.disconnect(intakeIn);
        engine.mechanical.disconnect(mechanicalIn);
      } catch {
        // not connected
      }
      engine = null;
    },

    setEngine(next: EngineVoice, idleRpm: number, redlineRpm: number): void {
      voice = next;
      mem[IDLE_RPM] = idleRpm;
      mem[REDLINE_RPM] = redlineRpm;
    },

    update(f: FrameState, now: number, frameTime: number): void {
      if (disposed) return;
      if (engine) engine.set(f.rpm01, f.throttle, f.limiter, now);
      // the layers and the code below only write targets into the bank; one flush schedules them
      const t = bank.next;
      tyres.update(f.speedMps, f.slip01, f.onGround, f.surface);
      wind.update(f.speedMps);

      const switched = f.cameraMode !== camera;
      if (switched) applyCamera(f.cameraMode);

      // distance cues exist only for a camera that stands still
      if (preset.distance) {
        const d = finiteOr(f.distanceM, 0) > 0 ? f.distanceM : DISTANCE.referenceM * 2;
        const last = mem[LAST_DISTANCE]!;
        const jump = d > last ? d - last : last - d;
        tracker.update(frameTime, propagationDelayS(d), switched || jump > DISTANCE.cutM);
        mem[LAST_DISTANCE] = d;
        const air = airAbsorptionHz(d);
        const gain = distanceGain(d);
        t[AIR] = air;
        t[DISTANCE_GAIN] = gain;
        // a crash far from the camera is quieter and duller too
        t[IMPACT_GAIN] = gain;
        t[IMPACT_LOWPASS] = air < preset.impactLowpassHz ? air : preset.impactLowpassHz;
      } else {
        tracker.update(frameTime, 0, switched && tracker.target > 0.002);
        mem[LAST_DISTANCE] = DISTANCE.referenceM;
        t[AIR] = 18000;
        t[DISTANCE_GAIN] = 1;
        t[IMPACT_GAIN] = 1;
        t[IMPACT_LOWPASS] = preset.impactLowpassHz;
      }

      const load = combustionLoad(voice, f.throttle, rpmFrom01(f.rpm01, mem[IDLE_RPM], mem[REDLINE_RPM]), mem[IDLE_RPM]);
      t[CABIN_LOWPASS] = cabinCutoffHz(load, f.rpm01);
      // at speed, wind and tyres mask the forest for a camera that travels with the car
      const masking = preset.distance ? 0 : 5 * windLevel(f.speedMps);
      t[AMBIENCE_GAIN] = dbToGain(preset.ambienceDb - masking);
      bank.flush(now);

      // re-arm the dead-man's switch a few times a second (not while the game holds the car paused)
      if (!paused && (now - mem[LAST_ARM]! > WATCHDOG.rearmS || mem[LAST_ARM]! < 0)) {
        mem[LAST_ARM] = now;
        for (let k = 0; k < gates.length; k++) {
          const g = gates[k]!;
          g.cancelScheduledValues(now);
          g.setTargetAtTime(1, now, 0.04);
          g.setTargetAtTime(0, now + WATCHDOG.holdS, WATCHDOG.fadeS);
        }
      }
      ambience.tick(now);
    },

    shift(direction: 1 | -1, now: number): void {
      if (engine && !disposed) engine.shift(direction, now);
    },

    impact(strength01: number, now: number, pan: number): void {
      if (!disposed) impacts.trigger(strength01, now, pan);
    },

    ui(sound: UiSound, now: number): void {
      if (!disposed) ui.play(sound, now);
    },

    setAmbience(id: AmbienceId, now: number): void {
      if (!disposed) ambience.set(id, now);
    },

    setMaster(volume01: number, muted: boolean, now: number, immediate = false): void {
      const value = muted ? 0 : volumeToGain(clamp01(volume01));
      if (immediate) sMaster.jump(value, now);
      else sMaster.set(value, now);
    },

    setBusVolume(bus: AudioBus, volume01: number, now: number): void {
      if (disposed || !(bus in busVolume)) return;
      const value = clamp01(volume01);
      busVolume[bus] = value;
      for (const entry of trims) if (entry.bus === bus) entry.gain.setTargetAtTime(entry.audible * volumeToGain(value), now, 0.03);
    },

    setPaused(value: boolean, now: number): void {
      if (disposed || paused === value) return;
      paused = value;
      if (value) {
        for (const g of gates) {
          g.cancelScheduledValues(now);
          g.setTargetAtTime(0, now, PAUSE_FADE_S);
        }
      } else {
        // the next update() re-arms the gate and the car is back within a few hundredths of a second
        mem[LAST_ARM] = -1;
      }
    },

    fadeIn(volume01: number, muted: boolean, now: number): void {
      sMaster.jump(0, now);
      sMaster.glide(muted ? 0 : volumeToGain(clamp01(volume01)), now, MASTER.fadeInS / 3);
    },

    tick(now: number): void {
      if (!disposed) ambience.tick(now);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      this.detachEngine();
      for (const source of testTone ? [...offsetSources, testTone] : offsetSources) {
        try {
          source.stop();
        } catch {
          // already stopped
        }
        source.disconnect();
      }
      try {
        master.disconnect();
      } catch {
        // context already closed
      }
    },
  };
}
