/**
 * Look-harness test hooks: `window.__stradaTest.look` in dev and e2e builds only.
 *
 * src/main.ts creates them behind its DIAGNOSTICS_ENABLED gate, so a production bundle drops this
 * whole module (tests/e2e/production.spec.ts checks that). dev/look/capture.mjs drives them from
 * Playwright to frame views and take measurements; they also work from the browser console:
 *
 *   const look = __stradaTest.look;
 *   look.placeCar(425);                      // at rest in the right-hand lane, facing along the road
 *   look.setSimulationPaused(true);          // physics holds, rendering continues
 *   look.setFreeCamera({ position: { x: 0, y: 3, z: 0 }, yawDeg: 90, pitchDeg: 10, fovDeg: 60 });
 *   await look.frameStats();                 // draw calls and triangles per render pass
 *   await look.burst(60, 1);                 // ms per frame at render scale 1.0
 *   look.setFreeCamera(null);                // back to the camera director
 *
 * The hooks only use the shared contracts (src/app/types.ts) plus, when present, the render
 * context's `diagnostics` (lockRenderScale, benchmark, renderer). Everything optional is
 * feature-detected, so the harness keeps working while the render lane changes.
 */
import { PerspectiveCamera, Vector3 } from 'three/webgpu';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../src/app/types';
import type {
  Autopilot,
  CameraDirector,
  CameraMode,
  CarHandle,
  PhysicsContext,
  QualityTierName,
  RenderBackend,
  RenderContext,
  RoadPath,
  RoadSample,
  SceneData,
  Vec3,
} from '../../src/app/types';
import { QUALITY_TIERS } from '../../src/config/quality';
import { PHOTO_VIEW } from '../../src/config/scene-autumn';
import { aggregatePasses, directionFromYawPitch, type FreeCameraPose, type PassSample, type PassTotals, type RoadPoint } from './lib';

// ---------------------------------------------------------------------------------------------
// What main.ts hands over
// ---------------------------------------------------------------------------------------------

/** A roadside anchor as the camera director lists it (camera/anchors.ts). */
interface AnchorLike {
  readonly index: number;
  readonly kind: string;
  readonly station: number;
  readonly side: number;
  readonly height: number;
  readonly visibleBefore: number;
  readonly visibleAfter: number;
  readonly position: Readonly<Vec3>;
}

export interface LookHost {
  /** the render context; its optional `diagnostics` gives the burst benchmark and per-pass counters */
  readonly render: RenderContext & { readonly diagnostics?: object };
  readonly physics: PhysicsContext;
  readonly road: RoadPath;
  readonly car: CarHandle;
  readonly cameras: CameraDirector & { readonly camera: PerspectiveCamera; readonly anchors?: readonly AnchorLike[] };
  readonly autopilot: Autopilot;
  readonly scene: SceneData;
  /** terrain height under a world point, metres */
  heightAt(x: number, z: number): number;
  /** main.ts bookkeeping after the car was moved: road tracker, recovery monitor, camera snap */
  carTeleported(distance: number): void;
  /** resolves when the streamed (2k) assets requested so far are in */
  streamingDone?(): Promise<void>;
  /** world-lane statistics (trees drawn per LOD and so on), recorded as they come */
  worldStats?(): unknown;
}

// ---------------------------------------------------------------------------------------------
// What the hooks return
// ---------------------------------------------------------------------------------------------

export interface LookInfo {
  readonly backend: RenderBackend;
  readonly tier: QualityTierName;
  /** the tier's pixel-ratio cap and dynamic render-scale bounds (config/quality.ts) */
  readonly resolution: { readonly maxPixelRatio: number; readonly minScale: number; readonly maxScale: number };
  readonly road: { readonly length: number; readonly closed: boolean; readonly halfWidth: number };
  readonly sun: { readonly azimuthDeg: number; readonly elevationDeg: number };
  /** the tripod framing of the reference photograph (config/scene-autumn.ts) */
  readonly photoView: { readonly distance: number; readonly lateral: number; readonly height: number; readonly yawOffsetDeg: number; readonly pitchDeg: number; readonly fovDeg: number };
  /** drawing-buffer and CSS size of the game canvas */
  readonly canvas: { readonly width: number; readonly height: number; readonly cssWidth: number; readonly cssHeight: number; readonly devicePixelRatio: number };
  /** which optional parts of the render context this build offers */
  readonly capabilities: { readonly resetHistory: boolean; readonly lockRenderScale: boolean; readonly burst: boolean; readonly passStats: boolean };
  readonly state: { readonly simulationPaused: boolean; readonly freeCamera: boolean; readonly lockedScale: number | null };
}

export interface PlacedCar {
  /** where the car ended up, from RoadPath.closest() */
  readonly distance: number;
  readonly lateral: number;
  readonly position: Vec3;
  readonly speedMps: number;
}

export interface ScreenPoint {
  /** 0 = left edge, 1 = right edge */
  readonly x: number;
  /** 0 = top edge, 1 = bottom edge */
  readonly y: number;
  /** metres from the camera */
  readonly distance: number;
  /** in front of the camera and inside the frame */
  readonly inFrame: boolean;
}

export interface BurstResult {
  readonly frames: number;
  /** the render scale the burst ran at */
  readonly renderScale: number;
  /** wall-clock ms per frame including the wait for the GPU (throughput, not vsync-paced) */
  readonly msPerFrame: number;
  /** CPU ms per frame spent submitting */
  readonly cpuMsPerFrame: number;
  /** drawing-buffer size during the burst, device pixels */
  readonly bufferWidth: number;
  readonly bufferHeight: number;
}

export interface LookFrameStats {
  /** three's frame id of the measured frame (null when per-pass counters are unavailable) */
  readonly frame: number | null;
  /** all passes of the frame together */
  readonly drawCalls: number;
  readonly triangles: number;
  /** render calls in the frame: scene passes, shadow maps and full-screen quads */
  readonly renderCalls: number | null;
  /**
   * Per pass, in render order; null when the renderer cannot report it. Labels:
   * `scene:<targets>` a pass through the game camera (`scene:output+velocity` is the normal and
   * velocity prepass, `scene:output` the lit scene pass), `shadow:cascadeN` a sun cascade,
   * `shadow:<light name>` any other shadow map (the sun-shaft map), `post` every full-screen quad.
   */
  readonly passes: PassTotals[] | null;
  readonly gpuMs: number | null;
  readonly renderScale: number;
  readonly bufferWidth: number;
  readonly bufferHeight: number;
  /** renderer.info.memory: counts and bytes of geometries, textures, programs and so on */
  readonly memory: Record<string, number> | null;
}

export interface LookHooks {
  /** facts the capture script needs to frame its views */
  info(): LookInfo;
  /** the road frame and ground height at a distance and lateral offset (positive = right) */
  roadPoint(distance: number, lateral?: number | null): RoadPoint;
  /** tripod anchors of the roadside camera director */
  roadsideAnchors(): AnchorLike[];
  /**
   * Puts the car at a road distance and lateral offset (default: the right-hand lane centre),
   * at rest, facing along the road, settled on its suspension.
   */
  placeCar(distance: number, lateral?: number | null): PlacedCar;
  /**
   * Engages or releases the autopilot and returns whether it is engaged afterwards (the autopilot
   * may refuse while the car is in the air or overturned).
   */
  setAutopilot(engaged: boolean): boolean;
  setCameraMode(mode: CameraMode): void;
  /** true: the physics holds while rendering continues, so a view can settle */
  setSimulationPaused(paused: boolean): void;
  /** a free camera that overrides the camera director until cleared with null */
  setFreeCamera(pose: FreeCameraPose | null): void;
  /** position and vertical FOV the renderer used for the last frame (null when unavailable) */
  renderCamera(): { position: Vec3; fovDeg: number; aspect: number } | null;
  /** where a world point landed in the last frame (null when the render camera is unavailable) */
  project(point: Vec3): ScreenPoint | null;
  /** where the car body (half a metre above the chassis origin) landed in the last frame */
  carOnScreen(): ScreenPoint | null;
  /** pins the render scale (null = dynamic again); false when the render context cannot */
  lockRenderScale(scale: number | null): boolean;
  /**
   * Renders `frames` frames back to back with the render scale locked to `renderScale` (null =
   * whatever is current) and returns the ms per frame. The game loop holds meanwhile. Null when
   * the render context has no burst benchmark.
   */
  burst(frames?: number, renderScale?: number | null): Promise<BurstResult | null>;
  /** counters of the next frame that is rendered completely after this call */
  frameStats(): Promise<LookFrameStats>;
  /** resolves true once the streamed (2k) assets are in, false when the host cannot tell */
  streamingDone(): Promise<boolean>;
  /** world-lane statistics, or null */
  worldStats(): unknown;

  // --- read by the frame loop in src/main.ts --------------------------------------------------
  /** the physics must not advance this frame */
  readonly simulationPaused: boolean;
  /** the game loop must skip this frame (a burst benchmark is rendering) */
  readonly holding: boolean;
  /** the free camera while it is active, else null */
  readonly camera: PerspectiveCamera | null;
  /** where the shadow and shaft volumes should centre while the free camera is active, else null */
  readonly focus: Vec3 | null;
}

// ---------------------------------------------------------------------------------------------
// Render context extras (all optional)
// ---------------------------------------------------------------------------------------------

interface RendererInfoLike {
  frame: number;
  render: { drawCalls: number; triangles: number };
  memory?: Record<string, unknown>;
  beginRender?: (scene: unknown, camera: unknown, renderTarget: unknown, ...rest: unknown[]) => void;
  finishRender?: () => void;
}

interface RenderDiagnosticsLike {
  renderer?: { info?: RendererInfoLike };
  renderCamera?: PerspectiveCamera;
  lockRenderScale?: (scale: number | null) => void;
  benchmark?: (frames: number) => Promise<{ msPerFrame: number; cpuMsPerFrame: number }>;
}

/** fixed steps run by placeCar() so the car sits on its suspension (one second) */
const SETTLE_STEPS = 120;
const BURST_WARMUP_FRAMES = 10;
const FRAME_STATS_TIMEOUT_MS = 20_000;

function finite(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`look: ${what} must be a finite number`);
  return value;
}

function vec(value: unknown, what: string): Vec3 {
  const v = value as Partial<Vec3> | null | undefined;
  if (v === null || v === undefined) throw new Error(`look: ${what} is missing`);
  return { x: finite(v.x, `${what}.x`), y: finite(v.y, `${what}.y`), z: finite(v.z, `${what}.z`) };
}

/** Unit vector to the right of travel, built as car/vehicle.ts lanePose() builds it (tangent × up). */
function rightOf(s: RoadSample): Vec3 {
  const x = s.tangent.y * s.up.z - s.tangent.z * s.up.y;
  const y = s.tangent.z * s.up.x - s.tangent.x * s.up.z;
  const z = s.tangent.x * s.up.y - s.tangent.y * s.up.x;
  const length = Math.hypot(x, y, z) || 1;
  return { x: x / length, y: y / length, z: z / length };
}

// ---------------------------------------------------------------------------------------------
// Per-pass counters
// ---------------------------------------------------------------------------------------------

interface OpenCall {
  readonly label: string;
  readonly kind: string;
  readonly width: number;
  readonly height: number;
  readonly order: number;
  readonly draw0: number;
  readonly tri0: number;
  childDraw: number;
  childTri: number;
}

interface FrameRecord {
  readonly frame: number;
  readonly samples: (PassSample & { order: number })[];
  /** shadow cameras without a named light, numbered in order of appearance (the sun cascades) */
  readonly cascades: Map<object, number>;
  calls: number;
}

interface PassRecorder {
  /** calls back once per completed frame; returns an unsubscribe */
  onFrame(cb: (frame: FrameRecord) => void): () => void;
}

interface Describable {
  isQuadMesh?: boolean;
  isPerspectiveCamera?: boolean;
  isOrthographicCamera?: boolean;
  type?: string;
  name?: string;
}

interface TargetLike {
  width?: number;
  height?: number;
  textures?: readonly { name?: string }[];
}

interface TraversableScene {
  traverse?: (cb: (object: unknown) => void) => void;
}

/**
 * Wraps the renderer's Info.beginRender / finishRender (three r188 calls them around every render
 * call) and attributes the draw calls and triangles counted in between to that call alone.
 */
function installPassRecorder(info: RendererInfoLike, worldScene: unknown, mainCamera: unknown, canvas: HTMLCanvasElement): PassRecorder | null {
  const begin = info.beginRender;
  const finish = info.finishRender;
  if (typeof begin !== 'function' || typeof finish !== 'function') return null;

  const stack: OpenCall[] = [];
  const listeners = new Set<(frame: FrameRecord) => void>();
  const lightNames = new WeakMap<object, string | null>();
  let current: FrameRecord | null = null;

  const shadowLightName = (camera: object): string | null => {
    const known = lightNames.get(camera);
    if (known !== undefined) return known;
    let name: string | null = null;
    (worldScene as TraversableScene).traverse?.((object) => {
      const light = object as { isLight?: boolean; name?: string; shadow?: { camera?: unknown } };
      if (name === null && light.isLight === true && light.shadow?.camera === camera) name = light.name !== undefined && light.name !== '' ? light.name : 'light';
    });
    lightNames.set(camera, name);
    return name;
  };

  const describe = (scene: unknown, camera: unknown, target: unknown, frame: FrameRecord): { label: string; kind: string; width: number; height: number } => {
    const s = (scene ?? {}) as Describable;
    const c = (camera ?? {}) as Describable;
    const t = target as TargetLike | null | undefined;
    const width = t?.width ?? canvas.width;
    const height = t?.height ?? canvas.height;
    if (s.isQuadMesh === true) return { label: 'post', kind: 'post', width, height };
    if (camera === mainCamera) {
      const names = (t?.textures ?? []).map((texture) => texture.name ?? '').filter((name) => name !== '');
      return { label: `scene:${t === null || t === undefined ? 'canvas' : names.length > 0 ? names.join('+') : 'target'}`, kind: 'scene', width, height };
    }
    if (c.isOrthographicCamera === true && typeof camera === 'object' && camera !== null) {
      const light = shadowLightName(camera);
      if (light !== null) return { label: `shadow:${light}`, kind: 'shadow', width, height };
      let index = frame.cascades.get(camera);
      if (index === undefined) {
        index = frame.cascades.size;
        frame.cascades.set(camera, index);
      }
      return { label: `shadow:cascade${index}`, kind: 'shadow', width, height };
    }
    return { label: `other:${c.name !== undefined && c.name !== '' ? c.name : (c.type ?? 'camera')}`, kind: 'other', width, height };
  };

  const closeFrame = (): void => {
    const done = current;
    current = null;
    if (done === null) return;
    done.samples.sort((a, b) => a.order - b.order);
    for (const listener of [...listeners]) listener(done);
  };

  info.beginRender = function (this: unknown, scene: unknown, camera: unknown, renderTarget: unknown, ...rest: unknown[]): void {
    if (current === null || current.frame !== info.frame) {
      // The frame id only advances between frames (renderer.updateFrame), never inside a render
      // call, so anything still open here was left behind by a render that threw: drop it.
      stack.length = 0;
      closeFrame();
      current = { frame: info.frame, samples: [], cascades: new Map(), calls: 0 };
    }
    if (current !== null) {
      const d = describe(scene, camera, renderTarget, current);
      stack.push({ ...d, order: current.calls, draw0: info.render.drawCalls, tri0: info.render.triangles, childDraw: 0, childTri: 0 });
      current.calls += 1;
    }
    begin.call(this, scene, camera, renderTarget, ...rest);
  };

  info.finishRender = function (this: unknown): void {
    const open = stack.pop();
    if (open !== undefined && current !== null) {
      const draw = info.render.drawCalls - open.draw0;
      const tri = info.render.triangles - open.tri0;
      current.samples.push({ label: open.label, kind: open.kind, width: open.width, height: open.height, order: open.order, drawCalls: draw - open.childDraw, triangles: tri - open.childTri });
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.childDraw += draw;
        parent.childTri += tri;
      }
    }
    finish.call(this);
  };

  return {
    onFrame(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The hooks
// ---------------------------------------------------------------------------------------------

export function createLookHooks(host: LookHost): LookHooks {
  const { render, physics, road, car, cameras, autopilot } = host;
  const diagnostics = (): RenderDiagnosticsLike => (render.diagnostics ?? {}) as RenderDiagnosticsLike;

  let simulationPaused = false;
  let holding = false;
  let lockedScale: number | null = null;
  let freeCamera: PerspectiveCamera | null = null;
  let freeActive = false;
  let focus: Vec3 | null = null;
  let recorder: PassRecorder | null | undefined;

  const passRecorder = (): PassRecorder | null => {
    if (recorder === undefined) {
      const d = diagnostics();
      const info = d.renderer?.info;
      recorder = info === undefined ? null : installPassRecorder(info, render.scene, d.renderCamera ?? null, render.canvas);
    }
    return recorder;
  };

  const memory = (): Record<string, number> | null => {
    const raw = diagnostics().renderer?.info?.memory;
    if (raw === undefined) return null;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw)) if (typeof value === 'number') out[key] = value;
    return out;
  };

  /** the car's rigid body: the dynamic body whose origin is the chassis origin */
  const carBody = (): { translation(): Vec3; setTranslation(t: Vec3, wake: boolean): void; setLinvel(v: Vec3, wake: boolean): void; setAngvel(v: Vec3, wake: boolean): void } | null => {
    const at = car.state().position;
    let best: ReturnType<typeof carBody> = null;
    let bestDistance = 0.05;
    physics.world.bodies.forEach((body) => {
      if (!body.isDynamic()) return;
      const t = body.translation();
      const d = Math.hypot(t.x - at.x, t.y - at.y, t.z - at.z);
      if (d < bestDistance) {
        bestDistance = d;
        best = body;
      }
    });
    return best;
  };

  const lock = (scale: number | null): boolean => {
    const d = diagnostics();
    if (typeof d.lockRenderScale !== 'function') return false;
    d.lockRenderScale(scale);
    return true;
  };

  const hooks: LookHooks = {
    info(): LookInfo {
      const tier = render.tier;
      const resolution = QUALITY_TIERS[tier].resolution;
      const d = diagnostics();
      const canvas = render.canvas;
      return {
        backend: render.backend,
        tier,
        resolution: { maxPixelRatio: resolution.maxPixelRatio, minScale: resolution.minScale, maxScale: resolution.maxScale },
        road: { length: road.length, closed: road.closed, halfWidth: road.sample(0).halfWidth },
        sun: { azimuthDeg: host.scene.sun.azimuthDeg, elevationDeg: host.scene.sun.elevationDeg },
        photoView: { ...PHOTO_VIEW },
        canvas: { width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight, devicePixelRatio: window.devicePixelRatio || 1 },
        capabilities: {
          resetHistory: typeof render.resetHistory === 'function',
          lockRenderScale: typeof d.lockRenderScale === 'function',
          burst: typeof d.benchmark === 'function',
          passStats: typeof d.renderer?.info?.beginRender === 'function' && typeof d.renderer.info.finishRender === 'function',
        },
        state: { simulationPaused, freeCamera: freeActive, lockedScale },
      };
    },

    roadPoint(distance: number, lateral?: number | null): RoadPoint {
      const s = road.sample(finite(distance, 'roadPoint distance'));
      const offset = lateral === undefined || lateral === null ? 0 : finite(lateral, 'roadPoint lateral');
      const r = rightOf(s);
      const position = { x: s.position.x + r.x * offset, y: s.position.y + r.y * offset, z: s.position.z + r.z * offset };
      return {
        distance: s.distance,
        lateral: offset,
        position,
        tangent: { x: s.tangent.x, y: s.tangent.y, z: s.tangent.z },
        right: r,
        up: { x: s.up.x, y: s.up.y, z: s.up.z },
        groundY: host.heightAt(position.x, position.z),
        halfWidth: s.halfWidth,
      };
    },

    roadsideAnchors(): AnchorLike[] {
      return (cameras.anchors ?? []).map((a) => ({
        index: a.index,
        kind: a.kind,
        station: a.station,
        side: a.side,
        height: a.height,
        visibleBefore: a.visibleBefore,
        visibleAfter: a.visibleAfter,
        position: { x: a.position.x, y: a.position.y, z: a.position.z },
      }));
    },

    placeCar(distance: number, lateral?: number | null): PlacedCar {
      const d = finite(distance, 'placeCar distance');
      car.resetTo(d); // right-hand lane centre, at rest, facing along the road
      const sample = road.sample(d);
      const lane = sample.halfWidth / 2;
      const offset = lateral === undefined || lateral === null ? lane : finite(lateral, 'placeCar lateral');
      const body = carBody();
      if (Math.abs(offset - lane) > 1e-4) {
        if (body === null) throw new Error('look.placeCar: the car body was not found, so a lateral offset cannot be applied');
        const r = rightOf(sample);
        const t = body.translation();
        const shift = offset - lane;
        const x = t.x + r.x * shift, z = t.z + r.z * shift;
        let y = t.y + r.y * shift;
        if (Math.abs(offset) > sample.halfWidth) {
          // off the pavement the ground need not carry on the road's cross slope (a lay-by, a
          // verge): keep the body as far above the ground as it stood above the road
          const clearance = t.y - host.heightAt(t.x, t.z);
          if (clearance > -0.5 && clearance < 2) y = host.heightAt(x, z) + clearance;
        }
        body.setTranslation({ x, y, z }, true);
      }
      // settle on the suspension with nobody at the controls, then take out what motion is left
      for (let i = 0; i < SETTLE_STEPS; i++) {
        car.step(NEUTRAL_CONTROLS, PHYSICS_DT);
        physics.step();
      }
      if (body !== null) {
        body.setLinvel({ x: 0, y: 0, z: 0 }, true);
        body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      }
      car.syncVisual(1);
      host.carTeleported(sample.distance);
      const state = car.state();
      const fix = road.closest(state.position, sample.distance);
      return { distance: fix.distance, lateral: fix.lateral, position: { x: state.position.x, y: state.position.y, z: state.position.z }, speedMps: state.speedMps };
    },

    setAutopilot(engaged: boolean): boolean {
      autopilot.engaged = engaged === true;
      return autopilot.engaged;
    },

    setCameraMode(mode: CameraMode): void {
      cameras.setMode(mode);
    },

    setSimulationPaused(paused: boolean): void {
      simulationPaused = paused === true;
    },

    setFreeCamera(pose: FreeCameraPose | null): void {
      if (pose === null || pose === undefined) {
        if (freeActive) {
          freeActive = false;
          focus = null;
          render.setCamera(cameras.camera);
          render.resetHistory?.();
        }
        return;
      }
      const position = vec(pose.position, 'free camera position');
      const fov = pose.fovDeg === undefined ? 60 : finite(pose.fovDeg, 'free camera fovDeg');
      if (fov < 1 || fov > 170) throw new Error('look: free camera fovDeg must be between 1 and 170');
      const camera = (freeCamera ??= new PerspectiveCamera(60, 1, 0.1, 1500));
      camera.name = 'look-free-camera';
      camera.position.set(position.x, position.y, position.z);
      camera.up.set(0, 1, 0);
      if (pose.target !== undefined && pose.target !== null) {
        const target = vec(pose.target, 'free camera target');
        camera.lookAt(target.x, target.y, target.z);
      } else {
        const pitch = Math.min(89, Math.max(-89, pose.pitchDeg === undefined ? 0 : finite(pose.pitchDeg, 'free camera pitchDeg')));
        const direction = directionFromYawPitch(pose.yawDeg === undefined ? 0 : finite(pose.yawDeg, 'free camera yawDeg'), pitch);
        camera.lookAt(position.x + direction.x, position.y + direction.y, position.z + direction.z);
      }
      camera.fov = fov;
      camera.near = pose.near === undefined ? 0.1 : Math.max(0.01, finite(pose.near, 'free camera near'));
      camera.far = cameras.camera.far; // the director keeps one far plane so the shadow cascades stay valid
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      focus = pose.focus === undefined || pose.focus === null ? position : vec(pose.focus, 'free camera focus');
      freeActive = true;
      render.setCamera(camera);
      render.resetHistory?.(); // a cut: temporal history from the previous view must not ghost
    },

    renderCamera() {
      const camera = diagnostics().renderCamera;
      if (camera === undefined) return null;
      return { position: { x: camera.position.x, y: camera.position.y, z: camera.position.z }, fovDeg: camera.fov, aspect: camera.aspect };
    },

    project(point: Vec3): ScreenPoint | null {
      const camera = diagnostics().renderCamera;
      if (camera === undefined) return null;
      const p = vec(point, 'point');
      const world = new Vector3(p.x, p.y, p.z);
      const distance = world.distanceTo(camera.position);
      const ndc = world.project(camera);
      const x = ndc.x * 0.5 + 0.5;
      const y = 0.5 - ndc.y * 0.5;
      return { x, y, distance, inFrame: ndc.z > -1 && ndc.z < 1 && x >= 0 && x <= 1 && y >= 0 && y <= 1 };
    },

    carOnScreen(): ScreenPoint | null {
      const p = car.state().position;
      return hooks.project({ x: p.x, y: p.y + 0.5, z: p.z });
    },

    lockRenderScale(scale: number | null): boolean {
      const next = scale === null || scale === undefined ? null : finite(scale, 'render scale');
      if (!lock(next)) return false;
      lockedScale = next;
      return true;
    },

    async burst(frames = 60, renderScale: number | null = null): Promise<BurstResult | null> {
      const d = diagnostics();
      const benchmark = d.benchmark;
      if (typeof benchmark !== 'function') return null;
      const count = Math.max(1, Math.min(2000, Math.round(finite(frames, 'burst frames'))));
      const scale = renderScale === null || renderScale === undefined ? null : finite(renderScale, 'burst render scale');
      if (scale !== null && typeof d.lockRenderScale !== 'function') return null;
      holding = true; // the game loop stands still so only burst frames reach the GPU
      try {
        if (scale !== null) lock(scale);
        await benchmark.call(d, Math.min(BURST_WARMUP_FRAMES, count)); // reallocates the targets at the new scale
        const result = await benchmark.call(d, count);
        return {
          frames: count,
          renderScale: render.stats().renderScale,
          msPerFrame: result.msPerFrame,
          cpuMsPerFrame: result.cpuMsPerFrame,
          bufferWidth: render.canvas.width,
          bufferHeight: render.canvas.height,
        };
      } finally {
        if (scale !== null) lock(lockedScale);
        holding = false;
      }
    },

    frameStats(): Promise<LookFrameStats> {
      const totals = (): LookFrameStats => {
        const s = render.stats();
        return { frame: null, drawCalls: s.drawCalls, triangles: s.triangles, renderCalls: null, passes: null, gpuMs: s.gpuMs, renderScale: s.renderScale, bufferWidth: render.canvas.width, bufferHeight: render.canvas.height, memory: memory() };
      };
      const rec = passRecorder();
      if (rec === null) {
        // no per-pass counters in this build: the totals of the next frame
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(totals()))));
      }
      const info = diagnostics().renderer?.info;
      const askedAt = info?.frame ?? -1;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          off();
          reject(new Error('look.frameStats: no frame was rendered (is the game loop stopped?)'));
        }, FRAME_STATS_TIMEOUT_MS);
        const off = rec.onFrame((frame) => {
          if (frame.frame <= askedAt) return; // drawn, or partly drawn, before the request
          clearTimeout(timer);
          off();
          // render order, with the full-screen quads of the post chain as the last row
          const merged = aggregatePasses(frame.samples);
          const passes = [...merged.filter((p) => p.kind !== 'post'), ...merged.filter((p) => p.kind === 'post')];
          let drawCalls = 0;
          let triangles = 0;
          for (const p of passes) {
            drawCalls += p.drawCalls;
            triangles += p.triangles;
          }
          resolve({ ...totals(), frame: frame.frame, drawCalls, triangles: Math.round(triangles), renderCalls: frame.calls, passes });
        });
      });
    },

    async streamingDone(): Promise<boolean> {
      if (typeof host.streamingDone !== 'function') return false;
      await host.streamingDone();
      return true;
    },

    worldStats(): unknown {
      return typeof host.worldStats === 'function' ? host.worldStats() : null;
    },

    get simulationPaused() {
      return simulationPaused;
    },
    get holding() {
      return holding;
    },
    get camera() {
      return freeActive ? freeCamera : null;
    },
    get focus() {
      return freeActive ? focus : null;
    },
  };
  return hooks;
}
