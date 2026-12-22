import RAPIER from '@dimforge/rapier3d-compat';
import {
  Box3,
  BoxGeometry,
  CylinderGeometry,
  DataTexture,
  DoubleSide,
  FrontSide,
  Group,
  type Material,
  Matrix4,
  Mesh,
  MeshPhysicalNodeMaterial,
  MeshStandardMaterial,
  Object3D,
  PlaneGeometry,
  Scene,
  TorusGeometry,
  Vector3,
  Vector4,
} from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../src/app/types';
import { createCar } from '../../src/car';
import { CAR } from '../../src/car/config';
import {
  CAR_MATERIAL_NAMES,
  CAR_PART_INFO_KEY,
  CAR_PART_MATRIX_KEY,
  CarModelError,
  DEFAULT_PAINT_COLOR,
  REQUIRED_NODES,
  applyCarMaterials,
  bindCarModel,
  buildProxyModel,
  createCarMaterials,
  resolveCarMaterialName,
} from '../../src/car/model';
import { createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';

// Node built-ins without depending on @types/node (not installed in this project)
interface NodeFs {
  readFileSync(path: URL): Uint8Array;
  statSync(path: URL): { size: number };
  existsSync(path: URL): boolean;
}
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process.getBuiltinModule(
  'node:fs',
) as NodeFs;
const GLB = new URL('../../public/assets/car/strada-car.glb', import.meta.url);
// STRADA_M4_GLB=<path relative to this file, or a file: URL> runs the M4 checks on another car file
const M4_OVERRIDE = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.STRADA_M4_GLB;
const M4_GLB = new URL(M4_OVERRIDE ?? '../../public/assets/car/m4/strada-m4.glb', import.meta.url);
const REQUIRED = ['body', 'canopy_glass', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR', 'cockpit', 'cockpit_camera'];
const MATERIALS = ['paint', 'carbon', 'glass', 'wheel_gold', 'tyre', 'light_front', 'light_rear', 'interior'];
/** every material name the car modellers were given (the M4 uses these) */
const CONTRACT_MATERIALS = [
  'paint',
  'carbon',
  'glass',
  'lens',
  'tyre',
  'wheel_gold',
  'brake_disc',
  'caliper',
  'trim_black',
  'plastic_black',
  'matte_black',
  'grille',
  'dark_chrome',
  'metal_satin',
  'exhaust',
  'mirror',
  'interior',
  'leather',
  'screen',
  'light_front',
  'light_rear',
  'reflector_red',
  'underbody',
];

/**
 * GLTFLoader decodes embedded images with browser APIs (`self.URL`, `createImageBitmap`). Node has
 * neither, and these tests never look at pixels: give the loader a 1 x 1 stand-in image instead,
 * so a car file with embedded textures (the M4) parses here as it does in the browser.
 */
function stubImageDecoding(): void {
  const g = globalThis as unknown as { self?: unknown; createImageBitmap?: unknown };
  g.self ??= globalThis;
  g.createImageBitmap ??= async (): Promise<{ width: number; height: number; close(): void }> => ({ width: 1, height: 1, close() {} });
}

async function loadGlb(url: URL = GLB): Promise<Object3D> {
  stubImageDecoding();
  const buf = fs.readFileSync(url);
  const ab = new Uint8Array(buf).buffer; // a fresh, exact-size ArrayBuffer
  const gltf = await new GLTFLoader().parseAsync(ab, '');
  return gltf.scene;
}

/** an authored (classic glTF) material, as GLTFLoader makes them */
function authored(name: string, color = 0x808080, extra: Partial<MeshStandardMaterial> = {}): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name, color, roughness: 0.5, metalness: 0, side: DoubleSide });
  Object.assign(m, extra);
  return m;
}

interface Synthetic {
  root: Group;
  body: Group;
  cockpit: Group;
  meshes: Record<string, Mesh>;
}

/** A small car that follows the node contract, with authored materials named like a real file's. */
function syntheticCar(): Synthetic {
  const root = new Group();
  const meshes: Record<string, Mesh> = {};
  const add = (parent: Object3D, key: string, mesh: Mesh): Mesh => {
    mesh.name = key;
    parent.add(mesh);
    meshes[key] = mesh;
    return mesh;
  };
  const body = new Group();
  body.name = 'body';
  root.add(body);
  add(body, 'shell', new Mesh(new BoxGeometry(4.6, 0.6, 1.9), authored('paint', 0x0a3020))).position.set(0, 0.6, 0);
  add(body, 'roof', new Mesh(new BoxGeometry(1.6, 0.05, 1.4), authored('carbon'))).position.set(-0.2, 1.3, 0);
  add(body, 'lamp_front', new Mesh(new BoxGeometry(0.05, 0.1, 1.6), authored('light_front'))).position.set(2.3, 0.7, 0);
  add(body, 'lamp_rear', new Mesh(new BoxGeometry(0.05, 0.08, 1.5), authored('light_rear'))).position.set(-2.3, 0.85, 0);
  add(body, 'lamp_cover', new Mesh(new BoxGeometry(0.02, 0.14, 0.4), authored('lens', 0xffffff, { transparent: true, opacity: 0.2 }))).position.set(2.33, 0.7, -0.6);
  add(body, 'kidney', new Mesh(new PlaneGeometry(0.5, 0.3), authored('grille'))).position.set(2.31, 0.6, 0);
  const glass = add(root, 'canopy_glass', new Mesh(new BoxGeometry(1.8, 0.5, 1.5), authored('glass', 0x101010, { transparent: true, opacity: 0.4 })));
  glass.position.set(-0.1, 1.1, 0);
  const cockpit = new Group();
  cockpit.name = 'cockpit';
  root.add(cockpit);
  add(cockpit, 'dash', new Mesh(new BoxGeometry(0.4, 0.2, 1.4), authored('interior'))).position.set(0.6, 0.85, 0);
  add(cockpit, 'seat', new Mesh(new BoxGeometry(0.5, 0.8, 0.5), authored('leather'))).position.set(-0.5, 0.6, -0.37);
  add(cockpit, 'vent', new Mesh(new BoxGeometry(0.02, 0.05, 0.2), authored('metal_satin'))).position.set(0.5, 0.9, 0);
  // the instrument panel faces the driver (its normal points back along -X)
  const panel = add(cockpit, 'cluster', new Mesh(new PlaneGeometry(0.3, 0.12), authored('screen')));
  panel.rotation.y = -Math.PI / 2;
  panel.position.set(0.45, 0.95, -0.37);
  const centre = add(cockpit, 'infotainment', new Mesh(new PlaneGeometry(0.34, 0.14), authored('screen')));
  centre.rotation.y = -Math.PI / 2;
  centre.position.set(0.45, 0.95, 0.05);
  const steering = add(cockpit, 'steering_wheel', new Mesh(new TorusGeometry(0.18, 0.02, 6, 16), authored('leather')));
  steering.position.set(0.25, 0.9, -0.37);
  const eye = new Object3D();
  eye.name = 'cockpit_camera';
  eye.position.set(-0.3, 1.1, -0.37);
  root.add(eye);
  const corners: Record<string, [number, number]> = { FL: [1.43, -0.81], FR: [1.43, 0.81], RL: [-1.43, -0.81], RR: [-1.43, 0.81] };
  for (const [id, [x, z]] of Object.entries(corners)) {
    const wheel = new Group();
    wheel.name = `wheel_${id}`;
    wheel.position.set(x, 0.34, z);
    root.add(wheel);
    // a tyre is a torus round the axle (local Z); the right-hand wheels are a turned copy, as real files have them
    const tyre = add(wheel, `tyre_${id}`, new Mesh(new TorusGeometry(0.26, 0.08, 8, 24), authored('tyre', 0x050505)));
    if (z > 0) tyre.rotation.y = Math.PI;
    add(wheel, `rim_${id}`, new Mesh(new CylinderGeometry(0.2, 0.2, 0.1, 16).rotateX(Math.PI / 2), authored('wheel_m_double_spoke')));
    add(wheel, `disc_${id}`, new Mesh(new CylinderGeometry(0.17, 0.17, 0.02, 16).rotateX(Math.PI / 2), authored('brake_disc')));
    const brake = add(root, `brake_${id}`, new Mesh(new BoxGeometry(0.12, 0.08, 0.05), authored('caliper', 0x1030c0)));
    brake.position.set(x, 0.34, z);
  }
  return { root, body, cockpit, meshes };
}

const materialOf = (mesh: Mesh | undefined): Material => (mesh as Mesh).material as Material;
const isNode = (m: Material): boolean => (m as { isNodeMaterial?: boolean }).isNodeMaterial === true;

beforeAll(async () => {
  await RAPIER.init();
});

describe('car materials (TSL node materials)', () => {
  it('builds a node material for every glb material name', () => {
    const mats = createCarMaterials();
    for (const name of [...MATERIALS, 'trim_black', 'brake_disc', 'caliper', 'mirror', 'screen']) {
      const m = mats.byName.get(name);
      expect(m, name).toBeDefined();
      expect((m as { isNodeMaterial?: boolean }).isNodeMaterial, name).toBe(true);
    }
    expect(mats.paint).toBeInstanceOf(MeshPhysicalNodeMaterial);
    expect(mats.paint.clearcoat).toBe(1);
    expect(mats.paint.clearcoatRoughness).toBeLessThan(0.1);
    expect(mats.paint.normalNode).toBeTruthy(); // metallic flakes
    expect(mats.paint.clearcoatNormalNode).toBeTruthy(); // clear coat stays smooth
    expect(mats.carbon.normalNode).toBeTruthy(); // weave
    expect(mats.glass.transparent).toBe(true);
    expect(mats.glass.opacityNode).toBeTruthy();
    expect(mats.gold.metalness).toBe(1);
    expect(mats.lightFront.emissiveNode).toBeTruthy();
    expect(mats.lightRear.emissiveNode).toBeTruthy();
    mats.dispose();
  });

  it('covers every material name of the car contract, single-sided except the glass', () => {
    const mats = createCarMaterials();
    for (const name of CONTRACT_MATERIALS) {
      expect(resolveCarMaterialName(name), name).toBe(name);
      const m = mats.byName.get(name);
      expect(m, name).toBeDefined();
      expect(isNode(m as Material), name).toBe(true);
      expect((m as Material).side, name).toBe(name === 'glass' ? DoubleSide : FrontSide);
    }
    for (const name of CAR_MATERIAL_NAMES) expect(mats.byName.get(name), name).toBeDefined();
    // the glass adds its reflection and dims what is behind it; it never writes depth
    expect(mats.glass.depthWrite).toBe(false);
    expect(mats.lens.transparent).toBe(true);
    expect(mats.lens.depthWrite).toBe(false);
    // rubber, discs and the cabin have detail of their own
    expect(mats.tyre.normalNode).toBeTruthy();
    expect(mats.disc.roughnessNode).toBeTruthy();
    expect(mats.leather.roughnessNode).toBeTruthy();
    expect(mats.screen.emissiveNode).toBeTruthy();
    mats.dispose();
  });

  it('maps aliases, wheel names and the badge, logo and plate families', () => {
    expect(resolveCarMaterialName('lamp_lens')).toBe('lens');
    expect(resolveCarMaterialName('alu')).toBe('metal_satin');
    expect(resolveCarMaterialName('wheel_gold')).toBe('wheel_gold');
    expect(resolveCarMaterialName('wheel_dark')).toBe('wheel_dark');
    expect(resolveCarMaterialName('wheel_m_double_spoke')).toBe('wheel_dark'); // any new wheel name: the dark M wheel
    expect(resolveCarMaterialName('badge_m4')).toBe('badge');
    expect(resolveCarMaterialName('logo_roundel')).toBe('badge');
    expect(resolveCarMaterialName('plate_rear')).toBe('plate');
    expect(resolveCarMaterialName('Paint.001')).toBe('paint'); // Blender's duplicate suffix
    expect(resolveCarMaterialName('light_front_drl')).toBe('light_front');
    expect(resolveCarMaterialName('something_else')).toBeNull();
  });

  it('changes the paint colour, lamps and wheels at run time', () => {
    const mats = createCarMaterials();
    expect(mats.paintColor).toBe(DEFAULT_PAINT_COLOR);
    mats.setPaintColor('#a01020');
    expect(mats.paintColor).toBe('#a01020');
    expect(mats.headlights).toBe(false);
    mats.setHeadlights(true);
    expect(mats.headlights).toBe(true);
    mats.setIndicators('hazard');
    expect(mats.indicators).toBe('hazard');
    mats.setIndicators('off');
    mats.setReverse(true);
    mats.setPower(false);
    mats.setWheelFinish('silver');
    mats.setCaliperColor('#c08a12');
    mats.setSpeedUnit('mph');
    // the car's telemetry drives the brake and reverse lamps (and the display, in a browser)
    mats.update({ brakeLight: 0.7, reversing: false, speedKmh: 88, gear: 3, rpmLimit01: 0.5 });
    expect(mats.brakeLevel.value).toBeCloseTo(0.7, 6);
    mats.update({ brakeLight: 4 });
    expect(mats.brakeLevel.value).toBe(1);
    expect(mats.emissiveScale.value).toBe(1);
    mats.dispose();
    const custom = createCarMaterials({ paintColor: '#123456', wheelFinish: 'gold' });
    expect(custom.paintColor).toBe('#123456');
    custom.dispose();
  });
});

describe('binding a car (materials by name)', () => {
  it('swaps every authored material for a node material and reports what it found', () => {
    const car = syntheticCar();
    const mats = createCarMaterials();
    const model = bindCarModel(car.root, mats, 'gltf');
    let nonNode = 0;
    car.root.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh && !isNode(mesh.material as Material)) nonNode++;
    });
    expect(nonNode).toBe(0);
    expect(materialOf(car.meshes.shell)).toBe(mats.paint);
    expect(materialOf(car.meshes.roof)).toBe(mats.carbon);
    expect(materialOf(car.meshes.canopy_glass)).toBe(mats.glass);
    expect(materialOf(car.meshes.rim_FL)).toBe(mats.wheelDark);
    const report = mats.report;
    expect(report).not.toBeNull();
    expect(report?.unknown).toEqual([]);
    expect(report?.materials.wheel_m_double_spoke).toBe('wheel_dark');
    expect(report?.missingOptional).toEqual([]);
    expect(report?.meshes).toBe(Object.keys(car.meshes).length);
    // a real caliper colour is the modeller's choice and is kept
    expect(mats.caliper.colorNode).toBeTruthy();
    model.dispose();
  });

  it('lets only the body and the wheels cast shadows', () => {
    const car = syntheticCar();
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    const casts = (key: string): boolean => (car.meshes[key] as Mesh).castShadow;
    for (const key of ['shell', 'roof', 'tyre_FL', 'rim_RR', 'disc_RL']) expect(casts(key), key).toBe(true);
    for (const key of ['canopy_glass', 'dash', 'seat', 'steering_wheel', 'cluster', 'brake_FL', 'lamp_front', 'lamp_rear', 'lamp_cover', 'kidney']) {
      expect(casts(key), key).toBe(false);
    }
    // see-through parts are drawn after the opaque ones, the glass last
    expect((car.meshes.canopy_glass as Mesh).renderOrder).toBeGreaterThan((car.meshes.lamp_cover as Mesh).renderOrder);
    expect((car.meshes.lamp_cover as Mesh).renderOrder).toBeGreaterThan(0);
    expect((car.meshes.shell as Mesh).renderOrder).toBe(0);
    mats.dispose();
  });

  it('gives cabin parts a cabin copy that sees little sky, and keeps one paint', () => {
    const car = syntheticCar();
    const painted = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), authored('paint'));
    painted.name = 'door_card';
    car.cockpit.add(painted);
    const outside = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), authored('metal_satin'));
    car.body.add(outside);
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    expect(painted.material).toBe(mats.paint);
    const cabinMetal = materialOf(car.meshes.vent) as Material & { aoNode: unknown; roughness: number };
    const bodyMetal = outside.material as Material & { aoNode: unknown; roughness: number };
    expect(cabinMetal).not.toBe(bodyMetal);
    expect(bodyMetal).toBe(mats.byName.get('metal_satin'));
    expect(cabinMetal.aoNode).toBeTruthy();
    expect(bodyMetal.aoNode).toBeFalsy();
    expect(cabinMetal.roughness).toBeGreaterThan(bodyMetal.roughness); // no sky mirror inside
    expect(isNode(cabinMetal)).toBe(true);
    mats.dispose();
  });

  it('keeps an unknown material as a node material with its own colour, roughness, metalness and texture', () => {
    const car = syntheticCar();
    const texture = new DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    const odd = authored('mystery_part', 0x336699, { roughness: 0.42, metalness: 0.7, map: texture });
    const part = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), odd);
    car.body.add(part);
    const glow = authored('mystery_glow', 0x000000);
    glow.emissive.set(0x00ff00);
    const lamp = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), glow);
    car.body.add(lamp);
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    const made = part.material as MeshStandardMaterial & { emissiveNode?: unknown };
    expect(isNode(made)).toBe(true);
    expect(made.name).toBe('mystery_part');
    expect(made.color.getHex()).toBe(0x336699);
    expect(made.roughness).toBeCloseTo(0.42, 6);
    expect(made.metalness).toBeCloseTo(0.7, 6);
    expect(made.map).toBe(texture);
    expect(made.side).toBe(FrontSide);
    expect((lamp.material as { emissiveNode?: unknown }).emissiveNode).toBeTruthy(); // follows emissiveScale
    expect(mats.report?.unknown).toEqual(['mystery_glow', 'mystery_part']);
    expect(mats.report?.materials.mystery_part).toBe('authored');
    expect(part.castShadow).toBe(true); // it is part of the body
    mats.dispose();
  });

  it('groups badges, logos and plates, keeps their artwork and shows or hides them together', () => {
    const car = syntheticCar();
    const artwork = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const badge = new Mesh(new PlaneGeometry(0.1, 0.03), authored('badge_m4', 0xffffff, { map: artwork, transparent: true }));
    badge.name = 'badge_m4';
    car.body.add(badge);
    // a node named logo_* whose material has an ordinary name, and a plate that is a group of parts
    const logo = new Mesh(new PlaneGeometry(0.08, 0.08), authored('dark_chrome'));
    logo.name = 'logo_roundel_front';
    car.body.add(logo);
    const plate = new Group();
    plate.name = 'plate_rear';
    const sheet = new Mesh(new PlaneGeometry(0.52, 0.11), authored('plate_white', 0xffffff));
    plate.add(sheet);
    car.body.add(plate);
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    expect(mats.report?.badges).toBe(3);
    const made = badge.material as MeshStandardMaterial;
    expect(isNode(made)).toBe(true);
    expect(made.map).toBe(artwork);
    expect(made.transparent).toBe(false); // a cut-out, not a blend: no sorting against the body
    expect(made.alphaTest).toBeGreaterThan(0);
    expect(made.polygonOffset).toBe(true);
    expect(logo.material).toBe(mats.byName.get('dark_chrome'));
    for (const mesh of [badge, logo, sheet]) expect(mesh.castShadow).toBe(false);
    expect(mats.badgesVisible).toBe(true);
    mats.setBadgesVisible(false);
    expect([badge.visible, logo.visible, sheet.visible]).toEqual([false, false, false]);
    expect((car.meshes.shell as Mesh).visible).toBe(true);
    mats.setBadgesVisible(true);
    expect([badge.visible, logo.visible, sheet.visible]).toEqual([true, true, true]);
    mats.dispose();
  });

  it('keeps the textures a model comes with, each kind of material in its own way', () => {
    const car = syntheticCar();
    const tex = (): DataTexture => new DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    const maps = { dash: tex(), tyre: tex(), tyreNormal: tex(), lamp: tex(), panel: tex(), panelAo: tex(), mesh: tex(), pane: tex(), ui: tex() };
    const set = (key: string, extra: Partial<MeshStandardMaterial>): void => {
      Object.assign(materialOf(car.meshes[key]), extra);
    };
    set('dash', { map: maps.dash });
    // in a file, one material is one object shared by every mesh that uses it
    const rubber = authored('tyre', 0x050505, { map: maps.tyre, normalMap: maps.tyreNormal });
    for (const id of ['FL', 'FR', 'RL', 'RR']) (car.meshes[`tyre_${id}`] as Mesh).material = rubber;
    set('lamp_rear', { emissiveMap: maps.lamp });
    set('shell', { map: tex(), normalMap: maps.panel, aoMap: maps.panelAo });
    set('kidney', { map: maps.mesh, transparent: true });
    set('canopy_glass', { map: maps.pane });
    set('infotainment', { map: maps.ui });
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');

    // 'adopt': the library look wearing the authored colour map (here in its cabin copy)
    const dash = materialOf(car.meshes.dash) as MeshStandardMaterial & { aoNode: unknown };
    expect(dash.map).toBe(maps.dash);
    expect(dash.name).toBe('interior');
    expect(dash.roughness).toBeCloseTo(mats.interior.roughness, 6);
    expect(dash.aoNode).toBeTruthy();
    // 'replace': the procedural tyre gives way to the modeller's sidewall, with the library's gloss
    const tyre = materialOf(car.meshes.tyre_FL) as MeshStandardMaterial & { normalNode: unknown; colorNode: unknown };
    expect(tyre).not.toBe(mats.tyre);
    expect(tyre.map).toBe(maps.tyre);
    expect(tyre.normalMap).toBe(maps.tyreNormal);
    expect(tyre.normalNode).toBeNull();
    expect(tyre.colorNode).toBeNull();
    expect(tyre.roughness).toBeCloseTo(mats.tyre.roughness, 6);
    expect(materialOf(car.meshes.tyre_RR)).toBe(tyre); // one copy per authored material
    expect(mats.report?.tyreRadius[0]).toBeCloseTo(0.34, 3); // still measured
    // 'tint': a wheel keeps the library finish (the dark M wheel) and takes its map only as shading
    const spokes = tex();
    const rim = authored('wheel_m_double_spoke', 0xffffff, { map: spokes });
    const fresh = syntheticCar();
    for (const id of ['FL', 'FR', 'RL', 'RR']) (fresh.meshes[`rim_${id}`] as Mesh).material = rim;
    const freshMats = createCarMaterials();
    bindCarModel(fresh.root, freshMats, 'gltf');
    const tinted = materialOf(fresh.meshes.rim_FL) as MeshStandardMaterial & { colorNode: unknown };
    expect(tinted).not.toBe(freshMats.wheelDark);
    expect(tinted.name).toBe('wheel_dark');
    expect(tinted.map).toBeNull(); // the map is not the colour
    expect(tinted.colorNode).toBeTruthy();
    expect(tinted.colorNode).not.toBe(freshMats.wheelDark.colorNode);
    expect(tinted.metalness).toBe(1);
    freshMats.dispose();
    // 'lamp': the lamp logic lights the artwork up
    const lamp = materialOf(car.meshes.lamp_rear) as MeshStandardMaterial & { emissiveNode: unknown };
    expect(lamp).not.toBe(mats.lightRear);
    expect(lamp.emissiveNode).toBeTruthy();
    expect(lamp.emissiveNode).not.toBe(mats.lightRear.emissiveNode);
    // 'detail': still the one paint, now with the panel normal map and the occlusion map
    expect(materialOf(car.meshes.shell)).toBe(mats.paint);
    expect(mats.paint.aoMap).toBe(maps.panelAo);
    expect(mats.paint.map).toBeNull();
    // a texture with alpha is cut out, not blended
    const kidney = materialOf(car.meshes.kidney) as MeshStandardMaterial;
    expect(kidney.map).toBe(maps.mesh);
    expect(kidney.transparent).toBe(false);
    expect(kidney.alphaTest).toBeGreaterThan(0);
    // glass is always the library's; a screen keeps its picture for when it is at rest
    expect(materialOf(car.meshes.canopy_glass)).toBe(mats.glass);
    expect(materialOf(car.meshes.infotainment)).not.toBe(mats.screen);
    expect(materialOf(car.meshes.cluster)).toBe(mats.screen);
    let nonNode = 0;
    car.root.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh && !isNode(mesh.material as Material)) nonNode++;
    });
    expect(nonNode).toBe(0);
    mats.dispose();
  });

  it('gives every mesh a part frame in metres and measures the tyres in the wheel frame', () => {
    const car = syntheticCar();
    car.root.position.set(12, 3, -7); // wherever the car stands, the frames are relative to it
    car.root.rotation.y = 0.8;
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    for (const id of ['FL', 'FR', 'RL', 'RR']) {
      const tyre = car.meshes[`tyre_${id}`] as Mesh;
      const info = tyre.userData[CAR_PART_INFO_KEY] as Vector4;
      expect(info, id).toBeInstanceOf(Vector4);
      expect(info.x, id).toBeCloseTo(0.34, 3); // radius
      expect(info.y, id).toBeCloseTo(0.18, 3); // bead
      expect(info.z, id).toBeCloseTo(0.08, 3); // half width
      expect(Math.abs(info.w), id).toBeLessThan(1e-6);
      expect(tyre.userData[CAR_PART_MATRIX_KEY], id).toBeInstanceOf(Matrix4);
    }
    expect(mats.report?.tyreRadius.map((r) => Math.round(r * 1000))).toEqual([340, 340, 340, 340]);
    // a body mesh's frame is the car frame: its part matrix is its own offset from the car's origin
    const shell = car.meshes.shell as Mesh;
    const origin = new Vector3().applyMatrix4(shell.userData[CAR_PART_MATRIX_KEY] as Matrix4);
    expect(origin.x).toBeCloseTo(0, 6);
    expect(origin.y).toBeCloseTo(0.6, 6);
    expect(origin.z).toBeCloseTo(0, 6);
    mats.dispose();
  });

  it('lays out the screens from their geometry and picks the one in front of the driver', () => {
    const car = syntheticCar();
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    const cluster = car.meshes.cluster as Mesh;
    const other = car.meshes.infotainment as Mesh;
    const clusterInfo = cluster.userData[CAR_PART_INFO_KEY] as Vector4;
    const otherInfo = other.userData[CAR_PART_INFO_KEY] as Vector4;
    expect(clusterInfo.x).toBe(1); // shows the instruments
    expect(otherInfo.x).toBe(0);
    expect(clusterInfo.y).toBeCloseTo(0.3 / 0.12, 3); // aspect
    // the screen frame spans -1..1 across the face, x to the driver's right (+Z of the car), y up
    const toScreen = cluster.userData[CAR_PART_MATRIX_KEY] as Matrix4;
    const corner = new Vector3(0.15, 0.06, 0).applyMatrix4(toScreen);
    expect(Math.abs(corner.x)).toBeCloseTo(1, 4);
    expect(corner.y).toBeCloseTo(1, 4);
    const rightEdge = new Vector3(-0.15, 0, 0).applyMatrix4(toScreen); // the plane was turned to face the driver
    const leftEdge = new Vector3(0.15, 0, 0).applyMatrix4(toScreen);
    const worldRight = (car.meshes.cluster as Mesh).localToWorld(new Vector3(-0.15, 0, 0)).z;
    const worldLeft = (car.meshes.cluster as Mesh).localToWorld(new Vector3(0.15, 0, 0)).z;
    expect(Math.sign(rightEdge.x - leftEdge.x)).toBe(Math.sign(worldRight - worldLeft));
    expect(mats.report?.screens).toBe(2);
    expect(mats.report?.liveDisplay).toBe(false); // no canvas in Node: the screens show their stand-by look
    mats.dispose();
  });

  it('is safe to apply twice', () => {
    const car = syntheticCar();
    const mats = createCarMaterials();
    bindCarModel(car.root, mats, 'gltf');
    const before = materialOf(car.meshes.vent);
    applyCarMaterials(car.root, mats);
    expect(materialOf(car.meshes.vent)).toBe(before);
    expect(materialOf(car.meshes.shell)).toBe(mats.paint);
    expect(mats.report?.unknown).toEqual([]);
    mats.dispose();
  });
});

describe('robust loading', () => {
  it('names every missing required node in one clear error', () => {
    const car = syntheticCar();
    car.root.remove(car.root.getObjectByName('wheel_RL') as Object3D);
    car.root.remove(car.root.getObjectByName('cockpit_camera') as Object3D);
    const mats = createCarMaterials();
    let error: unknown = null;
    try {
      bindCarModel(car.root, mats, 'gltf', 'Car model "test.glb"');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CarModelError);
    const failure = error as CarModelError;
    expect([...failure.missing].sort()).toEqual(['cockpit_camera', 'wheel_RL']);
    expect(failure.message).toContain('Car model "test.glb"');
    expect(failure.message).toContain('"wheel_RL"');
    expect(failure.message).toContain('"cockpit_camera"');
    expect(failure.message).toContain('wheel_FL'); // lists what the file does have
    expect(REQUIRED_NODES).toEqual(['body', 'cockpit_camera', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR']);
    mats.dispose();
  });

  it('tolerates missing optional parts and reports them', () => {
    const car = syntheticCar();
    for (const name of ['canopy_glass', 'cockpit', 'brake_FL', 'brake_FR', 'brake_RL', 'brake_RR']) {
      car.root.remove(car.root.getObjectByName(name) as Object3D);
    }
    const mats = createCarMaterials();
    const model = bindCarModel(car.root, mats, 'gltf');
    expect(model.steeringWheel).toBeNull();
    expect(model.brakes).toEqual([null, null, null, null]);
    expect(model.wheels).toHaveLength(4);
    expect([...(mats.report?.missingOptional ?? [])].sort()).toEqual(['brake_FL', 'brake_FR', 'brake_RL', 'brake_RR', 'canopy_glass', 'cockpit', 'steering_wheel']);
    model.dispose();
  });

  it('rejects materials that did not come from createCarMaterials()', () => {
    const car = syntheticCar();
    const fake = { ...createCarMaterials() };
    expect(() => applyCarMaterials(car.root, fake)).toThrow(/createCarMaterials/);
  });
});

describe('strada-car.glb', () => {
  it('fits the size budget (<= 6 MB)', () => {
    expect(fs.statSync(GLB).size).toBeLessThanOrEqual(6 * 1024 * 1024);
  });

  it('has the required nodes, materials and pivots in the vehicle frame', async () => {
    const scene = await loadGlb();
    for (const name of REQUIRED) expect(scene.getObjectByName(name), name).toBeTruthy();
    const names = new Set<string>();
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh) for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) names.add(m.name);
    });
    for (const m of MATERIALS) expect(names.has(m), m).toBe(true);

    scene.updateMatrixWorld(true);
    const centre = (n: string): Vector3 => scene.getObjectByName(n)!.getWorldPosition(new Vector3());
    const fl = centre('wheel_FL');
    const fr = centre('wheel_FR');
    const rl = centre('wheel_RL');
    // +X forward, +Y up, +Z right: FL is ahead of RL and to the left (-Z) of FR
    expect(fl.x - rl.x).toBeCloseTo(CAR.wheelbase, 3);
    expect(fr.z - fl.z).toBeCloseTo(CAR.track, 3);
    expect(fl.z).toBeLessThan(0);
    expect(fl.y).toBeCloseTo(CAR.wheelRadius, 3);
    // wheel pivots are at the hub: the wheel's own bounds are centred on its node
    const wb = new Box3().setFromObject(scene.getObjectByName('wheel_FL')!);
    const wc = wb.getCenter(new Vector3());
    expect(wc.distanceTo(fl)).toBeLessThan(0.02);
    expect(wb.max.y - wb.min.y).toBeCloseTo(2 * CAR.wheelRadius, 2);
    // the axle runs along local Z: the wheel is thin in Z, round in X/Y
    expect(wb.max.z - wb.min.z).toBeLessThan(0.4);
    const eye = centre('cockpit_camera');
    expect(eye.y).toBeGreaterThan(0.75);
    expect(eye.y).toBeLessThan(1.0);
    expect(Math.abs(eye.z)).toBeLessThan(0.05);
  }, 60000);

  it('has the target proportions (about 4.7 x 2.0 x 1.07 m)', async () => {
    const scene = await loadGlb();
    const box = new Box3().setFromObject(scene);
    const size = box.getSize(new Vector3());
    expect(size.x).toBeGreaterThan(4.6);
    expect(size.x).toBeLessThan(4.9);
    expect(size.z).toBeGreaterThan(1.95);
    expect(size.z).toBeLessThan(2.1);
    expect(box.max.y).toBeGreaterThan(1.03);
    expect(box.max.y).toBeLessThan(1.11);
    expect(box.min.y).toBeGreaterThan(-0.01); // sits on the ground plane
  }, 60000);

  it('binds as a CarModel with node materials applied', async () => {
    const scene = await loadGlb();
    const mats = createCarMaterials();
    const model = bindCarModel(scene, mats, 'gltf');
    expect(model.wheels).toHaveLength(4);
    expect(model.steeringWheel).toBeTruthy();
    let nonNode = 0;
    let doubleSided = 0;
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (!(m as { isNodeMaterial?: boolean }).isNodeMaterial) nonNode++;
        if (m.side === DoubleSide && m !== mats.glass) doubleSided++;
      }
    });
    expect(nonNode).toBe(0);
    expect(doubleSided).toBe(0);
    expect(mats.report?.unknown).toEqual([]);
    expect(mats.report?.tyreRadius.every((r) => Math.abs(r - CAR.wheelRadius) < 0.01)).toBe(true);
    // FPV anchor looks forward (+X): its local -Z maps to +X
    const dir = new Vector3(0, 0, -1).applyQuaternion(model.cockpitAnchor.quaternion);
    expect(dir.x).toBeCloseTo(1, 6);
    model.dispose();
  }, 60000);
});

// The M4 arrives from the car team as public/assets/car/m4/strada-m4.glb; until then this is skipped.
describe.runIf(fs.existsSync(M4_GLB))('strada-m4.glb', () => {
  it('binds with node materials, single-sided except the glass, only the body and wheels casting shadows', async () => {
    const scene = await loadGlb(M4_GLB);
    const mats = createCarMaterials();
    const model = bindCarModel(scene, mats, 'gltf', 'strada-m4.glb');
    const report = mats.report;
    expect(report).not.toBeNull();
    // a name the library does not know still renders (the authored-material fallback), but it has
    // not been given the tuned look: say so here, where whoever adds the file will see it
    if (report && report.unknown.length > 0) {
      console.warn(`strada-m4.glb: material names not in the car library (drawn as authored): ${report.unknown.join(', ')}`);
    }
    let nonNode = 0;
    let doubleSided = 0;
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (!isNode(m)) nonNode++;
        if (m.side === DoubleSide && m !== mats.glass) doubleSided++;
      }
      if (mesh.castShadow) {
        let underBodyOrWheel = false;
        for (let p: Object3D | null = mesh; p !== null; p = p.parent) if (p.name === 'body' || /^wheel_(FL|FR|RL|RR)$/.test(p.name)) underBodyOrWheel = true;
        expect(underBodyOrWheel, mesh.name).toBe(true);
      }
    });
    expect(nonNode).toBe(0);
    expect(doubleSided).toBe(0);
    expect(report?.shadowCasters).toBeGreaterThan(0);
    // the paint, the glass and the wheels of the contract are there
    expect(Object.values(report?.materials ?? {})).toContain('paint');
    // tyres that were found measure like a road car's
    for (const r of report?.tyreRadius ?? []) if (r > 0) expect(r > 0.28 && r < 0.42, `tyre radius ${r}`).toBe(true);
    model.dispose();
  }, 120000);
});

describe('createCar', () => {
  it('spawns on the road, steps with the physics and syncs wheel visuals', async () => {
    const physics = createFlatPhysics(RAPIER);
    const scene = new Scene();
    const car = await createCar({ scene, physics, road: createStraightRoad(), spawnDistance: 30, proxyModel: true });
    expect(car.source).toBe('proxy');
    expect(scene.children).toContain(car.model);
    for (let i = 0; i < 240; i++) {
      car.step({ ...NEUTRAL_CONTROLS, throttle: 0.5 }, PHYSICS_DT);
      physics.step();
    }
    car.syncVisual(1);
    const s = car.state();
    expect(s.speedMps).toBeGreaterThan(3);
    expect(car.model.position.x).toBeCloseTo(car.visualState().position.x, 6);
    // wheels sit at their hard points minus the suspension length, and spin as the car rolls
    const fl = car.model.getObjectByName('wheel_FL')!;
    expect(fl.position.x).toBeCloseTo(CAR.front.x, 6);
    expect(Math.abs(fl.position.y - CAR.wheelRadius)).toBeLessThan(0.03);
    expect(Math.abs(fl.quaternion.z)).toBeGreaterThan(1e-3);
    car.resetTo(80);
    expect(car.model.position.x).toBeCloseTo(80, 3);
    car.dispose();
    expect(scene.children).not.toContain(car.model);
  }, 60000);

  it('builds a stand-in with every required node', () => {
    const mats = createCarMaterials();
    const root = buildProxyModel(mats);
    for (const name of REQUIRED) expect(root.getObjectByName(name), name).toBeTruthy();
    // the stand-in binds like a real file, with the library's own materials left in place
    const model = bindCarModel(root, mats, 'proxy');
    expect((root.getObjectByName('body') as Mesh).material).toBe(mats.paint);
    expect(model.source).toBe('proxy');
    model.dispose();
  });
});
