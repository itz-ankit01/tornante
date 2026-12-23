/**
 * createRenderContext(): the WebGPURenderer, scene, lighting, sky, environment, fog, the
 * post-processing pipeline, quality tiers, dynamic render scale, frame/GPU timing and device-loss
 * reporting.
 *
 * Beyond the shared RenderContext contract the returned context offers (all optional for callers):
 *   resetHistory()            a camera cut: temporal history and the shadow schedule start over
 *   attachVehicle(link)       the player's car, for the headlights and the contact shadow
 *                             (without it the car is found by itself: see `findVehicle`)
 *   setHeadlights(on) / headlights
 *   createLamps(specs)        many small emissive lamps that glow through the bloom
 *   setSkyVisibility(0..1)    how much of the sky reaches the car (a tunnel, a closed canopy)
 *   setShelter(0..1)          how enclosed the camera is (a tunnel): the rain stops falling there
 *
 * Weather the scene's data does not carry comes in `RenderContextOptions.weather`: rain (rain.ts)
 * and whether the headlights are on from the start (night, rain).
 */
import { Box3, Matrix4, type Mesh, NoToneMapping, type Object3D, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, Vector2, Vector3, WebGPURenderer } from 'three/webgpu';
import type { AssetLoader, QualityTierName, RenderBackend, RenderContext, SceneData, Vec3 } from '../app/types';
import {
  chooseTier,
  createRenderScaleController,
  lowerTier,
  QUALITY_TIERS,
  type QualityTier,
  type RenderScaleController,
  renderScaleOptionsFor,
  type ShaftMode,
  storeTier,
} from '../config/quality';
import { LightingRig } from './lighting';
import { ambientIrradiance, createEnvironment, domeIrradiance, type EnvironmentHandle } from './environment';
import { createFog, type FogRig } from './fog';
import { buildPipeline, type PipelineBuild } from './pipeline';
import { createShaftUniforms, type ShaftUniforms } from './shafts';
import { createGradeUniforms, DOME_LOOK, FOREST_LOOK, type GradeLook, type GradeSettings, type GradeUniforms, sanitizeGrade, type ToneCurve, warmthBalance } from './grade';
import { whiteBalanceFor } from './math';
import { FrameClock, GpuTimeSampler } from './timing';
import { asR188, backendInfo, type BackendInfo, createGpuTimer, hasFrameControl } from './three-compat';
import { SkyDome } from './sky-dome';
import { defaultSkyInfo, skyInfo } from './sky-library';
import { createContactShadow, type ContactShadow } from './contact';
import type { VehicleLink } from './headlights';
import { createLampField, type LampField, type LampSpec } from './lamps';
import { RearView } from './rear-view';
import { RENDER_HINTS } from './surface-hints';
import { createRain, type Rain } from './rain';

export interface RenderContextOptions {
  forceWebGL: boolean;
  tier: QualityTierName | 'auto';
  scene: SceneData;
  assets: AssetLoader;
  /** overrides the tone curve of the scene's look (diagnostics, look development) */
  toneCurve?: ToneCurve;
  /** what the scene's data does not say about the weather (config/scene-lake.ts lakeWeather) */
  weather?: RenderWeather;
}

/** The weather of a scene beyond its data. */
export interface RenderWeather {
  /** rain falling: 0 none … 1 a downpour (streaks round the camera, drops on the windscreen) */
  readonly rain?: number;
  /** the car's headlights are on from the start (default: on under a dome sky with the sun below 14°) */
  readonly headlights?: boolean;
  /** strength of the dipped beams, 1 = as tuned for the evening (night: the beams carry the road) */
  readonly beams?: number;
}

/** Extra, non-contract surface used by the dev sandbox and diagnostics. */
export interface RenderContextDiagnostics {
  readonly renderer: WebGPURenderer;
  readonly backendInfo: BackendInfo;
  readonly shaftMode: ShaftMode;
  readonly environmentSource: 'hdri' | 'procedural';
  readonly shaftUniforms: ShaftUniforms;
  readonly gradeUniforms: GradeUniforms;
  readonly rig: LightingRig;
  readonly fog: FogRig;
  /** the photographed sky, or null in a scene without one */
  readonly dome: SkyDome | null;
  readonly contact: ContactShadow;
  /** the mirrors' rear view (renders made, and whether the mirrors show it now) */
  readonly rearView: RearView;
  /** the rain, in a mood with rain (else null) */
  readonly rain: Rain | null;
  /** the pipeline in use (rebuilt on a tier change): glow, reflection and occlusion tunables */
  readonly build: PipelineBuild;
  /** the camera every pass renders with (a copy of the camera passed to setCamera) */
  readonly renderCamera: PerspectiveCamera;
  /** the tier settings in force, including what rebuildWith() overrode (dev/render/perf.mjs) */
  readonly settings: QualityTier;
  /** simulate a device loss (fires onDeviceLost callbacks) */
  simulateDeviceLoss(): void;
  /** pins the render scale (null = dynamic again); for measurements */
  lockRenderScale(scale: number | null): void;
  /**
   * Renders `frames` frames back to back, waits for the GPU to finish and returns the average
   * wall-clock ms per frame (throughput, independent of display pacing).
   */
  benchmark(frames: number): Promise<{ msPerFrame: number; cpuMsPerFrame: number }>;
  /** rebuilds the pipeline with parts of the current tier overridden (diagnostics only) */
  rebuildWith(overrides: Partial<QualityTier>): Promise<void>;
  /** rebuilds the pipeline with another tone curve (look development) */
  setToneCurve(curve: ToneCurve): Promise<void>;
  /** enables/disables GPU timestamp measurement (timestamps can perturb timings) */
  setGpuTiming(enabled: boolean): void;
}

/** What the render context offers beyond the shared contract. */
export interface RenderContextExtras {
  readonly diagnostics: RenderContextDiagnostics;
  resetHistory(): void;
  /** the player's car (CarHandle.model and its size), or null to detach */
  attachVehicle(vehicle: VehicleLink | null): void;
  setHeadlights(on: boolean): void;
  readonly headlights: boolean;
  /** adds a field of emissive lamps to the scene; dispose it through `removeLamps` */
  createLamps(lamps: readonly LampSpec[]): LampField;
  removeLamps(field: LampField): void;
  /** scales the light of the sky on everything: 1 in the open, towards 0 in a tunnel */
  setSkyVisibility(visibility: number): void;
  /**
   * Whether the camera is in the car's cabin (the exposure then opens by the look's interiorStops).
   * `null`, the default, decides by itself from the attached car's size and the camera position:
   * an integrator needs to call this only for a camera that the automatic test gets wrong.
   */
  setInteriorView(inside: boolean | null): void;
  /** 1 while the camera counts as being in the cabin, else 0 */
  readonly interiorView: number;
  /** how enclosed the camera is, 0 open … 1 a tunnel: rain does not fall where it is enclosed */
  setShelter(enclosed: number): void;
}

/**
 * The part of the car's box that counts as its cabin, in fractions of its length, height and
 * width (car frame, +X forward): from the rear seats to just behind the windscreen's foot, above
 * the sills and under the roof. The bonnet camera (ahead of the windscreen) and every outside view
 * fall outside it.
 */
export const CABIN_BOX = { back: -0.3, front: 0.05, low: 0.3, high: 0.93, side: 0.45 } as const;

/** Whether a point in the car's frame (relative to its origin) lies in the cabin of a car of this size. */
export function inCabin(vehicle: Pick<VehicleLink, 'length' | 'width' | 'height' | 'centerOffset' | 'groundOffset'>, local: { x: number; y: number; z: number }): boolean {
  const x = local.x - (vehicle.centerOffset ?? 0);
  const y = local.y - (vehicle.groundOffset ?? 0);
  return (
    x >= CABIN_BOX.back * vehicle.length &&
    x <= CABIN_BOX.front * vehicle.length &&
    y >= CABIN_BOX.low * vehicle.height &&
    y <= CABIN_BOX.high * vehicle.height &&
    Math.abs(local.z) <= CABIN_BOX.side * vehicle.width
  );
}

export type StradaRenderContext = RenderContext & RenderContextExtras;

/**
 * The tier a first visit is benchmarked at: the one most machines land on, with the world built at
 * the same tier (app/boot.ts AUTO_WORLD_TIER), so the measurement is of a real tier and the others
 * are predicted from it (QualityTier.relativeCost).
 */
const AUTO_PROVISIONAL_TIER: QualityTierName = 'medium';
/** shaft strength under a photographed sky (see createShaftUniforms) */
const DUSK_SHAFT_STRENGTH = 3;
/**
 * Frames rendered to settle pipelines, textures and history before anything is measured: the
 * first frames still compile shadow-pass and post-processing variants and upload textures.
 */
const WARMUP_FRAMES = 16;
/**
 * The automatic choice: bursts of frames rendered back to back; the fastest burst counts (a late
 * compile, an upload or another program on the machine only ever slows one down).
 */
const BENCHMARK_BURSTS = 5;
const BENCHMARK_BURST_FRAMES = 12;
const FADE_MS = 140;
/** frames between two GPU-timed frames (render.stats().gpuMs, the render-scale controller) */
const GPU_TIMING_EVERY = 8;
/** frames after boot during which the car is looked for when nobody attached one */
const VEHICLE_SEARCH_FRAMES = 600;

function nextAnimationFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves when the GPU has finished all submitted work (WebGPU queue / WebGL finish). */
async function waitForGpu(renderer: WebGPURenderer): Promise<void> {
  const backend = renderer.backend as unknown as {
    device?: { queue: { onSubmittedWorkDone(): Promise<void> } } | null;
    gl?: WebGL2RenderingContext;
  };
  if (backend.device) {
    await backend.device.queue.onSubmittedWorkDone();
  } else if (backend.gl) {
    const pixel = new Uint8Array(4);
    backend.gl.readPixels(0, 0, 1, 1, backend.gl.RGBA, backend.gl.UNSIGNED_BYTE, pixel);
  }
}

const _box = new Box3();
const _partBox = new Box3();
const _size = new Vector3();
const _center = new Vector3();
const _position = new Vector3();
const _toVehicle = new Matrix4();

/** The size of an object in its own frame, from the bounding boxes of its meshes. */
export function measureVehicle(object: Object3D): VehicleLink | null {
  object.updateWorldMatrix(true, true);
  const toLocal = object.matrixWorld.clone().invert();
  _box.makeEmpty();
  object.traverse((child) => {
    const mesh = child as Mesh;
    if (mesh.isMesh !== true || mesh.geometry === undefined || mesh.visible === false) return;
    if (mesh.geometry.boundingBox === null) mesh.geometry.computeBoundingBox();
    if (mesh.geometry.boundingBox === null) return;
    // one transform, mesh → vehicle frame: two in a row would grow the box with the car's heading
    _partBox.copy(mesh.geometry.boundingBox).applyMatrix4(_toVehicle.multiplyMatrices(toLocal, mesh.matrixWorld));
    _box.union(_partBox);
  });
  if (_box.isEmpty()) return null;
  _box.getSize(_size);
  _box.getCenter(_center);
  return { object, length: _size.x, width: _size.z, height: _size.y, centerOffset: _center.x, groundOffset: _box.min.y };
}

/**
 * Finds the player's car without being told: the top-level scene object that sits at the focus
 * (the render context is given the car's position every frame) and has the size of a car.
 */
export function findVehicle(scene: Scene, focus: Vec3): VehicleLink | null {
  for (const child of scene.children) {
    if ((child as { isLight?: boolean }).isLight === true || child.visible === false) continue;
    if (_position.setFromMatrixPosition(child.matrixWorld).distanceToSquared(focus as Vector3) > 0.25) continue;
    const link = measureVehicle(child);
    if (link === null) continue;
    if (link.length > 2.5 && link.length < 7 && link.width > 1.2 && link.width < 2.8 && link.height > 0.7 && link.height < 2.6) return link;
  }
  return null;
}

export async function createRenderContext(canvas: HTMLCanvasElement, opts: RenderContextOptions): Promise<StradaRenderContext> {
  const renderer = new WebGPURenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
    forceWebGL: opts.forceWebGL,
  });
  await renderer.init();

  const info = backendInfo(renderer);
  const backend: RenderBackend = info.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
  console.info(
    `[render] backend=${backend} isWebGPUBackend=${info.isWebGPUBackend} compatibilityMode=${String(info.compatibilityMode)} timestamp-query=${info.timestampQuery}`,
  );

  const sceneData = opts.scene;
  const domeData = sceneData.skyDome ?? null;
  const hasDome = domeData !== null;
  const library = domeData !== null ? (skyInfo(domeData.image) ?? skyInfo(sceneData.environment.hdri)) : null;
  // a prepared sky may adjust the dome look (sky-library.ts SkyInfo.suggestedLook)
  const look: GradeLook = hasDome ? { ...DOME_LOOK, ...(library?.suggestedLook ?? {}) } : FOREST_LOOK;
  let curve: ToneCurve = opts.toneCurve ?? look.curve;
  const grade: GradeSettings = sanitizeGrade(sceneData.grade);
  // the grade node applies exposure and the tone curve itself (grade.ts)
  renderer.toneMapping = NoToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const frameControl = hasFrameControl(renderer);
  if (frameControl) asR188(renderer).frameAutoUpdate = false;

  // --- device loss -------------------------------------------------------------------------
  const lostCallbacks: ((reason: string) => void)[] = [];
  let deviceLost = false;
  let lostReason = '';
  const fireLost = (reason: string): void => {
    if (deviceLost) return;
    deviceLost = true;
    lostReason = reason;
    for (const cb of lostCallbacks) {
      try {
        cb(reason);
      } catch (error) {
        console.error('[render] onDeviceLost callback failed', error);
      }
    }
  };
  const defaultOnDeviceLost = renderer.onDeviceLost;
  renderer.onDeviceLost = (lossInfo) => {
    defaultOnDeviceLost.call(renderer, lossInfo);
    const detail = [lossInfo.reason, lossInfo.message].filter((s) => typeof s === 'string' && s.length > 0).join(': ');
    fireLost(`${lossInfo.api} device lost${detail ? ` (${detail})` : ''}`);
  };
  // belt and braces for WebGL: the backend already listens, this also covers a context lost before init finished
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    fireLost('WebGL context lost');
  });

  // --- scene, camera, lighting -------------------------------------------------------------
  const scene = new Scene();
  scene.name = 'World';
  const renderCamera = new PerspectiveCamera(60, 16 / 9, 0.1, 2000);
  renderCamera.name = 'RenderCamera';
  renderCamera.position.set(0, 1.6, 0);
  renderCamera.updateMatrixWorld();
  let sourceCamera: PerspectiveCamera | null = null;

  const rig = new LightingRig(scene, sceneData, { dome: hasDome });
  const skyLight = hasDome ? domeIrradiance(sceneData.environment.intensity) : ambientIrradiance(rig.sunIntensity, Math.max(0.05, sceneData.environment.intensity));
  const fogRig = createFog(sceneData, rig.sunUniforms, skyLight);
  scene.fogNode = fogRig.node;
  const shaftUniforms = createShaftUniforms(hasDome ? DUSK_SHAFT_STRENGTH : 1);
  const gradeUniforms = createGradeUniforms(grade, look);
  const contact = createContactShadow();

  let tierName: QualityTierName = opts.tier === 'auto' ? AUTO_PROVISIONAL_TIER : opts.tier;
  let tier: QualityTier = QUALITY_TIERS[tierName];
  const rainAmount = opts.weather?.rain ?? 0;
  const rain: Rain | null = Number.isFinite(rainAmount) && rainAmount > 0 ? createRain(rainAmount, tier.rain) : null;
  /** the tier was (or will be) chosen by the benchmark, not by the player */
  let autoTier = opts.tier === 'auto';

  // --- sky dome and image-based lighting ---------------------------------------------------
  let dome: SkyDome | null = null;
  let domeImage: Promise<void> = Promise.resolve();
  if (domeData !== null) {
    const domeInfo = library ?? defaultSkyInfo(domeData.image, sceneData.environment.hdri);
    dome = new SkyDome(domeInfo, domeData.rotationDeg, domeData.exposure + look.domeStops, fogRig);
    scene.add(dome.mesh);
    const created = dome;
    domeImage = opts.assets.texture(domeData.image, { colorSpace: 'srgb' }).then(
      (image) => created.setImage(image),
      (error: unknown) => console.warn(`[render] sky dome image "${domeData.image}" unavailable, showing the lighting HDR instead:`, error),
    );
  }

  const environment: EnvironmentHandle = createEnvironment({
    renderer,
    scene,
    sceneData,
    loadHdr: sceneData.environment.hdri ? () => opts.assets.hdr(sceneData.environment.hdri) : null,
    sunIntensity: rig.sunIntensity,
    sunColor: rig.sunColor,
    sunDirection: rig.sunDir,
    ...(dome !== null && domeData !== null
      ? {
          dome: {
            info: library ?? defaultSkyInfo(domeData.image, sceneData.environment.hdri),
            rotationDeg: domeData.rotationDeg,
            onRadiance: (radiance) => {
              dome?.setHdr(radiance.full, radiance.excess, radiance.scale);
              // the camera's white balance follows the colour of the light, part of the way
              const [r, g, b] = warmthBalance(grade.warmth);
              const auto = whiteBalanceFor(radiance.skyLight, look.autoBalance);
              gradeUniforms.balance.value.set(r * auto[0], g * auto[1], b * auto[2]);
            },
          },
        }
      : {}),
  });
  let skyVisibility = 1;
  // materials that stand in for daylight read how strong the sky's light is (surface-hints.ts)
  RENDER_HINTS.skyLight.value = Math.max(0, sceneData.environment.intensity);

  // --- resolution --------------------------------------------------------------------------
  let cssWidth = Math.max(1, canvas.clientWidth || canvas.width || 1);
  let cssHeight = Math.max(1, canvas.clientHeight || canvas.height || 1);
  let devicePixelRatio = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const scaleController: RenderScaleController = createRenderScaleController(renderScaleOptionsFor(tier));
  let appliedPixelRatio = 0;
  let lockedScale: number | null = null;
  const currentScale = (): number => lockedScale ?? scaleController.scale;
  const applyResolution = (): void => {
    const ratio = Math.min(devicePixelRatio, tier.resolution.maxPixelRatio) * currentScale();
    if (Math.abs(ratio - appliedPixelRatio) > 1e-4) {
      appliedPixelRatio = ratio;
      renderer.setPixelRatio(ratio);
    }
    renderer.setSize(cssWidth, cssHeight, true);
  };
  applyResolution();

  // --- pipeline ----------------------------------------------------------------------------
  // the raymarched shafts run on both backends; `?shafts=radial`-style overrides go through rebuildWith()
  const shaftModeFor = (t: QualityTier): ShaftMode => t.shafts.mode;
  /** a dome scene has vistas: the haze, not a range fog, ends the view */
  const applyDrawDistance = (t: QualityTier): void => fogRig.setDrawDistance(hasDome ? Number.POSITIVE_INFINITY : t.world.drawDistance);
  const createBuild = (t: QualityTier): PipelineBuild =>
    buildPipeline({
      renderer,
      scene,
      camera: renderCamera,
      tier: t,
      rig,
      shaft: shaftUniforms,
      grade: gradeUniforms,
      curve,
      contact,
      environment: environment.texture,
      shaftModeOverride: shaftModeFor(t),
      extinction: fogRig.uniforms.density,
      rain,
    });

  rig.configure(tier);
  const rearView = new RearView(renderer, scene);
  rearView.configure(tier.mirrors);
  // at dusk, at night and in the rain the lamps are on; under a high sun they are not
  rig.setHeadlights(opts.weather?.headlights ?? (hasDome && sceneData.sun.elevationDeg < 14));
  rig.setHeadlightStrength(Math.max(0, opts.weather?.beams ?? 1));
  applyDrawDistance(tier);
  await rig.prepareShaftShadow(renderer, renderCamera);
  let build: PipelineBuild = createBuild(tier);
  // registered after the first build: a build made later reads the texture that is current then
  environment.onChange((texture) => {
    build.setEnvironment(texture);
    scene.environmentIntensity = skyVisibility;
  });

  // --- timing ------------------------------------------------------------------------------
  const clock = new FrameClock();
  let gpuTiming = true;
  const gpuSampler = new GpuTimeSampler(createGpuTimer(renderer));
  let frameIndex = 0;
  let lastDrawCalls = 0;
  let lastTriangles = 0;

  // --- vehicle, lamps ----------------------------------------------------------------------
  let vehicleAttached = false;
  let vehicleSearchFrames = VEHICLE_SEARCH_FRAMES;
  const focus = new Vector3();
  let hasFocus = false;
  const lampFields = new Set<LampField>();
  const lampPosition = new Vector3();
  const lampDirection = new Vector3();
  const drawingSize = new Vector2();
  /** the dipped beams as the rain sees them */
  const rainBeam = { position: new Vector3(), direction: new Vector3(1, 0, 0), strength: 0 };
  /** the car as the rain sees it (no rain inside it) */
  const rainCar = { matrixWorld: new Matrix4(), min: new Vector3(), max: new Vector3() };
  /** the exposure the grade was built with, before the cabin's extra stops */
  const baseExposure = gradeUniforms.exposure.value;
  let interiorOverride: boolean | null = null;
  let interior = 0;
  const cameraLocal = new Vector3();

  const syncCamera = (): void => {
    const src = sourceCamera;
    const aspect = cssWidth / cssHeight;
    let projectionDirty = renderCamera.aspect !== aspect;
    renderCamera.aspect = aspect;
    if (src !== null) {
      src.updateMatrixWorld();
      src.matrixWorld.decompose(renderCamera.position, renderCamera.quaternion, renderCamera.scale);
      if (
        renderCamera.fov !== src.fov ||
        renderCamera.near !== src.near ||
        renderCamera.far !== src.far ||
        renderCamera.zoom !== src.zoom ||
        renderCamera.filmGauge !== src.filmGauge ||
        renderCamera.filmOffset !== src.filmOffset
      ) {
        renderCamera.fov = src.fov;
        renderCamera.near = src.near;
        renderCamera.far = src.far;
        renderCamera.zoom = src.zoom;
        renderCamera.filmGauge = src.filmGauge;
        renderCamera.filmOffset = src.filmOffset;
        projectionDirty = true;
      }
    }
    if (projectionDirty) renderCamera.updateProjectionMatrix();
    renderCamera.updateMatrixWorld(true);
  };

  /** the exposure opens while the camera is in the cabin (snaps: entering the cabin is a camera cut) */
  const updateInterior = (): void => {
    let inside = interiorOverride;
    const vehicle = rig.vehicleLink;
    if (inside === null) {
      inside = false;
      if (vehicle !== null) {
        cameraLocal.copy(renderCamera.position);
        vehicle.object.worldToLocal(cameraLocal);
        inside = inCabin(vehicle, cameraLocal);
      }
    }
    const next = inside ? 1 : 0;
    if (next === interior) return;
    interior = next;
    gradeUniforms.exposure.value = baseExposure * 2 ** (look.interiorStops * interior);
  };

  /** the car, when nobody attached one: looked for at the focus during the first seconds */
  const searchVehicle = (): void => {
    if (vehicleAttached || vehicleSearchFrames <= 0 || !hasFocus) return;
    vehicleSearchFrames -= 1;
    if (vehicleSearchFrames % 10 !== 0) return;
    const found = findVehicle(scene, focus);
    if (found === null) return;
    vehicleAttached = true;
    rig.setVehicle(found);
    console.info(`[render] vehicle found by itself: "${found.object.name}" ${found.length.toFixed(2)} x ${found.width.toFixed(2)} x ${found.height.toFixed(2)} m`);
  };

  const renderFrame = (dtSeconds: number): void => {
    if (deviceLost) return;
    const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? Math.min(dtSeconds, 0.1) : 1 / 60;
    if (frameControl) asR188(renderer).updateFrame(dt);
    syncCamera();
    searchVehicle();
    updateInterior();
    rig.update(renderCamera);
    dome?.update(renderCamera);
    contact.update(rig.vehicleLink);
    if (lampFields.size > 0) {
      const lit = rig.headlights?.source(lampPosition, lampDirection) === true && rig.headlightsAreOn;
      const height = renderer.getDrawingBufferSize(drawingSize).y;
      for (const field of lampFields) {
        field.uniforms.headlights.value = lit ? 1 : 0;
        if (lit) {
          field.uniforms.headlightPosition.value.copy(lampPosition);
          field.uniforms.headlightDirection.value.copy(lampDirection);
        }
        field.update(renderCamera, height);
      }
    }
    if (rain !== null) {
      const beamsOn = rig.headlights?.source(rainBeam.position, rainBeam.direction) === true && rig.headlightsAreOn;
      if (beamsOn) rainBeam.strength = rig.headlights?.lights.reduce((sum, light) => sum + light.intensity, 0) ?? 0;
      const sky = fogRig.uniforms.ambient.value;
      const vehicle = rig.vehicleLink;
      if (vehicle !== null) {
        // the car's box in its own frame (+X forward, +Y up, +Z right), a few centimetres larger
        const x0 = (vehicle.centerOffset ?? 0) - vehicle.length / 2;
        const y0 = vehicle.groundOffset ?? 0;
        rainCar.min.set(x0 - 0.05, y0, -vehicle.width / 2 - 0.05);
        rainCar.max.set(x0 + vehicle.length + 0.05, y0 + vehicle.height + 0.05, vehicle.width / 2 + 0.05);
        rainCar.matrixWorld = vehicle.object.matrixWorld;
      }
      rain.update({
        camera: renderCamera,
        dt,
        sky: { r: sky.r * skyVisibility, g: sky.g * skyVisibility, b: sky.b * skyVisibility },
        beams: beamsOn ? rainBeam : null,
        interior,
        bufferHeight: renderer.getDrawingBufferSize(drawingSize).y,
        car: vehicle !== null ? rainCar : null,
      });
    }
    // the mirrors' view behind the car, while the camera is in the cabin (before the frame's own passes)
    rearView.update(rig.vehicleLink, interior === 1, renderCamera.far, () => rig.freezeShadows());
    build.update();
    // one frame in GPU_TIMING_EVERY is timed: while three's GPU timer runs, every render pass of
    // the frame writes timestamps, which the GPU pays for; a few readings a second are enough
    const timed = gpuTiming && frameIndex++ % GPU_TIMING_EVERY === 0;
    if (timed) gpuSampler.begin();
    build.pipeline.render();
    if (timed) gpuSampler.end();
    lastDrawCalls = renderer.info.render.drawCalls;
    lastTriangles = renderer.info.render.triangles;
  };

  // --- tier changes ------------------------------------------------------------------------
  let tierChange: Promise<void> = Promise.resolve();

  const applyTier = async (custom: QualityTier): Promise<void> => {
    build.dispose();
    tier = custom;
    rig.configure(custom);
    rearView.configure(custom.mirrors);
    rain?.configure(custom.rain);
    applyDrawDistance(custom);
    const controllerOptions = renderScaleOptionsFor(custom);
    scaleController.setBounds(controllerOptions.min, controllerOptions.max);
    scaleController.setTargets(controllerOptions);
    scaleController.reset(lockedScale ?? custom.resolution.maxScale);
    applyResolution();
    syncCamera();
    await rig.prepareShaftShadow(renderer, renderCamera);
    build = createBuild(custom);
    await compileCurrent();
  };

  const rebuild = async (next: QualityTierName, fade: boolean): Promise<void> => {
    if (deviceLost) return;
    const fading = fade && canvas.isConnected;
    if (fading) {
      canvas.style.transition = `opacity ${FADE_MS}ms ease`;
      canvas.style.opacity = '0';
      await wait(FADE_MS);
    }
    try {
      tierName = next;
      await applyTier(QUALITY_TIERS[next]);
      for (let i = 0; i < 2; i++) {
        renderFrame(1 / 60);
        await nextAnimationFrame();
      }
      clock.resetTimestamp();
    } finally {
      // never leave the canvas faded out, even if the rebuild failed
      if (fading) canvas.style.opacity = '1';
    }
  };

  /** serialises tier changes; a failed change must not block the next one */
  const queueTierChange = (task: () => Promise<void>): Promise<void> => {
    tierChange = tierChange.catch(() => undefined).then(task);
    return tierChange;
  };

  const compileCurrent = async (): Promise<void> => {
    syncCamera();
    for (const p of build.passes) await p.compileAsync(renderer);
    await renderer.compileAsync(scene, renderCamera);
  };

  const burst = async (frames: number): Promise<{ msPerFrame: number; cpuMsPerFrame: number }> => {
    await waitForGpu(renderer);
    const start = performance.now();
    let cpu = 0;
    for (let i = 0; i < frames; i++) {
      const t = performance.now();
      renderFrame(1 / 60);
      cpu += performance.now() - t;
    }
    await waitForGpu(renderer);
    const total = performance.now() - start;
    return { msPerFrame: total / frames, cpuMsPerFrame: cpu / frames };
  };

  /**
   * The automatic choice measures throughput: a few short bursts of frames rendered back to back,
   * each timed until the GPU has finished. Other work on the machine (a busy tab, shaders still
   * compiling) can only make a burst slower, so the fastest one is the honest measurement.
   */
  const runBenchmark = async (): Promise<number[]> => {
    const samples: number[] = [];
    for (let i = 0; i < BENCHMARK_BURSTS && !deviceLost; i++) {
      samples.push((await burst(BENCHMARK_BURST_FRAMES)).msPerFrame);
      await nextAnimationFrame();
    }
    return samples;
  };

  /** an automatic tier that cannot hold 30 fps at its lowest render scale steps down by itself */
  let stepDownQueued = false;
  const stepDownIfStruggling = (): void => {
    if (!autoTier || stepDownQueued || lockedScale !== null || !scaleController.struggling) return;
    const lower = lowerTier(tierName);
    if (lower === null) return;
    stepDownQueued = true;
    console.info(`[render] ${tierName} cannot hold 30 fps here: stepping down to ${lower}`);
    void queueTierChange(async () => {
      await rebuild(lower, true);
      storeTier(lower);
    }).finally(() => {
      stepDownQueued = false;
    });
  };

  const context: StradaRenderContext = {
    get backend() {
      return backend;
    },
    get scene() {
      return scene;
    },
    get canvas() {
      return canvas;
    },
    get tier() {
      return tierName;
    },
    setTier(next: QualityTierName): Promise<void> {
      return queueTierChange(async () => {
        // the player's own choice: it is kept, and never stepped down behind their back
        autoTier = false;
        storeTier(next, undefined, 'user');
        if (next === tierName) return;
        await rebuild(next, true);
      });
    },
    setCamera(camera: PerspectiveCamera): void {
      sourceCamera = camera;
    },
    setFocus(position: Vec3): void {
      focus.set(position.x, position.y, position.z);
      hasFocus = true;
      rig.setFocus(position);
    },
    render(dtSeconds: number): void {
      if (deviceLost) return;
      const now = performance.now();
      const frameMs = clock.tick(now);
      renderFrame(dtSeconds);
      if (lockedScale === null && !Number.isNaN(frameMs) && scaleController.update(frameMs, gpuSampler.ms, now)) applyResolution();
      stepDownIfStruggling();
    },
    async precompile(): Promise<void> {
      await Promise.all([environment.ready, domeImage]);
      await rig.prepareShaftShadow(renderer, renderCamera);
      await compileCurrent();
      // a few frames compile the post-processing quads and the shadow-pass material variants
      for (let i = 0; i < WARMUP_FRAMES; i++) {
        renderFrame(1 / 60);
        await nextAnimationFrame();
      }
      if (autoTier && !deviceLost) {
        const samples = await runBenchmark();
        const chosen = chooseTier(samples, { benchmarkTier: tierName, source: 'burst' });
        console.info(`[render] auto tier: ${chosen} (bursts at ${tierName}: ${samples.map((ms) => ms.toFixed(1)).join(', ')} ms per frame)`);
        if (chosen !== tierName) await queueTierChange(() => rebuild(chosen, false));
      }
      clock.resetTimestamp();
      scaleController.reset();
      build.resetHistory();
    },
    stats() {
      return { gpuMs: gpuSampler.ms, drawCalls: lastDrawCalls, triangles: lastTriangles, renderScale: currentScale() };
    },
    onDeviceLost(cb: (reason: string) => void): void {
      lostCallbacks.push(cb);
      if (deviceLost) cb(lostReason);
    },
    resize(width: number, height: number, pixelRatio: number): void {
      cssWidth = Math.max(1, Math.floor(width));
      cssHeight = Math.max(1, Math.floor(height));
      devicePixelRatio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
      applyResolution();
    },
    resetHistory(): void {
      build.resetHistory();
      rig.refreshShadows();
    },
    attachVehicle(vehicle: VehicleLink | null): void {
      vehicleAttached = vehicle !== null;
      if (vehicle === null) vehicleSearchFrames = 0;
      rig.setVehicle(vehicle);
    },
    setHeadlights(on: boolean): void {
      rig.setHeadlights(on);
    },
    get headlights() {
      return rig.headlightsAreOn;
    },
    createLamps(lamps: readonly LampSpec[]): LampField {
      const field = createLampField(lamps, { fog: fogRig.uniforms });
      lampFields.add(field);
      scene.add(field.mesh);
      return field;
    },
    removeLamps(field: LampField): void {
      if (!lampFields.delete(field)) return;
      scene.remove(field.mesh);
      field.dispose();
    },
    setSkyVisibility(visibility: number): void {
      skyVisibility = Math.min(1, Math.max(0, Number.isFinite(visibility) ? visibility : 1));
      scene.environmentIntensity = skyVisibility;
      RENDER_HINTS.skyLight.value = Math.max(0, sceneData.environment.intensity) * skyVisibility;
    },
    setInteriorView(inside: boolean | null): void {
      interiorOverride = inside;
    },
    setShelter(enclosed: number): void {
      rain?.setOpen(1 - (Number.isFinite(enclosed) ? Math.min(1, Math.max(0, enclosed)) : 0));
    },
    get interiorView() {
      return interior;
    },
    diagnostics: {
      renderer,
      backendInfo: info,
      get shaftMode() {
        return build.shaftMode;
      },
      get environmentSource() {
        return environment.source;
      },
      shaftUniforms,
      gradeUniforms,
      rig,
      fog: fogRig,
      dome,
      contact,
      rearView,
      rain,
      get build() {
        return build;
      },
      renderCamera,
      get settings() {
        return tier;
      },
      simulateDeviceLoss(): void {
        renderer.onDeviceLost({ api: backend === 'WebGPU' ? 'WebGPU' : 'WebGL', message: 'simulated', reason: 'simulated', originalEvent: null });
      },
      lockRenderScale(scale: number | null): void {
        lockedScale = scale === null ? null : Math.min(1, Math.max(0.25, scale));
        scaleController.reset(lockedScale ?? tier.resolution.maxScale);
        applyResolution();
      },
      setGpuTiming(enabled: boolean): void {
        gpuTiming = enabled;
      },
      async rebuildWith(overrides: Partial<QualityTier>): Promise<void> {
        await applyTier({ ...QUALITY_TIERS[tierName], ...overrides });
        renderFrame(1 / 60);
      },
      async setToneCurve(next: ToneCurve): Promise<void> {
        curve = next;
        await applyTier(tier);
        renderFrame(1 / 60);
      },
      benchmark: burst,
    },
  };
  return context;
}
