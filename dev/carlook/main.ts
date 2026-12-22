/**
 * Car-look viewer (dev only, never shipped): any car glb with the game's car materials
 * (src/car/model.ts), from fixed cameras, under three kinds of light.
 *
 *   npx vite --config dev/carlook/vite.config.ts --port 5190 --strictPort
 *   http://localhost:5190/dev/carlook/index.html?car=alt&env=game&view=rear34
 *
 * Query parameters
 *   car       alt (default) | hyper | coupe | v1 | m4 | any URL of a glb
 *   env       studio   three's RoomEnvironment, a neutral key light, a grey floor
 *             evening  three's own HDRI lighting: the game's sunset sky panorama plus a matching sun
 *                      (sky=airfield: a low sun over open grassland, a detailed 2k panorama)
 *             game     the game's render context (src/render): sun, shadows, image-based light,
 *                      fog, ambient occlusion, TRAA, glow, grade. Falls back to `evening` when the
 *                      render context does not start (info.rig says so).
 *   scene     for env=game: dusk (default, the viewer's own evening scene) | lake | autumn (the game's)
 *   gamesrc   baseline: use the render context of the look harness's last snapshot, not the live one
 *   view      front34 | rear34 | side | wheel | cockpit | chase | free (cam=x,y,z&tgt=x,y,z, car frame)
 *   renderer  webgl2 forces the WebGL2 backend
 *   paint=#rrggbb  lights=1  brake=0..1  ind=left|right|hazard  reverse=1  power=0  badges=0
 *   wheel=dark|gold|silver  speed= gear= rev=   (instrument display)  steer=<deg>  sun=<deg>
 *   exposure=  tier=  ssaa=  orbit=1  bloom=0  mark=<material name> (paints it magenta)
 *   raw=1     the glb need not follow the car contract (see loadRaw)
 *
 * window.__carlook = { ready, error, info, nanCheck(), model } for the capture script.
 */
import {
  AgXToneMapping,
  Box3,
  CircleGeometry,
  Color,
  type DataTexture,
  DataUtils,
  DirectionalLight,
  EquirectangularReflectionMapping,
  Group,
  HalfFloatType,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  RenderPipeline,
  RenderTarget,
  Scene,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { abs, float, length, max, min, pass, positionLocal, renderOutput, smoothstep, vec2 } from 'three/tsl';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type { AssetLoader, SceneData } from '../../src/app/types';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { type CarModel, type IndicatorMode, type WheelFinish, applyCarMaterials, createCarMaterials, loadCarModel } from '../../src/car/model';

interface NanReport {
  pixels: number;
  nan: number;
  inf: number;
  max: number;
}

interface CarLookApi {
  ready: boolean;
  error: string | null;
  info: Record<string, unknown>;
  nanCheck(): Promise<NanReport>;
  model: CarModel | null;
}

declare global {
  interface Window {
    __carlook?: CarLookApi;
  }
}

const params = new URLSearchParams(location.search);
const num = (key: string, fallback: number): number => {
  const raw = params.get(key);
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};
const CARS: Record<string, string> = {
  alt: '/assets/car/alt/strada-car-alt.glb',
  hyper: '/assets/car/hyper/strada-hyper.glb',
  coupe: '/assets/car/coupe/strada-coupe.glb',
  v1: '/assets/car/strada-car.glb',
  m4: '/assets/car/m4/strada-m4.glb',
};
const carParam = params.get('car') ?? 'alt';
const carUrl = CARS[carParam] ?? carParam;
const envParam = params.get('env') ?? 'evening';
const viewName = params.get('view') ?? 'front34';
const forceWebGL = params.get('renderer') === 'webgl2';
const ssaa = Math.max(1, num('ssaa', 2));
const hud = document.getElementById('hud') as HTMLDivElement;
const canvas = document.getElementById('view') as HTMLCanvasElement;

const api: CarLookApi = {
  ready: false,
  error: null,
  info: {},
  nanCheck: () => Promise.reject(new Error('not ready')),
  model: null,
};
window.__carlook = api;

// -------------------------------------------------------------------------------------------------
// Views: fixed cameras in the car frame (+X forward, +Y up, +Z right; the car's left is -Z)
// -------------------------------------------------------------------------------------------------

interface ViewDef {
  /** 'orbit': look at the car from a direction; 'wheel', 'cockpit', 'chase': see place() */
  kind: 'orbit' | 'wheel' | 'cockpit' | 'chase' | 'free';
  /** direction of the camera from the car: azimuth off the nose towards the car's left, and elevation, degrees */
  az: number;
  el: number;
  fov: number;
  /** share of the frame the car may fill */
  fill: number;
  /** where the sun stands in the car frame: 0 = ahead, 90 = the car's left, degrees */
  sun: number;
  /** front-wheel steering angle, degrees (positive = left) */
  steer: number;
}

const VIEWS: Record<string, ViewDef> = {
  front34: { kind: 'orbit', az: 33, el: 11, fov: 24, fill: 0.86, sun: 78, steer: 0 },
  rear34: { kind: 'orbit', az: 147, el: 12, fov: 24, fill: 0.86, sun: 40, steer: 0 },
  side: { kind: 'orbit', az: 90, el: 3, fov: 20, fill: 0.9, sun: 55, steer: 0 },
  wheel: { kind: 'wheel', az: 0, el: 0, fov: 30, fill: 1, sun: 62, steer: 0 },
  cockpit: { kind: 'cockpit', az: 0, el: 0, fov: 70, fill: 1, sun: 115, steer: 0 },
  chase: { kind: 'chase', az: 0, el: 0, fov: 60, fill: 1, sun: 18, steer: 0 },
  // any camera: view=free&cam=x,y,z&tgt=x,y,z (car frame, metres) with fov= and sun= as wanted
  free: { kind: 'free', az: 0, el: 0, fov: 35, fill: 1, sun: 60, steer: 0 },
};
const view: ViewDef = { ...(VIEWS[viewName] ?? (VIEWS.front34 as ViewDef)) };
view.sun = num('sun', view.sun);
view.fov = num('fov', view.fov);
view.steer = num('steer', view.steer);

const DEG = Math.PI / 180;

interface Pose {
  position: Vector3;
  target: Vector3;
  near: number;
}

/** Camera position and target of the chosen view, in the car frame. `box` is the car's bounds in that frame. */
function viewPose(model: CarModel, box: Box3, aspect: number): Pose {
  const position = new Vector3();
  const target = new Vector3();
  let near = 0.2;
  if (view.kind === 'cockpit') {
    model.cockpitAnchor.updateWorldMatrix(true, false);
    model.cockpitAnchor.getWorldPosition(position);
    target.copy(position).add(new Vector3(10, -0.1, 0));
    near = 0.08;
  } else if (view.kind === 'wheel') {
    const hub = model.wheels[0].getWorldPosition(new Vector3());
    const tyre = model.materials.report?.tyreRadius[0] || hub.y || 0.35;
    const k = tyre / 0.36;
    target.copy(hub).add(new Vector3(0.02 * k, -0.02 * k, 0));
    position.copy(hub).add(new Vector3(0.62 * k, 0.1 * k, -1.42 * k));
  } else if (view.kind === 'free') {
    // cam=x,y,z and tgt=x,y,z in the car frame (metres)
    const triple = (key: string, fallback: [number, number, number]): Vector3 => {
      const parts = (params.get(key) ?? '').split(',').map(Number);
      return parts.length === 3 && parts.every(Number.isFinite) ? new Vector3(parts[0], parts[1], parts[2]) : new Vector3(...fallback);
    };
    position.copy(triple('cam', [4, 1.2, -3]));
    target.copy(triple('tgt', [0, 0.6, 0]));
    near = 0.05;
  } else if (view.kind === 'chase') {
    // the game's chase camera at rest (src/camera/chase.ts)
    position.set(-6.4, 1.65, 0);
    target.set(1.5, 0.75, 0);
    near = 0.1;
  } else {
    const az = view.az * DEG;
    const el = view.el * DEG;
    const dir = new Vector3(Math.cos(el) * Math.cos(az), Math.sin(el), -Math.cos(el) * Math.sin(az));
    box.getCenter(target);
    target.y = box.min.y + (box.max.y - box.min.y) * 0.46;
    // back off until all eight corners of the box fit the frame
    const forward = dir.clone().negate();
    const right = new Vector3().crossVectors(forward, new Vector3(0, 1, 0)).normalize();
    const up = new Vector3().crossVectors(right, forward).normalize();
    const tanV = Math.tan((view.fov * DEG) / 2) * view.fill;
    const tanH = tanV * aspect;
    let distance = 1;
    const corner = new Vector3();
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(target);
      const towards = corner.dot(dir);
      distance = Math.max(distance, towards + Math.abs(corner.dot(right)) / tanH, towards + Math.abs(corner.dot(up)) / tanV);
    }
    position.copy(target).addScaledVector(dir, distance);
  }
  return { position, target, near };
}

// -------------------------------------------------------------------------------------------------
// Rigs
// -------------------------------------------------------------------------------------------------

interface Rig {
  readonly name: string;
  readonly backend: string;
  readonly scene: Scene;
  readonly renderer: WebGPURenderer;
  /** unit vector towards the sun (or the key light) in the world */
  readonly sun: Vector3;
  /** the camera the rig draws with (the game rig copies ours into its own) */
  renderCamera(camera: PerspectiveCamera): PerspectiveCamera;
  setCamera(camera: PerspectiveCamera): void;
  focus(position: Vector3): void;
  prepare(): Promise<void>;
  render(dt: number): void;
  resize(width: number, height: number): void;
  readonly notes: Record<string, unknown>;
}

function backendName(renderer: WebGPURenderer): string {
  return (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';
}

/** Dark, slightly sheened ground that takes shadows. */
function groundMesh(colour: number, roughness: number, radius: number): Mesh {
  const material = new MeshStandardNodeMaterial({ color: new Color(colour), roughness, metalness: 0 });
  const mesh = new Mesh(new CircleGeometry(radius, 96), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.receiveShadow = true;
  mesh.name = 'carlook_ground';
  return mesh;
}

/** Soft dark patch under the car for the rigs without ambient occlusion: the sky light the body blocks. */
function contactPatch(box: Box3): Mesh {
  const size = box.getSize(new Vector3());
  const material = new MeshBasicNodeMaterial({ color: 0x000000, transparent: true, depthWrite: false });
  const p = positionLocal.xy; // plane local: x = car forward, y = car left
  const q = abs(p).sub(vec2(size.x * 0.44, size.z * 0.36));
  const sd = length(max(q, vec2(0, 0))).add(min(max(q.x, q.y), float(0)));
  material.opacityNode = smoothstep(float(0.55), float(-0.25), sd).mul(0.7);
  const mesh = new Mesh(new PlaneGeometry(size.x + 2.4, size.z + 2.4), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set((box.min.x + box.max.x) / 2, 0.004, (box.min.z + box.max.z) / 2);
  mesh.renderOrder = 1;
  mesh.name = 'carlook_contact';
  return mesh;
}

/**
 * A sky panorama has no ground: what lies under the horizon would light and mirror in the car from
 * below. Replace it by the radiance of a dark road (a short blend at the horizon).
 */
function darkenBelowHorizon(hdr: DataTexture, ground: readonly [number, number, number]): void {
  const image = hdr.image as { data: Uint16Array | Float32Array; width: number; height: number };
  const { data, width, height } = image;
  const channels = data.length / (width * height);
  const half = data instanceof Uint16Array;
  const groundValue = ground.map((v) => (half ? DataUtils.toHalfFloat(v) : v));
  const blendRows = Math.max(2, Math.round(height * 0.012));
  const horizon = Math.round(height / 2); // rows are stored top first
  for (let y = horizon - blendRows; y < height; y++) {
    const t = Math.min(1, Math.max(0, (y - (horizon - blendRows)) / (2 * blendRows)));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      for (let c = 0; c < 3; c++) {
        if (t >= 1) data[i + c] = groundValue[c] as number;
        else {
          const sky = half ? DataUtils.fromHalfFloat(data[i + c] as number) : (data[i + c] as number);
          const v = sky + ((ground[c] as number) - sky) * t;
          data[i + c] = half ? DataUtils.toHalfFloat(v) : v;
        }
      }
    }
  }
  hdr.needsUpdate = true;
}

const GAME_SKY_HDR = '/assets/hdri/the_sky_is_on_fire_1k.hdr';

/** The game's sunset panorama is the game's file and may move: fall back to this page's own sky then. */
async function gameSkyExists(): Promise<boolean> {
  try {
    const response = await fetch(GAME_SKY_HDR, { method: 'HEAD' });
    return response.ok && !(response.headers.get('content-type') ?? '').includes('text/html');
  } catch {
    return false;
  }
}

async function createThreeRig(kind: 'studio' | 'evening', note: string | null): Promise<Rig> {
  const renderer = new WebGPURenderer({ canvas, antialias: false, forceWebGL, powerPreference: 'high-performance' });
  await renderer.init();
  renderer.setPixelRatio(ssaa);
  renderer.setSize(innerWidth, innerHeight, false);
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = num('exposure', 1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const scene = new Scene();
  const sunDir = new Vector3();
  let sun: DirectionalLight;
  if (kind === 'studio') {
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    const target = pmrem.fromScene(room, 0.02);
    scene.environment = target.texture;
    scene.environmentIntensity = num('envi', 0.32);
    scene.background = new Color(0x121316);
    sunDir.set(0.45, 0.72, 0.52).normalize();
    sun = new DirectionalLight(0xffffff, 1.6);
    scene.add(groundMesh(0x3a3c40, 0.82, 60));
  } else if (params.get('sky') === 'airfield' || !(await gameSkyExists())) {
    // a low sun over open grassland (a 2k panorama kept beside this page): crisp, detailed reflections
    const hdr = await new HDRLoader().loadAsync(new URL('./assets/evening_2k.hdr', import.meta.url).href);
    hdr.mapping = EquirectangularReflectionMapping;
    scene.environment = hdr;
    scene.background = hdr;
    scene.environmentIntensity = 0.45;
    scene.backgroundIntensity = 0.45;
    // measured for this panorama (scripts/car3/hdri): the sun is 36.09 degrees right of its centre, 18.2 degrees up
    const pan = 36.089 * DEG;
    const el = 18.2 * DEG;
    sunDir.set(Math.cos(pan) * Math.cos(el), Math.sin(el), Math.sin(pan) * Math.cos(el));
    sun = new DirectionalLight(new Color(1.0, 0.84, 0.66), 1.9);
    scene.add(groundMesh(0x6a6258, 0.86, 45));
  } else {
    // the game's own evening sky (the lake scene's dome), as three's plain image-based light.
    // Scaled as the game scales a dome scene: the open sky near 0.5, lamps glow from about 2.
    const hdr = await new HDRLoader().loadAsync(GAME_SKY_HDR);
    darkenBelowHorizon(hdr, [0.05, 0.043, 0.05]);
    hdr.mapping = EquirectangularReflectionMapping;
    scene.environment = hdr;
    scene.background = hdr;
    scene.environmentIntensity = 0.5;
    scene.backgroundIntensity = 0.5;
    // src/render/sky-library.json: the glow is at azimuth 24.6 degrees (0 = +Z, 90 = +X), the sun 5 degrees up
    const az = 24.64 * DEG;
    const el = 5 * DEG;
    sunDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    sun = new DirectionalLight(new Color('#ffb46f'), 0.9);
    scene.add(groundMesh(0x2f2f31, 0.72, 400));
  }
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  const sc = sun.shadow.camera;
  sc.left = -4.2;
  sc.right = 4.2;
  sc.top = 4.2;
  sc.bottom = -4.2;
  sc.near = 10;
  sc.far = 70;
  sc.updateProjectionMatrix();
  sun.shadow.bias = -0.0002;
  sun.shadow.normalBias = 0.02;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  let camera: PerspectiveCamera | null = null;
  let pipeline: RenderPipeline | null = null;
  const build = (): void => {
    if (camera === null) return;
    pipeline?.dispose();
    const scenePass = pass(scene, camera);
    const colour = scenePass.getTextureNode('output');
    pipeline = new RenderPipeline(renderer);
    pipeline.outputColorTransform = false;
    // a plain lens glow so lamps read as lamps; the game's own glow is what env=game shows
    pipeline.outputNode = params.get('bloom') === '0' ? renderOutput(colour) : renderOutput(colour.add(bloom(colour, 0.3, 0.4, 2)));
  };
  return {
    name: note === null ? `three:${kind}` : `three:${kind} (fallback: ${note})`,
    backend: backendName(renderer),
    scene,
    renderer,
    sun: sunDir,
    notes: {},
    renderCamera: (cam) => cam,
    setCamera(cam: PerspectiveCamera): void {
      camera = cam;
      build();
    },
    focus(position: Vector3): void {
      sun.target.position.copy(position);
      sun.position.copy(position).addScaledVector(sunDir, 40);
      sun.updateMatrixWorld();
      sun.target.updateMatrixWorld();
    },
    async prepare(): Promise<void> {
      if (camera !== null) await renderer.compileAsync(scene, camera);
    },
    render(): void {
      pipeline?.render();
    },
    resize(width: number, height: number): void {
      renderer.setSize(width, height, false);
    },
  };
}

/** The viewer's own evening: a low warm sun, open sky, a little haze. */
const SCENE_DUSK: SceneData = {
  id: 'carlook-dusk',
  road: { controlPoints: [[0, 0, 0], [100, 0, 0], [100, 0, 100], [0, 0, 100]], closed: true, laneWidth: 3.4, shoulderWidth: 1.2, marking: 'none', spawnDistance: 0 },
  sun: { azimuthDeg: 250, elevationDeg: 9, illuminance: 30000, color: '#ffb884' },
  sky: { turbidity: 8, rayleigh: 2.2, mieCoefficient: 0.012, mieDirectionalG: 0.84 },
  environment: { hdri: 'autumn_forest_04', intensity: 0.8 },
  fog: { color: '#b7a8a6', density: 0.0011, heightFalloff: 0.012, baseHeight: 0 },
  forest: { species: 'beech', density: 300, corridor: 4.4, canopyColors: ['#4f6b2c', '#5d7a30', '#7a8a3a'], trunkColor: '#5a5248', leafLitter: 0.3, seed: 2611 },
  grade: { exposure: 0, contrast: 1.05, saturation: 1.02, warmth: 0.1 },
};

async function createGameRig(): Promise<Rig> {
  const sceneParam = params.get('scene') ?? 'dusk';
  // gamesrc=baseline: the render context as the look harness last snapshotted it (test-results/look),
  // for when the live one is half-way through a change
  const baseline = params.get('gamesrc') === 'baseline';
  const [{ createRenderContext, sunDirection }, quality] = baseline
    ? await Promise.all([import('../../test-results/look/baseline-src/src/render'), import('../../test-results/look/baseline-src/src/config/quality')])
    : await Promise.all([import('../../src/render'), import('../../src/config/quality')]);
  let sceneData: SceneData = SCENE_DUSK;
  if (sceneParam === 'autumn') sceneData = (await import('../../src/config/scene-autumn')).SCENE_AUTUMN;
  else if (sceneParam === 'lake') sceneData = (await import('../../src/config/scene-lake')).SCENE_LAKE;
  let assets: AssetLoader;
  try {
    assets = (await import('../../src/world/assets')).createAssetLoader('/assets/manifest.json');
  } catch (error) {
    console.warn('[carlook] the game asset loader is unavailable, loading the HDRI directly:', error);
    assets = {
      texture: () => Promise.reject(new Error('carlook: no textures')),
      hdr: (id: string): Promise<DataTexture> => new HDRLoader().loadAsync(`/assets/hdri/${id}_1k.hdr`),
      gltf: () => Promise.reject(new Error('carlook: no models')),
      onProgress: () => undefined,
      startStreaming: () => undefined,
    };
  }
  const tier = quality.parseTier(params.get('tier')) ?? 'high';
  const ctx = await createRenderContext(canvas, { forceWebGL, tier, scene: sceneData, assets });
  const renderer = ctx.diagnostics.renderer;
  const exposure = params.get('exposure');
  if (exposure !== null) renderer.toneMappingExposure = Number(exposure);
  ctx.resize(innerWidth, innerHeight, 1);
  ctx.diagnostics.lockRenderScale(1);
  const dir = sunDirection(sceneData.sun.azimuthDeg, sceneData.sun.elevationDeg);
  // a damp road, as the lake route is just after rain: it shows the sky, so the stage is not a black void
  ctx.scene.add(groundMesh(0x3a3a3c, sceneParam === 'autumn' ? 0.8 : 0.34, 400));
  const notes: Record<string, unknown> = { tier: ctx.tier, environment: ctx.diagnostics.environmentSource, shafts: ctx.diagnostics.shaftMode };
  return {
    name: `game${baseline ? '(baseline)' : ''}:${sceneData.id}`,
    backend: ctx.backend,
    scene: ctx.scene,
    renderer,
    sun: new Vector3(dir.x, dir.y, dir.z).normalize(),
    notes,
    renderCamera: () => ctx.diagnostics.renderCamera,
    setCamera: (cam) => ctx.setCamera(cam),
    focus: (position) => ctx.setFocus(position),
    async prepare(): Promise<void> {
      await ctx.precompile();
      notes.tier = ctx.tier;
      notes.environment = ctx.diagnostics.environmentSource;
    },
    render: (dt) => ctx.render(dt),
    resize: (width, height) => ctx.resize(width, height, 1),
  };
}

// -------------------------------------------------------------------------------------------------
// Boot
// -------------------------------------------------------------------------------------------------

/** Renders the current view into a half-float target and counts pixels that are not finite. */
function makeNanCheck(rig: Rig, camera: PerspectiveCamera): () => Promise<NanReport> {
  return async () => {
    const width = 480;
    const height = 270;
    const target = new RenderTarget(width, height, { type: HalfFloatType, depthBuffer: true });
    const renderer = rig.renderer;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(rig.scene, rig.renderCamera(camera));
    renderer.setRenderTarget(before);
    const data = (await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)) as Uint16Array | Float32Array;
    target.dispose();
    const report: NanReport = { pixels: width * height, nan: 0, inf: 0, max: 0 };
    const half = data instanceof Uint16Array;
    for (let i = 0; i < data.length; i += 4) {
      let bad = 0;
      for (let c = 0; c < 3; c++) {
        const raw = data[i + c] ?? 0;
        if (half) {
          const exponent = (raw >> 10) & 0x1f;
          const mantissa = raw & 0x3ff;
          if (exponent === 31) bad = Math.max(bad, mantissa === 0 ? 1 : 2);
          else if (exponent > 0) report.max = Math.max(report.max, (1 + mantissa / 1024) * 2 ** (exponent - 15));
        } else if (Number.isNaN(raw)) bad = 2;
        else if (!Number.isFinite(raw)) bad = Math.max(bad, 1);
        else report.max = Math.max(report.max, raw);
      }
      if (bad === 2) report.nan++;
      else if (bad === 1) report.inf++;
    }
    return report;
  };
}

/**
 * raw=1: any glb at all, not only one that follows the car contract (a model straight from its
 * author). Its materials go through the same library - mostly the authored-material fallback -
 * and it is stood on the ground, nose along +X as far as its longest side tells.
 */
async function loadRaw(url: string, look: Parameters<typeof createCarMaterials>[0]): Promise<CarModel> {
  const scene = (await new GLTFLoader().loadAsync(url)).scene;
  const root = new Group();
  root.add(scene);
  let box = new Box3().setFromObject(scene);
  const size = box.getSize(new Vector3());
  // bring a model in any unit to about a car's length, lay its longest side along X, stand it on y = 0
  const longest = Math.max(size.x, size.y, size.z);
  scene.scale.multiplyScalar(4.7 / longest);
  if (size.z > size.x) scene.rotation.y = Math.PI / 2;
  root.updateMatrixWorld(true);
  box = new Box3().setFromObject(scene);
  const centre = box.getCenter(new Vector3());
  scene.position.x -= centre.x;
  scene.position.z -= centre.z;
  scene.position.y -= box.min.y;
  root.updateMatrixWorld(true);
  // rename=old:new,old2:new2 gives authored materials contract names, to preview the library on a raw model
  const renames = new Map((params.get('rename') ?? '').split(',').filter(Boolean).map((pair) => pair.split(':') as [string, string]));
  // what each authored material covers (size and centre in metres, triangles), for working out such a renaming
  const cover: Record<string, { tris: number; box: Box3 }> = {};
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh || Array.isArray(mesh.material)) return;
    const entry = (cover[mesh.material.name] ??= { tris: 0, box: new Box3() });
    entry.tris += (mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.getAttribute('position').count) / 3;
    entry.box.union(new Box3().setFromObject(mesh));
    const renamed = renames.get(mesh.material.name);
    if (renamed !== undefined) mesh.material.name = renamed;
  });
  const r2 = (v: number): number => Math.round(v * 100) / 100;
  api.info.cover = Object.fromEntries(
    Object.entries(cover).map(([name, c]) => {
      const size = c.box.getSize(new Vector3());
      const mid = c.box.getCenter(new Vector3());
      return [name, `${Math.round(c.tris)}t size ${r2(size.x)} ${r2(size.y)} ${r2(size.z)} at ${r2(mid.x)} ${r2(mid.y)} ${r2(mid.z)}`];
    }),
  );
  const materials = createCarMaterials(look);
  applyCarMaterials(root, materials);
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh) mesh.castShadow = !(Array.isArray(mesh.material) ? mesh.material[0] : mesh.material)?.transparent;
  });
  const anchor = new Group();
  anchor.position.set(-0.3, 1.1, -0.37);
  root.add(anchor);
  const hub = new Group();
  hub.position.set(1.4, 0.34, -0.8);
  root.add(hub);
  return { root, wheels: [hub, hub, hub, hub], brakes: [null, null, null, null], cockpitAnchor: anchor, steeringWheel: null, materials, source: 'gltf', dispose: () => materials.dispose() };
}

async function main(): Promise<void> {
  let rig: Rig;
  if (envParam === 'game') {
    try {
      rig = await createGameRig();
    } catch (error) {
      console.warn('[carlook] the game render context did not start; using three\'s own HDRI lighting:', error);
      rig = await createThreeRig('evening', error instanceof Error ? error.message : String(error));
    }
  } else {
    rig = await createThreeRig(envParam === 'studio' ? 'studio' : 'evening', null);
  }

  const wheelParam = params.get('wheel');
  const look = {
    paintColor: params.get('paint') ?? undefined,
    wheelFinish: wheelParam === null ? undefined : (wheelParam as WheelFinish),
    speedUnit: params.get('unit') === 'mph' ? ('mph' as const) : ('kmh' as const),
  };
  const model = params.get('raw') === '1' ? await loadRaw(carUrl, look) : await loadCarModel({ url: carUrl, look });
  api.model = model;
  const materials = model.materials;
  materials.setHeadlights(params.get('lights') === '1');
  materials.brakeLevel.value = num('brake', 0);
  materials.setIndicators((params.get('ind') ?? 'off') as IndicatorMode, params.get('flash') !== '1');
  materials.setReverse(params.get('reverse') === '1');
  if (params.get('power') === '0') materials.setPower(false);
  if (params.get('badges') === '0') materials.setBadgesVisible(false);
  materials.emissiveScale.value = num('emissive', 1);
  // what the game passes every frame (car.telemetry()); here it is whatever the URL says
  const telemetry = { speedKmh: num('speed', 0), gear: num('gear', 0), rpmLimit01: num('rev', 0.12), driveMode: params.get('mode') ?? 'Comfort' };
  materials.update(telemetry);
  // mark=<material name>: paint every mesh with that material magenta, to see what it covers
  const mark = params.get('mark');
  if (mark !== null) {
    const magenta = new MeshBasicNodeMaterial({ color: 0xff00ff });
    model.root.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh && !Array.isArray(mesh.material) && mesh.material.name === mark) mesh.material = magenta;
    });
  }

  // the car stands on a stage that only turns, so the sun falls where the view wants it
  const stage = new Group();
  stage.name = 'carlook_stage';
  stage.add(model.root);
  rig.scene.add(stage);
  const steer = view.steer * DEG;
  for (const i of [0, 1]) {
    model.wheels[i as 0 | 1].quaternion.setFromAxisAngle(new Vector3(0, 1, 0), steer);
    model.brakes[i]?.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), steer);
  }
  // while the stage is unturned, the world is the car frame: measure and frame the car there
  stage.updateMatrixWorld(true);
  const carBox = new Box3().setFromObject(model.root);
  const carSize = carBox.getSize(new Vector3());
  if (!rig.name.startsWith('game')) stage.add(contactPatch(carBox));
  const aspect = innerWidth / innerHeight;
  const pose = viewPose(model, carBox, aspect);
  stage.rotation.y = -Math.atan2(rig.sun.z, rig.sun.x) - view.sun * DEG;
  stage.updateMatrixWorld(true);
  const camera = new PerspectiveCamera(view.fov, aspect, pose.near, 2000);
  camera.position.copy(pose.position).applyMatrix4(stage.matrixWorld);
  const target = pose.target.clone().applyMatrix4(stage.matrixWorld);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  rig.setCamera(camera);
  rig.focus(new Vector3(0, 0, 0));
  let controls: OrbitControls | null = null;
  if (params.get('orbit') === '1') {
    controls = new OrbitControls(camera, canvas);
    controls.target.copy(target);
  }
  await rig.prepare();

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    rig.resize(innerWidth, innerHeight);
  });

  const report = materials.report;
  const info: Record<string, unknown> = {
    backend: rig.backend,
    rig: rig.name,
    car: carUrl,
    view: viewName,
    size: [carSize.x, carSize.y, carSize.z].map((v) => Math.round(v * 1000) / 1000),
    ...rig.notes,
    report,
  };
  api.info = { ...api.info, ...info };
  api.nanCheck = makeNanCheck(rig, camera);
  hud.textContent = [
    `${rig.backend}  ${rig.name}  ${viewName}`,
    `${carUrl}`,
    `${report?.meshes ?? 0} meshes  ${(report?.triangles ?? 0).toLocaleString()} tris  ${report?.shadowCasters ?? 0} shadow casters`,
    `badges ${report?.badges ?? 0}  screens ${report?.screens ?? 0}${report?.liveDisplay ? ' (live)' : ''}`,
    report && report.unknown.length > 0 ? `not in the library: ${report.unknown.join(', ')}` : 'every material name is in the library',
    report && report.missingOptional.length > 0 ? `optional nodes missing: ${report.missingOptional.join(', ')}` : '',
  ].join('\n');

  let frames = 0;
  let last = performance.now();
  const frame = (now: number): void => {
    const dt = Math.min(0.1, Math.max(0.001, (now - last) / 1000));
    last = now;
    controls?.update();
    materials.update(telemetry);
    rig.render(dt);
    frames++;
    // temporal anti-aliasing and the glow settle over a few dozen frames
    if (frames === 60) api.ready = true;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  api.error = message;
  hud.textContent = `error: ${message}`;
  console.error(error);
});
