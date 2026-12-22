/**
 * One-shot sounds: impacts and UI. Each trigger plays pre-synthesised buffers through a fresh
 * source node (a source can only play once); the nodes disconnect themselves when they end.
 */
import { clamp, clamp01, dbToGain, impactBody, impactCrunch, impactCrunchSeconds, impactDebris, impactGlass, impactScrape, impactScrapeSeconds, impactThump } from '../mapping';
import { Prng } from '../prng';
import { gainNode } from '../nodes';
import type { UiSound } from '../types';

/**
 * Play `buffer` once. `fadeAfter` > 0 lets the sound run that long and then fades it out with the
 * time constant `fadeTau` (a scrape is cut to the length the hit deserves).
 */
function play(ctx: BaseAudioContext, buffer: AudioBuffer, destination: AudioNode, when: number, gain: number, rate: number, fadeAfter = 0, fadeTau = 0.1): void {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  const level = gainNode(ctx, gain);
  if (fadeAfter > 0) {
    level.gain.setValueAtTime(gain, when);
    level.gain.setTargetAtTime(0, when + fadeAfter, fadeTau);
  }
  source.connect(level);
  level.connect(destination);
  source.onended = (): void => {
    source.disconnect();
    level.disconnect();
  };
  source.start(when);
}

export interface ImpactBuffers {
  thumps: AudioBuffer[];
  bodies: AudioBuffer[];
  crunches: AudioBuffer[];
  scrape: AudioBuffer;
  glass: AudioBuffer;
  debris: AudioBuffer;
}

/**
 * Peak levels (dB) of each layer for the hardest hit. The bodywork carries the sound; the low
 * thud sits well under it, so a hit is heard on small speakers and does not boom on large ones.
 */
export const IMPACT = { bodyDb: -7, thumpDb: -18, crunchDb: -10, scrapeDb: -15, glassDb: -12, debrisDb: -16 } as const;

export interface Impacts {
  readonly output: AudioNode;
  /** `pan`: -1 = the left of the car took the hit, +1 = the right, 0 = centre */
  trigger(strength01: number, now: number, pan?: number): void;
}

export function createImpacts(ctx: BaseAudioContext, buffers: ImpactBuffers, prng: Prng): Impacts {
  const output = gainNode(ctx, 1);
  // two fixed positions either side of the centre and the centre itself: a hit is steered by
  // weighting them, so a trigger needs no panner node of its own
  const leftBus = ctx.createStereoPanner();
  leftBus.pan.value = -0.75;
  const rightBus = ctx.createStereoPanner();
  rightBus.pan.value = 0.75;
  leftBus.connect(output);
  rightBus.connect(output);
  let lastTime = -1;
  let lastStrength = 0;
  const bodyK = dbToGain(IMPACT.bodyDb);
  const thumpK = dbToGain(IMPACT.thumpDb);
  const crunchK = dbToGain(IMPACT.crunchDb);
  const scrapeK = dbToGain(IMPACT.scrapeDb);
  const glassK = dbToGain(IMPACT.glassDb);
  const debrisK = dbToGain(IMPACT.debrisDb);
  return {
    output,
    trigger(strength01: number, now: number, pan = 0): void {
      const s = clamp01(strength01);
      if (s < 0.02) return;
      // physics often reports one crash as a burst of contacts: let only a stronger one through
      if (now - lastTime < 0.09 && s <= lastStrength * 1.25) return;
      lastTime = now;
      lastStrength = s;
      const when = now + 0.004;
      const side = clamp(Number.isFinite(pan) ? pan : 0, -1, 1);
      const destination: AudioNode = side < -0.2 ? leftBus : side > 0.2 ? rightBus : output;
      // big hits sound bigger partly because they are pitched lower
      const rate = (1.14 - 0.3 * s) * prng.range(0.94, 1.06);
      const body = buffers.bodies[prng.int(buffers.bodies.length)];
      if (body) play(ctx, body, destination, when, bodyK * impactBody(s), rate);
      const thump = buffers.thumps[prng.int(buffers.thumps.length)];
      if (thump) play(ctx, thump, destination, when, thumpK * impactThump(s), rate);
      const crunch = impactCrunch(s);
      const crunchBuffer = buffers.crunches[prng.int(buffers.crunches.length)];
      if (crunch > 0.01 && crunchBuffer) play(ctx, crunchBuffer, destination, when + 0.006, crunchK * crunch, rate * prng.range(0.95, 1.08), impactCrunchSeconds(s), 0.07 + 0.08 * s);
      const scrape = impactScrape(s);
      if (scrape > 0.01) {
        const seconds = impactScrapeSeconds(s);
        play(ctx, buffers.scrape, destination, when + 0.03, scrapeK * scrape, prng.range(0.85, 1.1), seconds * 0.45, seconds * 0.2);
      }
      const glass = impactGlass(s);
      if (glass > 0.01) play(ctx, buffers.glass, destination, when + 0.012, glassK * glass, prng.range(0.92, 1.1));
      const debris = impactDebris(s);
      if (debris > 0.01) play(ctx, buffers.debris, output, when + 0.05, debrisK * debris, prng.range(0.9, 1.12));
    },
  };
}

/** Peak level of the UI sounds, dB. Restrained on purpose. */
const UI_DB: Readonly<Record<UiSound, number>> = { click: -17, confirm: -15, back: -16 };

export interface UiSounds {
  readonly output: AudioNode;
  play(sound: UiSound, now: number): void;
}

export function createUiSounds(ctx: BaseAudioContext, buffers: Record<UiSound, AudioBuffer>): UiSounds {
  const output = gainNode(ctx, 1);
  let lastTime = -1;
  return {
    output,
    play(sound: UiSound, now: number): void {
      const buffer = buffers[sound];
      if (!buffer) return;
      // a held key or a double event must not machine-gun the click
      if (now - lastTime < 0.03) return;
      lastTime = now;
      play(ctx, buffer, output, now, dbToGain(UI_DB[sound] ?? -17), 1);
    },
  };
}
