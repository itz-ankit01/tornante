import { describe, expect, it } from 'vitest';
import { InstanceList, hash01, packBatch, packChunk, selectBatch, sphereInFrustum } from '../../src/flora/chunks';
import { colliderShape } from '../../src/flora/colliders';
import { isFloraIndex, toSpecies, type SpeciesRecord } from '../../src/flora/catalog';
import { createNoiseImage } from '../../src/flora/noise';
import { FLORA_STRIDE, type FloraBatch } from '../../src/flora/types';

const extent = { radius: 2, height: 10, keep: 1 };

function batch(points: [number, number, number, number, number][], extra: Partial<FloraBatch> = {}): FloraBatch {
  return { species: 'x', transforms: Float32Array.from(points.flat()), ...extra };
}

describe('flora batches', () => {
  it('packs placements into the two instance streams', () => {
    const p = packBatch(batch([[1, 2, 3, 0.5, 1.2], [4, 5, 6, 1.5, 0.8]], { tints: Float32Array.from([0.25, 2]) }), 7, extent)!;
    expect(p.species).toBe(7);
    expect(p.count).toBe(2);
    expect(Array.from(p.a)).toEqual([1, 2, 3, 1.2, 4, 5, 6, 0.8].map((v) => Math.fround(v)));
    expect(p.b[0]).toBeCloseTo(0.5);
    expect(p.b[1]).toBeCloseTo(0.25);
    expect(p.b[5]).toBe(1); // tints are clamped to 0..1
    expect(p.b[2]).toBe(0);
    expect(p.b[3]).toBe(0);
  });

  it('gives every placement a stable tint when none is supplied', () => {
    const a = packBatch(batch([[10, 0, 20, 0, 1]]), 0, extent)!, b = packBatch(batch([[10, 0, 20, 0, 1]]), 0, extent)!;
    expect(a.b[1]).toBe(b.b[1]);
    expect(a.b[1]).toBeGreaterThanOrEqual(0);
    expect(a.b[1]).toBeLessThan(1);
    expect(hash01(1, 2)).not.toBe(hash01(2, 1));
  });

  it('normalises ground normals and keeps them pointing up', () => {
    const p = packBatch(batch([[0, 0, 0, 0, 1], [1, 0, 0, 0, 1]], { normals: Float32Array.from([3, 4, 0, 0, -2, 0]) }), 0, extent)!;
    expect(p.b[2]).toBeCloseTo(0.6);
    expect(p.b[3]).toBeCloseTo(0);
    expect(Math.abs(p.b[6]!)).toBeCloseTo(0);
  });

  it('drops malformed placements and empty batches', () => {
    expect(packBatch(batch([]), 0, extent)).toBeNull();
    const p = packBatch(batch([[NaN, 0, 0, 0, 1], [1, 0, 1, 0, 0], [2, 0, 2, 0, 1]]), 0, extent)!;
    expect(p.count).toBe(1);
    expect(p.a.length).toBe(4);
    expect(p.a[0]).toBe(2);
    expect(packBatch({ species: 'x', transforms: new Float32Array(FLORA_STRIDE - 1) }, 0, extent)).toBeNull();
  });

  it('thins plants deterministically by the kept fraction', () => {
    const pts: [number, number, number, number, number][] = [];
    for (let i = 0; i < 4000; i++) pts.push([i * 0.37, 0, (i * 7) % 113, 0, 1]);
    const half = packBatch(batch(pts), 0, { ...extent, keep: 0.5 })!;
    expect(half.count).toBeGreaterThan(1700);
    expect(half.count).toBeLessThan(2300);
    expect(packBatch(batch(pts), 0, { ...extent, keep: 0.5 })!.count).toBe(half.count);
  });

  it('bounds contain every instance with the species extent', () => {
    const p = packBatch(batch([[-10, 0, 0, 0, 1], [10, 4, 6, 0, 2]]), 0, extent)!;
    for (const [x, y, z, s] of [[-10, 0, 0, 1], [10, 4, 6, 2]] as const) {
      const top = Math.hypot(x - p.cx, y + extent.height * s - p.cy, z - p.cz);
      expect(top).toBeLessThanOrEqual(p.radius + 1e-3);
    }
    const c = packChunk('c', [p, packBatch(batch([[100, 0, 100, 0, 1]]), 1, extent)!]);
    expect(c.count).toBe(3);
    expect(Math.hypot(100 - c.cx, 0 - c.cy, 100 - c.cz)).toBeLessThanOrEqual(c.radius);
    expect(packChunk('empty', []).count).toBe(0);
  });
});

describe('flora selection', () => {
  const ranges = { nearReach: 30, midStart: 20, midReach: 100, shadowReach: 0, centerY: 0, cullRadius: 5 };
  const pts: [number, number, number, number, number][] = [5, 25, 60, 150].map((z) => [0, 0, z, 0, 1]);

  it('sends instances to the near and middle lists by distance, with overlap in the fade band', () => {
    const p = packBatch(batch(pts), 0, extent)!;
    const near = new InstanceList(1), mid = new InstanceList(1);
    expect(selectBatch(p, 0, 0, 0, ranges, near, mid, null, null)).toBe(4);
    expect(near.count).toBe(2); // 5 and 25
    expect(mid.count).toBe(2); // 25 and 60; 150 is impostor-only
  });

  it('lists shadow casters by distance alone, even outside the view', () => {
    const p = packBatch(batch(pts), 0, extent)!;
    const near = new InstanceList(), mid = new InstanceList(), shadow = new InstanceList();
    // a view that contains nothing: x in [1000, 1001]
    const planes = new Float32Array(24);
    planes.set([1, 0, 0, -1000], 0);
    planes.set([-1, 0, 0, 1001], 4);
    for (let i = 2; i < 6; i++) planes.set([0, 0, 0, 1], i * 4);
    selectBatch(p, 0, 0, 0, { ...ranges, shadowReach: 80 }, near, mid, shadow, planes);
    expect(near.count).toBe(0);
    expect(mid.count).toBe(0);
    expect(shadow.count).toBe(3); // 5, 25 and 60
  });

  it('leaves instances outside the view out of the near and middle lists', () => {
    const p = packBatch(batch([[0, 0, 10, 0, 1], [50, 0, 10, 0, 1]]), 0, extent)!;
    const near = new InstanceList(), mid = new InstanceList();
    const planes = new Float32Array(24);
    planes.set([1, 0, 0, 10], 0); // x >= -10
    planes.set([-1, 0, 0, 10], 4); // x <= 10
    for (let i = 2; i < 6; i++) planes.set([0, 0, 0, 1], i * 4);
    selectBatch(p, 0, 0, 0, { ...ranges, nearReach: 100 }, near, mid, null, planes);
    expect(near.count).toBe(1);
  });

  it('measures to the mid height like the shaders do', () => {
    const p = packBatch(batch([[0, 0, 29, 0, 2]]), 0, extent)!;
    const near = new InstanceList(), mid = new InstanceList();
    selectBatch(p, 0, 0, 0, { ...ranges, centerY: 5 }, near, mid, null, null); // centre at y = 10 → distance 30.7
    expect(near.count).toBe(0);
  });

  it('writes nearest first', () => {
    const p = packBatch(batch([[0, 0, 28, 0, 1], [0, 0, 3, 0, 1], [0, 0, 15, 0, 1]]), 0, extent)!;
    const near = new InstanceList(), mid = new InstanceList();
    selectBatch(p, 0, 0, 0, ranges, near, mid, null, null);
    const a = new Float32Array(12), b = new Float32Array(12);
    near.writeSorted(a, b, 30, 16);
    expect([a[2], a[6], a[10]]).toEqual([3, 15, 28]);
  });

  it('appends whole batches and grows', () => {
    const list = new InstanceList(1);
    const p = packBatch(batch(pts), 0, extent)!;
    list.append(p);
    list.append(p);
    expect(list.count).toBe(8);
    expect(list.a[4 * 4 + 2]).toBe(5);
    list.clear();
    expect(list.count).toBe(0);
  });

  it('tests spheres against frustum planes', () => {
    // a box x in [-1, 1], everything else open
    const planes = new Float32Array(24);
    planes.set([1, 0, 0, 1], 0);
    planes.set([-1, 0, 0, 1], 4);
    for (let i = 2; i < 6; i++) planes.set([0, 0, 0, 1], i * 4);
    expect(sphereInFrustum(planes, 0, 0, 0, 0.1)).toBe(true);
    expect(sphereInFrustum(planes, 3, 0, 0, 1)).toBe(false);
    expect(sphereInFrustum(planes, 3, 0, 0, 2.5)).toBe(true);
  });
});

describe('flora colliders', () => {
  const base: SpeciesRecord = {
    id: 't', kind: 'tree', tags: [], height: 12, radius: 3, colliderRadius: 0.25, triangles: 1,
    mesh: { id: 'm', url: 'm.glb', bytes: 1 },
    levels: { near: { triangles: 1, vertices: 3, groups: [] }, mid: { triangles: 1, vertices: 3, groups: [] } },
    bounds: { min: [-4, 0, -1], max: [4, 6, 1] }, crown: { centerY: 6, radiusY: 4, radiusXZ: 3 },
    slots: [{ name: 'wood0', cutout: false, color: { id: 'c', small: 'c.webp' }, roughness: 0.8 }],
  };

  it('gives trunks an upright cylinder that stops above bonnet height', () => {
    const s = colliderShape(base, 10, 2, -5, 1.5, 0.3)!;
    expect(s.type).toBe('cylinder');
    expect(s.a).toBeCloseTo(0.375);
    expect(s.y - s.b).toBeCloseTo(2);
    expect(s.b).toBeLessThanOrEqual(2.2);
  });

  it('gives cliffs and logs an oriented box and plants nothing', () => {
    const cliff = colliderShape({ ...base, kind: 'cliff', colliderRadius: 3 }, 0, 0, 0, 1, Math.PI / 2)!;
    expect(cliff.type).toBe('box');
    expect(cliff.a).toBeGreaterThan(cliff.c);
    expect(cliff.yaw).toBeCloseTo(Math.PI / 2);
    expect(colliderShape({ ...base, kind: 'plant', colliderRadius: 0 }, 0, 0, 0, 1, 0)).toBeNull();
    expect(colliderShape({ ...base, colliderRadius: 0.01 }, 0, 0, 0, 1, 0)).toBeNull();
  });

  it('validates catalogues and maps records to the contract', () => {
    expect(isFloraIndex({ version: 1, generated: '', species: [base] })).toBe(true);
    expect(isFloraIndex({ version: 2, species: [] })).toBe(false);
    expect(isFloraIndex({ version: 1, species: [{ id: 'x' }] })).toBe(false);
    expect(toSpecies(base)).toEqual({ id: 't', kind: 'tree', tags: [], height: 12, radius: 3, colliderRadius: 0.25, triangles: 1 });
  });
});

describe('flora noise image', () => {
  it('is deterministic, tiles and uses the whole range', () => {
    const a = createNoiseImage(64, 5), b = createNoiseImage(64, 5);
    expect(Array.from(a.data.subarray(0, 64))).toEqual(Array.from(b.data.subarray(0, 64)));
    let lo = 255, hi = 0;
    for (let i = 0; i < a.data.length; i += 4) { lo = Math.min(lo, a.data[i]!); hi = Math.max(hi, a.data[i]!); }
    expect(hi - lo).toBeGreaterThan(120);
    // the last column continues into the first: neighbouring values across the seam stay close
    let jump = 0;
    for (let y = 0; y < 64; y++) jump = Math.max(jump, Math.abs(a.data[(y * 64 + 63) * 4]! - a.data[y * 64 * 4]!));
    expect(jump).toBeLessThan(70);
  });
});
