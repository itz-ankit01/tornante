/**
 * Scanned cliffs in front of the road's cut faces (pure maths, seeded).
 *
 * The roadside kit builds a cut face from beds and joints with a tiling scan on it: right for its
 * shape and its colliders, but up close it reads as a painted wall. Whole photo-scanned pieces of
 * cliff are stood along it, overlapping, each sunk until its top meets the brow of the cut there,
 * and moved back until nothing of it stands further toward the road than the face's own colliders
 * do. The pieces have no colliders themselves: a car slides along the kit's one smooth line.
 */
import type { FloraBatch } from '../flora';
import { hash01 } from './noise';

/** Chunks of cladding carry this prefix: they are added to the flora without colliders. */
export const CLADDING_CHUNK = 'f_';

/** One cut face, with its height above the toe at any distance. */
export interface CladFace {
  from: number;
  to: number;
  side: 1 | -1;
  /** centre line → toe, metres */
  offset: number;
  /** the face ends against a tunnel portal there: nothing may reach past it */
  abutsStart?: boolean;
  abutsEnd?: boolean;
  heightAt(distance: number): number;
}

interface Frame { px: number; py: number; pz: number; tx: number; tz: number; rx: number; rz: number }

export interface CladdingInput {
  faces: readonly CladFace[];
  frameAt(distance: number, out: Frame): unknown;
  /** ground height at the toe */
  surface(x: number, z: number): number;
  /** species the library holds */
  has(species: string): boolean;
  seed: number;
}

/** The front of a scan: how far it stands out (its local +z, metres) over ten strips of its width and six bands of its height, bottom band first. */
interface Front { id: string; /** smallest scale it still looks its size at */ smallest: number; /** share of its height that goes into the ground (a foot that runs out toward the road) */ bury: number; /** how much rather another scan is used, 0..1 */ shy: number; height: number; x0: number; x1: number; rows: readonly (readonly number[])[] }

const NONE = -9;
/** Measured from the near meshes in public/assets/flora/mesh. */
export const CLIFF_FRONTS: readonly Front[] = [
  { id: 'cliff-c', smallest: 0.45, bury: 0, shy: 0, height: 10.52, x0: -5.16, x1: 5.18, rows: [
    [0.7, 1.0, 1.4, 1.6, 1.8, 2.0, 2.1, 2.1, 1.9, 1.4], [0.8, 0.6, 1.1, 1.6, 2.2, 2.2, 2.1, 2.1, 1.9, 1.4], [1.4, 1.6, 2.1, 2.1, 2.2, 2.1, 1.8, 1.3, 1.0, 0.7],
    [0.9, 1.6, 2.0, 2.4, 2.6, 2.3, 1.9, 1.2, 0.1, -0.5], [NONE, 0.8, 1.9, 2.4, 2.3, 2.4, 1.1, 0.6, 0.1, -0.6], [NONE, 0.1, 1.2, 1.7, 1.5, 1.0, 0.6, 0.1, -0.1, -1.4]] },
  { id: 'cliff-e', smallest: 0.7, bury: 0, shy: 0.3, height: 4.96, x0: -4.3, x1: 4.21, rows: [
    [1.5, 1.4, 1.4, 1.4, 1.6, 1.8, 2.1, 2.3, 2.5, 2.3], [1.8, 1.7, 1.4, 1.0, 1.0, 1.8, 2.2, 2.4, 2.5, 2.4], [1.7, 1.7, 1.4, 1.2, 1.5, 1.6, 2.2, 2.2, 2.0, 2.0],
    [0.3, 0.6, 1.2, 1.1, 1.6, 1.8, 2.2, 2.2, 1.7, 0.6], [-0.5, -0.2, 1.6, 1.6, 1.5, 1.4, 1.8, 1.8, 0.3, 0.2], [-0.8, -0.1, 1.5, 1.6, 1.4, 0.2, 0.2, -0.1, NONE, NONE]] },
  { id: 'cliff-a', smallest: 0.6, bury: 0.34, shy: 0, height: 4.98, x0: -3.53, x1: 3.64, rows: [
    [2.9, 2.9, 2.7, 2.6, 2.5, 2.0, 2.4, 2.3, 2.5, 2.4], [2.5, 2.3, 1.2, 1.3, 1.0, 1.1, 1.4, 1.6, 1.6, 1.5], [-0.1, 0.1, 0.3, 0.3, 0.3, 0.3, 0.0, 0.2, 0.3, 0.4],
    [-0.7, -0.6, -0.5, -0.2, -0.4, -0.5, -0.6, -0.4, -0.3, -0.3], [-0.6, -0.6, -0.8, -1.0, -1.1, -1.1, -1.1, -1.0, -0.9, NONE], [NONE, -1.2, -1.1, -1.0, -1.3, -1.2, -1.2, -1.5, -1.9, NONE]] },
  { id: 'cliff-b', smallest: 0.6, bury: 0.34, shy: 0, height: 4.73, x0: -2.63, x1: 2.62, rows: [
    [NONE, NONE, 1.4, 1.7, 1.7, 1.6, 1.6, 1.6, 1.5, 1.4], [NONE, NONE, 0.9, 1.1, 1.2, 0.8, 1.0, 1.1, 1.0, 0.8], [-0.4, -0.2, -0.1, 0.2, 0.2, 0.4, 0.5, 0.6, 0.6, -0.2],
    [-0.6, -0.5, -0.3, -0.2, -0.1, 0.1, 0.1, 0.1, 0.1, -0.3], [-1.0, -0.8, -0.7, -0.6, -0.4, -0.2, 0.0, 0.1, -0.3, -0.3], [-1.2, -1.1, -0.9, -0.7, -0.7, -0.6, -0.4, -0.4, -1.0, NONE]] },
  { id: 'cliff-long', smallest: 0.4, bury: 0, shy: 0, height: 10.06, x0: -20.45, x1: 20.44, rows: [
    [4.2, 4.6, 4.0, 2.3, 1.3, 1.8, 1.4, 3.6, 3.1, 2.1], [4.1, 4.4, 3.7, 1.9, 1.5, 1.9, 1.5, 4.1, 3.3, 2.5], [3.1, 4.2, 3.6, 1.9, 1.2, 2.0, 1.5, 3.9, 3.4, 2.3],
    [2.2, 3.5, 3.5, 1.6, 0.9, 1.3, 1.4, 3.2, 3.1, 2.0], [2.9, 3.7, 3.2, 1.5, 0.9, 1.3, 1.2, 2.5, 3.0, 1.8], [2.9, 3.1, 1.2, 0.3, -1.0, NONE, -1.1, 1.2, 1.5, -0.2]] },
];

/** The furthest anything of a scan stands toward the road from the face's design plane, metres (the kit's colliders stand at least 0.3 m out; the scans' strips are read to a tenth). */
export const CLAD_PROUD = 0.22;
/** faces lower than this keep the kit's rock */
const MIN_HEIGHT = 0.9;
/** a strip of a scan standing this far behind the furthest one is still in front of the kit's rock (which stands back: DressingContext.rockSetBack) */
const SEEN_DEPTH = 0.95;
/** a scan is used where at least this share of its strips can be seen */
const SEEN_SHARE = 0.6;

export interface CladPiece { species: string; distance: number; x: number; y: number; z: number; yaw: number; scale: number; face: number;
  /** the stretch of road along which its front stands clear of the kit's rock */
  seenFrom: number; seenTo: number }

export function layoutCladding(input: CladdingInput): CladPiece[] {
  const { seed } = input;
  const fronts = CLIFF_FRONTS.filter((f) => input.has(f.id));
  const out: CladPiece[] = [];
  if (fronts.length === 0) return out;
  // each face read once at stations a metre apart: the road's frame, the toe and the cut's height
  interface Station { px: number; pz: number; tx: number; tz: number; rx: number; rz: number; x: number; y: number; z: number; h: number }
  const MARGIN = 3;
  let stations: Station[] = [], start = 0;
  const readFace = (face: CladFace): void => {
    const fr: Frame = { px: 0, py: 0, pz: 0, tx: 1, tz: 0, rx: 0, rz: 1 };
    start = face.from - MARGIN;
    stations = Array.from({ length: Math.ceil(face.to - face.from + 2 * MARGIN) + 2 }, (_, i) => {
      const d = start + i;
      input.frameAt(d, fr);
      const x = fr.px + fr.rx * face.side * face.offset, z = fr.pz + fr.rz * face.side * face.offset;
      return { px: fr.px, pz: fr.pz, tx: fr.tx, tz: fr.tz, rx: fr.rx, rz: fr.rz, x, z, y: input.surface(x, z), h: d < face.from || d > face.to ? 0 : face.heightAt(d) };
    });
  };
  const mix = (a: number, b: number, u: number): number => a + (b - a) * u;
  const stationAt = (d: number): Station => {
    const f = Math.min(stations.length - 1.001, Math.max(0, d - start)), i = Math.floor(f), u = f - i;
    const p = stations[i]!, q = stations[i + 1]!;
    return { px: mix(p.px, q.px, u), pz: mix(p.pz, q.pz, u), tx: mix(p.tx, q.tx, u), tz: mix(p.tz, q.tz, u), rx: mix(p.rx, q.rx, u), rz: mix(p.rz, q.rz, u), x: mix(p.x, q.x, u), y: mix(p.y, q.y, u), z: mix(p.z, q.z, u), h: mix(p.h, q.h, u) };
  };

  /** One scan with its middle at `d`; null where it does not fit. */
  const fit = (face: CladFace, fi: number, front: Front, d: number, scale: number, turn: number): (CladPiece & { share: number }) | null => {
    const half = ((front.x1 - front.x0) / 2) * scale;
    if (d - half < face.from - (face.abutsStart ? -0.2 : 1.5) || d + half > face.to + (face.abutsEnd ? -0.2 : 1.5)) return null;
    const fr = stationAt(d);
    const cx = fr.x, cz = fr.z;
    // local +z looks at the road
    const yaw = Math.atan2(-fr.rx * face.side, -fr.rz * face.side) + turn;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // the direction local +x runs along the road, for reading the face under each strip
    const along = Math.sign(c * fr.tx - s * fr.tz) || 1;
    // the top: at the brow in the middle, and nowhere far above it
    let top = fr.y + fr.h * 1.04 + 0.15, low = fr.y;
    const n = front.rows[0]!.length;
    const at: number[] = [];
    for (let b = 0; b < n; b++) {
      const lx = (front.x0 + ((front.x1 - front.x0) * (b + 0.5)) / n) * scale;
      at.push(lx);
      const st = stationAt(d + lx * along);
      top = Math.min(top, st.y + st.h + 0.8 + 0.14 * fr.h);
      low = Math.min(low, st.y);
    }
    const y = top - front.height * scale;
    // it must stand on the ground, and show enough of itself to be worth drawing
    if (y > low - 0.15 || top - low < MIN_HEIGHT) return null;
    // how far it reaches past the design plane when its own origin stands on the toe line
    let proud = -Infinity;
    const reach: number[] = [];
    for (let b = 0; b < n; b++) {
      let z = NONE;
      for (let r = 0; r < front.rows.length; r++) if (y + ((r + 1) / front.rows.length) * front.height * scale > low) z = Math.max(z, front.rows[r]![b]!);
      reach.push(-Infinity);
      if (z <= NONE) continue;
      const lx = at[b]!, lz = z * scale;
      const px = cx + c * lx + s * lz, pz = cz - s * lx + c * lz;
      const st = stationAt(d + lx * along);
      const lateral = ((px - st.px) * st.rx + (pz - st.pz) * st.rz) * face.side;
      reach[b] = face.offset - lateral;
      proud = Math.max(proud, reach[b]!);
    }
    const back = proud - CLAD_PROUD;
    let seen = 0, seenFrom = Infinity, seenTo = -Infinity;
    const strip = ((front.x1 - front.x0) / n / 2) * scale;
    for (let b = 0; b < n; b++) {
      if (reach[b]! < proud - SEEN_DEPTH) continue;
      seen++;
      seenFrom = Math.min(seenFrom, d + at[b]! * along - strip);
      seenTo = Math.max(seenTo, d + at[b]! * along + strip);
    }
    return { species: front.id, distance: d, x: cx + fr.rx * face.side * back, y, z: cz + fr.rz * face.side * back, yaw, scale, face: fi, seenFrom, seenTo, share: seen / n };
  };

  for (const [fi, face] of input.faces.entries()) {
    const h = (k: number, q: number): number => hash01(k, q, 170 + fi, seed);
    readFace(face);
    let before = '', beforeThat = '';
    // from one end to the other, each piece beginning a little before the last one's visible part ends
    let d = face.from, k = 0;
    while (d < face.to) {
      k++;
      const tall = stationAt(Math.min(face.to, d + 3)).h;
      const first = Math.floor(h(k, 1) * fronts.length);
      let best: (CladPiece & { share: number }) | null = null, score = 0;
      for (let t = 0; t < fronts.length; t++) {
        const front = fronts[(first + t) % fronts.length]!;
        const need = (tall + 1) / (front.height * (1 - front.bury));
        for (const size of [1.2, 1.0, 0.85]) {
          const scale = Math.min(1.75, Math.max(front.smallest, need)) * (size + 0.08 * h(k, 2));
          const half = ((front.x1 - front.x0) / 2) * scale;
          for (const turn of [0, 0.14, -0.14, 0.28, -0.28]) {
            const p = fit(face, fi, front, d + half, scale, turn + (h(k, 3) - 0.5) * 0.06);
            if (!p || p.share < SEEN_SHARE) continue;
            // the one that shows best and leaves no gap behind it; the first asked for where they are alike
            const value = p.share - Math.max(0, p.seenFrom - d - 0.3) * 0.25 - t * 0.08 - front.shy - Math.abs(turn) * 0.2 - (front.id === before ? 0.22 : 0) - (front.id === before && front.id === beforeThat ? 0.15 : 0);
            if (value > score) { score = value; best = p; }
          }
        }
      }
      if (best) {
        const { share: _share, ...piece } = best;
        out.push(piece);
        beforeThat = before;
        before = piece.species;
        d = Math.max(d + 1.5, piece.seenTo - (0.4 + 1.2 * h(k, 4)));
      } else d += 1.5;
    }
  }
  return out;
}

/** The pieces as batches per stretch of road, for the flora library. */
export function claddingChunks(pieces: readonly CladPiece[], seed: number): Map<string, FloraBatch[]> {
  const lists = new Map<string, Map<string, CladPiece[]>>();
  for (const p of pieces) {
    const id = `${CLADDING_CHUNK}${p.face}_${Math.floor(p.distance / 96)}`;
    let chunk = lists.get(id);
    if (!chunk) lists.set(id, (chunk = new Map()));
    const l = chunk.get(p.species);
    if (l) l.push(p); else chunk.set(p.species, [p]);
  }
  const out = new Map<string, FloraBatch[]>();
  for (const [id, bySpecies] of lists) {
    out.set(id, [...bySpecies].map(([species, l]) => ({
      species,
      transforms: Float32Array.from(l.flatMap((p) => [p.x, p.y, p.z, p.yaw, p.scale])),
      normals: Float32Array.from(l.flatMap(() => [0, 1, 0])),
      tints: Float32Array.from(l, (p) => hash01(Math.round(p.distance * 10), p.face, 171, seed)),
    })));
  }
  return out;
}
