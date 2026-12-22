/**
 * Main-thread side of the AudioWorklet engine: loads the processor script, creates the node and
 * exposes its four output channels as stems.
 */
import { clamp01 } from '../mapping';
import { gainNode } from '../nodes';
import type { EngineOptions, EngineSource } from './source';
import { VOICES, isVoiceId } from './voices';
import { ENGINE_PROCESSOR_NAME } from './worklet-name';
import { ENGINE_WORKLET_URL } from './worklet-url';

/** contexts whose worklet module is loaded (addModule must run once per context) */
const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

export function workletSupported(ctx: BaseAudioContext): boolean {
  return typeof AudioWorkletNode !== 'undefined' && typeof ctx.audioWorklet?.addModule === 'function';
}

/**
 * Resolves with the engine once the processor script is loaded. Rejects if AudioWorklet is
 * missing, the script cannot be fetched, or the node cannot be constructed; the caller then
 * builds the oscillator fallback.
 */
export async function createWorkletEngine(ctx: BaseAudioContext, options: EngineOptions, onProcessorError?: () => void): Promise<EngineSource> {
  if (!workletSupported(ctx)) throw new Error('AudioWorklet is not available');
  let pending = loaded.get(ctx);
  if (!pending) {
    pending = ctx.audioWorklet.addModule(ENGINE_WORKLET_URL);
    loaded.set(ctx, pending);
    pending.catch(() => loaded.delete(ctx));
  }
  await pending;

  const node = new AudioWorkletNode(ctx, ENGINE_PROCESSOR_NAME, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [4],
    // the id is enough for a built-in voice (the processor script carries them); anything else travels whole
    processorOptions: { voice: isVoiceId(options.voice.id) && VOICES[options.voice.id] === options.voice ? options.voice.id : options.voice, seed: options.seed, idleRpm: options.idleRpm, redlineRpm: options.redlineRpm, profile: options.onLoad !== undefined },
  });
  const onLoad = options.onLoad;
  if (onLoad) {
    node.port.onmessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; load?: number } | null;
      if (data && data.type === 'load' && typeof data.load === 'number') onLoad(data.load);
    };
  }
  const rpmParam = node.parameters.get('rpm01');
  const throttleParam = node.parameters.get('throttle');
  const burbleParam = node.parameters.get('burble');
  const limiterParam = node.parameters.get('limiter');
  const shiftParam = node.parameters.get('shift');
  if (!rpmParam || !throttleParam || !burbleParam || !limiterParam || !shiftParam) {
    node.disconnect();
    throw new Error('engine processor is missing its parameters');
  }
  if (onProcessorError) node.onprocessorerror = (): void => onProcessorError();

  const splitter = ctx.createChannelSplitter(4);
  node.connect(splitter);
  const stems = [gainNode(ctx), gainNode(ctx), gainNode(ctx), gainNode(ctx)] as const;
  for (let c = 0; c < 4; c++) splitter.connect(stems[c]!, c);

  burbleParam.value = clamp01(options.burble);
  // last values sent, the shift counter and the limiter flag, in a typed array (closure-held numbers box on write)
  const sent = new Float64Array([-1, -1, 0, 0]);

  return {
    kind: 'worklet',
    exhaustL: stems[0],
    exhaustR: stems[1],
    intake: stems[2],
    mechanical: stems[3],
    set(rpm01, throttle, limiter, now): void {
      // the processor smooths both itself, so plain steps are enough; skip unchanged values
      if (rpm01 !== sent[0]) {
        rpmParam.setValueAtTime(rpm01, now);
        sent[0] = rpm01;
      }
      if (throttle !== sent[1]) {
        throttleParam.setValueAtTime(throttle, now);
        sent[1] = throttle;
      }
      const flag = limiter ? 1 : 0;
      if (flag !== sent[3]) {
        limiterParam.setValueAtTime(flag, now);
        sent[3] = flag;
      }
    },
    shift(direction, now): void {
      sent[2] = sent[2]! + direction;
      shiftParam.setValueAtTime(sent[2]!, now);
    },
    setBurble(amount01, now): void {
      burbleParam.setValueAtTime(clamp01(amount01), now);
    },
    dispose(): void {
      node.onprocessorerror = null;
      node.port.onmessage = null;
      try {
        node.port.postMessage('stop');
      } catch {
        // context already closed
      }
      node.disconnect();
      splitter.disconnect();
      for (const stem of stems) stem.disconnect();
    },
  };
}
