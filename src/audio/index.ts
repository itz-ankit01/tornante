/**
 * Audio domain public API. Import audio only through this file.
 *
 *   const car = audioCarFromSpec(spec);                    // voice, idle and redline from the car's spec.json
 *   const audio = createAudio({ ...car, masterVolume: 0.9 });
 *   const stopUnlock = unlockOnFirstGesture(audio);        // starts sound on the first key / click
 *   // every frame (reuse one object):
 *   audio.update({ rpm01: rpmTo01(rpm, car.idleRpm, car.redlineRpm), throttle, speedMps, slip01, gear, onGround, cameraMode, surface });
 *   // events:
 *   audio.impact(0.6); audio.ui('click'); audio.setPaused(true); audio.setVolume('engine', 0.8); audio.setMuted(true);
 *
 * Everything is synthesised in code (Web Audio API); there are no audio files. See docs/audio.md.
 */
import { type CarEngineSpec, type EngineVoiceId, VOICES, voiceIdForSpec } from './engine/voices';
import type { AudioCar } from './types';

export { createAudio, unlockOnFirstGesture } from './audio';
export { rpmTo01 } from './mapping';
export { DEFAULT_VOICE_ID, VOICE_IDS, isVoiceId } from './engine/voices';
export type { CarEngineSpec, EngineVoiceId } from './engine/voices';
export type { AmbienceId, AudioBus, AudioCar, AudioFrame, AudioHandle, AudioOptions, AudioState, AudioSurface, EngineKind, UiSound } from './types';

/**
 * What the sound engine needs from a car's spec.json: which engine voice it has and its rev
 * range. The voice is the one the spec names in `engine.voice`; else the closest match to
 * `engine.cylinders` and `engine.aspiration`; else chosen from the rev range. The result can be
 * spread into `createAudio()` or passed to `AudioHandle.setCar()`, and its `idleRpm` and
 * `redlineRpm` are the ones to give `rpmTo01()`.
 */
export function audioCarFromSpec(spec: CarEngineSpec | null | undefined): Required<AudioCar> {
  const voice: EngineVoiceId = voiceIdForSpec(spec);
  const record = VOICES[voice];
  const idle = typeof spec?.idleRpm === 'number' && Number.isFinite(spec.idleRpm) ? spec.idleRpm : record.idleRpm;
  const redline = typeof spec?.redlineRpm === 'number' && Number.isFinite(spec.redlineRpm) ? spec.redlineRpm : record.redlineRpm;
  return { voice, idleRpm: idle, redlineRpm: Math.max(idle + 1000, redline) };
}
