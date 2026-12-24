/**
 * Where the trees, shrubs, plants and rocks of the lake route stand (pure maths, seeded): the
 * route decides the places and hands them to the flora library as batches per chunk; how a
 * species looks and is drawn is the library's business.
 *
 * Rules, in layers:
 *   trees        by the cover map: birch and broadleaf in their woods, conifers in theirs, thinner
 *                far from the road where only the mass of the wood shows
 *   understorey  saplings and shrubs within sight of the road, thickest at the edge of a wood
 *   verge        ferns, grasses, flowers and tall herbs thick along the kerb and at the foot of
 *                rock faces, thinning away from the road
 *   rocks        boulders on the bank at the water's edge, in the woods and on embankments
 * Nothing stands on the road, on its shoulder, in the strips the roadside kit occupies, on a cut
 * face, in the tunnel or under the viaduct, or in the water.
 *
 * Species are chosen by kind and tag from whatever the library holds, so the planting fills out
 * as the library grows; a group with no species borrows from its nearest relative.
 */
import type { FloraBatch, FloraSpecies } from '../flora';
import { FLORA_STRIDE } from '../flora';
import type { CoverMap, CoverSample } from './cover';
import { CORRIDOR } from './ground';
import type { LakeGround, Span } from './ground';
import { hash01 } from './noise';
import type { Rect } from './terrain-grid';

/** A strip of ground the roadside kit stands on (dressing `OccupiedStrip`). */
export interface KeepOut {
  from: number;
  to: number;
  side: 1 | -1;
  inner: number;
  outer: number;
}

export interface PlacementInput {
  ground: LakeGround;
  cover: CoverMap;
  species: readonly FloraSpecies[];
  /** height of the drawn terrain at a point (trees stand on what is drawn) */
  surface(x: number, z: number): number;
  /** distance from the road's centre line at a point, metres (cheap; exact only near the road) */
  roadGap(x: number, z: number): number;
  keepOut: readonly KeepOut[];
  tunnels: readonly Span[];
  viaducts: readonly Span[];
  seed: number;
  /** multiplies every density (quality tiers) */
  density: number;
  /** trees are planted out to this distance from the road, metres */
  treeReach: number;
  /**
   * plant the verge's grasses, ferns, flowers and herbs one by one (default true); false when the
   * flora library grows the ground cover itself (Flora.setGround)
   */
  vergePlants?: boolean;
  /**
   * plots (houses with their gardens and yards) kept clear of trees and shrubs like `keepOut`, but
   * not of the verge's small plants: those stay off only where `paved` says so
   */
  plots?: readonly KeepOut[];
  /** 0 … 1 at a point: under a house, on a yard or a square, where not even grass grows */
  paved?(x: number, z: number): number;
  /** 'green' (default): a wood edge over the road, thick undergrowth and deadwood; 'autumn': the open wood (config/scene-lake.ts Surroundings) */
  surroundings?: 'autumn' | 'green';
}

export interface PlacementStats {
  trees: number;
  understorey: number;
  plants: number;
  rocks: number;
  chunks: number;
  /** groups that had no species of their own and what they borrowed */
  borrowed: Record<string, string>;
  bySpecies: Record<string, number>;
}

export interface PlacementResult {
  chunks: Map<string, FloraBatch[]>;
  stats: PlacementStats;
}

type Group = 'conifer' | 'coniferYoung' | 'broadleaf' | 'birch' | 'sapling' | 'shrub' | 'fern' | 'grass' | 'flower' | 'herb' | 'boulder' | 'stone' | 'log' | 'stump' | 'deadwood';

const has = (s: FloraSpecies, ...tags: string[]): boolean => tags.some((t) => s.tags.includes(t));

/** Species for each group of the planting, with fallbacks when the library has none of a group. */
export function speciesGroups(species: readonly FloraSpecies[]): { groups: Record<Group, FloraSpecies[]>; borrowed: Record<string, string> } {
  const trees = species.filter((s) => s.kind === 'tree');
  const g: Record<Group, FloraSpecies[]> = {
    conifer: trees.filter((s) => has(s, 'conifer') && !has(s, 'young')),
    coniferYoung: trees.filter((s) => has(s, 'conifer') && has(s, 'young')),
    broadleaf: trees.filter((s) => has(s, 'broadleaf') && !has(s, 'birch')),
    birch: trees.filter((s) => has(s, 'birch')),
    sapling: species.filter((s) => s.kind === 'sapling'),
    shrub: species.filter((s) => s.kind === 'shrub' && !has(s, 'ivy', 'hanging', 'cliff-face')),
    fern: species.filter((s) => (s.kind === 'plant' || s.kind === 'grass') && has(s, 'fern')),
    grass: species.filter((s) => s.kind === 'grass'),
    flower: species.filter((s) => s.kind === 'plant' && has(s, 'flower')),
    herb: species.filter((s) => s.kind === 'plant' && !has(s, 'flower', 'fern')),
    boulder: species.filter((s) => s.kind === 'rock' && (has(s, 'boulder') || s.radius >= 0.9)),
    stone: species.filter((s) => s.kind === 'rock' && !(has(s, 'boulder') || s.radius >= 0.9)),
    log: species.filter((s) => s.kind === 'log' && has(s, 'log')),
    stump: species.filter((s) => s.kind === 'log' && has(s, 'stump', 'roots')),
    deadwood: species.filter((s) => s.kind === 'log' && has(s, 'branch')),
  };
  const borrowed: Record<string, string> = {};
  const borrow = (group: Group, ...from: Group[]): void => {
    if (g[group].length > 0) return;
    for (const f of from) {
      if (g[f].length > 0) {
        g[group] = g[f];
        borrowed[group] = f;
        return;
      }
    }
  };
  borrow('conifer', 'coniferYoung', 'broadleaf', 'birch');
  borrow('coniferYoung', 'conifer');
  borrow('broadleaf', 'birch', 'conifer');
  borrow('birch', 'broadleaf');
  borrow('sapling', 'coniferYoung');
  borrow('fern', 'herb', 'grass', 'flower');
  borrow('grass', 'herb', 'fern');
  borrow('flower', 'herb', 'grass', 'fern');
  borrow('herb', 'fern', 'grass', 'flower');
  borrow('boulder', 'stone');
  borrow('stone', 'boulder');
  return { groups: g, borrowed };
}

class Emitter {
  private readonly lists = new Map<string, Map<string, { t: number[]; n: number[]; tint: number[] }>>();
  readonly counts: Record<string, number> = {};

  add(chunk: string, species: string, x: number, y: number, z: number, yaw: number, scale: number, nx: number, ny: number, nz: number, tint: number): void {
    let c = this.lists.get(chunk);
    if (!c) this.lists.set(chunk, (c = new Map()));
    let l = c.get(species);
    if (!l) c.set(species, (l = { t: [], n: [], tint: [] }));
    l.t.push(x, y, z, yaw, scale);
    l.n.push(nx, ny, nz);
    l.tint.push(tint);
    this.counts[species] = (this.counts[species] ?? 0) + 1;
  }

  build(): Map<string, FloraBatch[]> {
    const out = new Map<string, FloraBatch[]>();
    for (const [chunk, bySpecies] of this.lists) {
      const batches: FloraBatch[] = [];
      for (const [species, l] of bySpecies) {
        if (l.t.length % FLORA_STRIDE !== 0) throw new Error('placement: malformed batch');
        batches.push({ species, transforms: Float32Array.from(l.t), normals: Float32Array.from(l.n), tints: Float32Array.from(l.tint) });
      }
      out.set(chunk, batches);
    }
    return out;
  }
}

const TAU = Math.PI * 2;

export function placeFlora(input: PlacementInput): PlacementResult {
  const { ground, cover, surface, seed } = input;
  const road = ground.road;
  const hw = road.halfWidth;
  const bench = ground.bench;
  const L = road.length;
  const level = ground.opts.level;
  const { groups, borrowed } = speciesGroups(input.species);
  const out = new Emitter();
  const stats: PlacementStats = { trees: 0, understorey: 0, plants: 0, rocks: 0, chunks: 0, borrowed, bySpecies: out.counts };
  const any = input.species.length > 0;
  if (!any) return { chunks: new Map(), stats };

  const pick = (group: Group, r: number): FloraSpecies | null => {
    const list = groups[group];
    return list.length > 0 ? list[Math.min(list.length - 1, Math.floor(r * list.length))]! : null;
  };
  const inSpan = (spans: readonly Span[], d: number, margin: number): boolean => {
    for (const s of spans) for (const shift of road.closed ? [0, L, -L] : [0]) if (d + shift > s.from - margin && d + shift < s.to + margin) return true;
    return false;
  };
  // the kit's strips, by 4 m of road and side, for a quick lookup
  const BIN = 4;
  const bins = Math.ceil(L / BIN);
  const strips: [KeepOut[][], KeepOut[][]] = [Array.from({ length: bins }, () => []), Array.from({ length: bins }, () => [])];
  const plots = new Set<KeepOut>(input.plots ?? []);
  for (const k of [...input.keepOut, ...plots]) {
    const a = Math.floor(k.from / BIN), b = Math.floor(k.to / BIN);
    for (let i = a; i <= b; i++) strips[k.side === 1 ? 1 : 0]![((i % bins) + bins) % bins]!.push(k);
  }
  const occupied = (d: number, lateral: number, margin: number, small = false): boolean => {
    const a = Math.abs(lateral);
    for (const k of strips[lateral >= 0 ? 1 : 0]![Math.min(bins - 1, Math.max(0, Math.floor(d / BIN)))]!) if (a > k.inner - margin && a < k.outer + margin && !(small && plots.has(k))) return true;
    return false;
  };
  const sample = { height: 0, gap: 0, distance: 0, lateral: 0, natural: 0 };
  const cov: CoverSample = { broadleaf: 0, conifer: 0, bare: 0, planted: 0 };
  const normal = { x: 0, y: 1, z: 0 };
  const rect: Rect = cover.rect;

  /** Common checks for a spot; fills `sample`. Returns the slope (1 − normal.y) or -1 when nothing may stand there (`small`: a verge plant, which may grow in a garden). */
  const spot = (x: number, z: number, clearance: number, stripMargin: number, maxCut: number, maxFill: number, maxSlope: number, small = false): number => {
    ground.sample(x, z, sample);
    if (sample.height < level + 0.45) return -1;
    // nothing grows through the village's houses
    if (ground.land.insertCore(x, z) > 0.02) return -1;
    if (sample.gap < Infinity) {
      if (sample.gap < clearance) return -1;
      if (inSpan(input.tunnels, sample.distance, 5) && sample.gap < 16) return -1;
      if (inSpan(input.viaducts, sample.distance, 3) && sample.gap < hw + 7) return -1;
      if (occupied(sample.distance, sample.lateral, stripMargin, small)) return -1;
      if (sample.natural - sample.height > maxCut || sample.height - sample.natural > maxFill) return -1;
    }
    ground.normalAt(x, z, 1.2, normal);
    const slope = 1 - normal.y;
    return slope > maxSlope ? -1 : slope;
  };

  // ------------------------------------------------------------------ trees
  const CELL = 7;
  const CHUNK = 128;
  const nx = Math.ceil((rect.maxX - rect.minX) / CELL), nz = Math.ceil((rect.maxZ - rect.minZ) / CELL);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const x = rect.minX + (i + hash01(i, k, 1, seed)) * CELL, z = rect.minZ + (k + hash01(i, k, 2, seed)) * CELL;
      cover.sample(x, z, cov);
      const wood = cov.broadleaf + cov.conifer;
      if (wood < 0.04) continue;
      const roll = hash01(i, k, 3, seed);
      if (roll > wood * input.density * cov.planted) continue;
      const gap = input.roadGap(x, z);
      if (gap > input.treeReach) continue;
      // far from the road only the mass of the wood shows: fewer trees carry it
      const thin = gap < 70 ? 1 : gap > 220 ? 0.62 : 1 - ((gap - 70) / 150) * 0.38;
      if (hash01(i, k, 4, seed) > thin) continue;
      const slope = spot(x, z, hw + 2.9, 0.6, 1.0, 2.2, 0.68);
      if (slope < 0) continue;
      const conifer = hash01(i, k, 5, seed) < cov.conifer / wood;
      let group: Group;
      if (conifer) group = hash01(i, k, 6, seed) < 0.22 ? 'coniferYoung' : 'conifer';
      else group = hash01(i, k, 6, seed) < 0.55 ? 'birch' : 'broadleaf';
      const sp = pick(group, hash01(i, k, 7, seed));
      if (!sp) continue;
      const r = hash01(i, k, 8, seed);
      const scale = 0.82 + 0.46 * r * r + (gap > 60 ? 0.08 : 0);
      const y = surface(x, z) - 0.12 - slope * sp.radius * 0.5;
      out.add(`t_${Math.floor((x - rect.minX) / CHUNK)}_${Math.floor((z - rect.minZ) / CHUNK)}`, sp.id, x, y, z, hash01(i, k, 9, seed) * TAU, scale, 0, 1, 0, hash01(i, k, 10, seed));
      stats.trees++;
    }
  }

  const frame = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };
  // ------------------------------------------------------------------ the wood's edge along the road
  // (round 4: in a wood the road runs between trunks a few metres from its edge, under crowns that
  // reach over it; the lattice above alone left it in a clearing twenty metres wide)
  const EDGE_STEP = 5.5;
  const open = input.surroundings === 'autumn';
  const edgeRows = open ? 0 : Math.round(L / EDGE_STEP);
  for (let r = 0; r < edgeRows; r++) {
    const d = (r + hash01(r, 0, 120, seed) * 0.9) * (L / edgeRows);
    if (inSpan(input.tunnels, d, 8) || inSpan(input.viaducts, d, 4)) continue;
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 2; j++) {
        const off = (j === 0 ? 3.4 : 8) + (j === 0 ? 4.5 : 9) * hash01(r, j, 121 + side, seed);
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        if (wood < 0.35) continue;
        if (hash01(r, j, 123 + side, seed) > (wood - 0.2) * 0.75 * input.density) continue;
        const slope = spot(x, z, hw + 3.1, 0.8, 1.0, 2.2, 0.62);
        if (slope < 0) continue;
        const conifer = hash01(r, j, 125 + side, seed) < cov.conifer / wood;
        const group: Group = conifer ? (hash01(r, j, 127 + side, seed) < 0.3 ? 'coniferYoung' : 'conifer') : hash01(r, j, 127 + side, seed) < 0.6 ? 'birch' : 'broadleaf';
        const sp = pick(group, hash01(r, j, 129 + side, seed));
        if (!sp) continue;
        const rr = hash01(r, j, 131 + side, seed);
        const scale = 0.8 + 0.45 * rr * rr;
        // (turned so the crown's long side leans over the road more often than not)
        const yaw = Math.atan2(-frame.rx * side, -frame.rz * side) + (hash01(r, j, 133 + side, seed) - 0.5) * 2.2;
        const y = surface(x, z) - 0.12 - slope * sp.radius * 0.5;
        out.add(`t_${Math.floor((x - rect.minX) / CHUNK)}_${Math.floor((z - rect.minZ) / CHUNK)}`, sp.id, x, y, z, yaw, scale, 0, 1, 0, hash01(r, j, 135 + side, seed));
        stats.trees++;
      }
    }
  }

  // ------------------------------------------------------------------ understorey: saplings and shrubs in sight of the road
  // (round 4: the wood read as a park, trunks standing in a lawn: twice the rows, out to 38 m, and a
  // wood's own floor thick with shrubs and saplings, not only its edge)
  // (the autumn wood keeps the open floor it had)
  const UNDER_STEP = open ? 3.4 : 2.3;
  const UNDER_COLS = open ? 7 : 9;
  const UNDER_REACH = open ? 24 : 36;
  const underRows = Math.round(L / UNDER_STEP);
  for (let r = 0; r < underRows; r++) {
    const d = (r + hash01(r, 0, 20, seed) * 0.8) * (L / underRows);
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < UNDER_COLS; j++) {
        // offsets from the paved edge: 2.4 m to about 38 m, more of them near the road
        const u = (j + hash01(r, j, 21 + side, seed)) / UNDER_COLS;
        const off = 2.4 + UNDER_REACH * u * u;
        const lat = side * (hw + off);
        // not past the centre of a bend
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        // thickest at the edge of a wood, thick under it too, sparse in the open; in clumps
        const edge = 1 - Math.abs(wood - 0.4) * 2;
        const clump = 0.55 + 0.9 * Math.max(0, Math.sin(d * 0.071 + side * 1.7) * Math.sin(d * 0.023 + off * 0.11 + side));
        const chance = (open ? 0.1 + 0.3 * Math.max(0, edge) + 0.18 * wood : (0.08 + 0.32 * Math.max(0, edge) + 0.42 * wood) * clump) * input.density;
        if (hash01(r, j, 23 + side, seed) > chance) continue;
        const slope = spot(x, z, hw + 2.2, 0.5, 1.2, 3.5, 0.72);
        if (slope < 0) continue;
        const wantSapling = wood > 0.3 && hash01(r, j, 25 + side, seed) < 0.42;
        const sp = pick(wantSapling ? 'sapling' : 'shrub', hash01(r, j, 27 + side, seed)) ?? pick('sapling', hash01(r, j, 27 + side, seed));
        if (!sp) continue;
        const scale = (sp.kind === 'tree' ? 0.34 : 0.75) + 0.5 * hash01(r, j, 29 + side, seed);
        out.add(`u_${Math.floor(d / 64)}`, sp.id, x, surface(x, z) - 0.06 - slope * sp.radius * 0.4 * scale, z, hash01(r, j, 31 + side, seed) * TAU, scale, normal.x * 0.4, 1, normal.z * 0.4, hash01(r, j, 33 + side, seed));
        stats.understorey++;
      }
    }
  }

  // ------------------------------------------------------------------ autumn: more growth, added round the planting above
  // (which stays as it is, tree for tree: the owner likes it). Low bushes and saplings near the road,
  // young firs, saplings and bushes up the slopes, which stood bare between their tall trunks
  const infillRows = open ? Math.round(L / 3) : 0;
  for (let r = 0; r < infillRows; r++) {
    const d = (r + hash01(r, 0, 140, seed) * 0.9) * (L / infillRows);
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 7; j++) {
        const u = (j + hash01(r, j, 141 + side, seed)) / 7;
        const off = 3 + 77 * u * u;
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        const conifer = wood > 0.01 ? cov.conifer / wood : 0;
        // in clumps, thick under the firs, light in the birch wood (it is open) and in the meadows
        const clump = 0.35 + 1.3 * Math.max(0, Math.sin(x * 0.083 + 1.3) * Math.sin(z * 0.071 + 0.4));
        const chance = (0.1 + 0.12 * cov.broadleaf + 0.55 * cov.conifer) * clump * input.density;
        if (hash01(r, j, 143 + side, seed) > chance) continue;
        const slope = spot(x, z, hw + 2.6, 0.5, 1.2, 3.5, 0.6);
        if (slope < 0) continue;
        const k = hash01(r, j, 145 + side, seed);
        const group: Group = k < 0.5 * conifer && off > 7 ? 'coniferYoung' : k > 0.88 && off > 5 ? 'sapling' : 'shrub';
        const sp = pick(group, hash01(r, j, 147 + side, seed));
        if (!sp) continue;
        const scale = (group === 'coniferYoung' ? 0.35 : 0.6) + 0.5 * hash01(r, j, 149 + side, seed);
        out.add(`u_${Math.floor(d / 96)}`, sp.id, x, surface(x, z) - 0.08, z, hash01(r, j, 151 + side, seed) * TAU, scale, normal.x, normal.y, normal.z, hash01(r, j, 153 + side, seed));
        stats.understorey++;
      }
    }
  }

  // ------------------------------------------------------------------ verge: ferns, grasses, flowers, herbs
  const VERGE_STEP = 1.1;
  const vergeRows = input.vergePlants === false ? 0 : Math.round(L / VERGE_STEP);
  for (let r = 0; r < vergeRows; r++) {
    const d = (r + hash01(r, 0, 40, seed) * 0.9) * (L / vergeRows);
    if (inSpan(input.tunnels, d, 1) || inSpan(input.viaducts, d, -2)) continue;
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 6; j++) {
        const u = hash01(r, j, 41 + side, seed);
        // from just beyond the shoulder to twelve metres out, crowded toward the road
        const off = ground.opts.shoulderWidth + 0.25 + 11.5 * u * u;
        if (hash01(r, j, 43 + side, seed) > (j < 2 ? 0.95 : 0.8 - 0.08 * j) * input.density) continue;
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        // (the planted strip is the bench's far edge outward: the kit's gutter and kerb stay clear)
        const slope = spot(x, z, bench + 0.2, 0.15, 3.5, 6, 0.8, true);
        if (slope < 0 || (input.paved?.(x, z) ?? 0) > 0.05) continue;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        const cutFoot = sample.natural - sample.height > 0.4;
        const k = hash01(r, j, 45 + side, seed);
        let group: Group;
        if (cutFoot) group = k < 0.6 ? 'fern' : k < 0.82 ? 'grass' : 'herb';
        else if (wood > 0.4) group = k < 0.45 ? 'fern' : k < 0.7 ? 'grass' : k < 0.85 ? 'herb' : 'flower';
        else group = k < 0.48 ? 'grass' : k < 0.84 ? 'flower' : 'herb';
        const sp = pick(group, hash01(r, j, 47 + side, seed));
        if (!sp) continue;
        const scale = 0.8 + 0.55 * hash01(r, j, 49 + side, seed);
        out.add(`v_${Math.floor(d / 48)}`, sp.id, x, surface(x, z) - 0.03, z, hash01(r, j, 51 + side, seed) * TAU, scale, normal.x, normal.y, normal.z, hash01(r, j, 53 + side, seed));
        stats.plants++;
      }
    }
  }

  // ------------------------------------------------------------------ deadwood: fallen logs, stumps, roots and dead branches in the woods
  // (round 4: the wood floor had none; they stand 4 m or more beyond the paved edge, so a car on
  // the road or its shoulder never meets one)
  const DEAD_STEP = 3.1;
  const deadRows = open ? 0 : Math.round(L / DEAD_STEP);
  for (let r = 0; r < deadRows; r++) {
    const d = (r + hash01(r, 0, 100, seed)) * (L / deadRows);
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 3; j++) {
        const off = 4 + 40 * hash01(r, j, 101 + side, seed) ** 1.4;
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        if (wood < 0.2) continue;
        const k = hash01(r, j, 103 + side, seed);
        const group: Group = k < 0.55 ? 'deadwood' : k < 0.82 ? 'stump' : 'log';
        const chance = (group === 'deadwood' ? 0.42 : group === 'stump' ? 0.14 : 0.09) * wood * input.density;
        if (hash01(r, j, 105 + side, seed) > chance) continue;
        const slope = spot(x, z, bench + 3, 0.8, 1.5, 3, group === 'log' ? 0.35 : 0.55);
        if (slope < 0) continue;
        const sp = pick(group, hash01(r, j, 107 + side, seed));
        if (!sp) continue;
        const scale = 0.75 + 0.5 * hash01(r, j, 109 + side, seed);
        // logs lie into the ground a little; stumps and roots stand on it
        const sink = group === 'log' ? sp.height * scale * 0.18 : 0.04;
        out.add(`d_${Math.floor(d / 96)}`, sp.id, x, surface(x, z) - sink, z, hash01(r, j, 111 + side, seed) * TAU, scale, normal.x * 0.8, 1, normal.z * 0.8, hash01(r, j, 113 + side, seed));
        stats.understorey++;
      }
    }
  }

  // ------------------------------------------------------------------ rocks: the bank, the woods, the embankments
  const ROCK_STEP = 5;
  const rockRows = Math.round(L / ROCK_STEP);
  const polar = { rho: 0, theta: 0, s: 0, metric: 1 };
  for (let r = 0; r < rockRows; r++) {
    const d = (r + hash01(r, 0, 60, seed)) * (L / rockRows);
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 3; j++) {
        const off = 3.2 + 34 * hash01(r, j, 61 + side, seed);
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.8) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        ground.land.polar(x, z, polar);
        const onBank = polar.s > 0.3 && polar.s < 7;
        cover.sample(x, z, cov);
        const chance = (onBank ? 0.55 : 0.05 + 0.1 * (cov.broadleaf + cov.conifer)) * input.density;
        if (hash01(r, j, 63 + side, seed) > chance) continue;
        const slope = spot(x, z, bench + 1.6, 0.9, 1.5, 8, 0.85);
        if (slope < 0) continue;
        const big = hash01(r, j, 65 + side, seed) < (onBank ? 0.55 : 0.4);
        const sp = pick(big ? 'boulder' : 'stone', hash01(r, j, 67 + side, seed));
        if (!sp) continue;
        const scale = (big ? 0.7 : 0.8) + 0.8 * hash01(r, j, 69 + side, seed) ** 2;
        // rocks sit into the ground by a third of their height
        out.add(`r_${Math.floor(d / 96)}`, sp.id, x, surface(x, z) - sp.height * scale * 0.3, z, hash01(r, j, 71 + side, seed) * TAU, scale, 0, 1, 0, hash01(r, j, 73 + side, seed));
        stats.rocks++;
      }
    }
  }

  // ------------------------------------------------------------------ stones at the water's edge, where the road runs by the lake
  // (half in the water, half out: the line where the lake meets the land is a row of stones, not a
  // cut through a lawn)
  const STONE_STEP = 3.2;
  const stoneRows = Math.round(L / STONE_STEP);
  for (let r = 0; r < stoneRows; r++) {
    const d = (r + hash01(r, 0, 80, seed)) * (L / stoneRows);
    if (inSpan(input.tunnels, d, 5) || inSpan(input.viaducts, d, 8)) continue;
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      // out from the shoulder to the water's edge, if it is within sight of the road
      let edge = -1;
      for (let off = bench + 1; off < 48; off += 1.5) {
        const lat = side * (hw + off);
        if (surface(frame.px + frame.rx * lat, frame.pz + frame.rz * lat) < level + 0.05) { edge = off; break; }
      }
      if (edge < 0) continue;
      for (let j = 0; j < 2; j++) {
        if (hash01(r, j, 81 + side, seed) > 0.36 * input.density) continue;
        const off = edge + (hash01(r, j, 83 + side, seed) - 0.6) * 3.2;
        const along = (hash01(r, j, 85 + side, seed) - 0.5) * STONE_STEP;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat + frame.tx * along, z = frame.pz + frame.rz * lat + frame.tz * along;
        if (ground.land.insertCore(x, z) > 0.02 || occupied(d, lat, 0.4)) continue;
        const h = surface(x, z);
        if (h < level - 0.6 || h > level + 0.9) continue;
        const big = hash01(r, j, 87 + side, seed) < 0.25;
        const sp = pick(big ? 'boulder' : 'stone', hash01(r, j, 89 + side, seed));
        if (!sp) continue;
        const scale = (big ? 0.45 : 0.5) + 0.6 * hash01(r, j, 91 + side, seed) ** 2;
        out.add(`r_${Math.floor(d / 96)}`, sp.id, x, h - sp.height * scale * 0.35, z, hash01(r, j, 93 + side, seed) * TAU, scale, 0, 1, 0, hash01(r, j, 95 + side, seed));
        stats.rocks++;
      }
    }
  }

  // ------------------------------------------------------------------ crags on the steep slopes beside the road
  // (a slope too steep for trees was one sheet of tiled rock: scanned crags stand out of it, sunk deep)
  const outcrops = input.species.filter((s) => s.kind === 'cliff' && s.radius < 11);
  const CRAG_STEP = 5;
  const cragRows = outcrops.length > 0 ? Math.round(L / CRAG_STEP) : 0;
  for (let r = 0; r < cragRows; r++) {
    const d = (r + hash01(r, 0, 180, seed)) * (L / cragRows);
    if (inSpan(input.tunnels, d, 12)) continue;
    road.frameAt(d, frame);
    for (const side of [-1, 1] as const) {
      for (let j = 0; j < 7; j++) {
        const off = 13 + (j + hash01(r, j, 181 + side, seed)) * 7;
        if (frame.curvature * side < 0 && Math.abs(frame.curvature) * (hw + off) > 0.7) continue;
        const lat = side * (hw + off);
        const x = frame.px + frame.rx * lat, z = frame.pz + frame.rz * lat;
        if (input.roadGap(x, z) < hw + 10 || ground.land.insertCore(x, z) > 0.02 || (input.paved?.(x, z) ?? 0) > 0) continue;
        const y = surface(x, z);
        if (y < level + 1) continue;
        ground.normalAt(x, z, 3, normal);
        const slope = 1 - normal.y;
        if (slope < 0.26 || hash01(r, j, 183 + side, seed) > (slope - 0.16) * 2.6) continue;
        const sp = outcrops[Math.min(outcrops.length - 1, Math.floor(hash01(r, j, 185 + side, seed) * outcrops.length))]!;
        const scale = 0.7 + 0.75 * hash01(r, j, 187 + side, seed);
        const yaw = Math.atan2(normal.x, normal.z) + (hash01(r, j, 189 + side, seed) - 0.5) * 0.7;
        out.add(`c_${Math.floor(d / 96)}`, sp.id, x, y - sp.height * scale * 0.6, z, yaw, scale, 0, 1, 0, hash01(r, j, 191 + side, seed));
        stats.rocks++;
      }
    }
  }

  // ------------------------------------------------------------------ the headland a tunnel runs through
  // (its lake side was one smooth sheet from the crest to the water: scanned crags where it is steep,
  // pines and birches wherever a root would hold)
  const crags = input.species.filter((s) => s.kind === 'cliff' && s.radius < 6);
  for (const [ti, t] of input.tunnels.entries()) {
    const STEP = 6;
    const rows = Math.ceil((t.to - t.from) / STEP);
    for (let r = 0; r <= rows; r++) {
      for (let j = 0; j < 14; j++) {
        const h = (q: number): number => hash01(r * 16 + j, ti * 16 + q, 160, seed);
        const d = t.from + (r + h(1) * 0.8) * STEP;
        if (d > t.to - 1) continue;
        road.frameAt(d, frame);
        // the side that falls to the water
        const side = surface(frame.px + frame.rx * 30, frame.pz + frame.rz * 30) < surface(frame.px - frame.rx * 30, frame.pz - frame.rz * 30) ? 1 : -1;
        const off = -22 + (j + h(2) * 0.8) * STEP;
        const x = frame.px + frame.rx * off * side, z = frame.pz + frame.rz * off * side;
        const y = surface(x, z);
        if (y < level - 1.5) continue;
        // over the bore only where the hill has climbed clear of its roof and of the portal's headwall
        const over = y - (frame.py + CORRIDOR.boreTop);
        if (Math.abs(off) < 11 && (over < 1.5 || d - t.from < 5 || t.to - d < 5)) continue;
        ground.normalAt(x, z, 3, normal);
        const slope = 1 - normal.y;
        const flat = Math.hypot(normal.x, normal.z);
        if (slope > 0.24 && crags.length > 0 && h(3) < 0.35 + slope) {
          const sp = crags[Math.min(crags.length - 1, Math.floor(h(4) * crags.length))]!;
          const scale = 0.85 + 0.6 * h(5);
          // clear of the bore and its lining, whichever way it is turned
          if (d - t.from < 3 || t.to - d < 3) continue;
          if (Math.abs(off) - sp.radius * scale < 8 && over < sp.height * scale * 0.62 + 1) continue;
          const yaw = Math.atan2(normal.x / flat, normal.z / flat) + (h(6) - 0.5) * 0.7;
          out.add(`k_${ti}_${Math.floor(r / 8)}`, sp.id, x, y - sp.height * scale * 0.62, z, yaw, scale, 0, 1, 0, h(7));
          stats.rocks++;
        } else if (slope < 0.5 && y > level + 1.5 && h(3) > 0.3) {
          const sp = pick(h(4) < 0.6 ? 'conifer' : h(4) < 0.75 ? 'coniferYoung' : 'birch', h(5));
          if (!sp) continue;
          out.add(`k_${ti}_${Math.floor(r / 8)}`, sp.id, x, y - 0.15 - slope * sp.radius * 0.5, z, h(6) * TAU, 0.6 + 0.4 * h(7), 0, 1, 0, h(8));
          stats.trees++;
        } else if (slope < 0.6 && y > level + 1) {
          const sp = pick('shrub', h(5));
          if (!sp) continue;
          out.add(`k_${ti}_${Math.floor(r / 8)}`, sp.id, x, y - 0.1, z, h(6) * TAU, 0.8 + 0.6 * h(7), normal.x, normal.y, normal.z, h(8));
          stats.understorey++;
        }
      }
    }
  }

  const chunks = out.build();
  stats.chunks = chunks.size;
  return { chunks, stats };
}
