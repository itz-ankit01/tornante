/**
 * The game's sound, wired to the car and the cameras (docs/audio.md, "Using it").
 *
 * - Created at boot with the car's own voice and rev range (`audioCarFromSpec`): the M4's spec has
 *   no engine block yet, and its 7200 rpm redline picks the turbocharged straight six.
 * - The AudioContext starts inside the first key press or click (`unlockOnFirstGesture`, and
 *   `start()` from the title screen's "press any key"), as browsers require.
 * - One `AudioFrame`, refilled from the car every rendered frame; the camera says where the
 *   listener is (cabin, outside, roadside tripod with its distance for the pass-by).
 * - The pause menu and the lap summary hold the car's sound (`setPaused`); mute and volume follow
 *   the HUD and are kept in the browser.
 */
import { audioCarFromSpec, createAudio, unlockOnFirstGesture, type AudioFrame, type AudioHandle } from '../audio';
import type { StradaCar } from '../car';
import type { CameraMode } from './types';

/** What the sound needs from the car each frame. */
export type SoundCar = Pick<StradaCar, 'audioFrame'>;

export interface SoundSettings {
  readonly muted: boolean;
  /** master volume, 0..1 */
  readonly volume: number;
}

export interface GameSound {
  readonly handle: AudioHandle;
  /** From a key or click handler: starts the AudioContext if it is not running yet. */
  start(): void;
  /**
   * One frame: the car's engine, tyres and wind, heard from `listener` ('fpv' inside the cabin),
   * `distanceM` from the car (used by the roadside camera's pass-by).
   */
  frame(car: SoundCar, listener: CameraMode, distanceM: number): void;
  setHeld(held: boolean): void;
  setMuted(muted: boolean): void;
  setVolume(volume01: number): void;
  readonly settings: SoundSettings;
  /** exhaust crackle of a drive mode ("Comfort", "Sport", "Track") */
  setDriveMode(name: string): void;
  impact(strength01: number, pan: number): void;
  ui(sound: 'click' | 'confirm' | 'back'): void;
  dispose(): void;
}

export interface GameSoundOptions {
  /** the car's spec.json (engine voice and rev range); null for the defaults */
  readonly spec: Parameters<typeof audioCarFromSpec>[0];
  /** 0 dry .. 1 soaked: a wet road changes the tyres' sound */
  readonly wetness: number;
  /** where mute and volume are kept (localStorage), or null */
  readonly store: Pick<Storage, 'getItem' | 'setItem'> | null;
}

export const SOUND_STORAGE_KEY = 'game.sound';
/** suggested by the audio lane (docs/audio.md, burble) */
const BURBLE: Readonly<Record<string, number>> = Object.freeze({ comfort: 0.15, sport: 0.6, track: 0.9 });
const DEFAULT_VOLUME = 0.8;

export function readSoundSettings(store: GameSoundOptions['store']): SoundSettings {
  try {
    const raw = store?.getItem(SOUND_STORAGE_KEY) ?? null;
    if (raw === null) return { muted: false, volume: DEFAULT_VOLUME };
    const value = JSON.parse(raw) as { muted?: unknown; volume?: unknown };
    const volume = typeof value.volume === 'number' && Number.isFinite(value.volume) ? Math.min(1, Math.max(0, value.volume)) : DEFAULT_VOLUME;
    return { muted: value.muted === true, volume };
  } catch {
    return { muted: false, volume: DEFAULT_VOLUME };
  }
}

export function createGameSound(options: GameSoundOptions): GameSound {
  const car = audioCarFromSpec(options.spec);
  let settings = readSoundSettings(options.store);
  const handle = createAudio({ ...car, masterVolume: settings.volume, muted: settings.muted, burble: BURBLE.comfort });
  const stopUnlock = unlockOnFirstGesture(handle);
  const wet = options.wetness >= 0.5;
  const frame: AudioFrame = { rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 1, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: 14, limiter: false };
  let held = false;

  const keep = (): void => {
    try {
      options.store?.setItem(SOUND_STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // storage blocked: the setting lasts for this visit
    }
  };

  return {
    handle,
    get settings() {
      return settings;
    },
    start(): void {
      if (handle.state !== 'running') void handle.resume();
    },
    frame(source: SoundCar, listener: CameraMode, distanceM: number): void {
      source.audioFrame(frame);
      if (wet && frame.surface === 'asphalt') frame.surface = 'wet';
      frame.cameraMode = listener;
      frame.distanceM = Number.isFinite(distanceM) ? distanceM : 14;
      handle.update(frame);
    },
    setHeld(next: boolean): void {
      if (next === held) return;
      held = next;
      handle.setPaused(next);
    },
    setMuted(muted: boolean): void {
      settings = { ...settings, muted };
      handle.setMuted(muted);
      keep();
    },
    setVolume(volume01: number): void {
      const volume = Math.min(1, Math.max(0, Number.isFinite(volume01) ? volume01 : DEFAULT_VOLUME));
      settings = { ...settings, volume };
      handle.setMasterVolume(volume);
      keep();
    },
    setDriveMode(name: string): void {
      handle.setBurble(BURBLE[name.trim().toLowerCase()] ?? BURBLE.sport!);
    },
    impact(strength01: number, pan: number): void {
      handle.impact(strength01, pan);
    },
    ui(sound): void {
      handle.ui(sound);
    },
    dispose(): void {
      stopUnlock();
      handle.dispose();
    },
  };
}
