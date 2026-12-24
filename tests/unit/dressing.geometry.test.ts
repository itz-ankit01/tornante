import { describe, expect, it } from 'vitest';
import bakedLayout from '../../public/assets/dressing/atlas/foliage_layout.json';
import { buildDressingGeometry } from '../../src/dressing/dressing';
import { buildBranch, buildGrassTuft, buildLeafDrift, branchPrefab, groundUp } from '../../src/dressing/elements/clutter';
import { buildDelineator, DELINEATOR } from '../../src/dressing/elements/delineators';
import { foliageRect, FOLIAGE_CELLS } from '../../src/dressing/elements/foliage';
import { buildGuardrail, RAIL, wBeamProfile } from '../../src/dressing/elements/guardrail';
import { buildDrain, buildKerb, buildShoulder, DRAIN, KERB } from '../../src/dressing/elements/kerbs';
import { BUCKETS, ChunkSet, createParts, type Parts } from '../../src/dressing/elements/parts';
import { upstandColliders, rampRun } from '../../src/dressing/elements/ramps';
import { bedding, buildRockFace, jointSet, rockFaceColliders, rockFaceLayout, ROCK } from '../../src/dressing/elements/rock';
import { buildSignPost, plateOutline, roundCorners, SIGN, stackPlates } from '../../src/dressing/elements/signs';
import { slabPrefab, stonePrefab } from '../../src/dressing/elements/stones';
import { boreEnclosure, boreProfile, buildTunnel, lampStations, TUNNEL } from '../../src/dressing/elements/tunnel';
import { archesFor, buildViaduct, intradosAt, VIADUCT, viaductLayout } from '../../src/dressing/elements/viaduct';
import { buildDryStoneWall, buildRetainingWall } from '../../src/dressing/elements/walls';
import { MeshBuilder, quatFromAxes, type ColliderBox, type MeshData } from '../../src/dressing/mesh-builder';
import { createDressingPlan } from '../../src/dressing/plan';
import { createHillsideRelief } from '../../src/dressing/relief';
import { RoadSurface } from '../../src/dressing/road-profile';
import { cellUv, layoutSignAtlas, plateKey } from '../../src/dressing/sign-atlas';
import { createDevRoad, createSyntheticRoad, DEV_ROAD_FEATURES } from '../../src/dressing/synthetic-road';
import { DRESSING_TIERS } from '../../src/dressing/tiers';
import type { GuardrailRun } from '../../src/dressing/types';

const road = createDevRoad();
const SEED = 4242;
const { viaduct, tunnel } = DEV_ROAD_FEATURES;
const crossSlope = (d: number): number => (d < 470 ? 0.62 : d < 700 ? 0 : d < 830 ? -0.6 : d < 960 ? 0 : -0.55);
const relief = createHillsideRelief(road, SEED, { crossSlope, valleys: [{ ...viaduct, depth: 20 }], ridges: [{ ...tunnel, cover: 12 }] });
const plan = createDressingPlan(road, SEED, { scene: 'mountain', relief, viaducts: [viaduct], tunnels: [tunnel] });
const surface = new RoadSurface(road, { ground: relief.ground });
const layout = layoutSignAtlas(plan.signs.flatMap((p) => p.plates.map(plateKey)));
const rect = (key: string) => cellUv(layout, key);

/** A mesh is sound: finite numbers, unit normals, indices in range, no degenerate index triples. */
function expectSound(mesh: MeshData, label: string): void {
  expect(mesh.indices.length % 3, `${label}: whole triangles`).toBe(0);
  for (let i = 0; i < mesh.positions.length; i++) {
    if (!Number.isFinite(mesh.positions[i]!)) throw new Error(`${label}: position ${i} is not finite`);
  }
  for (let i = 0; i < mesh.vertexCount; i++) {
    const l = Math.hypot(mesh.normals[i * 3]!, mesh.normals[i * 3 + 1]!, mesh.normals[i * 3 + 2]!);
    if (!(Math.abs(l - 1) < 1e-3)) throw new Error(`${label}: normal ${i} has length ${l}`);
  }
  for (let i = 0; i < mesh.data.length; i++) if (!Number.isFinite(mesh.data[i]!)) throw new Error(`${label}: data ${i} is not finite`);
  for (let i = 0; i < mesh.uvs.length; i++) if (!Number.isFinite(mesh.uvs[i]!)) throw new Error(`${label}: uv ${i} is not finite`);
  for (let i = 0; i < mesh.indices.length; i++) {
    if (mesh.indices[i]! >= mesh.vertexCount) throw new Error(`${label}: index ${i} out of range`);
  }
}

/** Share of triangles whose geometric normal agrees with their vertex normals. */
function facingShare(mesh: MeshData): number {
  let good = 0, total = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const a = mesh.indices[t]!, b = mesh.indices[t + 1]!, c = mesh.indices[t + 2]!;
    const p = (i: number, k: number): number => mesh.positions[i * 3 + k]!;
    const e1 = [p(b, 0) - p(a, 0), p(b, 1) - p(a, 1), p(b, 2) - p(a, 2)], e2 = [p(c, 0) - p(a, 0), p(c, 1) - p(a, 1), p(c, 2) - p(a, 2)];
    const n = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
    const area = Math.hypot(n[0]!, n[1]!, n[2]!);
    if (area < 1e-9) continue;
    let d = 0;
    for (const v of [a, b, c]) d += n[0]! * mesh.normals[v * 3]! + n[1]! * mesh.normals[v * 3 + 1]! + n[2]! * mesh.normals[v * 3 + 2]!;
    total++;
    if (d > 0) good++;
  }
  return total ? good / total : 1;
}

function expectBoxes(boxes: readonly ColliderBox[], label: string): void {
  for (const b of boxes) {
    for (const v of [...b.center, ...b.half, ...b.quat]) expect(Number.isFinite(v), `${label}: finite collider`).toBe(true);
    expect(Math.hypot(...b.quat)).toBeCloseTo(1, 5);
    for (const h of b.half) expect(h).toBeGreaterThan(0);
  }
}

const soundParts = (parts: Parts, label: string): Record<string, MeshData> => {
  const out: Record<string, MeshData> = {};
  for (const b of BUCKETS) {
    const m = parts[b].build();
    expectSound(m, `${label}/${b}`);
    out[b] = m;
  }
  expectBoxes(parts.colliders, label);
  return out;
};

describe('mesh builder', () => {
  it('builds boxes with outward flat faces', () => {
    const b = new MeshBuilder();
    b.box([1, 2, 3], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 1, 2]);
    const m = b.build();
    expect(m.triangleCount).toBe(12);
    expectSound(m, 'box');
    expect(facingShare(m)).toBe(1);
    const bounds = b.bounds();
    expect(bounds.min).toEqual([0.5, 1, 1]);
    expect(bounds.max).toEqual([1.5, 3, 5]);
    // a mirrored frame still faces outward
    const c = new MeshBuilder();
    c.box([0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, -1], [1, 1, 1], [0, 0, 0, 0], ['-y']);
    expect(c.build().triangleCount).toBe(10);
    expect(facingShare(c.build())).toBe(1);
  });

  it('winds grids along (column step) × (row step) and smooths normals', () => {
    const b = new MeshBuilder();
    // rows along +Z, columns along +X: X × Z = -Y
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) b.vertex([c, 0, r], [0, 1, 0], c, r);
    b.grid(0, 3, 4);
    b.smoothNormals(0, 0);
    const m = b.build();
    expect(m.triangleCount).toBe(12);
    for (let i = 0; i < m.vertexCount; i++) expect(m.normals[i * 3 + 1]).toBeCloseTo(-1, 6);
    const f = new MeshBuilder();
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) f.vertex([c, 0, r], [0, 1, 0], c, r);
    f.grid(0, 3, 4, true);
    f.smoothNormals(0, 0);
    expect(f.build().normals[1]).toBeCloseTo(1, 6);
  });

  it('appends prefabs through a basis and keeps them facing out', () => {
    const stone = stonePrefab(5, 0);
    expect(stone.triangleCount).toBe(20);
    expect(stonePrefab(5, 1).triangleCount).toBe(80);
    expectSound(stone, 'stone');
    expect(facingShare(stone)).toBe(1);
    const b = new MeshBuilder();
    b.append(stone, [10, 0, 0], [0, 0, 2], [0, 2, 0], [-2, 0, 0], undefined, { scale: 2, offset: [5, 0], uv1: [0.3, 0] });
    const m = b.build();
    expectSound(m, 'appended stone');
    expect(facingShare(m)).toBe(1);
    expect(m.uvs[0]).toBeCloseTo(stone.uvs[0]! * 2 + 5, 6);
    expect(m.uv1[0]).toBeCloseTo(0.3, 6);
    // facets are mapped flat at the prefab's own scale: uv spans about the stone's size
    let uSpan = 0;
    for (let i = 0; i < stone.vertexCount; i++) uSpan = Math.max(uSpan, Math.abs(stone.uvs[i * 2]!));
    expect(uSpan).toBeGreaterThan(0.2);
    expect(uSpan).toBeLessThan(1.2);
    const bounds = b.bounds();
    expect(bounds.min[0]).toBeGreaterThan(8);
    expect(bounds.max[0]).toBeLessThan(12);
    expect(bounds.min[1]).toBeGreaterThanOrEqual(-1e-6);
  });

  it('makes unit quaternions from axes', () => {
    expect(quatFromAxes([1, 0, 0], [0, 1, 0], [0, 0, 1])).toEqual([0, 0, 0, 1]);
    const q = quatFromAxes([0, 0, -1], [0, 1, 0], [1, 0, 0]); // +90° about Y
    expect(q[1]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(q[3]).toBeCloseTo(Math.SQRT1_2, 6);
  });
});

describe('guardrail', () => {
  it('has a W cross-section of real dimensions', () => {
    const p = wBeamProfile(19);
    expect(p[0]!.y).toBeCloseTo(-RAIL.halfHeight, 9);
    expect(p[18]!.y).toBeCloseTo(RAIL.halfHeight, 9);
    expect(Math.max(...p.map((q) => q.x))).toBeCloseTo(RAIL.depth, 6);
    // edges and the centre valley sit on the back plane; two crests stand proud
    expect(p[0]!.x).toBeCloseTo(0, 6);
    expect(p[9]!.x).toBeCloseTo(0, 6);
    expect(p[18]!.x).toBeCloseTo(0, 6);
    expect(p[3]!.x).toBeGreaterThan(0.07);
    expect(p[15]!.x).toBeGreaterThan(0.07);
    // developed width of a W-beam is roughly 0.48 m
    expect(p[18]!.v).toBeGreaterThan(0.4);
    expect(p[18]!.v).toBeLessThan(0.56);
    // pressed steel: the crests and the valley are flat, the webs between them straight
    const flat = (i: number, j: number): boolean => Math.abs(p[i]!.x - p[j]!.x) < 1e-9;
    expect(flat(4, 5)).toBe(true);
    expect(flat(13, 14)).toBe(true);
    expect(flat(8, 10)).toBe(true);
    expect(p[5]!.y - p[4]!.y).toBeGreaterThan(0.015);
    // the far level keeps the trapezoids without the fold radii
    const far = wBeamProfile(9);
    expect(far).toHaveLength(9);
    expect(Math.max(...far.map((q) => q.x))).toBeCloseTo(RAIL.depth, 6);
    expect(far[4]!.x).toBe(0);
  });

  const run: GuardrailRun = { from: 392, to: 492, side: 1, offset: 3.8, reason: 'bend', startTerminal: 'turndown', endTerminal: 'flare' };
  const chunks = new ChunkSet(road.length, false, 150);
  const flat = new RoadSurface(road);
  const res = buildGuardrail(run, flat, chunks, { seed: SEED, tufts: 0.5, sections: 4, hardware: true });

  it('fits whole bays of about 4 m to the real length of the rail', () => {
    expect(res.baySize).toBeGreaterThan(3.6);
    expect(res.baySize).toBeLessThan(4.4);
    expect(res.bays * res.baySize).toBeCloseTo(res.length, 6);
    // the outside of the left bend is longer than the centre line
    expect(res.length).toBeGreaterThan(run.to - run.from + 4);
    expect(res.posts).toBeGreaterThanOrEqual(res.bays - 1);
    expect(res.posts).toBeLessThanOrEqual(res.bays + 1);
  });

  it('builds sound meshes at both levels of detail, the far one much lighter', () => {
    let near = 0, far = 0, boxes = 0;
    for (const { name, parts } of chunks.all()) {
      const m = soundParts(parts, name);
      near += m.steelNear!.triangleCount;
      far += m.steelFar!.triangleCount;
      boxes += parts.colliders.length;
      // posts and bolts are wound to their normals
      expect(facingShare(m.steelNear!)).toBeGreaterThan(0.97);
    }
    expect(near).toBeGreaterThan(4000);
    expect(far).toBeLessThan(near / 5);
    expect(far).toBeGreaterThan(400);
    // one box per bay, less the buried end
    expect(boxes).toBeGreaterThanOrEqual(res.bays - 3);
    expect(boxes).toBeLessThanOrEqual(res.bays);
  });

  it('stands 0.75 m above the paved edge and sinks to the ground at the turned-down end', () => {
    const tops: { d: number; top: number }[] = [];
    for (const { parts } of chunks.all()) {
      const m = parts.steelFar.build();
      for (let i = 0; i < m.vertexCount; i++) {
        const c = road.closest({ x: m.positions[i * 3]!, y: 0, z: m.positions[i * 3 + 2]! }, 440);
        const edge = flat.edgeHeight(road.sample(c.distance), 1);
        tops.push({ d: c.distance, top: m.positions[i * 3 + 1]! - edge });
      }
    }
    const mid = tops.filter((t) => t.d > 420 && t.d < 470);
    expect(Math.max(...mid.map((t) => t.top))).toBeCloseTo(RAIL.top, 1);
    const start = tops.filter((t) => t.d < 393.5);
    expect(Math.max(...start.map((t) => t.top))).toBeLessThan(0.25);
  });

  it('keeps its colliders on the traffic face and off the road', () => {
    let leads = 0;
    for (const { parts } of chunks.all()) {
      for (const b of parts.colliders) {
        const c = road.closest({ x: b.center[0], y: 0, z: b.center[2] }, 440);
        expect(c.lateral).toBeGreaterThan(3.8);
        // (the box at a free end leads away from the road, so that no square end faces the traffic)
        expect(c.lateral).toBeLessThan(4.7);
        if (c.lateral > 4.4) leads++;
        expect(b.kind).toBe('guardrail');
      }
    }
    expect(leads).toBeGreaterThan(0);
  });
});

describe('signs', () => {
  it('cuts plates to size with rounded corners', () => {
    const tri = plateOutline('curve');
    expect(tri.width).toBe(SIGN.triangleSide);
    expect(tri.height).toBeCloseTo((SIGN.triangleSide * Math.sqrt(3)) / 2, 9);
    expect(tri.outline.length).toBe(15);
    for (const [x, y] of tri.outline) {
      expect(Math.abs(x)).toBeLessThanOrEqual(tri.width / 2 + 1e-9);
      expect(y).toBeGreaterThanOrEqual(-1e-9);
      expect(y).toBeLessThanOrEqual(tri.height + 1e-9);
    }
    const sq = roundCorners([[0, 0], [1, 0], [1, 1], [0, 1]], [0.1], 4);
    expect(sq.length).toBe(20);
    // counter-clockwise: positive area
    let area = 0;
    for (let i = 0; i < sq.length; i++) { const a = sq[i]!, b = sq[(i + 1) % sq.length]!; area += a[0] * b[1] - b[0] * a[1]; }
    expect(area / 2).toBeGreaterThan(0.98);
    expect(area / 2).toBeLessThan(1);
  });

  it('hangs the advisory plate under its warning and tops the post below the apex', () => {
    const { placed, top } = stackPlates([{ kind: 'curve', facing: 1, turn: 1, value: 0 }, { kind: 'advisory', facing: 1, turn: 0, value: 40 }]);
    const w = placed.find((p) => p.plate.kind === 'curve')!, a = placed.find((p) => p.plate.kind === 'advisory')!;
    expect(a.bottom + a.height).toBeLessThan(w.bottom);
    expect(a.bottom).toBeGreaterThan(1.1);
    expect(top).toBeLessThan(w.bottom + w.height);
    expect(top).toBeGreaterThan(w.bottom + 0.4);
  });

  it('builds every planned post with faces toward the traffic that reads them', () => {
    const parts = createParts();
    for (const post of plan.signs) buildSignPost(post, surface, parts, { seed: SEED, rect });
    const m = soundParts(parts, 'signs');
    expect(m.sheet!.triangleCount).toBeGreaterThan(plan.signs.length * 20);
    expect(facingShare(m.sheet!)).toBe(1);
    expect(facingShare(m.steelNear!)).toBeGreaterThan(0.98);
    expect(parts.colliders.length).toBe(plan.signs.length);

    // one post in detail: a forward-facing warning shows its face to drivers coming from behind it
    const one = createParts();
    const post = plan.signs.find((p) => p.plates.some((pl) => pl.kind === 'curve' && pl.facing === 1))!;
    buildSignPost(post, surface, one, { seed: SEED, rect });
    const sheet = one.sheet.build();
    const s = road.sample(post.distance);
    let towardDriver = 0;
    for (let i = 0; i < sheet.vertexCount; i++) towardDriver += -(sheet.normals[i * 3]! * s.tangent.x + sheet.normals[i * 3 + 2]! * s.tangent.z);
    expect(towardDriver / sheet.vertexCount).toBeGreaterThan(0.95);
    // UVs stay inside the atlas cells
    for (let i = 0; i < sheet.uvs.length; i++) { expect(sheet.uvs[i]).toBeGreaterThanOrEqual(0); expect(sheet.uvs[i]).toBeLessThanOrEqual(1); }
    // the post stands beside the road, not on it
    const b = one.sheet.bounds();
    const c = road.closest({ x: (b.min[0] + b.max[0]) / 2, y: 0, z: (b.min[2] + b.max[2]) / 2 }, post.distance);
    expect(Math.abs(c.lateral)).toBeGreaterThan(road.halfWidth + 0.5);
  });

  it('packs the atlas without overlaps and keys plates by what they show', () => {
    expect(plateKey({ kind: 'curve', turn: 1, value: 0 })).toBe('curve:L');
    expect(plateKey({ kind: 'chevron', turn: -1, value: 0 })).toBe('chevron:R');
    expect(plateKey({ kind: 'advisory', turn: 0, value: 40 })).toBe('advisory:40');
    const cells = [...layout.cells.entries()];
    expect(cells.length).toBeGreaterThan(12);
    for (const [, r] of cells) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(layout.size);
      expect(r.y + r.h).toBeLessThanOrEqual(layout.size);
    }
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i]![1], b = cells[j]![1];
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart, `${cells[i]![0]} overlaps ${cells[j]![0]}`).toBe(true);
      }
    }
    expect(layoutSignAtlas(['curve:L'])).toEqual(layoutSignAtlas(['curve:L', 'curve:L']));
    const uv = cellUv(layout, 'delinNear');
    expect(uv.u1).toBeGreaterThan(uv.u0);
    expect(uv.v1).toBeGreaterThan(uv.v0);
    expect(() => layoutSignAtlas(['bogus:1'])).toThrow();
  });
});

describe('delineators', () => {
  const parts = createParts();
  const nearSide = (facing: 1 | -1): 1 | -1 => facing;
  let built = 0;
  for (const item of plan.delineators) if (buildDelineator(item, surface, parts, { seed: SEED, rect, nearSide, guardrails: plan.guardrails, roadLength: road.length, closed: false })) built++;

  it('builds posts and rail reflectors as sound, outward-facing meshes', () => {
    const m = soundParts(parts, 'delineators');
    expect(built).toBeGreaterThan(plan.delineators.length * 0.8);
    expect(m.sheet!.triangleCount).toBeGreaterThan(built * 4);
    expect(facingShare(m.sheet!)).toBe(1);
  });

  it('stands a post about a metre tall with the red lens toward its own lane', () => {
    const one = createParts();
    const item = plan.delineators.find((d) => d.mount === 'post' && d.side === 1)!;
    buildDelineator(item, surface, one, { seed: SEED, rect, nearSide, guardrails: [], roadLength: road.length, closed: false });
    const b = one.sheet.bounds();
    expect(b.max[1] - b.min[1]).toBeGreaterThan(DELINEATOR.height);
    expect(b.max[1] - b.min[1]).toBeLessThan(DELINEATOR.height + 0.3);
    // the face whose normal points back along the road (toward forward traffic) uses the near cell
    const m = one.sheet.build();
    const s = road.sample(item.distance);
    const near = cellUv(layout, 'delinNear');
    let checked = 0;
    for (let i = 0; i < m.vertexCount; i++) {
      const back = -(m.normals[i * 3]! * s.tangent.x + m.normals[i * 3 + 2]! * s.tangent.z);
      if (back > 0.5) {
        expect(m.uvs[i * 2]).toBeGreaterThanOrEqual(near.u0 - 1e-6);
        expect(m.uvs[i * 2]).toBeLessThanOrEqual(near.u1 + 1e-6);
        checked++;
      }
    }
    expect(checked).toBe(4);
  });
});

describe('rock faces and walls', () => {
  it('lays beds bottom to top: massive ribs, ordinary beds and packets of thin flags', () => {
    const beds = bedding(-2, 60, 7);
    expect(beds[0]!.base).toBe(-2);
    for (let i = 1; i < beds.length; i++) expect(beds[i]!.base).toBeCloseTo(beds[i - 1]!.base + beds[i - 1]!.thick, 9);
    expect(beds[beds.length - 1]!.base + beds[beds.length - 1]!.thick).toBeGreaterThanOrEqual(60);
    expect(bedding(-2, 60, 7)).toEqual(beds);
    expect(beds.some((b) => b.soft)).toBe(true);
    expect(beds.every((b) => b.thick >= 0.1 && b.thick <= 2.6)).toBe(true);
    for (const kind of ['massive', 'medium', 'flaggy'] as const) expect(beds.some((b) => b.kind === kind), kind).toBe(true);
    // nothing like courses: thicknesses range over more than a factor of ten
    const thick = beds.map((b) => b.thick);
    expect(Math.max(...thick) / Math.min(...thick)).toBeGreaterThan(10);
    // a group is a run of beds of one kind, and groups follow each other bottom to top
    for (let i = 1; i < beds.length; i++) {
      expect(beds[i]!.group).toBeGreaterThanOrEqual(beds[i - 1]!.group);
      if (beds[i]!.group === beds[i - 1]!.group) expect(beds[i]!.kind).toBe(beds[i - 1]!.kind);
    }
  });

  it('gives each group of beds its own joints, wider apart in thicker rock, leaning both ways', () => {
    const massive = jointSet('massive', 3, 100, 300, 42), flags = jointSet('flaggy', 4, 100, 300, 42), other = jointSet('massive', 5, 100, 300, 42);
    const gaps = (j: { m: number }[]): number[] => j.slice(1).map((q, i) => q.m - j[i]!.m);
    expect(Math.min(...gaps(massive))).toBeGreaterThanOrEqual(2.4 - 1e-9);
    expect(Math.max(...gaps(massive))).toBeLessThanOrEqual(7.2 + 1e-9);
    expect(Math.max(...gaps(flags))).toBeLessThanOrEqual(1.9 + 1e-9);
    // staggered: another group's joints are not where this group's are
    expect(other.map((q) => q.m)).not.toEqual(massive.map((q) => q.m));
    expect(massive.some((q) => q.lean > 0.05) && massive.some((q) => q.lean < -0.05)).toBe(true);
    expect(massive[0]!.m).toBeLessThan(100);
    expect(massive[massive.length - 1]!.m).toBeGreaterThan(300);
    expect(jointSet('massive', 3, 100, 300, 42)).toEqual(massive);
  });

  const chunks = new ChunkSet(road.length, false, 150);
  const run = plan.rockFaces[0]!;
  const res = buildRockFace(run, surface, chunks, { seed: SEED, step: 0.5, stones: 0.8, growth: 1 });

  it('builds a face that rises from the toe to the ground above and faces the road', () => {
    expect(res.peak).toBeGreaterThan(3);
    expect(res.peak).toBeLessThan(18);
    expect(res.beds).toBeGreaterThan(12);
    expect(res.joints).toBeGreaterThan(300);
    let near = 0, far = 0;
    for (const { name, parts } of chunks.all()) {
      const m = soundParts(parts, name);
      near += m.rockNear!.triangleCount;
      far += m.rockFar!.triangleCount;
      // (the strips under overhanging beds face down while their corners carry the normals of the
      // faces they join: those few are the triangles that "disagree")
      if (m.rockNear!.triangleCount) expect(facingShare(m.rockNear!)).toBeGreaterThan(0.88);
      if (m.rockFar!.triangleCount) expect(facingShare(m.rockFar!)).toBeGreaterThan(0.88);
      // nothing pokes into the carriageway
      for (let i = 0; i < m.rockNear!.vertexCount; i++) {
        const x = m.rockNear!.positions[i * 3]!, z = m.rockNear!.positions[i * 3 + 2]!;
        if (i % 7 === 0) expect(Math.abs(road.closest({ x, y: 0, z }).lateral)).toBeGreaterThan(road.halfWidth + 0.35);
      }
    }
    expect(near).toBeGreaterThan(8000);
    expect(far).toBeLessThan(near / 4);
    expect(far).toBeGreaterThan(300);
  });

  it('maps its texture without shear: neighbouring columns agree on where a row is', () => {
    // one chunk, no stones or growth: the rockNear bucket is then the face alone
    const one = new ChunkSet(road.length, false, 1e9);
    buildRockFace(run, surface, one, { seed: SEED, step: 0.5, stones: 0, growth: 0 });
    const m = one.chunks[0]!.rockNear.build();
    let quads = 0, sheared = 0, jump5 = 0, jump15 = 0, smeared = 0;
    for (let t = 0; t < m.indices.length; t += 3) {
      const [a, b, c] = [m.indices[t]!, m.indices[t + 1]!, m.indices[t + 2]!];
      const P = (i: number): [number, number, number] => [m.positions[i * 3]!, m.positions[i * 3 + 1]!, m.positions[i * 3 + 2]!];
      const U = (i: number): [number, number] => [m.uvs[i * 2]!, m.uvs[i * 2 + 1]!];
      const pa = P(a), pb = P(b), pc = P(c), ua = U(a), ub = U(b), uc = U(c);
      const e1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]] as const, e2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]] as const;
      const l1 = Math.hypot(...e1), l2 = Math.hypot(...e2);
      // the strips along joints and bedding planes carry the crack (the material draws them dark),
      // not the texture: their three corners all lie on a seam. The soil lip is not rock either.
      if (l1 < 0.12 || l2 < 0.12) continue;
      if (Math.max(m.data[a * 4]!, m.data[b * 4]!, m.data[c * 4]!) < 1e-3) continue;
      if (Math.max(m.data[a * 4 + 2]!, m.data[b * 4 + 2]!, m.data[c * 4 + 2]!) > 0.5) continue;
      const d1 = [ub[0] - ua[0], ub[1] - ua[1]] as const, d2 = [uc[0] - ua[0], uc[1] - ua[1]] as const;
      const angle3 = Math.acos(Math.max(-1, Math.min(1, (e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / (l1 * l2))));
      const angle2 = Math.acos(Math.max(-1, Math.min(1, (d1[0] * d2[0] + d1[1] * d2[1]) / ((Math.hypot(...d1) || 1) * (Math.hypot(...d2) || 1)))));
      quads++;
      if (Math.abs(angle3 - angle2) > Math.PI / 4) sheared++;
      // a smear: a face of real size with a sliver of texture stretched over it (the side of a
      // block that stands proud of its neighbour, mapped by `metres along` alone)
      const area3 = 0.5 * l1 * l2 * Math.sin(angle3), area2 = 0.5 * Math.abs(d1[0] * d2[1] - d1[1] * d2[0]);
      if (area3 > 0.01 && area2 < area3 * 0.3) smeared++;
      // along a row (the first edge of every triangle steps along the face or up it): how far v moves beyond the true rise
      for (const [e, d] of [[e1, d1], [e2, d2]] as const) {
        if (Math.abs(d[0]) < 0.2) continue;
        const beyond = Math.abs(d[1]) - Math.abs(e[1]) - Math.abs(d[0]) * 0.75;
        if (beyond > 0.05) jump5++;
        if (beyond > 0.15) jump15++;
      }
    }
    expect(quads).toBeGreaterThan(10000);
    // (the review measured 3.6 % of quads sheared more than 45° before this was fixed)
    expect(sheared / quads).toBeLessThan(0.012);
    expect(jump15 / quads).toBeLessThan(0.004);
    expect(jump5 / quads).toBeLessThan(0.02);
    expect(smeared / quads).toBeLessThan(0.01);
    console.log(`rock texture: ${quads} triangles, sheared ${(100 * sheared / quads).toFixed(2)} %, smeared ${(100 * smeared / quads).toFixed(2)} %, v jumps > 5 cm ${(100 * jump5 / quads).toFixed(2)} %, > 15 cm ${(100 * jump15 / quads).toFixed(2)} %`);
  }, 30_000);

  it('puts stones, scree, soil, growth and colliders at its foot and brow', () => {
    const kinds: Record<string, number> = {};
    let boxes = 0, foliage = 0, gravel = 0;
    for (const { parts } of chunks.all()) {
      for (const [k, v] of Object.entries(parts.kinds)) kinds[k] = (kinds[k] ?? 0) + v;
      boxes += parts.colliders.length;
      foliage += parts.foliage.triangleCount;
      gravel += parts.gravel.triangleCount;
    }
    expect(kinds.rockfall).toBeGreaterThan(1000);
    expect(kinds.scree).toBeGreaterThan(100);
    expect(kinds.browSoil).toBeGreaterThan(100);
    // turf along the whole lip
    expect(kinds.tufts).toBeGreaterThan((run.to - run.from) * 4);
    expect(foliage).toBeGreaterThan(400);
    expect(gravel).toBe(kinds.scree! + kinds.browSoil!);
    expect(boxes).toBeGreaterThan((run.to - run.from) / 6);
  });

  it('makes the same colliders whatever the mesh detail', () => {
    const boxesAt = (step: number): ColliderBox[] => {
      const c = new ChunkSet(road.length, false, 150);
      buildRockFace(run, surface, c, { seed: SEED, step, stones: 0, growth: 0 });
      return c.all().flatMap((x) => x.parts.colliders);
    };
    const fine = boxesAt(0.4), coarse = boxesAt(1.0);
    expect(fine.length).toBeGreaterThan(20);
    expect(coarse).toEqual(fine);
    expect(fine).toEqual(rockFaceColliders(run, surface, SEED).map((b) => b.box));
    // one box every 4 m, no taller than a car can reach, standing in front of the toe by at least 0.3 m
    const layout = rockFaceLayout(run, surface, 1);
    expect(layout.ds).toBeCloseTo(ROCK.layoutStep, 1);
    for (const b of fine) {
      expect(b.half[1] * 2).toBeLessThanOrEqual(ROCK.colliderHeight + 1e-9);
      expect(b.half[0] * 2).toBeLessThan(ROCK.colliderStep + 0.6);
      expect(b.kind).toBe('rock');
    }
    // and the rock stays behind its colliders' faces where a car can touch it
    const c = new ChunkSet(road.length, false, 1e9);
    buildRockFace(run, surface, c, { seed: SEED, step: 0.5, stones: 0, growth: 0 });
    const mesh = c.chunks[0]!.rockNear.build();
    let innermostRock = Infinity, innermostBox = Infinity;
    for (let i = 0; i < mesh.vertexCount; i++) {
      const cl = road.closest({ x: mesh.positions[i * 3]!, y: 0, z: mesh.positions[i * 3 + 2]! });
      if (mesh.positions[i * 3 + 1]! - road.sample(cl.distance).position.y < 2.5) innermostRock = Math.min(innermostRock, Math.abs(cl.lateral));
    }
    for (const b of fine) innermostBox = Math.min(innermostBox, Math.abs(road.closest({ x: b.center[0], y: 0, z: b.center[2] }).lateral) - b.half[2]);
    expect(innermostBox).toBeLessThan(innermostRock + 0.25);
    expect(innermostBox).toBeGreaterThan(road.halfWidth + 0.6);
  }, 30_000);

  it('matches at chunk seams: shared columns carry identical positions and normals', () => {
    const all = chunks.all().map((c) => c.parts.rockNear.build()).filter((m) => m.vertexCount > 0);
    expect(all.length).toBeGreaterThanOrEqual(2);
    const key = (m: MeshData, i: number): string => `${m.positions[i * 3]!.toFixed(4)},${m.positions[i * 3 + 1]!.toFixed(4)},${m.positions[i * 3 + 2]!.toFixed(4)}`;
    // clamped rows share positions, so a position may carry several normals
    const first = new Map<string, [number, number, number][]>();
    for (let i = 0; i < all[0]!.vertexCount; i++) {
      const k = key(all[0]!, i);
      first.set(k, [...(first.get(k) ?? []), [all[0]!.normals[i * 3]!, all[0]!.normals[i * 3 + 1]!, all[0]!.normals[i * 3 + 2]!]]);
    }
    let shared = 0;
    for (let i = 0; i < all[1]!.vertexCount; i++) {
      const list = first.get(key(all[1]!, i));
      if (!list) continue;
      shared++;
      const n: [number, number, number] = [all[1]!.normals[i * 3]!, all[1]!.normals[i * 3 + 1]!, all[1]!.normals[i * 3 + 2]!];
      expect(list.some((m) => Math.hypot(m[0] - n[0], m[1] - n[1], m[2] - n[2]) < 1e-5), `seam normal ${i}`).toBe(true);
    }
    expect(shared).toBeGreaterThan(20);
  });

  it('builds retaining and dry-stone walls with copings and colliders', () => {
    const c2 = new ChunkSet(road.length, false, 150);
    const flat = new RoadSurface(road);
    const r = buildRetainingWall({ from: 100, to: 160, side: 1, offset: 5.2, height: 2.4, kind: 'retaining' }, flat, c2, { seed: SEED, copings: true });
    const d = buildDryStoneWall({ from: 200, to: 290, side: -1, offset: 6.7, height: 1.0, kind: 'drystone' }, flat, c2, { seed: SEED, copings: true });
    expect(r.peak).toBeGreaterThan(1.8);
    expect(r.peak).toBeLessThan(2.6);
    expect(d.peak).toBeGreaterThan(0.8);
    expect(d.peak).toBeLessThan(1.25);
    let retaining = 0, dry = 0, copes = 0, boxes = 0;
    for (const { name, parts } of c2.all()) {
      const m = soundParts(parts, name);
      retaining += m.retaining!.triangleCount;
      dry += m.drystone!.triangleCount;
      copes += m.rockNear!.triangleCount;
      boxes += parts.colliders.length;
      if (m.retaining!.triangleCount) expect(facingShare(m.retaining!)).toBeGreaterThan(0.9);
      if (m.drystone!.triangleCount) expect(facingShare(m.drystone!)).toBeGreaterThan(0.95);
    }
    expect(retaining).toBeGreaterThan(500);
    expect(dry).toBeGreaterThan(700);
    // five to nine coping slabs a metre, twelve triangles each (and some rubble where it has tumbled)
    expect(copes).toBeGreaterThan(90 * 5 * 12);
    expect(copes).toBeLessThan(90 * 9 * 12 + 4000);
    expect(boxes).toBeGreaterThan(25);
  });

  it('copes a wall with slabs: flat-faced, low, and a fraction of the triangles far away', () => {
    const slab = slabPrefab(3);
    expect(slab.triangleCount).toBe(12);
    expectSound(slab, 'slab');
    expect(facingShare(slab)).toBe(1);
    const c3 = new ChunkSet(road.length, false, 1e9);
    const flat = new RoadSurface(road);
    buildDryStoneWall({ from: 200, to: 290, side: -1, offset: 6.7, height: 1.0, kind: 'drystone' }, flat, c3, { seed: SEED, copings: true });
    const near = c3.chunks[0]!.rockNear, far = c3.chunks[0]!.rockFar;
    expect(far.triangleCount).toBeGreaterThan(90 * 1.5 * 12);
    expect(far.triangleCount).toBeLessThan(near.triangleCount / 2.5);
    // no shark's teeth: the copings stand at most a quarter of a metre above the wall
    const top = near.bounds().max[1], wallTop = c3.chunks[0]!.drystone.bounds().max[1];
    expect(top - wallTop).toBeLessThan(0.3);
    expect(top - wallTop).toBeGreaterThan(0.08);
  });
});

describe('kerbs, channel, drains and shoulders', () => {
  it('lays kerb stones about a metre long with the upstand above the paved edge', () => {
    const chunks = new ChunkSet(road.length, false, 150);
    const flat = new RoadSurface(road);
    const res = buildKerb({ from: 400, to: 470, side: -1, offset: road.halfWidth + 0.04, kind: 'stone', channel: false }, flat, chunks, { seed: SEED, colliders: true });
    // the inside of the bend is shorter than the centre line
    expect(res.stones).toBeGreaterThanOrEqual(62);
    expect(res.stones).toBeLessThanOrEqual(70);
    let boxes = 0;
    for (const { name, parts } of chunks.all()) {
      const m = soundParts(parts, name);
      boxes += parts.colliders.length;
      if (!m.concrete!.triangleCount) continue;
      expect(facingShare(m.concrete!)).toBe(1);
      for (let i = 0; i < m.concrete!.vertexCount; i += 5) {
        const c = road.closest({ x: m.concrete!.positions[i * 3]!, y: 0, z: m.concrete!.positions[i * 3 + 2]! }, 435);
        const edge = flat.edgeHeight(road.sample(c.distance), -1);
        expect(m.concrete!.positions[i * 3 + 1]! - edge).toBeLessThan(KERB.height + 0.02);
        expect(m.concrete!.positions[i * 3 + 1]! - edge).toBeGreaterThan(-0.08);
        expect(c.lateral).toBeLessThan(-(road.halfWidth + 0.02));
      }
    }
    // one ramp for every four stones
    expect(boxes).toBe(Math.ceil(res.stones / KERB.colliderStones));
    // every face vertex knows where it is along its stone (uv1 = metres along, the stone's length):
    // the material draws the joints by it
    let starts = 0, ends = 0;
    for (const { name, parts } of chunks.all()) {
      const m = soundParts(parts, name);
      if (!m.concrete!.triangleCount) continue;
      for (let i = 0; i < m.concrete!.vertexCount; i++) {
        const u1 = m.concrete!.uv1[i * 2]!, len = m.concrete!.uv1[i * 2 + 1]!;
        if (len === 0) continue; // the joints' end faces
        // (a run ends with whatever is left over, never under 0.3 m)
        expect(len).toBeGreaterThan(0.29);
        expect(len).toBeLessThan(1.2);
        if (u1 === 0) starts++;
        else if (Math.abs(u1 - len) < 1e-6) ends++;
      }
    }
    expect(starts).toBe(res.stones * 8);
    expect(ends).toBe(res.stones * 8);
  });

  it('makes an upstand a ramp a wheel can climb, not a step', () => {
    const [ramp, top] = upstandColliders([0, 0, 0], [4, 0.12, 0], [0, 0, 1], 0.12, 'kerb', 0.5);
    expect(rampRun(0.12)).toBeCloseTo(0.2078, 3);
    // the ramp's upper face runs from the foot line to the top edge: its normal leans 30° back over the road
    const rot = (q: readonly number[], v: readonly number[]): number[] => {
      const [x, y, z, w] = q as [number, number, number, number], [vx, vy, vz] = v as [number, number, number];
      const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
      return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
    };
    const n = rot(ramp!.quat, [0, 1, 0]);
    expect(n[1]).toBeCloseTo(Math.cos(Math.PI / 6) * Math.cos(Math.atan(0.03)), 2);
    expect(n[2]).toBeCloseTo(-0.5, 2);
    // its top face passes through the foot (z = 0, at the pavement) and the top edge (z = run, 0.12 up)
    const face = (p: number[]): number => (p[0]! - ramp!.center[0]) * n[0]! + (p[1]! - ramp!.center[1]) * n[1]! + (p[2]! - ramp!.center[2]) * n[2]! - ramp!.half[1];
    expect(Math.abs(face([2, 0.06, 0]))).toBeLessThan(2e-3);
    expect(Math.abs(face([2, 0.06 + 0.12 * Math.cos(Math.atan(0.03)), rampRun(0.12)]))).toBeLessThan(6e-3);
    // the flat behind it lies at the top level
    const up = rot(top!.quat, [0, 1, 0]);
    expect(up[1]).toBeGreaterThan(0.999);
    expect(top!.center[1] + top!.half[1]).toBeCloseTo(0.06 + 0.12, 2);
    expect(top!.center[2]).toBeCloseTo(rampRun(0.12) + 0.25, 2);
    for (const b of [ramp!, top!]) expect(Math.hypot(...b.quat)).toBeCloseTo(1, 6);
    expect(upstandColliders([0, 0, 0], [4, 0, 0], [0, 0, -1], 0.12, 'kerb')).toHaveLength(1);
  });

  it('builds the channel, its grates and gravel strips as sound meshes', () => {
    const chunks = new ChunkSet(road.length, false, 150);
    for (const k of plan.kerbs) buildKerb(k, surface, chunks, { seed: SEED, colliders: false, drains: plan.drains.filter((d) => d.side === k.side && d.distance > k.from && d.distance < k.to).map((d) => d.distance) });
    for (const d of plan.drains) buildDrain(d, surface, chunks, SEED);
    for (const s of plan.shoulders) buildShoulder(s, surface, chunks);
    let channel = 0, drains = 0, gravel = 0;
    for (const { name, parts } of chunks.all()) {
      const m = soundParts(parts, name);
      channel += parts.kinds.channel ?? 0;
      drains += parts.kinds.drain ?? 0;
      gravel += m.gravel!.triangleCount;
      if (m.gravel!.triangleCount) expect(facingShare(m.gravel!)).toBe(1);
      if (m.concrete!.triangleCount) expect(facingShare(m.concrete!)).toBeGreaterThan(0.99);
    }
    expect(channel).toBeGreaterThan(500);
    expect(drains).toBeGreaterThan(plan.drains.length * 100);
    expect(gravel).toBeGreaterThan(300);
  });

  it('sets each grate in the plane of its channel, over a pit', () => {
    // a banked bend: the channel follows the road's crossfall, and so must the grate
    const item = plan.drains.find((d) => Math.abs(road.sample(d.distance).right.y) > 0.03) ?? plan.drains[0]!;
    const run = plan.kerbs.find((k) => k.channel && k.side === item.side && item.distance > k.from && item.distance < k.to)!;
    const c = new ChunkSet(road.length, false, 1e9);
    buildKerb(run, surface, c, { seed: SEED, colliders: false, drains: [item.distance] });
    const channel = c.chunks[0]!.concrete.build();
    const c2 = new ChunkSet(road.length, false, 1e9);
    buildDrain(item, surface, c2, SEED);
    const grate = c2.chunks[0]!.steelNear.build();
    // the channel surface near a point, leaving out the pit: the highest channel vertex within reach
    const s = road.sample(item.distance);
    const local = (x: number, z: number): { a: number; o: number } => ({ a: (x - s.position.x) * s.tangent.x + (z - s.position.z) * s.tangent.z, o: ((x - s.position.x) * s.right.x + (z - s.position.z) * s.right.z) * item.side });
    const rim: { o: number; y: number }[] = [];
    let pitFloor = Infinity, rimLevel = -Infinity;
    for (let i = 0; i < channel.vertexCount; i++) {
      const l = local(channel.positions[i * 3]!, channel.positions[i * 3 + 2]!);
      if (Math.abs(l.a) > DRAIN.half + 0.05) continue;
      const y = channel.positions[i * 3 + 1]!;
      if (Math.abs(l.a) < DRAIN.half - 0.02 && Math.abs(l.o - item.offset) < DRAIN.half - 0.05) pitFloor = Math.min(pitFloor, y);
      if (Math.abs(l.a) > DRAIN.half) { rim.push({ o: l.o, y }); rimLevel = Math.max(rimLevel, y); }
    }
    expect(rimLevel - pitFloor).toBeGreaterThan(DRAIN.pit * 0.8);
    // the grate's frame hugs the channel on both its edges: neither floats like a tray
    const at = (o: number): number => rim.reduce((best, r) => (Math.abs(r.o - o) < Math.abs(best.o - o) ? r : best)).y;
    for (const edge of [-DRAIN.half, DRAIN.half]) {
      let top = -Infinity;
      for (let i = 0; i < grate.vertexCount; i++) {
        const l = local(grate.positions[i * 3]!, grate.positions[i * 3 + 2]!);
        if (Math.abs(l.o - (item.offset + edge)) < 0.03) top = Math.max(top, grate.positions[i * 3 + 1]!);
      }
      expect(top - at(item.offset + edge), `grate edge ${edge}`).toBeLessThan(0.03);
      expect(top - at(item.offset + edge), `grate edge ${edge}`).toBeGreaterThan(-0.02);
    }
  });
});

describe('viaduct', () => {
  it('lays out equal arches between abutments', () => {
    const l = viaductLayout(120, 7);
    expect(l.spans).toBe(7);
    expect(l.spanStarts).toHaveLength(7);
    expect(l.piers).toHaveLength(6);
    expect(2 * VIADUCT.abutment + 7 * l.clearSpan + 6 * VIADUCT.pier).toBeCloseTo(120, 9);
    expect(l.radius).toBeCloseTo(l.clearSpan / 2, 9);
    // crown of the arch sits `crown` below the deck; the springing a radius lower
    const mid = l.spanStarts[3]! + l.radius;
    expect(intradosAt(l, mid)).toBeCloseTo(-VIADUCT.crown, 9);
    expect(intradosAt(l, l.spanStarts[3]!)).toBeCloseTo(l.springing, 6);
    expect(intradosAt(l, (l.piers[2]![0] + l.piers[2]![1]) / 2)).toBeNull();
    expect(intradosAt(l, 1)).toBeNull();
    expect(() => viaductLayout(20, 7)).toThrow();
    // the number of arches that suits a length never leaves an arch too narrow
    for (const len of [12, 13, 20, 26, 34, 50, 120, 400]) {
      const n = archesFor(len);
      expect(viaductLayout(len, n).clearSpan, `clear span for ${len} m`).toBeGreaterThan(3);
    }
    expect(archesFor(120)).toBe(7);
    expect(archesFor(12)).toBe(1);
  });

  const parts = createParts();
  const res = buildViaduct(plan.viaducts[0]!, surface, parts, { seed: SEED, depth: 20, corbels: true, growth: 1 });

  it('builds a sound structure whose piers reach the valley floor', () => {
    const m = soundParts(parts, 'viaduct');
    expect(m.ashlar!.triangleCount).toBeGreaterThan(5000);
    expect(m.ashlar!.triangleCount).toBeLessThan(40000);
    expect(facingShare(m.ashlar!)).toBeGreaterThan(0.995);
    // weeds and ivy at the feet of the piers
    expect(m.foliage!.triangleCount).toBeGreaterThan(100);
    expect(res.tallest).toBeGreaterThan(15);
    const b = parts.ashlar.bounds();
    const deck = road.sample((viaduct.from + viaduct.to) / 2).position.y;
    // the capped piers in the parapet stand above the coping
    expect(b.max[1]).toBeGreaterThan(deck + VIADUCT.parapetHeight + 0.3);
    expect(b.max[1]).toBeLessThan(deck + VIADUCT.parapetHeight + 1.5);
    expect(b.min[1]).toBeLessThan(deck - 18);
    expect(res.halfWidth).toBeCloseTo(road.halfWidth + VIADUCT.footway + VIADUCT.parapetThickness, 9);
  });

  it('leaves the carriageway clear and walls it with parapets', () => {
    const m = parts.ashlar.build();
    const deck = (d: number): number => road.sample(d).position.y;
    for (let i = 0; i < m.vertexCount; i += 3) {
      const x = m.positions[i * 3]!, y = m.positions[i * 3 + 1]!, z = m.positions[i * 3 + 2]!;
      const c = road.closest({ x, y: 0, z }, 600);
      // anything above the road surface is outside the paved width
      if (y > deck(c.distance) - 0.02 && c.distance > viaduct.from + 1 && c.distance < viaduct.to - 1) expect(Math.abs(c.lateral)).toBeGreaterThan(road.halfWidth);
    }
    // (the leads outside each end stand back behind the rails: dressing.kit.test.ts drives past them)
    const parapets = parts.colliders.filter((b) => b.kind === 'parapet' && b.half[2] > 0.1);
    expect(parts.colliders.filter((b) => b.kind === 'parapet').length).toBe(parapets.length + 4);
    expect(parapets.length).toBeGreaterThanOrEqual(50);
    for (const b of parapets) {
      const c = road.closest({ x: b.center[0], y: 0, z: b.center[2] }, 600);
      expect(Math.abs(c.lateral)).toBeGreaterThan(road.halfWidth + VIADUCT.footway);
      expect(Math.abs(c.lateral)).toBeLessThan(res.halfWidth);
    }
    // each footway is a ramp and the flat behind it
    expect(parts.colliders.filter((b) => b.kind === 'kerb').length).toBe(parapets.length * 2);
    expect(parts.colliders.filter((b) => b.kind === 'deck')).toEqual([]);
  });

  it('closes its piers: no gap between the faces under the arches and the outer ones', () => {
    // every edge of the stonework at mid height of a pier is shared or covered: sample the pier's
    // horizontal section and check its outline is a closed loop of faces
    const l = res.layout;
    const [x0, x1] = l.piers[2]!;
    const xm = (x0 + x1) / 2;
    const s = road.sample(viaduct.from + xm);
    const m = parts.ashlar.build();
    const yCut = road.sample(viaduct.from + xm).position.y + l.springing - 3;
    // triangles crossing the cutting plane, as segments in the pier's own (along, across) frame
    const segs: [number, number, number, number][] = [];
    for (let t = 0; t < m.indices.length; t += 3) {
      const pts: [number, number][] = [];
      for (let k = 0; k < 3; k++) {
        const i = m.indices[t + k]!, j = m.indices[t + ((k + 1) % 3)]!;
        const ya = m.positions[i * 3 + 1]!, yb = m.positions[j * 3 + 1]!;
        if ((ya - yCut) * (yb - yCut) >= 0) continue;
        const f = (yCut - ya) / (yb - ya);
        const x = m.positions[i * 3]! + (m.positions[j * 3]! - m.positions[i * 3]!) * f, z = m.positions[i * 3 + 2]! + (m.positions[j * 3 + 2]! - m.positions[i * 3 + 2]!) * f;
        pts.push([(x - s.position.x) * s.tangent.x + (z - s.position.z) * s.tangent.z, (x - s.position.x) * s.right.x + (z - s.position.z) * s.right.z]);
      }
      if (pts.length === 2 && Math.abs(pts[0]![0]) < 2.2 && Math.abs(pts[1]![0]) < 2.2) segs.push([pts[0]![0], pts[0]![1], pts[1]![0], pts[1]![1]]);
    }
    expect(segs.length).toBeGreaterThan(8);
    // every segment end meets another segment's end (the buttresses' cheeks end on the outer faces)
    const ends = segs.flatMap(([a, b, c, d]) => [[a, b], [c, d]] as [number, number][]);
    const onASegment = (p: [number, number]): boolean => segs.some(([a, b, c, d]) => {
      const ex = c - a, ey = d - b, ee = ex * ex + ey * ey || 1;
      const f = Math.max(0, Math.min(1, ((p[0] - a) * ex + (p[1] - b) * ey) / ee));
      return Math.hypot(a + ex * f - p[0], b + ey * f - p[1]) < 0.012;
    });
    let open = 0;
    for (const e of ends) {
      const meets = ends.filter((o) => o !== e && Math.hypot(o[0] - e[0], o[1] - e[1]) < 0.012).length;
      if (meets === 0 && !ends.some((o) => o !== e && false) && !segs.some(([a, b, c, d]) => (Math.hypot(a - e[0], b - e[1]) > 0.012 && Math.hypot(c - e[0], d - e[1]) > 0.012) && onASegment(e))) open++;
    }
    expect(open).toBe(0);
  });

  it('stands each parapet at its own edge of a banked road', () => {
    const banked = createSyntheticRoad({ segments: [{ length: 20 }, { length: 140, radius: 90, ease: 10 }, { length: 20 }], bankGain: 8, maxBank: (5 * Math.PI) / 180 });
    const flat = new RoadSurface(banked);
    const p3 = createParts();
    buildViaduct({ from: 30, to: 150, spans: 7, depth: 16 }, flat, p3, { seed: 2, depth: 16, corbels: false });
    soundParts(p3, 'banked viaduct');
    const sample = banked.sample(90);
    const eL = flat.edgeHeight(sample, -1), eR = flat.edgeHeight(sample, 1);
    expect(Math.abs(eR - eL)).toBeGreaterThan(0.4);
    // the footway ramps start at each side's own paved edge
    const ramps = p3.colliders.filter((b) => b.kind === 'kerb' && b.half[2] < 0.2);
    for (const side of [1, -1] as const) {
      const near = ramps.filter((b) => { const c = banked.closest({ x: b.center[0], y: 0, z: b.center[2] }, 90); return Math.sign(c.lateral) === side && Math.abs(c.distance - 90) < 3; });
      expect(near.length).toBeGreaterThan(0);
      const edge = side === 1 ? eR : eL;
      for (const b of near) expect(Math.abs(b.center[1] - edge)).toBeLessThan(0.12);
    }
  });

  it('follows a curved, climbing road', () => {
    const bend = createSyntheticRoad({ segments: [{ length: 30 }, { length: 120, radius: 140, ease: 20 }, { length: 30 }], elevation: (d) => d * 0.03 });
    const p2 = createParts();
    const r2 = buildViaduct({ from: 30, to: 150, spans: 6, depth: 16 }, new RoadSurface(bend), p2, { seed: 1, depth: 16, corbels: false });
    const m = soundParts(p2, 'curved viaduct');
    expect(facingShare(m.ashlar!)).toBeGreaterThan(0.995);
    expect(r2.layout.spans).toBe(6);
    // the parapet tops follow the 3 % climb
    const b = p2.ashlar.bounds();
    expect(b.max[1]).toBeGreaterThan(150 * 0.03 + VIADUCT.parapetHeight - 0.2);
  });
});

describe('tunnel', () => {
  it('has a horseshoe bore wide and high enough for the road', () => {
    const prof = boreProfile(3.2);
    expect(prof[0]!.lat).toBeCloseTo(3.2 + TUNNEL.walkway, 9);
    expect(prof[prof.length - 1]!.lat).toBeCloseTo(-(3.2 + TUNNEL.walkway), 9);
    expect(Math.max(...prof.map((p) => p.y))).toBeCloseTo(TUNNEL.wallHeight + TUNNEL.rise, 6);
    // 4.5 m of headroom over the whole carriageway
    for (const p of prof) if (Math.abs(p.lat) < 3.2 && p.y > 1) expect(p.y).toBeGreaterThan(4.5);
    for (const p of prof) expect(Math.hypot(p.nx, p.ny)).toBeCloseTo(1, 6);
  });

  it('loses the daylight over the first metres and hangs lamps along the crown', () => {
    expect(boreEnclosure(0, 70)).toBe(0);
    expect(boreEnclosure(70, 70)).toBe(0);
    expect(boreEnclosure(35, 70)).toBe(1);
    expect(boreEnclosure(8, 70)).toBeGreaterThan(0.3);
    expect(boreEnclosure(8, 70)).toBeLessThan(0.7);
    const lamps = lampStations(70);
    expect(lamps.length).toBe(5);
    expect(lamps[0]!.x).toBe(TUNNEL.lampInset);
    expect(lamps[lamps.length - 1]!.x).toBeCloseTo(70 - TUNNEL.lampInset, 9);
    // evenly spaced, about `lampSpacing` apart, on alternate sides of the crown
    for (let i = 1; i < lamps.length; i++) {
      expect(lamps[i]!.x - lamps[i - 1]!.x).toBeCloseTo(14.5, 6);
      expect(Math.sign(lamps[i]!.lat)).toBe(-Math.sign(lamps[i - 1]!.lat));
    }
    expect(lampStations(2 * TUNNEL.lampInset)).toHaveLength(1);
    expect(lampStations(2 * TUNNEL.lampInset - 1)).toEqual([]);
  });

  it('builds the bore, both portals and wall colliders', () => {
    const parts = createParts();
    const res = buildTunnel(plan.tunnels[0]!, surface, parts, { seed: SEED, rect, nearSide: (f) => f, growth: 1, cover: 12 });
    const m = soundParts(parts, 'tunnel');
    expect(res.length).toBe(tunnel.to - tunnel.from);
    // lamps, the light they throw on the rock and the road, and soil over the portals' rims
    expect(res.lamps).toHaveLength(5);
    for (const l of res.lamps) expect(l[1] - road.sample(road.closest({ x: l[0], y: 0, z: l[2] }, 893).distance).position.y).toBeGreaterThan(4.8);
    expect(m.glow!.triangleCount).toBeGreaterThan(300);
    let lit = 0, dark = 0, maxLight = 0;
    for (let i = 0; i < m.glow!.vertexCount; i++) {
      const v = m.glow!.data[i * 4]!;
      maxLight = Math.max(maxLight, v);
      if (v > 0.5) lit++;
      if (v < 0.3) dark++;
    }
    // pools, not a wash: bright under the lamps, dim between them and toward the portals
    expect(maxLight).toBeGreaterThan(0.8);
    expect(lit).toBeGreaterThan(20);
    expect(dark).toBeGreaterThan(20);
    let rockLit = 0;
    for (let i = 0; i < m.rockNear!.vertexCount; i++) if (m.rockNear!.data[i * 4 + 3] === 2 && m.rockNear!.data[i * 4]! > 0.3) rockLit++;
    expect(rockLit).toBeGreaterThan(50);
    expect(parts.kinds.browSoil).toBeGreaterThan(50);
    // walkways are ramps a wheel can climb
    expect(parts.colliders.filter((b) => b.kind === 'kerb').length).toBeGreaterThanOrEqual(2 * 2 * Math.round((tunnel.to - tunnel.from) / 4));
    expect(res.crown).toBeGreaterThan(TUNNEL.wallHeight + TUNNEL.rise);
    expect(m.rockNear!.triangleCount).toBeGreaterThan(2000);
    expect(m.rockFar!.triangleCount).toBeLessThan(m.rockNear!.triangleCount / 2);
    expect(m.ashlar!.triangleCount).toBeGreaterThan(200);
    expect(facingShare(m.ashlar!)).toBe(1);
    expect(facingShare(m.rockNear!)).toBeGreaterThan(0.97);
    expect(parts.colliders.filter((b) => b.kind === 'tunnel').length).toBeGreaterThan(30);
    // the bore never narrows into the carriageway
    for (let i = 0; i < m.rockNear!.vertexCount; i += 5) {
      const x = m.rockNear!.positions[i * 3]!, y = m.rockNear!.positions[i * 3 + 1]!, z = m.rockNear!.positions[i * 3 + 2]!;
      const c = road.closest({ x, y: 0, z }, 893);
      if (c.distance > tunnel.from + 2 && c.distance < tunnel.to - 2 && y < road.sample(c.distance).position.y + 3.5) expect(Math.abs(c.lateral)).toBeGreaterThan(road.halfWidth + 0.5);
    }
  });
});

describe('clutter', () => {
  it('has an atlas layout that matches the baked file', () => {
    const baked = bakedLayout as { grid: number; cells: string[][] };
    expect(baked.cells).toEqual(FOLIAGE_CELLS.map((r) => [...r]));
    expect(baked.grid).toBe(4);
    const r = foliageRect('grass_dry');
    // second row from the top, last column
    expect(r.u0).toBeGreaterThan(0.75);
    expect(r.v0).toBeGreaterThan(0.5);
    expect(r.v1).toBeLessThan(0.75);
  });

  it('unpacks the scanned branches: about a metre long, lying on the ground', () => {
    for (const level of ['fine', 'coarse'] as const) {
      for (let v = 0; v < 3; v++) {
        const prefab = branchPrefab(v, level);
        expectSound(prefab, `branch ${level} ${v}`);
        // (a decimated scan of twigs: a few slivers disagree with their smoothed normals)
        expect(facingShare(prefab)).toBeGreaterThan(0.93);
        expect(prefab.length).toBeGreaterThan(0.7);
        expect(prefab.length).toBeLessThan(1.5);
        let minY = Infinity, minX = Infinity, maxX = -Infinity;
        for (let i = 0; i < prefab.vertexCount; i++) {
          minY = Math.min(minY, prefab.positions[i * 3 + 1]!);
          minX = Math.min(minX, prefab.positions[i * 3]!);
          maxX = Math.max(maxX, prefab.positions[i * 3]!);
          expect(prefab.uvs[i * 2]).toBeGreaterThanOrEqual(0);
          expect(prefab.uvs[i * 2]).toBeLessThanOrEqual(1);
        }
        expect(minY).toBeCloseTo(0, 3);
        expect(minX).toBeCloseTo(0, 3);
        expect(maxX).toBeCloseTo(prefab.length, 2);
      }
    }
    expect(branchPrefab(0, 'fine').triangleCount).toBeGreaterThan(500);
    expect(branchPrefab(0, 'fine').triangleCount).toBeLessThan(700);
    expect(branchPrefab(1, 'coarse').triangleCount).toBeLessThan(branchPrefab(1, 'fine').triangleCount / 2);
    expect(branchPrefab(3, 'fine')).toBe(branchPrefab(0, 'fine'));
  });

  it('builds branches, leaf heaps and tufts as sound meshes on the ground', () => {
    const parts = createParts();
    for (const b of plan.clutter.branches) buildBranch(b, surface, parts);
    for (const l of plan.clutter.leafDrifts) buildLeafDrift(l, surface, parts, SEED);
    for (const t of plan.clutter.grassTufts) buildGrassTuft(t, surface, parts, SEED);
    const m = soundParts(parts, 'clutter');
    expect(m.wood!.triangleCount).toBeGreaterThan(plan.clutter.branches.length * 500);
    expect(m.foliage!.triangleCount).toBeGreaterThan(plan.clutter.grassTufts.length * 4);
    expect(facingShare(m.litter!)).toBe(1);
    expect(parts.kinds.leafHeaps).toBe(m.litter!.triangleCount);
    expect(m.litter!.triangleCount).toBeGreaterThan(plan.clutter.leafDrifts.length * 24);
  });

  it('heaps leaves against a kerb: thick at its face, thinning to nothing toward the road', () => {
    const drift = plan.clutter.leafDrifts.find((l) => l.against === 'kerb' && l.length > 3)!;
    const parts = createParts();
    buildLeafDrift(drift, surface, parts, SEED);
    const heap = parts.litter.build();
    const s = road.sample(drift.distance);
    let thickAtKerb = 0, coverAtRoad = 1, coverAtKerb = 0;
    for (let i = 0; i < heap.vertexCount; i++) {
      const c = road.closest({ x: heap.positions[i * 3]!, y: 0, z: heap.positions[i * 3 + 2]! }, drift.distance);
      const off = Math.abs(c.lateral);
      expect(off).toBeLessThanOrEqual(drift.edge! + 1e-6);
      expect(off).toBeGreaterThan(drift.edge! - drift.width * 1.4 - 0.05);
      const cover = heap.data[i * 4]!, thick = heap.data[i * 4 + 1]!;
      if (off > drift.edge! - 0.03 && Math.abs(c.distance - drift.distance) < drift.length * 0.25) { thickAtKerb = Math.max(thickAtKerb, thick); coverAtKerb = Math.max(coverAtKerb, cover); }
      if (off < drift.edge! - drift.width * 0.9) coverAtRoad = Math.min(coverAtRoad, cover);
      // never higher than the kerb it lies against
      expect(thick).toBeLessThan(0.12);
      expect(heap.normals[i * 3 + 1]).toBeGreaterThan(0.6);
    }
    expect(thickAtKerb).toBeGreaterThan(0.025);
    expect(coverAtKerb).toBeGreaterThan(0.9);
    expect(coverAtRoad).toBeLessThan(0.1);
    expect(s.halfWidth).toBeLessThan(drift.edge!);
    // round it, curled cards of single leaves: none lies flat in one plane
    const cards = parts.foliage.build();
    expect(cards.triangleCount).toBeGreaterThan(drift.length * 30);
    let tilted = 0;
    for (let i = 0; i < cards.vertexCount; i++) if (cards.normals[i * 3 + 1]! < 0.995) tilted++;
    expect(tilted / cards.vertexCount).toBeGreaterThan(0.7);
  });

  it('strews an open drift with no heap, on the lie of the ground and clear of a coarsely meshed one', () => {
    // a ditch beside a level road: 20 cm deep, 2 m wide, as the game's world has
    const straight = createSyntheticRoad({ segments: [{ length: 200 }] });
    const hw = straight.sample(0).halfWidth;
    const ditch = (x: number, z: number): number => {
      const c = straight.closest({ x, y: 0, z }, 100);
      const off = Math.abs(c.lateral);
      const y = straight.sample(c.distance).position.y - 0.065;
      return off < hw ? y - 0.4 : y - 0.2 * Math.sin(Math.PI * Math.min(1, Math.max(0, (off - hw - 1.2) / 2)));
    };
    const sampled = new RoadSurface(straight, { ground: ditch });
    expect(sampled.slack).toBeCloseTo(0.014, 6);
    expect(new RoadSurface(straight).slack).toBe(0);
    expect(new RoadSurface(straight, { ground: ditch, groundSlack: 0.03 }).slack).toBe(0.03);

    const drift = { distance: 100, side: 1 as const, offset: hw + 1.75, length: 4, width: 0.9, against: 'open' as const, rank: 0 };
    const parts = createParts();
    buildLeafDrift(drift, sampled, parts, SEED);
    expect(parts.litter.triangleCount).toBe(0);
    const cards = parts.foliage.build();
    expectSound(cards, 'open drift');
    expect(cards.triangleCount).toBeGreaterThan(drift.length * 9 * 2);
    // on the side of the ditch (a slope of up to 1 in 3) no leaf is under the ground, and none hangs in the air
    let low = Infinity, high = -Infinity, sloped = 0;
    for (let i = 0; i < cards.vertexCount; i++) {
      const x = cards.positions[i * 3]!, y = cards.positions[i * 3 + 1]!, z = cards.positions[i * 3 + 2]!;
      const c = straight.closest({ x, y: 0, z }, 100);
      // (a card that reaches the pavement keeps to the plane of the shoulder: not what is measured here)
      if (Math.abs(c.lateral) < hw + 1.0) continue;
      const clear = y - ditch(x, z);
      low = Math.min(low, clear);
      high = Math.max(high, clear);
      if (cards.normals[i * 3 + 1]! < 0.99) sloped++;
    }
    // (the slack, plus a few millimetres of lift, less nothing: each corner is set down on the ground)
    expect(low).toBeGreaterThan(sampled.slack + 0.003);
    expect(high).toBeLessThan(sampled.slack + 0.06);
    expect(sloped).toBeGreaterThan(0);
    // the lie of the ground: level on the flat, tipped toward the bottom of the ditch on its side
    const s = straight.sample(100);
    const at = (off: number): readonly number[] => groundUp(sampled, s.position.x + s.right.x * off, s.position.z + s.right.z * off);
    expect(at(hw + 0.6)[1]).toBeCloseTo(1, 3);
    const side = at(hw + 1.7);
    expect(side![1]!).toBeLessThan(0.99);
    expect(side[0]! * s.right.x + side[2]! * s.right.z).toBeGreaterThan(0.1);
    // a step is not a slope: beside the drop under the pavement the normal stays up
    expect(groundUp(sampled, s.position.x + s.right.x * (hw - 0.1), s.position.z + s.right.z * (hw - 0.1))[1]).toBeGreaterThan(0.99);
  });

  it('keeps a share of the clutter per quality tier, and the same colliders at all of them', () => {
    const counts: Record<string, number> = {};
    const boxes: Record<string, ColliderBox[]> = {};
    for (const name of ['low', 'medium', 'high', 'ultra'] as const) {
      const built = buildDressingGeometry(plan, surface, DRESSING_TIERS[name], SEED);
      let wood = 0;
      const all: ColliderBox[] = [];
      for (const { parts } of built.chunks.all()) { wood += parts.kinds.branches ?? 0; all.push(...parts.colliders); }
      counts[name] = wood;
      // (the chunk grid differs between tiers, so compare as sets)
      boxes[name] = all.sort((a, b) => a.center[0] - b.center[0] || a.center[2] - b.center[2] || a.center[1] - b.center[1] || a.half[0] - b.half[0]);
    }
    expect(counts.low!).toBeLessThan(counts.medium!);
    expect(counts.medium!).toBeLessThan(counts.high!);
    expect(counts.high!).toBeLessThanOrEqual(counts.ultra!);
    expect(boxes.low!.length).toBeGreaterThan(400);
    for (const name of ['medium', 'high', 'ultra'] as const) expect(boxes[name], `colliders at ${name}`).toEqual(boxes.low);
    // every kind of collider is there, and the kerbs are ramps by default
    const kinds = new Set(boxes.low!.map((b) => b.kind));
    for (const k of ['guardrail', 'rock', 'parapet', 'tunnel', 'post', 'kerb']) expect(kinds.has(k as ColliderBox['kind']), k).toBe(true);
  }, 30000);
});
