import RAPIER from '@dimforge/rapier3d-compat';
import { type Material, type Mesh, type Object3D, Scene } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT, type Vec3 } from '../../src/app/types';
import { createCar } from '../../src/car';
import {
  DAMAGE,
  type DamageImpact,
  type DamageModel,
  bodyShapeFromSpec,
  createDamageModel,
  dentSize,
  displacementAt,
  distanceToSegment,
  lampCorners,
  partCap,
} from '../../src/car/damage';
import { createDamageFx } from '../../src/car/damage-fx';
import { DAMAGE_DEFORM_KEY, installDamageLook } from '../../src/car/damage-look';
import { CAR_PART_ZONE_KEY, bindCarModel, buildProxyModel, createCarMaterials } from '../../src/car/model';
import { HYPERCAR_SPEC, parseCarSpec } from '../../src/car/spec';
import { createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';

interface NodeFs {
  readFileSync(path: URL): Uint8Array;
  existsSync(path: URL): boolean;
}
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process.getBuiltinModule('node:fs') as NodeFs;
const M4_GLB = new URL('../../public/assets/car/m4/strada-m4.glb', import.meta.url);
const M4_SPEC = new URL('../../public/assets/car/m4/spec.json', import.meta.url);

const m4Spec = () => {
  const text = new TextDecoder().decode(fs.readFileSync(M4_SPEC));
  return parseCarSpec(JSON.parse(text) as unknown);
};
const shape = () => bodyShapeFromSpec(fs.existsSync(M4_SPEC) ? m4Spec() : HYPERCAR_SPEC);

/** a hit as the impact detector reports it (the car pushed along `push`, at `point`) */
const hit = (zone: DamageImpact['zone'], strength01: number, point: Vec3, push: Vec3): DamageImpact => ({ zone, strength01, localPoint: point, localNormal: push });
const front = (strength: number, z = 0): DamageImpact => hit('front', strength, { x: 2.2, y: 0.5, z }, { x: -1, y: 0, z: 0 });
/** a hit on a front corner at an angle: the car pushed back and away from that side */
const corner = (strength: number, z: number): DamageImpact => hit('front', strength, { x: 2.2, y: 0.5, z }, { x: -0.8, y: 0, z: -0.6 * Math.sign(z) });
const rear = (strength: number, z = 0): DamageImpact => hit('rear', strength, { x: -2.4, y: 0.6, z }, { x: 1, y: 0, z: 0 });
const left = (strength: number, x = 0): DamageImpact => hit('left', strength, { x, y: 0.6, z: -0.95 }, { x: 0, y: 0, z: 1 });

const deepest = (m: DamageModel): number => Math.max(0, ...m.dents.map((d) => d.depth));

beforeAll(async () => {
  await RAPIER.init();
});

describe('damage model: dents', () => {
  it('dents in proportion to the hit, never beyond what the part can take', () => {
    const light = dentSize('front', 0.1);
    const medium = dentSize('front', 0.35);
    const heavy = dentSize('front', 0.75);
    const wreck = dentSize('front', 1);
    expect(light.depth).toBeGreaterThan(0.01);
    expect(light.depth).toBeLessThan(0.04);
    expect(medium.depth).toBeGreaterThan(light.depth * 2.5);
    expect(heavy.depth).toBeGreaterThan(medium.depth * 1.8);
    expect(wreck.depth).toBeLessThanOrEqual(DAMAGE.capFront + 1e-9);
    expect(light.radius).toBeLessThan(heavy.radius);
    expect(light.crumple).toBe(0);
    expect(heavy.crumple).toBeGreaterThan(0.9);
    // doors and the roof are shallow whatever the hit
    expect(dentSize('side', 1).depth).toBeLessThanOrEqual(DAMAGE.capSide + 1e-9);
    expect(dentSize('top', 1).depth).toBeLessThanOrEqual(DAMAGE.capTop + 1e-9);
  });

  it('puts the dent on the body where it was hit, pushing the way the car was pushed', () => {
    const s = shape();
    const m = createDamageModel(s);
    expect(m.noteImpact(corner(0.4, -0.5))).toBe(true);
    const d = m.dents[0]!;
    expect(d.part).toBe('front');
    expect(d.centre.x).toBeCloseTo(s.front, 6);
    expect(d.centre.z).toBeCloseTo(-0.5, 6);
    expect(d.push.x).toBeCloseTo(-0.8, 6);
    // a square hit on a flat face crushes across the front, not at the one corner the solver names
    const square = createDamageModel(s);
    square.noteImpact(front(0.4, -0.5));
    expect(Math.abs(square.dents[0]!.centre.z)).toBeLessThan(0.2);
    m.noteImpact(left(0.3, 0.2));
    const side = m.dents[1]!;
    expect(side.part).toBe('side');
    expect(side.centre.z).toBeCloseTo(-s.halfWidth, 6);
    expect(side.push.z).toBeCloseTo(1, 6);
  });

  it('ignores a touch and the underbody', () => {
    const m = createDamageModel(shape());
    expect(m.noteImpact(front(0.01))).toBe(false);
    expect(m.noteImpact(hit('bottom', 0.8, { x: 0, y: 0.1, z: 0 }, { x: 0, y: 1, z: 0 }))).toBe(false);
    expect(m.noteImpact(hit('front', 0.5, { x: Number.NaN, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }))).toBe(false);
    expect(m.dents).toHaveLength(0);
    expect(m.version).toBe(0);
  });

  it('adds up: a second hit on the same place deepens it, within the limit, and the list stays short', () => {
    const m = createDamageModel(shape());
    m.noteImpact(front(0.3));
    const once = deepest(m);
    m.noteImpact(front(0.3, 0.05));
    expect(m.dents).toHaveLength(1);
    expect(deepest(m)).toBeGreaterThan(once * 1.5);
    for (let i = 0; i < 40; i++) m.noteImpact(front(0.9, (i % 5) * 0.1 - 0.2));
    expect(deepest(m)).toBeLessThanOrEqual(DAMAGE.capFront + 1e-9);
    // hits all round the car: never more dents than the GPU reads
    for (let i = 0; i < 30; i++) {
      m.noteImpact(left(0.4, -2 + i * 0.15));
      m.noteImpact(rear(0.5, (i % 3) * 0.3 - 0.3));
    }
    expect(m.dents.length).toBeLessThanOrEqual(DAMAGE.maxDents);
    for (const d of m.dents) expect(d.depth).toBeLessThanOrEqual(partCap(d.part) + 1e-9);
    expect(m.total01).toBeGreaterThan(0.9);
    expect(m.total01).toBeLessThanOrEqual(1);
  });

  it('never moves the body into the wheel arches or deeper than the cabin may go', () => {
    const s = shape();
    const m = createDamageModel(s);
    for (let i = 0; i < 12; i++) {
      m.noteImpact(left(1, -1.6 + i * 0.3));
      m.noteImpact(front(1, -0.8 + i * 0.15));
      m.noteImpact(hit('right', 1, { x: 1.43, y: 0.5, z: 0.95 }, { x: 0, y: 0, z: -1 }));
    }
    // round each wheel at the arch's radius: nothing moves
    for (const w of s.wheels) {
      for (let a = 0; a < 360; a += 15) {
        const r = s.tyreRadius + 0.02;
        const p = { x: w.x + r * Math.cos((a * Math.PI) / 180), y: w.y + r * Math.sin((a * Math.PI) / 180), z: w.z + Math.sign(w.z) * 0.12 };
        const d = displacementAt(m, p);
        expect(Math.hypot(d.x, d.y, d.z), `arch ${a}°`).toBeLessThan(1e-6);
      }
    }
    // the doors and the roof move a few centimetres at most; the bumpers a lot
    for (const x of [-0.6, 0, 0.5]) {
      const door = displacementAt(m, { x, y: 0.6, z: -s.halfWidth });
      expect(Math.hypot(door.x, door.y, door.z)).toBeLessThanOrEqual(DAMAGE.capSide + 1e-9);
    }
    const bumper = displacementAt(m, { x: s.front, y: 0.5, z: 0 });
    expect(Math.hypot(bumper.x, bumper.y, bumper.z)).toBeGreaterThan(0.2);
    expect(Math.hypot(bumper.x, bumper.y, bumper.z)).toBeLessThanOrEqual(DAMAGE.capFront + 1e-9);
    // the far side of the car from a dent does not move
    const fresh = createDamageModel(s);
    fresh.noteImpact(left(0.6, 0));
    const far = displacementAt(fresh, { x: 0, y: 0.6, z: s.halfWidth });
    expect(Math.hypot(far.x, far.y, far.z)).toBeLessThan(1e-9);
  });

  it('packs the dents for the GPU: centre, radius, push × depth, crumple', () => {
    const m = createDamageModel(shape());
    m.noteImpact(front(0.5, 0.2));
    const data = m.packDents(new Float32Array(DAMAGE.maxDents * 8));
    const d = m.dents[0]!;
    expect(data[0]).toBeCloseTo(d.centre.x, 5);
    expect(data[3]).toBeCloseTo(d.radius, 5);
    expect(data[4]).toBeCloseTo(-d.depth, 5);
    expect(data[7]).toBeCloseTo(d.crumple, 5);
    expect(Array.from(data.slice(8)).every((v) => v === 0)).toBe(true);
  });
});

describe('damage model: lamps, glass, smoke and fire', () => {
  it('breaks the lamps at the corner that was hit, by how hard', () => {
    const s = shape();
    const corners = lampCorners(s);
    const fl = corners[0]!;
    const m = createDamageModel(s);
    m.noteImpact(corner(0.1, fl.z));
    expect(m.lamps[0]).toBeLessThan(DAMAGE.lampCracked);
    m.noteImpact(corner(0.4, fl.z));
    expect(m.lamps[0]).toBeGreaterThanOrEqual(DAMAGE.lampDead);
    // the other front corner is only touched, the rear not at all
    expect(m.lamps[1]).toBeLessThan(DAMAGE.lampCracked);
    expect(m.lamps[2]).toBe(0);
    expect(m.lamps[3]).toBe(0);
    // a hard square hit at the middle of the front takes out both headlights
    const square = createDamageModel(s);
    square.noteImpact(front(0.75, 0));
    expect(square.lamps[0]).toBeGreaterThanOrEqual(DAMAGE.lampDead);
    expect(square.lamps[1]).toBeGreaterThanOrEqual(DAMAGE.lampDead);
    // a rear hit, the tail lamps
    const back = createDamageModel(s);
    back.noteImpact(rear(0.5, corners[3]!.z));
    expect(back.lamps[3]).toBeGreaterThanOrEqual(DAMAGE.lampDead);
    expect(back.lamps[0]).toBe(0);
  });

  it('cracks the windscreen only after a very hard front hit (or a blow to the roof)', () => {
    const s = shape();
    const m = createDamageModel(s);
    m.noteImpact(front(0.4));
    expect(m.crack).toBe(0);
    m.noteImpact(front(0.7, 0.4));
    expect(m.crack).toBeGreaterThan(0.5);
    expect(m.crackPan).toBeGreaterThan(0);
    const roof = createDamageModel(s);
    roof.noteImpact(hit('top', 0.3, { x: -0.3, y: 1.4, z: 0 }, { x: 0, y: -1, z: 0 }));
    expect(roof.crack).toBeGreaterThan(0.3);
    const side = createDamageModel(s);
    side.noteImpact(left(1));
    expect(side.crack).toBe(0);
  });

  it('steams from the bonnet once the front is badly damaged, and burns only after a severe crash', () => {
    const s = shape();
    const light = createDamageModel(s);
    light.noteImpact(front(0.3));
    expect(light.smoke01).toBe(0);
    const heavy = createDamageModel(s);
    heavy.noteImpact(front(0.75));
    expect(heavy.smoke01).toBeGreaterThan(0.5);
    heavy.step(10);
    expect(heavy.fire01).toBe(0);
    const severe = createDamageModel(s);
    severe.noteImpact(front(0.95));
    severe.step(DAMAGE.fireDelay * 0.5);
    expect(severe.fire01).toBe(0); // it takes a moment to catch
    severe.step(DAMAGE.fireDelay + DAMAGE.fireGrow);
    expect(severe.fire01).toBe(1);
    // a door can take any hit without a fire
    const doors = createDamageModel(s);
    for (let i = 0; i < 5; i++) doors.noteImpact(left(1, i * 0.2));
    doors.step(30);
    expect(doors.fire01).toBe(0);
  });
});

describe('damage model: scrapes and repair', () => {
  const along = (x: number, impulse = 40, speed = 15): Parameters<DamageModel['noteScrape']>[0] => ({
    point: { x, y: 0.55, z: -0.94 },
    normal: { x: 0, y: 0, z: 1 },
    slideSpeed: speed,
    slideDir: { x: -1, y: 0, z: 0 },
    impulse,
  });

  it('draws a band of scratches along the side that slid along a rail, stronger the longer and harder', () => {
    const m = createDamageModel(shape());
    expect(m.noteScrape(along(1.8, 40, 0.5))).toBe(false); // too slow: a lean, not a scrape
    expect(m.noteScrape(along(1.8, 1))).toBe(false); // too light
    for (let i = 0; i < 120; i++) m.noteScrape(along(1.8 - i * 0.02));
    expect(m.scrapes).toHaveLength(1);
    const s = m.scrapes[0]!;
    expect(s.outward.z).toBeCloseTo(-1, 6);
    expect(Math.abs(s.along.x)).toBeCloseTo(1, 6);
    expect(s.to.x - s.from.x).toBeGreaterThan(2);
    expect(s.intensity).toBeGreaterThan(0.5);
    expect(distanceToSegment({ x: 0, y: 0.55, z: -0.94 }, s.from, s.to)).toBeLessThan(0.02);
    // the other side is a band of its own
    m.noteScrape({ ...along(0), point: { x: 0, y: 0.55, z: 0.94 }, normal: { x: 0, y: 0, z: -1 } });
    expect(m.scrapes).toHaveLength(2);
    for (let i = 0; i < 40; i++) m.noteScrape({ ...along(0), point: { x: -2 + (i % 8) * 0.5, y: 0.3 + (i % 3) * 0.3, z: (i % 2 === 0 ? 1 : -1) * 0.94 }, normal: { x: 0, y: 0, z: i % 2 === 0 ? -1 : 1 } });
    expect(m.scrapes.length).toBeLessThanOrEqual(DAMAGE.maxScrapes);
    const packed = m.packScrapes(new Float32Array(DAMAGE.maxScrapes * 16));
    expect(packed[7]).toBeCloseTo(m.scrapes[0]!.intensity, 5);
    expect(Math.abs(packed[12]!)).toBeCloseTo(1, 5);
  });

  it('is repaired by R: everything as new, and the view hears of it', () => {
    const m = createDamageModel(shape());
    m.noteImpact(front(0.95));
    m.noteImpact(rear(0.6));
    for (let i = 0; i < 30; i++) m.noteScrape(along(1 - i * 0.05));
    m.step(20);
    expect(m.fire01).toBe(1);
    const before = m.version;
    m.repair();
    expect(m.version).toBeGreaterThan(before);
    expect(m.dents).toHaveLength(0);
    expect(m.scrapes).toHaveLength(0);
    expect([...m.lamps]).toEqual([0, 0, 0, 0]);
    expect(m.crack).toBe(0);
    expect(m.smoke01).toBe(0);
    expect(m.fire01).toBe(0);
    expect(m.total01).toBe(0);
    m.step(30);
    expect(m.fire01).toBe(0); // a repaired car does not catch fire later
  });
});

// ---------------------------------------------------------------------------------------------
// The look and the car
// ---------------------------------------------------------------------------------------------

function stubImageDecoding(): void {
  const g = globalThis as unknown as { self?: unknown; createImageBitmap?: unknown };
  g.self ??= globalThis;
  g.createImageBitmap ??= async (): Promise<{ width: number; height: number; close(): void }> => ({ width: 1, height: 1, close() {} });
}

const materialsOf = (mesh: Mesh): Material[] => (Array.isArray(mesh.material) ? mesh.material : [mesh.material]);
const hasPosition = (m: Material): boolean => (m as unknown as { positionNode: unknown }).positionNode != null;

describe('damage look (TSL)', () => {
  it('dents every material of the body and the glass, never the cabin or the wheels, on the stand-in', () => {
    const mats = createCarMaterials();
    const root = buildProxyModel(mats);
    bindCarModel(root, mats, 'proxy');
    const look = installDamageLook(root, bodyShapeFromSpec(HYPERCAR_SPEC));
    expect(look.report.meshes).toBe(2); // body box and canopy glass
    expect(look.report.paint).toBe(1);
    expect(look.report.glass).toBe(1);
    expect(look.report.skipped).toEqual([]);
    expect(hasPosition(mats.paint)).toBe(true);
    expect(hasPosition(mats.glass)).toBe(true);
    expect(hasPosition(mats.tyre)).toBe(false);
    expect(hasPosition(mats.interior)).toBe(false);
    expect(mats.paint.clearcoatNode).toBeTruthy(); // scratches dull the clear coat
    // the uniforms follow the model, and go back to nothing on a repair
    const m = createDamageModel(bodyShapeFromSpec(HYPERCAR_SPEC));
    m.noteImpact(front(0.6));
    look.update(m);
    expect(look.uniforms.active.value).toBe(1);
    expect(look.uniforms.dentB[0]!.x).toBeLessThan(-0.05);
    expect(look.uniforms.lamps.value.x).toBeGreaterThan(0);
    m.repair();
    look.update(m);
    expect(look.uniforms.active.value).toBe(0);
    expect(look.uniforms.dentB[0]!.x).toBe(0);
    look.dispose();
  });

  it.runIf(fs.existsSync(M4_GLB))('installs on the M4: body, lamps, lenses and the windscreen, nothing in the cabin', async () => {
    stubImageDecoding();
    const buf = fs.readFileSync(M4_GLB);
    const gltf = await new GLTFLoader().parseAsync(new Uint8Array(buf).buffer, '');
    const scene = gltf.scene as unknown as Object3D;
    const mats = createCarMaterials();
    const model = bindCarModel(scene, mats, 'gltf', 'strada-m4.glb');
    const look = installDamageLook(scene, shape());
    const r = look.report;
    expect(r.skipped).toEqual([]);
    expect(r.paint).toBe(1);
    expect(r.lamps).toBeGreaterThanOrEqual(4);
    expect(r.lenses).toBeGreaterThanOrEqual(2);
    expect(r.glass).toBe(1);
    expect(r.trim).toBeGreaterThanOrEqual(4);
    // the windscreen faces forward and up, in front of the driver
    expect(r.windscreen).not.toBeNull();
    expect(r.windscreen!.normal.x).toBeGreaterThan(0.4);
    expect(r.windscreen!.normal.y).toBeGreaterThan(0.3);
    expect(r.windscreen!.centre.x).toBeGreaterThan(0);
    expect(r.windscreen!.halfWidth).toBeGreaterThan(0.5);
    let cabin = 0;
    let body = 0;
    scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      const zone = mesh.userData[CAR_PART_ZONE_KEY] as string;
      if (zone === 'body' || zone === 'glass') {
        body++;
        expect(mesh.userData[DAMAGE_DEFORM_KEY], mesh.name).toBe(1);
        for (const m of materialsOf(mesh)) expect(hasPosition(m), `${mesh.name} ${m.name}`).toBe(true);
      } else {
        expect(mesh.userData[DAMAGE_DEFORM_KEY], mesh.name).toBeUndefined();
        if (zone === 'cabin') cabin++;
      }
    });
    expect(body).toBe(r.meshes);
    expect(cabin).toBeGreaterThan(10);
    model.dispose();
  }, 120000);

  it('keeps the effects drawn from the start (compiled with the scene) and empties them on clear', () => {
    const scene = new Scene();
    const fx = createDamageFx(scene);
    expect(fx.meshes).toHaveLength(4);
    for (const m of fx.meshes) {
      expect(scene.children).toContain(m);
      expect(m.count).toBe(1);
      expect(m.frustumCulled).toBe(false);
      expect(m.castShadow).toBe(false);
    }
    const car = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } as unknown as Parameters<typeof fx.update>[1];
    fx.sparks({ x: 0, y: 0.5, z: -1 }, { x: 20, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 20, 1, 0.1);
    expect(fx.live.sparks).toBeGreaterThan(20);
    fx.update(1 / 60, car, { x: 20, y: 0, z: 0 }, { smoke01: 1, fire01: 1, front: 2.2 });
    fx.update(0.5, car, { x: 0, y: 0, z: 0 }, { smoke01: 1, fire01: 1, front: 2.2 });
    expect(fx.live.smoke).toBeGreaterThan(0);
    expect(fx.live.flames).toBeGreaterThan(0);
    // sparks (and the embers a fire throws up) die out in about a second
    for (let i = 0; i < 80; i++) fx.update(1 / 60, car, { x: 0, y: 0, z: 0 }, { smoke01: 0, fire01: 0, front: 2.2 });
    expect(fx.live.sparks).toBe(0);
    // a hit throws pieces that fall and lie on the road
    fx.debris({ x: 2, y: 0.5, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, 0.8, 0, { x: 0.01, y: 0.1, z: 0.05 }, 0.25);
    expect(fx.live.debris).toBeGreaterThan(20);
    for (let i = 0; i < 180; i++) fx.update(1 / 60, car, { x: 0, y: 0, z: 0 }, { smoke01: 0, fire01: 0, front: 2.2 });
    expect(fx.live.debris).toBeGreaterThan(20); // still lying there after 3 s
    fx.view({ x: 0, y: 1, z: 0 }, true);
    expect(fx.meshes[1]!.renderOrder).toBeLessThan(8);
    fx.view({ x: 0, y: 1, z: 0 }, false);
    expect(fx.meshes[1]!.renderOrder).toBeGreaterThan(10);
    fx.clear();
    fx.update(1 / 60, car, { x: 0, y: 0, z: 0 }, { smoke01: 0, fire01: 0, front: 2.2 });
    expect(fx.live).toEqual({ sparks: 0, smoke: 0, flames: 0, debris: 0 });
    for (const m of fx.meshes) expect(m.count).toBe(1);
    fx.dispose();
    expect(scene.children).toHaveLength(0);
  });
});

describe('the car dents when it crashes, scrapes along a wall, and R repairs it', () => {
  it('dents its front in a crash into a wall', async () => {
    const physics = createFlatPhysics(RAPIER);
    // a wall across the road 45 m ahead
    physics.world.createCollider(physics.RAPIER.ColliderDesc.cuboid(0.5, 1.5, 6).setTranslation(75.5, 1.5, 0));
    const scene = new Scene();
    const car = await createCar({ scene, physics, road: createStraightRoad(), spawnDistance: 30, proxyModel: true });
    const hits: number[] = [];
    car.onImpact((h) => hits.push(h.strength01));
    for (let i = 0; i < 900 && car.damage.model.dents.length === 0; i++) {
      car.step({ ...NEUTRAL_CONTROLS, throttle: 1 }, PHYSICS_DT);
      physics.step();
    }
    car.syncVisual(1);
    expect(hits.length).toBeGreaterThan(0);
    const d = car.damage.model.dents[0];
    expect(d).toBeDefined();
    expect(d!.part).toBe('front');
    expect(d!.push.x).toBeLessThan(-0.7);
    expect(car.damage.total01).toBeGreaterThan(0);
    car.resetTo(30);
    expect(car.damage.model.dents).toHaveLength(0);
    expect(car.damage.total01).toBe(0);
    car.dispose();
  }, 60000);

  it('scrapes its side along a wall it slides against, with sparks', async () => {
    const physics = createFlatPhysics(RAPIER);
    // a long wall just off the car's left side (the road runs along +X; the car's left is -Z)
    const scene = new Scene();
    const car = await createCar({ scene, physics, road: createStraightRoad(), spawnDistance: 30, proxyModel: true });
    const z = car.state().position.z;
    physics.world.createCollider(physics.RAPIER.ColliderDesc.cuboid(200, 0.6, 0.25).setTranslation(230, 0.6, z - HYPERCAR_SPEC.widthM / 2 - 0.35));
    let sparks = 0;
    for (let i = 0; i < 1200; i++) {
      // full throttle and steer gently left into the wall
      car.step({ ...NEUTRAL_CONTROLS, throttle: 1, steer: i > 240 ? 0.25 : 0 }, PHYSICS_DT);
      physics.step();
      if (i % 2 === 0) car.syncVisual(1);
      sparks = Math.max(sparks, car.damage.fx?.live.sparks ?? 0);
    }
    const scrapes = car.damage.model.scrapes;
    expect(scrapes.length).toBeGreaterThan(0);
    const s = scrapes[0]!;
    expect(s.outward.z).toBeLessThan(-0.7); // on the left side
    expect(s.intensity).toBeGreaterThan(0.1);
    expect(sparks).toBeGreaterThan(0);
    car.resetTo(30);
    expect(car.damage.model.scrapes).toHaveLength(0);
    car.dispose();
  }, 60000);
});
