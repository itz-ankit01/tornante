/**
 * World lane dev page: plain WebGPURenderer (WebGL2 with ?renderer=webgl2), a simple sun with
 * cascaded shadows, HDRI environment, sky and fog — enough to judge the world against
 * images.jpeg. Not the game's render pipeline (that is the render lane's).
 *
 * Query: ?view=photo|tpv|road|aerial|forest  ?renderer=webgl2  ?tier=low|medium|high|ultra
 *        ?d=<road distance>  ?shot (hide the HUD)  ?stream (start 2k streaming after load)
 */
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE_WEBGPU from 'three/webgpu';
import { ACESFilmicToneMapping, AgXToneMapping, Color, DirectionalLight, FogExp2, HemisphereLight, PerspectiveCamera, Scene, Vector3, WebGPURenderer } from 'three/webgpu';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import type { PhysicsContext, QualityTierName } from '../../src/app/types';
import { PHOTO_VIEW, SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { buildWorld, createAssetLoader, sunDirectionFromSceneData } from '../../src/world';

const params = new URLSearchParams(location.search);
const view = params.get('view') ?? 'photo';
const tier = (params.get('tier') ?? 'high') as QualityTierName;
const forceWebGL = params.get('renderer') === 'webgl2';
const hud = document.getElementById('hud')!;
if (params.has('shot')) document.body.classList.add('shot');

declare global {
  interface Window { __strada?: Record<string, unknown> }
}
const state: Record<string, unknown> = { ready: false, errors: [] as string[] };
window.__strada = state;
const fail = (e: unknown): void => { (state.errors as string[]).push(String(e instanceof Error ? e.stack ?? e.message : e)); hud.textContent = `error: ${String(e)}`; console.error(e); };
addEventListener('error', (e) => fail(e.error ?? e.message));
addEventListener('unhandledrejection', (e) => fail(e.reason));

async function main(): Promise<void> {
  const renderer = new WebGPURenderer({ antialias: params.get('aa') !== '0', powerPreference: 'high-performance', forceWebGL });
  await renderer.init();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = params.get('tone') === 'aces' ? ACESFilmicToneMapping : AgXToneMapping;
  renderer.toneMappingExposure = Number(params.get('exposure') ?? 1.0);
  renderer.shadowMap.enabled = true;
  document.body.appendChild(renderer.domElement);
  const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';
  state.backend = backend;

  const scene = new Scene();
  const sd = SCENE_AUTUMN;
  const sunDir = sunDirectionFromSceneData(sd);

  // sky (visible background) and fog
  const sky = new SkyMesh();
  sky.scale.setScalar(4500);
  sky.rayleigh.value = sd.sky.rayleigh;
  sky.mieCoefficient.value = sd.sky.mieCoefficient * (sd.sky.turbidity / 2);
  sky.mieDirectionalG.value = sd.sky.mieDirectionalG;
  sky.sunPosition.value.copy(sunDir);
  (sky as unknown as { cloudCoverage?: { value: number } }).cloudCoverage!.value = 0;
  scene.add(sky);
  scene.fog = new FogExp2(new Color(sd.fog.color), sd.fog.density);

  // physics
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const physics: PhysicsContext = { RAPIER, world, step: () => world.step() };

  // assets + environment
  const assets = createAssetLoader('/assets/manifest.json');
  assets.onProgress((l, t) => { hud.textContent = `loading ${(l / 1048576).toFixed(1)} / ${(t / 1048576).toFixed(1)} MB`; });
  const hdr = await assets.hdr(sd.environment.hdri);
  scene.environment = hdr;
  scene.environmentIntensity = sd.environment.intensity;

  // sun with cascaded shadows
  const sun = new DirectionalLight(new Color(sd.sun.color), Number(params.get('sun') ?? 3.2));
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.6;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 800;
  const useCsm = params.get('csm') === '1'; // r188 CSMShadowNode currently fails to build its TSL in Chrome (see report)
  const csm = useCsm ? new CSMShadowNode(sun, { cascades: 4, maxFar: 260, mode: 'practical', lightMargin: 120 }) : null;
  if (csm) sun.shadow.shadowNode = csm;
  else {
    const c = sun.shadow.camera;
    c.left = -80; c.right = 80; c.top = 80; c.bottom = -80;
    sun.shadow.mapSize.set(2048, 2048);
  }
  scene.add(sun, sun.target);
  const hemi = new HemisphereLight(new Color('#cfe0a8'), new Color('#4a3a22'), 0.35);
  scene.add(hemi);

  const t0 = performance.now();
  const strada = await buildWorld({ scene, physics, sceneData: sd, assets, tier });
  state.buildMs = Math.round(performance.now() - t0);
  // perf bisection: ?hide=forest,groundcover,terrain,road,signs  ?noshadow
  const hidden = (params.get('hide') ?? '').split(',').filter(Boolean);
  const applyHide = (): void => strada.root.traverse((o) => { if (hidden.some((h) => o.name === `world/${h}` || o.name.startsWith(h))) o.visible = false; });
  applyHide();
  state.applyHide = applyHide;
  if (params.has('noshadow')) sun.castShadow = false;
  // camera presets
  const camera = new PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 3000);
  const road = strada.road;
  const place = (): void => {
    const d = Number(params.get('d') ?? NaN);
    if (view === 'photo') {
      const pv = { ...PHOTO_VIEW, ...(params.has('yaw') ? { yawOffsetDeg: Number(params.get('yaw')) } : {}), ...(params.has('lat') ? { lateral: Number(params.get('lat')) } : {}), ...(params.has('pitch') ? { pitchDeg: Number(params.get('pitch')) } : {}) };
      const s = road.sample(Number.isFinite(d) ? d : pv.distance);
      const pos = new Vector3(s.position.x + s.right.x * pv.lateral, 0, s.position.z + s.right.z * pv.lateral);
      pos.y = strada.heightAt(pos.x, pos.z) + pv.height;
      camera.position.copy(pos);
      camera.fov = pv.fovDeg;
      const yaw = Math.atan2(s.tangent.x, s.tangent.z) + (pv.yawOffsetDeg * Math.PI) / 180;
      const pitch = (pv.pitchDeg * Math.PI) / 180;
      camera.lookAt(pos.clone().add(new Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))));
    } else if (view === 'aerial') {
      const s = road.sample(Number.isFinite(d) ? d : 300);
      camera.position.set(s.position.x - 60, s.position.y + 55, s.position.z + 70);
      camera.fov = 45;
      camera.lookAt(s.position.x, s.position.y, s.position.z);
    } else if (view === 'forest') {
      const s = road.sample(Number.isFinite(d) ? d : 400);
      const pos = new Vector3(s.position.x + s.right.x * 28, 0, s.position.z + s.right.z * 28);
      pos.y = strada.heightAt(pos.x, pos.z) + 1.7;
      camera.position.copy(pos);
      camera.fov = 60;
      camera.lookAt(pos.x + s.tangent.x * 20, pos.y + 6, pos.z + s.tangent.z * 20);
    } else {
      // tpv: chase position behind an imaginary car in the right lane; road: driver eye
      const base = Number.isFinite(d) ? d : sd.road.spawnDistance;
      const lane = road.halfWidth * 0.5;
      const back = view === 'tpv' ? 7.5 : 0;
      const hgt = view === 'tpv' ? 2.5 : 1.15;
      const s = road.sample(base - back);
      const ahead = road.sample(base + (view === 'tpv' ? 9 : 30));
      camera.position.set(s.position.x + s.right.x * lane, s.position.y + hgt, s.position.z + s.right.z * lane);
      camera.fov = view === 'tpv' ? 60 : 70;
      camera.lookAt(ahead.position.x + ahead.right.x * lane, ahead.position.y + (view === 'tpv' ? 1.0 : 1.1), ahead.position.z + ahead.right.z * lane);
    }
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  };
  place();
  addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });
  if (csm) {
    csm.camera = camera;
    (csm as unknown as { updateFrustums?: () => void }).updateFrustums?.();
  }

  // keep the sun's light direction from SceneData, following the camera
  const placeSun = (): void => {
    sun.position.copy(camera.position).addScaledVector(sunDir, 400);
    sun.target.position.copy(camera.position);
    sun.target.updateMatrixWorld();
  };

  // GPU time per frame via r188 GPUTimer (timestamp-query); null when unavailable
  type Timer = { begin(): void; end(): Promise<{ delta: number } | null> };
  const TimerCtor = (THREE_WEBGPU as unknown as { GPUTimer?: new (r: WebGPURenderer) => Timer }).GPUTimer;
  const timer = TimerCtor ? new TimerCtor(renderer) : null;
  let gpuAcc = 0, gpuN = 0;
  state.gpuMs = null;
  let frames = 0;
  let last = performance.now();
  let fpsAcc = 0, fpsN = 0;
  // ?drive=<m/s>: move a TPV-style camera along the right lane (perf and streaming checks)
  const driveSpeed = Number(params.get('drive') ?? 0);
  let driveDist = Number(params.get('d') ?? sd.road.spawnDistance);
  const lane = road.halfWidth * 0.5;
  const drive = (dt: number): void => {
    driveDist += driveSpeed * dt;
    const s = road.sample(driveDist - 7.5), a = road.sample(driveDist + 9);
    camera.position.set(s.position.x + s.right.x * lane, s.position.y + 2.5, s.position.z + s.right.z * lane);
    camera.lookAt(a.position.x + a.right.x * lane, a.position.y + 1, a.position.z + a.right.z * lane);
    camera.updateMatrixWorld();
  };
  let updAcc = 0, updN = 0;
  const loop = (): void => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (driveSpeed > 0) drive(dt);
    placeSun();
    const tu = performance.now();
    strada.update(dt, camera.position);
    if (params.has('forceupd')) strada.forest.update(camera.position, true);
    if (frames > 30) { updAcc += performance.now() - tu; updN++; state.worldUpdateMs = updAcc / updN; }
    if (hidden.length) applyHide();
    const timing = timer && frames > 10 && frames % 2 === 0;
    if (timing) timer.begin();
    const tr = performance.now();
    renderer.render(scene, camera);
    state.renderCpuMs = performance.now() - tr;
    if (timing) void timer.end().then((r) => { if (r && r.delta > 0) { gpuAcc += r.delta; gpuN++; state.gpuMs = gpuAcc / gpuN; } });
    frames++;
    if (frames > 5) { fpsAcc += dt; fpsN++; }
    const info = renderer.info.render as unknown as { drawCalls: number; triangles: number; calls?: number };
    const st = strada.stats();
    state.frames = frames;
    state.render = { drawCalls: info.drawCalls ?? info.calls, triangles: info.triangles };
    state.world = st;
    state.frameMs = fpsN ? (fpsAcc / fpsN) * 1000 : 0;
    if (frames % 15 === 0) {
      hud.textContent = `${backend} · ${tier} · ${view}\n` +
        `draw ${info.drawCalls ?? info.calls}  tris ${(info.triangles / 1e6).toFixed(2)}M\n` +
        `trees ${st.trees}  lod0 ${st.forest.drawn.lod0}  lod1 ${st.forest.drawn.lod1}  imp ${st.forest.drawn.impostor}\n` +
        `frame ${(state.frameMs as number).toFixed(1)} ms  gpu ${state.gpuMs === null ? 'n/a' : (state.gpuMs as number).toFixed(2)} ms  build ${state.buildMs} ms`;
    }
    if (frames === 30) {
      state.ready = true;
      if (params.has('stream')) assets.startStreaming();
    }
  };
  renderer.setAnimationLoop(loop);
  state.camera = () => ({ position: camera.position.toArray(), fov: camera.fov });
  state.streamingDone = () => assets.streamingDone();
  state.textureWidth = async (id: string) => ((await assets.texture(id)).image as { width: number }).width;
  state.received = () => assets.receivedBytes;
}

main().catch(fail);
