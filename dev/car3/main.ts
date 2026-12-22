/**
 * Coupe viewer (dev only, not shipped): the exported glb with real-time node materials under an
 * HDRI, a sun with shadows and an asphalt ground - what the player will actually see.
 *
 *   npx vite --port 5181 --strictPort   ->   http://localhost:5181/dev/car3/index.html
 *   ?view=chase|rear34|front34|side|detail|top|fpv   ?renderer=webgl2   ?ssaa=2   ?ao=0   ?orbit=1
 */
import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  CircleGeometry,
  Color,
  DirectionalLight,
  EquirectangularReflectionMapping,
  Group,
  LinearSRGBColorSpace,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  PCFShadowMap,
  VSMShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  RingGeometry,
  RenderPipeline,
  RepeatWrapping,
  SRGBColorSpace,
  Scene,
  TextureLoader,
  UnsignedByteType,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import * as TSL from 'three/tsl';
import { abs, builtinAOContext, float, length, max, min, mrt, normalView, pass, positionLocal, positionWorld, renderOutput, sample, screenUV, smoothstep, texture, vec2, vec3, vec4 } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { applyCoupeMaterials, createCoupeMaterials } from './coupe-materials';

declare global {
  interface Window {
    __ready?: boolean;
    __info?: Record<string, unknown>;
    __error?: string;
  }
}

const params = new URLSearchParams(location.search);
const viewName = params.get('view') ?? 'rear34';
const forceWebGL = params.get('renderer') === 'webgl2';
const ssaa = Number(params.get('ssaa') ?? '1');
const useAO = params.get('ao') !== '0';
const hud = document.getElementById('hud') as HTMLDivElement;

// HDRI facts measured by scripts/car3/coupe/render.py (derelict_airfield_01): the sun sits 36.09 deg
// to the right of the panorama centre, 18.2 deg above the horizon.
const SUN_PAN_DEG = 36.089;
const SUN_EL_DEG = 18.2 + 4.0;
const SUN_COLOR = new Color(1.0, 0.86, 0.7);
const GRADE_GAMMA = 1.16;
const GRADE_GAIN = 1.04;
const SUN_INTENSITY = Number(new URLSearchParams(location.search).get('sun') ?? '5.0'); // same extra key as the Cycles stills
const GROUND_TINT = new Color(0.604, 0.541, 0.497); // asphalt tile x tint = albedo (0.036, 0.034, 0.031), as in the Cycles stills

interface View {
  /** camera and target in the car frame (+X forward, +Y up, +Z right) */
  cam: [number, number, number];
  tgt: [number, number, number];
  /** vertical field of view, degrees */
  fov: number;
  /** direction to the sun as an azimuth in the car frame: 0 = ahead, 90 = car's left */
  sun: number;
}
const lens = (mm: number): number => (2 * Math.atan(10.125 / mm) * 180) / Math.PI; // 36 x 20.25 mm gate
const VIEWS: Record<string, View> = {
  chase: { cam: [-6.3, 1.62, 0.0], tgt: [1.6, 0.8, 0.0], fov: 36, sun: 138 },
  rear34: { cam: [-9.05, 1.25, -6.55], tgt: [-0.25, 0.62, 0.0], fov: lens(80), sun: 122 },
  front34: { cam: [8.75, 1.2, -6.75], tgt: [0.2, 0.6, 0.0], fov: lens(80), sun: 68 },
  side: { cam: [-0.1, 1.05, -13.6], tgt: [-0.1, 0.64, 0.0], fov: lens(85), sun: 48 },
  detail: { cam: [4.1, 0.8, -3.05], tgt: [1.74, 0.5, -0.76], fov: lens(70), sun: 72 },
  top: { cam: [0.001, 14.0, 0.0], tgt: [0.0, 0.0, 0.0], fov: lens(85), sun: 60 },
  fpv: { cam: [-0.42, 1.15, -0.37], tgt: [9.0, 0.85, -0.37], fov: 62, sun: 40 },
};

async function main(): Promise<void> {
  const view = VIEWS[viewName] ?? VIEWS.rear34!;
  const renderer = new WebGPURenderer({ antialias: true, forceWebGL, powerPreference: 'high-performance' });
  await renderer.init();
  renderer.setPixelRatio(Math.max(1, ssaa));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = Number(params.get('exposure') ?? '1.0');
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = params.get('shadowmap') === 'pcf' ? PCFShadowMap : VSMShadowMap;
  document.body.appendChild(renderer.domElement);
  const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';

  const scene = new Scene();
  // The HDRI stays fixed in the world; the car is turned instead so the sun falls where the view wants it.
  const world = new Group();
  scene.add(world);
  const sunPan = (SUN_PAN_DEG * Math.PI) / 180;
  const sunEl = (SUN_EL_DEG * Math.PI) / 180;
  const sunDir = new Vector3(Math.cos(sunPan) * Math.cos(sunEl), Math.sin(sunEl), Math.sin(sunPan) * Math.cos(sunEl));
  // car-frame azimuth az (toward the car's left = -Z) must land on the world sun bearing
  const sunAz = Number(params.get('sunaz') ?? String(view.sun));
  const yaw = (-sunAz * Math.PI) / 180 - sunPan;
  world.rotation.y = yaw;

  const hdr = await new HDRLoader().loadAsync(new URL('./assets/derelict_airfield_01_2k.hdr', import.meta.url).href);
  hdr.mapping = EquirectangularReflectionMapping;
  scene.environment = hdr;
  scene.background = hdr;
  scene.backgroundBlurriness = 0.0;
  scene.environmentIntensity = 1.0;

  const sun = new DirectionalLight(SUN_COLOR, SUN_INTENSITY);
  sun.position.copy(sunDir).multiplyScalar(40);
  sun.castShadow = params.get('shadow') !== '0';
  sun.shadow.mapSize.set(4096, 4096);
  const sc = sun.shadow.camera;
  sc.left = -3.6;
  sc.right = 3.6;
  sc.top = 3.6;
  sc.bottom = -3.6;
  sc.near = 20;
  sc.far = 60;
  sc.updateProjectionMatrix();
  sun.shadow.bias = -0.00015;
  sun.shadow.normalBias = 0.012;
  sun.shadow.radius = 5.0;
  sun.shadow.blurSamples = 16;
  scene.add(sun, sun.target);

  // asphalt ground, tinted to the albedo the HDRI's own asphalt needs, fading into the backdrop
  const tl = new TextureLoader();
  const [diff, nr] = await Promise.all([
    tl.loadAsync('/assets/textures/clean_asphalt/clean_asphalt_diff_2k.webp'),
    tl.loadAsync('/assets/textures/clean_asphalt/clean_asphalt_nr_2k.jpg'),
  ]);
  for (const t of [diff, nr]) {
    t.wrapS = t.wrapT = RepeatWrapping;
    t.anisotropy = 16;
  }
  diff.colorSpace = SRGBColorSpace;
  nr.colorSpace = LinearSRGBColorSpace;
  const makeGround = (fade: boolean): MeshStandardNodeMaterial => {
    const m = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0, transparent: fade });
    const guv = positionWorld.xz.div(2.6);
    const tile = texture(diff, guv).rgb;
    const big = texture(diff, guv.mul(0.043).add(0.37)).rgb; // low-frequency variation hides the tiling
    const tint = vec3(GROUND_TINT.r, GROUND_TINT.g, GROUND_TINT.b);
    m.colorNode = tile.mul(tint).mul(big.r.mul(5.0).add(0.7));
    const nrs = texture(nr, guv);
    m.roughnessNode = nrs.b;
    const nxy = nrs.rg.mul(2).sub(1).mul(0.8);
    // the disc lies in its local XY plane (local +Z is world up after the -90 deg turn about X)
    m.normalNode = TSL.transformNormalToView(TSL.normalize(vec3(nxy.x, nxy.y, float(1))));
    if (fade) m.opacityNode = float(1).sub(smoothstep(float(GROUND_SOLID), float(165), positionWorld.xz.length()));
    return m;
  };
  // opaque near the car (receives shadows and ambient occlusion), then fading into the HDRI's own ground
  const GROUND_SOLID = 45;
  const disc = new Mesh(new CircleGeometry(GROUND_SOLID, 96), makeGround(false));
  disc.rotation.x = -Math.PI / 2;
  disc.receiveShadow = true;
  const ring = new Mesh(new RingGeometry(GROUND_SOLID, 170, 96, 1), makeGround(true));
  ring.rotation.x = -Math.PI / 2;
  ring.renderOrder = -1;
  scene.add(disc, ring);

  // soft occlusion patch under the car: the sky light the body blocks (the sun shadow is the shadow map's job)
  const blob = new MeshBasicNodeMaterial({ color: 0x000000, transparent: true, depthWrite: false });
  {
    const p = positionLocal.xy; // plane local: x = car forward, y = car left
    const q = abs(p).sub(vec2(1.92, 0.62));
    const sd = length(max(q, vec2(0, 0))).add(min(max(q.x, q.y), float(0)));
    let occ = smoothstep(float(0.5), float(-0.2), sd).mul(0.62);
    for (const [wx, wy] of [[1.43, 0.81], [1.43, -0.81], [-1.43, 0.805], [-1.43, -0.805]] as const) {
      const d = length(p.sub(vec2(wx, wy)).mul(vec2(1.0, 1.9)));
      occ = max(occ, smoothstep(float(0.36), float(0.02), d).mul(0.86));
    }
    blob.opacityNode = occ;
  }
  const contact = new Mesh(new PlaneGeometry(7.2, 3.6), blob);
  contact.rotation.x = -Math.PI / 2;
  contact.position.y = 0.004;
  contact.renderOrder = 1;
  world.add(contact);

  // the car
  const gltf = await new GLTFLoader().loadAsync('/assets/car/coupe/strada-coupe.glb');
  const car = gltf.scene;
  const mats = createCoupeMaterials();
  applyCoupeMaterials(car, mats);
  world.add(car);
  let tris = 0;
  car.traverse((o) => {
    const m = o as Mesh;
    if (m.isMesh) tris += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position!.count) / 3;
  });

  const camera = new PerspectiveCamera(view.fov, innerWidth / innerHeight, viewName === 'fpv' ? 0.03 : 0.25, 1500);
  world.updateMatrixWorld(true);
  camera.position.copy(world.localToWorld(new Vector3(...view.cam)));
  const target = world.localToWorld(new Vector3(...view.tgt));
  camera.lookAt(target);
  sun.target.position.copy(world.localToWorld(new Vector3(0, 0.3, 0)));
  sun.position.copy(sun.target.position).addScaledVector(sunDir, 40);

  let controls: OrbitControls | null = null;
  if (params.get('orbit') === '1') {
    controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(target);
  }

  // post: prepass normals -> GTAO on the indirect light -> scene -> AgX -> FXAA
  let pipeline: RenderPipeline | null = null;
  if (useAO) {
    const tsl = TSL as unknown as Record<string, (...a: unknown[]) => never>;
    const packNormal = tsl.packNormalToRGB ?? tsl.directionToColor!;
    const unpackNormal = tsl.unpackRGBToNormal ?? tsl.colorToDirection!;
    const prePass = pass(scene, camera);
    prePass.transparent = false;
    prePass.setMRT(mrt({ output: packNormal(normalView) }));
    prePass.getTexture('output').type = UnsignedByteType;
    const prePassNormal = sample((u: unknown) => unpackNormal(prePass.getTextureNode().sample(u as never)));
    const prePassDepth = prePass.getTextureNode('depth');
    const scenePass = pass(scene, camera);
    const aoNode = ao(prePassDepth, prePassNormal as never, camera);
    aoNode.resolutionScale = 1.0;
    aoNode.samples.value = 16;
    aoNode.radius.value = 0.35;
    aoNode.thickness.value = 0.6;
    scenePass.contextNode = builtinAOContext(aoNode.getTextureNode().sample(screenUV).r);
    pipeline = new RenderPipeline(renderer);
    pipeline.outputColorTransform = false;
    // display-referred contrast, close to Blender's 'AgX - Medium High Contrast' look used for the stills
    const out = renderOutput(scenePass.getTextureNode('output'));
    const graded = vec4(out.rgb.pow(vec3(GRADE_GAMMA)).mul(GRADE_GAIN), out.a);
    pipeline.outputNode = fxaa(graded);
  }

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  let frames = 0;
  const frame = (): void => {
    controls?.update();
    if (pipeline) pipeline.render();
    else renderer.render(scene, camera);
    frames++;
    if (frames === 1) hud.textContent = `${backend}  ${viewName}  ${Math.round(tris).toLocaleString()} tris`;
    if (frames === 40) {
      window.__info = { backend, view: viewName, triangles: Math.round(tris), ao: pipeline !== null, ssaa };
      window.__ready = true;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  void ACESFilmicToneMapping;
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  window.__error = msg;
  hud.textContent = `error: ${msg}`;
  console.error(err);
});
