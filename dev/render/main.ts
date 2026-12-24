/**
 * Render sandbox page: http://localhost:5184/dev/render/index.html
 * (serve it with `npx vite --config dev/render/vite.config.ts`; `capture.mjs` drives it, and
 * `game-shot.mjs` takes a screenshot of the game itself through the same server)
 *
 * Query parameters:
 *   scene=lake|forest    lake (default): the dusk look under a photographed sky; forest: the beech tunnel
 *   renderer=webgl2      force the WebGL2 backend
 *   tier=low|medium|high|ultra   (default: auto benchmark)
 *   view=<name>          lake: chase, low, title, lake, side, front, up · forest: photo, chase
 *   animate=1            drive the car along the road (for frame-time measurements)
 *   hdri=0               skip the HDRI (procedural lighting only)
 *   shafts=0             start with shafts off (A/B)
 *   tone=filmic|agx|neutral   tone curve (default: the scene's look)
 *   lights=0|1           headlights off / on (default: the scene decides)
 *   hud=0                no HUD
 *
 * Keys: C view · Q quality · H HUD · G shafts on/off · [ ] shaft strength · L headlights · K simulate device loss
 */
import { type DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, type Object3D, type PerspectiveCamera, RepeatWrapping, SRGBColorSpace, Texture, Vector3 } from 'three/webgpu';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createRenderContext, FrameClock, measureVehicle, type StradaRenderContext, type ToneCurve } from '../../src/render';
import { createHud } from '../../src/ui';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { nextTier, parseTier, QUALITY_TIERS } from '../../src/config/quality';
import type { AssetLoader, CameraMode, QualityTierName, SceneData } from '../../src/app/types';
import { buildSandbox } from './sandbox-scene';
import { buildLakeSandbox, SCENE_LAKE_SANDBOX } from './lake-scene';

interface SandboxApi {
  ready: boolean;
  error: string | null;
  info: Record<string, unknown>;
  views: string[];
  setView(view: string): void;
  setTier(tier: QualityTierName): Promise<void>;
  setShaftStrength(strength: number): void;
  placeCar(metres: number): void;
  /** records `frames` frames of the running loop: rAF deltas and GPU ms */
  measure(frames: number): Promise<{ frameMs: number[]; gpuMs: number[]; renderScale: number[] }>;
  stats(): ReturnType<StradaRenderContext['stats']>;
  simulateDeviceLoss(): void;
  /** debug: the render context (sandbox only) */
  ctx?: StradaRenderContext;
  /** debug: CPU ms spent inside ctx.render() for recent frames */
  cpuMs?: number[];
  /** debug: when true the page loop stops rendering (for isolated benchmarks) */
  paused?: boolean;
}

declare global {
  interface Window {
    __sandbox?: SandboxApi;
  }
}

const RESUME_KEY = 'strada.sandbox.resume';
const params = new URLSearchParams(location.search);
const forceWebGL = params.get('renderer') === 'webgl2';
const tierParam = parseTier(params.get('tier')) ?? 'auto';
const useHdri = params.get('hdri') !== '0';
const animate = params.get('animate') === '1';
const sceneName = params.get('scene') === 'forest' ? 'forest' : 'lake';
const toneParam = params.get('tone');
const toneCurve: ToneCurve | undefined = toneParam === 'filmic' || toneParam === 'agx' || toneParam === 'neutral' ? toneParam : undefined;

let view = params.get('view') ?? (sceneName === 'forest' ? 'photo' : 'chase');
let distance = sceneName === 'forest' ? 60 : 40;
try {
  const saved = sessionStorage.getItem(RESUME_KEY);
  if (saved !== null) {
    const parsed = JSON.parse(saved) as { distance?: number; view?: string };
    if (typeof parsed.distance === 'number') distance = parsed.distance;
    if (typeof parsed.view === 'string') view = parsed.view;
    sessionStorage.removeItem(RESUME_KEY);
  }
} catch {
  // no resume state
}

// --- a small manifest loader: what the render context asks of the AssetLoader -----------------
interface ManifestLike {
  textures: Record<string, { colorSpace?: string; small: { url: string }; large?: { url: string } }>;
  hdr: Record<string, { small: { url: string } }>;
}
let manifest: Promise<ManifestLike> | null = null;
const getManifest = (): Promise<ManifestLike> => (manifest ??= fetch('/assets/manifest.json').then((r) => r.json() as Promise<ManifestLike>));

async function loadTexture(url: string, srgb: boolean): Promise<Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  const bitmap = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const t = new Texture(bitmap);
  t.flipY = false;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.anisotropy = 8;
  t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
  t.needsUpdate = true;
  return t;
}

const assets: AssetLoader = {
  texture: async (id: string, opts) => {
    const entry = (await getManifest()).textures[id];
    if (entry === undefined) throw new Error(`sandbox: unknown texture ${id}`);
    // the sandbox shows the streamed size at once (?small=1 keeps the first-load one)
    const variant = params.get('small') === '1' ? entry.small : (entry.large ?? entry.small);
    return loadTexture(`/assets/${variant.url}`, (opts?.colorSpace ?? entry.colorSpace) === 'srgb');
  },
  hdr: async (id: string): Promise<DataTexture> => {
    if (!useHdri) throw new Error('HDRI disabled (?hdri=0)');
    const entry = (await getManifest()).hdr[id];
    return new HDRLoader().loadAsync(entry !== undefined ? `/assets/${entry.small.url}` : `/assets/hdri/${id}_1k.hdr`);
  },
  gltf: () => Promise.reject(new Error('sandbox: no models')),
  onProgress: () => undefined,
  startStreaming: () => undefined,
};

const optionalTexture = async (id: string, srgb: boolean): Promise<Texture | null> => {
  try {
    const entry = (await getManifest()).textures[id];
    return entry === undefined ? null : await loadTexture(`/assets/${entry.small.url}`, srgb);
  } catch {
    return null;
  }
};

/** the best car model that exists, turned into the game's vehicle frame (+X forward) */
async function loadCar(): Promise<Object3D | null> {
  if (params.get('car') === 'proxy') return null;
  const candidates = params.get('car') !== null ? [params.get('car') as string] : ['/assets/car/m4/m4.glb', '/assets/car/m4/strada-m4.glb', '/assets/car/hyper/strada-hyper.glb', '/assets/car/strada-car.glb'];
  for (const url of candidates) {
    try {
      const head = await fetch(url, { method: 'HEAD' });
      if (!head.ok || (head.headers.get('content-type') ?? '').includes('text/html')) continue;
      const gltf = await new GLTFLoader().loadAsync(url);
      gltf.scene.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
      });
      console.info(`[sandbox] car model ${url}`);
      return gltf.scene;
    } catch (error) {
      console.warn(`[sandbox] car model ${url} unavailable`, error);
    }
  }
  return null;
}

const canvas = document.getElementById('view') as HTMLCanvasElement;
const hud = createHud(document.body);

interface SandboxScene {
  readonly car: Object3D;
  readonly views: Record<string, PerspectiveCamera>;
  placeCar(metres: number): void;
  focus(target: Vector3): Vector3;
  readonly stats: Record<string, number>;
}

async function boot(): Promise<void> {
  hud.loadingProgress(0.08, 'Starting the renderer');
  const sceneData: SceneData = sceneName === 'forest' ? SCENE_AUTUMN : SCENE_LAKE_SANDBOX;
  const ctx = await createRenderContext(canvas, { forceWebGL, tier: tierParam, scene: sceneData, assets, ...(toneCurve !== undefined ? { toneCurve } : {}) });
  hud.loadingProgress(0.35, 'Building the scene');

  let sandbox: SandboxScene;
  if (sceneName === 'forest') {
    const forest = buildSandbox(ctx.scene, SCENE_AUTUMN);
    sandbox = { car: forest.car, views: { photo: forest.cameras.photo, chase: forest.cameras.chase }, placeCar: forest.placeCar, focus: forest.focus, stats: forest.stats };
    if (params.get('car') !== 'proxy') {
      try {
        const gltf = await new GLTFLoader().loadAsync('/assets/car/strada-car.glb');
        const model = gltf.scene;
        // car frame is +X forward; the forest sandbox car travels along its local −Z
        model.rotation.y = Math.PI / 2;
        model.traverse((o) => {
          o.castShadow = true;
          o.receiveShadow = true;
        });
        for (const child of [...sandbox.car.children]) child.visible = false;
        sandbox.car.add(model);
      } catch (error) {
        console.warn('[sandbox] car model unavailable, using the proxy', error);
      }
    }
  } else {
    const [asphalt, rock] = await Promise.all([optionalTexture('clean_asphalt/diff', true), optionalTexture('marble_cliff_01/diff', true)]);
    const lake = buildLakeSandbox(ctx.scene, { asphalt, rock });
    sandbox = lake;
    const model = await loadCar();
    if (model !== null) {
      const proxy = lake.car.getObjectByName('Proxy');
      if (proxy !== undefined) proxy.visible = false;
      lake.car.add(model);
      // keep the test light bar on the tail of whatever car this is
      const size = measureVehicle(model);
      const bar = lake.car.getObjectByName('LightBar');
      if (size !== null && bar !== undefined) bar.position.set((size.centerOffset ?? 0) - size.length / 2 - 0.01, (size.groundOffset ?? 0) + size.height * 0.62, 0);
    }
    ctx.createLamps(lake.lamps);
    // the sandbox says which object the car is; the game's car is found without being told
    const link = measureVehicle(lake.car);
    if (link !== null && params.get('attach') !== '0') ctx.attachVehicle(link);
  }
  if (params.get('lights') === '0') ctx.setHeadlights(false);
  if (params.get('lights') === '1') ctx.setHeadlights(true);

  const cameraFor = (name: string): PerspectiveCamera => sandbox.views[name] ?? (Object.values(sandbox.views)[0] as PerspectiveCamera);
  sandbox.placeCar(distance);
  const focus = new Vector3();
  ctx.setFocus(sandbox.focus(focus));
  ctx.setCamera(cameraFor(view));
  ctx.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio);
  window.addEventListener('resize', () => ctx.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio));

  hud.loadingProgress(0.7, 'Compiling shaders');
  const shaftsOn = params.get('shafts') !== '0';
  const shaftStrength = { value: shaftsOn ? ctx.diagnostics.shaftUniforms.strength.value : 0 };
  ctx.diagnostics.shaftUniforms.strength.value = shaftStrength.value;
  await ctx.precompile();
  hud.loadingDone();
  if (params.get('hud') === '0') hud.setVisible(false);
  else hud.showControlsHint();

  const clock = new FrameClock();
  let hudVisible = params.get('hud') !== '0';
  const speedKmh = animate ? 60 : 0;
  const recorders: ((frameMs: number, gpuMs: number | null, scale: number) => void)[] = [];

  ctx.onDeviceLost((reason) => {
    console.warn('[sandbox] device lost:', reason);
    hud.deviceLost(() => {
      try {
        sessionStorage.setItem(RESUME_KEY, JSON.stringify({ distance, view }));
      } catch {
        // resume is best effort
      }
      location.reload();
    });
  });

  const viewNames = Object.keys(sandbox.views);
  const onKey = (event: KeyboardEvent): void => {
    switch (event.code) {
      case 'KeyC':
        view = viewNames[(viewNames.indexOf(view) + 1) % viewNames.length] ?? view;
        ctx.resetHistory();
        hud.flash(`View: ${view}`);
        break;
      case 'KeyQ': {
        const next = nextTier(ctx.tier);
        hud.flash(`Quality: ${QUALITY_TIERS[next].label}`);
        void ctx.setTier(next);
        break;
      }
      case 'KeyH':
        hudVisible = !hudVisible;
        hud.setVisible(hudVisible);
        break;
      case 'KeyG': {
        const u = ctx.diagnostics.shaftUniforms.strength;
        u.value = u.value > 0 ? 0 : Math.max(0.25, shaftStrength.value || 1);
        hud.flash(u.value > 0 ? 'Sun shafts on' : 'Sun shafts off');
        break;
      }
      case 'BracketLeft':
      case 'BracketRight': {
        const u = ctx.diagnostics.shaftUniforms.strength;
        u.value = Math.max(0, u.value * (event.code === 'BracketLeft' ? 0.8 : 1.25));
        shaftStrength.value = u.value;
        hud.flash(`Shaft strength ${u.value.toFixed(2)}`);
        break;
      }
      case 'KeyL':
        ctx.setHeadlights(!ctx.headlights);
        hud.flash(ctx.headlights ? 'Headlights on' : 'Headlights off');
        break;
      case 'KeyK':
        ctx.diagnostics.simulateDeviceLoss();
        break;
      default:
        break;
    }
  };
  window.addEventListener('keydown', onKey);

  const cpuSamples: number[] = [];
  let last = performance.now();
  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    const frameMs = clock.tick(now);
    if (animate) {
      distance += (speedKmh / 3.6) * dt;
      if (sceneName === 'lake' && distance > 440) distance = 20;
      sandbox.placeCar(distance);
    }
    ctx.setFocus(sandbox.focus(focus));
    ctx.setCamera(cameraFor(view));
    if (window.__sandbox?.paused === true) return;
    const cpuStart = performance.now();
    ctx.render(dt);
    cpuSamples.push(performance.now() - cpuStart);
    if (cpuSamples.length > 600) cpuSamples.shift();
    const stats = ctx.stats();
    const camera: CameraMode = view === 'photo' ? 'roadside' : 'tpv';
    hud.update({
      fps: clock.fps,
      frameMs: clock.frameMs,
      gpuMs: stats.gpuMs,
      backend: ctx.backend,
      tier: ctx.tier,
      renderScale: stats.renderScale,
      camera,
      speedKmh,
      autopilot: animate,
      drawCalls: stats.drawCalls,
      triangles: stats.triangles,
    });
    if (!Number.isNaN(frameMs)) for (const record of recorders) record(frameMs, stats.gpuMs, stats.renderScale);
  };
  requestAnimationFrame(frame);

  window.__sandbox = {
    ready: true,
    error: null,
    info: {
      scene: sceneName,
      backend: ctx.backend,
      backendInfo: ctx.diagnostics.backendInfo,
      tier: ctx.tier,
      shaftMode: ctx.diagnostics.shaftMode,
      environment: ctx.diagnostics.environmentSource,
      headlights: ctx.headlights,
      sandbox: sandbox.stats,
    },
    views: viewNames,
    setView(next: string): void {
      view = next;
      ctx.resetHistory();
    },
    async setTier(next: QualityTierName): Promise<void> {
      await ctx.setTier(next);
      if (window.__sandbox) {
        window.__sandbox.info.tier = ctx.tier;
        window.__sandbox.info.shaftMode = ctx.diagnostics.shaftMode;
      }
    },
    setShaftStrength(strength: number): void {
      ctx.diagnostics.shaftUniforms.strength.value = strength;
    },
    placeCar(metres: number): void {
      distance = metres;
      sandbox.placeCar(metres);
      ctx.resetHistory();
    },
    measure(frames: number) {
      return new Promise((resolve) => {
        const frameMs: number[] = [];
        const gpuMs: number[] = [];
        const renderScale: number[] = [];
        const record = (ms: number, gpu: number | null, scale: number): void => {
          frameMs.push(ms);
          if (gpu !== null) gpuMs.push(gpu);
          renderScale.push(scale);
          if (frameMs.length >= frames) {
            recorders.splice(recorders.indexOf(record), 1);
            resolve({ frameMs, gpuMs, renderScale });
          }
        };
        recorders.push(record);
      });
    },
    stats: () => ctx.stats(),
    simulateDeviceLoss: () => ctx.diagnostics.simulateDeviceLoss(),
    ctx,
    cpuMs: cpuSamples,
  };
}

boot().catch((error: unknown) => {
  console.error(error);
  const message = error instanceof Error ? error.message : String(error);
  window.__sandbox = {
    ready: false,
    error: message,
    info: {},
    views: [],
    setView: () => undefined,
    setTier: () => Promise.resolve(),
    setShaftStrength: () => undefined,
    placeCar: () => undefined,
    measure: () => Promise.resolve({ frameMs: [], gpuMs: [], renderScale: [] }),
    stats: () => ({ gpuMs: null, drawCalls: 0, triangles: 0, renderScale: 1 }),
    simulateDeviceLoss: () => undefined,
  };
  hud.loadingError(message, () => location.reload());
});
