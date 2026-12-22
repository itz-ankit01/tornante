/**
 * Contract test of the BMW M4 Competition (public/assets/car/m4/strada-m4.glb and spec.json).
 *
 * Parses the glb, checks nodes, pivots, frame, dimensions and material names against the game's car contract
 * and the real car's figures, binds it with the game's own binder (src/car/model.ts, read only) and validates
 * the spec with the game's own parser (src/car/spec.ts).
 *
 *   PATH="$PWD/tools/node/bin:$PATH" npx vitest run --config scripts/car-m4/vitest.config.ts
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Box3, DoubleSide, type Material, type Mesh, type Object3D, Quaternion, Vector3 } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { describe, expect, it } from 'vitest';
import { bindCarModel, createCarMaterials, resolveCarMaterialName } from '../../src/car/model';
import { validateCarSpec } from '../../src/car/spec';
import { type GltfJson, stripImages } from './glb-node';

const ROOT = resolve(__dirname, '../..');
const GLB = resolve(ROOT, process.env.STRADA_M4_GLB ?? 'public/assets/car/m4/strada-m4.glb');
const SPEC = resolve(GLB, '../spec.json');

/** BMW M4 Competition coupe (G82): the maker's figures */
const REAL = { length: 4.794, width: 1.887, height: 1.393, wheelbase: 2.857, trackFront: 1.617, trackRear: 1.605, tyreRadiusFront: 0.33755, tyreRadiusRear: 0.3395 };
const WHEELS = ['FL', 'FR', 'RL', 'RR'] as const;
const CONTRACT_NODES = ['body', 'canopy_glass', 'cockpit', 'steering_wheel', 'cockpit_camera', ...WHEELS.map((id) => `wheel_${id}`), ...WHEELS.map((id) => `brake_${id}`)];
const EMBLEMS = ['logo_roundel_front', 'logo_roundel_rear', 'logo_roundel_steering', 'badge_m4_grille', 'badge_m4_boot', 'badge_m_gill_L', 'badge_m_gill_R',
  'badge_sill_L', 'badge_sill_R', 'badge_m_steering', 'badge_m_console', 'badge_m_seat_L', 'badge_m_seat_R', 'badge_caliper_FL', 'badge_caliper_FR',
  'plate_front', 'plate_rear', ...WHEELS.map((id) => `logo_wheel_cap_${id}`), ...WHEELS.map((id) => `badge_wheel_m_${id}`)];
/** disc diameters of the carbon-ceramic brakes, the ones that come with gold calipers */
const REAL_DISC = { F: 0.4, R: 0.38 };
const LIBRARY_NAMES = ['paint', 'carbon', 'glass', 'lens', 'tyre', 'brake_disc', 'caliper', 'trim_black', 'plastic_black', 'matte_black', 'grille', 'dark_chrome',
  'metal_satin', 'exhaust', 'mirror', 'interior', 'leather', 'screen', 'light_front', 'light_rear', 'light_brake', 'light_indicator', 'light_reverse', 'reflector_red'];

interface Spec {
  lengthM: number;
  widthM: number;
  heightM: number;
  wheelbaseM: number;
  trackFrontM: number;
  trackRearM: number;
  tyreRadiusFrontM: number;
  tyreRadiusRearM: number;
  wheelCentres: Record<(typeof WHEELS)[number], [number, number, number]>;
  cockpitCamera: [number, number, number];
  steeringWheel: { pivot: [number, number, number]; axis: [number, number, number] };
  materials: string[];
  triangles: number;
  glbBytes: number;
}

const present = existsSync(GLB);
const file = present ? readFileSync(GLB) : new Uint8Array();
const parts = present ? stripImages(file) : null;
const json = (parts?.json ?? {}) as GltfJson;
const spec = (present && existsSync(SPEC) ? JSON.parse(readFileSync(SPEC, 'utf8')) : {}) as Spec;

async function loadScene(): Promise<Object3D> {
  const gltf = await new GLTFLoader().parseAsync((parts as { glb: ArrayBuffer }).glb, '');
  gltf.scene.updateMatrixWorld(true);
  return gltf.scene;
}

const worldPosition = (scene: Object3D, name: string): Vector3 => (scene.getObjectByName(name) as Object3D).getWorldPosition(new Vector3());
const materialNames = (): string[] => json.materials.map((m) => String(m.name));
const triangles = (): number => json.meshes.reduce((sum, mesh) => sum + mesh.primitives.reduce((s, p) => s + (json.accessors[p.indices]?.count ?? 0) / 3, 0), 0);

describe.runIf(present)('strada-m4.glb: the file', () => {
  it('is within the weight budget and carries its own textures', () => {
    expect(statSync(GLB).size).toBeLessThanOrEqual(10.5 * 1024 * 1024);
    expect(triangles()).toBeLessThanOrEqual(300_000);
    expect(triangles()).toBeGreaterThan(150_000);
    // self-contained: every image is inside the file
    expect((json.images ?? []).length).toBeGreaterThan(10);
    for (const image of json.images ?? []) {
      expect(image.uri, image.name).toBeUndefined();
      expect(image.bufferView, image.name).toBeTypeOf('number');
      expect(['image/png', 'image/jpeg', 'image/webp']).toContain(image.mimeType);
    }
    // nothing the game's loader cannot read without a decoder of its own
    expect(json.extensionsRequired ?? []).toEqual([]);
    for (const ext of json.extensionsUsed ?? []) expect(['KHR_materials_clearcoat', 'KHR_materials_emissive_strength', 'KHR_texture_transform', 'KHR_mesh_quantization']).toContain(ext);
    expect(String(json.asset.copyright)).toContain('M4_G82_TND');
  });

  it('has the contract nodes at the root, the emblems and the plates on parts of their own', () => {
    const names = new Set(json.nodes.map((n) => n.name));
    for (const name of [...CONTRACT_NODES, ...EMBLEMS]) expect(names.has(name), name).toBe(true);
    const roots = json.scenes[0]!.nodes.map((i) => json.nodes[i]!.name).sort();
    expect(roots).toEqual(['body', 'brake_FL', 'brake_FR', 'brake_RL', 'brake_RR', 'canopy_glass', 'cockpit', 'cockpit_camera', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR']);
    // every emblem mesh has a material of the badge, logo or plate family (a plate holder is plain plastic under a plate_ node)
    const parent = new Map<number, number>();
    json.nodes.forEach((node, i) => node.children?.forEach((c) => parent.set(c, i)));
    json.nodes.forEach((node, i) => {
      if (node.mesh === undefined) return;
      let badge = false;
      for (let at: number | undefined = i; at !== undefined; at = parent.get(at)) if (/^(badge|logo|plate)_/.test(json.nodes[at]!.name)) badge = true;
      const used = json.meshes[node.mesh]!.primitives.map((p) => String(json.materials[p.material]!.name));
      for (const material of used) {
        if (/^(badge|logo|plate)_/.test(material)) expect(badge, `${material} on ${node.name}`).toBe(true);
      }
    });
    expect(materialNames().filter((n) => /^(badge|logo)_/.test(n)).length).toBeGreaterThanOrEqual(2);
    expect(materialNames().filter((n) => /^plate_/.test(n))).toHaveLength(1);
  });

  it('names every material from the game library and keeps only the glass double-sided', () => {
    const names = materialNames();
    for (const name of names) expect(resolveCarMaterialName(name), name).not.toBeNull();
    const resolved = new Set(names.map((n) => resolveCarMaterialName(n)));
    for (const name of LIBRARY_NAMES) expect(resolved.has(name as never), name).toBe(true);
    expect(names.some((n) => /^wheel_/.test(n))).toBe(true);
    expect(names.filter((n) => resolveCarMaterialName(n) === 'paint')).toEqual(['paint']); // one paint: the colour changes at run time
    for (const material of json.materials) {
      const lib = resolveCarMaterialName(String(material.name));
      expect(Boolean(material.doubleSided), String(material.name)).toBe(lib === 'glass');
      if (material.alphaMode === 'BLEND') expect(['glass', 'lens', 'lens_smoke']).toContain(lib);
    }
    expect([...new Set(names)].sort()).toEqual([...spec.materials].sort());
  });
});

describe.runIf(present)('strada-m4.glb: frame, pivots and size', () => {
  it('stands in the vehicle frame on its wheels: +X forward, +Y up, +Z right, origin under mid-wheelbase', async () => {
    const scene = await loadScene();
    const c = Object.fromEntries(WHEELS.map((id) => [id, worldPosition(scene, `wheel_${id}`)])) as Record<(typeof WHEELS)[number], Vector3>;
    // wheelbase, centred on the origin; left wheels at -Z
    expect(c.FL.x - c.RL.x).toBeCloseTo(REAL.wheelbase, 3);
    expect(c.FR.x - c.RR.x).toBeCloseTo(REAL.wheelbase, 3);
    expect(c.FL.x + c.RL.x).toBeCloseTo(0, 3);
    expect(c.FL.z).toBeLessThan(0);
    expect(c.RL.z).toBeLessThan(0);
    expect(c.FL.z + c.FR.z).toBeCloseTo(0, 3);
    expect(c.RL.z + c.RR.z).toBeCloseTo(0, 3);
    // one tyre radius per axle, from the real tyre sizes (275/35 R19 and 285/30 R20)
    expect(c.FL.y).toBeCloseTo(REAL.tyreRadiusFront, 3);
    expect(c.FR.y).toBeCloseTo(REAL.tyreRadiusFront, 3);
    expect(c.RL.y).toBeCloseTo(REAL.tyreRadiusRear, 3);
    expect(c.RR.y).toBeCloseTo(REAL.tyreRadiusRear, 3);
    for (const id of WHEELS) {
      const node = scene.getObjectByName(`wheel_${id}`) as Object3D;
      const centre = c[id];
      // the game writes position and quaternion every frame: rest pose identity, a child of the root
      expect(node.parent, id).toBe(scene);
      expect(node.quaternion.angleTo(new Quaternion()), id).toBeLessThan(1e-6);
      expect(node.scale.distanceTo(new Vector3(1, 1, 1)), id).toBeLessThan(1e-6);
      // pivot at the hub: the wheel is round about its node in X/Y and thin along the axle (local Z)
      const box = new Box3().setFromObject(node);
      const radius = id.startsWith('F') ? REAL.tyreRadiusFront : REAL.tyreRadiusRear;
      expect(box.getCenter(new Vector3()).distanceTo(centre), id).toBeLessThan(0.02);
      expect(box.max.y - box.min.y, id).toBeCloseTo(2 * radius, 3);
      expect(box.max.x - box.min.x, id).toBeCloseTo(2 * radius, 3);
      expect(box.max.z - box.min.z, id).toBeLessThan(0.32);
      expect(box.min.y, id).toBeCloseTo(0, 3); // on the ground
      // the caliper node shares the hub pivot, so it can steer without spinning
      const brake = scene.getObjectByName(`brake_${id}`) as Object3D;
      expect(brake.parent, `brake_${id}`).toBe(scene);
      expect(brake.getWorldPosition(new Vector3()).distanceTo(centre), `brake_${id}`).toBeLessThan(1e-5);
      expect(brake.quaternion.angleTo(new Quaternion()), `brake_${id}`).toBeLessThan(1e-6);
      const caliper = new Box3().setFromObject(brake);
      expect(caliper.getCenter(new Vector3()).distanceTo(centre), `brake_${id}`).toBeLessThan(radius); // inside the wheel
      // the disc turns with the wheel, has its real diameter and stays inside the rim; the caliper reaches just past its edge
      const disc = node.children.find((c) => /__disc$/.test(c.name));
      expect(disc, `disc of wheel_${id}`).toBeDefined();
      const discBox = new Box3().setFromObject(disc as Object3D);
      const discDiameter = id.startsWith('F') ? REAL_DISC.F : REAL_DISC.R;
      // (in the source file the disc sits about 12 mm above the axle: a wheel that wobbles when it turns)
      const discCentre = discBox.getCenter(new Vector3());
      expect(Math.hypot(discCentre.x - centre.x, discCentre.y - centre.y), `disc of wheel_${id} is centred on the axle`).toBeLessThan(0.0005);
      // the face one sees through the spokes (the outboard one) has the real diameter
      const discVertices = (disc as Mesh).geometry.getAttribute('position');
      const outboard = Math.sign(centre.z);
      let faceZ = -Infinity;
      for (let i = 0; i < discVertices.count; i++) faceZ = Math.max(faceZ, outboard * discVertices.getZ(i));
      let faceRadius = 0;
      let discRadius = 0;
      for (let i = 0; i < discVertices.count; i++) {
        const r = Math.hypot(discVertices.getX(i), discVertices.getY(i));
        discRadius = Math.max(discRadius, r);
        if (outboard * discVertices.getZ(i) > faceZ - 0.001) faceRadius = Math.max(faceRadius, r);
      }
      expect(2 * faceRadius, `disc of wheel_${id}`).toBeCloseTo(discDiameter, 3);
      expect(2 * discRadius, `disc of wheel_${id}`).toBeLessThan(discDiameter * 1.04);
      expect(discBox.max.y - discBox.min.y, `disc of wheel_${id} is round`).toBeGreaterThan(discDiameter * 0.99);
      expect(discBox.max.x - discBox.min.x, `disc of wheel_${id} is round`).toBeGreaterThan(discDiameter * 0.99);
      // rims and tyres too: every part that turns is centred on the axle
      for (const part of node.children) {
        if (!/__(wheel|wheel_face|tyre)$/.test(part.name)) continue;
        const c = new Box3().setFromObject(part).getCenter(new Vector3());
        expect(Math.hypot(c.x - centre.x, c.y - centre.y), `${part.name} is centred on the axle`).toBeLessThan(0.0005);
      }
      const rimRadius = ((id.startsWith('F') ? 19 : 20) * 0.0254) / 2;
      const reach = Math.max(caliper.max.y - centre.y, centre.y - caliper.min.y, caliper.max.x - centre.x, centre.x - caliper.min.x);
      expect(reach, `brake_${id}`).toBeGreaterThan(discDiameter / 2);
      expect(reach, `brake_${id}`).toBeLessThan(rimRadius);
    }
  }, 120000);

  it('has the size of the real car to within a few millimetres per metre', async () => {
    const scene = await loadScene();
    const shell = new Box3().setFromObject(scene.getObjectByName('body') as Object3D);
    const size = shell.getSize(new Vector3());
    // against the maker's figures (the report lists each deviation exactly)
    expect(Math.abs(size.x / REAL.length - 1)).toBeLessThan(0.01);
    expect(Math.abs(shell.max.y / REAL.height - 1)).toBeLessThan(0.015);
    expect(Math.abs(spec.widthM / REAL.width - 1)).toBeLessThan(0.01);
    expect(Math.abs(spec.trackFrontM / REAL.trackFront - 1)).toBeLessThan(0.03);
    expect(Math.abs(spec.trackRearM / REAL.trackRear - 1)).toBeLessThan(0.03);
    // the spec says what the file is
    expect(size.x).toBeCloseTo(spec.lengthM, 3);
    expect(shell.max.y).toBeCloseTo(spec.heightM, 3);
    expect(Math.abs(shell.max.z + shell.min.z)).toBeLessThan(0.01); // symmetric about the centreline
    expect(new Box3().setFromObject(scene).min.y).toBeCloseTo(0, 3);
    for (const id of WHEELS) {
      const p = worldPosition(scene, `wheel_${id}`);
      const s = spec.wheelCentres[id];
      expect(p.distanceTo(new Vector3(s[0], s[1], s[2])), id).toBeLessThan(2e-4);
    }
    expect(spec.wheelCentres.FR[2] - spec.wheelCentres.FL[2]).toBeCloseTo(spec.trackFrontM, 3);
    expect(spec.wheelCentres.RR[2] - spec.wheelCentres.RL[2]).toBeCloseTo(spec.trackRearM, 3);
    expect(spec.triangles).toBe(triangles());
    expect(spec.glbBytes).toBe(statSync(GLB).size);
  }, 120000);

  it("puts the driver's eye in the left seat looking forward, and the steering wheel on its column", async () => {
    const scene = await loadScene();
    const eye = worldPosition(scene, 'cockpit_camera');
    expect(eye.distanceTo(new Vector3(...spec.cockpitCamera))).toBeLessThan(2e-4);
    expect(eye.z).toBeLessThan(-0.25); // left-hand drive
    expect(eye.z).toBeGreaterThan(-0.5);
    expect(eye.y).toBeGreaterThan(1.0);
    expect(eye.y).toBeLessThan(1.25);
    const camera = scene.getObjectByName('cockpit_camera') as Object3D;
    const forward = new Vector3(0, 0, -1).applyQuaternion(camera.getWorldQuaternion(new Quaternion()));
    expect(forward.x).toBeCloseTo(1, 5);
    // the eye is inside the glasshouse and under the roof
    const glass = new Box3().setFromObject(scene.getObjectByName('canopy_glass') as Object3D);
    expect(glass.containsPoint(eye)).toBe(true);

    const wheel = scene.getObjectByName('steering_wheel') as Object3D;
    expect(wheel.parent?.name).toBe('cockpit');
    expect(wheel.quaternion.angleTo(new Quaternion())).toBeLessThan(1e-6);
    const hub = wheel.getWorldPosition(new Vector3());
    expect(hub.distanceTo(new Vector3(...spec.steeringWheel.pivot))).toBeLessThan(2e-4);
    expect(Math.abs(hub.z - eye.z)).toBeLessThan(0.03); // straight ahead of the driver
    expect(hub.x - eye.x).toBeGreaterThan(0.4);
    expect(hub.x - eye.x).toBeLessThan(0.7);
    // the rim is a disc around the column axis the spec gives: thin along it, a steering wheel's radius across
    const axis = new Vector3(...spec.steeringWheel.axis).normalize();
    expect(axis.x).toBeLessThan(-0.8); // towards the driver
    expect(axis.y).toBeGreaterThan(0.2); // and raked
    let across = 0;
    let lo = Infinity;
    let hi = -Infinity;
    const v = new Vector3();
    wheel.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      const position = mesh.geometry.getAttribute('position');
      for (let i = 0; i < position.count; i++) {
        v.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).sub(hub);
        const along = v.dot(axis);
        lo = Math.min(lo, along);
        hi = Math.max(hi, along);
        across = Math.max(across, v.addScaledVector(axis, -along).length());
      }
    });
    expect(across).toBeGreaterThan(0.17);
    expect(across).toBeLessThan(0.21);
    expect(hi - lo).toBeLessThan(0.2);
  }, 120000);
});

describe.runIf(present)('strada-m4.glb: in the game', () => {
  it('binds with the game binder: every name known, tyres measured, emblems grouped, screens found', async () => {
    const scene = await loadScene();
    const materials = createCarMaterials();
    const model = bindCarModel(scene, materials, 'gltf', 'strada-m4.glb');
    const report = materials.report;
    expect(report).not.toBeNull();
    expect(report?.unknown).toEqual([]);
    expect(report?.missingOptional).toEqual([]);
    expect(model.wheels).toHaveLength(4);
    expect(model.brakes.filter(Boolean)).toHaveLength(4);
    expect(model.steeringWheel).toBeTruthy();
    expect(report?.tyreRadius[0]).toBeCloseTo(REAL.tyreRadiusFront, 3);
    expect(report?.tyreRadius[1]).toBeCloseTo(REAL.tyreRadiusFront, 3);
    expect(report?.tyreRadius[2]).toBeCloseTo(REAL.tyreRadiusRear, 3);
    expect(report?.tyreRadius[3]).toBeCloseTo(REAL.tyreRadiusRear, 3);
    expect(report?.badges).toBeGreaterThanOrEqual(EMBLEMS.length);
    expect(report?.screens).toBeGreaterThanOrEqual(3);
    let nonNode = 0;
    let doubleSided = 0;
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      for (const m of (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Material[]) {
        if (!(m as { isNodeMaterial?: boolean }).isNodeMaterial) nonNode++;
        if (m.side === DoubleSide && m !== materials.glass) doubleSided++;
      }
      if (mesh.castShadow) {
        let underBodyOrWheel = false;
        for (let p: Object3D | null = mesh; p !== null; p = p.parent) if (p.name === 'body' || /^wheel_(FL|FR|RL|RR)$/.test(p.name)) underBodyOrWheel = true;
        expect(underBodyOrWheel, mesh.name).toBe(true);
      }
    });
    expect(nonNode).toBe(0);
    expect(doubleSided).toBe(0);
    // the emblems and plates can be switched off together
    materials.setBadgesVisible(false);
    expect((scene.getObjectByName('logo_roundel_front') as Object3D).children.every((c) => !c.visible)).toBe(true);
    expect((scene.getObjectByName('body__paint') as Object3D).visible).toBe(true);
    model.dispose();
  }, 120000);

  it('has a spec the game accepts, with the real M4 Competition figures', () => {
    const report = validateCarSpec(JSON.parse(readFileSync(SPEC, 'utf8')));
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    const s = report.spec!;
    expect(s.name).toBe('BMW M4 Competition');
    expect(s.asset).toBe('assets/car/m4/strada-m4.glb');
    expect(s.wheelbaseM).toBe(REAL.wheelbase);
    expect([s.powerKw, s.torqueNm, s.massKg, s.redlineRpm, s.topSpeedKmh, s.finalDrive]).toEqual([375, 650, 1725, 7200, 290, 3.154]);
    expect(s.drivetrain).toBe('RWD');
    expect(s.gearRatios).toEqual([5.0, 3.2, 2.143, 1.72, 1.314, 1.0, 0.822, 0.64]);
    expect(s.weightFront).toBeCloseTo(0.52, 6);
    expect(s.tyreRadiusM).toBeCloseTo((REAL.tyreRadiusFront + REAL.tyreRadiusRear) / 2, 4);
  });
});
