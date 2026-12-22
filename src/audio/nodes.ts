/**
 * Small helpers for building the Web Audio graph and for driving AudioParams from the game loop
 * without allocating and without flooding the automation timelines.
 */

export function gainNode(ctx: BaseAudioContext, value = 1): GainNode {
  const node = ctx.createGain();
  node.gain.value = value;
  return node;
}

export function biquad(ctx: BaseAudioContext, type: BiquadFilterType, hz: number, q = Math.SQRT1_2, gainDb = 0): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = Math.min(hz, ctx.sampleRate * 0.47);
  node.Q.value = q;
  node.gain.value = gainDb;
  return node;
}

/** Connect nodes in series and return the last one. */
export function chain(first: AudioNode, ...rest: AudioNode[]): AudioNode {
  let node = first;
  for (const next of rest) {
    node.connect(next);
    node = next;
  }
  return node;
}

export function monoBuffer(ctx: BaseAudioContext, data: Float32Array, sampleRate: number): AudioBuffer {
  const buffer = ctx.createBuffer(1, Math.max(1, data.length), sampleRate);
  buffer.getChannelData(0).set(data);
  return buffer;
}

export function stereoBuffer(ctx: BaseAudioContext, left: Float32Array, right: Float32Array, sampleRate: number): AudioBuffer {
  const buffer = ctx.createBuffer(2, Math.max(1, left.length), sampleRate);
  buffer.getChannelData(0).set(left);
  buffer.getChannelData(1).set(right);
  return buffer;
}

/** A looping buffer source, already started, optionally from an offset into the loop. */
export function loopSource(ctx: BaseAudioContext, buffer: AudioBuffer, playbackRate = 1, offsetSeconds = 0): AudioBufferSourceNode {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.playbackRate.value = playbackRate;
  source.start(0, offsetSeconds % buffer.duration);
  return source;
}

/** Sample rate given to the slow-random control buffers (any rate every browser accepts will do). */
export const LFO_BUFFER_RATE = 22050;

export function lfoBuffer(ctx: BaseAudioContext, curve: Float32Array): AudioBuffer {
  return monoBuffer(ctx, curve, LFO_BUFFER_RATE);
}

/**
 * A slow control signal: a short buffer of smooth random values played far below its nominal
 * rate, so that one pass through it takes `periodSeconds`. Connect it (through a gain that sets
 * the depth) to an AudioParam. No script runs; the browser interpolates between the points.
 */
export function lfoSource(ctx: BaseAudioContext, buffer: AudioBuffer, periodSeconds: number, phase01 = 0): AudioBufferSourceNode {
  return loopSource(ctx, buffer, buffer.duration / periodSeconds, (phase01 % 1) * buffer.duration);
}

/**
 * Drives one AudioParam towards targets set from the game loop. A new target is scheduled only
 * when it differs from the last one by more than a tolerance (1 % by default, under 0.1 dB for a
 * gain), so steady driving costs nothing, and every change glides with a short time constant
 * instead of stepping at the frame rate.
 */
export class Smooth {
  private readonly param: AudioParam;
  private readonly tau: number;
  private readonly relative: number;
  private readonly absolute: number;
  private last: number;

  constructor(param: AudioParam, initial: number, tau: number, relative = 0.01, absolute = 1e-5) {
    this.param = param;
    this.tau = tau;
    this.relative = relative;
    this.absolute = absolute;
    this.last = initial;
    param.value = initial;
  }

  get target(): number {
    return this.last;
  }

  set(value: number, now: number): void {
    if (!(value - value === 0)) return; // NaN or infinite: AudioParams throw on those
    const last = this.last;
    const delta = value > last ? value - last : last - value;
    const scale = (value < 0 ? -value : value) > (last < 0 ? -last : last) ? (value < 0 ? -value : value) : last < 0 ? -last : last;
    if (delta > this.absolute + this.relative * scale) {
      this.param.setTargetAtTime(value, now, this.tau);
      this.last = value;
    }
  }

  /** Glide to `value` with a time constant of its own (fades). Always scheduled. */
  glide(value: number, now: number, tau: number): void {
    if (!(value - value === 0)) return;
    this.param.setTargetAtTime(value, now, tau);
    this.last = value;
  }

  /** Change at once (camera cut, reset). */
  jump(value: number, now: number): void {
    if (!(value - value === 0)) return;
    this.param.cancelScheduledValues(now);
    this.param.setValueAtTime(value, now);
    this.last = value;
  }
}

/** Time-constant classes of a `ParamBank` (seconds). Literal constants in the flush loop. */
export const TAU_SNAP = 0; // 0.012
export const TAU_FAST = 1; // 0.035
export const TAU_QUICK = 2; // 0.05
export const TAU_MEDIUM = 3; // 0.07
export const TAU_SLOW = 4; // 0.1
export type TauClass = typeof TAU_SNAP | typeof TAU_FAST | typeof TAU_QUICK | typeof TAU_MEDIUM | typeof TAU_SLOW;

/**
 * The per-frame parameters of the graph, driven without creating objects.
 *
 * Targets are written into a Float64Array (`next[slot] = value`): no call, so nothing for the
 * JavaScript engine to box. `flush()` then walks the slots once per frame and schedules only the
 * ones that moved by more than their tolerance, gliding with one of a few fixed time constants
 * (literals, so they cost nothing to pass either). When the car's state is steady a frame makes
 * no Web Audio calls at all; when it moves, each call that is really needed costs the VM one
 * boxed number and nothing else.
 */
export class ParamBank {
  /** write targets here, by slot */
  next = new Float64Array(64);
  private last = new Float64Array(64);
  private relative = new Float64Array(64);
  private absolute = new Float64Array(64);
  private tau = new Uint8Array(64);
  private readonly params: AudioParam[] = [];
  private count = 0;

  /** Register a parameter; returns its slot. Sets the parameter to `initial` at once. */
  add(param: AudioParam, initial: number, tau: TauClass, relative = 0.01, absolute = 1e-5): number {
    const slot = this.count++;
    if (slot >= this.next.length) {
      const grow = <T extends Float64Array | Uint8Array>(old: T, make: (n: number) => T): T => {
        const bigger = make(old.length * 2);
        bigger.set(old);
        return bigger;
      };
      this.next = grow(this.next, (n) => new Float64Array(n));
      this.last = grow(this.last, (n) => new Float64Array(n));
      this.relative = grow(this.relative, (n) => new Float64Array(n));
      this.absolute = grow(this.absolute, (n) => new Float64Array(n));
      this.tau = grow(this.tau, (n) => new Uint8Array(n));
    }
    this.params.push(param);
    this.next[slot] = initial;
    this.last[slot] = initial;
    this.relative[slot] = relative;
    this.absolute[slot] = absolute;
    this.tau[slot] = tau;
    param.value = initial;
    return slot;
  }

  /** Schedule every target that moved. Call once per frame, after the targets are written. */
  flush(now: number): void {
    const n = this.count;
    const next = this.next;
    const last = this.last;
    const relative = this.relative;
    const absolute = this.absolute;
    const tau = this.tau;
    const params = this.params;
    for (let i = 0; i < n; i++) {
      const v = next[i]!;
      const l = last[i]!;
      const delta = v > l ? v - l : l - v;
      const av = v < 0 ? -v : v;
      const al = l < 0 ? -l : l;
      // NaN fails this comparison and is skipped; infinity is caught just below
      if (delta > absolute[i]! + relative[i]! * (av > al ? av : al)) {
        if (v - v !== 0) {
          next[i] = l;
          continue;
        }
        last[i] = v;
        const param = params[i]!;
        switch (tau[i]) {
          case TAU_SNAP:
            param.setTargetAtTime(v, now, 0.012);
            break;
          case TAU_FAST:
            param.setTargetAtTime(v, now, 0.035);
            break;
          case TAU_QUICK:
            param.setTargetAtTime(v, now, 0.05);
            break;
          case TAU_MEDIUM:
            param.setTargetAtTime(v, now, 0.07);
            break;
          default:
            param.setTargetAtTime(v, now, 0.1);
        }
      }
    }
  }

  /** Change one parameter at once (camera cut), at `when`. */
  jump(slot: number, value: number, when: number): void {
    if (!(value - value === 0)) return;
    const param = this.params[slot];
    if (!param) return;
    param.cancelScheduledValues(when);
    param.setValueAtTime(value, when);
    this.next[slot] = value;
    this.last[slot] = value;
  }

  /** The value a slot was last scheduled to. */
  target(slot: number): number {
    return this.last[slot] ?? 0;
  }
}
