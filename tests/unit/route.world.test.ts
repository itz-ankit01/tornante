import { beforeAll, describe, expect, it, vi } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import { DataTexture, Scene, Texture } from 'three/webgpu';
import type { AssetLoader, PhysicsContext } from '../../src/app/types';
import { LAKE_GENERATED, LAKE_SECTIONS, SCENE_LAKE } from '../../src/config/scene-lake';
import { buildLakeWorld, LAKE_VIEW_DISTANCE, type LakeLamp, type LakeWorld } from '../../src/route';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

/** A loader that hands out empty textures: the world is built without a GPU or a network. */
const fakeAssets = (asked: string[]): AssetLoader => ({
  texture: async (id: string) => { asked.push(id); const t = new Texture(); t.name = id; return t; },
  hdr: async () => new DataTexture(new Float32Array(4), 1, 1),
  gltf: async () => { throw new Error('no models in this test'); },
  onProgress: () => undefined,
  startStreaming: () => undefined,
});

describe('the lake world (without the roadside kit and the planting)', () => {
  let world: LakeWorld;
  let physics: PhysicsContext;
  let scene: Scene;
  const asked: string[] = [];
  const progress: [number, string][] = [];
  let lampsGiven: readonly LakeLamp[] = [];

  beforeAll(async () => {
    await RAPIER.init();
    const rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    physics = { RAPIER, world: rapierWorld, step: () => rapierWorld.step() };
    scene = new Scene();
    world = await buildLakeWorld({
      scene, physics, sceneData: SCENE_LAKE, assets: fakeAssets(asked), tier: 'low',
      onProgress: (f, label) => progress.push([f, label]),
      createLamps: (lamps) => { lampsGiven = lamps; },
      skip: { dressing: true, flora: true, scenery: true },
    });
    physics.step();
  }, 300_000);

  const castDown = (x: number, z: number, from: number): number | null => {
    const hit = physics.world.castRay(new RAPIER.Ray({ x, y: from, z }, { x: 0, y: -1, z: 0 }), 60, true);
    return hit ? from - hit.timeOfImpact : null;
  };

  it('satisfies the world handle and says what the scene needs', () => {
    expect(world.road.closed).toBe(true);
    expect(world.road.length).toBeCloseTo(LAKE_GENERATED.length, 0);
    expect(world.viewDistance).toBe(LAKE_VIEW_DISTANCE);
    expect(scene.children).toContain(world.root);
    expect(() => world.update(1 / 60, { x: 0, y: 10, z: 0 })).not.toThrow();
    expect(world.dressing).toBeNull();
    expect(world.flora).toBeNull();
  });

  it('reports progress from start to finish and asks for its own scanned materials only', () => {
    expect(progress.length).toBeGreaterThan(5);
    for (let i = 1; i < progress.length; i++) expect(progress[i]![0]).toBeGreaterThanOrEqual(progress[i - 1]![0]);
    expect(progress[progress.length - 1]![0]).toBe(1);
    expect(asked.length).toBe(13);
    expect(new Set(asked)).toEqual(new Set(world.stats().textureIds));
    expect(asked).toContain('asphalt_02/diff');
    expect(asked).toContain('road_detail/nr');
  });

  it('gives the physics a road to drive all the way round: no holes, nothing floating', () => {
    const road = world.road;
    let checked = 0;
    for (let d = 1; d < road.length; d += 9) {
      const s = road.sample(d);
      for (const lateral of [-2.9, -1.2, 0.4, 1.7, 3.1]) {
        const x = s.position.x + s.right.x * lateral, z = s.position.z + s.right.z * lateral;
        // from just above the road, so the hill over the tunnel is not what the ray meets
        const y = castDown(x, z, s.position.y + 2);
        expect(y, `no ground under the road at ${d} m, ${lateral} m`).not.toBeNull();
        expect(Math.abs(y! - world.ground.pavedHeight(s.position.y, lateral))).toBeLessThan(0.05);
        expect(world.heightAt(x, z)).toBeCloseTo(y!, 1);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(2500);
    expect(world.stats().terrain.colliderTriangles).toBeGreaterThan(50_000);
  });

  it('carries the collider out over the shoulders and the verge, and not under the viaduct', () => {
    const road = world.road;
    const bench = world.ground.bench;
    for (const d of [120, 700, 1300, 3000, 4700]) {
      const s = road.sample(d);
      for (const side of [-1, 1]) {
        const lateral = side * (bench + 6);
        const x = s.position.x + s.right.x * lateral, z = s.position.z + s.right.z * lateral;
        const ground = world.ground.heightAt(x, z);
        const y = castDown(x, z, ground + 20);
        expect(y).not.toBeNull();
        expect(Math.abs(y! - ground)).toBeLessThan(0.35);
      }
    }
    const mid = road.sample((LAKE_GENERATED.viaduct.from + LAKE_GENERATED.viaduct.to) / 2);
    // beside the deck there is only air and water
    expect(castDown(mid.position.x + mid.right.x * 9, mid.position.z + mid.right.z * 9, mid.position.y + 2)).toBeNull();
  });

  it('knows its sections, the tunnel and its lights', () => {
    expect(world.sections.map((s) => s.name)).toEqual(LAKE_SECTIONS.map((s) => s.name));
    expect(world.sectionAt(10).id).toBe('riva-levante');
    expect(world.sectionAt(LAKE_GENERATED.viaduct.from + 5).id).toBe('valmora');
    expect(world.sectionAt(world.road.length + 10).id).toBe('riva-levante');
    const { tunnel } = LAKE_GENERATED;
    expect(world.enclosureAt(tunnel.from - 5)).toBe(0);
    expect(world.enclosureAt((tunnel.from + tunnel.to) / 2)).toBe(1);
    expect(world.enclosureAt(tunnel.from + 4)).toBeGreaterThan(0);
    expect(world.enclosureAt(tunnel.from + 4)).toBeLessThan(1);
    expect(world.lamps.length).toBeGreaterThan(60);
    expect(lampsGiven).toBe(world.lamps);
  });

  it('builds terrain meshes with finite geometry and frees them again', () => {
    const stats = world.stats();
    expect(stats.terrain.tiles).toBeGreaterThan(10);
    expect(stats.terrain.triangles).toBeGreaterThan(100_000);
    expect(stats.terrain.triangles).toBeLessThan(450_000);
    expect(stats.road.chunks).toBeGreaterThan(20);
    let meshes = 0, bad = 0;
    world.root.traverse((o) => {
      const g = (o as { geometry?: { attributes: { position?: { array: ArrayLike<number> } }; boundingSphere: { radius: number } | null } }).geometry;
      if (!g?.attributes.position) return;
      meshes++;
      const p = g.attributes.position.array;
      for (let i = 0; i < p.length; i += 97) if (!Number.isFinite(p[i]!)) bad++;
      if (!(g.boundingSphere && Number.isFinite(g.boundingSphere.radius))) bad++;
    });
    expect(meshes).toBeGreaterThan(60);
    expect(bad).toBe(0);
    world.dispose();
    expect(scene.children).not.toContain(world.root);
  });
});
