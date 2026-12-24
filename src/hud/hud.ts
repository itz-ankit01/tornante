/**
 * HUD v2: the game's whole on-screen interface as one DOM / SVG / Canvas-2D overlay.
 *
 * Layers, bottom to top:
 *   drive      speed cluster, route card, journey chip, sound and pause buttons, performance line
 *   transient  flash messages, landmark card, recovery banner, first-run controls hint
 *   title      title and loading screen (full-bleed, the 3D scene shows through once it exists)
 *   pause      pause menu
 *   lost       device-lost overlay
 *
 * Cost: `update` and `updateDrive` only compare numbers and strings unless a displayed value
 * changed; the route card redraws at most 30 times a second. The per-frame path builds no objects,
 * arrays or strings — what is left on the heap is a few boxed numbers a frame (about 0.2 KB,
 * measured with a sampling heap profile: `dev/hud/shoot.mjs --measure`). Nothing here blocks
 * pointer events over the canvas except real controls and the modal screens.
 *
 * Keys: one capture-phase listener, ahead of the input domain. The HUD acts on M (sound), Esc
 * (pause / resume), H (display) and "any key" on the title screen, works its own menus with the
 * arrows, and holds back every key-down while one of its screens is up (see `keys.ts`).
 */
import type { FrameStats, QualityTierName, RoadPath } from '../app/types';
import { RateGate, damp, quantizeIndex, steadyRound } from './change';
import { createCluster } from './cluster';
import { HUD_CONTROLS } from './controls';
import { dataSetter, el, readStored, writeStored } from './dom';
import {
  MPS_TO_KMH,
  clamp01,
  damageLevel,
  damagePercent,
  formatDistance,
  formatDuration,
  formatGear,
  formatMode,
  formatRouteLength,
  speedIn,
  unitLabel,
} from './format';
import { createJourneyChip } from './journey';
import { keyCode, keyHeldBack, keyIntent, type HudScreen } from './keys';
import { findNextLandmark, normaliseLandmarks, passedLandmark, routeProgress, type NextLandmark, type RouteInfo } from './landmarks';
import { sampleRoute } from './minimap-math';
import { PadTracker, type PadLike, type PadSignal } from './pad';
import { createPauseMenu } from './pause';
import { createRouteCard } from './route-card';
import { HUD_CSS, HUD_STYLE_ID } from './styles';
import { createTitleScreen } from './title';
import { createTopBar } from './topbar';
import { createTransientLayer } from './transient';
import type { HudCommand, HudDriveState, HudLandmark, HudMode, HudOptions, HudScreenName, HudSteering, HudUnits, HudV2 } from './types';

export const UNITS_STORAGE_KEY = 'hud.units';
const PERF_INTERVAL_MS = 250;
/** the digital speed changes at most 15 times a second: faster is unreadable and costs layout */
const SPEED_INTERVAL_MS = 1000 / 15;
/** how often a connected gamepad is read (the HUD only needs presses, not analogue motion) */
export const PAD_POLL_MS = 50;
/** time constant of the rev needle's smoothing, seconds */
const REV_TAU = 0.045;
/** distance resolution of the journey readout's change detection, metres */
const JOURNEY_STEP = 2.5;

// Per-frame numbers live in one typed array: a double assigned to a closure variable is boxed on
// the heap by V8, every frame.
const LAST_DRIVE_MS = 0;
const REV = 1;
const LAST_ROUTE_DISTANCE = 2;
const TRIP_TIME = 3;
const TRIP_DISTANCE = 4;
const TRIP_TOP = 5;

function injectStyles(doc: Document): void {
  if (doc.getElementById(HUD_STYLE_ID) !== null) return;
  const style = doc.createElement('style');
  style.id = HUD_STYLE_ID;
  style.textContent = HUD_CSS;
  doc.head.appendChild(style);
}

function isTextEntry(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const node = target as { tagName?: unknown; type?: unknown; isContentEditable?: unknown };
  if (node.isContentEditable === true) return true;
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return tag === 'INPUT' && node.type !== 'range' && node.type !== 'button' && node.type !== 'checkbox';
}

export function createHud(root: HTMLElement, options: HudOptions = {}): HudV2 {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const persist = options.persist !== false;
  const landmarkReveal = options.landmarkReveal !== false;
  const displayKey = options.displayKey !== false;
  const gamepadPause = options.gamepadPause === true;
  const clock = options.now ?? ((): number => performance.now());
  injectStyles(doc);

  const hud = el(doc, 'div', 'hud2');
  hud.setAttribute('data-hud', 'v2');
  hud.setAttribute('data-glass', options.glass === 'blur' || options.glass === 'solid' ? options.glass : 'auto');

  // --- widgets -------------------------------------------------------------------------------
  const drive = el(doc, 'div', 'hud2-drive');
  const cluster = createCluster(doc);
  const routeCard = createRouteCard(doc);
  const journey = createJourneyChip(doc);
  const topbar = createTopBar(doc);
  drive.append(journey.el, topbar.el, routeCard.el, cluster.el);

  const controls = options.controls ?? HUD_CONTROLS;
  const transient = createTransientLayer(doc, persist, controls);
  const title = createTitleScreen(doc, options.titleArt !== undefined ? { art: options.titleArt, controls } : { controls });
  const pause = createPauseMenu(doc, controls);

  hud.append(drive, transient.el, title.el, pause.el, transient.lostEl);
  root.appendChild(hud);

  // --- state ---------------------------------------------------------------------------------
  const listeners = new Set<(command: HudCommand) => void>();
  let units: HudUnits = persist && readStored(UNITS_STORAGE_KEY) === 'mph' ? 'mph' : 'kmh';
  let muted = false;
  let volume = 0.8;
  let visible = true;
  let loading = false;
  let driveFed = false;
  let hintPending = false;
  let lastStats: FrameStats | null = null;

  let route: RouteInfo | null = null;
  let landmarks: HudLandmark[] = [];
  let revealed = new Set<number>();
  let nextIndex = -1;
  let journeyKey = Number.NaN;
  let journeyNext = -2;
  let captionKey = Number.NaN;
  const found: NextLandmark = { index: -1, ahead: 0 };

  const num = new Float64Array(6);
  num[LAST_DRIVE_MS] = Number.NaN;
  num[LAST_ROUTE_DISTANCE] = Number.NaN;

  let shownSpeed = 0;
  let writtenSpeed = 0;
  let lastModeRaw: string | null = null;
  let lastGearRaw: number | string | null = null;

  const perfGate = new RateGate(PERF_INTERVAL_MS, 20);
  const speedGate = new RateGate(SPEED_INTERVAL_MS);
  const writeScreen = dataSetter(hud, 'screen', 'drive');
  const writeDrive = dataSetter(hud, 'drive', 'on');
  const writeBackend = dataSetter(hud, 'backend');
  const writeTier = dataSetter(hud, 'tier');
  const writeUnits = dataSetter(hud, 'units', units);

  const emit = (command: HudCommand): void => {
    for (const cb of Array.from(listeners)) cb(command);
  };

  const screen = (): HudScreen => {
    if (transient.lost) return 'lost';
    if (title.state === 'loading') return 'title-loading';
    if (title.state === 'ready') return 'title-ready';
    if (title.state === 'error') return 'title-error';
    return pause.visible ? 'paused' : 'drive';
  };

  const screenName = (): HudScreenName => {
    const current = screen();
    return current === 'lost' ? 'lost' : current === 'paused' ? 'paused' : current === 'drive' ? 'drive' : 'title';
  };

  // --- gamepad (read from a slow timer, and only while it could matter) -------------------------
  const tracker = new PadTracker();
  let gamepadOn = options.gamepad !== false && win !== null;
  let padTimer: ReturnType<typeof setInterval> | null = null;
  let padSeen = false;
  let lastScreen: HudScreen = 'drive';

  const syncPadPoll = (): void => {
    const current = screen();
    const want =
      gamepadOn &&
      (current === 'title-ready' || current === 'title-error' || current === 'paused' || current === 'lost' || (current === 'drive' && gamepadPause && padSeen));
    if (want && padTimer === null) {
      tracker.rearm();
      padTimer = setInterval(pollPads, PAD_POLL_MS);
    } else if (!want && padTimer !== null) {
      clearInterval(padTimer);
      padTimer = null;
    }
  };

  /** Re-derives the styling hooks from the state, after any screen change. */
  const refresh = (): void => {
    const current = screen();
    writeScreen(current === 'lost' ? 'lost' : current === 'paused' ? 'paused' : current === 'drive' ? 'drive' : 'title');
    writeDrive(visible && title.state === 'hidden' ? 'on' : 'off');
    if (hintPending && title.state === 'hidden') {
      // the first-run hint was asked for behind the title screen: it starts now
      hintPending = false;
      transient.showHint();
    }
    if (current !== lastScreen) {
      lastScreen = current;
      // a button held across a change of screen belongs to the screen it was pressed on
      tracker.rearm();
    }
    syncPadPoll();
  };

  const tripText = (): void => {
    const distance = formatDistance(num[TRIP_DISTANCE]!, units);
    pause.setTrip(distance.value, distance.unit, formatDuration(num[TRIP_TIME]!), String(Math.min(999, Math.round(speedIn(num[TRIP_TOP]!, units)))), unitLabel(units));
  };

  const resetTrip = (): void => {
    num[TRIP_TIME] = 0;
    num[TRIP_DISTANCE] = 0;
    num[TRIP_TOP] = 0;
  };

  const applyUnits = (): void => {
    writeUnits(units);
    cluster.setUnit(unitLabel(units));
    routeCard.setUnits(units);
    pause.setUnits(units);
    tripText();
    journeyKey = Number.NaN; // force the journey readout and the route caption to reformat
    captionKey = Number.NaN;
    speedGate.reset(); // and let the speed readout switch at once
  };

  const applyMuted = (): void => {
    topbar.setMuted(muted);
    pause.setMuted(muted);
  };

  const setPerfVisible = (show: boolean): void => {
    topbar.setPerfVisible(show);
    perfGate.reset();
    if (show && lastStats !== null) topbar.setPerf(lastStats);
  };

  // --- player actions (these emit commands) ----------------------------------------------------
  const start = (): void => {
    if (title.state !== 'ready') return;
    title.hide();
    refresh();
    emit({ type: 'startDrive' });
  };

  const playerPause = (byKeys: boolean): void => {
    if (screen() !== 'drive') return;
    tripText();
    pause.show(byKeys);
    refresh();
    emit({ type: 'pause' });
  };

  const playerResume = (): void => {
    if (!pause.visible) return;
    pause.hide();
    refresh();
    emit({ type: 'resume' });
  };

  const playerMute = (announce: boolean): void => {
    muted = !muted;
    applyMuted();
    if (announce) transient.flash(muted ? 'Sound off' : 'Sound on');
    emit({ type: 'toggleSound', muted });
  };

  /** HUD → HUD with the performance line → hidden → HUD. */
  const cycleDisplay = (): void => {
    if (!visible) {
      visible = true;
      setPerfVisible(false);
      transient.flash('Display on');
    } else if (!topbar.perfVisible) {
      setPerfVisible(true);
      transient.flash('Performance readout on');
    } else {
      setPerfVisible(false);
      visible = false;
      transient.flash(displayKey ? 'Display hidden \u2014 press H to show' : 'Display hidden');
    }
    refresh();
  };

  topbar.onSound(() => playerMute(false));
  topbar.onPause(() => playerPause(false));
  title.onStart(start);
  pause.on({
    resume: playerResume,
    restart(): void {
      pause.hide();
      resetTrip();
      refresh();
      emit({ type: 'restart' });
    },
    garage(): void {
      pause.hide();
      refresh();
      emit({ type: 'openGarage' });
    },
    photo(): void {
      pause.hide();
      refresh();
      emit({ type: 'openPhoto' });
    },
    tier(tier: QualityTierName): void {
      pause.setTier(tier);
      emit({ type: 'setTier', tier });
    },
    units(next: HudUnits): void {
      if (next === units) return;
      units = next;
      applyUnits();
      if (persist) writeStored(UNITS_STORAGE_KEY, units);
      emit({ type: 'setUnits', units });
    },
    mute: () => playerMute(false),
    volume(next: number): void {
      volume = clamp01(next);
      emit({ type: 'setVolume', volume });
      if (muted && volume > 0) playerMute(false);
    },
    mode(next: HudMode): void {
      pause.setMode(next);
      pause.hide();
      refresh();
      emit({ type: 'setMode', mode: next });
    },
    steering(next: HudSteering): void {
      emit({ type: 'setSteering', steering: { sensitivity: next.sensitivity, returnSpeed: next.returnSpeed, assist: next.assist } });
    },
    mood(next: string): void {
      emit({ type: 'setMood', mood: next });
    },
  });

  const keyOptions = { displayKey };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (isTextEntry(event.target)) return;
    const current = screen();
    transient.noteKey(keyCode(event));
    const intent = keyIntent(current, event, keyOptions);
    // The game never also acts on a key pressed on one of the HUD's screens, or on one of the
    // HUD's own keys. (Key-ups are not touched, so a key held across a change of screen still
    // releases.)
    if (keyHeldBack(current, event, keyOptions)) event.stopPropagation();
    if (intent === null) return;
    switch (intent) {
      case 'start':
        start();
        break;
      case 'pause':
        event.preventDefault();
        playerPause(true);
        break;
      case 'resume':
        event.preventDefault();
        playerResume();
        break;
      case 'toggleMute':
        playerMute(true);
        break;
      case 'cycleDisplay':
        cycleDisplay();
        break;
      case 'navUp':
        event.preventDefault();
        pause.navigate('up', event.repeat);
        break;
      case 'navDown':
        event.preventDefault();
        pause.navigate('down', event.repeat);
        break;
      case 'navLeft':
        event.preventDefault();
        pause.navigate('left', event.repeat);
        break;
      case 'navRight':
        event.preventDefault();
        pause.navigate('right', event.repeat);
        break;
      case 'navNext':
        event.preventDefault();
        pause.tab(1);
        break;
      case 'navPrev':
        event.preventDefault();
        pause.tab(-1);
        break;
      case 'confirm':
        event.preventDefault();
        if (current === 'lost') transient.continueNow();
        else if (title.retry()) refresh();
        break;
    }
  };
  // capture phase on the window: this runs before any other key handling on the page
  win?.addEventListener('keydown', onKeyDown, true);

  const onPadSignal = (signal: PadSignal): void => {
    switch (screen()) {
      case 'title-ready':
        if (signal === 'any') start();
        break;
      case 'title-error':
        if (signal === 'accept' && title.retry()) refresh();
        break;
      case 'lost':
        if (signal === 'accept') transient.continueNow();
        break;
      case 'paused':
        if (signal === 'up' || signal === 'down' || signal === 'left' || signal === 'right') pause.navigate(signal);
        else if (signal === 'accept') pause.activate();
        else if (signal === 'back' || signal === 'menu') playerResume();
        break;
      case 'drive':
        if (signal === 'menu' && gamepadPause) playerPause(true);
        break;
      case 'title-loading':
        break;
    }
  };

  function pollPads(): void {
    let pads: ArrayLike<PadLike | null> | null = null;
    try {
      pads = win?.navigator.getGamepads?.() ?? null;
    } catch {
      // blocked by a permissions policy: stop asking
      gamepadOn = false;
      syncPadPoll();
      return;
    }
    tracker.poll(pads, clock(), onPadSignal);
    if (tracker.present !== padSeen) {
      padSeen = tracker.present;
      syncPadPoll();
    }
  }

  const onPadConnected = (): void => {
    padSeen = true;
    syncPadPoll();
  };
  if (gamepadOn) win?.addEventListener('gamepadconnected', onPadConnected);

  // --- driving widgets -------------------------------------------------------------------------
  const writeSpeed = (speedMps: number, now: number): void => {
    shownSpeed = steadyRound(shownSpeed, speedIn(speedMps, units));
    if (shownSpeed === writtenSpeed || !speedGate.ready(now)) return;
    writtenSpeed = shownSpeed;
    cluster.setSpeed(String(Math.min(999, shownSpeed)));
  };

  const updateJourney = (distance: number): void => {
    if (route === null) return;
    const ahead = findNextLandmark(landmarks, distance, route, found) ? found.ahead : route.closed ? route.length : Math.max(0, route.length - distance);
    nextIndex = found.index;
    const key = quantizeIndex(ahead, JOURNEY_STEP);
    if (key !== journeyKey || nextIndex !== journeyNext) {
      journeyKey = key;
      journeyNext = nextIndex;
      const text = formatDistance(ahead, units);
      if (nextIndex >= 0) journey.setNext('Next', landmarks[nextIndex]!.name, text.value, text.unit);
      else if (landmarks.length > 0) journey.setNext('Next', 'End of the road', text.value, text.unit);
      else journey.setNext('Route', route.closed ? 'Open road' : 'End of the road', text.value, text.unit);
    }
    const progress = routeProgress(distance, route);
    journey.setProgress(progress, nextIndex);
    // route card caption: distance driven of the route's length, refreshed every 50 m
    const driven = progress * route.length;
    const bucket = quantizeIndex(driven, 50);
    if (bucket !== captionKey) {
      captionKey = bucket;
      const total = formatRouteLength(route.length, units);
      routeCard.setCaption(formatRouteLength(driven, units).value, ` / ${total.value} ${total.unit}`);
    }
  };

  applyUnits();
  applyMuted();
  pause.setVolume(volume);
  refresh();

  return {
    get screen(): HudScreenName {
      return screenName();
    },

    // --- Hud (src/app/types.ts) --------------------------------------------------------------
    update(stats: FrameStats): void {
      lastStats = stats;
      writeBackend(stats.backend);
      writeTier(stats.tier);
      pause.setTier(stats.tier);
      if (!driveFed) {
        // first-HUD wiring: no updateDrive yet, so the cluster runs on FrameStats alone
        const mps = stats.speedKmh / MPS_TO_KMH;
        writeSpeed(mps, clock());
        cluster.setAutopilot(stats.autopilot);
        cluster.setGear(stats.speedKmh < -0.5 ? 'R' : stats.speedKmh > 0.5 ? 'D' : 'N');
      }
      if (topbar.perfVisible && perfGate.ready(clock())) topbar.setPerf(stats);
    },

    flash(message: string): void {
      transient.flash(message);
    },

    setVisible(next: boolean): void {
      visible = next;
      refresh();
    },

    loadingProgress(fraction: number, label: string): void {
      loading = true;
      title.setProgress(fraction, label);
      if (title.state !== 'loading') {
        title.show('loading');
        refresh();
      }
    },

    loadingDone(): void {
      const wasLoading = loading;
      loading = false;
      if (title.state === 'hidden') return;
      if (wasLoading) title.setProgress(1, 'Ready');
      if (!visible) {
        // the app runs with the HUD switched off (captures, automated runs): no prompt to wait at
        title.hide();
      } else {
        title.show('ready');
      }
      refresh();
    },

    loadingError(message: string, retry: () => void): void {
      loading = true;
      title.setError(message, retry);
      refresh();
    },

    deviceLost(onContinue: () => void): void {
      transient.deviceLost(onContinue);
      refresh();
    },

    showControlsHint(): void {
      // behind the title screen the hint would time out unseen, so it waits for the drive to start
      if (title.state !== 'hidden') hintPending = true;
      else transient.showHint();
    },

    // --- HudV2 -------------------------------------------------------------------------------
    setRoute(road: RoadPath, marks: readonly HudLandmark[]): void {
      const poly = sampleRoute(road);
      route = poly.length > 0 ? { length: poly.length, closed: poly.closed } : null;
      landmarks = route !== null ? normaliseLandmarks(marks, route) : [];
      revealed = new Set();
      nextIndex = -1;
      num[LAST_ROUTE_DISTANCE] = Number.NaN;
      journeyKey = Number.NaN;
      journeyNext = -2;
      captionKey = Number.NaN;
      resetTrip();
      routeCard.setRoute(route !== null ? poly : null, landmarks);
      journey.setRoute(route, landmarks);
      if (route !== null) updateJourney(0);
    },

    rearmLandmarks(): void {
      revealed = new Set();
    },

    updateDrive(state: HudDriveState): void {
      const now = clock();
      const last = num[LAST_DRIVE_MS]!;
      const dt = last === last ? Math.min(0.1, Math.max(0, (now - last) / 1000)) : 0;
      num[LAST_DRIVE_MS] = now;
      if (!driveFed) {
        driveFed = true;
        num[REV] = clamp01(state.rpm01);
      }
      const driving = title.state === 'hidden' && !pause.visible && !transient.lost;

      writeSpeed(state.speedMps, now);
      if (state.gear !== lastGearRaw) {
        lastGearRaw = state.gear;
        cluster.setGear(formatGear(state.gear));
      }
      if (state.mode !== lastModeRaw) {
        lastModeRaw = state.mode;
        cluster.setMode(formatMode(state.mode));
      }
      num[REV] = damp(num[REV]!, clamp01(state.rpm01), dt, REV_TAU);
      cluster.setRev(num[REV]!);
      cluster.setAbs(state.abs);
      cluster.setAutopilot(state.autopilot);
      cluster.setDamage(damageLevel(state.damage01), damagePercent(state.damage01));

      // the drive so far, for the pause menu: time at the wheel, ground covered, top speed
      if (driving && dt > 0) {
        const pace = Math.abs(state.speedMps);
        if (pace === pace && pace !== Infinity) {
          num[TRIP_TIME] = num[TRIP_TIME]! + dt;
          num[TRIP_DISTANCE] = num[TRIP_DISTANCE]! + pace * dt;
          if (pace > num[TRIP_TOP]!) num[TRIP_TOP] = pace;
        }
      }

      if (route === null) return;
      const distance = Number.isFinite(state.routeDistance) ? state.routeDistance : 0;
      if (landmarkReveal && driving && landmarks.length > 0) {
        const passed = passedLandmark(landmarks, num[LAST_ROUTE_DISTANCE]!, distance, route);
        if (passed >= 0 && !revealed.has(passed)) {
          revealed.add(passed);
          transient.reveal(landmarks[passed]!.name);
        }
      }
      num[LAST_ROUTE_DISTANCE] = distance;
      updateJourney(distance);
      routeCard.update(now, state, nextIndex);
    },

    onCommand(cb: (command: HudCommand) => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },

    setUnits(next: HudUnits): void {
      const value: HudUnits = next === 'mph' ? 'mph' : 'kmh';
      if (value === units) return;
      units = value;
      applyUnits();
      if (persist) writeStored(UNITS_STORAGE_KEY, units);
    },

    showTitle(): void {
      title.show(loading ? 'loading' : 'ready');
      refresh();
    },

    hideTitle(): void {
      title.hide();
      refresh();
    },

    showPause(): void {
      if (title.state !== 'hidden' || transient.lost) return;
      tripText();
      pause.show(false);
      refresh();
    },

    hidePause(): void {
      pause.hide();
      refresh();
    },

    setMuted(next: boolean): void {
      muted = next === true;
      applyMuted();
    },

    setVolume(volume01: number): void {
      volume = clamp01(volume01);
      pause.setVolume(volume);
    },

    setMode(next: HudMode): void {
      pause.setMode(next);
    },

    setMoods(options: readonly (readonly [value: string, label: string])[], current: string): void {
      pause.setMoods(options, current);
    },

    setSteering(next: HudSteering): void {
      pause.setSteering(next);
    },

    setRecovery(secondsRemaining: number | null): void {
      transient.setRecovery(secondsRemaining);
    },

    setPerfVisible,

    cycleDisplay,

    dispose(): void {
      win?.removeEventListener('keydown', onKeyDown, true);
      win?.removeEventListener('gamepadconnected', onPadConnected);
      gamepadOn = false;
      syncPadPoll();
      cluster.dispose();
      routeCard.dispose();
      title.dispose();
      transient.dispose();
      listeners.clear();
      hud.remove();
    },
  };
}
