/**
 * Entry point (spec: "Integration → Boot sequence").
 *
 *   1. Parse `?renderer` and `?tier` (plus `?d`, `?camera`, `?autopilot`, `?hud`; see app/boot.ts)
 *      and `?car=m4|coupe|hyper` (config/cars.ts; a car whose files are missing gives the built-in one).
 *   2. Create the render context and initialise Rapier in parallel.
 *   3. Load the first-load assets (≤ 25 MB, review decision R3) with progress on the loading screen.
 *   4. Build the world, the car, the cameras and the input.
 *   5. Precompile every pipeline behind the loading screen.
 *   6. Hide the loading screen and start the fixed-step loop.
 *   7. After the first drive frames, start streaming the 2k assets.
 *
 * Keys (input/): W A S D or arrows drive · Space ABS brake · Z/X gears · G drive mode · L headlights ·
 * C next camera · P autopilot · Q quality · R reset the car to the road. HUD (hud/): Esc pause · M sound ·
 * H display. Game (app/game-keys.ts): 1–8 camera views · hold B to look back · T time trial ·
 * N route map · Enter on the lap summary.
 * Flow: title screen while loading, "press any key" over the live scene (slow orbit round the car),
 * then the Tour (app/play.ts, game/): route card, minimap, landmarks, lap summary; or a Time trial.
 * Failure paths: loading errors show Retry; GPU device loss (R4) shows "Graphics were reset —
 * click to continue" and resumes at the same road distance and camera after a reload.
 *
 * Dev and test-mode builds (never production) also expose window.__strada (read-only diagnostics)
 * and window.__stradaTest (test hooks). The look harness in dev/look/ drives the game through
 * __stradaTest.look: keep createLookHooks() and the `look?.` lines of the frame loop when this
 * file is reworked (tests/e2e/look.spec.ts and production.spec.ts check both sides).
 */
import './styles.css';
import { createRenderContext, FrameClock, type StradaRenderContext } from './render';
import { buildWorld, createAssetLoader, type StradaWorld, type WorldAssetLoader } from './world';
import { CAR_ASSET_ID, createAutopilot, createCar, loadCarSpec, type RoadAutopilot, setRoadGrip, type StradaCar, wetAsphaltGrip } from './car';
import { CAMERA_VIEW_LABEL, createCameraDirector, fitCamerasToCar, isCameraView, type StradaCameraDirector, viewListener } from './camera';
import { createInput, type StradaInput } from './input';
import { createHud, type HudDriveState, type HudV2 } from './hud';
import { createGameSound, type GameSound } from './app/sound';
import { createPlay, type HoldReason } from './app/play';
import { bindGameKeys } from './app/game-keys';
import { createExtras, type ExtraName, takePicture } from './app/extras';
import { createGhostCar, type GhostCar } from './app/ghost-car';
import { createPhotoCamera } from './app/photo-camera';
import { DEFAULT_PAINT_ID, forestRoute, type GameRoute, lakeRoute, type OvertakeCar, type Paint, RACE_PARAM } from './game';
import { createFixedStepLoop, createFrameTimer, type FixedStepLoop } from './app/loop';
import { createPhysics, type StradaPhysics } from './app/physics';
import {
  applySceneOverrides,
  arbitrateControls,
  assetsLabel,
  createRecoveryMonitor,
  createRoadTracker,
  describeBootError,
  LOADING_LABELS,
  type LoadingPhase,
  parseBootOptions,
  phaseProgress,
  type RecoveryReason,
  type RoadTracker,
  saveResume,
  type FrameSamples,
  type StradaDiagnostics,
  takeResume,
  type KeyValueStore,
} from './app/boot';
import type { Action, Controls, FrameStats, QualityTierName } from './app/types';
import { SCENE_AUTUMN } from './config/scene-autumn';
import { isLakeMood, LAKE_DEFAULT_MOOD, LAKE_MOOD_LABELS, LAKE_MOOD_NAMES, LAKE_SCENES, type LakeMood, lakeSky, lakeWeather, parseLakeMood } from './config/scene-lake';
import { buildLakeWorld, CORRIDOR, LAKE_VIEW_DISTANCE, type LakeWorld } from './route';
import { createTraffic, parseTrafficOption, preloadTraffic, type Traffic } from './traffic';
import { nextTier, QUALITY_TIERS, readStoredTier, storeTier } from './config/quality';
import { GAME_TAGLINE, GAME_TITLE } from './config/brand';
import { beginCarLoad, carCheckpoint, type CarDiagnostics, type CarStatus, describeCarStatus, resolveCar, startCar } from './config/cars';
// Look harness (dev/look/README.md). Only reached behind DIAGNOSTICS_ENABLED, so production
// bundles tree-shake the module away (tests/e2e/production.spec.ts checks).
import { createLookHooks, type LookHooks } from '../dev/look/hooks';
// Sound meter for the e2e specs (dev/game/meter.ts), behind the same gate.
import { createSoundMeter, type SoundLevels } from '../dev/game/meter';

/** Test hooks that act on the game (dev and e2e builds only; never in production). */
export interface StradaTestHooks {
  /** fires the render context's device-lost path, as a real GPU reset would (R4) */
  simulateDeviceLoss(): void;
  /** the live game objects, for console debugging and look tuning */
  readonly game: unknown;
  /**
   * Look harness: free camera, car placement, simulation pause, burst benchmark and per-pass
   * frame statistics (dev/look/hooks.ts; driven by dev/look/capture.mjs).
   */
  readonly look: LookHooks;
  /** levels of the engine stems and the master output, dB (dev/game/meter.ts) */
  soundLevels(): SoundLevels | null;
}

/** The game on top of the drive (dev and e2e builds only): views, modes, sound, steering. */
export interface GameDiagnostics {
  /** the camera view the player chose, and whether B is held */
  readonly view: string | null;
  readonly lookBack: boolean;
  /** the HUD screen in front ('title', 'drive', 'paused', 'lost') */
  readonly screen: string | null;
  /** the simulation is held (pause menu or lap summary) */
  readonly held: boolean;
  readonly game: {
    readonly started: boolean;
    readonly mode: string;
    readonly phase: string;
    readonly lap: number;
    readonly lapTime: number;
    readonly offset: number;
    readonly routeLength: number;
    readonly summaryOpen: boolean;
    readonly mapVisible: boolean;
    readonly holdCar: boolean;
    readonly laps: number;
  } | null;
  /** the controls the car was given on the last step, and what its front wheels do */
  readonly steer: { readonly input: number; readonly throttle: number; readonly brake: number; readonly wheelAngle: number; readonly assist: number } | null;
  readonly steering: { readonly sensitivity: number; readonly returnSpeed: number; readonly assist: boolean; readonly connected: boolean } | null;
  readonly sound: { readonly state: string; readonly engine: string; readonly voice: string; readonly muted: boolean; readonly paused: boolean } | null;
  readonly car: { readonly gear: number; readonly rpm: number; readonly driveMode: string; readonly headlights: boolean; readonly beams: boolean; readonly damage01: number } | null;
}

declare global {
  interface Window {
    /** read-only diagnostics, dev and e2e builds only (see StradaDiagnostics; `car` says which car is on screen) */
    __strada?: StradaDiagnostics & CarDiagnostics & { readonly play: GameDiagnostics };
    __stradaTest?: StradaTestHooks;
  }
}

const MANIFEST_URL = `${import.meta.env.BASE_URL}assets/manifest.json`;
/** window.__strada exists only in `vite` dev and `vite build --mode e2e` builds */
const DIAGNOSTICS_ENABLED = import.meta.env.DEV || import.meta.env.MODE === 'e2e';
const QUERY = new URLSearchParams(window.location.search);
/** The lake route (src/route) is the scene the game opens with; `?scene=forest` selects the beech forest (src/world) */
const SCENE_ID: 'lake' | 'forest' = (QUERY.get('scene') ?? '').trim().toLowerCase() === 'forest' ? 'forest' : 'lake';
/** where the player's time of day is kept (the pause menu's Time of day row) */
const MOOD_STORAGE_KEY = 'game.mood';
/**
 * `?mood=dusk|day|golden|rain|night` (config/scene-lake.ts); without it the time of day the player
 * last picked in the pause menu, else the default (the evening). A mood whose own sky is not in the
 * sky library is shown as the evening, which has its sky.
 */
const LAKE_MOOD: LakeMood = ((): LakeMood => {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(MOOD_STORAGE_KEY);
  } catch {
    stored = null; // storage blocked
  }
  const asked = QUERY.has('mood') ? parseLakeMood(QUERY.get('mood')) : isLakeMood(stored) ? stored : LAKE_DEFAULT_MOOD;
  return lakeSky(asked).placeholder ? 'dusk' : asked;
})();
const SCENE_BASE = SCENE_ID === 'lake' ? LAKE_SCENES[LAKE_MOOD] : SCENE_AUTUMN;
/** the scene; dev builds accept `?sunAz=&sunEl=` for look tuning */
const SCENE = DIAGNOSTICS_ENABLED ? applySceneOverrides(SCENE_BASE, window.location.search) : SCENE_BASE;
/** drive frames before the 2k textures start streaming (R3: "after the first drive") */
const STREAM_AFTER_FRAMES = 120;
/** consecutive failing frames before the loop gives up and offers a reload */
const MAX_FRAME_FAILURES = 30;
/** frames over which an autopilot request made at start-up is retried (see run()) */
const AUTOPILOT_START_FRAMES = 180;
const CURSOR_IDLE_MS = 2500;
/** frames drawn after a change in the garage or photo mode, until the picture is still */
const EXTRA_SETTLE_FRAMES = 24;
/** how far left of the middle the car stands in the garage, beside the panel */
const GARAGE_ASIDE = 0.36;
const NO_CARS: readonly OvertakeCar[] = [];

interface Game {
  readonly assets: WorldAssetLoader;
  readonly render: StradaRenderContext;
  readonly physics: StradaPhysics;
  readonly world: StradaWorld | LakeWorld;
  readonly car: StradaCar;
  readonly autopilot: RoadAutopilot;
  readonly cameras: StradaCameraDirector;
  readonly input: StradaInput;
  readonly loop: FixedStepLoop;
  readonly tracker: RoadTracker;
  /** the drive should start with the autopilot on (`?autopilot=1`, or a resume after device loss) */
  readonly autopilotAtStart: boolean;
  /** the drive resumes after a graphics reset: no title screen */
  readonly resumed: boolean;
  /** where the car was put at the start (a tour restart goes back there) */
  readonly spawnDistance: number;
  readonly route: GameRoute;
  readonly sound: GameSound;
  /** other cars on the lake loop (src/traffic); null with `?traffic=0`, in the forest, or if they failed to load */
  readonly traffic: Traffic | null;
  /** the lap the player races, drawn as a car of light */
  readonly ghost: GhostCar;
}

function localStore(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage access can throw when blocked
  }
}

/** The car held on the grid during a time-trial countdown. */
const HOLD_CONTROLS: Readonly<Controls> = Object.freeze({ throttle: 0, brake: 0, steer: 0, handbrake: true });

function sessionStore(): KeyValueStore | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null; // storage access can throw when blocked
  }
}

function requireCanvas(): HTMLCanvasElement {
  const existing = document.getElementById('view');
  if (existing instanceof HTMLCanvasElement) return existing;
  const canvas = document.createElement('canvas');
  canvas.id = 'view';
  document.body.prepend(canvas);
  return canvas;
}

// ---------------------------------------------------------------------------------------------
// Diagnostics state (a plain object the getters read; written by boot and the frame loop)
// ---------------------------------------------------------------------------------------------

interface LiveStats {
  ready: boolean;
  error: string | null;
  frames: number;
  fps: number;
  frameMs: number;
  cpuMs: number;
  physicsMs: number;
  updateMs: number;
  renderCpuMs: number;
  gpuMs: number | null;
  renderScale: number;
  drawCalls: number;
  triangles: number;
  speedKmh: number;
  heightAboveRoad: number;
  streaming: boolean;
  cuts: number;
  bootMs: Record<string, number>;
  car: CarStatus | null;
  /** the controls the car got on the last fixed step */
  controls: Controls;
  held: boolean;
}

const live: LiveStats = {
  ready: false,
  error: null,
  frames: 0,
  fps: 0,
  frameMs: 0,
  cpuMs: 0,
  physicsMs: 0,
  updateMs: 0,
  renderCpuMs: 0,
  gpuMs: null,
  renderScale: 1,
  drawCalls: 0,
  triangles: 0,
  speedKmh: 0,
  heightAboveRoad: 0,
  streaming: false,
  cuts: 0,
  bootMs: {},
  car: null,
  controls: { throttle: 0, brake: 0, steer: 0, handbrake: false },
  held: false,
};

/** Filled in by run(): the game state behind `window.__strada.play`. */
let readPlay: (() => GameDiagnostics) | null = null;

type FrameRecorder = (frameMs: number, steps: number) => void;
const recorders = new Set<FrameRecorder>();

function installDiagnostics(options: ReturnType<typeof parseBootOptions>, getGame: () => Game | null): void {
  if (!DIAGNOSTICS_ENABLED) return;
  const diagnostics: StradaDiagnostics & CarDiagnostics & { readonly play: GameDiagnostics } = {
    get play() {
      return readPlay?.() ?? { view: null, lookBack: false, screen: null, held: false, game: null, steer: null, steering: null, sound: null, car: null };
    },
    get ready() {
      return live.ready;
    },
    get error() {
      return live.error;
    },
    get backend() {
      return getGame()?.render.backend ?? null;
    },
    get tier() {
      return getGame()?.render.tier ?? null;
    },
    worldTier: options.worldTier,
    get camera() {
      return getGame()?.cameras.mode ?? null;
    },
    get autopilot() {
      return getGame()?.autopilot.engaged ?? false;
    },
    get speedKmh() {
      return live.speedKmh;
    },
    get road() {
      const game = getGame();
      if (game === null) return null;
      const t = game.tracker;
      return {
        length: game.world.road.length,
        halfWidth: game.world.road.halfWidth,
        distance: t.distance,
        lateral: t.lateral,
        travelled: t.travelled,
        maxAbsLateral: t.maxAbsLateral,
      };
    },
    get heightAboveRoad() {
      return live.heightAboveRoad;
    },
    get frames() {
      return live.frames;
    },
    get physicsSteps() {
      return getGame()?.physics.steps ?? 0;
    },
    get fps() {
      return live.fps;
    },
    get frameMs() {
      return live.frameMs;
    },
    get gpuMs() {
      return live.gpuMs;
    },
    get cpuMs() {
      return live.cpuMs;
    },
    get physicsMs() {
      return live.physicsMs;
    },
    get updateMs() {
      return live.updateMs;
    },
    get renderCpuMs() {
      return live.renderCpuMs;
    },
    get renderScale() {
      return live.renderScale;
    },
    get drawCalls() {
      return live.drawCalls;
    },
    get triangles() {
      return live.triangles;
    },
    get streaming() {
      return live.streaming;
    },
    get bootMs() {
      return { ...live.bootMs };
    },
    get cuts() {
      return live.cuts;
    },
    get car() {
      return live.car;
    },
    sample(seconds: number) {
      return new Promise<FrameSamples>((resolve) => {
        const out: FrameSamples = { frameMs: [], cpuMs: [], physicsMs: [], updateMs: [], renderCpuMs: [], gpuMs: [], renderScale: [], steps: [] };
        const end = performance.now() + Math.max(0, seconds) * 1000;
        const record: FrameRecorder = (frameMs, steps) => {
          out.frameMs.push(frameMs);
          out.cpuMs.push(live.cpuMs);
          out.physicsMs.push(live.physicsMs);
          out.updateMs.push(live.updateMs);
          out.renderCpuMs.push(live.renderCpuMs);
          if (live.gpuMs !== null) out.gpuMs.push(live.gpuMs);
          out.renderScale.push(live.renderScale);
          out.steps.push(steps);
          if (performance.now() >= end) {
            recorders.delete(record);
            resolve(out);
          }
        };
        recorders.add(record);
      });
    },
  };
  Object.defineProperty(window, '__strada', { value: Object.freeze(diagnostics), configurable: true });
}

// ---------------------------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------------------------

async function boot(hud: HudV2, canvas: HTMLCanvasElement, options: ReturnType<typeof parseBootOptions>): Promise<Game> {
  const t0 = performance.now();
  let tMark = t0;
  const mark = (name: string): void => {
    const t = performance.now();
    live.bootMs[name] = Math.round(t - tMark);
    tMark = t;
  };

  let phase: LoadingPhase = 'renderer';
  const show = (next: LoadingPhase, fraction = 0, label: string = LOADING_LABELS[next]): void => {
    phase = next;
    hud.loadingProgress(phaseProgress(next, fraction), label);
  };
  show('renderer');

  const resume = takeResume(sessionStore(), Date.now());
  if (resume !== null) console.info(`[strada] resuming at ${resume.distance.toFixed(0)} m (${resume.camera})`);

  const assets = createAssetLoader(MANIFEST_URL);
  // the traffic's vehicles download alongside the world (`?traffic=0` leaves the traffic out)
  const trafficVehicles = SCENE_ID === 'lake' && parseTrafficOption(window.location.search) ? preloadTraffic(import.meta.env.BASE_URL) : null;
  assets.onProgress((loaded, total) => {
    if (phase !== 'renderer' && phase !== 'assets') return;
    if (total > 0 && loaded >= total) {
      show('world');
      return;
    }
    hud.loadingProgress(phaseProgress('assets', total > 0 ? loaded / total : 0), assetsLabel(loaded, total));
  });
  // Start the car's downloads now so they overlap the renderer start-up and the world's textures:
  // the spec and the model of the car the address asks for (`?car=`, config/cars.ts), or the
  // built-in car's model, which createCar() takes from the asset loader (it loads the file
  // directly if that fails). The built-in model is also started as soon as the requested car's
  // spec turns out to be missing, because that car then takes its place.
  const carLoad = beginCarLoad(resolveCar(window.location.search), import.meta.env.BASE_URL, {
    loadSpec: (url) => loadCarSpec(url),
    prefetch: (url) => void fetch(url).then((response) => response.arrayBuffer()).catch(() => undefined),
  });
  const prefetchBuiltInCar = (): void => void assets.gltf(CAR_ASSET_ID).catch(() => undefined);
  if (carLoad.files === null) prefetchBuiltInCar();
  else void carLoad.files.then((files) => (files.spec === null ? prefetchBuiltInCar() : undefined));

  const [render, physics] = await Promise.all([
    createRenderContext(canvas, { forceWebGL: options.forceWebGL, tier: options.tier, scene: SCENE, assets, ...(SCENE_ID === 'lake' ? { weather: lakeWeather(LAKE_MOOD) } : {}) }),
    createPhysics(),
  ]);
  render.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
  mark('renderer');
  if (phase === 'renderer') show('assets');

  const worldContext = { scene: render.scene, physics, sceneData: SCENE, assets, tier: options.worldTier };
  // the lake world hands its far-shore lights to the render context's lamps
  const world = SCENE_ID === 'lake' ? await buildLakeWorld({ ...worldContext, createLamps: (lamps) => render.createLamps(lamps) }) : await buildWorld(worldContext);
  mark('world');

  show('car');
  const road = world.road;
  const startDistance = road.wrap(resume?.distance ?? options.spawnDistance ?? SCENE.road.spawnDistance);
  // a wet road (the rain) keeps only part of its grip, for the player's car and the autopilot alike
  setRoadGrip(wetAsphaltGrip(SCENE.wetness ?? 0));
  // the car the address asked for; the built-in car, with one warning, when its files cannot be loaded
  const { car, status: carStatus } = await startCar<StradaCar>(carLoad, {
    create: (spec, look) => createCar({ scene: render.scene, physics, road, assets, spawnDistance: startDistance, spec, look }),
    checkpoint: () => carCheckpoint(render.scene, physics.world),
    warn: (message) => console.warn(message),
  });
  live.car = carStatus;
  const autopilot = createAutopilot(road);
  // other cars on the loop; the drive goes on without them if they cannot be loaded
  const traffic: Traffic | null =
    trafficVehicles === null
      ? null
      : await createTraffic({
          scene: render.scene, physics, road, tier: options.worldTier, baseUrl: import.meta.env.BASE_URL, player: car.spec, spawnDistance: startDistance,
          halfWidth: road.halfWidth, shoulder: SCENE.road.shoulderWidth, crownDrop: CORRIDOR.crownDrop, enclosureAt: (d) => (world as LakeWorld).enclosureAt(d), groundAt: (x, z) => (world as LakeWorld).heightAt(x, z), vehicles: trafficVehicles,
        }).catch((error: unknown) => {
          console.warn('[strada] traffic left out:', error);
          return null;
        });
  // the autopilot keeps its distance behind a slower car
  if (traffic !== null) autopilot.setObstacleSource(traffic.obstacleAhead);
  // Scene A's trunks start at forest.corridor from the centre line and the canopy closes over the
  // road: tripods stand on the clear strip beyond the paved edge and drones are off (they would
  // only see leaves).
  const clearStrip = Math.max(0.8, SCENE.forest.corridor - road.halfWidth);
  // chase distance and height, the cockpit lens and the roadside aim follow the size of the car on screen
  const carFit = fitCamerasToCar(car.spec);
  const cameraParam = (QUERY.get('camera') ?? '').trim().toLowerCase();
  const initialView = isCameraView(resume?.view) ? resume.view : isCameraView(cameraParam) ? cameraParam : undefined;
  const cameras = createCameraDirector(
    // the terrain keeps the outside views out of cuttings and rock walls
    { road, aspect: window.innerWidth / Math.max(1, window.innerHeight), heightAt: (x, z) => world.heightAt(x, z) },
    {
      initialMode: resume?.camera ?? options.camera ?? 'tpv',
      initialView,
      views: carFit.views,
      // the lake's peaks stand kilometres away: its cameras need a far plane to match
      far: SCENE_ID === 'lake' ? LAKE_VIEW_DISTANCE : undefined,
      tpv: carFit.tpv,
      fpv: carFit.fpv,
      roadside: carFit.roadside,
      anchors: { ...carFit.anchors, clearance: clearStrip, tripodEdgeOffset: [Math.min(0.6, clearStrip * 0.4), Math.max(0.7, clearStrip - 0.25)], droneEvery: 0 },
    },
  );
  render.setCamera(cameras.camera);
  cameras.onCut(() => {
    live.cuts += 1;
    // a mode switch, a new roadside shot or a teleport: temporal history (anti-aliasing, ambient
    // occlusion, reflections) from the previous view must not ghost into this one
    render.resetHistory?.();
  });
  const input = createInput(window);
  const loop = createFixedStepLoop();
  const tracker = createRoadTracker(road, startDistance);
  // the car's lamps follow the render context's beams (on at dusk, off by day); L switches both
  car.setHeadlights(render.headlights);
  // the M4's voice (turbocharged straight six) and rev range come from its spec
  const sound = createGameSound({ spec: car.spec, wetness: SCENE.wetness ?? 0, store: localStore() });
  sound.setDriveMode(car.driveMode);
  const spawnDistance = road.wrap(options.spawnDistance ?? SCENE.road.spawnDistance);
  const route = SCENE_ID === 'lake' ? lakeRoute(road.length, road.wrap(SCENE.road.spawnDistance)) : forestRoute(road.length, road.wrap(SCENE.road.spawnDistance));
  hud.setRoute(road, route.landmarks);
  mark('car');

  // place everything once so the forest selects the trees around the first view
  car.syncVisual(1);
  const first = car.visualState();
  const camera = cameras.update(first, car.cockpitAnchor, 0);
  tracker.update(first.position);
  // in place and in view while the shaders are built, so that the first race does not stutter
  const ghost = createGhostCar({ scene: render.scene, model: car.model, road, startDistance: route.startDistance });
  ghost.show({ offset: startDistance - route.startDistance, lateral: 0, drift: 0, finished: false }, first.position);
  world.update(0, camera.position);
  render.setFocus(first.position);

  show('compile');
  await render.precompile();
  mark('compile');
  if (options.tier === 'auto') {
    // Remember the benchmark's pick: the next visit builds the world (forest density, LOD) at the
    // same tier and skips the benchmark. Q still cycles and stores; ?tier=auto measures again.
    storeTier(render.tier);
    if (render.tier !== options.worldTier) console.info(`[strada] auto tier ${render.tier}; the world was built at ${options.worldTier} (matches from the next visit)`);
  }
  live.bootMs.total = Math.round(performance.now() - t0);
  console.info(
    `[strada] ready in ${live.bootMs.total} ms on ${render.backend} · tier ${render.tier} · world ${options.worldTier} · car ${describeCarStatus(carStatus)}`,
    live.bootMs,
  );

  const autopilotAtStart = resume?.autopilot === true || options.autopilot;
  if (autopilotAtStart) autopilot.engaged = true; // may be refused until the car stands on its wheels: run() retries
  return { assets, render, physics, world, car, autopilot, cameras, input, loop, tracker, autopilotAtStart, resumed: resume !== null, spawnDistance, route, sound, traffic, ghost };
}

// ---------------------------------------------------------------------------------------------
// Drive
// ---------------------------------------------------------------------------------------------

function run(game: Game, hud: HudV2, options: ReturnType<typeof parseBootOptions>): void {
  const { assets, render, physics, world, car, autopilot, cameras, input, loop, tracker, sound, traffic, ghost } = game;
  const timer = createFrameTimer();
  const clock = new FrameClock();
  const recovery = createRecoveryMonitor();
  let hudVisible = options.hud;
  let paused = false;
  let stopped = false;
  let tierChanging = false;
  let streamingStarted = false;
  let driveFrames = 0;
  let failures = 0;
  // The autopilot refuses to engage while the car is not on its wheels (car/autopilot.ts), and at
  // start-up no physics step has run yet, so the wheels report no contact. A start-up request is
  // therefore repeated over the first frames of the drive until it is accepted.
  let autopilotStartFrames = game.autopilotAtStart && !autopilot.engaged ? AUTOPILOT_START_FRAMES : 0;
  // why the simulation is held (the pause menu, a lap summary); empty while driving
  const holds = new Set<HoldReason>();
  /** frames still to render while held (after a camera or quality change behind a menu) */
  let redraw = 0;

  hud.setVisible(hudVisible);

  // --- fixed step: input → autopilot arbitration (R5) → vehicle → world -----------------------
  loop.onStep((dt) => {
    // the other cars move first (their bodies are where the world step will find them), and the
    // autopilot then sees where they are
    traffic?.step(dt, car.state());
    let controls: Controls;
    if (play.holdCar) {
      input.read(); // keeps the pedal ramps honest: a W held through the countdown launches the car
      controls = HOLD_CONTROLS;
    } else {
      const decision = arbitrateControls(input.read(), autopilot, () => car.state());
      if (decision.disengaged) hud.flash('Autopilot off \u2014 you have the wheel');
      controls = decision.controls;
    }
    live.controls = controls;
    car.step(controls, dt);
    physics.step();
  });

  /** bookkeeping after the car was moved in one go: road fix, recovery monitor, camera rigs */
  const carTeleported = (distance: number): void => {
    tracker.reset(distance);
    tracker.update(car.state().position);
    recovery.reset();
    cameras.snap();
    traffic?.playerMoved(car.state()); // cars standing where the car now is get out of its way
  };

  const resetCar = (reason: 'manual' | 'stuck' | RecoveryReason): void => {
    const state = car.state();
    const p = state.position;
    const valid = Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
    // a reset never gains ground on the lap: ahead of the lap's progress it lands where the lap stands
    const distance = play.resetTarget(valid ? world.road.closest(p).distance : tracker.distance);
    car.resetTo(distance);
    carTeleported(distance);
    play.noteReset();
    hud.flash(reason === 'manual' ? 'Back on the road' : reason === 'stuck' ? 'Car put back on the road' : 'Car recovered');
  };

  const setHold = (reason: HoldReason, on: boolean): void => {
    const before = holds.size > 0;
    if (on) holds.add(reason);
    else holds.delete(reason);
    const now = holds.size > 0;
    live.held = now;
    if (now) play.career.save();
    if (now === before) return;
    sound.setHeld(now);
    input.setEnabled(!now && play.started);
    if (now) {
      redraw = 1;
    } else {
      timer.reset();
      clock.resetTimestamp();
    }
  };

  const play = createPlay({
    hud,
    root: document.body,
    road: world.road,
    route: game.route,
    store: localStore(),
    autopilot,
    sound,
    steeringTargets: [input, car],
    spawnDistance: game.spawnDistance,
    carDistance: () => tracker.distance,
    moveCarTo: (distance) => {
      car.resetTo(distance);
      carTeleported(distance);
    },
    onHold: setHold,
    mood: SCENE_ID === 'lake' ? LAKE_MOOD : '',
    race: QUERY.get(RACE_PARAM),
    resumed: game.resumed,
    cars: () => (traffic?.enabled === true ? traffic.sim.cars : NO_CARS),
    setTraffic: (on) => {
      if (traffic !== null && traffic.enabled !== on) traffic.setEnabled(on);
    },
    onMedal: (event) => extras.toast(event),
  });

  // --- garage and photo mode -----------------------------------------------------------------
  const ownPaint = car.materials.paintColor;
  const paintColor = (paint: Paint): string => (paint.id === DEFAULT_PAINT_ID ? ownPaint : paint.color);
  car.materials.setPaintColor(paintColor(play.career.paint));
  const photoCamera = createPhotoCamera(physics, (x, z) => world.heightAt(x, z), () => SCENE_ID === 'lake' && (world as LakeWorld).enclosureAt(tracker.distance) > 0.02, cameras.camera.far);
  /** a picture is to be taken from the next frame */
  let shotPending = false;
  /** the held picture is drawn again until the anti-aliasing has settled */
  const redrawExtra = (): void => {
    redraw = EXTRA_SETTLE_FRAMES;
  };
  const extras = createExtras(document.body, play.career, paintColor, {
    pickPaint(paint) {
      car.materials.setPaintColor(paintColor(paint));
      sound.ui('click');
      redrawExtra();
    },
    turn(yaw, pitch) {
      photoCamera.turn(yaw, pitch);
      redrawExtra();
    },
    dolly(factor) {
      photoCamera.dolly(factor);
      redrawExtra();
    },
    zoom(factor) {
      photoCamera.zoom(factor);
      redrawExtra();
    },
    shoot() {
      shotPending = true;
      redraw = Math.max(redraw, 1);
    },
    close: () => closeExtra(),
  });
  const openExtra = (name: ExtraName): void => {
    if (!play.started || stopped || extras.open !== null) return;
    setHold('extra', true);
    setHold('menu', false);
    const state = car.visualState();
    const q = state.quaternion;
    photoCamera.frame(state.position, { x: 1 - 2 * (q.y * q.y + q.z * q.z), y: 0, z: 2 * (q.x * q.z - q.w * q.y) }, window.innerWidth / Math.max(1, window.innerHeight), name === 'garage' ? GARAGE_ASIDE : 0);
    render.setCamera(photoCamera.camera);
    render.diagnostics.lockRenderScale(1); // a still picture has time for every pixel
    render.resetHistory?.();
    extras.show(name);
    redrawExtra();
  };
  const closeExtra = (): void => {
    if (extras.open === null) return;
    extras.hide();
    shotPending = false;
    render.setCamera(cameras.camera);
    render.diagnostics.lockRenderScale(null);
    render.resetHistory?.();
    setHold('extra', false);
    redraw = 2; // a lap summary may still be up, over the game's own view
  };
  /** Called in the frame that was just drawn: a canvas holds its picture only until then. */
  const savePicture = (): void => {
    void takePicture(render.canvas, GAME_TITLE).then((blob) => {
      if (blob === null) {
        extras.say('The photo could not be saved');
        return;
      }
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${GAME_TITLE.toLowerCase()}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      sound.ui('confirm');
      const before = play.career.medals;
      const fresh = play.notePhoto();
      extras.say(play.career.medals > before ? 'Saved to your downloads \u00b7 new medal' : fresh ? 'Saved to your downloads \u00b7 a new place for Postcards' : 'Saved to your downloads');
    });
  };

  /** The title screen is gone: sound, the player's camera and controls, and the tour. */
  const beginDrive = (): void => {
    if (play.started) return;
    sound.start();
    cameras.setShowcase(false);
    input.setEnabled(holds.size === 0);
    play.begin();
    if (game.autopilotAtStart && !autopilot.engaged) autopilotStartFrames = AUTOPILOT_START_FRAMES;
  };

  car.onImpact((hit) => {
    sound.impact(hit.strength01, hit.pan);
    play.noteImpact(hit.strength01);
  });

  hud.onCommand((command) => {
    if (stopped) return;
    switch (command.type) {
      case 'startDrive':
        beginDrive();
        break;
      case 'pause':
        if (extras.open !== null) {
          // Esc in the garage or photo mode goes back to the drive
          hud.hidePause();
          closeExtra();
          break;
        }
        setHold('menu', true);
        break;
      case 'resume':
        setHold('menu', false);
        break;
      case 'restart':
        setHold('menu', false);
        play.restart();
        break;
      case 'setMode':
        setHold('menu', false);
        if (command.mode === 'trial') play.startTrial();
        else play.startTour();
        break;
      case 'openGarage':
        openExtra('garage');
        break;
      case 'openPhoto':
        openExtra('photo');
        break;
      case 'toggleSound':
        sound.setMuted(command.muted);
        break;
      case 'setVolume':
        sound.setVolume(command.volume);
        break;
      case 'setTier':
        void changeTier(command.tier);
        break;
      case 'setSteering':
        play.setSteering(command.steering);
        break;
      case 'setUnits':
        break; // the HUD has switched its readouts and remembers the choice
      case 'setMood':
        changeMood(command.mood);
        break;
    }
  });
  // the time of day: the lake's moods (the forest has one)
  if (SCENE_ID === 'lake') hud.setMoods(LAKE_MOOD_NAMES.map((mood) => [mood, LAKE_MOOD_LABELS[mood]] as const), LAKE_MOOD);
  hud.setMuted(sound.settings.muted);
  hud.setVolume(sound.settings.volume);

  const stopGameKeys = bindGameKeys(window, {
    view(view) {
      if (!play.started) return;
      cameras.setView(view);
      hud.flash(CAMERA_VIEW_LABEL[view]);
      if (holds.size > 0) redraw = 2;
    },
    lookBack(held) {
      cameras.setLookBack(held);
      if (holds.size > 0) redraw = 2;
    },
    trial() {
      if (play.started && !holds.has('menu')) play.startTrial();
    },
    map() {
      if (play.started) play.toggleMap();
    },
    photo: () => openExtra('photo'),
    garage: () => openExtra('garage'),
    confirm: () => play.confirm(),
  });

  /**
   * A new time of day: the choice is kept, and the drive reloads where it is (the sky, the light and
   * the world's lamps and wet surfaces are built for one mood), as after a graphics reset.
   */
  const changeMood = (mood: string): void => {
    if (!isLakeMood(mood) || mood === LAKE_MOOD || stopped) return;
    try {
      localStorage.setItem(MOOD_STORAGE_KEY, mood);
    } catch {
      // storage blocked: the address carries the choice for this reload
    }
    hud.flash(`${LAKE_MOOD_LABELS[mood]}\u2026`);
    stopped = true;
    stopGameKeys();
    sound.setHeld(true);
    saveResume(sessionStore(), { distance: tracker.distance, camera: cameras.mode, autopilot: autopilot.engaged, view: cameras.view }, Date.now());
    const url = new URL(window.location.href);
    if (url.searchParams.has('mood') || localStore() === null) url.searchParams.set('mood', mood);
    window.location.replace(url.toString());
  };

  const changeTier = async (next: QualityTierName): Promise<void> => {
    if (tierChanging || stopped) return;
    tierChanging = true;
    paused = true; // simulation and rendering hold while the pipeline rebuilds behind the fade
    hud.flash(`Quality: ${QUALITY_TIERS[next].label}`);
    try {
      await render.setTier(next);
    } catch (error) {
      console.error('[strada] quality change failed', error);
      hud.flash('Quality change failed');
    } finally {
      paused = false;
      tierChanging = false;
      redraw = 2; // the menu, if one is open, shows the new quality behind it
      timer.reset();
      clock.resetTimestamp();
    }
  };

  input.onAction((action: Action) => {
    if (stopped) return;
    // gears, drive mode and headlights belong to the car
    const message = car.handleAction(action);
    if (message !== null) {
      if (action === 'toggleHeadlights') render.setHeadlights(car.headlights);
      if (action === 'cycleDriveMode') sound.setDriveMode(car.driveMode);
      if (message !== '') hud.flash(message);
      return;
    }
    switch (action) {
      case 'cycleCamera':
        hud.flash(CAMERA_VIEW_LABEL[cameras.cycleView()]);
        break;
      case 'toggleAutopilot':
        autopilotStartFrames = 0; // the player's own choice replaces a pending start-up request
        if (play.holdCar) break; // not while the car is held on the grid
        autopilot.engaged = !autopilot.engaged;
        if (autopilot.engaged) tracker.resetStats();
        hud.flash(
          autopilot.engaged
            ? 'Autopilot on \u2014 steer or brake to take over'
            : autopilot.lastRefusal === null
              ? 'Autopilot off'
              : 'Autopilot needs all four wheels on the road',
        );
        break;
      case 'cycleQuality':
        void changeTier(nextTier(render.tier));
        break;
      case 'toggleHud':
        // H itself is the HUD's own key; this is the gamepad's display button
        hud.cycleDisplay();
        break;
      case 'resetCar':
        resetCar('manual');
        break;
    }
  });

  // --- device loss (R4) ---------------------------------------------------------------------
  render.onDeviceLost((reason) => {
    console.warn(`[strada] ${reason}`);
    stopped = true;
    stopGameKeys();
    sound.setHeld(true);
    hud.deviceLost(() => {
      saveResume(sessionStore(), { distance: tracker.distance, camera: cameras.mode, autopilot: autopilot.engaged, view: cameras.view }, Date.now());
      location.reload();
    });
  });

  // --- test hooks (dev and e2e builds only) ---------------------------------------------------
  // `look` stays null in production; the frame loop below reads it for the simulation pause, the
  // free camera and the burst benchmark of the look harness (dev/look/README.md).
  const look: LookHooks | null = DIAGNOSTICS_ENABLED
    ? createLookHooks({
        render,
        physics,
        road: world.road,
        car,
        cameras,
        autopilot,
        scene: SCENE,
        heightAt: (x, z) => world.heightAt(x, z),
        carTeleported,
        streamingDone: () => assets.streamingDone(),
        worldStats: () => world.stats(),
      })
    : null;
  if (DIAGNOSTICS_ENABLED && look !== null) {
    const meter = createSoundMeter(sound.handle);
    const hooks: StradaTestHooks = { simulateDeviceLoss: () => render.diagnostics.simulateDeviceLoss(), game, look, soundLevels: () => meter.read() };
    Object.defineProperty(window, '__stradaTest', { value: Object.freeze(hooks), configurable: true });
  }

  // --- resize (window size and device pixel ratio) --------------------------------------------
  const onResize = (): void => {
    render.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
    cameras.setAspect(window.innerWidth / Math.max(1, window.innerHeight));
    if (extras.open !== null) {
      photoCamera.setAspect(window.innerWidth / Math.max(1, window.innerHeight));
      redrawExtra();
    }
  };
  window.addEventListener('resize', onResize);
  const watchPixelRatio = (): void => {
    const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query.addEventListener(
      'change',
      () => {
        onResize();
        watchPixelRatio();
      },
      { once: true },
    );
  };
  watchPixelRatio();
  onResize();

  // --- frame ----------------------------------------------------------------------------------
  const stats: FrameStats = {
    fps: 0,
    frameMs: 0,
    gpuMs: null,
    backend: render.backend,
    tier: render.tier,
    renderScale: 1,
    camera: cameras.mode,
    speedKmh: 0,
    autopilot: autopilot.engaged,
    drawCalls: 0,
    triangles: 0,
  };

  // the HUD's driving widgets, refilled every frame (no allocation)
  const drive: { -readonly [K in keyof HudDriveState]: HudDriveState[K] } = {
    position: { x: 0, y: 0, z: 0 },
    headingRad: 0,
    speedMps: 0,
    gear: 1,
    rpm01: 0,
    mode: '',
    abs: false,
    autopilot: false,
    damage01: 0,
    routeDistance: 0,
  };

  const frame = (now: number): void => {
    if (stopped) return;
    requestAnimationFrame(frame);
    if (paused || look?.holding === true) {
      // a tier change, or a burst benchmark of the look harness, owns the renderer
      timer.reset();
      clock.resetTimestamp();
      return;
    }
    // held (pause menu, lap summary): the last frame stays on screen and the GPU rests, except for
    // a frame or two after something behind the menu changed
    const held = holds.size > 0;
    if (held && redraw <= 0) {
      timer.reset();
      clock.resetTimestamp();
      return;
    }
    if (held) redraw -= 1;
    const cpuStart = performance.now();
    try {
      const frameDt = timer.tick(now);
      const frameMs = clock.tick(now);
      // look harness: a paused simulation holds the latest physics state while rendering goes on
      const simPaused = look?.simulationPaused === true || held;
      const alpha = simPaused ? 1 : loop.advance(frameDt); // runs 0..MAX_SUBSTEPS fixed steps
      const simDt = simPaused ? 0 : frameDt;
      if (autopilotStartFrames > 0 && play.started) {
        autopilotStartFrames -= 1;
        autopilot.engaged = true;
        if (autopilot.engaged) {
          autopilotStartFrames = 0;
          tracker.resetStats();
          hud.flash('Autopilot on \u2014 steer or brake to take over');
        }
      }
      const tPhysics = performance.now();

      car.syncVisual(alpha); // before the cameras: FPV reads the cockpit anchor's world matrix
      const state = car.visualState();
      const fix = tracker.update(state.position);
      const groundY = world.heightAt(state.position.x, state.position.z);
      const lost = recovery.update(state, groundY, simDt);
      if (lost !== null) resetCar(lost);
      const roadHere = world.road.sample(fix.distance);
      // the modes (lap, splits, summary) and a stuck autopilot's recovery
      if (play.update({ dt: simDt, distance: fix.distance, lateral: fix.lateral, halfWidth: roadHere.halfWidth, speedMps: state.speedMps, x: state.position.x, z: state.position.z })) resetCar('stuck');

      // rain does not fall in a tunnel
      if (SCENE_ID === 'lake') render.setShelter((world as LakeWorld).enclosureAt(fix.distance));
      const directed = cameras.update(car.visualState(), car.cockpitAnchor, held ? 0 : frameDt);
      // look harness: a free camera overrides the director (which keeps running) until cleared
      const camera = look?.camera ?? (extras.open !== null ? photoCamera.camera : directed);
      // the ghost stands as high over the road as the car does, measured on the grid
      if (play.holdCar && !simPaused) {
        const up = roadHere.up;
        const p = roadHere.position;
        ghost.setRise((state.position.x - p.x) * up.x + (state.position.y - p.y) * up.y + (state.position.z - p.z) * up.z);
      }
      ghost.show(play.ghost, state.position);
      car.damage.view(camera.position); // damage: smoke drawn in front of or behind the car's glass
      traffic?.frame(alpha, simDt, camera, render.headlights);
      world.update(frameDt, camera.position);
      render.setFocus(look?.focus ?? state.position);
      const tUpdate = performance.now();
      render.render(frameDt);
      if (shotPending) {
        shotPending = false;
        savePicture();
      }
      const tRender = performance.now();

      const r = render.stats();
      stats.fps = clock.fps;
      stats.frameMs = clock.frameMs;
      stats.gpuMs = r.gpuMs;
      stats.tier = render.tier;
      stats.renderScale = r.renderScale;
      stats.camera = cameras.mode;
      stats.speedKmh = state.speedMps * 3.6;
      stats.autopilot = autopilot.engaged;
      stats.drawCalls = r.drawCalls;
      stats.triangles = r.triangles;
      hud.update(stats); // the HUD throttles its own DOM writes (speed 50 ms, perf 250 ms)
      car.hudDrive(drive);
      drive.autopilot = autopilot.engaged;
      drive.damage01 = car.damage.total01; // the meter is the damage seen on the car
      drive.routeDistance = fix.distance;
      hud.updateDrive(drive);
      // the car's sound, heard from where the camera is
      const cam = camera.position;
      sound.frame(car, viewListener(cameras.view), Math.hypot(cam.x - state.position.x, cam.y - state.position.y, cam.z - state.position.z));

      driveFrames += 1;
      if (!streamingStarted && driveFrames >= STREAM_AFTER_FRAMES) {
        streamingStarted = true;
        live.streaming = true;
        assets.startStreaming(); // 2k variants swap into the same Texture objects (R3)
      }

      const cpuMs = performance.now() - cpuStart;
      live.frames += 1;
      live.fps = stats.fps;
      live.frameMs = stats.frameMs;
      live.cpuMs = cpuMs;
      live.physicsMs = tPhysics - cpuStart;
      live.updateMs = tUpdate - tPhysics;
      live.renderCpuMs = tRender - tUpdate;
      live.gpuMs = r.gpuMs;
      live.renderScale = r.renderScale;
      live.drawCalls = r.drawCalls;
      live.triangles = r.triangles;
      live.speedKmh = stats.speedKmh;
      live.heightAboveRoad = state.position.y - roadHere.position.y;
      if (!Number.isNaN(frameMs)) for (const record of [...recorders]) record(frameMs, simPaused ? 0 : loop.lastSteps);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures === 1) console.error('[strada] frame failed', error);
      if (failures >= MAX_FRAME_FAILURES) {
        stopped = true;
        live.error = error instanceof Error ? error.message : String(error);
        hud.loadingError('The drive stopped unexpectedly. Reload to start again.', () => location.reload());
      }
    }
  };

  if (DIAGNOSTICS_ENABLED) {
    readPlay = (): GameDiagnostics => {
      const t = car.telemetry();
      const session = play.session;
      return {
        view: cameras.view,
        lookBack: cameras.lookBack,
        screen: hud.screen,
        held: holds.size > 0,
        game: {
          started: play.started,
          mode: session.mode,
          phase: session.phase,
          lap: session.lap,
          lapTime: session.lapTime,
          offset: session.offset,
          routeLength: session.route.length,
          summaryOpen: play.screens.summaryOpen,
          mapVisible: play.screens.mapVisible,
          holdCar: play.holdCar,
          laps: session.lastSummary === null ? 0 : session.lastSummary.lap,
        },
        steer: { input: live.controls.steer, throttle: live.controls.throttle, brake: live.controls.brake, wheelAngle: t.steerAngle, assist: t.steerAssist },
        steering: {
          ...play.steering,
          connected: typeof (input as Partial<{ setSteering: unknown }>).setSteering === 'function' || typeof (car as Partial<{ setSteering: unknown }>).setSteering === 'function',
        },
        sound: { state: sound.handle.state, engine: sound.handle.engine, voice: sound.handle.voice, muted: sound.handle.muted, paused: sound.handle.paused },
        car: { gear: t.gear, rpm: t.rpm, driveMode: car.driveMode, headlights: car.headlights, beams: render.headlights, damage01: car.damage.total01 },
      };
    };
  }

  hud.loadingDone();
  hud.showControlsHint();
  // back from a graphics reset (R4), or asked to drive itself (`?autopilot=1`, used by tools and
  // tests): no title to wait at
  if ((game.resumed || options.autopilot) && hud.screen === 'title') hud.hideTitle();
  if (hud.screen === 'title') {
    // "press any key to drive" over the live scene: the camera circles the car until then
    cameras.setShowcase(true);
    input.setEnabled(false);
  } else {
    // no title to wait at (?hud=0, a resume): drive at once
    beginDrive();
  }
  live.ready = true;
  requestAnimationFrame(frame);
}

function hideIdleCursor(): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const wake = (): void => {
    document.body.classList.remove('cursor-idle');
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => document.body.classList.add('cursor-idle'), CURSOR_IDLE_MS);
  };
  window.addEventListener('pointermove', wake, { passive: true });
  window.addEventListener('pointerdown', wake, { passive: true });
  wake();
}

function main(): void {
  document.title = `${GAME_TITLE} — ${GAME_TAGLINE}`;
  const canvas = requireCanvas();
  // the loading screen shows the view it opens on (a still of the evening, the default)
  const titleArt = SCENE_ID === 'lake' && LAKE_MOOD === 'dusk' ? `${import.meta.env.BASE_URL}assets/title/evening.webp` : undefined;
  const hud = createHud(document.body, titleArt === undefined ? {} : { titleArt });
  const options = parseBootOptions(window.location.search, readStoredTier());
  let game: Game | null = null;
  installDiagnostics(options, () => game);
  hideIdleCursor();

  boot(hud, canvas, options).then(
    (ready) => {
      game = ready;
      run(ready, hud, options);
    },
    (error: unknown) => {
      console.error('[strada] boot failed', error);
      live.error = error instanceof Error ? error.message : String(error);
      hud.loadingError(describeBootError(error), () => window.location.reload());
    },
  );
}

main();
