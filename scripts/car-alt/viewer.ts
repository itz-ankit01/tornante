/**
 * In-engine check of the ALTERNATIVE car (not shipped): loads public/assets/car/alt/strada-car-alt.glb through
 * the game's own createCar() (node materials swapped in by name, wheels driven by the vehicle), on the car
 * lane's synthetic loop road. Mirrors dev/car/main.ts; nothing in src/ is changed.
 *
 *   npx vite --port 5177 --strictPort   ->   http://localhost:5177/scripts/car-alt/viewer.html
 *   ?view=front34|side|rear34|fpv|chase|wheel   ?drive=1   ?renderer=webgl2   ?env=outdoor   ?glb=<url>
 */
import RAPIER from '@dimforge/rapier3d-compat';
import {
  AgXToneMapping,
  Color,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MAX_FRAME_DT, MAX_SUBSTEPS, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../src/app/types';
import { createAutopilot, createCar } from '../../src/car';
import { createFlatPhysics, createLoopRoad } from '../../dev/car/fixtures';

declare global {
  interface Window {
    __carReady?: boolean;
    __carInfo?: Record<string, unknown>;
  }
}

const params = new URLSearchParams(location.search);
const view = params.get('view') ?? 'front34';
const drive = params.get('drive') === '1';
const forceWebGL = params.get('renderer') === 'webgl2';
const outdoor = params.get('env') === 'outdoor';
const glb = params.get('glb') ?? '/assets/car/alt/strada-car-alt.glb';
const hud = document.getElementById('hud') as HTMLDivElement;

async function main(): Promise<void> {
  await RAPIER.init();
  const renderer = new WebGPURenderer({ antialias: true, forceWebGL, powerPreference: 'high-performance' });
  await renderer.init();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = outdoor ? 1.0 : 1.15;
  renderer.shadowMap.enabled = true;
  document.body.appendChild(renderer.domElement);
  const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';

  const scene = new Scene();
  scene.background = new Color(outdoor ? 0x9fb4c8 : 0x0c0d10);
  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.035).texture;
  scene.environmentIntensity = outdoor ? 0.7 : 0.85;

  const ground = new Mesh(new PlaneGeometry(1200, 1200), new MeshStandardNodeMaterial({ color: outdoor ? 0x4a4a3a : 0x17181a, roughness: 0.7 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const sun = new DirectionalLight(0xfff0dc, outdoor ? 4.0 : 2.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -6;
  sun.shadow.camera.right = 6;
  sun.shadow.camera.top = 6;
  sun.shadow.camera.bottom = -6;
  sun.shadow.camera.near = 0.5;
  sun.shadow.camera.far = 40;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  scene.add(sun, sun.target);
  scene.add(new HemisphereLight(0xcfdcff, 0x2a2620, outdoor ? 0.6 : 0.25));

  const physics = createFlatPhysics(RAPIER);
  const road = createLoopRoad();
  const car = await createCar({ scene, physics, road, spawnDistance: 0, modelUrl: glb });
  const autopilot = createAutopilot(road);
  autopilot.engaged = drive;

  const camera = new PerspectiveCamera(view === 'fpv' ? 70 : 35, innerWidth / innerHeight, view === 'fpv' ? 0.03 : 0.1, 2000);
  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  // camera offsets in the car frame (+X forward, +Y up, +Z right)
  const views: Record<string, [Vector3, Vector3]> = {
    front34: [new Vector3(5.4, 1.35, 3.9), new Vector3(0.15, 0.45, 0)],
    side: [new Vector3(0, 0.7, 8.2), new Vector3(0, 0.52, 0)],
    rear34: [new Vector3(-5.2, 1.75, 4.0), new Vector3(-0.25, 0.48, 0)],
    chase: [new Vector3(-6.5, 2.1, 0), new Vector3(2, 0.7, 0)],
    wheel: [new Vector3(2.9, 0.75, 2.6), new Vector3(1.45, 0.4, 0.85)],
  };

  let last = performance.now();
  let acc = 0;
  let frames = 0;
  const tmp = new Vector3();
  const target = new Vector3();
  const frame = (now: number): void => {
    const dt = Math.min((now - last) / 1000, MAX_FRAME_DT);
    last = now;
    acc += dt;
    let steps = 0;
    while (acc >= PHYSICS_DT && steps < MAX_SUBSTEPS) {
      const controls = autopilot.engaged ? autopilot.compute(car.state()) : NEUTRAL_CONTROLS;
      car.step(controls, PHYSICS_DT);
      physics.step();
      acc -= PHYSICS_DT;
      steps++;
    }
    if (steps === MAX_SUBSTEPS) acc = 0;
    car.syncVisual(acc / PHYSICS_DT);
    car.model.updateMatrixWorld(true);

    if (view === 'fpv') {
      car.cockpitAnchor.getWorldPosition(camera.position);
      car.cockpitAnchor.getWorldQuaternion(camera.quaternion);
    } else {
      const [off, look] = views[view] ?? views.front34!;
      camera.position.copy(car.model.localToWorld(tmp.copy(off)));
      camera.lookAt(car.model.localToWorld(target.copy(look)));
    }
    sun.position.copy(car.model.position).add(tmp.set(outdoor ? -8 : 6, 12, outdoor ? 6 : 8));
    sun.target.position.copy(car.model.position);

    renderer.render(scene, camera);
    frames++;
    const t = car.telemetry();
    hud.textContent = `${backend}  ${view}  ${(car.state().speedMps * 3.6).toFixed(0)} km/h  gear ${t.gear}  rpm ${t.rpm.toFixed(0)}  ${
      autopilot.engaged ? 'autopilot' : ''
    }  ${glb}`;
    if (frames === 30) {
      const wheelY = car.model.getObjectByName('wheel_FL')?.position.y;
      window.__carInfo = { backend, source: car.source, glb, wheelFLy: wheelY };
      window.__carReady = true;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

main().catch((err: unknown) => {
  hud.textContent = `error: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
