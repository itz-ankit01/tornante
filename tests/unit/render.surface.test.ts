import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Scene } from 'three/webgpu';
import { surfaceRoughnessSource, writesSurface } from '../../src/render/gbuffer';
import { markWetSurface, RENDER_HINTS, WET_SURFACE_KEY, WET_SURFACE_MAX_ROUGHNESS } from '../../src/render/surface-hints';
import { cascadeSplits, dueThisFrame, staggerPhases } from '../../src/render/math';
import { QUALITY_TIERS } from '../../src/config/quality';
import { findVehicle, measureVehicle } from '../../src/render/context';

describe('surface attachment rules', () => {
  it('opaque and alpha-tested materials own their pixels; glows and decals do not', () => {
    expect(writesSurface({})).toBe(true);
    expect(writesSurface({ transparent: false, depthWrite: false })).toBe(true);
    // glass that writes depth still owns the pixel
    expect(writesSurface({ transparent: true, depthWrite: true })).toBe(true);
    expect(writesSurface({ transparent: true, depthWrite: false })).toBe(false);
  });

  it('only standard and physical materials reflect; a clear coat reflects with its own roughness', () => {
    expect(surfaceRoughnessSource({})).toBe('none');
    expect(surfaceRoughnessSource({ isMeshStandardNodeMaterial: true })).toBe('base');
    expect(surfaceRoughnessSource({ isMeshStandardMaterial: true })).toBe('base');
    expect(surfaceRoughnessSource({ isMeshStandardNodeMaterial: true, isMeshPhysicalNodeMaterial: true, clearcoat: 0 })).toBe('base');
    expect(surfaceRoughnessSource({ isMeshStandardNodeMaterial: true, isMeshPhysicalNodeMaterial: true, clearcoat: 1 })).toBe('clearcoat');
    expect(surfaceRoughnessSource({ isMeshPhysicalNodeMaterial: true, clearcoat: 0, clearcoatNode: {} })).toBe('clearcoat');
    expect(surfaceRoughnessSource({ isMeshPhysicalMaterial: true, clearcoat: 0.4 })).toBe('clearcoat');
  });
});

describe('cascadeSplits', () => {
  it('ends the last cascade at the shadow distance and each one at a fixed share of the next', () => {
    expect(cascadeSplits(1, 0.27)).toEqual([1]);
    const three = cascadeSplits(3, 0.27);
    expect(three).toHaveLength(3);
    expect(three[2]).toBe(1);
    expect(three[1]).toBeCloseTo(0.27, 10);
    expect(three[0]).toBeCloseTo(0.27 * 0.27, 10);
    const four = cascadeSplits(4, 0.3);
    for (let i = 1; i < four.length; i++) expect(four[i]).toBeGreaterThan(four[i - 1] as number);
  });

  it('keeps the ratio in a sane range', () => {
    expect(cascadeSplits(2, 5)[0]).toBeCloseTo(0.9, 10);
    expect(cascadeSplits(2, -1)[0]).toBeCloseTo(0.05, 10);
    expect(cascadeSplits(0, 0.3)).toEqual([1]);
  });
});

describe('dueThisFrame', () => {
  it('is always due with a period of one', () => {
    for (let f = 0; f < 5; f++) expect(dueThisFrame(f, 1, 3)).toBe(true);
    expect(dueThisFrame(7, 0, 0)).toBe(true);
  });

  it('is due once per period', () => {
    for (const [every, phase] of [
      [2, 1],
      [4, 2],
      [3, 3],
    ] as const) {
      let due = 0;
      for (let f = 0; f < every * 10; f++) if (dueThisFrame(f, every, phase)) due++;
      expect(due).toBe(10);
    }
  });

  it('keeps cascades with periods 2 and 4 off the same frame', () => {
    for (let f = 0; f < 64; f++) expect(dueThisFrame(f, 2, 1) && dueThisFrame(f, 4, 2)).toBe(false);
  });
});

describe('staggerPhases', () => {
  /** how many of the things are due on each frame of a long run */
  const loadPerFrame = (periods: number[], frames = 240): number[] => {
    const phases = staggerPhases(periods);
    return Array.from({ length: frames }, (_, f) => periods.filter((every, i) => every > 1 && dueThisFrame(f, every, phases[i] ?? 0)).length);
  };

  it('puts exactly one refresh on every frame when the shares add up to one', () => {
    for (const periods of [
      [2, 4, 4],
      [1, 2, 4, 4],
      [1, 1, 2, 4, 4],
      [3, 3, 3],
      [2, 2],
    ]) {
      expect(new Set(loadPerFrame(periods))).toEqual(new Set([1]));
    }
  });

  it('keeps every thing on its own period', () => {
    const periods = [1, 2, 4, 4];
    const phases = staggerPhases(periods);
    periods.forEach((every, i) => {
      let due = 0;
      for (let f = 0; f < every * 12; f++) if (dueThisFrame(f, every, phases[i] ?? 0)) due++;
      expect(due).toBe(12);
    });
  });

  it('spreads what does not fit as evenly as it can', () => {
    const load = loadPerFrame([2, 2, 2]);
    expect(Math.max(...load)).toBe(2);
    expect(Math.min(...load)).toBe(1);
    // a single slow thing is simply due once per period
    expect(loadPerFrame([3]).filter((n) => n === 1)).toHaveLength(80);
  });

  it('tolerates odd input', () => {
    expect(staggerPhases([])).toEqual([]);
    expect(staggerPhases([0, Number.NaN, -3])).toEqual([0, 0, 0]);
  });

  it('the tiers that stagger put exactly one stale shadow map on every frame', () => {
    for (const name of ['medium', 'high', 'ultra'] as const) {
      const tier = QUALITY_TIERS[name];
      expect(tier.shadows.updateEvery).toHaveLength(tier.shadows.cascades);
      expect(tier.shadows.updateEvery[0]).toBe(1);
      const periods = [...tier.shadows.updateEvery, tier.shafts.shadowUpdateEvery];
      expect(new Set(loadPerFrame(periods))).toEqual(new Set([1]));
    }
  });
});

describe('measureVehicle and findVehicle', () => {
  const car = (): Group => {
    const group = new Group();
    group.name = 'Car';
    // +X forward: 4.6 long, 1.9 wide, 1.3 high, wheels reaching 0.35 below the origin
    const body = new Mesh(new BoxGeometry(4.6, 1.0, 1.9), new MeshBasicMaterial());
    body.position.set(0.2, 0.45, 0);
    const wheel = new Mesh(new BoxGeometry(0.6, 0.6, 0.25), new MeshBasicMaterial());
    wheel.position.set(1.4, -0.05, 0.8);
    group.add(body, wheel);
    return group;
  };

  it('measures the car in its own frame, whatever its heading', () => {
    const group = car();
    group.position.set(30, 2, -12);
    group.rotation.y = 1.1;
    const link = measureVehicle(group);
    expect(link).not.toBeNull();
    if (link === null) return;
    expect(link.length).toBeCloseTo(4.6, 5);
    expect(link.width).toBeCloseTo(1.9, 5);
    expect(link.height).toBeCloseTo(1.3, 5);
    expect(link.centerOffset).toBeCloseTo(0.2, 5);
    expect(link.groundOffset).toBeCloseTo(-0.35, 5);
    expect(link.object).toBe(group);
  });

  it('returns null for something without meshes', () => {
    expect(measureVehicle(new Group())).toBeNull();
  });

  it('finds the car at the focus among the scene’s objects', () => {
    const scene = new Scene();
    const tree = new Mesh(new BoxGeometry(0.4, 12, 0.4), new MeshBasicMaterial());
    tree.position.set(5, 6, 5);
    const terrain = new Mesh(new BoxGeometry(400, 1, 400), new MeshBasicMaterial());
    const group = car();
    group.position.set(12, 0.4, -40);
    scene.add(terrain, tree, group);
    scene.updateMatrixWorld(true);
    expect(findVehicle(scene, { x: 12, y: 0.4, z: -40 })?.object).toBe(group);
    // nothing car-sized at this focus (the terrain sits at the origin, but is no car)
    expect(findVehicle(scene, { x: 0, y: 0, z: 0 })).toBeNull();
    expect(findVehicle(scene, { x: 100, y: 0, z: 100 })).toBeNull();
  });
});

describe('surface hints (wet road, standing water)', () => {
  it('marks a wet surface for whole-range reflections, and leaves others alone', () => {
    const wet = { userData: {} as Record<string, unknown> };
    const dry = { userData: {} as Record<string, unknown> };
    markWetSurface(wet);
    expect(wet.userData[WET_SURFACE_KEY]).toBe(true);
    expect(dry.userData[WET_SURFACE_KEY]).toBeUndefined();
    // a wet surface is traced past every tier's own limit, and damp asphalt (about 0.6) before the
    // hand-over to the sky has gone far
    for (const name of ['medium', 'high', 'ultra'] as const) {
      const r = QUALITY_TIERS[name].reflections;
      if (r !== null) expect(WET_SURFACE_MAX_ROUGHNESS).toBeGreaterThan(r.maxRoughness);
    }
    expect(WET_SURFACE_MAX_ROUGHNESS * 0.55).toBeLessThan(0.6);
    expect(WET_SURFACE_MAX_ROUGHNESS).toBeGreaterThan(0.85);
  });

  it('says standing water may be drawn until a pipeline without screen-space reflections is built', () => {
    expect(RENDER_HINTS.screenReflections.value).toBe(1);
  });
});
