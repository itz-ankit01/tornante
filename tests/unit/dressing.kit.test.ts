import RAPIER from '@dimforge/rapier3d-compat';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import manifest from '../../public/assets/dressing/manifest.json';
import type { PhysicsContext } from '../../src/app/types';
import { DEFAULT_ASSET_BASE, DRESSING_SETS, dressingTextureIds, FOLIAGE_ATLAS_ID, FOLIAGE_NORMAL_ID, loadDressingTextures } from '../../src/dressing/assets';
import { createDressingColliders, tunnelEnclosure } from '../../src/dressing/dressing';
import { buildGuardrail } from '../../src/dressing/elements/guardrail';
import { buildKerb, KERB } from '../../src/dressing/elements/kerbs';
import { BUCKETS, ChunkSet, createParts } from '../../src/dressing/elements/parts';
import { rampRun } from '../../src/dressing/elements/ramps';
import { TUNNEL } from '../../src/dressing/elements/tunnel';
import { archesFor, buildViaduct } from '../../src/dressing/elements/viaduct';
import { grungeChannels, grungeTexture, grungeUsers, periodicCellId, periodicValue, releaseGrunge, retainGrunge } from '../../src/dressing/materials/grunge';
import type { ColliderBox } from '../../src/dressing/mesh-builder';
import { RoadSurface } from '../../src/dressing/road-profile';
import { createSyntheticRoad } from '../../src/dressing/synthetic-road';
import { chunkLod, LANDMARK_DISTANCE } from '../../src/dressing/tiers';
import { createRng, fbm2, hash01, noise1, noise2, plateau, ridged2, rotateAbout, smoothstep, worley2 } from '../../src/dressing/math';
import { puddleDepth, puddleMaskData } from '../../src/dressing/puddle-mask';
import { DRESSING_TIERS } from '../../src/dressing/tiers';
import type { PuddleItem } from '../../src/dressing/types';

describe('seeded maths', () => {
  it('is deterministic and stays in range', () => {
    const a = createRng(7), b = createRng(7), c = createRng(8);
    const xs = Array.from({ length: 50 }, () => a());
    expect(Array.from({ length: 50 }, () => b())).toEqual(xs);
    expect(Array.from({ length: 50 }, () => c())).not.toEqual(xs);
    for (const x of xs) { expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThan(1); }
    expect(hash01(3, 4, 5, 6)).toBe(hash01(3, 4, 5, 6));
    expect(hash01(3, 4, 5, 6)).not.toBe(hash01(3, 4, 5, 7));
    for (let i = 0; i < 200; i++) {
      const x = i * 0.37, y = i * 0.11;
      for (const v of [noise1(x, 2), noise2(x, y, 2), fbm2(x, y, 2), ridged2(x, y, 2)]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    }
  });

  it('interpolates smoothly: value noise matches its lattice and varies little over a small step', () => {
    expect(noise1(4, 9)).toBeCloseTo(hash01(4, 0, 0, 9), 12);
    expect(noise2(2, 5, 9)).toBeCloseTo(hash01(2, 5, 0, 9), 12);
    expect(Math.abs(noise2(2.31, 5.77, 9) - noise2(2.311, 5.77, 9))).toBeLessThan(0.01);
  });

  it('has the helpers the builders lean on', () => {
    expect(smoothstep(0, 1, 0.5)).toBeCloseTo(0.5, 12);
    expect(smoothstep(2, 4, 1)).toBe(0);
    expect(plateau(0, 10, 2, 5)).toBe(1);
    expect(plateau(0, 10, 2, 0)).toBe(0);
    expect(plateau(0, 10, 2, 1)).toBeCloseTo(0.5, 12);
    const r = rotateAbout([1, 0, 0], [0, 1, 0], Math.PI / 2);
    expect(r[0]).toBeCloseTo(0, 12);
    expect(r[2]).toBeCloseTo(-1, 12);
    const w = worley2(3.2, 7.9, 1);
    expect(w.f1).toBeLessThanOrEqual(w.f2);
    expect(w.id).toBeGreaterThanOrEqual(0);
    expect(w.id).toBeLessThan(1);
  });
});

describe('puddle mask', () => {
  const puddle: PuddleItem = { distance: 100, lateral: 2.4, length: 4, width: 1.2, seed: 11 };

  it('is deepest at the middle of a puddle and dry outside it', () => {
    expect(puddleDepth(puddle, 0, 0)).toBeGreaterThan(0.9);
    expect(puddleDepth(puddle, 3.5, 0)).toBe(0);
    expect(puddleDepth(puddle, 0, 1.4)).toBe(0);
  });

  it('rasterises puddles in road space: across the paved width, along the length', () => {
    const m = puddleMaskData([puddle], 400, 3.2, false);
    expect(m.across).toBe(64);
    expect(m.along).toBe(1600);
    expect(m.step).toBeCloseTo(0.25, 12);
    expect(m.data.length).toBe(m.across * m.along);
    const at = (d: number, lateral: number): number => m.data[Math.floor(d / m.step) * m.across + Math.floor(((lateral + 3.2) / 6.4) * m.across)]!;
    expect(at(100, 2.4)).toBeGreaterThan(220);
    expect(at(100, -2.4)).toBe(0);
    expect(at(120, 2.4)).toBe(0);
    expect(at(101, 2.4)).toBeGreaterThan(0);
    // most of the road is dry
    let wet = 0;
    for (const v of m.data) if (v > 0) wet++;
    expect(wet / m.data.length).toBeLessThan(0.01);
    expect(wet).toBeGreaterThan(40);
    expect(puddleMaskData([puddle], 400, 3.2, false).data).toEqual(m.data);
  });

  it('wraps on a closed road and coarsens for a long one', () => {
    const seam: PuddleItem = { ...puddle, distance: 0.5 };
    const closed = puddleMaskData([seam], 400, 3.2, true);
    const open = puddleMaskData([seam], 400, 3.2, false);
    const lastRow = (m: typeof closed): number => { let s = 0; for (let c = 0; c < m.across; c++) s += m.data[(m.along - 2) * m.across + c]!; return s; };
    expect(lastRow(closed)).toBeGreaterThan(0);
    expect(lastRow(open)).toBe(0);
    const long = puddleMaskData([puddle], 5000, 3.2, false);
    expect(long.along).toBeLessThanOrEqual(4096);
    expect(long.step).toBeGreaterThan(1.2);
    expect(puddleMaskData([], 100, 3.2, false).data.every((v) => v === 0)).toBe(true);
  });
});

describe('grunge texture', () => {
  it('is tileable: opposite edges continue each other', () => {
    for (const [px, py] of [[4, 4], [40, 2], [48, 48]] as const) {
      expect(periodicValue(0, 0.37, px, py, 5)).toBeCloseTo(periodicValue(1, 0.37, px, py, 5), 9);
      expect(periodicValue(0.61, 0, px, py, 5)).toBeCloseTo(periodicValue(0.61, 1, px, py, 5), 9);
    }
    expect(periodicCellId(0.001, 0.4, 28, 3)).toBe(periodicCellId(1.001, 0.4, 28, 3));
  });

  it('fills four channels with usable contrast', () => {
    const size = 64;
    const data = grungeChannels(size, 977);
    expect(data.length).toBe(size * size * 4);
    for (let ch = 0; ch < 4; ch++) {
      let lo = 255, hi = 0, sum = 0;
      for (let i = ch; i < data.length; i += 4) { lo = Math.min(lo, data[i]!); hi = Math.max(hi, data[i]!); sum += data[i]!; }
      expect(hi - lo, `channel ${ch} range`).toBeGreaterThan(110);
      expect(sum / (size * size), `channel ${ch} mean`).toBeGreaterThan(70);
      expect(sum / (size * size), `channel ${ch} mean`).toBeLessThan(185);
    }
    expect(grungeChannels(size, 977)).toEqual(data);
  });

  it('is shared by every kit alive and goes with the last one', () => {
    expect(grungeUsers()).toBe(0);
    retainGrunge();
    retainGrunge();
    const tex = grungeTexture();
    let disposed = 0;
    tex.addEventListener('dispose', () => { disposed++; });
    // one kit is disposed: the other still samples the texture
    releaseGrunge();
    expect(disposed).toBe(0);
    expect(grungeTexture()).toBe(tex);
    releaseGrunge();
    expect(disposed).toBe(1);
    expect(grungeUsers()).toBe(0);
    // the next kit gets a fresh one
    retainGrunge();
    expect(grungeTexture()).not.toBe(tex);
    releaseGrunge();
    releaseGrunge();
    expect(grungeUsers()).toBe(0);
  });
});

describe('assets and tiers', () => {
  const textures = (manifest as { textures: Record<string, { colorSpace: string; small: { url: string; bytes: number; width: number }; large: { url: string; bytes: number; width: number } }> }).textures;

  it('asks only for textures the manifest serves, in both sizes', () => {
    const ids = dressingTextureIds();
    expect(ids.length).toBe(29);
    for (const { id, colorSpace } of ids) {
      const e = textures[id];
      expect(e, `manifest entry ${id}`).toBeDefined();
      expect(e!.colorSpace).toBe(colorSpace);
      expect(e!.small.bytes).toBeGreaterThan(1000);
      expect(e!.large.bytes).toBeGreaterThan(e!.small.bytes);
      expect(e!.large.width).toBe(e!.small.width * 2);
    }
    expect(ids.some((t) => t.id === FOLIAGE_ATLAS_ID)).toBe(true);
    // a road with rails, signs and a little clutter needs only the atlas (and its normals) and the ground sets
    expect(dressingTextureIds(['foliage']).map((t) => t.id)).toEqual([FOLIAGE_ATLAS_ID, FOLIAGE_NORMAL_ID]);
    expect(dressingTextureIds(['concrete']).map((t) => t.id)).toEqual(['dirty_concrete/diff', 'dirty_concrete/nor']);
    expect(dressingTextureIds(['rockA', 'rockB'])).toHaveLength(5);
    expect(dressingTextureIds(['branches']).map((t) => t.id)).toEqual(['dry_branches_medium_01/diff', 'dry_branches_medium_01/nor']);
    expect(dressingTextureIds([])).toEqual([]);
    // nothing served that the kit does not use
    expect(Object.keys(textures).sort()).toEqual(ids.map((t) => t.id).sort());
  });

  it('keeps the first-load (1k) set within its 12 MB budget and tile sizes in step', () => {
    let small = 0;
    for (const e of Object.values(textures)) small += e.small.bytes;
    expect(small).toBeLessThan(12 * 1024 * 1024);
    expect((manifest as { firstLoadBytes: number }).firstLoadBytes).toBe(small);
    const tiles = (manifest as { tiles: Record<string, number> }).tiles;
    for (const set of Object.values(DRESSING_SETS)) if (set.id in tiles) expect(tiles[set.id]).toBe(set.tile);
    expect(Object.keys(tiles)).toHaveLength(Object.keys(DRESSING_SETS).length - 1);
    // the kit is found under the site's base path, wherever the build is hosted
    expect(DEFAULT_ASSET_BASE.endsWith('assets/dressing/')).toBe(true);
    expect(DEFAULT_ASSET_BASE).toBe(`${import.meta.env.BASE_URL}assets/dressing/`);
  });

  it('scales detail and range up tier by tier', () => {
    const order = ['low', 'medium', 'high', 'ultra'] as const;
    for (let i = 1; i < order.length; i++) {
      const a = DRESSING_TIERS[order[i - 1]!], b = DRESSING_TIERS[order[i]!];
      expect(b.nearDistance).toBeGreaterThan(a.nearDistance);
      expect(b.clutterDistance).toBeGreaterThan(a.clutterDistance);
      expect(b.maxDistance).toBeGreaterThan(a.maxDistance);
      expect(b.rockStep).toBeLessThan(a.rockStep);
      expect(b.clutter).toBeGreaterThan(a.clutter);
      expect(b.clutter).toBeLessThanOrEqual(1);
      expect(b.railSections).toBeGreaterThanOrEqual(a.railSections);
    }
    for (const t of Object.values(DRESSING_TIERS)) {
      expect(t.clutterDistance).toBeLessThan(t.maxDistance);
      expect(t.nearDistance).toBeLessThan(t.clutterDistance);
    }
  });

  it('cuts the road into chunks and files each distance in one', () => {
    const chunks = new ChunkSet(1200, false, 150);
    expect(chunks.count).toBe(8);
    expect(chunks.size).toBe(150);
    expect(chunks.index(0)).toBe(0);
    expect(chunks.index(149.9)).toBe(0);
    expect(chunks.index(150)).toBe(1);
    expect(chunks.index(1200)).toBe(7);
    expect(chunks.index(-5)).toBe(0);
    const loop = new ChunkSet(1000, true, 150);
    expect(loop.index(1010)).toBe(loop.index(10));
    expect(loop.index(-10)).toBe(loop.count - 1);
    const extra = chunks.extra('viaduct-0');
    expect(chunks.all().map((c) => c.name)).toEqual([...Array.from({ length: 8 }, (_, i) => `chunk-${i}`), 'viaduct-0']);
    for (const b of BUCKETS) expect(extra[b].triangleCount).toBe(0);
  });
});

describe('level of detail', () => {
  const tier = DRESSING_TIERS.high;

  it('shows fine meshes near, coarse ones further, clutter only close, nothing past the range', () => {
    expect(chunkLod(10, tier, false, false)).toEqual({ visible: true, near: true, clutter: true });
    expect(chunkLod(tier.nearDistance + 10, tier, false, false)).toEqual({ visible: true, near: false, clutter: true });
    expect(chunkLod(tier.clutterDistance + 10, tier, false, false)).toEqual({ visible: true, near: false, clutter: false });
    expect(chunkLod(tier.maxDistance + 10, tier, false, false).visible).toBe(false);
  });

  it('holds its level on the boundary instead of flickering', () => {
    const edge = tier.nearDistance;
    // coming closer: fine only once well inside; going away: coarse only once well outside
    expect(chunkLod(edge * 0.98, tier, false, false).near).toBe(false);
    expect(chunkLod(edge * 0.93, tier, false, false).near).toBe(true);
    expect(chunkLod(edge * 1.02, tier, false, true).near).toBe(true);
    expect(chunkLod(edge * 1.07, tier, false, true).near).toBe(false);
  });

  it('keeps landmarks in view from far beyond the verge furniture', () => {
    expect(chunkLod(tier.maxDistance + 500, tier, true, false).visible).toBe(true);
    expect(chunkLod(LANDMARK_DISTANCE + 1, DRESSING_TIERS.low, true, false).visible).toBe(false);
    expect(chunkLod(LANDMARK_DISTANCE - 1, DRESSING_TIERS.low, true, false).visible).toBe(true);
  });
});

describe('tunnel enclosure', () => {
  it('is 0 in the open and 1 deep inside, losing the daylight over the first metres', () => {
    const plan = { tunnels: [{ from: 858, to: 928 }], length: 1200, closed: false };
    expect(tunnelEnclosure(plan, 400)).toBe(0);
    expect(tunnelEnclosure(plan, 858)).toBe(0);
    expect(tunnelEnclosure(plan, 893)).toBe(1);
    expect(tunnelEnclosure(plan, 858 + TUNNEL.dusk)).toBeGreaterThan(0.99);
    const a = tunnelEnclosure(plan, 862), b = tunnelEnclosure(plan, 866), c = tunnelEnclosure(plan, 870);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    // symmetric about the middle
    expect(tunnelEnclosure(plan, 928 - 4)).toBeCloseTo(a, 9);
    expect(tunnelEnclosure({ tunnels: [], length: 1200, closed: false }, 500)).toBe(0);
  });

  it('wraps on a closed road', () => {
    const plan = { tunnels: [{ from: 980, to: 1040 }], length: 1000, closed: true };
    expect(tunnelEnclosure(plan, 20)).toBe(1);
    expect(tunnelEnclosure(plan, 1010)).toBe(1);
    expect(tunnelEnclosure(plan, 500)).toBe(0);
  });
});

describe('colliders in a real physics world', () => {
  beforeAll(async () => {
    await RAPIER.init();
  });

  let world: RAPIER.World | null = null;
  const physics = (): PhysicsContext => {
    world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const w = world;
    return { RAPIER, world: w, step: () => w.step() };
  };
  afterEach(() => {
    world?.free();
    world = null;
  });

  // a straight, level road along +X: +Z is its right side
  const straight = createSyntheticRoad({ segments: [{ length: 200 }] });
  const surface = new RoadSurface(straight);
  const hw = straight.halfWidth;

  it('makes one fixed cuboid per box, by kind, and takes them all away again', () => {
    const boxes: ColliderBox[] = [
      { center: [0, 1, 0], half: [1, 1, 1], quat: [0, 0, 0, 1], kind: 'guardrail' },
      { center: [5, 1, 0], half: [1, 1, 1], quat: [0, 0, 0, 1], kind: 'rock' },
      { center: [10, 1, 0], half: [1, 1, 1], quat: [0, 0, 0, 1], kind: 'kerb' },
      { center: [15, 1, 0], half: [1, 1, 1], quat: [0, 0, 0, 1], kind: 'post' },
      { center: [20, 1, 0], half: [1, 1, 1], quat: [0, 0, 0, 1], kind: 'parapet' },
    ];
    const ctx = physics();
    const made = createDressingColliders(ctx, boxes);
    expect(made.count).toBe(5);
    expect(ctx.world.colliders.len()).toBe(5);
    // what a collider belongs to, for sound and damage
    const kinds: string[] = [];
    ctx.world.colliders.forEach((c) => { kinds.push(made.kindOf(c.handle)!); });
    expect(kinds.sort()).toEqual(['guardrail', 'kerb', 'parapet', 'post', 'rock']);
    expect(made.kindOf(987654)).toBeUndefined();
    made.remove();
    expect(ctx.world.colliders.len()).toBe(0);
    expect(made.count).toBe(0);
    // kerbs are on by default (they are ramps); every kind can be switched off
    const some = createDressingColliders(ctx, boxes, { kerbs: false, signPosts: false, structures: false });
    expect(some.count).toBe(2);
    some.remove();
  });

  it.each(['anchor', 'flare', 'turndown'] as const)('leads a car that clips the end of a rail along it (%s): it does not stop dead', (terminal) => {
    const chunks = new ChunkSet(straight.length, false, 150);
    buildGuardrail({ from: 60, to: 160, side: 1, offset: hw + 0.6, reason: 'drop', startTerminal: terminal, endTerminal: terminal }, surface, chunks, { seed: 1, tufts: 0, sections: 2, hardware: false });
    // from both directions of travel, overlapping the rail's line by 5, 20 and 35 cm
    for (const way of [1, -1]) for (const overlap of [0.05, 0.2, 0.35]) {
      const ctx = physics();
      createDressingColliders(ctx, chunks.all().flatMap((c) => c.parts.colliders));
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(200, 0.5, 20).setTranslation(100, -0.5 - 0.065, 0).setFriction(0));
      const body = ctx.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(way === 1 ? 45 : 175, 0.62, hw + 0.6 + overlap - 0.9).setLinvel(33 * way, 0, 0).setCanSleep(false).enabledRotations(false, true, false));
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(2.2, 0.5, 0.9).setDensity(1400 / (4.4 * 1.0 * 1.8)).setFriction(0.1), body);
      ctx.world.timestep = 1 / 120;
      for (let i = 0; i < 120; i++) ctx.step();
      expect(body.linvel().x * way, `overlap ${overlap}, way ${way}`).toBeGreaterThan(15);
    }
  });

  it('leads a car sliding along the rail past the end of a bridge parapet: it does not stop dead', () => {
    const chunks = new ChunkSet(straight.length, false, 150);
    for (const side of [1, -1] as const) {
      buildGuardrail({ from: 60, to: 100, side, offset: hw + 0.6, reason: 'approach', startTerminal: 'turndown', endTerminal: 'anchor' }, surface, chunks, { seed: 1, tufts: 0, sections: 2, hardware: false });
      buildGuardrail({ from: 140, to: 180, side, offset: hw + 0.6, reason: 'approach', startTerminal: 'anchor', endTerminal: 'turndown' }, surface, chunks, { seed: 1, tufts: 0, sections: 2, hardware: false });
    }
    const bridge = createParts();
    buildViaduct({ from: 100, to: 140, spans: archesFor(40), depth: 10 }, surface, bridge, { seed: 1, depth: 10, corbels: false, growth: 0 });
    for (const way of [1, -1]) for (const side of [1, -1]) for (const overlap of [0, 0.02, 0.04]) {
      const ctx = physics();
      createDressingColliders(ctx, [...chunks.all().flatMap((c) => c.parts.colliders), ...bridge.colliders.filter((c) => c.kind === 'parapet')]);
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(200, 0.5, 20).setTranslation(100, -0.5 - 0.065, 0).setFriction(0));
      // leaning on the rail, as a car that steers into it does
      const body = ctx.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(way === 1 ? 88 : 152, 0.62, side * (hw + 0.6 + overlap - 0.9)).setLinvel(33 * way, 0, side).setCanSleep(false).enabledRotations(false, true, false));
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(2.2, 0.5, 0.9).setDensity(1400 / (4.4 * 1.0 * 1.8)).setFriction(0.1), body);
      ctx.world.timestep = 1 / 120;
      for (let i = 0; i < 100; i++) ctx.step();
      expect(body.linvel().x * way, `overlap ${overlap}, way ${way}, side ${side}`).toBeGreaterThan(25);
    }
  });

  it('never catches a car on the joint between two bays of a rail it slides along', () => {
    const chunks = new ChunkSet(straight.length, false, 150);
    buildGuardrail({ from: 20, to: 180, side: 1, offset: hw + 0.6, reason: 'drop', startTerminal: 'anchor', endTerminal: 'anchor' }, surface, chunks, { seed: 1, tufts: 0, sections: 2, hardware: false });
    const boxes = chunks.all().flatMap((c) => c.parts.colliders);
    // the corner reaches each joint at another depth and another part of a step: many starts
    for (let n = 0; n < 40; n++) {
      const ctx = physics();
      createDressingColliders(ctx, boxes);
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(200, 0.5, 20).setTranslation(100, -0.5 - 0.065, 0).setFriction(0));
      const body = ctx.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(60 + n * 0.107, 0.62, hw + 0.6 - 0.9 + (n % 5) * 0.004).setLinvel(33, 0, (n % 4) * 0.5).setCanSleep(false).enabledRotations(false, true, false));
      ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(2.2, 0.5, 0.9).setDensity(1400 / (4.4 * 1.0 * 1.8)).setFriction(0.1), body);
      ctx.world.timestep = 1 / 120;
      for (let i = 0; i < 150; i++) ctx.step();
      expect(body.linvel().x, `start ${n}`).toBeGreaterThan(28);
    }
  });

  it('stops a car-sized body at the guardrail', () => {
    const chunks = new ChunkSet(straight.length, false, 150);
    buildGuardrail({ from: 40, to: 160, side: 1, offset: hw + 0.6, reason: 'drop', startTerminal: 'anchor', endTerminal: 'anchor' }, surface, chunks, { seed: 1, tufts: 0, sections: 2, hardware: false });
    const ctx = physics();
    const made = createDressingColliders(ctx, chunks.all().flatMap((c) => c.parts.colliders));
    expect(made.count).toBe(32); // 30 bays, and a lead at each end
    ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(200, 0.5, 20).setTranslation(100, -0.5 - 0.065, 0));
    // 1.4 t, 4.4 × 1.2 × 1.8 m, sliding sideways into the rail at 8 m/s
    const body = ctx.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(100, 0.62, 1).setLinvel(0, 0, 8).setCanSleep(false));
    ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(2.2, 0.6, 0.9).setDensity(1400 / (4.4 * 1.2 * 1.8)).setFriction(0.3), body);
    ctx.world.timestep = 1 / 120;
    let furthest = -Infinity;
    for (let i = 0; i < 240; i++) {
      ctx.step();
      furthest = Math.max(furthest, body.translation().z);
    }
    // the car's side (0.9 m from its centre) never gets past the beam's face, give or take a hand
    expect(furthest + 0.9).toBeLessThan(hw + 0.6 + 0.12);
    expect(furthest + 0.9).toBeGreaterThan(hw + 0.6 - 0.1);
    expect(body.linvel().z).toBeLessThan(1);
    expect(body.translation().y).toBeGreaterThan(0.3);
  });

  it('lets a wheel climb a kerb: the surface a ray finds rises as a ramp, not a step', () => {
    const chunks = new ChunkSet(straight.length, false, 150);
    buildKerb({ from: 40, to: 160, side: 1, offset: hw + 0.04, kind: 'stone', channel: false }, surface, chunks, { seed: 1, colliders: true });
    const ctx = physics();
    const made = createDressingColliders(ctx, chunks.all().flatMap((c) => c.parts.colliders));
    expect(made.count).toBe(30);
    const edge = surface.edgeHeight(straight.sample(100), 1);
    ctx.world.createCollider(RAPIER.ColliderDesc.cuboid(200, 0.5, 20).setTranslation(100, edge - 0.5, 0));
    ctx.step();
    const heightAt = (z: number): number => {
      const hit = ctx.world.castRay(new RAPIER.Ray({ x: 100.3, y: 2, z }, { x: 0, y: -1, z: 0 }), 5, true);
      return 2 - (hit ? hit.timeOfImpact : 5) - edge;
    };
    // on the pavement: the road
    expect(heightAt(hw - 0.2)).toBeCloseTo(0, 2);
    // across the kerb: no jump more than a 30° ramp allows, and the top is reached within the ramp's run
    let prev = heightAt(hw);
    let top = 0;
    for (let z = hw + 0.01; z <= hw + 0.04 + rampRun(KERB.height) + 1e-6; z += 0.01) {
      const h = heightAt(z);
      expect(h - prev, `rise at ${(z - hw).toFixed(2)} m`).toBeLessThan(0.01 * Math.tan(Math.PI / 6) + 0.004);
      prev = h;
      top = Math.max(top, h);
    }
    expect(top).toBeCloseTo(KERB.height, 2);
  });
});

describe('texture loading', () => {
  const fakeManifest = {
    textures: Object.fromEntries(dressingTextureIds().map(({ id }) => [id, { small: { url: `s/${id}.img`, bytes: 100 }, large: { url: `l/${id}.img`, bytes: 400 } }])),
    tiles: { dirty_concrete: 3.5 },
  };
  let closed: string[] = [];
  let fetched: string[] = [];
  const stub = (): void => {
    closed = [];
    fetched = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      if (url.endsWith('manifest.json')) return { ok: true, status: 200, json: async () => fakeManifest };
      if (url.includes('missing')) return { ok: false, status: 404 };
      return { ok: true, status: 200, blob: async () => ({ size: url.includes('/l/') ? 400 : 100, url }) };
    });
    vi.stubGlobal('createImageBitmap', async (blob: { url: string }) => ({ width: 4, height: 4, tag: blob.url, close: () => { closed.push(blob.url); } }));
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches only the groups asked for, from the kit\'s manifest, with tile sizes from it', async () => {
    stub();
    const set = await loadDressingTextures({ base: '/kit', groups: ['concrete', 'foliage'] });
    expect(fetched[0]).toBe('/kit/manifest.json');
    expect(fetched.slice(1).sort()).toEqual(['/kit/s/atlas/foliage.img', '/kit/s/atlas/foliage_nor.img', '/kit/s/dirty_concrete/diff.img', '/kit/s/dirty_concrete/nor.img']);
    expect(set.loadedBytes).toBe(400);
    expect(Object.keys(set.textures).sort()).toEqual(['concrete', 'foliage', 'foliageNormal']);
    expect(set.textures.concrete!.tile).toBe(3.5);
    expect(set.textures.concrete!.aoh).toBeUndefined();
    expect(set.textures.concrete!.diff.flipY).toBe(false);
    expect(set.textures.foliage!.wrapS).not.toBe(set.textures.concrete!.diff.wrapS);
    set.dispose();
    // nothing to fetch for a road with only steel and signs
    fetched = [];
    const none = await loadDressingTextures({ groups: [] });
    expect(fetched).toEqual([]);
    expect(none.textures).toEqual({});
  });

  it('streams the large files in place, one at a time, and closes what they replace', async () => {
    stub();
    const set = await loadDressingTextures({ base: '/kit/', groups: ['concrete'] });
    const diff = set.textures.concrete!.diff;
    const small = diff.image as { tag: string };
    expect(small.tag).toBe('/kit/s/dirty_concrete/diff.img');
    fetched = [];
    await set.streamLarge(0);
    expect(fetched).toEqual(['/kit/l/dirty_concrete/diff.img', '/kit/l/dirty_concrete/nor.img']);
    // the same Texture object now holds the large image; the small bitmap was released
    expect(set.textures.concrete!.diff).toBe(diff);
    expect((diff.image as { tag: string }).tag).toBe('/kit/l/dirty_concrete/diff.img');
    expect(closed).toEqual(['/kit/s/dirty_concrete/diff.img', '/kit/s/dirty_concrete/nor.img']);
    expect(set.loadedBytes).toBe(200 + 800);
    // asking again does not fetch again
    await set.streamLarge(0);
    expect(fetched).toHaveLength(2);
    set.dispose();
    expect(closed).toHaveLength(4);
  });

  it('goes through a shared loader when one is given, and says so when that loader does not know the kit', async () => {
    stub();
    const asked: string[] = [];
    const loader = { texture: async (id: string) => { asked.push(id); return set0.textures.concrete!.diff; } };
    const set0 = await loadDressingTextures({ base: '/kit', groups: ['concrete'] });
    fetched = [];
    const shared = await loadDressingTextures({ assets: loader, groups: ['concrete'] });
    expect(asked).toEqual(['dirty_concrete/diff', 'dirty_concrete/nor']);
    expect(fetched).toEqual([]);
    expect(shared.loadedBytes).toBe(0);
    await expect(loadDressingTextures({ assets: { texture: async () => { throw new Error('unknown texture'); } }, groups: ['concrete'] })).rejects.toThrow(/make it on the kit's manifest/);
    set0.dispose();
  });
});
