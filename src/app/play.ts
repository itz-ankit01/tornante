/**
 * What the player does, wired to the game: the Tour and the Time trial (src/game), their screens
 * (./screens.ts) and the HUD (src/hud), the autopilot's recovery when it is stuck, and the
 * player's steering settings.
 *
 *   Tour        the default. The route card names the next place and the distance to it, the HUD
 *               greets each place as it is passed, and crossing the start line again ends the lap
 *               with a summary over the held game (time, average and top speed, how clean it was).
 *   Time trial  T, or Mode in the pause menu: the car is put on the grid behind the line and held
 *               through a 3-2-1 countdown, split times at the places along the way against the best
 *               lap (kept in the browser), and a result with the best lap at the line.
 *
 * main.ts calls `update()` once per rendered frame with the car's road position and speed; this
 * module tells it when to hold the simulation (`onHold`) and where to put the car (`moveCarTo`).
 * No three.js in here.
 */
import type { RoadAutopilot } from '../car';
import {
  applySteering,
  createGameSession,
  createStuckDetector,
  formatDelta,
  formatLapTime,
  type GameEvent,
  type GameRoute,
  type GameSession,
  type GameStore,
  loadSteering,
  normaliseSteering,
  saveSteering,
  type SteeringSettings,
} from '../game';
import type { HudV2 } from '../hud';
import { createGameScreens, type GameScreens, type ScreenAction } from './screens';
import type { GameSound } from './sound';
import type { RoadPath } from './types';

/** Why the simulation is held: the pause menu, or a lap summary on screen. */
export type HoldReason = 'menu' | 'summary';

export interface PlayContext {
  readonly hud: HudV2;
  /** where the game screens mount (the HUD's root is found inside it) */
  readonly root: HTMLElement;
  readonly road: RoadPath;
  readonly route: GameRoute;
  readonly store: GameStore | null;
  readonly autopilot: RoadAutopilot;
  readonly sound: GameSound;
  /** the objects that may take the steering settings (the input domain, the car) */
  readonly steeringTargets: readonly unknown[];
  /** where the car stood at the start of the drive (a tour restart goes back there) */
  readonly spawnDistance: number;
  /** the car's road distance now */
  carDistance(): number;
  /** puts the car at rest on its lane at a road distance (car.resetTo and the bookkeeping after it) */
  moveCarTo(distance: number): void;
  /** holds or releases the simulation for a reason; the game runs when no reason holds it */
  onHold(reason: HoldReason, held: boolean): void;
}

/** What the modes need from one rendered frame. */
/** The hint for a player stuck off the road by hand (dev/car/lab/offwood.lab.ts found the traps). */
const STUCK_HINT = Object.freeze({
  /** this far beyond the paved edge counts as off the road, metres */
  beyondEdge: 1,
  /** moving further than this from where it stood counts as getting somewhere, metres */
  moved: 1.5,
  /** seconds of getting nowhere before the hint */
  seconds: 6,
});

export interface PlayFrame {
  /** simulated seconds of this frame (0 while held) */
  readonly dt: number;
  readonly distance: number;
  readonly lateral: number;
  readonly halfWidth: number;
  readonly speedMps: number;
  readonly x: number;
  readonly z: number;
}

export interface Play {
  readonly session: GameSession;
  readonly screens: GameScreens;
  /** the drive has begun (the title screen was dismissed) */
  readonly started: boolean;
  /** the car must stand still (time-trial countdown) */
  readonly holdCar: boolean;
  /** 0 pristine .. 1 wrecked, from the hits since the last reset */
  readonly damage01: number;
  readonly steering: SteeringSettings;
  /** The title screen was dismissed: the tour begins where the car stands. */
  begin(): void;
  startTrial(): void;
  /** Back to the tour from where the car is. */
  startTour(): void;
  /** "Restart" in the pause menu: the trial from the grid, or the tour from the spawn point. */
  restart(): void;
  toggleMap(): void;
  /** Enter: the summary's default action; true when it was used. */
  confirm(): boolean;
  /** R, or a recovery: where to put the car (a reset never gains ground on the lap). */
  resetTarget(closestDistance: number): number;
  /** the car was put back on the road */
  noteReset(): void;
  /** a chassis hit, 0 (a touch) .. 1 (a wreck) */
  noteImpact(strength01: number): void;
  setSteering(settings: unknown): SteeringSettings;
  /** Once per rendered frame; true when a stuck autopilot asks for the car to be put back. */
  update(frame: PlayFrame): boolean;
  dispose(): void;
}

/** a hit this strong or more is a contact on the lap summary */
const CONTACT_STRENGTH = 0.15;
/** a hit this strong or more dents the car */
const DAMAGE_STRENGTH = 0.3;
const DAMAGE_PER_HIT = 0.3;
/** seconds the route map stays up when the drive begins */
const BRIEFING_MS = 7000;
/** a tour lap driven by the autopilot moves on by itself after this long */
const AUTO_CONTINUE_S = 8;

export function createPlay(ctx: PlayContext): Play {
  const { hud, route, autopilot, sound } = ctx;
  const session = createGameSession({ route, store: ctx.store });
  const screens = createGameScreens(ctx.root);
  screens.setRoute(route, ctx.road);
  const stuck = createStuckDetector();
  // a player stuck off the road by hand: where the car was when it last got going, and how long
  // it has hardly moved since (the autopilot has its own detector above)
  let stuckAt: { x: number; z: number } | null = null;
  let stuckFor = 0;
  let stuckHinted = false;
  let started = false;
  let damage = 0;
  let recovery: number | null = null;
  let summaryHeld = false;
  let steering = loadSteering(ctx.store);

  const hold = (on: boolean): void => {
    if (summaryHeld === on) return;
    summaryHeld = on;
    ctx.onHold('summary', on);
  };

  const applySteeringNow = (): void => {
    applySteering(steering, ctx.steeringTargets);
    hud.setSteering(steering);
  };
  applySteeringNow();

  const onEvent = (event: GameEvent): void => {
    switch (event.type) {
      case 'countdown':
        screens.showCountdown(String(event.seconds));
        sound.ui('click');
        break;
      case 'go':
        screens.showCountdown('Go');
        sound.ui('confirm');
        break;
      case 'split': {
        const s = event.split;
        hud.flash(s.delta === null ? `${s.name} \u00b7 ${formatLapTime(s.time)}` : `${s.name} \u00b7 ${formatLapTime(s.time)} \u00b7 ${formatDelta(s.delta)}`);
        break;
      }
      case 'lap': {
        const summary = event.summary;
        const auto = summary.mode === 'tour' && autopilot.engaged;
        screens.showSummary(summary, auto ? AUTO_CONTINUE_S : undefined);
        sound.ui('confirm');
        hold(true);
        break;
      }
      case 'wrongWay':
        hud.flash('Wrong way \u2014 turn round');
        break;
      case 'offCourse':
        hud.flash('Off the route \u2014 the lap goes on from where you left it');
        break;
    }
  };
  const offEvent = session.onEvent(onEvent);

  const startTrial = (): void => {
    screens.hideSummary();
    hold(false);
    autopilot.engaged = false;
    screens.setMapVisible(false);
    ctx.moveCarTo(route.gridDistance);
    damage = 0;
    stuck.reset();
    session.startTrial();
    hud.setMode('trial');
    hud.rearmLandmarks();
    hud.flash('Time trial \u2014 one lap against the clock');
  };

  const startTour = (): void => {
    screens.hideSummary();
    hold(false);
    session.startTour(ctx.carDistance());
    hud.setMode('tour');
    hud.rearmLandmarks();
  };

  screens.onAction((action: ScreenAction) => {
    switch (action) {
      case 'continue':
        screens.hideSummary();
        hold(false);
        // the places are greeted again on the new lap (the line itself was passed under the summary)
        hud.rearmLandmarks();
        sound.ui('click');
        break;
      case 'trial':
        startTrial();
        break;
      case 'tour':
        startTour();
        hud.flash('Tour');
        break;
    }
  });

  return {
    session,
    screens,
    get started() {
      return started;
    },
    get holdCar() {
      return session.holdCar;
    },
    get damage01() {
      return damage;
    },
    get steering() {
      return steering;
    },

    begin(): void {
      if (started) return;
      started = true;
      session.startTour(ctx.carDistance());
      hud.setMode('tour');
      screens.setMapVisible(true, BRIEFING_MS);
    },

    startTrial,

    startTour,

    restart(): void {
      if (session.mode === 'trial') {
        startTrial();
        return;
      }
      screens.hideSummary();
      hold(false);
      ctx.moveCarTo(ctx.spawnDistance);
      damage = 0;
      stuck.reset();
      session.startTour(ctx.spawnDistance);
      hud.rearmLandmarks();
    },

    toggleMap(): void {
      screens.setMapVisible(!screens.mapVisible);
    },

    confirm(): boolean {
      if (!screens.summaryOpen) return false;
      // Enter presses the summary's button in focus (Tab moves it), else its default action
      const active = ctx.root.ownerDocument.activeElement;
      const action = active instanceof HTMLElement && active.closest('.gs-summary') !== null ? active.dataset.action : undefined;
      screens.act(action === 'continue' || action === 'trial' || action === 'tour' ? action : undefined);
      return true;
    },

    resetTarget(closestDistance: number): number {
      return session.resetTarget(closestDistance);
    },

    noteReset(): void {
      session.noteReset();
      damage = 0;
      stuck.reset();
      stuckAt = null;
      stuckFor = 0;
      stuckHinted = false;
    },

    noteImpact(strength01: number): void {
      if (!(strength01 >= CONTACT_STRENGTH)) return;
      session.noteImpact();
      if (strength01 >= DAMAGE_STRENGTH) damage = Math.min(1, damage + DAMAGE_PER_HIT * strength01);
    },

    setSteering(settings: unknown): SteeringSettings {
      steering = normaliseSteering(settings, steering);
      saveSteering(ctx.store, steering);
      applySteeringNow();
      return steering;
    },

    update(frame: PlayFrame): boolean {
      session.update({
        dt: frame.dt,
        routeDistance: frame.distance,
        lateral: frame.lateral,
        halfWidth: frame.halfWidth,
        speedMps: frame.speedMps,
        autopilot: autopilot.engaged,
      });
      const best = session.best;
      screens.update({
        mode: session.mode,
        phase: session.phase,
        lap: session.lap,
        lapTime: session.lapTime,
        delta: session.splitDelta,
        bestTime: best === null ? null : best.time,
        offset: session.offset,
        x: frame.x,
        z: frame.z,
      });

      // an autopilot that is going nowhere (it says so itself, or it stands still off its lane): the
      // car goes back on the road
      const t = autopilot.telemetry();
      const putBack =
        frame.dt > 0 &&
        stuck.update({
          dt: frame.dt,
          engaged: autopilot.engaged,
          speedMps: frame.speedMps,
          laneError: t.laneError,
          headingError: t.headingError,
          reported: t.stuck === true,
          held: session.holdCar,
        });
      const pending = stuck.pending === null ? null : Math.ceil(stuck.pending);
      if (pending !== recovery) {
        recovery = pending;
        hud.setRecovery(pending);
      }

      // driving by hand off the road and getting nowhere for a while: say how to get back
      const offRoad = Math.abs(frame.lateral) > frame.halfWidth + STUCK_HINT.beyondEdge;
      if (frame.dt > 0 && offRoad && !autopilot.engaged && !session.holdCar) {
        if (stuckAt === null || Math.hypot(frame.x - stuckAt.x, frame.z - stuckAt.z) > STUCK_HINT.moved) {
          stuckAt = { x: frame.x, z: frame.z };
          stuckFor = 0;
          stuckHinted = false;
        } else {
          stuckFor += frame.dt;
          if (!stuckHinted && stuckFor >= STUCK_HINT.seconds) {
            stuckHinted = true;
            hud.flash('Stuck? Press R to put the car back on the road');
          }
        }
      } else if (!offRoad) {
        stuckAt = null;
        stuckFor = 0;
        stuckHinted = false;
      }
      return putBack;
    },

    dispose(): void {
      offEvent();
      screens.dispose();
    },
  };
}
