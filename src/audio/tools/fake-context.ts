/**
 * A stand-in for the Web Audio API, just deep enough to build the whole audio graph in Node.
 * It makes no sound; it records what was created and what every AudioParam was asked to do, and
 * (like the real thing) it throws on non-finite parameter values. Unit tests use it to check the
 * handle's lifecycle and the mixer's decisions. Development tooling.
 */

export interface ParamEvent {
  type: 'value' | 'set' | 'target' | 'linear' | 'exponential' | 'curve' | 'cancel';
  value: number;
  time: number;
}

export class FakeParam {
  /** every scheduling call, oldest first (only while the context is recording) */
  readonly events: ParamEvent[] = [];
  /** scheduling calls since creation */
  calls = 0;
  private current: number;
  private readonly owner: FakeAudioContext;

  constructor(owner: FakeAudioContext, initial: number) {
    this.owner = owner;
    this.current = initial;
  }

  private note(type: ParamEvent['type'], value: number, time: number): this {
    if (!Number.isFinite(value) || !Number.isFinite(time)) throw new TypeError(`non-finite AudioParam ${type}: ${value} at ${time}`);
    this.calls++;
    this.owner.paramCalls++;
    if (this.owner.recording) this.events.push({ type, value, time });
    return this;
  }

  /** the most recent target: what the parameter will settle on */
  get value(): number {
    return this.current;
  }

  set value(v: number) {
    if (!Number.isFinite(v)) throw new TypeError(`non-finite AudioParam value: ${v}`);
    this.current = v;
    if (this.owner.recording) this.events.push({ type: 'value', value: v, time: this.owner.currentTime });
  }

  setValueAtTime(value: number, time: number): this {
    this.note('set', value, time);
    this.current = value;
    return this;
  }

  setTargetAtTime(value: number, time: number, timeConstant: number): this {
    if (!(timeConstant >= 0)) throw new RangeError('time constant must be >= 0');
    this.note('target', value, time);
    this.current = value;
    return this;
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.note('linear', value, time);
    this.current = value;
    return this;
  }

  exponentialRampToValueAtTime(value: number, time: number): this {
    if (value === 0) throw new RangeError('exponential ramp to zero');
    this.note('exponential', value, time);
    this.current = value;
    return this;
  }

  setValueCurveAtTime(values: ArrayLike<number>, time: number, duration: number): this {
    if (values.length < 2) throw new DOMException('curve needs at least two points', 'InvalidStateError');
    if (!(duration > 0)) throw new RangeError('curve duration must be > 0');
    this.note('curve', values[values.length - 1]!, time);
    this.current = values[values.length - 1]!;
    return this;
  }

  cancelScheduledValues(time: number): this {
    return this.note('cancel', this.current, time);
  }
}

export class FakeNode {
  readonly kind: string;
  readonly context: FakeAudioContext;
  /** nodes and params this node feeds */
  readonly outputs: (FakeNode | FakeParam)[] = [];
  [key: string]: unknown;

  constructor(context: FakeAudioContext, kind: string) {
    this.context = context;
    this.kind = kind;
  }

  connect(destination: FakeNode | FakeParam): FakeNode | FakeParam {
    this.outputs.push(destination);
    return destination;
  }

  disconnect(destination?: FakeNode | FakeParam): void {
    if (destination === undefined) {
      this.outputs.length = 0;
      return;
    }
    const index = this.outputs.indexOf(destination);
    if (index >= 0) this.outputs.splice(index, 1);
  }
}

class FakeBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  private readonly channels: Float32Array[];

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = [];
    for (let c = 0; c < channels; c++) this.channels.push(new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    const data = this.channels[channel];
    if (!data) throw new RangeError('no such channel');
    return data;
  }
}

/**
 * Behaves like a live AudioContext by default (`resume`, `suspend`, `close`, a `state`); pass
 * `{ offline: true }` for the shape of an OfflineAudioContext instead.
 */
export class FakeAudioContext {
  readonly sampleRate: number;
  readonly destination: FakeNode;
  /** advance it by hand to move the audio clock */
  currentTime = 0;
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  /** when false, params keep counting calls but stop storing events (allocation tests) */
  recording = true;
  /** all AudioParam scheduling calls on this context */
  paramCalls = 0;
  /** how many nodes of each kind were created */
  readonly created: Record<string, number> = {};
  readonly nodes: FakeNode[] = [];
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;
  /** present only when the test asks for worklet support */
  audioWorklet?: { addModule(url: string): Promise<void> };
  startRendering?: () => Promise<unknown>;
  onstatechange: (() => void) | null = null;

  constructor(options: { sampleRate?: number; offline?: boolean; running?: boolean } = {}) {
    this.sampleRate = options.sampleRate ?? 48000;
    this.destination = this.node('destination');
    if (options.running) this.state = 'running';
    if (options.offline) this.startRendering = () => Promise.resolve(null);
  }

  private node(kind: string, params: Record<string, number> = {}, extra: Record<string, unknown> = {}): FakeNode {
    const n = new FakeNode(this, kind);
    for (const name of Object.keys(params)) n[name] = new FakeParam(this, params[name]!);
    Object.assign(n, extra);
    this.created[kind] = (this.created[kind] ?? 0) + 1;
    this.nodes.push(n);
    return n;
  }

  private source(kind: string, params: Record<string, number>, extra: Record<string, unknown> = {}): FakeNode {
    const n = this.node(kind, params, { started: false, stopped: false, onended: null, ...extra });
    n.start = (): void => {
      if (n.started) throw new DOMException('cannot start twice', 'InvalidStateError');
      n.started = true;
    };
    n.stop = (): void => {
      n.stopped = true;
    };
    return n;
  }

  resume(): Promise<void> {
    this.resumeCalls++;
    if (this.state !== 'closed') this.state = 'running';
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.suspendCalls++;
    if (this.state !== 'closed') this.state = 'suspended';
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls++;
    this.state = 'closed';
    return Promise.resolve();
  }

  createGain(): FakeNode {
    return this.node('gain', { gain: 1 });
  }

  createBiquadFilter(): FakeNode {
    return this.node('biquad', { frequency: 350, Q: 1, gain: 0, detune: 0 }, { type: 'lowpass' });
  }

  createDelay(maxDelayTime = 1): FakeNode {
    return this.node('delay', { delayTime: 0 }, { maxDelayTime });
  }

  createStereoPanner(): FakeNode {
    return this.node('panner', { pan: 0 });
  }

  createDynamicsCompressor(): FakeNode {
    return this.node('compressor', { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }, { reduction: 0 });
  }

  createWaveShaper(): FakeNode {
    return this.node('shaper', {}, { curve: null, oversample: 'none' });
  }

  createConvolver(): FakeNode {
    return this.node('convolver', {}, { buffer: null, normalize: true });
  }

  createChannelMerger(inputs = 6): FakeNode {
    return this.node('merger', {}, { numberOfInputs: inputs });
  }

  createChannelSplitter(outputs = 6): FakeNode {
    return this.node('splitter', {}, { numberOfOutputs: outputs });
  }

  createAnalyser(): FakeNode {
    return this.node('analyser', {}, { fftSize: 2048 });
  }

  createOscillator(): FakeNode {
    const n = this.source('oscillator', { frequency: 440, detune: 0 }, { type: 'sine' });
    n.setPeriodicWave = (): void => {};
    return n;
  }

  createConstantSource(): FakeNode {
    return this.source('constant', { offset: 1 });
  }

  createBufferSource(): FakeNode {
    return this.source('bufferSource', { playbackRate: 1, detune: 0 }, { buffer: null, loop: false });
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    if (!(length > 0) || !(sampleRate >= 3000)) throw new DOMException('bad buffer', 'NotSupportedError');
    this.created.buffer = (this.created.buffer ?? 0) + 1;
    return new FakeBuffer(channels, length, sampleRate);
  }

  createPeriodicWave(real: ArrayLike<number>, imag: ArrayLike<number>): object {
    if (real.length !== imag.length || real.length < 2) throw new DOMException('bad wave', 'IndexSizeError');
    this.created.periodicWave = (this.created.periodicWave ?? 0) + 1;
    return { length: real.length };
  }

  /** every param on every node, with the node kind and the param name */
  params(): { node: FakeNode; name: string; param: FakeParam }[] {
    const out: { node: FakeNode; name: string; param: FakeParam }[] = [];
    for (const node of this.nodes) {
      for (const name of Object.keys(node)) {
        const value = node[name];
        if (value instanceof FakeParam) out.push({ node, name, param: value });
      }
    }
    return out;
  }
}

/** The fake, typed as the real interface so it can be handed to `createAudio({ context })`. */
export function asAudioContext(fake: FakeAudioContext): AudioContext {
  return fake as unknown as AudioContext;
}
