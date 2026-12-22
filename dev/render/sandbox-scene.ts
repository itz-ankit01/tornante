/**
 * Render-lane sandbox: a stand-in for the autumn beech road (images.jpeg) built from simple,
 * deterministic geometry so sun shafts, shadows, fog and grading can be tuned before the world
 * lane's forest exists:
 * - leaf-litter ground, an S-curved two-lane road with a procedural worn double yellow line;
 * - tall slender beech trunks with a few main branches;
 * - a canopy of alpha-tested leaf-cluster cards (light leaks through the holes → shafts);
 * - a car proxy at the focus, a curve-warning sign and a white post.
 */
import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  SphereGeometry,
  SRGBColorSpace,
  Vector3,
  BoxGeometry,
  type Scene,
} from 'three/webgpu';
import {
  cameraPosition,
  dot,
  float,
  max,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  normalize,
  positionWorld,
  pow,
  smoothstep,
  texture,
  uniform,
  uv,
  vec3,
  abs,
} from 'three/tsl';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { SceneData } from '../../src/app/types';
import { sunDirection } from '../../src/render/math';
import { createLeafClusterTexture, mulberry32 } from './leaf-texture';

const ROAD_HALF_WIDTH = 3.4;
const ROAD_START = 60;
const ROAD_END = -380;

/** road centre line in the sandbox's local frame: the road runs towards −Z */
export function roadCenterX(z: number): number {
  return 7 * Math.sin(z / 46) + 2.6 * Math.sin(z / 19 + 1.1);
}

function roadPoint(z: number, target: Vector3): Vector3 {
  return target.set(roadCenterX(z), 0, z);
}

function roadTangent(z: number, target: Vector3): Vector3 {
  const dz = 0.5;
  const x0 = roadCenterX(z + dz);
  const x1 = roadCenterX(z - dz);
  return target.set(x1 - x0, 0, -2 * dz).normalize();
}

function buildRoadGeometry(): BufferGeometry {
  const segments = 600;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const p = new Vector3();
  const t = new Vector3();
  const right = new Vector3();
  const up = new Vector3(0, 1, 0);
  let along = 0;
  let last: Vector3 | null = null;
  for (let i = 0; i <= segments; i++) {
    const z = ROAD_START + ((ROAD_END - ROAD_START) * i) / segments;
    roadPoint(z, p);
    roadTangent(z, t);
    right.crossVectors(t, up).normalize();
    if (last !== null) along += p.distanceTo(last);
    last = p.clone();
    for (const side of [-1, 1]) {
      positions.push(p.x + right.x * ROAD_HALF_WIDTH * side, 0.03, p.z + right.z * ROAD_HALF_WIDTH * side);
      normals.push(0, 1, 0);
      uvs.push(ROAD_HALF_WIDTH * side, along);
    }
    if (i < segments) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3));
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setIndex(indices);
  return geometry;
}

function roadMaterial(): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial();
  const across = uv().x;
  const along = uv().y;
  const macro = mx_fractal_noise_float(vec3(across.mul(0.35), along.mul(0.08), 0), 3, 2, 0.5);
  const grain = mx_noise_float(vec3(across.mul(9), along.mul(9), 3));
  const asphalt = vec3(0.052, 0.052, 0.055).mul(macro.mul(0.22).add(1).add(grain.mul(0.08)));
  // double solid yellow: two 11 cm lines with a 12 cm gap, slightly worn
  const d = abs(across);
  const line = smoothstep(0.055, 0.07, d).mul(smoothstep(0.185, 0.17, d));
  const wear = smoothstep(-0.35, 0.25, mx_fractal_noise_float(vec3(across.mul(4), along.mul(0.9), 7), 3, 2, 0.5));
  const yellow = vec3(0.6, 0.38, 0.035).mul(mx_noise_float(vec3(along.mul(0.3), 0, 1)).mul(0.12).add(1));
  const paint = line.mul(wear);
  material.colorNode = mix(asphalt, yellow, paint);
  material.roughnessNode = mix(float(0.86).add(grain.mul(0.05)), float(0.62), paint);
  material.metalnessNode = float(0);
  return material;
}

function groundMaterial(): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial();
  const p = positionWorld.xz;
  const big = mx_fractal_noise_float(vec3(p.mul(0.06), 0), 3, 2, 0.5);
  const mid = mx_fractal_noise_float(vec3(p.mul(0.7), 2), 3, 2, 0.55);
  const fine = mx_noise_float(vec3(p.mul(6), 5));
  const orange = vec3(0.26, 0.095, 0.025);
  const brown = vec3(0.12, 0.055, 0.022);
  const dark = vec3(0.045, 0.03, 0.018);
  const litter = mix(mix(brown, orange, smoothstep(-0.25, 0.45, mid)), dark, smoothstep(0.15, 0.6, fine.mul(0.6).add(big.mul(0.4))));
  material.colorNode = litter.mul(big.mul(0.25).add(1));
  material.roughnessNode = float(0.92);
  material.metalnessNode = float(0);
  return material;
}

function barkMaterial(trunkColor: string): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial();
  const base = new Color(trunkColor);
  const p = positionWorld;
  const streak = mx_fractal_noise_float(vec3(p.x.mul(1.3), p.y.mul(0.25), p.z.mul(1.3)), 3, 2, 0.5);
  const moss = smoothstep(-0.1, 0.5, mx_fractal_noise_float(p.mul(0.8), 2, 2, 0.5)).mul(smoothstep(9, 0, p.y));
  const grey = vec3(base.r, base.g, base.b).mul(streak.mul(0.25).add(0.95));
  material.colorNode = mix(grey, vec3(0.11, 0.17, 0.05), moss.mul(0.7));
  material.roughnessNode = float(0.78);
  material.metalnessNode = float(0);
  return material;
}

/** leaf cards: alpha-tested foliage that glows yellow-green when backlit by the sun */
function leafMaterial(map: CanvasTexture, sunDir: Vector3, sunRadiance: Color): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial({ side: DoubleSide, alphaTest: 0.5, transparent: false });
  material.map = map;
  const sun = uniform(sunDir.clone());
  const radiance = uniform(sunRadiance.clone());
  const tex = texture(map);
  const base = tex.rgb;
  material.colorNode = tex;
  material.roughnessNode = float(0.62);
  material.metalnessNode = float(0);
  // thin-leaf translucency: light passing through the leaf towards the camera
  const toCamera = normalize(cameraPosition.sub(positionWorld));
  const backlit = pow(max(dot(toCamera.negate(), sun), 0), 3);
  const leafTint = vec3(0.55, 0.75, 0.16);
  material.emissiveNode = leafTint.mul(radiance).mul(base).mul(backlit.mul(0.16).add(0.012));
  return material;
}

export interface SandboxCameras {
  readonly photo: PerspectiveCamera;
  readonly chase: PerspectiveCamera;
}

export interface Sandbox {
  readonly root: Group;
  readonly car: Group;
  readonly cameras: SandboxCameras;
  /** places the car `metres` along the road and aims the chase camera */
  placeCar(metres: number): void;
  /** world-space focus (car position) */
  focus(target: Vector3): Vector3;
  readonly stats: { trees: number; leafCards: number; branches: number };
}

export function buildSandbox(scene: Scene, data: SceneData): Sandbox {
  const rand = mulberry32(data.forest.seed);
  const root = new Group();
  root.name = 'RenderSandbox';
  // orient the local road (−Z) so the sun sits ahead and a little left, as in the photo
  const roadAzimuth = data.sun.azimuthDeg - 15;
  root.rotation.y = ((roadAzimuth + 180) * Math.PI) / 180;
  scene.add(root);

  // ground and road
  const ground = new Mesh(new PlaneGeometry(1400, 1400, 1, 1).rotateX(-Math.PI / 2), groundMaterial());
  ground.receiveShadow = true;
  ground.name = 'Ground';
  root.add(ground);
  const road = new Mesh(buildRoadGeometry(), roadMaterial());
  road.receiveShadow = true;
  road.name = 'Road';
  root.add(road);

  // distant forest wall: the sandbox forest is finite, the photo's is not
  const wallMaterial = new MeshStandardNodeMaterial({ side: DoubleSide });
  const wallNoise = mx_fractal_noise_float(vec3(positionWorld.x.mul(0.08), positionWorld.y.mul(0.15), positionWorld.z.mul(0.08)), 3, 2, 0.5);
  wallMaterial.colorNode = mix(vec3(0.05, 0.07, 0.025), vec3(0.16, 0.2, 0.06), smoothstep(-0.3, 0.6, wallNoise));
  wallMaterial.roughnessNode = float(0.95);
  const wall = new Mesh(new CylinderGeometry(260, 260, 46, 96, 1, true).translate(0, 22, 0), wallMaterial);
  wall.name = 'ForestWall';
  wall.position.set(roadCenterX(-160), 0, -160);
  wall.receiveShadow = false;
  root.add(wall);

  // trees
  const trunkGeometry = new CylinderGeometry(0.17, 0.33, 1, 12, 1, true).translate(0, 0.5, 0);
  const branchGeometry = new CylinderGeometry(0.05, 0.11, 1, 6, 1, true).translate(0, 0.5, 0);
  const cardGeometry = new PlaneGeometry(1, 1);
  const trees: { x: number; z: number; height: number; radius: number }[] = [];
  const areaHalfWidth = 90;
  const corridor = Math.max(4.6, data.forest.corridor);
  const targetTrees = 640;
  let attempts = 0;
  while (trees.length < targetTrees && attempts < targetTrees * 30) {
    attempts++;
    const z = ROAD_START + 20 - rand() * (ROAD_START - ROAD_END + 60);
    const lateral = (rand() * 2 - 1) * areaHalfWidth;
    if (Math.abs(lateral) < corridor + rand() * 1.2) continue;
    const x = roadCenterX(z) + lateral;
    const minSpacing = Math.abs(lateral) < 14 ? 3.2 : 4.4;
    if (trees.some((t) => (t.x - x) ** 2 + (t.z - z) ** 2 < minSpacing * minSpacing)) continue;
    trees.push({ x, z, height: 23 + rand() * 9, radius: 0.75 + rand() * 0.55 });
  }

  const trunks = new InstancedMesh(trunkGeometry, barkMaterial(data.forest.trunkColor), trees.length);
  trunks.name = 'Trunks';
  const branchesPerTree = 4;
  const branches = new InstancedMesh(branchGeometry, trunks.material, trees.length * branchesPerTree);
  branches.name = 'Branches';
  const cardsPerTree = 96;
  const leafTexture = createLeafClusterTexture(data.forest.seed);
  const sun = sunDirection(data.sun.azimuthDeg, data.sun.elevationDeg);
  const sunDir = new Vector3(sun.x, sun.y, sun.z);
  const sunRadiance = new Color(data.sun.color).multiplyScalar(data.sun.illuminance / (1.2 * 2 ** 13));
  const leaves = new InstancedMesh(cardGeometry, leafMaterial(leafTexture, sunDir, sunRadiance), trees.length * cardsPerTree);
  leaves.name = 'Canopy';
  const palette = data.forest.canopyColors.map((c) => new Color(c));

  const m = new Matrix4();
  const q = new Quaternion();
  const s = new Vector3();
  const pos = new Vector3();
  const axis = new Vector3();
  const tint = new Color();
  let branchIndex = 0;
  let cardIndex = 0;
  trees.forEach((tree, i) => {
    const lean = new Quaternion().setFromAxisAngle(axis.set(rand() - 0.5, 0, rand() - 0.5).normalize(), (rand() - 0.5) * 0.08);
    m.compose(pos.set(tree.x, -0.3, tree.z), lean, s.set(tree.radius, tree.height, tree.radius));
    trunks.setMatrixAt(i, m);

    const lateral = tree.x - roadCenterX(tree.z);
    const towardRoad = -Math.sign(lateral);
    const crownY = tree.height * (0.64 + rand() * 0.08);
    // crowns near the road lean over it, closing the canopy overhead
    const lean2 = Math.abs(lateral) < 16 ? 2.2 + rand() * 2.4 : (rand() - 0.5) * 2;
    const crownX = tree.x + towardRoad * lean2;
    const crownZ = tree.z + (rand() - 0.5) * 2;
    const crownR = 5 + rand() * 3;
    const crownH = 6.5 + rand() * 3.5;

    for (let b = 0; b < branchesPerTree; b++) {
      const heading = rand() * Math.PI * 2;
      const tilt = 0.45 + rand() * 0.35;
      const dir = new Vector3(Math.cos(heading) * Math.sin(tilt), Math.cos(tilt), Math.sin(heading) * Math.sin(tilt));
      q.setFromUnitVectors(axis.set(0, 1, 0), dir);
      const len = 5 + rand() * 4;
      m.compose(pos.set(tree.x, tree.height * (0.42 + rand() * 0.18), tree.z), q, s.set(1, len, 1));
      branches.setMatrixAt(branchIndex++, m);
    }

    for (let c = 0; c < cardsPerTree; c++) {
      // points in an ellipsoid shell, biased to the outside of the crown
      const u = rand() * Math.PI * 2;
      const v = Math.acos(2 * rand() - 1);
      const r = 0.55 + 0.45 * Math.sqrt(rand());
      pos.set(
        crownX + Math.cos(u) * Math.sin(v) * crownR * r,
        crownY + Math.cos(v) * crownH * 0.5 * r,
        crownZ + Math.sin(u) * Math.sin(v) * crownR * r,
      );
      // mostly horizontal cards with random yaw, like foliage sprays
      q.setFromEuler(new Object3D().rotation.set(-Math.PI / 2 + (rand() - 0.5) * 1.3, rand() * Math.PI * 2, (rand() - 0.5) * 0.9, 'YXZ'));
      const size = 2.2 + rand() * 1.6;
      m.compose(pos, q, s.set(size, size, size));
      leaves.setMatrixAt(cardIndex, m);
      const a = palette[Math.floor(rand() * palette.length)] ?? new Color('#a9c24a');
      const b2 = palette[Math.floor(rand() * palette.length)] ?? a;
      tint.copy(a).lerp(b2, rand() * 0.5).multiplyScalar(0.85 + rand() * 0.3);
      leaves.setColorAt(cardIndex, tint);
      cardIndex++;
    }
  });
  for (const mesh of [trunks, branches, leaves]) {
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    root.add(mesh);
  }
  if (leaves.instanceColor !== null) leaves.instanceColor.needsUpdate = true;

  // car proxy (dark racing green, gold wheels)
  const car = new Group();
  car.name = 'CarProxy';
  const paint = new MeshPhysicalNodeMaterial({ color: new Color('#0f3b2b'), metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.04 });
  const body = new Mesh(new RoundedBoxGeometry(2.0, 0.8, 4.6, 4, 0.32), paint);
  body.position.y = 0.62;
  const canopyMesh = new Mesh(
    new SphereGeometry(0.75, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.7, 2.0),
    new MeshPhysicalNodeMaterial({ color: new Color('#0b0d0e'), metalness: 0.1, roughness: 0.05, clearcoat: 1 }),
  );
  canopyMesh.position.set(0, 0.98, -0.2);
  const gold = new MeshStandardNodeMaterial({ color: new Color('#b8913f'), metalness: 1, roughness: 0.28 });
  const wheelGeometry = new CylinderGeometry(0.36, 0.36, 0.32, 28).rotateZ(Math.PI / 2);
  for (const [x, z] of [
    [-0.92, -1.38],
    [0.92, -1.38],
    [-0.92, 1.38],
    [0.92, 1.38],
  ] as const) {
    const wheel = new Mesh(wheelGeometry, gold);
    wheel.position.set(x, 0.36, z);
    car.add(wheel);
  }
  car.add(body, canopyMesh);
  car.traverse((o) => {
    o.castShadow = true;
    o.receiveShadow = true;
  });
  root.add(car);

  // curve-warning sign and a white post on the right shoulder
  const signCanvas = document.createElement('canvas');
  signCanvas.width = 128;
  signCanvas.height = 128;
  const sctx = signCanvas.getContext('2d');
  if (sctx !== null) {
    sctx.fillStyle = '#e7c21b';
    sctx.fillRect(0, 0, 128, 128);
    sctx.fillStyle = '#111';
    sctx.beginPath();
    sctx.moveTo(30, 64);
    sctx.lineTo(80, 24);
    sctx.lineTo(80, 48);
    sctx.lineTo(100, 48);
    sctx.lineTo(100, 80);
    sctx.lineTo(80, 80);
    sctx.lineTo(80, 104);
    sctx.closePath();
    sctx.fill();
  }
  const signTexture = new CanvasTexture(signCanvas);
  signTexture.colorSpace = SRGBColorSpace;
  const sign = new Mesh(new PlaneGeometry(0.6, 0.6), new MeshStandardNodeMaterial({ map: signTexture, roughness: 0.5 }));
  const signPost = new Mesh(new BoxGeometry(0.06, 1.6, 0.06).translate(0, 0.8, 0), new MeshStandardNodeMaterial({ color: '#8a8d8f', metalness: 0.6, roughness: 0.5 }));
  const signZ = -92;
  const signRight = new Vector3();
  roadTangent(signZ, signRight).cross(new Vector3(0, 1, 0)).normalize();
  const signBase = roadPoint(signZ, new Vector3()).addScaledVector(signRight, ROAD_HALF_WIDTH + 1.1);
  signPost.position.copy(signBase);
  sign.position.copy(signBase).setY(1.65);
  sign.rotation.y = Math.atan2(signRight.x, signRight.z) - Math.PI / 2;
  const post = new Mesh(new BoxGeometry(0.12, 1.1, 0.12).translate(0, 0.55, 0), new MeshStandardNodeMaterial({ color: '#e8e6df', roughness: 0.6 }));
  post.position.copy(roadPoint(-118, new Vector3())).addScaledVector(signRight, ROAD_HALF_WIDTH + 0.9);
  for (const o of [sign, signPost, post]) {
    o.castShadow = true;
    o.receiveShadow = true;
    root.add(o);
  }

  // cameras (children of the root, so they follow its orientation)
  const photo = new PerspectiveCamera(62, 16 / 9, 0.1, 1500);
  const photoZ = -30;
  const photoT = roadTangent(photoZ, new Vector3());
  const photoRight = photoT.clone().cross(new Vector3(0, 1, 0)).normalize();
  photo.position.copy(roadPoint(photoZ, new Vector3())).addScaledVector(photoRight, 6.2).setY(1.6);
  photo.lookAt(photo.position.clone().add(photoT));
  photo.rotateY((14 * Math.PI) / 180);
  photo.rotateX((13 * Math.PI) / 180);
  root.add(photo);

  const chase = new PerspectiveCamera(60, 16 / 9, 0.1, 1500);
  root.add(chase);

  const tmp = new Vector3();
  const tangent = new Vector3();
  const sideways = new Vector3();
  const aim = new Matrix4();
  const worldUp = new Vector3(0, 1, 0);
  const placeCar = (metres: number): void => {
    // metres along −Z, right-hand lane
    const z = ROAD_START - 10 - (metres % (ROAD_START - ROAD_END - 60));
    roadTangent(z, tangent);
    sideways.crossVectors(tangent, new Vector3(0, 1, 0)).normalize();
    roadPoint(z, car.position).addScaledVector(sideways, 1.7);
    car.rotation.y = Math.atan2(-tangent.x, -tangent.z);
    chase.position.copy(car.position).addScaledVector(tangent, -7.2).setY(2.4);
    // aim in the root's local frame (Object3D.lookAt expects world coordinates)
    aim.lookAt(chase.position, tmp.copy(car.position).addScaledVector(tangent, 6).setY(1.2), worldUp);
    chase.quaternion.setFromRotationMatrix(aim);
  };
  placeCar(60);

  return {
    root,
    car,
    cameras: { photo, chase },
    placeCar,
    focus(target: Vector3): Vector3 {
      car.updateMatrixWorld();
      return car.getWorldPosition(target);
    },
    stats: { trees: trees.length, leafCards: cardIndex, branches: branchIndex },
  };
}
