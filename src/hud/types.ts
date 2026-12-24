/**
 * HUD v2 public types. Shared game contracts come from `src/app/types.ts`; everything here is
 * local to the HUD and re-exported through `./index.ts`.
 */
import type { Hud, QualityTierName, RoadPath, Vec3 } from '../app/types';
import type { ControlHint } from './controls';

export type HudUnits = 'kmh' | 'mph';

/** The game mode the pause menu shows and offers: drive the tour, or a lap against the clock. */
export type HudMode = 'tour' | 'trial';

/**
 * The player's steering settings as the pause menu edits them (the game's `SteeringSettings`
 * has the same shape): sensitivity and return speed on a 1..10 scale, the assist on or off.
 */
export interface HudSteering {
  readonly sensitivity: number;
  readonly returnSpeed: number;
  readonly assist: boolean;
}

/** The scale of the steering sliders. */
export const STEERING_STEPS = Object.freeze({ min: 1, max: 10 });

/** Which of the HUD's screens has the player's attention. Mirrors `.hud2[data-screen]`. */
export type HudScreenName = 'title' | 'drive' | 'paused' | 'lost';

/** A named place on the route, addressed by RoadPath distance (metres from the start). */
export interface HudLandmark {
  readonly name: string;
  readonly distance: number;
}

/** Everything the driving widgets need for one frame. Call `updateDrive` once per rendered frame. */
export interface HudDriveState {
  /** car position, world space, metres (only x and z are used) */
  readonly position: Vec3;
  /**
   * Direction the car points in the horizontal plane, radians: `Math.atan2(forward.z, forward.x)`,
   * where `forward` is the car's +X axis in world space. `headingFromQuaternion()` computes it.
   */
  readonly headingRad: number;
  /** signed speed along the car's forward axis, m/s (the readout shows the magnitude) */
  readonly speedMps: number;
  /** -1 reverse, 0 neutral, 1.. forward gears; or a ready-made label such as 'D' */
  readonly gear: number | string;
  /** engine revs as a fraction of the rev limit, 0..1 */
  readonly rpm01: number;
  /** drive-mode name shown on the chip, for example "Comfort" or "Sport" ('' hides the chip) */
  readonly mode: string;
  /** true while the anti-lock system is intervening */
  readonly abs: boolean;
  readonly autopilot: boolean;
  /** 0 pristine .. 1 wrecked; the damage indicator only appears above zero */
  readonly damage01: number;
  /** the car's distance along the route (RoadPath distance), metres */
  readonly routeDistance: number;
}

/**
 * Commands raised by the player through the HUD (buttons, menus, the HUD's own keys and the
 * gamepad on the HUD's screens).
 *
 * A command raised by a key press or a click is emitted synchronously inside that input event, so
 * a handler may start audio on `startDrive` under the browser's autoplay rules. The one exception
 * is the gamepad: browsers have no gamepad events, so a command raised from a pad (starting the
 * drive with a button, working the pause menu) comes from a timer. If audio must start on a
 * gamepad start, also try again on the next key or pointer event — `unlockOnFirstGesture` in the
 * audio domain already does.
 */
export type HudCommand =
  /** the player dismissed the title screen ("Press any key to drive") */
  | { readonly type: 'startDrive' }
  /** the pause menu opened from the pause button, Esc or the gamepad — stop the simulation */
  | { readonly type: 'pause' }
  /** the pause menu closed — continue the simulation */
  | { readonly type: 'resume' }
  /** "Restart drive" — put the car back at the start; the menu is already closed */
  | { readonly type: 'restart' }
  /** Garage or Photo mode in the pause menu; the menu is already closed */
  | { readonly type: 'openGarage' }
  | { readonly type: 'openPhoto' }
  /** sound button or M; `muted` is the state the HUD now shows */
  | { readonly type: 'toggleSound'; readonly muted: boolean }
  /** volume slider in the pause menu, 0..1 */
  | { readonly type: 'setVolume'; readonly volume: number }
  /** units switch in the pause menu; the HUD has already switched its own readouts */
  | { readonly type: 'setUnits'; readonly units: HudUnits }
  /** quality switch in the pause menu; the HUD shows the tier reported by `update(stats)` */
  | { readonly type: 'setTier'; readonly tier: QualityTierName }
  /** Mode row of the pause menu: start a time trial, or go back to the tour; the menu is already closed */
  | { readonly type: 'setMode'; readonly mode: HudMode }
  /** a steering slider or the assist switch in the pause menu; the menu stays open */
  | { readonly type: 'setSteering'; readonly steering: HudSteering }
  /** The player picked a time of day in the pause menu (one of the values given to `setMoods`). */
  | { readonly type: 'setMood'; readonly mood: string };

export type HudCommandType = HudCommand['type'];

export interface HudOptions {
  /** announce each landmark with a place-name card the first time it is passed (default true) */
  readonly landmarkReveal?: boolean;
  /** remember the units and the "controls hint seen" flag in localStorage (default true) */
  readonly persist?: boolean;
  /** time source in milliseconds for smoothing and rate limiting (default `performance.now()`) */
  readonly now?: () => number;
  /**
   * H cycles what is on screen while driving: HUD → HUD with the performance line → nothing → HUD
   * (default true). The key is then the HUD's alone: it does not reach the input domain, so its
   * `toggleHud` action never fires from the keyboard as well. Pass false to leave H to the app and
   * call `cycleDisplay()` (or `setVisible` / `setPerfVisible`) from there instead.
   */
  readonly displayKey?: boolean;
  /**
   * Gamepad support on the HUD's own screens (default true): any button starts the drive from the
   * title, and in the pause menu the D-pad or left stick moves, A / Cross presses and B / Circle
   * or Menu / Options resumes. Nothing is polled until a pad is connected.
   */
  readonly gamepad?: boolean;
  /**
   * Let the gamepad's Menu / Options button open the pause menu while driving (default false).
   * Off by default only because the input domain currently gives that button to "cycle quality":
   * a pad cannot be "held back" the way a key can, so free the button there first, then pass true.
   */
  readonly gamepadPause?: boolean;
  /**
   * The controls shown on the title screen, in the pause menu and in the first-run hint. Defaults
   * to `HUD_CONTROLS`, which mirrors the input domain's key bindings; pass a list of your own if
   * the bindings differ.
   */
  readonly controls?: readonly ControlHint[];
  /**
   * The panels' glass. 'auto' (default) blurs the scene behind them on the high and ultra quality
   * tiers under WebGPU and uses solid panels otherwise; 'blur' and 'solid' force one look. The blur
   * is the HUD's one real GPU cost — four small render passes over the scene every frame — so
   * measure before forcing it on.
   */
  readonly glass?: 'auto' | 'blur' | 'solid';
  /**
   * URL of a still shown behind the loading screen — a pre-rendered view of the car on the road.
   * It counts towards the first-load budget. Without it the loading screen is line art on black.
   */
  readonly titleArt?: string;
}

/**
 * The full on-screen interface. A drop-in replacement for the first HUD (`src/ui`): every `Hud`
 * method keeps its meaning, and the driving widgets fall back to `FrameStats` until `updateDrive`
 * is first called.
 */
export interface HudV2 extends Hud {
  /**
   * The screen in front of the player. While it is not 'drive' the HUD holds every key-down back
   * from the game; gate gamepad actions on it the same way (`if (hud.screen !== 'drive') return`).
   */
  readonly screen: HudScreenName;
  /** Gives the route card and the journey chip their road. Sampled once and cached. */
  setRoute(road: RoadPath, landmarks: readonly HudLandmark[]): void;
  /** Greets every landmark again the next time it is passed (a new lap). Does not touch the trip. */
  rearmLandmarks(): void;
  /** Per-frame driving data. Cheap: the DOM is only touched when a displayed value changes. */
  updateDrive(state: HudDriveState): void;
  /** Subscribes to player commands; returns an unsubscribe function. */
  onCommand(cb: (command: HudCommand) => void): () => void;
  /** Display units for speed and distances (default 'kmh'). Does not emit a command. */
  setUnits(units: HudUnits): void;
  /**
   * Shows the title screen: the loading state while a load is in progress, otherwise "Press any
   * key to drive". `loadingDone()` leads to that prompt by itself (unless the HUD has been hidden
   * with `setVisible(false)`, in which case the title simply goes away).
   */
  showTitle(): void;
  /** Dismisses the title screen without raising `startDrive` (for example when resuming after a graphics reset). */
  hideTitle(): void;
  /** Opens / closes the pause menu without emitting a command (the app decided, not the player). */
  showPause(): void;
  hidePause(): void;
  /** Reflects the audio state on the sound button and in the pause menu. Does not emit a command. */
  setMuted(muted: boolean): void;
  /** Reflects the audio volume (0..1) on the pause-menu slider. Does not emit a command. */
  setVolume(volume01: number): void;
  /** Reflects the game mode in the pause menu. Does not emit a command. */
  setMode(mode: HudMode): void;
  /** Reflects the steering settings in the pause menu. Does not emit a command. */
  setSteering(settings: HudSteering): void;
  /**
   * The times of day the scene offers ([value, label] in menu order) and the one in force: the pause
   * menu's Time of day row. Without a call (or with fewer than two) the row stays hidden. No command.
   */
  setMoods(options: readonly (readonly [value: string, label: string])[], current: string): void;
  /**
   * Recovery countdown banner ("Recovering in N s — press R to repair"). Pass the seconds remaining
   * every frame while the car is disabled, and `null` when it is over.
   */
  setRecovery(secondsRemaining: number | null): void;
  /** The compact performance line (the player reaches it with H). Hidden by default. */
  setPerfVisible(visible: boolean): void;
  /**
   * Steps the display as the H key does: HUD → HUD with the performance line → hidden → HUD.
   * For binding to other inputs (a gamepad button); it emits no command.
   */
  cycleDisplay(): void;
  /** Removes the HUD's DOM and listeners. */
  dispose(): void;
}
