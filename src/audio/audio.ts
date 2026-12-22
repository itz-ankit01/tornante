/**
 * `createAudio()`: the lifecycle around the graph.
 *
 * Browsers only let a page make sound after a user gesture, so nothing here touches Web Audio
 * until the first `resume()`: the AudioContext is created inside that call, resumed in the same
 * task (Safari insists on that), the graph is built at once, and the engine joins when its
 * worklet script has loaded (or the oscillator fallback when it cannot).
 *
 * Nothing in this file may throw into the game loop: every public call is guarded, and a failure
 * leaves a silent, inert handle.
 */
import type { CameraMode } from '../app/types';
import { DOPPLER, MASTER, SHIFT_DEDUPE_S, SHIFT_THROUGH_NEUTRAL_S, VOLUME_BUSES } from './config';
import { FrameClock } from './doppler';
import { type FallbackOptions, createFallbackEngine } from './engine/fallback';
import type { EngineOptions, EngineSource } from './engine/source';
import type { EngineVoice } from './engine/voice';
import { DEFAULT_VOICE_ID, type EngineVoiceId, VOICES, isVoiceId } from './engine/voices';
import { createWorkletEngine, workletSupported } from './engine/worklet-node';
import { type AudioGraph, type GraphDebug, createGraph } from './graph';
import { DEFAULT_SYNTHESIS_RATE, SoundBank } from './layers/data';
import { clamp, clamp01, finiteOr } from './mapping';
import type { AmbienceId, AudioBus, AudioCar, AudioFrame, AudioHandle, AudioOptions, AudioState, AudioSurface, EngineKind, FrameState, UiSound } from './types';

/** how long the engine worklet may take to load before the fallback is used, ms */
const WORKLET_TIMEOUT_MS = 6000;
/** fade before the context is suspended, ms */
const SUSPEND_FADE_MS = 50;
/** how long `resume()` waits for the browser to start the context before it resolves anyway, ms */
const RESUME_WAIT_MS = 400;

type AudioContextConstructor = new (options?: AudioContextOptions) => AudioContext;

/** Reject if `promise` has not settled after `ms`; `onLate` receives a value that arrives too late. */
function withTimeout<T>(promise: Promise<T>, ms: number, onLate: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error('timed out'));
    }, ms);
    promise.then(
      (value) => {
        if (expired) return onLate(value);
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!expired) reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function audioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as { AudioContext?: AudioContextConstructor; webkitAudioContext?: AudioContextConstructor };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/**
 * Call a context method that returns a promise in current browsers and nothing at all in old
 * WebKit, and never let either form throw or reject into the caller.
 */
function settle(call: () => Promise<void> | void): Promise<void> {
  try {
    const result = call();
    if (result && typeof result.then === 'function') return result.then(undefined, () => {});
  } catch {
    // not allowed right now (no gesture yet) or already closed
  }
  return Promise.resolve();
}

/** An OfflineAudioContext renders on demand: there is nothing to resume or suspend. */
function isLive(ctx: BaseAudioContext): ctx is AudioContext {
  return typeof (ctx as AudioContext).resume === 'function' && typeof (ctx as unknown as OfflineAudioContext).startRendering !== 'function';
}

const SURFACES: readonly AudioSurface[] = ['asphalt', 'wet', 'leaves', 'grass', 'gravel'];
const CAMERAS: readonly CameraMode[] = ['tpv', 'fpv', 'roadside'];

/** Internal hooks for the gesture helper and the development tools. */
export interface AudioInternals {
  /** start or restart unless the game itself asked for silence with `suspend()` */
  unlock(): void;
  /** the graph, once built */
  graph(): AudioGraph | null;
  /** engine in use, once attached */
  engineSource(): EngineSource | null;
}

const internals = new WeakMap<AudioHandle, AudioInternals>();

export function audioInternals(handle: AudioHandle): AudioInternals | undefined {
  return internals.get(handle);
}

/** Development options on top of the public ones. */
export interface AudioDebugOptions extends AudioOptions {
  /** oscillator engine only: bypass its loudness tables (used to measure them) */
  rawFallbackLevels?: boolean;
  /** oscillator engine only: force the combustion load (used to measure its tables) */
  fallbackLoadOverride?: number;
  /** solo a layer, bypass the master dynamics */
  debug?: GraphDebug;
  /** receive the worklet engine's measured share of real time (0..1) every few seconds */
  onEngineLoad?: (load01: number) => void;
  /** a voice record that is not one of the built-in ones (it is used as it is: no loudness tables) */
  voiceRecord?: EngineVoice;
}

function initialVolumes(given: AudioOptions['volumes']): Record<AudioBus, number> {
  const out: Record<AudioBus, number> = { engine: 1, effects: 1, ambience: 1, ui: 1 };
  if (given) for (const bus of VOLUME_BUSES) if (typeof given[bus] === 'number') out[bus] = clamp01(given[bus]!);
  return out;
}

function silentHandle(state: AudioState, options: AudioOptions): AudioHandle {
  let muted = options.muted === true;
  let paused = false;
  let volume: number = clamp01(options.masterVolume ?? MASTER.defaultVolume);
  let voice: EngineVoiceId = isVoiceId(options.voice) ? options.voice : DEFAULT_VOICE_ID;
  const volumes = initialVolumes(options.volumes);
  return {
    state,
    engine: 'none',
    get voice() {
      return voice;
    },
    get muted() {
      return muted;
    },
    get paused() {
      return paused;
    },
    get masterVolume() {
      return volume;
    },
    resume: () => Promise.resolve(),
    suspend: () => Promise.resolve(),
    setPaused(value: boolean): void {
      paused = value === true;
    },
    setMuted(value: boolean): void {
      muted = value === true;
    },
    setMasterVolume(value: number): void {
      volume = clamp01(value);
    },
    setVolume(bus: AudioBus, value: number): void {
      if (bus in volumes) volumes[bus] = clamp01(value);
    },
    volume: (bus: AudioBus) => volumes[bus] ?? 0,
    setBurble(): void {},
    setCar(car: AudioCar): void {
      if (isVoiceId(car?.voice)) voice = car.voice;
    },
    update(): void {},
    impact(): void {},
    gearShift(): void {},
    ui(): void {},
    setAmbience(): void {},
    dispose(): void {},
  };
}

export function createAudio(options: AudioDebugOptions = {}): AudioHandle {
  const injected = options.context ?? null;
  const Ctor = injected ? null : audioContextConstructor();
  if (!injected && !Ctor) return silentHandle('unsupported', options);

  const seed = options.seed ?? ((Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) | 0);
  const engineChoice = options.engine ?? 'auto';
  const pauseWhenHidden = options.pauseWhenHidden !== false;

  // ---- the car: which engine, over which rev range ----
  let voiceId: EngineVoiceId = isVoiceId(options.voice) ? options.voice : DEFAULT_VOICE_ID;
  let voice: EngineVoice = options.voiceRecord ?? VOICES[voiceId];
  let idleRpm = voice.idleRpm;
  let redlineRpm = voice.redlineRpm;
  const setRange = (idle: number | undefined, redline: number | undefined): void => {
    idleRpm = clamp(finiteOr(idle ?? voice.idleRpm, voice.idleRpm), 300, 4000);
    redlineRpm = Math.max(idleRpm + 1000, finiteOr(redline ?? voice.redlineRpm, voice.redlineRpm));
  };
  setRange(options.idleRpm, options.redlineRpm);

  // Sample data does not need a context: start making it now, behind the loading screen.
  // (Dropped again once the graph holds its own copies as AudioBuffers.)
  let bank: SoundBank | null = new SoundBank(injected ? injected.sampleRate : DEFAULT_SYNTHESIS_RATE);
  if (!injected) bank.warmUp();

  let ctx: BaseAudioContext | null = injected;
  let ownsContext = false;
  let graph: AudioGraph | null = null;
  let engine: EngineSource | null = null;
  let engineKind: EngineKind = 'none';
  /** counts engine builds, so a slow one that has been overtaken by a newer car is thrown away */
  let engineGeneration = 0;
  let starting: Promise<void> | null = null;
  let settled = false;
  let asleep = false;
  let failed = false;
  let disposed = false;
  let userSuspended = false;
  let hiddenSuspended = false;
  let muted = options.muted === true;
  let paused = false;
  let volume = clamp01(options.masterVolume ?? MASTER.defaultVolume);
  const volumes = initialVolumes(options.volumes);
  let burble = clamp01(options.burble ?? 0.6);
  let ambience: AmbienceId = 'forest';
  let ticker: ReturnType<typeof setInterval> | null = null;
  let suspendTimer: ReturnType<typeof setTimeout> | null = null;
  /** settles the promise `suspend()` handed out, whichever way the suspend ends */
  let suspendDone: (() => void) | null = null;

  // last frame, as plain values (update() copies into this, never keeps the caller's object)
  const frame: FrameState = { rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 1, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: 0, limiter: false };
  // numbers that change every frame sit in a typed array (closure-held numbers box on every write)
  const LAST_GEAR = 0;
  const LAST_RPM01 = 1;
  const GEAR_SHIFT_AT = 2;
  const EXPLICIT_SHIFT_AT = 3;
  const LAST_FORWARD = 4;
  const LAST_FORWARD_AT = 5;
  const mem = new Float64Array([Number.NaN, 0, -10, -10, Number.NaN, -10]);
  let explicitShift = false;
  let explicitDirection = 0;
  // frame times for the roadside camera's propagation delay: the page clock, moved onto the audio
  // timeline (only for a context of our own: an injected one is driven by whoever injected it)
  const frameClock = new FrameClock(DOPPLER.clockSmoothingS, DOPPLER.clockResyncS);
  const hasPageClock = typeof performance !== 'undefined' && typeof performance.now === 'function';

  const fail = (): void => {
    failed = true;
  };

  const engineOptions = (): EngineOptions => ({ voice, seed, idleRpm, redlineRpm, burble, onLoad: options.onEngineLoad });

  const buildFallback = (context: BaseAudioContext, g: AudioGraph): EngineSource => {
    const fallbackOptions: FallbackOptions = { ...engineOptions(), rawLevels: options.rawFallbackLevels === true, loadOverride: options.fallbackLoadOverride };
    return createFallbackEngine(context, fallbackOptions, g.buffers.noise, g.buffers.lfo);
  };

  const attach = (source: EngineSource, context: BaseAudioContext, g: AudioGraph): void => {
    engine = source;
    engineKind = source.kind;
    g.attachEngine(source, context.currentTime);
  };

  /** the worklet threw on the audio thread: swap in the oscillator engine */
  const onProcessorError = (): void => {
    if (disposed || !ctx || !graph || engineKind !== 'worklet') return;
    try {
      graph.detachEngine();
      engine?.dispose();
      attach(buildFallback(ctx, graph), ctx, graph);
    } catch {
      engine = null;
      engineKind = 'none';
    }
  };

  /** Build an engine for the current car and attach it: the worklet when it can be had, else oscillators. */
  const buildEngine = async (context: BaseAudioContext, g: AudioGraph): Promise<void> => {
    const generation = ++engineGeneration;
    let source: EngineSource | null = null;
    if (engineChoice !== 'fallback' && workletSupported(context)) {
      try {
        // a worklet that arrives after the fallback took over is shut down again
        source = await withTimeout(createWorkletEngine(context, engineOptions(), onProcessorError), WORKLET_TIMEOUT_MS, (late) => late.dispose());
      } catch {
        source = null;
      }
    }
    if (disposed || generation !== engineGeneration) {
      source?.dispose();
      return;
    }
    try {
      if (!source && engineChoice !== 'worklet') source = buildFallback(context, g);
      if (source) attach(source, context, g);
    } catch {
      // no engine voice; the rest of the soundscape still works
    }
  };

  const start = async (context: BaseAudioContext): Promise<void> => {
    let g: AudioGraph;
    try {
      const source = bank ?? new SoundBank(context.sampleRate);
      const data = source.finish();
      g = createGraph(context, data, { voice, idleRpm, redlineRpm, seed, ambience, impulseResponse: source.impulseResponseAt(context.sampleRate), debug: options.debug });
      graph = g;
      bank = null;
      for (const bus of VOLUME_BUSES) if (volumes[bus] !== 1) g.setBusVolume(bus, volumes[bus], context.currentTime);
      if (paused) g.setPaused(true, context.currentTime);
      g.fadeIn(volume, muted, context.currentTime);
    } catch {
      fail();
      return;
    }
    await buildEngine(context, g);
    settled = true;
  };

  const startTicker = (): void => {
    if (ticker !== null || !ctx || !isLive(ctx) || typeof setInterval !== 'function') return;
    // birdsong keeps its own time so the forest is alive on the title screen and in menus too
    ticker = setInterval(() => {
      if (graph && ctx && ctx.state === 'running') {
        try {
          graph.tick(ctx.currentTime);
        } catch {
          fail();
        }
      }
    }, 250);
  };

  const stopTicker = (): void => {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  };

  /** A pending suspend is over (carried out, overtaken by a resume, or the handle is gone): tell whoever waits. */
  const endSuspend = (): void => {
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    const done = suspendDone;
    suspendDone = null;
    if (done) done();
  };

  /** Resolves once the context runs, or after a short wait if the browser will not start it (no gesture yet). */
  const wake = (context: AudioContext): Promise<void> => {
    endSuspend();
    let running: Promise<void> = Promise.resolve();
    if (context.state !== 'running') {
      // must be called in the same task as the gesture; without one the promise may stay pending for good
      const resumed = settle(() => context.resume());
      running = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RESUME_WAIT_MS);
        void resumed.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (asleep) {
      asleep = false;
      if (graph) graph.fadeIn(volume, muted, context.currentTime);
    }
    frameClock.reset();
    startTicker();
    return running;
  };

  const sleep = (context: AudioContext): Promise<void> => {
    stopTicker();
    if (context.state !== 'running') return Promise.resolve();
    asleep = true;
    try {
      graph?.setMaster(0, true, context.currentTime);
    } catch {
      // ignore
    }
    // a second suspend while one is pending takes its place
    endSuspend();
    return new Promise<void>((resolve) => {
      suspendDone = resolve;
      suspendTimer = setTimeout(() => {
        suspendTimer = null;
        if (disposed || context.state !== 'running') return endSuspend();
        void settle(() => context.suspend()).then(endSuspend);
      }, SUSPEND_FADE_MS);
    });
  };

  const onVisibility = (): void => {
    if (disposed || !ctx || !isLive(ctx) || !graph) return;
    if (document.hidden) {
      if (ctx.state === 'running' && !userSuspended) {
        hiddenSuspended = true;
        void sleep(ctx);
      }
    } else if (hiddenSuspended) {
      hiddenSuspended = false;
      if (!userSuspended) void wake(ctx);
    }
  };
  const hasDocument = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  if (pauseWhenHidden && hasDocument && !injected) document.addEventListener('visibilitychange', onVisibility);

  const begin = (): Promise<void> => {
    if (disposed || failed) return Promise.resolve();
    if (!ctx) {
      if (!Ctor) return Promise.resolve();
      try {
        ctx = new Ctor({ latencyHint: 'interactive' });
        ownsContext = true;
      } catch {
        fail();
        return Promise.resolve();
      }
    }
    const context = ctx;
    let running: Promise<void> = Promise.resolve();
    if (isLive(context)) {
      running = wake(context);
      if (!starting) {
        // iOS Safari only unlocks output once a source has been started inside a gesture
        try {
          const blip = context.createBufferSource();
          blip.buffer = context.createBuffer(1, 1, context.sampleRate);
          blip.connect(context.destination);
          blip.start(0);
        } catch {
          // not needed elsewhere
        }
      }
    }
    if (!starting) starting = start(context);
    const built = starting;
    return running.then(() => built);
  };

  const computeState = (): AudioState => {
    if (disposed) return 'closed';
    if (failed) return 'unsupported';
    if (!ctx || !starting) return 'idle';
    if (!graph) return 'starting';
    if (!isLive(ctx)) return 'running';
    if (ctx.state === 'closed') return 'closed';
    if (ctx.state !== 'running') return 'suspended';
    return settled ? 'running' : 'starting';
  };

  const handle: AudioHandle = {
    get state(): AudioState {
      return computeState();
    },
    get engine(): EngineKind {
      return engineKind;
    },
    get voice(): EngineVoiceId {
      return voiceId;
    },
    get muted(): boolean {
      return muted;
    },
    get paused(): boolean {
      return paused;
    },
    get masterVolume(): number {
      return volume;
    },

    resume(): Promise<void> {
      userSuspended = false;
      hiddenSuspended = false;
      return begin().catch(() => {});
    },

    suspend(): Promise<void> {
      userSuspended = true;
      if (disposed || !ctx || !isLive(ctx)) return Promise.resolve();
      return sleep(ctx);
    },

    setPaused(value: boolean): void {
      paused = value === true;
      if (graph && ctx && !disposed) {
        try {
          graph.setPaused(paused, ctx.currentTime);
        } catch {
          fail();
        }
      }
    },

    setMuted(value: boolean): void {
      muted = value === true;
      if (graph && ctx && !disposed) {
        try {
          graph.setMaster(volume, muted, ctx.currentTime);
        } catch {
          fail();
        }
      }
    },

    setMasterVolume(volume01: number): void {
      volume = clamp01(volume01);
      if (graph && ctx && !disposed) {
        try {
          graph.setMaster(volume, muted, ctx.currentTime);
        } catch {
          fail();
        }
      }
    },

    setVolume(bus: AudioBus, volume01: number): void {
      if (!(bus in volumes)) return;
      volumes[bus] = clamp01(volume01);
      if (graph && ctx && !disposed) {
        try {
          graph.setBusVolume(bus, volumes[bus], ctx.currentTime);
        } catch {
          fail();
        }
      }
    },

    volume(bus: AudioBus): number {
      return volumes[bus] ?? 0;
    },

    setBurble(amount01: number): void {
      burble = clamp01(amount01);
      if (engine && ctx && !disposed) {
        try {
          engine.setBurble(burble, ctx.currentTime);
        } catch {
          // the next engine picks the value up
        }
      }
    },

    setCar(car: AudioCar): void {
      if (disposed || !car) return;
      const nextId = isVoiceId(car.voice) ? car.voice : voiceId;
      const nextVoice = nextId === voiceId ? voice : VOICES[nextId];
      const previousIdle = idleRpm;
      const previousRedline = redlineRpm;
      const previousVoice = voice;
      voiceId = nextId;
      voice = nextVoice;
      setRange(car.idleRpm, car.redlineRpm);
      if (voice === previousVoice && idleRpm === previousIdle && redlineRpm === previousRedline) return;
      if (!graph || !ctx) return; // not started yet: the first engine is built for this car
      try {
        graph.setEngine(voice, idleRpm, redlineRpm);
        graph.detachEngine();
        engine?.dispose();
        engine = null;
        engineKind = 'none';
        void buildEngine(ctx, graph);
      } catch {
        fail();
      }
    },

    update(f: AudioFrame): void {
      // sanitise and copy: an AudioParam throws on NaN, and the caller reuses its object
      frame.rpm01 = clamp01(f.rpm01);
      frame.throttle = clamp01(f.throttle);
      frame.speedMps = clamp(finiteOr(f.speedMps, 0), -150, 150);
      frame.slip01 = clamp01(f.slip01);
      frame.gear = Math.round(finiteOr(f.gear, 0));
      frame.onGround = f.onGround !== false;
      frame.cameraMode = CAMERAS.indexOf(f.cameraMode) >= 0 ? f.cameraMode : 'tpv';
      frame.surface = SURFACES.indexOf(f.surface) >= 0 ? f.surface : 'asphalt';
      const d = f.distanceM;
      frame.distanceM = d !== undefined && d > 0 && d < 1e6 ? d : 0;
      frame.limiter = f.limiter === true;
      if (!graph || !ctx || disposed || failed) {
        mem[LAST_GEAR] = frame.gear;
        mem[LAST_RPM01] = frame.rpm01;
        if (frame.gear > 0) mem[LAST_FORWARD] = frame.gear;
        else if (frame.gear < 0) mem[LAST_FORWARD] = Number.NaN;
        return;
      }
      try {
        const now = ctx.currentTime;
        // A gear change is a different forward gear from the last forward one: directly, or with
        // the gearbox reporting neutral for a moment in between. Reverse is not on the way from
        // one forward gear to another: selecting it, or a forward gear after it, is silent.
        let direction = 0;
        if (frame.gear > 0) {
          const lastForward = mem[LAST_FORWARD]!;
          if (lastForward > 0 && frame.gear !== lastForward && (mem[LAST_GEAR]! > 0 || now - mem[LAST_FORWARD_AT]! <= SHIFT_THROUGH_NEUTRAL_S)) direction = frame.gear > lastForward ? 1 : -1;
          mem[LAST_FORWARD] = frame.gear;
          mem[LAST_FORWARD_AT] = now;
        } else if (frame.gear < 0) {
          mem[LAST_FORWARD] = Number.NaN;
        }
        if (direction !== 0) {
          // an explicit gearShift() just before or after this frame is the same shift
          if (now - mem[EXPLICIT_SHIFT_AT]! > SHIFT_DEDUPE_S) graph.shift(direction > 0 ? 1 : -1, now);
          mem[GEAR_SHIFT_AT] = now;
          explicitShift = false;
        } else if (explicitShift) {
          explicitShift = false;
          if (now - mem[GEAR_SHIFT_AT]! > SHIFT_DEDUPE_S) {
            const explicit = explicitDirection !== 0 ? explicitDirection : frame.rpm01 > mem[LAST_RPM01]! + 0.02 ? -1 : 1;
            graph.shift(explicit > 0 ? 1 : -1, now);
            mem[EXPLICIT_SHIFT_AT] = now;
          }
        }
        mem[LAST_GEAR] = frame.gear;
        mem[LAST_RPM01] = frame.rpm01;
        graph.update(frame, now, ownsContext && hasPageClock ? frameClock.frameTime(now, performance.now() / 1000) : now);
      } catch {
        fail();
      }
    },

    impact(strength01: number, pan = 0): void {
      if (!graph || !ctx || disposed || failed) return;
      try {
        graph.impact(clamp01(strength01), ctx.currentTime, clamp(finiteOr(pan, 0), -1, 1));
      } catch {
        // a lost one-shot is not worth disabling audio for
      }
    },

    gearShift(direction?: 1 | -1): void {
      explicitShift = true;
      explicitDirection = direction === 1 || direction === -1 ? direction : 0;
    },

    ui(sound: UiSound): void {
      if (!graph || !ctx || disposed || failed) return;
      try {
        graph.ui(sound, ctx.currentTime);
      } catch {
        // ignore
      }
    },

    setAmbience(id: AmbienceId): void {
      ambience = id === 'off' ? 'off' : 'forest';
      if (graph && ctx && !disposed) {
        try {
          graph.setAmbience(ambience, ctx.currentTime);
        } catch {
          fail();
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      bank?.cancel();
      bank = null;
      stopTicker();
      // whoever awaits a suspend that will now never happen is let go
      endSuspend();
      if (hasDocument) document.removeEventListener('visibilitychange', onVisibility);
      try {
        graph?.dispose();
        engine?.dispose();
      } catch {
        // already gone
      }
      engine = null;
      engineKind = 'none';
      graph = null;
      if (ctx && ownsContext && isLive(ctx) && ctx.state !== 'closed') {
        const closing = ctx;
        void settle(() => closing.close());
      }
      ctx = null;
    },
  };

  internals.set(handle, {
    unlock(): void {
      if (!userSuspended) void begin().catch(() => {});
    },
    graph: () => graph,
    engineSource: () => engine,
  });
  return handle;
}

/**
 * Start audio on the first user gesture and restart it after the browser interrupts it (Safari
 * does when a tab is backgrounded or a call comes in). Never overrides an explicit `suspend()`.
 * Returns a function that removes the listeners.
 */
export function unlockOnFirstGesture(handle: AudioHandle, target?: EventTarget): () => void {
  const scope = target ?? (typeof window !== 'undefined' ? window : undefined);
  if (!scope || typeof scope.addEventListener !== 'function') return () => {};
  const events = ['pointerdown', 'keydown', 'touchend', 'mousedown'] as const;
  const onGesture = (): void => {
    const hooks = internals.get(handle);
    if (hooks) hooks.unlock();
    else void handle.resume();
  };
  const options: AddEventListenerOptions = { capture: true, passive: true };
  for (const type of events) scope.addEventListener(type, onGesture, options);
  return () => {
    for (const type of events) scope.removeEventListener(type, onGesture, options);
  };
}
