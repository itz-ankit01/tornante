/**
 * The small things that make a verge look lived in: fallen branches, heaps of dead leaves
 * against rails, kerbs and walls, and weeds.
 *
 * - Branches are a CC0 photo scan (branch-data.ts), merged into the chunk's `wood` mesh, lying on
 *   the ground under both their ends, sunk a little, with a leaf or two caught on them.
 * - A leaf drift is a low heap with real thickness (the `litter` bucket: a leaf-litter scan whose
 *   edge breaks up into single leaves), and round and over it curled cards of leaves from the
 *   atlas (`foliage`): flat ones strewn toward the road, tipped ones half buried in the heap, and
 *   a few propped against whatever stopped them.
 *
 * Standing water is not drawn here: it is a mask for the road's own material (puddle-mask.ts).
 */
import { clamp, cross3, hash01, lerp, norm3, noise1, smoothstep, TAU, type V3 } from '../math';
import type { MeshData } from '../mesh-builder';
import type { RoadSurface } from '../road-profile';
import type { BranchItem, GrassTuftItem, LeafDriftItem } from '../types';
import { WOOD_KIND } from '../materials/kinds';
import { PACKED_BRANCHES, type PackedBranch } from './branch-data';
import { emitGrassTuft, emitLeaf, emitLeafCard, type LeafCell } from './foliage';
import { edgeFrame, UP } from './frames';
import { tally, type Parts } from './parts';

// ---------------------------------------------------------------- branches

function bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Unpacks one scanned branch (branch-data.ts) into the kit's mesh layout. */
export function decodeBranch(p: PackedBranch): MeshData & { length: number } {
  const pos = new Int16Array(bytes(p.positions).buffer), nor = new Int8Array(bytes(p.normals).buffer);
  const uv = new Uint16Array(bytes(p.uvs).buffer), idx = new Uint16Array(bytes(p.indices).buffer);
  const n = p.vertices;
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), uvs = new Float32Array(n * 2);
  for (let i = 0; i < n * 3; i++) positions[i] = (pos[i]! / 32767) * p.scale;
  for (let i = 0; i < n; i++) {
    const x = nor[i * 3]! / 127, y = nor[i * 3 + 1]! / 127, z = nor[i * 3 + 2]! / 127;
    const l = Math.hypot(x, y, z) || 1;
    normals[i * 3] = x / l; normals[i * 3 + 1] = y / l; normals[i * 3 + 2] = z / l;
  }
  for (let i = 0; i < n * 2; i++) uvs[i] = uv[i]! / 65535;
  return { positions, normals, uvs, uv1: new Float32Array(n * 2), data: new Float32Array(n * 4), indices: Uint32Array.from(idx), vertexCount: n, triangleCount: idx.length / 3, length: p.length };
}

export type BranchLevel = keyof typeof PACKED_BRANCHES;
const branchCache = new Map<string, MeshData & { length: number }>();

/** One of the scanned branches at a level of detail: about a metre long, lying along +X on y = 0. */
export function branchPrefab(variant: number, level: BranchLevel = 'fine'): MeshData & { length: number } {
  const list = PACKED_BRANCHES[level];
  const i = ((variant % list.length) + list.length) % list.length;
  const key = `${level}:${i}`;
  let m = branchCache.get(key);
  if (!m) branchCache.set(key, (m = decodeBranch(list[i]!)));
  return m;
}

export function buildBranch(item: BranchItem, surface: RoadSurface, parts: Parts, level: BranchLevel = 'fine'): void {
  const f = edgeFrame(surface, item.distance, item.side, item.offset);
  // the first of the scans is a forked branch that stands on its twigs: fine at its own size,
  // on stilts when blown up — the long ones are the two that lie flat
  const mesh = branchPrefab(item.length > 1.7 && item.variant % 3 === 0 ? 1 + (item.variant % 2) : item.variant, level);
  // the scan is life size: a longer branch is a thicker one, within reason
  const k = clamp(item.length / mesh.length, 0.9, 2.4);
  const L = mesh.length * k;
  const c = Math.cos(item.yaw), s = Math.sin(item.yaw);
  const dir: V3 = [f.along[0] * c + f.out[0] * s, 0, f.along[2] * c + f.out[2] * s];
  // pitch the branch to the ground under its two ends
  const tip: V3 = [f.p[0] + dir[0] * L, 0, f.p[2] + dir[2] * L];
  const g0 = f.ground, g1 = surface.ground ? surface.ground(tip[0], tip[2]) : f.ground;
  const ex = norm3([dir[0] * L, g1 - g0, dir[2] * L]);
  const ez = norm3(cross3(ex, UP));
  const ey = cross3(ez, ex);
  const tone = hash01(Math.round(item.distance * 10), item.side, 7, item.variant);
  tally(parts, 'wood', 'branches', () => {
    // sunk a little: it has lain there a season
    parts.wood.append(mesh, [f.p[0], g0 - 0.028 * k + surface.slack * 0.7, f.p[2]], [ex[0] * k, ex[1] * k, ex[2] * k], [ey[0] * k, ey[1] * k, ey[2] * k], [ez[0] * k, ez[1] * k, ez[2] * k], (d) => {
      d[0] = tone; d[1] = 0; d[2] = 0; d[3] = WOOD_KIND.bark;
    });
  });
  // a leaf or two caught against it (set down on the sampled ground when no part of the branch can reach the pavement)
  const rest = item.offset - L > f.sample.halfWidth + 0.3 ? restOn(surface) : undefined;
  tally(parts, 'foliage', 'leaves', () => {
    for (let i = 0; i < 3; i++) {
      const r = (q: number): number => hash01(Math.round(item.distance * 10) + i, q, 9, item.variant + 3);
      if (r(1) < 0.3) continue;
      const a = lerp(0.1, 0.9, r(2)) * L, o = (r(3) - 0.5) * 0.16 * k;
      const x = f.p[0] + ex[0] * a + ez[0] * o, z = f.p[2] + ex[2] * a + ez[2] * o;
      const y = surface.ground ? surface.ground(x, z) : lerp(g0, g1, a / L);
      emitLeafCard(parts.foliage, [x, y + surface.slack, z], groundUp(surface, x, z), lerp(0.075, 0.11, r(4)), r(5) < 0.34 ? 'leaf_a' : r(5) < 0.67 ? 'leaf_b' : 'leaf_c', r(6), r(7) * TAU, 0.006, 0.012, undefined, undefined, true, rest);
    }
  });
}

// ---------------------------------------------------------------- leaves

/**
 * The lie of the sampled ground at a point (its unit normal): a card of leaves 40 cm across laid
 * level on the side of a ditch has one edge under the turf and the other in the air.
 * Slopes steeper than 40° are taken for a step (a kerb, the edge of the pavement), not a slope.
 */
/** Where a loose leaf rests on sampled ground (the sampler plus the surface's slack), or undefined without a sampler. */
function restOn(surface: RoadSurface): ((x: number, z: number) => number) | undefined {
  const g = surface.ground, slack = surface.slack;
  return g ? (x, z) => g(x, z) + slack : undefined;
}

export function groundUp(surface: RoadSurface, x: number, z: number): V3 {
  const g = surface.ground;
  if (!g) return [0, 1, 0];
  const e = 0.18, steep = 0.84;
  const dx = (g(x + e, z) - g(x - e, z)) / (2 * e), dz = (g(x, z + e) - g(x, z - e)) / (2 * e);
  return norm3([Math.abs(dx) > steep ? 0 : -dx, 1, Math.abs(dz) > steep ? 0 : -dz]);
}

/** Thickest point of a heap by what it lies against, metres [least, most]. */
const HEAP: Record<LeafDriftItem['against'], readonly [number, number]> = { kerb: [0.045, 0.085], wall: [0.07, 0.15], rail: [0.03, 0.06], open: [0.014, 0.03] };

export function buildLeafDrift(item: LeafDriftItem, surface: RoadSurface, parts: Parts, seed: number): void {
  const key = Math.round(item.distance * 10) * 2 + (item.side === 1 ? 1 : 0);
  const rnd = (k: number, j = 0): number => hash01(key, k, j, seed + 131);
  const { side, against } = item;
  const leaning = against === 'kerb' || against === 'wall';
  const thick = lerp(HEAP[against][0], HEAP[against][1], rnd(1));
  const inner = item.offset - item.width / 2;
  // where the obstacle's face is: the heap ends there
  const outer = leaning && item.edge !== undefined ? item.edge - 0.005 : item.offset + item.width / 2;
  const span = Math.max(0.12, outer - inner);
  const damp = against === 'kerb' ? lerp(0.35, 0.9, rnd(2)) : lerp(0, 0.35, rnd(2));
  const tint = rnd(3);

  /** Top of whatever the leaves lie on at a station and an offset from the centre line. */
  const floor = (d: number, off: number): { x: number; y: number; z: number; up: V3 } => {
    const s = surface.sample(d);
    const p = surface.pointOn(s, off * side);
    let y = p.y;
    if (against === 'kerb' && item.channel && item.edge !== undefined) {
      // in a drainage channel: on its dished concrete, which rides just above the ground
      const start = s.halfWidth - 0.02;
      const t = clamp((off - start) / Math.max(0.05, item.edge - start), 0, 1);
      y = Math.max(y, surface.edgeHeight(s, side) - 0.05 * Math.sin(Math.PI * t) - 0.004);
    }
    const paved = off <= s.halfWidth + 0.3;
    return { x: p.x, y, z: p.z, up: paved ? [s.up.x, s.up.y, s.up.z] : [0, 1, 0] };
  };
  /** The same for a loose leaf: off the pavement the drawn ground may stand proud of its sampler. */
  const lie = (d: number, off: number): { x: number; y: number; z: number; up: V3 } => {
    const p = floor(d, off);
    if (off > surface.sample(d).halfWidth) p.y += surface.slack;
    return p;
  };
  const rest = restOn(surface);
  const hwHere = surface.sample(item.distance).halfWidth;
  /** Height of the heap at `a` metres along from its middle and `t` across (0 road side … 1 obstacle side). */
  const heap = (a: number, t: number): number => {
    const ends = smoothstep(0, 0.32, 0.5 - Math.abs(a) / item.length);
    const swell = 0.6 + 0.8 * noise1((item.distance + a) / 0.7, key);
    const cross = leaning ? smoothstep(0, 1, t) ** 1.25 : Math.sin(Math.PI * clamp(t, 0, 1)) ** 1.2;
    return thick * ends * swell * cross;
  };

  // ---- the heap: only where there is something for leaves to pile against. In the open they
  // lie strewn, one deep, and the ground already shows through — a heap there is a dark mat.
  const nAlong = Math.max(3, Math.ceil(item.length / 0.38)), nAcross = 4;
  if (against !== 'open') tally(parts, 'litter', 'leafHeaps', () => {
    const mb = parts.litter;
    const first = mb.vertexCount, firstI = mb.indexCount;
    for (let i = 0; i <= nAlong; i++) {
      const u = i / nAlong;
      const a = (u - 0.5) * item.length;
      // the road-side edge wanders
      const wob = (noise1((item.distance + a) / 0.55, key + 7) - 0.5) * 0.3 * span;
      for (let c = 0; c <= nAcross; c++) {
        const t = c / nAcross;
        const off = lerp(inner + wob * (1 - t), outer, t);
        const p = floor(item.distance + a, off);
        const h = heap(a, t);
        // how sure the leaves are to be there: thin toward the road and the ends, solid against the obstacle
        const acrossCover = leaning ? smoothstep(0, 0.55, t) : Math.sin(Math.PI * t) ** 0.7;
        const cover = clamp(acrossCover * smoothstep(0, 0.3, 0.5 - Math.abs(u - 0.5)) * 1.25, 0, 1);
        mb.vertex([p.x + p.up[0] * (h + 0.004), p.y + p.up[1] * (h + 0.004), p.z + p.up[2] * (h + 0.004)], p.up, p.x, p.z, [cover, h, tint, damp]);
      }
    }
    // rows advance along the road, columns outward: (out) × (along) points up on the right side
    mb.grid(first, nAlong + 1, nAcross + 1, side === -1);
    mb.smoothNormals(first, firstI);
  });

  // ---- leaves strewn round it, tipped up in it and propped against the obstacle
  tally(parts, 'foliage', 'leaves', () => {
    const b = parts.foliage;
    const cells: readonly LeafCell[] = ['leaf_a', 'leaf_b', 'leaf_c', 'leaf_a', 'leaf_b', 'leaf_c', 'litter_few', 'litter_few', 'litter_few', 'litter_sparse', 'litter_sparse', 'litter_b', 'twigs'];
    const strewn = Math.round(item.length * (against === 'open' ? 9 : 7));
    for (let i = 0; i < strewn; i++) {
      const a = (rnd(10, i) - 0.5) * item.length * 1.08;
      // most lie just off the heap toward the road, thinning out with distance
      const reach = rnd(11, i) ** 1.8;
      // in the open: thick in the middle of the drift, thinning to nothing at twice its width
      const off = against === 'open' ? item.offset + (rnd(12, i) + rnd(18, i) - 1) * item.width * 1.1 : inner + span * 0.3 - reach * (0.25 + item.width * 0.9);
      const p = lie(item.distance + a, off);
      const cell = cells[Math.floor(rnd(13, i) * cells.length)]!;
      const single = cell.startsWith('leaf');
      // (a cluster's leaves are a fifth of its card: at 0.2 m they are the size of a thumbnail, and read as gravel)
      const size = single ? lerp(0.07, 0.115, rnd(14, i)) : cell === 'twigs' ? lerp(0.3, 0.5, rnd(14, i)) : lerp(0.27, 0.45, rnd(14, i));
      // off the pavement a card takes the lie of the ground (in the open: a heap's own leaves
      // lie on the heap). A cluster wholly on sampled ground is also set down on it corner by
      // corner — 40 cm does not stay in one plane across a ditch; a single leaf is small enough
      // for its plane. One that reaches the pavement keeps to the plane of what it lies on.
      const offRoad = against === 'open' && off > hwHere + 0.3;
      const up = offRoad ? groundUp(surface, p.x, p.z) : p.up;
      const loose = offRoad && !single && off - size * 0.71 > hwHere + 0.3;
      emitLeafCard(b, [p.x, p.y, p.z], up, size, cell, rnd(15, i), rnd(16, i) * TAU, 0.005 + (i % 7) * 0.0012, single ? size * 0.16 : 0.016, tint * 0.6 + rnd(17, i) * 0.4, undefined, single, loose ? rest : undefined);
    }
    // on the heap: single leaves at all angles, half buried, which is what gives it a surface
    const onHeap = against === 'open' ? 0 : Math.round(item.length * span * 20);
    for (let i = 0; i < onHeap; i++) {
      const a = (rnd(20, i) - 0.5) * item.length * 0.86, t = leaning ? lerp(0.3, 1, rnd(21, i) ** 0.7) : lerp(0.2, 0.8, rnd(21, i));
      const off = lerp(inner, outer, t);
      const p = floor(item.distance + a, off);
      const h = heap(a, t);
      if (h < thick * 0.2) continue;
      const lean = lerp(0.15, 0.75, rnd(22, i)), la = rnd(23, i) * TAU;
      const n = norm3([p.up[0] + Math.cos(la) * lean, p.up[1], p.up[2] + Math.sin(la) * lean]);
      const size = lerp(0.07, 0.11, rnd(24, i));
      emitLeafCard(b, [p.x + p.up[0] * h * 0.85, p.y + p.up[1] * h * 0.85, p.z + p.up[2] * h * 0.85], n, size, rnd(25, i) < 0.34 ? 'leaf_a' : rnd(25, i) < 0.67 ? 'leaf_b' : 'leaf_c', rnd(26, i), rnd(27, i) * TAU, 0.004, size * 0.18, tint * 0.6 + rnd(28, i) * 0.4, undefined, true);
    }
    if (leaning) {
      const f = edgeFrame(surface, item.distance, side, outer - 0.02);
      const props = Math.round(item.length * 1.6);
      for (let i = 0; i < props; i++) {
        const a = (rnd(30, i) - 0.5) * item.length * 0.8;
        const p = floor(item.distance + a, outer - 0.03);
        const base: V3 = [p.x, p.y + heap(a, 1) * 0.7, p.z];
        emitLeaf(b, base, f.out, lerp(0.07, 0.105, rnd(31, i)), lerp(0.55, 1.2, rnd(32, i)), rnd(33, i));
      }
    }
  });
}

export function buildGrassTuft(item: GrassTuftItem, surface: RoadSurface, parts: Parts, seed: number): void {
  const f = edgeFrame(surface, item.distance, item.side, item.offset);
  const k = hash01(Math.round(item.distance * 20), item.side, 3, seed + 151);
  tally(parts, 'foliage', 'tufts', () => emitGrassTuft(parts.foliage, [f.p[0], f.ground, f.p[2]], item.size, item.dry, k));
}
