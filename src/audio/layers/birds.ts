/**
 * Distant, sparse birdsong. A few persistent voices each sing pre-computed phrases: the pitch and
 * loudness curves are played into an oscillator with `setValueCurveAtTime`, so a phrase costs no
 * nodes and no allocation, and starts sample-accurately on the audio clock.
 *
 * A bird is not a whistle: each voice has a little breath (noise in a band that follows the
 * pitch), a fast unsteadiness in its level, and never sings a phrase twice the same way (every
 * repeat is a few percent off in pitch, pace and loudness). Each singer gets a place in the
 * stereo field and a distance (level and air absorption), and most of what is heard is its echo
 * in the forest reverb.
 */
import { Prng } from '../prng';
import { biquad, chain, gainNode, loopSource } from '../nodes';
import type { BirdPhrase } from './synth';

const VOICES = 3;
/** how far ahead of the audio clock phrases are scheduled, seconds */
const LOOKAHEAD = 0.3;
/** every repeat of a phrase is this far off, at most: pitch in cents, pace and level as ratios */
const VARIATION = { cents: 75, pace: 0.045, level: 0.2 } as const;

export interface BirdChorus {
  /** stereo, dry */
  readonly output: AudioNode;
  /** stereo, to the forest reverb */
  readonly reverbSend: AudioNode;
  /** Schedule any phrase that is due. Call often (every frame is fine); creates no objects. */
  tick(now: number): void;
  setActive(active: boolean): void;
  /** false once a browser has refused a phrase (the chorus then stays silent) */
  readonly healthy: boolean;
}

interface Voice {
  oscillator: OscillatorNode;
  breath: BiquadFilterNode;
  vca: GainNode;
  level: GainNode;
  tone: BiquadFilterNode;
  pan: StereoPannerNode;
}

export function createBirds(ctx: BaseAudioContext, phrases: readonly BirdPhrase[], noise: AudioBuffer, prng: Prng): BirdChorus {
  const output = gainNode(ctx, 1);
  const reverbSend = gainNode(ctx, 1);
  // a tone with a clear second and third harmonic, like a syrinx
  const wave = ctx.createPeriodicWave(new Float32Array([0, 0, 0, 0, 0]), new Float32Array([0, 1, 0.24, 0.11, 0.04]));
  const noiseSource = loopSource(ctx, noise, 0.89, 0.47);
  const noiseChannels = ctx.createChannelSplitter(2);
  noiseSource.connect(noiseChannels);
  const voices: Voice[] = [];
  for (let v = 0; v < VOICES; v++) {
    const oscillator = ctx.createOscillator();
    oscillator.setPeriodicWave(wave);
    oscillator.frequency.value = 2400;
    // breath: a band of noise that rides on the pitch
    const breath = biquad(ctx, 'bandpass', 2400, 5);
    noiseChannels.connect(breath, v % 2);
    const sung = gainNode(ctx, 1);
    oscillator.connect(sung);
    chain(breath, gainNode(ctx, 0.5), sung);
    const vca = gainNode(ctx, 0);
    // a fast, small unsteadiness of the level
    const rough = gainNode(ctx, 1);
    const flutter = biquad(ctx, 'lowpass', 34 + 7 * v, 0.5);
    noiseChannels.connect(flutter, (v + 1) % 2);
    chain(flutter, gainNode(ctx, 2.6)).connect(rough.gain);
    const level = gainNode(ctx, 0);
    const tone = biquad(ctx, 'lowpass', 6000, 0.6);
    const pan = ctx.createStereoPanner();
    chain(sung, vca, rough, level, tone, pan);
    pan.connect(output);
    pan.connect(reverbSend);
    oscillator.start();
    voices.push({ oscillator, breath, vca, level, tone, pan });
  }

  let totalWeight = 0;
  for (const p of phrases) totalWeight += p.weight;
  const nextTime = new Float64Array(VOICES);
  const repeatsLeft = new Int32Array(VOICES);
  const phraseOf = new Int32Array(VOICES);
  const panOf = new Float32Array(VOICES);
  const distanceOf = new Float32Array(VOICES);
  let started = false;
  let active = true;
  let failed = false;

  const choosePhrase = (): number => {
    let x = prng.next() * totalWeight;
    for (let i = 0; i < phrases.length; i++) {
      x -= phrases[i]!.weight;
      if (x <= 0) return i;
    }
    return phrases.length - 1;
  };

  return {
    output,
    reverbSend,
    get healthy(): boolean {
      return !failed;
    },
    setActive(value: boolean): void {
      active = value;
    },
    tick(now: number): void {
      if (failed || phrases.length === 0) return;
      if (!started) {
        started = true;
        // the forest wakes up gradually: first voice after a couple of seconds
        for (let v = 0; v < VOICES; v++) nextTime[v] = now + 1.8 + v * 5.5 + prng.next() * 3;
      }
      if (!active) return;
      for (let v = 0; v < VOICES; v++) {
        if (now + LOOKAHEAD < nextTime[v]!) continue;
        if (repeatsLeft[v]! <= 0) {
          // a new singer somewhere else in the trees
          const index = choosePhrase();
          phraseOf[v] = index;
          const name = phrases[index]!.name;
          repeatsLeft[v] = name === 'drum' ? 1 : name === 'coo' ? 1 + prng.int(2) : 1 + prng.int(3);
          panOf[v] = prng.range(-0.85, 0.85);
          distanceOf[v] = prng.range(0.2, 1);
        }
        const phrase = phrases[phraseOf[v]!]!;
        const voice = voices[v]!;
        const start = Math.max(nextTime[v]!, now + 0.06);
        const distance = distanceOf[v]!;
        // no two renditions alike
        const cents = prng.range(-VARIATION.cents, VARIATION.cents);
        const seconds = phrase.seconds * prng.range(1 - VARIATION.pace, 1 + VARIATION.pace);
        const loudness = 1 - VARIATION.level * prng.next();
        try {
          voice.level.gain.setValueAtTime(phrase.level * loudness * (1 - 0.72 * distance), start - 0.03);
          voice.tone.frequency.setValueAtTime(7800 - 4300 * distance, start - 0.03);
          voice.pan.pan.setValueAtTime(panOf[v]!, start - 0.03);
          voice.oscillator.detune.setValueAtTime(cents, start - 0.03);
          voice.breath.detune.setValueAtTime(cents, start - 0.03);
          voice.oscillator.frequency.setValueCurveAtTime(phrase.pitch, start, seconds);
          voice.breath.frequency.setValueCurveAtTime(phrase.pitch, start, seconds);
          voice.vca.gain.setValueCurveAtTime(phrase.amp, start, seconds);
        } catch {
          // a browser that rejects the curve (overlap rules differ slightly) simply gets no birds
          failed = true;
          return;
        }
        repeatsLeft[v] = repeatsLeft[v]! - 1;
        // a singer repeats itself after a couple of seconds, then the wood is quiet for a while
        const pause = repeatsLeft[v]! > 0 ? prng.range(1.8, 4) : prng.range(9, 22);
        nextTime[v] = start + seconds + pause;
      }
    },
  };
}
