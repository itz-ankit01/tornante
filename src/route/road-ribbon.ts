/**
 * The road and the strip of ground it is built on, as geometry (pure typed arrays, no three.js).
 *
 * Rows of vertices stand square to the road every couple of metres (and either side of every
 * portal and abutment, where the ground steps). Across a row: the crowned pavement, then on each
 * side the shoulder, the gutter and the cut face or embankment, at columns that are close
 * together near the road and spread out to where the ribbon joins the terrain grid. Rows and
 * columns follow the road, so gutters, toes and brows stay crisp round any bend.
 *
 * The same rows give the physics its one collider: the pavement and the ground within reach.
 */
import type { CatmullRomRoadPath } from '../world/road-path';
import { createRoadFrame } from '../world/road-path';
import { CORRIDOR, type LakeGround, type Span } from './ground';
import { FAR_FROM_ROAD, type GridLevel } from './terrain-grid';

export interface RibbonOptions {
  /** metres between rows */
  rowStep: number;
  /** metres of road per chunk (one asphalt mesh and one ground mesh each) */
  chunkLength: number;
  /** the terrain grid the ribbon's outer edge is drawn onto */
  grid: GridLevel;
  tunnels: readonly Span[];
  viaducts: readonly Span[];
  /** 0 in the open … 1 deep in a tunnel, at a road distance */
  enclosure(distance: number): number;
  /** true where the centre line is solid (no overtaking): bends, the tunnel */
  solidCentre(distance: number): boolean;
}

export interface AsphaltArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** (lateral metres, + = right; distance along the road, metres) */
  uvs: Float32Array;
  /** per vertex: (how shut in the road is, 0..1; centre line solid, 0 or 1) */
  road: Float32Array;
  indices: Uint32Array;
}

export interface GroundArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** per vertex: metres from the paved edge, cut depth, fill height, unused */
  surf: Float32Array;
  indices: Uint32Array;
}

export interface RibbonChunk {
  from: number;
  to: number;
  asphalt: AsphaltArrays;
  ground: GroundArrays | null;
  min: [number, number, number];
  max: [number, number, number];
}

export interface RibbonResult {
  chunks: RibbonChunk[];
  /** pavement and near ground as one indexed triangle mesh */
  collider: { positions: Float32Array; indices: Uint32Array };
  rows: number;
  /** metres from the centre line to the ribbon's outer edge */
  halfSpan: number;
}

/** Offsets beyond the paved edge of the ground columns, metres. */
export function groundOffsets(shoulder: number): number[] {
  const toe = shoulder + CORRIDOR.cutSetback;
  return [0, shoulder * 0.4, shoulder, shoulder + 0.25, shoulder + 0.7, shoulder + 1.3, toe, toe + 0.3, toe + 0.8, toe + 1.6, toe + 2.8, toe + 4.3, toe + 6.3, 12, 15, 19, 24, 30, 37, 45];
}

/** Offsets from the centre line of the pavement columns, metres. */
export function pavementOffsets(halfWidth: number): number[] {
  const half = [0.12, halfWidth * 0.3, halfWidth * 0.62, halfWidth - 0.3, halfWidth];
  return [...half.map((v) => -v).reverse(), 0, ...half];
}

/** Columns out to this offset beyond the paved edge go into the collider. */
const COLLIDER_REACH = 45;
/** Where the ribbon starts to take the terrain grid's own surface, and its outer edge. */
const JOIN_FROM = 30;
const SKIRT_DROP = 1.6;
const EPS = 0.02;
/** how far beyond the paved edge the headwall stands in for the ground over a tunnel's mouth, metres */
const MOUTH_REACH = 5;

type RowKind = 'open' | 'tunnel' | 'gap';

interface Row {
  distance: number;
  px: number; py: number; pz: number;
  rx: number; rz: number;
  ux: number; uy: number; uz: number;
  curvature: number;
  kind: RowKind;
}

const smooth01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

function stations(road: CatmullRomRoadPath, opts: RibbonOptions): number[] {
  const L = road.length;
  const n = Math.max(8, Math.round(L / opts.rowStep));
  const special: number[] = [];
  for (const t of opts.tunnels) special.push(t.from - EPS, t.from + EPS, t.to - EPS, t.to + EPS, t.from + CORRIDOR.mouthSetback, t.to - CORRIDOR.mouthSetback);
  // the ground's bench runs 1.5 m into each abutment (ground.ts)
  for (const v of opts.viaducts) special.push(v.from + 1.5 - EPS, v.from + 1.5 + EPS, v.to - 1.5 - EPS, v.to - 1.5 + EPS);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const d = (i * L) / n;
    if (special.some((s) => Math.abs(s - d) < 0.6)) continue;
    out.push(d);
  }
  for (const s of special) if (s > 0 && s < L) out.push(s);
  out.sort((a, b) => a - b);
  return out;
}

export function buildRibbon(road: CatmullRomRoadPath, ground: LakeGround, opts: RibbonOptions): RibbonResult {
  const hw = road.halfWidth;
  const L = road.length;
  const shoulder = ground.opts.shoulderWidth;
  const frame = createRoadFrame();
  const kindOf = (d: number): RowKind => {
    for (const t of opts.tunnels) if (d > t.from && d < t.to) return 'tunnel';
    for (const v of opts.viaducts) if (d > v.from + 1.5 && d < v.to - 1.5) return 'gap';
    return 'open';
  };
  const st = stations(road, opts);
  const rows: Row[] = st.map((d) => {
    road.frameAt(d, frame);
    return { distance: d, px: frame.px, py: frame.py, pz: frame.pz, rx: frame.rx, rz: frame.rz, ux: frame.ux, uy: frame.uy, uz: frame.uz, curvature: frame.curvature, kind: kindOf(d) };
  });
  if (road.closed) rows.push({ ...rows[0]!, distance: L });
  const R = rows.length;

  // ------------------------------------------------------------------ pavement
  const pOff = pavementOffsets(hw);
  const PC = pOff.length;
  const aPos = new Float32Array(R * PC * 3), aNor = new Float32Array(R * PC * 3), aUv = new Float32Array(R * PC * 2), aRoad = new Float32Array(R * PC * 2);
  for (let r = 0; r < R; r++) {
    const row = rows[r]!;
    const shut = opts.enclosure(row.distance % L);
    const solid = opts.solidCentre(row.distance % L) ? 1 : 0;
    for (let c = 0; c < PC; c++) {
      const u = pOff[c]!;
      const v = r * PC + c;
      aPos[v * 3] = row.px + row.rx * u;
      aPos[v * 3 + 1] = ground.pavedHeight(row.py, u);
      aPos[v * 3 + 2] = row.pz + row.rz * u;
      aNor[v * 3] = row.ux; aNor[v * 3 + 1] = row.uy; aNor[v * 3 + 2] = row.uz;
      aUv[v * 2] = u; aUv[v * 2 + 1] = row.distance;
      aRoad[v * 2] = shut;
      aRoad[v * 2 + 1] = solid;
    }
  }

  // ------------------------------------------------------------------ ground, one strip per side
  const gOff = groundOffsets(shoulder);
  const GC = gOff.length + 1; // + the skirt
  const boreEdge = CORRIDOR.boreHalf + 3.4 - hw;
  const gPos = [new Float32Array(R * GC * 3), new Float32Array(R * GC * 3)];
  const gNor = [new Float32Array(R * GC * 3), new Float32Array(R * GC * 3)];
  const gSurf = [new Float32Array(R * GC * 4), new Float32Array(R * GC * 4)];
  /** 1 = the vertex was pulled in to the bend's centre line and coincides with its inner neighbour; 2 = it lies in another stretch's ground */
  const gFlag = [new Uint8Array(R * GC), new Uint8Array(R * GC)];
  const land = ground.land;
  for (let s = 0; s < 2; s++) {
    const sign = s === 0 ? -1 : 1;
    for (let r = 0; r < R; r++) {
      const row = rows[r]!;
      // on the inside of a bend the columns must not cross the centre of curvature
      const inside = row.curvature * sign < 0; // curvature > 0 turns left: the left side (sign −1) is inside
      const limit = inside && Math.abs(row.curvature) > 1e-4 ? 0.85 / Math.abs(row.curvature) : Infinity;
      const crowded = ground.field.hasNeighbour(row.distance, CORRIDOR.reach * 2);
      for (let c = 0; c < GC; c++) {
        const skirt = c === GC - 1;
        const off = gOff[skirt ? GC - 2 : c]!;
        let a = hw + off;
        const v = r * GC + c;
        if (a > limit) { a = limit; if (c > 0 && hw + gOff[Math.min(c, GC - 2) - 1]! >= limit) gFlag[s]![v] = 1; }
        const lat = sign * a;
        const x = row.px + row.rx * lat, z = row.pz + row.rz * lat;
        let y: number;
        // the first column is the paved edge itself; under the viaduct and over the tunnel there
        // is no pavement to meet: the ground there lies far below the road, or far above it
        if (c === 0 && row.kind === 'open') y = ground.pavedHeight(row.py, hw);
        else {
          y = ground.heightAtRoad(row.distance, lat);
          if (off >= JOIN_FROM) y += (opts.grid.interp(x, z) - y) * smooth01((off - JOIN_FROM) / (gOff[GC - 2]! - JOIN_FROM));
          if (skirt) y -= SKIRT_DROP;
        }
        gPos[s]![v * 3] = x; gPos[s]![v * 3 + 1] = y; gPos[s]![v * 3 + 2] = z;
        const natural = c === 0 ? y : land.heightAt(x, z);
        gSurf[s]![v * 4] = Math.min(FAR_FROM_ROAD, a - hw);
        gSurf[s]![v * 4 + 1] = Math.min(12, Math.max(0, natural - y));
        gSurf[s]![v * 4 + 2] = Math.min(12, Math.max(0, y - natural));
        if (crowded && c > 2 && gFlag[s]![v] === 0) {
          // in the ground of another stretch of road (the inside of a hairpin)?
          const other = ground.field.nearest(x, z, a - 0.5);
          if (other) {
            let along = Math.abs(other.distance - row.distance);
            if (road.closed) along = Math.min(along, L - along);
            if (along > 30) gFlag[s]![v] = 2;
          }
        }
      }
    }
    // normals from the rows and columns around each vertex
    const P = gPos[s]!, N = gNor[s]!;
    for (let r = 0; r < R; r++) {
      const r0 = r > 0 ? r - 1 : road.closed ? R - 2 : r, r1 = r < R - 1 ? r + 1 : road.closed ? 1 : r;
      for (let c = 0; c < GC; c++) {
        const c0 = c > 0 ? c - 1 : c, c1 = c < GC - 2 ? c + 1 : c === GC - 1 ? c - 1 : c;
        const a = (r0 * GC + c) * 3, b = (r1 * GC + c) * 3, d = (r * GC + c0) * 3, e = (r * GC + c1) * 3;
        const ax = P[b]! - P[a]!, ay = P[b + 1]! - P[a + 1]!, az = P[b + 2]! - P[a + 2]!;
        const bx = P[e]! - P[d]!, by = P[e + 1]! - P[d + 1]!, bz = P[e + 2]! - P[d + 2]!;
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
        const l = Math.hypot(nx, ny, nz);
        const o = (r * GC + c) * 3;
        if (l > 1e-9) { N[o] = nx / l; N[o + 1] = ny / l; N[o + 2] = nz / l; } else { N[o] = 0; N[o + 1] = 1; N[o + 2] = 0; }
      }
    }
    // the skirt takes its edge's normal
    for (let r = 0; r < R; r++) {
      const o = (r * GC + GC - 1) * 3, e = (r * GC + GC - 2) * 3;
      N[o] = N[e]!; N[o + 1] = N[e + 1]!; N[o + 2] = N[e + 2]!;
    }
  }

  // ---- under the viaduct the valley floor runs on between the two strips, and over the tunnel the hill does
  const DC = 5;
  const dPos = new Float32Array(R * DC * 3), dNor = new Float32Array(R * DC * 3);
  for (let r = 0; r < R; r++) {
    const row = rows[r]!;
    if (row.kind === 'open') continue;
    for (let c = 0; c < DC; c++) {
      const lat = -hw + (2 * hw * c) / (DC - 1);
      const v = (r * DC + c) * 3;
      dPos[v] = row.px + row.rx * lat;
      // (its edges are the strips' first columns: the same points, the same heights)
      dPos[v + 1] = ground.heightAtRoad(row.distance, lat);
      dPos[v + 2] = row.pz + row.rz * lat;
      // (the ground's own slope: lit as level ground, the strip over the bore showed as a pale band)
      const e = 1.5;
      const dx = ground.heightAt(dPos[v]! + e, dPos[v + 2]!) - ground.heightAt(dPos[v]! - e, dPos[v + 2]!);
      const dz = ground.heightAt(dPos[v]!, dPos[v + 2]! + e) - ground.heightAt(dPos[v]!, dPos[v + 2]! - e);
      const l = Math.hypot(dx, 2 * e, dz);
      dNor[v] = -dx / l; dNor[v + 1] = (2 * e) / l; dNor[v + 2] = -dz / l;
    }
  }

  /** Rows r, r+1 lie over a tunnel's mouth, in front of its headwall: ground there hung in the air as a dark sheet. */
  const overMouth = (r: number): boolean => {
    const mid = (rows[r]!.distance + rows[r + 1]!.distance) / 2;
    return opts.tunnels.some((t) => mid > t.from && mid < t.to && Math.min(mid - t.from, t.to - mid) < CORRIDOR.mouthSetback);
  };

  /** Whether the ground quad between rows r, r+1 and columns c, c+1 on a side is drawn. */
  const groundQuad = (s: number, r: number, c: number): boolean => {
    const a = rows[r]!, b = rows[r + 1]!;
    // the curtain across a portal: left open for the bore and its headwall
    if ((a.kind === 'tunnel') !== (b.kind === 'tunnel') && gOff[Math.min(c, GC - 2)]! < boreEdge) return false;
    // (further out the headwall ends, and the hill beside the cut is what closes the view)
    if (c < GC - 2 && gOff[c + 1]! < MOUTH_REACH && overMouth(r)) return false;
    // just inside a portal the side of the ground over the bore would stand in front of the headwall,
    // which leans back into the hill: a pale post beside the arch
    if (a.kind === 'tunnel' && c < GC - 2 && gOff[c + 1]! < MOUTH_REACH) {
      const P = gPos[s]!;
      const near = opts.tunnels.some((t) => Math.min(a.distance - t.from, t.to - a.distance) < 5);
      if (near && Math.abs(P[(r * GC + c + 1) * 3 + 1]! - P[(r * GC + c) * 3 + 1]!) > 2.5) return false;
    }
    const F = gFlag[s]!;
    const f0 = F[r * GC + c]!, f1 = F[r * GC + c + 1]!, f2 = F[(r + 1) * GC + c]!, f3 = F[(r + 1) * GC + c + 1]!;
    if (f1 === 1 && f3 === 1) return false; // collapsed onto the inner column
    if (f0 === 2 && f1 === 2 && f2 === 2 && f3 === 2) return false; // another stretch's ground
    return true;
  };

  // ------------------------------------------------------------------ chunks
  const perChunk = Math.max(2, Math.round(opts.chunkLength / opts.rowStep));
  const chunks: RibbonChunk[] = [];
  for (let r0 = 0; r0 < R - 1; r0 += perChunk) {
    const r1 = Math.min(R - 1, r0 + perChunk);
    const n = r1 - r0 + 1;
    const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    const grow = (P: Float32Array): void => {
      for (let i = 0; i < P.length; i += 3) {
        if (P[i]! < min[0]) min[0] = P[i]!; if (P[i]! > max[0]) max[0] = P[i]!;
        if (P[i + 1]! < min[1]) min[1] = P[i + 1]!; if (P[i + 1]! > max[1]) max[1] = P[i + 1]!;
        if (P[i + 2]! < min[2]) min[2] = P[i + 2]!; if (P[i + 2]! > max[2]) max[2] = P[i + 2]!;
      }
    };
    // pavement
    const asphalt: AsphaltArrays = {
      positions: aPos.slice(r0 * PC * 3, (r1 + 1) * PC * 3),
      normals: aNor.slice(r0 * PC * 3, (r1 + 1) * PC * 3),
      uvs: aUv.slice(r0 * PC * 2, (r1 + 1) * PC * 2),
      road: aRoad.slice(r0 * PC * 2, (r1 + 1) * PC * 2),
      indices: new Uint32Array((n - 1) * (PC - 1) * 6),
    };
    let p = 0;
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < PC - 1; c++) {
        const a = r * PC + c, b = a + 1, d = a + PC, e = d + 1;
        // columns run left → right, rows along the road: (a, b, d) faces up
        asphalt.indices[p++] = a; asphalt.indices[p++] = b; asphalt.indices[p++] = d;
        asphalt.indices[p++] = b; asphalt.indices[p++] = e; asphalt.indices[p++] = d;
      }
    }
    grow(asphalt.positions);
    // ground: both sides in one mesh
    const idx: number[] = [];
    for (let s = 0; s < 2; s++) {
      const base = s * n * GC;
      for (let r = 0; r < n - 1; r++) {
        for (let c = 0; c < GC - 1; c++) {
          if (!groundQuad(s, r0 + r, c)) continue;
          const a = base + r * GC + c, b = a + 1, d = a + GC, e = d + 1;
          // right side: columns run outward to the right, (a, b, d) faces up; left side is mirrored
          if (s === 1) idx.push(a, b, d, b, e, d); else idx.push(a, d, b, b, d, e);
        }
      }
    }
    // … and the ground between them where the road is not on it: the floor under the viaduct's
    // deck, the hill over the tunnel's bore
    const deckBase = 2 * n * GC;
    let deckRows = 0;
    for (let r = 0; r < n - 1; r++) {
      const ka = rows[r0 + r]!.kind, kb = rows[r0 + r + 1]!.kind;
      if (ka === 'open' || kb !== ka || overMouth(r0 + r)) continue;
      deckRows++;
      for (let c = 0; c < DC - 1; c++) {
        const a = deckBase + r * DC + c, b = a + 1, d = a + DC, e = d + 1;
        idx.push(a, b, d, b, e, d);
      }
    }
    let groundArrays: GroundArrays | null = null;
    if (idx.length > 0) {
      const extra = deckRows > 0 ? n * DC : 0;
      const positions = new Float32Array((2 * n * GC + extra) * 3), normals = new Float32Array((2 * n * GC + extra) * 3), surf = new Float32Array((2 * n * GC + extra) * 4);
      for (let s = 0; s < 2; s++) {
        positions.set(gPos[s]!.subarray(r0 * GC * 3, (r1 + 1) * GC * 3), s * n * GC * 3);
        normals.set(gNor[s]!.subarray(r0 * GC * 3, (r1 + 1) * GC * 3), s * n * GC * 3);
        surf.set(gSurf[s]!.subarray(r0 * GC * 4, (r1 + 1) * GC * 4), s * n * GC * 4);
      }
      if (extra > 0) {
        positions.set(dPos.subarray(r0 * DC * 3, (r1 + 1) * DC * 3), deckBase * 3);
        normals.set(dNor.subarray(r0 * DC * 3, (r1 + 1) * DC * 3), deckBase * 3);
        // rows of this block that are not under the deck are unused: give them a sane normal
        for (let i = 0; i < extra; i++) if (normals[(deckBase + i) * 3 + 1] === 0) normals[(deckBase + i) * 3 + 1] = 1;
      }
      groundArrays = { positions, normals, surf, indices: Uint32Array.from(idx) };
      grow(positions);
    }
    chunks.push({ from: rows[r0]!.distance, to: rows[r1]!.distance, asphalt, ground: groundArrays, min, max });
  }

  // ------------------------------------------------------------------ collider
  const reachCols = gOff.filter((o) => o <= COLLIDER_REACH).length;
  const cPos: number[] = [];
  const cIdx: number[] = [];
  const rowsToUse = road.closed ? R - 1 : R; // the closing row repeats the first
  const vertexOf = new Map<string, number>();
  const vertex = (key: string, P: Float32Array, v: number): number => {
    let i = vertexOf.get(key);
    if (i === undefined) {
      i = cPos.length / 3;
      cPos.push(P[v * 3]!, P[v * 3 + 1]!, P[v * 3 + 2]!);
      vertexOf.set(key, i);
    }
    return i;
  };
  for (let r = 0; r < R - 1; r++) {
    const ra = r % rowsToUse, rb = (r + 1) % rowsToUse;
    for (let c = 0; c < PC - 1; c++) {
      const a = vertex(`p${ra}_${c}`, aPos, r * PC + c), b = vertex(`p${ra}_${c + 1}`, aPos, r * PC + c + 1);
      const d = vertex(`p${rb}_${c}`, aPos, (r + 1) * PC + c), e = vertex(`p${rb}_${c + 1}`, aPos, (r + 1) * PC + c + 1);
      cIdx.push(a, b, d, b, e, d);
    }
    if (rows[r]!.kind !== 'open' || rows[r + 1]!.kind !== 'open') continue;
    for (let s = 0; s < 2; s++) {
      for (let c = 0; c < reachCols - 1; c++) {
        if (!groundQuad(s, r, c)) continue;
        // the first ground column is the paved edge: the same vertex as the pavement's
        const key = (rr: number, cc: number): string => (cc === 0 ? `p${rr}_${s === 0 ? 0 : PC - 1}` : `g${s}_${rr}_${cc}`);
        const a = vertex(key(ra, c), gPos[s]!, r * GC + c), b = vertex(key(ra, c + 1), gPos[s]!, r * GC + c + 1);
        const d = vertex(key(rb, c), gPos[s]!, (r + 1) * GC + c), e = vertex(key(rb, c + 1), gPos[s]!, (r + 1) * GC + c + 1);
        if (s === 1) cIdx.push(a, b, d, b, e, d); else cIdx.push(a, d, b, b, d, e);
      }
    }
  }
  return { chunks, collider: { positions: Float32Array.from(cPos), indices: Uint32Array.from(cIdx) }, rows: R, halfSpan: hw + gOff[gOff.length - 1]! };
}
