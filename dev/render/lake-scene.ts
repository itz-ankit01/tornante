/**
 * Render-lane sandbox for the dusk look: a stand-in for the lake road (the route lane owns the
 * real one) built from plain geometry, with everything the render core has to get right in one
 * view: a photographed evening sky, a wet two-lane road with puddles, a kerb and a guardrail
 * towards a lake, a rock face and trees on the hill side, distant peaks and a far shore with
 * lamps, a car with a red light bar, delineators with reflectors, and a row of reference spheres.
 *
 * The road runs towards −Z; the lake is on the right (+X), the hill on the left (−X).
 */
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  type Scene,
  SphereGeometry,
  type Texture,
  Vector3,
} from 'three/webgpu';
import { abs, bumpMap, float, fract, max, mix, mx_fractal_noise_float, mx_noise_float, positionWorld, smoothstep, step, texture, time, uv, vec2, vec3 } from 'three/tsl';
import type { SceneData } from '../../src/app/types';
import { EMISSIVE_GUIDE, type LampSpec, sunForSky } from '../../src/render';
import { mulberry32 } from './leaf-texture';

export const LAKE_SKY = 'the_sky_is_on_fire';
/** the sunset sits ahead and to the right, over the lake */
const SUN_AZIMUTH = 142;
const ROTATION = 142 - 24.64;

const sky = sunForSky(LAKE_SKY, ROTATION);

/** SceneData of the sandbox: the fields the render lane reads, the rest filled in to satisfy the contract. */
export const SCENE_LAKE_SANDBOX: SceneData = {
  id: 'render-sandbox-lake',
  road: { controlPoints: [[0, 0, 0], [0, 0, -100], [0, 0, -200]], closed: false, laneWidth: 3.4, shoulderWidth: 0.6, marking: 'white-dashed', spawnDistance: 0 },
  sun: sky?.sun ?? { azimuthDeg: SUN_AZIMUTH, elevationDeg: 5, illuminance: 3000, color: '#ffb46f' },
  sky: { turbidity: 6, rayleigh: 1.4, mieCoefficient: 0.009, mieDirectionalG: 0.86 },
  environment: { hdri: LAKE_SKY, intensity: 1 },
  fog: { color: sky?.fogColor ?? '#ffc5bb', density: 0.00045, heightFalloff: 0.008, baseHeight: -3 },
  forest: { species: 'beech', density: 0, corridor: 6, canopyColors: ['#3f5a2a'], trunkColor: '#4c5246', leafLitter: 0, seed: 7 },
  grade: { exposure: 0, contrast: 1, saturation: 1, warmth: 0 },
  skyDome: { image: `${LAKE_SKY}/dome`, rotationDeg: ROTATION, exposure: 0 },
  water: { level: -3, color: '#12343a', clarity: 0.4, waveHeight: 0.04 },
  wetness: 1,
};

const ROAD_HALF_WIDTH = 3.9;
const WATER_LEVEL = -3;

/** road centre line: gentle bends towards −Z */
export function lakeRoadX(z: number): number {
  return 5 * Math.sin(z / 70) + 1.6 * Math.sin(z / 27 + 0.6);
}

function roadTangent(z: number, target: Vector3): Vector3 {
  const dz = 0.5;
  return target.set(lakeRoadX(z - dz) - lakeRoadX(z + dz), 0, -2 * dz).normalize();
}

function ribbon(z0: number, z1: number, offsets: readonly number[], heights: readonly number[]): BufferGeometry {
  const segments = Math.ceil(Math.abs(z1 - z0) / 1.5);
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const tangent = new Vector3();
  const cols = offsets.length;
  for (let i = 0; i <= segments; i++) {
    const z = z0 + ((z1 - z0) * i) / segments;
    roadTangent(z, tangent);
    // right of travel (towards +X for a road running to −Z)
    const rx = -tangent.z;
    const rz = tangent.x;
    for (let c = 0; c < cols; c++) {
      const lat = offsets[c] ?? 0;
      positions.push(lakeRoadX(z) + rx * lat, heights[c] ?? 0, z + rz * lat);
      uvs.push(lat, -z);
    }
  }
  for (let i = 0; i < segments; i++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = i * cols + c;
      indices.push(a, a + 1, a + cols, a + 1, a + cols + 1, a + cols);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export interface LakeSandbox {
  readonly root: Group;
  readonly car: Object3D;
  readonly views: Record<string, PerspectiveCamera>;
  readonly lamps: LampSpec[];
  placeCar(metres: number): void;
  focus(target: Vector3): Vector3;
  readonly stats: Record<string, number>;
}

export interface LakeTextures {
  asphalt: Texture | null;
  rock: Texture | null;
}

export function buildLakeSandbox(scene: Scene, textures: LakeTextures): LakeSandbox {
  const root = new Group();
  root.name = 'LakeSandbox';
  scene.add(root);
  const random = mulberry32(1234);
  const add = (mesh: Object3D, cast = true, receive = true): void => {
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    root.add(mesh);
  };

  // --- wet road ------------------------------------------------------------------------------
  const lat = uv().x;
  const along = uv().y;
  const world = positionWorld.xz;
  // standing water: big soft patches, more of it towards the edges and in the wheel tracks
  const patches = mx_fractal_noise_float(vec3(world.x.mul(0.11), world.y.mul(0.07), 3.1), 3, 2.1, 0.55, 1);
  const tracks = float(1).sub(smoothstep(0.25, 0.75, abs(abs(lat).sub(1.75)).div(1.1)));
  const edge = smoothstep(2.6, 3.7, abs(lat));
  const pool = smoothstep(0.08, 0.3, patches.add(tracks.mul(0.1)).add(edge.mul(0.16)).sub(0.05));
  const grain = mx_noise_float(vec3(world.x.mul(46), world.y.mul(46), 0.7));
  const asphaltBase = textures.asphalt !== null ? texture(textures.asphalt, vec2(lat, along).div(2.6)).rgb.mul(0.55) : vec3(0.06, 0.06, 0.063).mul(grain.mul(0.25).add(1));
  const aa = 0.02;
  const band = (centre: number, half: number) => float(1).sub(smoothstep(half - aa, half + aa, abs(lat.sub(centre))));
  const edgeLine = max(band(ROAD_HALF_WIDTH - 0.32, 0.07), band(-(ROAD_HALF_WIDTH - 0.32), 0.07));
  const dash = band(0, 0.06).mul(step(fract(along.div(9)), 0.34));
  const paint = max(edgeLine, dash);
  const road = new MeshStandardNodeMaterial();
  road.name = 'WetAsphalt';
  // wet asphalt is darker; under a film of water darker still
  road.colorNode = mix(asphaltBase.mul(mix(float(0.62), float(0.4), pool)), vec3(0.62, 0.62, 0.58).mul(mix(float(0.8), float(0.55), pool)), paint);
  road.roughnessNode = mix(mix(float(0.4), float(0.3), paint), float(0.02), pool);
  road.metalnessNode = float(0);
  // the texture of the stone shows through the damp film, a puddle is flat
  road.normalNode = bumpMap(grain.mul(0.5).add(mx_noise_float(vec3(world.x.mul(11), world.y.mul(11), 2.2)).mul(0.5)), float(0.0035).mul(float(1).sub(pool)));
  const roadMesh = new Mesh(ribbon(80, -520, [-ROAD_HALF_WIDTH, -1.3, 0, 1.3, ROAD_HALF_WIDTH], [-0.03, 0, 0.02, 0, -0.03]), road);
  roadMesh.name = 'Road';
  add(roadMesh, false, true);

  // --- shoulders, kerb, guardrail --------------------------------------------------------------
  const soil = new MeshStandardNodeMaterial();
  soil.colorNode = mix(vec3(0.05, 0.045, 0.035), vec3(0.06, 0.075, 0.035), mx_fractal_noise_float(vec3(world.x.mul(0.6), world.y.mul(0.6), 1), 2, 2, 0.5, 1).mul(0.5).add(0.5));
  soil.roughnessNode = float(0.9);
  // hill side: verge rising into the slope
  add(new Mesh(ribbon(80, -520, [-70, -30, -12, -6.5, -ROAD_HALF_WIDTH], [34, 13, 3.2, 0.25, -0.03]), soil), false, true);
  // lake side: verge, bank, lake bed
  add(new Mesh(ribbon(80, -520, [ROAD_HALF_WIDTH, 5.2, 8.5, 14, 40], [-0.03, 0.02, -1.6, -3.6, -5]), soil), false, true);

  const stone = new MeshStandardNodeMaterial();
  stone.colorNode = vec3(0.34, 0.33, 0.3).mul(mx_noise_float(vec3(world.x.mul(2.3), world.y.mul(2.3), 5)).mul(0.18).add(0.9));
  stone.roughnessNode = float(0.72);
  const steel = new MeshStandardNodeMaterial({ color: new Color(0.36, 0.38, 0.4), roughness: 0.42, metalness: 0.85 });
  const white = new MeshStandardNodeMaterial({ color: new Color(0.8, 0.8, 0.78), roughness: 0.6 });
  const tangent = new Vector3();
  const matrix = new Matrix4();
  const quaternion = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const place = (mesh: InstancedMesh, index: number, z: number, lateral: number, y: number, scale: Vector3): void => {
    roadTangent(z, tangent);
    const yaw = Math.atan2(-tangent.x, -tangent.z);
    quaternion.setFromAxisAngle(up, yaw);
    matrix.compose(new Vector3(lakeRoadX(z) + -tangent.z * lateral, y, z + tangent.x * lateral), quaternion, scale);
    mesh.setMatrixAt(index, matrix);
  };
  const KERBS = 300;
  const kerbs = new InstancedMesh(new BoxGeometry(0.28, 0.2, 1.9), stone, KERBS);
  for (let i = 0; i < KERBS; i++) place(kerbs, i, 80 - i * 2, ROAD_HALF_WIDTH + 0.16, 0.05, new Vector3(1, 1, 1));
  add(kerbs);
  const POSTS = 150;
  const posts = new InstancedMesh(new BoxGeometry(0.09, 0.75, 0.12), steel, POSTS);
  const rails = new InstancedMesh(new BoxGeometry(0.06, 0.3, 4.02), steel, POSTS);
  for (let i = 0; i < POSTS; i++) {
    place(posts, i, 80 - i * 4, ROAD_HALF_WIDTH + 0.95, 0.36, new Vector3(1, 1, 1));
    place(rails, i, 78 - i * 4, ROAD_HALF_WIDTH + 0.88, 0.6, new Vector3(1, 1, 1));
  }
  add(posts);
  add(rails);

  // delineators on the hill side, each with a reflector
  const lamps: LampSpec[] = [];
  const DELINEATORS = 24;
  const delineators = new InstancedMesh(new BoxGeometry(0.1, 1, 0.05), white, DELINEATORS);
  for (let i = 0; i < DELINEATORS; i++) {
    const z = 60 - i * 25;
    place(delineators, i, z, -(ROAD_HALF_WIDTH + 0.7), 0.5, new Vector3(1, 1, 1));
    roadTangent(z, tangent);
    lamps.push({
      position: { x: lakeRoadX(z) + tangent.z * (ROAD_HALF_WIDTH + 0.7) + tangent.x * -0.04, y: 0.86, z: z - tangent.x * (ROAD_HALF_WIDTH + 0.7) + tangent.z * -0.04 },
      color: new Color(1, 0.55, 0.12),
      radiance: 520,
      radius: 0.035,
      retro: true,
    });
  }
  add(delineators);

  // --- lake --------------------------------------------------------------------------------
  const water = new MeshStandardNodeMaterial();
  water.name = 'Water';
  water.colorNode = vec3(0.012, 0.03, 0.034);
  water.roughnessNode = float(0.05);
  water.metalnessNode = float(0);
  const ripple = mx_noise_float(vec3(world.x.mul(0.9).add(time.mul(0.35)), world.y.mul(1.7), time.mul(0.25))).add(mx_noise_float(vec3(world.x.mul(3.1), world.y.mul(4.3).sub(time.mul(0.5)), 9)).mul(0.4));
  water.normalNode = bumpMap(ripple, float(0.012));
  const lake = new Mesh(new PlaneGeometry(6000, 6000, 1, 1), water);
  lake.rotation.x = -Math.PI / 2;
  lake.position.set(2800, WATER_LEVEL, -500);
  lake.name = 'Lake';
  add(lake, false, true);

  // --- rock face and boulders on the hill side -------------------------------------------------
  const rock = new MeshStandardNodeMaterial();
  rock.colorNode = (textures.rock !== null ? texture(textures.rock, positionWorld.zy.mul(0.16)).rgb.mul(0.7) : vec3(0.2, 0.19, 0.17)).mul(mx_fractal_noise_float(positionWorld.mul(0.35), 3, 2, 0.5, 1).mul(0.35).add(0.85));
  rock.roughnessNode = float(0.86);
  const ROCKS = 70;
  const rocks = new InstancedMesh(new IcosahedronGeometry(1, 2), rock, ROCKS);
  for (let i = 0; i < ROCKS; i++) {
    const z = 70 - random() * 520;
    const big = random() > 0.45;
    const lateral = -(ROAD_HALF_WIDTH + (big ? 3.5 + random() * 5 : 1.4 + random() * 2.5));
    const s = big ? 2.2 + random() * 3.4 : 0.35 + random() * 0.9;
    roadTangent(z, tangent);
    quaternion.setFromAxisAngle(new Vector3(random(), random(), random()).normalize(), random() * 6.28);
    matrix.compose(new Vector3(lakeRoadX(z) - tangent.z * lateral, big ? s * 0.35 : s * 0.3, z + tangent.x * lateral), quaternion, new Vector3(s * (0.8 + random() * 0.6), s * (0.7 + random() * 0.8), s * (0.9 + random() * 0.9)));
    rocks.setMatrixAt(i, matrix);
  }
  add(rocks);

  // --- trees (occluders for shadows and shafts, not a look study) ----------------------------
  const bark = new MeshStandardNodeMaterial({ color: new Color(0.09, 0.08, 0.07), roughness: 0.9 });
  const leaves = new MeshStandardNodeMaterial();
  leaves.colorNode = mix(vec3(0.035, 0.075, 0.02), vec3(0.11, 0.15, 0.03), mx_noise_float(positionWorld.mul(0.9)).mul(0.5).add(0.5));
  leaves.roughnessNode = float(0.75);
  const TREES = 110;
  const trunks = new InstancedMesh(new CylinderGeometry(0.16, 0.26, 1, 8), bark, TREES);
  const crowns = new InstancedMesh(new IcosahedronGeometry(1, 1), leaves, TREES * 3);
  let crownIndex = 0;
  for (let i = 0; i < TREES; i++) {
    const z = 75 - random() * 560;
    // most on the hill side; a group on the lake side forms a short avenue around z = −150
    const avenue = z < -110 && z > -210 && random() > 0.45;
    const lateral = avenue ? ROAD_HALF_WIDTH + 2.4 + random() * 2.5 : -(ROAD_HALF_WIDTH + 2.2 + random() * 22);
    const h = 7 + random() * 9;
    roadTangent(z, tangent);
    const x = lakeRoadX(z) - tangent.z * lateral;
    const zz = z + tangent.x * lateral;
    const ground = lateral < 0 ? Math.max(0, (-lateral - 6.5) * 0.55) : -0.4;
    matrix.compose(new Vector3(x, ground + h / 2, zz), quaternion.identity(), new Vector3(1 + random() * 0.6, h, 1 + random() * 0.6));
    trunks.setMatrixAt(i, matrix);
    for (let k = 0; k < 3; k++) {
      const r = 1.6 + random() * 2.3;
      matrix.compose(new Vector3(x + (random() - 0.5) * 3, ground + h * (0.72 + random() * 0.3), zz + (random() - 0.5) * 3), quaternion.identity(), new Vector3(r, r * (0.7 + random() * 0.4), r));
      crowns.setMatrixAt(crownIndex++, matrix);
    }
  }
  add(trunks);
  add(crowns);

  // --- far shore and peaks -------------------------------------------------------------------
  const shore = new MeshStandardNodeMaterial();
  shore.colorNode = mix(vec3(0.025, 0.045, 0.02), vec3(0.05, 0.06, 0.035), mx_fractal_noise_float(positionWorld.mul(0.004), 3, 2, 0.5, 1).mul(0.5).add(0.5));
  shore.roughnessNode = float(0.95);
  const snow = new MeshStandardNodeMaterial();
  // rock below, snow above a ragged line
  const snowLine = smoothstep(330, 470, positionWorld.y.add(mx_fractal_noise_float(positionWorld.mul(0.006), 3, 2, 0.5, 1).mul(120)));
  snow.colorNode = mix(vec3(0.05, 0.05, 0.055), vec3(0.62, 0.64, 0.7), snowLine);
  snow.roughnessNode = float(0.9);
  const HILLS = 26;
  const hills = new InstancedMesh(new ConeGeometry(1, 1, 9, 3), shore, HILLS);
  const PEAKS = 16;
  const peaks = new InstancedMesh(new ConeGeometry(1, 1, 7, 4), snow, PEAKS);
  for (let i = 0; i < HILLS; i++) {
    const angle = -0.5 + (i / HILLS) * 2.3;
    const distance = 900 + random() * 500;
    const h = 60 + random() * 170;
    const r = 240 + random() * 320;
    matrix.compose(new Vector3(Math.cos(angle) * distance + 300, WATER_LEVEL + h / 2 - 6, -Math.sin(angle) * distance - 300), quaternion.setFromAxisAngle(up, random() * 6), new Vector3(r, h, r));
    hills.setMatrixAt(i, matrix);
  }
  for (let i = 0; i < PEAKS; i++) {
    const angle = -0.7 + (i / PEAKS) * 2.9;
    const distance = 2600 + random() * 900;
    const h = 520 + random() * 620;
    const r = 520 + random() * 520;
    matrix.compose(new Vector3(Math.cos(angle) * distance, WATER_LEVEL + h / 2 - 20, -Math.sin(angle) * distance - 400), quaternion.setFromAxisAngle(up, random() * 6), new Vector3(r, h, r));
    peaks.setMatrixAt(i, matrix);
  }
  add(hills, false, true);
  add(peaks, false, true);

  // far-shore windows and street lamps
  for (let i = 0; i < 90; i++) {
    const angle = -0.35 + random() * 1.9;
    // on the near slope of the far hills, towards the water
    const distance = 590 + random() * 90;
    lamps.push({
      position: { x: Math.cos(angle) * distance + 300, y: WATER_LEVEL + 2 + random() * 26, z: -Math.sin(angle) * distance - 300 },
      color: random() > 0.3 ? new Color(1, 0.72, 0.4) : new Color(0.9, 0.9, 1),
      radiance: EMISSIVE_GUIDE.lamp * (0.6 + random() * 1.4),
      radius: 0.22 + random() * 0.2,
    });
  }

  // --- reference spheres on the verge ----------------------------------------------------------
  const chrome = new MeshStandardNodeMaterial({ color: new Color(1, 1, 1), roughness: 0.02, metalness: 1 });
  const matt = new MeshStandardNodeMaterial({ color: new Color(0.8, 0.8, 0.8), roughness: 1 });
  const grey = new MeshStandardNodeMaterial({ color: new Color(0.18, 0.18, 0.18), roughness: 1 });
  [chrome, matt, grey].forEach((material, i) => {
    const sphere = new Mesh(new SphereGeometry(0.45, 32, 16), material);
    sphere.position.set(lakeRoadX(-46) - ROAD_HALF_WIDTH - 1.2 - i * 1.1, 0.75, -46 - i * 0.2);
    sphere.name = `Reference${i}`;
    add(sphere);
  });

  // --- car -----------------------------------------------------------------------------------
  // the car group is in the game's vehicle frame: +X forward, +Y up, +Z right, origin on the road
  const car = new Group();
  car.name = 'SandboxCar';
  const carPaint = new MeshPhysicalNodeMaterial({ color: new Color(0.045, 0.05, 0.055), roughness: 0.38, metalness: 0.6, clearcoat: 1, clearcoatRoughness: 0.04 });
  const proxy = new Group();
  proxy.name = 'Proxy';
  const body = new Mesh(new BoxGeometry(4.5, 0.62, 1.86), carPaint);
  body.position.set(0, 0.56, 0);
  const cabin = new Mesh(new BoxGeometry(2.1, 0.5, 1.6), new MeshPhysicalNodeMaterial({ color: new Color(0.01, 0.012, 0.014), roughness: 0.08, metalness: 0.2, clearcoat: 1, clearcoatRoughness: 0.03 }));
  cabin.position.set(-0.25, 1.1, 0);
  const tyre = new MeshStandardNodeMaterial({ color: new Color(0.012, 0.012, 0.012), roughness: 0.85 });
  for (const [x, z] of [[1.4, 0.86], [1.4, -0.86], [-1.35, 0.86], [-1.35, -0.86]] as const) {
    const wheel = new Mesh(new CylinderGeometry(0.34, 0.34, 0.26, 20), tyre);
    wheel.rotation.x = Math.PI / 2;
    wheel.position.set(x, 0.34, z);
    wheel.castShadow = true;
    proxy.add(wheel);
  }
  body.castShadow = cabin.castShadow = true;
  body.receiveShadow = cabin.receiveShadow = true;
  proxy.add(body, cabin);
  car.add(proxy);
  // the light bar across the tail, bright enough to glow and to show in the wet road
  const barMaterial = new MeshBasicNodeMaterial();
  barMaterial.colorNode = vec3(1, 0.035, 0.02).mul(EMISSIVE_GUIDE.tailLight);
  barMaterial.toneMapped = false;
  const bar = new Mesh(new BoxGeometry(0.03, 0.035, 1.5), barMaterial);
  bar.name = 'LightBar';
  bar.position.set(-2.26, 0.78, 0);
  car.add(bar);
  root.add(car);

  // --- cameras ---------------------------------------------------------------------------------
  const camera = (fov: number): PerspectiveCamera => {
    const c = new PerspectiveCamera(fov, 16 / 9, 0.1, 6000);
    root.add(c);
    return c;
  };
  const views: Record<string, PerspectiveCamera> = { chase: camera(58), low: camera(50), title: camera(46), lake: camera(52), side: camera(40), front: camera(45), up: camera(70) };

  const forward = new Vector3();
  const right = new Vector3();
  let carZ = -40;
  const placeCar = (metres: number): void => {
    carZ = -metres;
    roadTangent(carZ, forward);
    right.set(-forward.z, 0, forward.x);
    const position = new Vector3(lakeRoadX(carZ), 0, carZ).addScaledVector(right, 1.75);
    car.position.copy(position);
    // +X of the car along the direction of travel
    car.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(forward, up, right));
    car.updateMatrixWorld(true);
    const look = (c: PerspectiveCamera | undefined, back: number, side: number, height: number, ahead: number, targetHeight: number, targetSide = 0): void => {
      if (c === undefined) return;
      c.position.copy(position).addScaledVector(forward, -back).addScaledVector(right, side).setY(position.y + height);
      c.lookAt(new Vector3().copy(position).addScaledVector(forward, ahead).addScaledVector(right, targetSide).setY(position.y + targetHeight));
      c.updateMatrixWorld(true);
    };
    look(views.chase, 6.4, 0, 2.1, 9, 0.9);
    // just above the wet road behind the car: the light bar and the sky in the puddles
    look(views.low, 7.5, -0.6, 0.55, 6, 0.55);
    // the title framing: high three-quarter rear, the lake and the sunset beyond the car
    look(views.title, 7.5, -4.2, 3.6, 14, 0.4, 5);
    // across the water: far shore, peaks, lamps and their reflections
    look(views.lake, 2, -2.5, 1.7, 30, 1.2, 60);
    look(views.side, -1, -8.5, 1.3, 0, 0.7, 0);
    // from ahead, looking back at the headlights
    look(views.front, -16, 1.2, 1.2, 0, 0.7, 0);
    look(views.up, 3, 0, 1.6, 20, 14, -6);
  };
  placeCar(40);

  return {
    root,
    car,
    views,
    lamps,
    placeCar,
    focus(target: Vector3): Vector3 {
      return target.copy(car.position);
    },
    stats: { trees: TREES, rocks: ROCKS, lamps: lamps.length },
  };
}
