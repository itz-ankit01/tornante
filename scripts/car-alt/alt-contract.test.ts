/**
 * Contract test for the ALTERNATIVE car (public/assets/car/alt/strada-car-alt.glb).
 * Mirrors tests/unit/car.model.test.ts and binds the glb with the game's own bindCarModel().
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Box3, type Mesh, type Object3D, Quaternion, Vector3 } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { describe, expect, it } from 'vitest';
import { CAR, WHEEL_IDS } from '../../src/car/config';
import { STEERING_COLUMN_AXIS, bindCarModel, createCarMaterials } from '../../src/car/model';

const GLB = resolve(__dirname, '../../public/assets/car/alt/strada-car-alt.glb');
const REQUIRED = ['body', 'canopy_glass', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR', 'cockpit', 'cockpit_camera'];
const MATERIALS = ['paint', 'carbon', 'glass', 'wheel_gold', 'tyre', 'light_front', 'light_rear', 'interior'];

async function loadGlb(): Promise<Object3D> {
  const buf = readFileSync(GLB);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const gltf = await new GLTFLoader().parseAsync(ab, '');
  return gltf.scene;
}

function materialNames(scene: Object3D): Set<string> {
  const names = new Set<string>();
  scene.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh) for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) names.add(m.name);
  });
  return names;
}

describe('strada-car-alt.glb', () => {
  it('fits the size budget (<= 12 MB) and carries no textures', () => {
    const buf = readFileSync(GLB);
    expect(statSync(GLB).size).toBeLessThanOrEqual(12 * 1024 * 1024);
    const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8'));
    expect(json.images ?? []).toHaveLength(0);
    expect(json.extensionsRequired ?? []).toHaveLength(0);
    expect(String(json.asset.copyright)).toContain('Max Hordin');
    expect(String(json.asset.copyright)).toContain('CC BY 4.0');
  });

  it('has the required nodes, materials and pivots in the vehicle frame', async () => {
    const scene = await loadGlb();
    for (const name of REQUIRED) expect(scene.getObjectByName(name), name).toBeTruthy();
    const names = materialNames(scene);
    for (const m of MATERIALS) expect(names.has(m), m).toBe(true);

    scene.updateMatrixWorld(true);
    const centre = (n: string): Vector3 => scene.getObjectByName(n)!.getWorldPosition(new Vector3());
    const fl = centre('wheel_FL');
    const fr = centre('wheel_FR');
    const rl = centre('wheel_RL');
    const rr = centre('wheel_RR');
    // +X forward, +Y up, +Z right: FL is ahead of RL and to the left (-Z) of FR
    expect(fl.x - rl.x).toBeCloseTo(CAR.wheelbase, 3);
    expect(fr.x - rr.x).toBeCloseTo(CAR.wheelbase, 3);
    expect(fr.z - fl.z).toBeCloseTo(CAR.track, 3);
    expect(rr.z - rl.z).toBeCloseTo(CAR.track, 3);
    expect(fl.x).toBeCloseTo(CAR.front.x, 3);
    expect(rl.x).toBeCloseTo(CAR.rear.x, 3);
    expect(fl.z).toBeLessThan(0);
    for (const id of WHEEL_IDS) {
      const node = scene.getObjectByName(`wheel_${id}`)!;
      const c = centre(`wheel_${id}`);
      expect(c.y, id).toBeCloseTo(CAR.wheelRadius, 3);
      // the game writes position and quaternion every frame: the rest pose must be the identity, at the root
      expect(node.parent, id).toBe(scene);
      expect(node.quaternion.angleTo(new Quaternion()), id).toBeLessThan(1e-6);
      expect(node.scale.distanceTo(new Vector3(1, 1, 1)), id).toBeLessThan(1e-6);
      // pivot at the hub: bounds centred on the node, round in X/Y, thin along the axle (local Z)
      const wb = new Box3().setFromObject(node);
      expect(wb.getCenter(new Vector3()).distanceTo(c), id).toBeLessThan(0.02);
      expect(wb.max.y - wb.min.y, id).toBeCloseTo(2 * CAR.wheelRadius, 2);
      expect(wb.max.x - wb.min.x, id).toBeCloseTo(2 * CAR.wheelRadius, 2);
      expect(wb.max.z - wb.min.z, id).toBeLessThan(0.4);
      // calipers: own node at the hub, so they can steer without spinning
      const brake = scene.getObjectByName(`brake_${id}`)!;
      expect(brake, `brake_${id}`).toBeTruthy();
      expect(brake.parent, `brake_${id}`).toBe(scene);
      expect(brake.getWorldPosition(new Vector3()).distanceTo(c), `brake_${id}`).toBeLessThan(1e-4);
      expect(brake.quaternion.angleTo(new Quaternion()), `brake_${id}`).toBeLessThan(1e-6);
    }
    // driver's eye: left seat of a two-seater (the hero car is central), at a sane height
    const eye = centre('cockpit_camera');
    expect(eye.y).toBeGreaterThan(0.75);
    expect(eye.y).toBeLessThan(1.05);
    expect(eye.z).toBeLessThan(-0.2);
    expect(eye.z).toBeGreaterThan(-0.6);
    // steering wheel: pivot on the hub, in front of the driver, rest pose = identity
    const sw = scene.getObjectByName('steering_wheel')!;
    expect(sw).toBeTruthy();
    expect(sw.quaternion.angleTo(new Quaternion())).toBeLessThan(1e-6);
    const hub = sw.getWorldPosition(new Vector3());
    expect(Math.abs(hub.z - eye.z)).toBeLessThan(0.03);
    expect(hub.x - eye.x).toBeGreaterThan(0.35);
    expect(hub.x - eye.x).toBeLessThan(0.8);
    // its mesh is a disc around the game's column axis: thin along the axis, wide across
    const axis = STEERING_COLUMN_AXIS.clone().normalize();
    let along = [Infinity, -Infinity];
    let across = 0;
    sw.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      const pos = mesh.geometry.getAttribute('position');
      const v = new Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld).sub(hub);
        const a = v.dot(axis);
        along = [Math.min(along[0]!, a), Math.max(along[1]!, a)];
        across = Math.max(across, v.clone().addScaledVector(axis, -a).length());
      }
    });
    expect(across).toBeGreaterThan(0.15);
    expect(across).toBeLessThan(0.24);
    expect(along[1]! - along[0]!).toBeLessThan(0.16);
  });

  it('has believable proportions and sits on the ground', async () => {
    const scene = await loadGlb();
    const box = new Box3().setFromObject(scene);
    const size = box.getSize(new Vector3());
    expect(size.x).toBeGreaterThan(4.4);
    expect(size.x).toBeLessThan(4.7);
    expect(size.z).toBeGreaterThan(1.95);
    expect(size.z).toBeLessThan(2.1);
    expect(box.max.y).toBeLessThan(1.3);
    expect(box.min.y).toBeGreaterThan(-0.005);
    expect(box.min.y).toBeLessThan(0.005);
    // symmetric about the centreline, centred between the axles' track
    expect(Math.abs(box.max.z + box.min.z)).toBeLessThan(0.02);
    const body = new Box3().setFromObject(scene.getObjectByName('body')!);
    expect(body.min.y).toBeGreaterThan(0.06); // ride height
    expect(body.min.y).toBeLessThan(0.1);
  });

  it('binds with the game binder: node materials for every contract name, wheels, brakes, steering', async () => {
    const scene = await loadGlb();
    const before = materialNames(scene);
    const model = bindCarModel(scene, createCarMaterials(), 'gltf');
    expect(model.wheels).toHaveLength(4);
    expect(model.brakes.filter(Boolean)).toHaveLength(4);
    expect(model.steeringWheel).toBeTruthy();
    const kept: string[] = [];
    let swapped = 0;
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if ((m as { isNodeMaterial?: boolean }).isNodeMaterial) swapped++;
        else if (!kept.includes(m.name)) kept.push(m.name);
      }
    });
    expect(swapped).toBeGreaterThan(0);
    // every contract material was swapped for the game's node material ...
    for (const m of MATERIALS) expect(kept.includes(m), m).toBe(false);
    // ... and the extra ones stay as authored in the glb
    for (const m of kept) expect(before.has(m), m).toBe(true);
    console.log('[alt] materials kept as authored (not known to the game):', kept.sort().join(', '));
    const dir = new Vector3(0, 0, -1).applyQuaternion(model.cockpitAnchor.quaternion);
    expect(dir.x).toBeCloseTo(1, 6);
    model.dispose();
  });
});
