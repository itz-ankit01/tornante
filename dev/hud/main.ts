/**
 * HUD dev page: the complete HUD over a stand-in for the game, driven by simulated driving data
 * along a synthetic road. Run:  npx vite --config dev/hud/vite.config.ts --port 5178 --strictPort
 * then open http://localhost:5178/dev/hud/index.html
 *
 * Query parameters
 *   scene     boot (default: loading → title → drive) | loading | title | error | drive | pause |
 *             damage | lost | hint | flash | reveal
 *   bg        what stands in for the game behind the HUD:
 *               tpv (default) | fpv | roadside   a frame of the real game (docs/screens/game-*.png)
 *               sim                              a generated moving forest road that bends exactly
 *                                                as the route card says (for motion and timing work)
 *               none                             plain background (isolates the HUD's own cost)
 *               any other value                  the URL of an image
 *   art       key art behind the loading screen: roadside (default) | tpv | fpv | none | a URL
 *   t         seconds of driving to simulate before the first frame (default 31)
 *   freeze=1  hold the simulation still (deterministic screenshots)
 *   units     kmh | mph          perf=1  show the performance line
 *   tier      low | medium | high | ultra   the tier the page reports (low and medium show the solid panels)
 *   backend   webgpu | webgl2
 *   glass     auto (default) | blur | solid   HudOptions.glass
 *   p         loading fraction for scene=loading (default 0.62)
 *   hud=0     build the HUD but never update it
 *
 * Keys. The HUD's own: M sound, Esc pause, H display. The page plays the game's part with a
 * window key listener registered after the HUD, exactly as the input domain is: P autopilot,
 * C camera, R repair, Q quality, 1 light damage, 2 crash with recovery countdown, 3 graphics
 * reset, 4 loading error, 0 title. `__hudDev.gameKeys` lists every key-down that reached it.
 */
import { QUALITY_TIER_ORDER, type CameraMode, type FrameStats, type QualityTierName, type RenderBackend } from '../../src/app/types';
import { GAME_TITLE } from '../../src/config/brand';
import { createHud, type HudCommand, type HudDriveState, type HudUnits, type HudV2 } from '../../src/hud';
import { sampleRoute } from '../../src/hud/minimap-math';
import { createRouteCard } from '../../src/hud/route-card';
import { createBackdrop, type Backdrop } from './backdrop';
import { DEV_LANDMARKS, DriveSim, createLoopRoad, type SimSnapshot } from './sim';

interface HudDevApi {
  ready: boolean;
  scene: string;
  hud: HudV2;
  sim: DriveSim;
  commands: HudCommand[];
  /** codes of the key-downs that reached the page's own ("game") key listener */
  gameKeys: string[];
  /** timing of the HUD's per-frame calls (update + updateDrive), milliseconds */
  perf(): { frames: number; meanMs: number; p95Ms: number; maxMs: number };
  /** tight-loop benchmark of `n` simulated frames; returns microseconds per frame */
  bench(n: number): number;
  /** `n` forced redraws of a route card the size of the live one; returns microseconds per redraw */
  benchMap(n: number): number;
  /**
   * Feeds the HUD `n` simulated 60 Hz frames of hard driving from data prepared beforehand, on a
   * fast-forwarded clock, so that only the HUD itself can allocate while it runs. Wrap it in a
   * sampling heap profile to see what, if anything, the per-frame path allocates (shoot.mjs
   * --measure does).
   */
  driveLoop(n: number): void;
  /** frames rendered by the page so far */
  frames(): number;
  resetPerf(): void;
  snapshot(): SimSnapshot;
}

declare global {
  interface Window {
    __hudDev?: HudDevApi;
  }
}

const params = new URLSearchParams(location.search);
const scene = params.get('scene') ?? 'boot';
const freeze = params.get('freeze') === '1';
const hudOn = params.get('hud') !== '0';
const startSeconds = Number(params.get('t') ?? (scene === 'boot' ? '0' : '31'));
const unitsParam = params.get('units');

document.title = `${GAME_TITLE} — HUD`;

// --- what stands in for the game behind the HUD -------------------------------------------------
const FRAMES: Readonly<Record<string, string>> = {
  tpv: '/docs/screens/game-tpv.png',
  fpv: '/docs/screens/game-fpv.png',
  roadside: '/docs/screens/game-roadside.png',
};
const bgParam = params.get('backdrop') === '0' ? 'none' : (params.get('bg') ?? 'tpv');
const artParam = params.get('art') ?? 'roadside';
const artUrl = artParam === 'none' || artParam === '' ? undefined : (FRAMES[artParam] ?? artParam);

const canvas = document.getElementById('backdrop') as HTMLCanvasElement;
const frameImage = document.getElementById('frame') as HTMLImageElement;
const road = createLoopRoad();
const sim = new DriveSim(road);
let backdrop: Backdrop | null = null;
/** resolves once the picture behind the HUD is on screen (or has been replaced by the generated one) */
let backdropSettled = false;

function useGeneratedScene(): void {
  document.body.dataset.bg = 'sim';
  backdrop = createBackdrop(canvas, road);
  // film grain for the generated scene: a small tile of noise, made once
  const tile = document.createElement('canvas');
  tile.width = tile.height = 192;
  const grainCtx = tile.getContext('2d');
  const grain = document.getElementById('grain');
  if (grainCtx !== null && grain !== null) {
    const image = grainCtx.createImageData(192, 192);
    let seed = 1234567;
    for (let i = 0; i < 192 * 192; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const v = 96 + ((seed >>> 16) & 63);
      image.data[i * 4] = v;
      image.data[i * 4 + 1] = v;
      image.data[i * 4 + 2] = v;
      image.data[i * 4 + 3] = 255;
    }
    grainCtx.putImageData(image, 0, 0);
    grain.style.backgroundImage = `url(${tile.toDataURL()})`;
  }
  backdropSettled = true;
}

if (bgParam === 'sim') {
  useGeneratedScene();
} else if (bgParam === 'none') {
  document.body.dataset.bg = 'none';
  canvas.style.display = 'none';
  backdropSettled = true;
} else {
  // a frame of the real game; if it is missing (a fresh checkout without captures) fall back
  document.body.dataset.bg = 'frame';
  if (!freeze) document.body.dataset.drift = 'on';
  frameImage.addEventListener('load', () => (backdropSettled = true), { once: true });
  frameImage.addEventListener('error', useGeneratedScene, { once: true });
  frameImage.src = FRAMES[bgParam] ?? bgParam;
}

const glassParam = params.get('glass');
// The HUD's clock: real time, plus whatever the allocation benchmark has fast-forwarded.
let clockSkew = 0;
const hud = createHud(document.body, {
  persist: scene === 'boot',
  gamepadPause: true,
  // scene=pause replays the drive so far in an instant: no place-name cards for that
  landmarkReveal: scene !== 'pause',
  now: () => performance.now() + clockSkew,
  ...(glassParam === 'blur' || glassParam === 'solid' ? { glass: glassParam } : {}),
  ...(artUrl !== undefined ? { titleArt: artUrl } : {}),
});
hud.setRoute(road, DEV_LANDMARKS);
if (unitsParam === 'mph' || unitsParam === 'kmh') hud.setUnits(unitsParam as HudUnits);
if (params.get('perf') === '1') hud.setPerfVisible(true);

// --- app state the real game would own --------------------------------------------------------
let driving = false;
let paused = false;
const tierParam = params.get('tier');
let tier: QualityTierName = QUALITY_TIER_ORDER.includes(tierParam as QualityTierName) ? (tierParam as QualityTierName) : 'high';
const backend: RenderBackend = params.get('backend') === 'webgl2' ? 'WebGL2' : 'WebGPU';
let camera: CameraMode = 'tpv';
let recovery: number | null = null;
const commands: HudCommand[] = [];
const gameKeys: string[] = [];
const CAMERA_NAMES: Readonly<Record<CameraMode, string>> = { tpv: 'Chase camera', fpv: 'Cockpit camera', roadside: 'Roadside camera' };

hud.onCommand((command) => {
  commands.push(command);
  switch (command.type) {
    case 'startDrive':
      driving = true;
      sim.autopilot = false;
      hud.showControlsHint();
      break;
    case 'pause':
      paused = true;
      break;
    case 'resume':
      paused = false;
      break;
    case 'restart':
      sim.reset();
      sim.damage01 = 0;
      recovery = null;
      paused = false;
      hud.flash('Drive restarted');
      break;
    case 'setTier':
      tier = command.tier;
      break;
    case 'toggleSound':
    case 'setVolume':
    case 'setUnits':
      break;
  }
});

// The game's own key handling, as the input domain does it: a plain (bubble-phase) listener on
// the window, added after the HUD exists. Nothing here checks which screen is up — the HUD keeps
// the keys of its own screens to itself.
window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  gameKeys.push(event.code);
  if (event.repeat) return;
  switch (event.code) {
    case 'KeyP':
      sim.autopilot = !sim.autopilot;
      hud.flash(sim.autopilot ? 'Autopilot on' : 'Autopilot off');
      break;
    case 'KeyC': {
      const order: CameraMode[] = ['tpv', 'fpv', 'roadside'];
      camera = order[(order.indexOf(camera) + 1) % order.length] ?? 'tpv';
      hud.flash(CAMERA_NAMES[camera]);
      break;
    }
    case 'KeyQ':
      tier = QUALITY_TIER_ORDER[(QUALITY_TIER_ORDER.indexOf(tier) + 1) % QUALITY_TIER_ORDER.length] ?? 'high';
      hud.flash(`Quality: ${tier}`);
      break;
    case 'KeyR':
      sim.damage01 = 0;
      recovery = null;
      hud.flash('Repaired');
      break;
    case 'Digit1':
      sim.damage01 = Math.min(1, sim.damage01 + 0.22);
      break;
    case 'Digit2':
      sim.damage01 = Math.max(sim.damage01, 0.82);
      sim.speed *= 0.2;
      recovery = 5;
      break;
    case 'Digit3':
      hud.deviceLost(() => location.reload());
      break;
    case 'Digit4':
      hud.loadingError('The road could not be loaded. Check your connection and try again.', () => location.reload());
      break;
    case 'Digit0':
      location.search = '?scene=title';
      break;
  }
});

// --- scene set-up -----------------------------------------------------------------------------
const LOAD_STEPS: readonly (readonly [number, string])[] = [
  [0.0, 'Laying the road'],
  [0.22, 'Growing the forest'],
  [0.5, 'Polishing the paintwork'],
  [0.74, 'Warming the engine'],
  [0.92, 'Almost there'],
];

function loadLabel(fraction: number): string {
  let label = LOAD_STEPS[0]![1];
  for (const [at, text] of LOAD_STEPS) if (fraction >= at) label = text;
  return label;
}

function applyScene(): void {
  if (scene === 'flash') {
    // autopilot has been driving for a while, so speed, gear and revs are what it would hold
    sim.advance(Math.max(0, startSeconds - 12));
    sim.autopilot = true;
    sim.advance(12);
  } else {
    sim.advance(startSeconds);
  }
  switch (scene) {
    case 'boot': {
      const began = performance.now();
      const tick = (): void => {
        const fraction = Math.min(1, (performance.now() - began) / 3600);
        hud.loadingProgress(fraction, loadLabel(fraction));
        if (fraction < 1) requestAnimationFrame(tick);
        else hud.loadingDone();
      };
      tick();
      break;
    }
    case 'loading': {
      const fraction = Number(params.get('p') ?? '0.62');
      hud.loadingProgress(fraction, loadLabel(fraction));
      break;
    }
    case 'title':
      hud.loadingProgress(1, 'Ready');
      hud.loadingDone();
      break;
    case 'error':
      hud.loadingProgress(0.4, loadLabel(0.4));
      hud.loadingError('The road could not be loaded. Check your connection and try again.', () => location.reload());
      break;
    case 'pause':
      driving = true;
      paused = true;
      // the menu shows the drive so far: feed the HUD the frames that led here
      warmTrip();
      hud.showPause();
      break;
    case 'damage':
      driving = true;
      sim.damage01 = 0.64;
      sim.speed = 4.6;
      sim.gear = 1;
      sim.rpm01 = 0.19;
      recovery = 3.6;
      break;
    case 'lost':
      driving = true;
      hud.deviceLost(() => location.reload());
      break;
    case 'hint':
      driving = true;
      try {
        localStorage.removeItem('hud.controlsHintSeen');
      } catch {
        // storage blocked
      }
      hud.showControlsHint();
      break;
    case 'flash':
      driving = true;
      hud.flash('Autopilot on');
      hud.setPerfVisible(true);
      break;
    case 'reveal':
    case 'drive':
    default:
      driving = true;
      break;
  }
}

/**
 * Replays the drive up to now through the HUD on a fast-forwarded clock, so a page that starts
 * part-way through a drive (scene=pause&t=29) has a drive summary to show.
 */
function warmTrip(): void {
  const replay = new DriveSim(road);
  const frames = Math.round(startSeconds * 60);
  hud.updateDrive(replay.snapshot()); // the first frame only starts the clock
  for (let i = 0; i < frames; i++) {
    replay.advance(1 / 60);
    clockSkew += 1000 / 60;
    hud.updateDrive(replay.snapshot());
  }
}

// --- frame loop -------------------------------------------------------------------------------
const samples = new Float32Array(1800);
let sampleCount = 0;
let fps = 60;
let frameMs = 16.7;
let last = performance.now();
let frames = 0;

function frameStats(snap: SimSnapshot): FrameStats {
  // a frozen page is a still for screenshots: it reports nominal figures, not this page's own pace
  const ms = freeze ? 16.7 : frameMs;
  return {
    fps: freeze ? 60 : fps,
    frameMs: ms,
    gpuMs: ms * 0.42, // simulated: the dev page has no GPU timer
    backend,
    tier,
    renderScale: 1,
    camera,
    speedKmh: snap.speedMps * 3.6,
    autopilot: snap.autopilot,
    drawCalls: 312,
    triangles: 2_140_000,
  };
}

function feedHud(snap: SimSnapshot): void {
  const t0 = performance.now();
  hud.update(frameStats(snap));
  hud.updateDrive(snap);
  hud.setRecovery(recovery);
  const cost = performance.now() - t0;
  samples[sampleCount % samples.length] = cost;
  sampleCount++;
}

function frame(now: number): void {
  const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
  last = now;
  frames++;
  if (dt > 0) {
    frameMs += (dt * 1000 - frameMs) * 0.08;
    fps = 1000 / frameMs;
  }
  if (!freeze && driving && !paused) {
    if (recovery !== null) {
      // a disabled car coasts to a stop while the countdown runs, then is put back on the road
      recovery -= dt;
      sim.speed = Math.max(0, sim.speed - 6 * dt);
      sim.rpm01 = 0.13;
      if (recovery <= 0) {
        recovery = null;
        sim.damage01 = 0;
        hud.flash('Back on the road');
      }
    } else {
      const steps = Math.max(1, Math.round(dt * 120));
      for (let i = 0; i < steps; i++) sim.step(dt / steps);
    }
  } else if (!freeze && !driving && scene !== 'loading' && scene !== 'error') {
    // behind the title screen the scene drifts along slowly
    sim.autopilot = true;
    const steps = Math.max(1, Math.round(dt * 120));
    for (let i = 0; i < steps; i++) sim.step(dt / steps);
  }
  const snap = sim.snapshot();
  if (backdrop !== null) {
    backdrop.render({
      x: snap.position.x,
      z: snap.position.z,
      headingRad: snap.headingRad,
      routeDistance: snap.routeDistance,
      speedMps: snap.speedMps,
      brake: snap.brake,
      time: snap.time,
    });
  }
  if (hudOn) feedHud(snap);
  if (frames >= 45 && backdropSettled && window.__hudDev !== undefined) window.__hudDev.ready = true;
  requestAnimationFrame(frame);
}

window.addEventListener('resize', () => backdrop?.resize());

const loopStates: HudDriveState[] = [];
const loopStats: FrameStats[] = [];

window.__hudDev = {
  ready: false,
  scene,
  hud,
  sim,
  commands,
  gameKeys,
  perf() {
    const n = Math.min(sampleCount, samples.length);
    const sorted = Array.from(samples.subarray(0, n)).sort((a, b) => a - b);
    const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, n);
    return {
      frames: n,
      meanMs: +mean.toFixed(4),
      p95Ms: +(sorted[Math.floor(0.95 * Math.max(0, n - 1))] ?? 0).toFixed(4),
      maxMs: +(sorted[n - 1] ?? 0).toFixed(4),
    };
  },
  bench(n: number) {
    const probe = new DriveSim(road);
    probe.advance(5);
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      probe.step(1 / 60);
      const snap = probe.snapshot();
      hud.update(frameStats(snap));
      hud.updateDrive(snap);
    }
    return ((performance.now() - t0) * 1000) / n;
  },
  benchMap(n: number) {
    const card = createRouteCard(document);
    const live = document.querySelector<HTMLElement>('.hud2-route');
    card.el.style.cssText = `position:fixed;left:-9999px;top:0;width:${live?.offsetWidth ?? 232}px;height:${live?.offsetHeight ?? 312}px;display:block`;
    document.body.appendChild(card.el);
    card.setRoute(sampleRoute(road), DEV_LANDMARKS);
    const probe = new DriveSim(road);
    probe.advance(8);
    // the card sizes itself from a ResizeObserver: give it a frame, then time forced redraws
    return new Promise<number>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          let clock = 1000;
          const t0 = performance.now();
          for (let i = 0; i < n; i++) {
            probe.step(1 / 30);
            const snap = probe.snapshot();
            clock += 34;
            card.update(clock, snap, 0);
          }
          const elapsed = performance.now() - t0;
          const draws = card.draws;
          card.dispose();
          card.el.remove();
          resolve((elapsed * 1000) / Math.max(1, draws));
        });
      });
    }) as unknown as number;
  },
  driveLoop(n: number) {
    if (loopStates.length === 0) {
      const probe = new DriveSim(road);
      probe.advance(6);
      for (let i = 0; i < 600; i++) {
        probe.step(1 / 60);
        const snap = probe.snapshot();
        loopStates.push(snap);
        loopStats.push(frameStats(snap));
      }
    }
    for (let i = 0; i < n; i++) {
      const k = i % 600;
      clockSkew += 1000 / 60;
      hud.update(loopStats[k]!);
      hud.updateDrive(loopStates[k]!);
      hud.setRecovery(null);
    }
  },
  frames: () => frames,
  resetPerf() {
    sampleCount = 0;
  },
  snapshot: () => sim.snapshot(),
};

applyScene();
if (scene === 'title' || scene === 'boot') {
  // the real game renders its title shot with the car parked; here it simply idles along
  sim.autopilot = true;
}
requestAnimationFrame(frame);
