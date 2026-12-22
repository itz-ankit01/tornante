import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session } from 'node:inspector/promises';
import { type AudioFrame, type AudioHandle, createAudio, rpmTo01, unlockOnFirstGesture } from '../../src/audio';
import { audioInternals } from '../../src/audio/audio';
import { CAMERA_MIX, DOPPLER, MASTER, PAUSE_FADE_S, WATCHDOG } from '../../src/audio/config';
import { ENGINE_PROCESSOR_NAME } from '../../src/audio/engine/worklet-name';
import { airAbsorptionHz, distanceGain, volumeToGain } from '../../src/audio/mapping';
import { Smooth } from '../../src/audio/nodes';
import { FakeAudioContext, FakeNode, FakeParam, asAudioContext } from '../../src/audio/tools/fake-context';

const frame = (overrides: Partial<AudioFrame> = {}): AudioFrame => ({
  rpm01: 0.4,
  throttle: 0.3,
  speedMps: 20,
  slip01: 0,
  gear: 3,
  onGround: true,
  cameraMode: 'tpv',
  surface: 'asphalt',
  ...overrides,
});

/** a running fake context with the graph built on it */
async function started(options: Parameters<typeof createAudio>[0] = {}): Promise<{ audio: AudioHandle; ctx: FakeAudioContext }> {
  const ctx = new FakeAudioContext();
  const audio = createAudio({ context: asAudioContext(ctx), seed: 1, pauseWhenHidden: false, ...options });
  await audio.resume();
  return { audio, ctx };
}

/** params whose most recent event matches */
function paramsWithEvent(ctx: FakeAudioContext, match: (e: { type: string; value: number; time: number }) => boolean): FakeParam[] {
  return ctx
    .params()
    .map((p) => p.param)
    .filter((p) => p.events.some(match));
}

// building the graph and the allocation run take a moment on a busy machine
vi.setConfig({ testTimeout: 120_000 });

type Scope = { AudioContext?: unknown; webkitAudioContext?: unknown; AudioWorkletNode?: unknown };
const scope = globalThis as Scope;

afterEach(() => {
  delete scope.AudioContext;
  delete scope.webkitAudioContext;
  delete scope.AudioWorkletNode;
  vi.useRealTimers();
});

describe('without Web Audio', () => {
  it('returns an inert handle that never throws', async () => {
    const audio = createAudio();
    expect(audio.state).toBe('unsupported');
    expect(audio.engine).toBe('none');
    await audio.resume();
    await audio.suspend();
    audio.update(frame());
    audio.impact(1);
    audio.gearShift();
    audio.ui('click');
    audio.setAmbience('forest');
    audio.setMuted(true);
    audio.setMasterVolume(0.3);
    expect(audio.muted).toBe(true);
    expect(audio.masterVolume).toBe(0.3);
    // the newer controls remember what they are told, so a settings screen still works
    audio.setPaused(true);
    expect(audio.paused).toBe(true);
    audio.setVolume('engine', 0.4);
    audio.setVolume('nonsense' as never, 0.4);
    expect(audio.volume('engine')).toBe(0.4);
    expect(audio.volume('ui')).toBe(1);
    audio.setBurble(0.2);
    expect(audio.voice).toBe('i6-turbo');
    audio.setCar({ voice: 'v12-na' });
    expect(audio.voice).toBe('v12-na');
    audio.setCar({ voice: 'steam' as never });
    expect(audio.voice).toBe('v12-na');
    audio.dispose();
    expect(audio.state).toBe('unsupported');
    // options given at creation are remembered too
    const other = createAudio({ voice: 'v12-na', muted: true, masterVolume: 0.25, volumes: { ambience: 0.5 } });
    expect([other.voice, other.muted, other.masterVolume, other.volume('ambience')]).toEqual(['v12-na', true, 0.25, 0.5]);
  });
});

describe('autoplay rules', () => {
  beforeEach(() => vi.useFakeTimers());

  it('creates no AudioContext until resume(), then exactly one', async () => {
    const created: FakeAudioContext[] = [];
    scope.AudioContext = class extends FakeAudioContext {
      constructor() {
        super();
        created.push(this);
      }
    };
    const audio = createAudio({ seed: 2 });
    expect(audio.state).toBe('idle');
    audio.update(frame());
    audio.impact(0.5);
    audio.ui('click');
    expect(created.length).toBe(0);

    const first = audio.resume();
    // the context exists and was resumed in the same task as the gesture
    expect(created.length).toBe(1);
    expect(created[0]!.resumeCalls).toBe(1);
    await first;
    expect(audio.state).toBe('running');
    expect(audio.engine).toBe('fallback');

    // safe to call on every key press: nothing is rebuilt
    const nodes = created[0]!.nodes.length;
    await audio.resume();
    await audio.resume();
    expect(created.length).toBe(1);
    expect(created[0]!.nodes.length).toBe(nodes);
    audio.dispose();
    expect(created[0]!.closeCalls).toBe(1);
    expect(audio.state).toBe('closed');
  });

  it('uses the prefixed constructor on old Safari', async () => {
    let made = 0;
    scope.webkitAudioContext = class extends FakeAudioContext {
      constructor() {
        super();
        made++;
      }
    };
    const audio = createAudio({ seed: 2 });
    await audio.resume();
    expect(made).toBe(1);
    expect(audio.state).toBe('running');
    audio.dispose();
  });

  it('copes with an old WebKit context whose resume(), suspend() and close() return nothing', async () => {
    const created: FakeAudioContext[] = [];
    scope.webkitAudioContext = class extends FakeAudioContext {
      constructor() {
        super();
        created.push(this);
        const legacy = this as unknown as { resume(): void; suspend(): void; close(): void };
        legacy.resume = (): void => {
          this.resumeCalls++;
          this.state = 'running';
        };
        legacy.suspend = (): void => {
          this.suspendCalls++;
          this.state = 'suspended';
        };
        legacy.close = (): void => {
          this.closeCalls++;
          this.state = 'closed';
        };
      }
    };
    const audio = createAudio({ seed: 2 });
    await audio.resume();
    expect(audio.state).toBe('running');
    const suspending = audio.suspend();
    await vi.advanceTimersByTimeAsync(200);
    await suspending;
    expect(audio.state).toBe('suspended');
    await audio.resume();
    expect(audio.state).toBe('running');
    audio.dispose();
    expect(created[0]!.closeCalls).toBe(1);
  });

  it('survives a context that refuses to resume', async () => {
    scope.AudioContext = class extends FakeAudioContext {
      override resume(): Promise<void> {
        this.resumeCalls++;
        return Promise.reject(new DOMException('not allowed', 'NotAllowedError'));
      }
    };
    const audio = createAudio({ seed: 2 });
    // no gesture: the browser says no, the handle stays usable and says so
    await audio.resume();
    expect(audio.state).toBe('suspended');
    audio.update(frame());
    audio.ui('click');
    audio.dispose();
  });

  it('resume() resolves once the context runs, and stops waiting when the browser will not start it', async () => {
    let allowed = false;
    scope.AudioContext = class extends FakeAudioContext {
      override resume(): Promise<void> {
        this.resumeCalls++;
        // no gesture: the browser leaves the promise pending for good
        if (!allowed) return new Promise<void>(() => {});
        // with one, it starts a few milliseconds later
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            this.state = 'running';
            resolve();
          }, 30);
        });
      }
    };
    const audio = createAudio({ seed: 2 });
    let done = false;
    const first = audio.resume().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await first;
    // it gave up waiting; the graph is built and the handle says the truth about the context
    expect(audio.state).toBe('suspended');
    expect(audio.engine).toBe('fallback');
    // a gesture: this time the promise resolves when sound is really running
    allowed = true;
    done = false;
    const second = audio.resume().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    await second;
    expect(audio.state).toBe('running');
    audio.dispose();
  });

  it('reports unsupported when the context cannot be constructed', async () => {
    scope.AudioContext = class {
      constructor() {
        throw new Error('no audio device');
      }
    };
    const audio = createAudio();
    await audio.resume();
    expect(audio.state).toBe('unsupported');
    audio.update(frame());
    audio.dispose();
  });

  it('unlocks on the first gesture and never overrides an explicit suspend()', async () => {
    const created: FakeAudioContext[] = [];
    scope.AudioContext = class extends FakeAudioContext {
      constructor() {
        super();
        created.push(this);
      }
    };
    const target = new EventTarget();
    const audio = createAudio({ seed: 2 });
    const remove = unlockOnFirstGesture(audio, target);
    expect(created.length).toBe(0);
    target.dispatchEvent(new Event('keydown'));
    expect(created.length).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(audio.state).toBe('running');

    // the game pauses: a stray key press must not restart the sound
    const suspending = audio.suspend();
    await vi.advanceTimersByTimeAsync(200);
    await suspending;
    expect(audio.state).toBe('suspended');
    target.dispatchEvent(new Event('pointerdown'));
    await vi.advanceTimersByTimeAsync(10);
    expect(audio.state).toBe('suspended');

    // the game resumes
    await audio.resume();
    expect(audio.state).toBe('running');

    // the browser interrupts playback (Safari does): the next gesture brings it back
    created[0]!.state = 'suspended';
    expect(audio.state).toBe('suspended');
    target.dispatchEvent(new Event('touchend'));
    expect(audio.state).toBe('running');

    remove();
    created[0]!.state = 'suspended';
    target.dispatchEvent(new Event('keydown'));
    expect(audio.state).toBe('suspended');
    audio.dispose();
  });
});

describe('graph and engine', () => {
  it('builds the whole graph on the first resume and falls back to the oscillator engine', async () => {
    const { audio, ctx } = await started();
    expect(audio.state).toBe('running');
    expect(audio.engine).toBe('fallback');
    expect(ctx.created.compressor).toBe(2);
    expect(ctx.created.convolver).toBe(1);
    expect(ctx.created.shaper).toBeGreaterThanOrEqual(1);
    expect(ctx.created.oscillator).toBeGreaterThan(5);
    // every looping source and oscillator was started exactly once
    for (const node of ctx.nodes) if (node.kind === 'oscillator' || node.kind === 'constant') expect(node.started).toBe(true);
    // the reverb is not normalised by the browser: its level is ours
    expect(ctx.nodes.find((n) => n.kind === 'convolver')!.normalize).toBe(false);
    // something reaches the destination
    expect(ctx.nodes.some((n) => n.outputs.includes(ctx.destination))).toBe(true);
    audio.dispose();
    // an injected context belongs to the caller
    expect(ctx.closeCalls).toBe(0);
  });

  it('uses the AudioWorklet engine when the browser has it', async () => {
    const constructed: { name: string; options: AudioWorkletNodeOptions }[] = [];
    interface WorkletFake extends FakeNode {
      parameters: Map<string, FakeParam>;
      port: { postMessage: ReturnType<typeof vi.fn> };
      onprocessorerror: (() => void) | null;
    }
    const instances: WorkletFake[] = [];
    scope.AudioWorkletNode = class extends FakeNode {
      parameters: Map<string, FakeParam>;
      port = { postMessage: vi.fn() };
      onprocessorerror: (() => void) | null = null;
      constructor(context: FakeAudioContext, name: string, options: AudioWorkletNodeOptions) {
        super(context, 'worklet');
        constructed.push({ name, options });
        this.parameters = new Map(['rpm01', 'throttle', 'burble', 'limiter', 'shift'].map((n) => [n, new FakeParam(context, 0)]));
        instances.push(this as unknown as WorkletFake);
      }
    };
    const ctx = new FakeAudioContext();
    const modules: string[] = [];
    ctx.audioWorklet = {
      addModule: (url: string) => {
        modules.push(url);
        return Promise.resolve();
      },
    };
    const audio = createAudio({ context: asAudioContext(ctx), seed: 5, idleRpm: 900, redlineRpm: 9000, burble: 0.4 });
    await audio.resume();
    expect(audio.engine).toBe('worklet');
    expect(modules.length).toBe(1);
    expect(typeof modules[0]).toBe('string');
    expect(constructed[0]!.name).toBe(ENGINE_PROCESSOR_NAME);
    expect(constructed[0]!.options.outputChannelCount).toEqual([4]);
    expect(constructed[0]!.options.numberOfInputs).toBe(0);
    // profiling is a development option: off unless asked for
    // (a built-in voice travels as its id: the processor script carries the records)
    expect(constructed[0]!.options.processorOptions).toEqual({ voice: 'i6-turbo', seed: 5, idleRpm: 900, redlineRpm: 9000, profile: false });

    // frames drive the processor's parameters
    const source = audioInternals(audio)!.engineSource()!;
    const shift = vi.spyOn(source, 'shift');
    ctx.currentTime = 1;
    audio.update(frame({ rpm01: 0.5, throttle: 0.9, gear: 2 }));
    ctx.currentTime = 1.02;
    audio.update(frame({ rpm01: 0.35, throttle: 0.9, gear: 3 }));
    expect(shift).toHaveBeenCalledTimes(1);
    expect(shift).toHaveBeenCalledWith(1, 1.02);

    // a processor crash swaps in the oscillator engine without a gap in the API
    const node = instances[0]!;
    // the parameters reached the processor
    expect(node.parameters.get('rpm01')!.value).toBe(0.35);
    expect(node.parameters.get('throttle')!.value).toBe(0.9);
    expect(node.parameters.get('burble')!.value).toBe(0.4);
    expect(node.parameters.get('shift')!.value).toBe(1);
    // the car's own limiter flag travels as a parameter
    expect(node.parameters.get('limiter')!.value).toBe(0);
    ctx.currentTime = 1.04;
    audio.update(frame({ rpm01: 0.99, throttle: 1, gear: 3, limiter: true }));
    expect(node.parameters.get('limiter')!.value).toBe(1);
    ctx.currentTime = 1.06;
    audio.update(frame({ rpm01: 0.97, throttle: 1, gear: 3 }));
    expect(node.parameters.get('limiter')!.value).toBe(0);
    // burble reaches the processor when a drive mode changes it
    audio.setBurble(0.9);
    expect(node.parameters.get('burble')!.value).toBe(0.9);
    expect(typeof node.onprocessorerror).toBe('function');
    node.onprocessorerror?.();
    expect(audio.engine).toBe('fallback');
    expect(node.port.postMessage).toHaveBeenCalledWith('stop');
    audio.update(frame());
    audio.dispose();
  });

  it('falls back when the worklet script fails to load', async () => {
    scope.AudioWorkletNode = class extends FakeNode {};
    const ctx = new FakeAudioContext();
    ctx.audioWorklet = { addModule: () => Promise.reject(new Error('404')) };
    const audio = createAudio({ context: asAudioContext(ctx), seed: 5 });
    await audio.resume();
    expect(audio.engine).toBe('fallback');
    expect(audio.state).toBe('running');
    audio.dispose();
  });

  it('honours engine: "fallback" and engine: "worklet"', async () => {
    scope.AudioWorkletNode = class extends FakeNode {};
    const ctx = new FakeAudioContext();
    let asked = 0;
    ctx.audioWorklet = {
      addModule: () => {
        asked++;
        return Promise.reject(new Error('nope'));
      },
    };
    const forced = createAudio({ context: asAudioContext(ctx), engine: 'fallback' });
    await forced.resume();
    expect(asked).toBe(0);
    expect(forced.engine).toBe('fallback');
    forced.dispose();

    const strict = createAudio({ context: asAudioContext(new FakeAudioContext()), engine: 'worklet' });
    await strict.resume();
    // no worklet here and no permission to fall back: the rest of the soundscape still runs
    expect(strict.engine).toBe('none');
    expect(strict.state).toBe('running');
    strict.update(frame());
    strict.dispose();
  });
});

describe('update()', () => {
  it('is safe before resume and survives garbage input afterwards', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1 });
    audio.update(frame());
    expect(ctx.nodes.length).toBe(1); // only the destination
    await audio.resume();
    const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 5, 1e300];
    for (const v of bad) {
      ctx.currentTime += 0.016;
      // the fake, like a real AudioParam, throws on non-finite values: none may get through
      audio.update({ rpm01: v, throttle: v, speedMps: v, slip01: v, gear: v, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: v });
    }
    audio.update({ ...frame(), cameraMode: 'drone' as never, surface: 'lava' as never });
    audio.update(frame({ cameraMode: 'roadside', distanceM: Number.NaN }));
    expect(audio.state).toBe('running');
    for (const { param } of ctx.params()) expect(Number.isFinite(param.value)).toBe(true);
    audio.dispose();
  });

  it('does not keep or mutate the frame object', async () => {
    const { audio, ctx } = await started();
    const f = frame({ rpm01: 0.7 });
    const copy = { ...f };
    audio.update(f);
    expect(f).toEqual(copy);
    const calls = ctx.paramCalls;
    f.rpm01 = 0.2; // changing it later must not affect anything until the next update()
    expect(ctx.paramCalls).toBe(calls);
    audio.dispose();
  });

  it('schedules almost nothing when nothing changes', async () => {
    const { audio, ctx } = await started();
    audio.setAmbience('off');
    const f = frame();
    // three seconds for engine speed, throttle and heat to settle
    for (let i = 0; i < 180; i++) {
      ctx.currentTime += 1 / 60;
      audio.update(f);
    }
    const settled = ctx.paramCalls;
    const frames = 300;
    for (let i = 0; i < frames; i++) {
      ctx.currentTime += 1 / 60;
      audio.update(f);
    }
    // Five more seconds of the same frame: only the dead-man switch is re-armed (three calls on
    // each of its two gates every 0.2 s). Driving every parameter every frame would be tens of
    // thousands of calls.
    const rearms = Math.ceil((frames / 60) / WATCHDOG.rearmS) + 1;
    expect(ctx.paramCalls - settled).toBeLessThanOrEqual(rearms * 6);
    audio.dispose();
  });

  it('re-arms the dead-man switch so the engine fades if frames stop', async () => {
    const { audio, ctx } = await started();
    ctx.currentTime = 2;
    audio.update(frame());
    const gates = paramsWithEvent(ctx, (e) => e.type === 'target' && e.value === 0 && Math.abs(e.time - (2 + WATCHDOG.holdS)) < 1e-9);
    // the car's direct sound and its echo in the trees are gated together
    expect(gates.length).toBe(2);
    const gate = gates[0]!;
    const armed = gate.calls;
    // within the re-arm interval nothing is rescheduled
    ctx.currentTime = 2 + WATCHDOG.rearmS / 2;
    audio.update(frame());
    expect(gate.calls).toBe(armed);
    // after it, the pending fade-out is cancelled and pushed back
    ctx.currentTime = 2 + WATCHDOG.rearmS * 1.5;
    audio.update(frame());
    expect(gate.calls).toBeGreaterThan(armed);
    const last = gate.events[gate.events.length - 1]!;
    expect(last.value).toBe(0);
    expect(last.time).toBeCloseTo(ctx.currentTime + WATCHDOG.holdS, 9);
    audio.dispose();
  });

  it('switches the mix with the camera', async () => {
    const { audio, ctx } = await started();
    const gains = (): number[] => ctx.params().filter((p) => p.name === 'gain' && p.node.kind === 'gain').map((p) => p.param.value);
    ctx.currentTime = 1;
    audio.update(frame({ cameraMode: 'tpv' }));
    const exterior = gains();
    ctx.currentTime = 1.1;
    audio.update(frame({ cameraMode: 'fpv' }));
    const cockpit = gains();
    // some buses went from open to shut and others the other way
    let opened = 0;
    let shut = 0;
    for (let i = 0; i < exterior.length; i++) {
      if (exterior[i] === 0 && cockpit[i] === 1) opened++;
      if (exterior[i] === 1 && cockpit[i] === 0) shut++;
    }
    expect(opened).toBeGreaterThanOrEqual(1);
    expect(shut).toBeGreaterThanOrEqual(2);
    expect(CAMERA_MIX.fpv.cockpit).toBe(1);
    expect(CAMERA_MIX.tpv.cockpit).toBe(0);
    audio.dispose();
  });

  it('applies distance and propagation delay only for the roadside camera', async () => {
    const { audio, ctx } = await started();
    const delays = ctx.nodes.filter((n) => n.kind === 'delay' && n.maxDelayTime === 1).map((n) => n.delayTime as FakeParam);
    // two lines: one sounds, the other waits for the next camera cut
    expect(delays.length).toBe(2);
    const offsets = ctx.nodes.filter((n) => n.kind === 'constant' && (n.outputs[0] as FakeNode | undefined)?.kind === 'biquad' && ((n.outputs[0] as FakeNode).outputs[0] instanceof FakeParam)).map((n) => n.offset as FakeParam);
    expect(offsets.length).toBe(2);
    ctx.currentTime = 1;
    audio.update(frame({ cameraMode: 'tpv', distanceM: 100 }));
    expect(delays.map((d) => d.value)).toEqual([0, 0]);
    // to the roadside: the idle line is set to the new distance at once and faded in
    ctx.currentTime = 1.05;
    audio.update(frame({ cameraMode: 'roadside', distanceM: 68.6 }));
    expect(delays[1]!.value).toBeCloseTo(0.2, 6);
    expect(delays[1]!.events[delays[1]!.events.length - 1]!.type).toBe('set');
    expect(delays[0]!.value).toBe(0);
    // the car and its impacts are both attenuated by distance, and both lose their top end
    const attenuated = ctx.params().filter((p) => p.name === 'gain' && Math.abs(p.param.value - distanceGain(68.6)) < 1e-9);
    expect(attenuated.length).toBe(2);
    const dulled = ctx.params().filter((p) => p.name === 'frequency' && Math.abs(p.param.value - airAbsorptionHz(68.6)) < 1e-6);
    expect(dulled.length).toBe(2);
    // the car approaches: the line's base stays put and its offset moves in a straight line to a
    // point a little ahead on the clock (the slope of that line is the Doppler shift)
    ctx.currentTime = 1.07;
    audio.update(frame({ cameraMode: 'roadside', distanceM: 67.6 }));
    expect(delays[1]!.value).toBeCloseTo(0.2, 6);
    const moved = offsets[1]!.events[offsets[1]!.events.length - 1]!;
    expect(moved.type).toBe('linear');
    expect(moved.value).toBeCloseTo((67.6 - 68.6) / 343, 9);
    expect(moved.time).toBeCloseTo(1.07 + DOPPLER.leadS, 9);
    ctx.currentTime = 1.087;
    audio.update(frame({ cameraMode: 'roadside', distanceM: 66.8 }));
    expect(offsets[1]!.events[offsets[1]!.events.length - 1]!.value).toBeCloseTo((66.8 - 68.6) / 343, 9);
    expect(offsets[0]!.events.filter((e) => e.type === 'linear').length).toBe(0);
    // a camera cut is a jump: back to the first line, set at once, the two crossfaded
    ctx.currentTime = 1.1;
    audio.update(frame({ cameraMode: 'roadside', distanceM: 150 }));
    expect(delays[0]!.events[delays[0]!.events.length - 1]!.type).toBe('set');
    expect(delays[0]!.value).toBeCloseTo(150 / 343, 6);
    // back in the chase camera the delay goes away (another jump, to the other line)
    ctx.currentTime = 1.3;
    audio.update(frame({ cameraMode: 'tpv' }));
    expect(delays[1]!.value).toBe(0);
    expect(ctx.params().filter((p) => p.name === 'gain' && Math.abs(p.param.value - distanceGain(68.6)) < 1e-9).length).toBe(0);
    // without a distance the roadside camera assumes a car some way off rather than on top of it
    ctx.currentTime = 2;
    audio.update(frame({ cameraMode: 'roadside' }));
    expect(delays[0]!.value).toBeCloseTo(14 / 343, 6);
    audio.dispose();
  });

  it('creates no objects: all that update() allocates is boxed numbers, and few of them', async () => {
    const { audio, ctx } = await started();
    ctx.recording = false;
    const f = frame();
    const drive = (count: number, moving: boolean): void => {
      for (let i = 0; i < count; i++) {
        ctx.currentTime += 1 / 60;
        const t = ctx.currentTime;
        if (moving) {
          f.rpm01 = 0.5 + 0.45 * Math.sin(t * 1.3);
          f.throttle = 0.5 + 0.5 * Math.sin(t * 2.1);
          f.speedMps = 30 + 25 * Math.sin(t * 0.7);
          f.slip01 = 0.5 + 0.5 * Math.sin(t * 3.3);
          f.gear = 1 + (Math.floor(t / 3) % 6);
          f.cameraMode = Math.floor(t / 7) % 3 === 0 ? 'tpv' : Math.floor(t / 7) % 3 === 1 ? 'fpv' : 'roadside';
          f.surface = Math.floor(t / 5) % 2 === 0 ? 'asphalt' : 'leaves';
          f.distanceM = 40 + 30 * Math.sin(t * 0.5);
        }
        audio.update(f);
      }
    };
    // V8's sampling heap profiler with an interval of one byte records every allocation with its
    // exact size, whether or not it has been collected since. A boxed number is the smallest
    // thing there is (16 bytes, 12 with compressed pointers); any object, array, closure or
    // string is larger. Allocations are counted where they happen inside src/audio.
    const frames = 3000;
    const measure = async (moving: boolean): Promise<{ numbers: number; objects: number }> => {
      drive(40000, moving); // let the JIT settle
      const session = new Session();
      session.connect();
      try {
        await session.post('HeapProfiler.enable');
        await session.post('HeapProfiler.startSampling', { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        drive(frames, moving);
        const { profile } = await session.post('HeapProfiler.stopSampling');
        const ours = new Set<number>();
        const walk = (node: typeof profile.head, inside: boolean): void => {
          const here = inside || node.callFrame.url.includes('/src/audio/');
          if (here) ours.add(node.id);
          for (const child of node.children) walk(child, here);
        };
        walk(profile.head, false);
        let numbers = 0;
        let objects = 0;
        for (const sample of profile.samples) {
          if (!ours.has(sample.nodeId)) continue;
          if (sample.size <= 16) numbers++;
          else objects++;
        }
        return { numbers: numbers / frames, objects: objects / frames };
      } finally {
        session.disconnect();
      }
    };
    // The optimising compiler works on other threads. On a busy machine it lags, and code that
    // still runs in a lower tier boxes every intermediate number. So a run over a bound is given
    // time and measured again; something that really is created on every frame stays over it.
    const settled = async (moving: boolean, most: number): Promise<{ numbers: number; objects: number }> => {
      let best = await measure(moving);
      for (let attempt = 0; attempt < 6 && (best.numbers > most || best.objects >= 0.1); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const next = await measure(moving);
        if (next.objects < best.objects || (next.objects === best.objects && next.numbers < best.numbers)) best = next;
      }
      return best;
    };
    // every input moving on every frame: the worst case
    const moving = await settled(true, 120);
    // No objects. (What is left, a handful in thousands of frames, is the VM's own bookkeeping
    // when it recompiles a function; one object a frame would read 1.)
    expect(moving.objects).toBeLessThan(0.1);
    // some sixty to seventy numbers a frame here, where the oscillator engine computes its forty
    // parameters on the main thread; fewer with the worklet engine
    expect(moving.numbers).toBeGreaterThan(0);
    expect(moving.numbers).toBeLessThan(120);
    // steady inputs: no Web Audio calls at all, and about half the numbers
    const steady = await settled(false, 70);
    expect(steady.objects).toBeLessThan(0.1);
    expect(steady.numbers).toBeLessThan(70);
    expect(steady.numbers).toBeLessThan(moving.numbers);
    audio.dispose();
  });
});

describe('events', () => {
  it('triggers one shift sound per gear change, however it is reported', async () => {
    const { audio, ctx } = await started();
    const source = audioInternals(audio)!.engineSource()!;
    const shift = vi.spyOn(source, 'shift');
    const step = (f: AudioFrame): void => {
      ctx.currentTime += 0.016;
      audio.update(f);
    };
    step(frame({ gear: 2, rpm01: 0.9, throttle: 1 }));
    expect(shift).not.toHaveBeenCalled(); // the first frame only records the gear

    // 1. a gear change alone
    step(frame({ gear: 3, rpm01: 0.65, throttle: 1 }));
    expect(shift).toHaveBeenCalledTimes(1);
    expect(shift.mock.calls[0]![0]).toBe(1);

    // 2. gearShift() and the gear change in the same frame: still one
    ctx.currentTime += 1;
    audio.gearShift();
    step(frame({ gear: 4, rpm01: 0.5, throttle: 1 }));
    expect(shift).toHaveBeenCalledTimes(2);

    // 3. gearShift() a frame after the gear already changed: the same shift
    ctx.currentTime += 1;
    step(frame({ gear: 3, rpm01: 0.7, throttle: 0 }));
    expect(shift).toHaveBeenCalledTimes(3);
    expect(shift.mock.calls[2]![0]).toBe(-1);
    audio.gearShift(-1);
    step(frame({ gear: 3, rpm01: 0.7, throttle: 0 }));
    expect(shift).toHaveBeenCalledTimes(3);

    // 4. gearShift() with no gear tracking: direction from the argument, or from where the revs went
    ctx.currentTime += 1;
    audio.gearShift(1);
    step(frame({ gear: 3, rpm01: 0.5 }));
    expect(shift).toHaveBeenCalledTimes(4);
    expect(shift.mock.calls[3]![0]).toBe(1);
    ctx.currentTime += 1;
    audio.gearShift();
    step(frame({ gear: 3, rpm01: 0.8 }));
    expect(shift.mock.calls[4]![0]).toBe(-1);

    // 5. a quick cascade of real gear changes is not swallowed
    ctx.currentTime += 1;
    step(frame({ gear: 4 }));
    step(frame({ gear: 5 }));
    step(frame({ gear: 6 }));
    expect(shift).toHaveBeenCalledTimes(8);

    // 6. selecting reverse at a standstill, and a forward gear after it, is not a shift sound
    ctx.currentTime += 1;
    step(frame({ gear: -1, rpm01: 0 }));
    step(frame({ gear: 1, rpm01: 0 }));
    expect(shift).toHaveBeenCalledTimes(8);

    // 7. a gearbox that reports neutral while it changes gear: one shift, when the new gear arrives
    ctx.currentTime += 1;
    step(frame({ gear: 3, rpm01: 0.8, throttle: 1 }));
    expect(shift).toHaveBeenCalledTimes(9); // 1 -> 3 directly
    ctx.currentTime += 1;
    step(frame({ gear: 3, rpm01: 0.85, throttle: 1 }));
    step(frame({ gear: 0, rpm01: 0.8, throttle: 1 }));
    step(frame({ gear: 0, rpm01: 0.7, throttle: 1 }));
    expect(shift).toHaveBeenCalledTimes(9);
    step(frame({ gear: 4, rpm01: 0.6, throttle: 1 }));
    expect(shift).toHaveBeenCalledTimes(10);
    expect(shift.mock.calls[9]![0]).toBe(1);
    // and down again through neutral
    ctx.currentTime += 1;
    step(frame({ gear: 4, rpm01: 0.6 }));
    step(frame({ gear: 0, rpm01: 0.6 }));
    step(frame({ gear: 3, rpm01: 0.75 }));
    expect(shift).toHaveBeenCalledTimes(11);
    expect(shift.mock.calls[10]![0]).toBe(-1);
    // back into the same gear after neutral is no shift
    ctx.currentTime += 1;
    step(frame({ gear: 3, rpm01: 0.5 }));
    step(frame({ gear: 0, rpm01: 0.5 }));
    step(frame({ gear: 3, rpm01: 0.5 }));
    expect(shift).toHaveBeenCalledTimes(11);
    // nor is a different gear after a long stay in neutral (the car was parked, not shifting)
    step(frame({ gear: 0, rpm01: 0 }));
    ctx.currentTime += 3;
    step(frame({ gear: 1, rpm01: 0 }));
    expect(shift).toHaveBeenCalledTimes(11);
    audio.dispose();
  });

  it('plays impacts and UI sounds as one-shot sources', async () => {
    const { audio, ctx } = await started();
    const sources = (): number => ctx.created.bufferSource ?? 0;
    const base = sources();
    audio.impact(0.1);
    const light = sources() - base;
    ctx.currentTime += 1;
    audio.impact(1);
    const heavy = sources() - base - light;
    // a wreck layers more sounds than a tap
    expect(light).toBeGreaterThanOrEqual(1);
    expect(heavy).toBeGreaterThan(light);
    // a burst of contacts from one crash is one sound unless a later one is clearly harder
    const afterHeavy = sources();
    ctx.currentTime += 0.02;
    audio.impact(1);
    audio.impact(0.5);
    expect(sources()).toBe(afterHeavy);
    // negligible touches make no sound; garbage is ignored
    ctx.currentTime += 1;
    audio.impact(0.001);
    audio.impact(Number.NaN);
    expect(sources()).toBe(afterHeavy);

    ctx.currentTime += 1;
    audio.ui('click');
    expect(sources()).toBe(afterHeavy + 1);
    audio.ui('click'); // same instant: debounced
    expect(sources()).toBe(afterHeavy + 1);
    ctx.currentTime += 0.2;
    audio.ui('confirm');
    ctx.currentTime += 0.2;
    audio.ui('back');
    audio.ui('explode' as never);
    expect(sources()).toBe(afterHeavy + 3);
    // a hit on one side of the car goes through that side's panner; a central one does not
    const fedPanners = (): number => ctx.nodes.filter((n) => n.kind === 'gain' && n.outputs.some((o) => o instanceof FakeNode && o.kind === 'panner' && Math.abs((o.pan as FakeParam).value) === 0.75)).length;
    const before = fedPanners();
    ctx.currentTime += 1;
    audio.impact(0.6, -1);
    const left = fedPanners() - before;
    expect(left).toBeGreaterThanOrEqual(3);
    ctx.currentTime += 1;
    audio.impact(0.6, 0);
    expect(fedPanners() - before).toBe(left);
    audio.impact(0.6, Number.NaN);
    // finished one-shots let go of their nodes
    const shot = ctx.nodes.filter((n) => n.kind === 'bufferSource' && n.loop === false).pop()!;
    expect(shot.outputs.length).toBe(1);
    (shot.onended as () => void)();
    expect(shot.outputs.length).toBe(0);
    audio.dispose();
  });

  it('sets master volume and mute on the last gain before the output', async () => {
    const { audio, ctx } = await started({ masterVolume: 0.5 });
    const master = ctx.nodes.find((n) => n.outputs.includes(ctx.destination) && n.kind === 'gain')!.gain as FakeParam;
    expect(master.value).toBeCloseTo(volumeToGain(0.5), 9);
    audio.setMasterVolume(1);
    expect(master.value).toBe(1);
    expect(audio.masterVolume).toBe(1);
    audio.setMasterVolume(7);
    expect(audio.masterVolume).toBe(1);
    audio.setMasterVolume(Number.NaN);
    expect(audio.masterVolume).toBe(0);
    expect(master.value).toBe(0);
    audio.setMasterVolume(0.8);
    audio.setMuted(true);
    expect(audio.muted).toBe(true);
    expect(master.value).toBe(0);
    audio.setMuted(false);
    expect(master.value).toBeCloseTo(0.64, 9);
    expect(MASTER.ceilingLin).toBeLessThan(1);
    audio.dispose();
  });

  it('balances four buses under the master volume', async () => {
    const { audio, ctx } = await started({ volumes: { ambience: 0.5 } });
    // a volume given at creation is in place from the start
    expect(audio.volume('ambience')).toBe(0.5);
    expect(audio.volume('engine')).toBe(1);
    const at = (value: number): number => ctx.params().filter((p) => p.name === 'gain' && p.param.events.some((e) => e.type === 'target') && Math.abs(p.param.value - value) < 1e-9).length;
    // the forest: its dry signal and its share of the reverb
    expect(at(volumeToGain(0.5))).toBe(2);
    audio.setVolume('engine', 0.7);
    expect(audio.volume('engine')).toBe(0.7);
    // the engine: its exterior and its cockpit mix
    expect(at(volumeToGain(0.7))).toBe(2);
    audio.setVolume('effects', 0.3);
    // tyres and wind outside and in the cabin, and impacts
    expect(at(volumeToGain(0.3))).toBe(5);
    audio.setVolume('ui', 0.6);
    expect(at(volumeToGain(0.6))).toBe(1);
    // clamped, and nonsense is ignored
    audio.setVolume('engine', 7);
    expect(audio.volume('engine')).toBe(1);
    audio.setVolume('engine', Number.NaN);
    expect(audio.volume('engine')).toBe(0);
    audio.setVolume('drums' as never, 0.5);
    expect(audio.volume('drums' as never)).toBe(0);
    // master volume is untouched by all of it
    const master = ctx.nodes.find((n) => n.outputs.includes(ctx.destination) && n.kind === 'gain')!.gain as FakeParam;
    expect(master.value).toBeCloseTo(volumeToGain(MASTER.defaultVolume), 9);
    audio.dispose();
  });

  it('pauses the car and leaves the forest and the interface sounding', async () => {
    const { audio, ctx } = await started();
    ctx.currentTime = 2;
    audio.update(frame());
    const gates = paramsWithEvent(ctx, (e) => e.type === 'target' && e.value === 0 && Math.abs(e.time - (2 + WATCHDOG.holdS)) < 1e-9);
    expect(gates.length).toBe(2);
    expect(audio.paused).toBe(false);
    ctx.currentTime = 2.05;
    audio.setPaused(true);
    expect(audio.paused).toBe(true);
    for (const gate of gates) {
      const last = gate.events[gate.events.length - 1]!;
      // shut now, quickly, and with nothing left scheduled that would open it again
      expect(last).toMatchObject({ type: 'target', value: 0, time: 2.05 });
      expect(gate.events[gate.events.length - 2]!.type).toBe('cancel');
    }
    expect(PAUSE_FADE_S * 3).toBeLessThanOrEqual(0.08);
    // a game that keeps calling update() while paused does not bring the car back
    const calls = gates.map((g) => g.calls);
    for (let k = 0; k < 60; k++) {
      ctx.currentTime += 1 / 60;
      audio.update(frame({ rpm01: 0.5 + 0.005 * k }));
    }
    expect(gates.map((g) => g.calls)).toEqual(calls);
    // menu sounds still play, and the forest was never behind the gate
    const sources = ctx.created.bufferSource ?? 0;
    audio.ui('confirm');
    expect(ctx.created.bufferSource).toBe(sources + 1);
    // pausing twice changes nothing
    audio.setPaused(true);
    expect(gates.map((g) => g.calls)).toEqual(calls);
    // resume: the next frame opens the gate again
    audio.setPaused(false);
    expect(audio.paused).toBe(false);
    ctx.currentTime += 1 / 60;
    audio.update(frame());
    for (const gate of gates) expect(gate.events.some((e) => e.type === 'target' && e.value === 1 && e.time === ctx.currentTime)).toBe(true);
    audio.dispose();
  });

  it('starts paused when it was paused before the first resume', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1 });
    audio.setPaused(true);
    await audio.resume();
    ctx.currentTime = 1;
    audio.update(frame());
    // no gate was opened
    expect(paramsWithEvent(ctx, (e) => e.type === 'target' && e.value === 1 && e.time === 1).length).toBe(0);
    audio.dispose();
  });

  it('takes another car without rebuilding anything but the engine', async () => {
    const { audio, ctx } = await started({ voice: 'i6-turbo' });
    expect(audio.voice).toBe('i6-turbo');
    const first = audioInternals(audio)!.engineSource()!;
    const disposed = vi.spyOn(first, 'dispose');
    const nodes = ctx.nodes.length;
    const convolvers = ctx.created.convolver;
    // the same car again: nothing happens
    audio.setCar({ voice: 'i6-turbo' });
    expect(audioInternals(audio)!.engineSource()).toBe(first);
    // the hypercar: a twelve from 950 to 11 000 rpm
    audio.setCar({ voice: 'v12-na', idleRpm: 950, redlineRpm: 11000 });
    expect(audio.voice).toBe('v12-na');
    expect(disposed).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    const second = audioInternals(audio)!.engineSource()!;
    expect(second).not.toBe(first);
    expect(audio.engine).toBe('fallback');
    // only an engine was added: the mixer, the reverb and the layers are the ones from before
    expect(ctx.nodes.length).toBeGreaterThan(nodes);
    expect(ctx.created.convolver).toBe(convolvers);
    // frames now drive the new engine
    const set = vi.spyOn(second, 'set');
    ctx.currentTime += 0.016;
    audio.update(frame({ rpm01: 0.5, throttle: 0.4, limiter: true }));
    expect(set).toHaveBeenCalledWith(0.5, 0.4, true, ctx.currentTime);
    // only the rev range changing is a new engine too (it is built for its range), an unknown voice is not
    audio.setCar({ idleRpm: 1000, redlineRpm: 9000 });
    await Promise.resolve();
    await Promise.resolve();
    expect(audioInternals(audio)!.engineSource()).not.toBe(second);
    const third = audioInternals(audio)!.engineSource()!;
    audio.setCar({ voice: 'steam' as never, idleRpm: 1000, redlineRpm: 9000 });
    expect(audioInternals(audio)!.engineSource()).toBe(third);
    expect(audio.voice).toBe('v12-na');
    // burble goes to whichever engine is in
    const burble = vi.spyOn(third, 'setBurble');
    audio.setBurble(0.15);
    expect(burble).toHaveBeenCalledWith(0.15, ctx.currentTime);
    audio.dispose();
    audio.setCar({ voice: 'i6-turbo' });
    expect(audio.voice).toBe('v12-na');
  });

  it('builds its first engine for the car it was told about before the first resume', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1 });
    audio.setCar({ voice: 'v12-na', idleRpm: 950, redlineRpm: 11000 });
    await audio.resume();
    expect(audio.voice).toBe('v12-na');
    expect(audio.engine).toBe('fallback');
    audio.dispose();
  });

  it('starts muted when asked to, and remembers settings made before the first resume', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), muted: true });
    audio.setMasterVolume(0.6);
    audio.setAmbience('off');
    await audio.resume();
    const master = ctx.nodes.find((n) => n.outputs.includes(ctx.destination) && n.kind === 'gain')!.gain as FakeParam;
    expect(master.value).toBe(0);
    audio.setMuted(false);
    expect(master.value).toBeCloseTo(0.36, 9);
    audio.setAmbience('forest');
    audio.dispose();
  });
});

describe('suspend, resume, dispose', () => {
  beforeEach(() => vi.useFakeTimers());

  it('fades out before suspending and fades back in on resume', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1, pauseWhenHidden: false });
    await audio.resume();
    const master = ctx.nodes.find((n) => n.outputs.includes(ctx.destination) && n.kind === 'gain')!.gain as FakeParam;
    expect(ctx.state).toBe('running');
    const done = audio.suspend();
    // the gain goes down first; the context is still running for the length of the fade
    expect(master.value).toBe(0);
    expect(ctx.suspendCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(ctx.suspendCalls).toBe(1);
    expect(audio.state).toBe('suspended');
    await audio.resume();
    expect(audio.state).toBe('running');
    expect(master.value).toBeCloseTo(volumeToGain(MASTER.defaultVolume), 9);
    audio.dispose();
  });

  it('a resume during the fade cancels the suspend, and whoever awaited the suspend is let go', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1, pauseWhenHidden: false });
    await audio.resume();
    let settled = false;
    const suspending = audio.suspend().then(() => {
      settled = true;
    });
    await audio.resume();
    // the promise settles at once: a pause flow that awaits it cannot hang
    await suspending;
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(ctx.suspendCalls).toBe(0);
    expect(audio.state).toBe('running');
    const master = ctx.nodes.find((n) => n.outputs.includes(ctx.destination) && n.kind === 'gain')!.gain as FakeParam;
    expect(master.value).toBeGreaterThan(0);
    audio.dispose();
  });

  it('settles a pending suspend when the handle is disposed or suspended again', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1, pauseWhenHidden: false });
    await audio.resume();
    const results: string[] = [];
    const first = audio.suspend().then(() => results.push('first'));
    // a second suspend takes the place of the first: both settle, the context is suspended once
    const second = audio.suspend().then(() => results.push('second'));
    await first;
    expect(results).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(results).toEqual(['first', 'second']);
    expect(ctx.suspendCalls).toBe(1);
    // suspended already: nothing to wait for
    await audio.suspend();
    await audio.resume();
    const third = audio.suspend().then(() => results.push('third'));
    audio.dispose();
    await third;
    expect(results).toEqual(['first', 'second', 'third']);
    await vi.advanceTimersByTimeAsync(500);
    expect(ctx.suspendCalls).toBe(1);
  });

  it('keeps the birds singing from its own clock when no frames arrive', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1, pauseWhenHidden: false });
    await audio.resume();
    const curves = (): number => ctx.params().reduce((n, p) => n + p.param.events.filter((e) => e.type === 'curve').length, 0);
    expect(curves()).toBe(0);
    for (let s = 0; s < 40; s++) {
      ctx.currentTime += 0.5;
      await vi.advanceTimersByTimeAsync(500);
    }
    // twenty seconds on the title screen: a few phrases, each a pitch curve for the voice, the same
    // curve for the band of breath around it, and a loudness curve
    const sung = curves();
    expect(sung).toBeGreaterThanOrEqual(6);
    expect(sung % 3).toBe(0);
    expect(audioInternals(audio)!.graph()!.birdsHealthy).toBe(true);
    // turning the ambience off stops new phrases
    audio.setAmbience('off');
    for (let s = 0; s < 40; s++) {
      ctx.currentTime += 0.5;
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(curves()).toBe(sung);
    audio.dispose();
  });

  it('is inert after dispose()', async () => {
    const ctx = new FakeAudioContext();
    const audio = createAudio({ context: asAudioContext(ctx), seed: 1 });
    await audio.resume();
    audio.dispose();
    audio.dispose();
    const calls = ctx.paramCalls;
    const nodes = ctx.nodes.length;
    ctx.currentTime += 1;
    audio.update(frame({ rpm01: 0.9 }));
    audio.impact(1);
    audio.ui('click');
    audio.gearShift();
    audio.setMuted(true);
    audio.setMasterVolume(0.2);
    audio.setAmbience('off');
    await audio.resume();
    await audio.suspend();
    expect(ctx.paramCalls).toBe(calls);
    expect(ctx.nodes.length).toBe(nodes);
    expect(audio.state).toBe('closed');
    expect(audio.engine).toBe('none');
    await vi.advanceTimersByTimeAsync(2000);
    expect(ctx.paramCalls).toBe(calls);
  });
});

describe('parameter smoothing', () => {
  it('schedules only meaningful changes and never a non-finite value', () => {
    const ctx = new FakeAudioContext();
    const param = new FakeParam(ctx, 0);
    const s = new Smooth(param as unknown as AudioParam, 1, 0.05);
    expect(param.value).toBe(1);
    const base = param.calls;
    s.set(1, 0);
    s.set(1.001, 0); // inside the tolerance
    expect(param.calls).toBe(base);
    s.set(1.2, 0.1);
    expect(param.calls).toBe(base + 1);
    expect(s.target).toBe(1.2);
    s.set(Number.NaN, 0.2);
    s.set(Number.POSITIVE_INFINITY, 0.2);
    s.jump(Number.NaN, 0.2);
    s.glide(Number.NaN, 0.2, 0.1);
    expect(param.calls).toBe(base + 1);
    s.jump(0, 0.3);
    expect(param.value).toBe(0);
    expect(param.events.slice(-2).map((e) => e.type)).toEqual(['cancel', 'set']);
    // small absolute values still register against zero
    s.set(0.001, 0.4);
    expect(s.target).toBe(0.001);
    s.glide(0.5, 0.5, 0.2);
    expect(s.target).toBe(0.5);
    expect(rpmTo01(4000)).toBeCloseTo(0.5, 6);
  });
});
