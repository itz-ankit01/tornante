/**
 * Road signs on posts: plates cut to shape (rounded triangle, square, plate, marker) with faces
 * mapped to the sign atlas, plain aluminium backs with stiffening rails and clamps, galvanised
 * tube posts with a cap and sometimes a concrete footing, each a little out of plumb. Plates
 * face the traffic that reads them, turned slightly toward the road.
 *
 * Faces go to the `sheet` bucket, metalwork to both steel buckets, footings to `concrete`.
 */
import { cross3, hash01, lerp, madd3, norm3, TAU, type V3 } from '../math';
import { quatFromAxes, type MeshBuilder } from '../mesh-builder';
import type { RoadSurface } from '../road-profile';
import { plateKey, type UvRect } from '../sign-atlas';
import type { Facing, SignPlate, SignPost } from '../types';
import { CONCRETE_KIND, STEEL_KIND } from '../materials/kinds';
import { edgeFrame, UP } from './frames';
import { tally, type Parts } from './parts';

export const SIGN = {
  triangleSide: 0.9,
  advisoryWidth: 0.6,
  advisoryHeight: 0.3,
  chevronSize: 0.6,
  markerWidth: 0.26,
  markerHeight: 0.364,
  postRadius: 0.03,
  /** plate front face to post axis */
  standoff: 0.05,
} as const;

export type Outline = [number, number][];

/** A polygon's corners rounded with `segments` steps each; corners in counter-clockwise order. */
export function roundCorners(corners: readonly (readonly [number, number])[], radii: readonly number[], segments = 4): Outline {
  const out: Outline = [];
  const n = corners.length;
  for (let i = 0; i < n; i++) {
    const p0 = corners[(i - 1 + n) % n]!, p1 = corners[i]!, p2 = corners[(i + 1) % n]!;
    const r = radii[i % radii.length]!;
    const a: [number, number] = [p0[0] - p1[0], p0[1] - p1[1]], b: [number, number] = [p2[0] - p1[0], p2[1] - p1[1]];
    const la = Math.hypot(a[0], a[1]), lb = Math.hypot(b[0], b[1]);
    const ua: [number, number] = [a[0] / la, a[1] / la], ub: [number, number] = [b[0] / lb, b[1] / lb];
    const half = Math.acos(Math.max(-1, Math.min(1, ua[0] * ub[0] + ua[1] * ub[1]))) / 2;
    const t = Math.min(r / Math.tan(half), la / 2, lb / 2);
    if (r <= 0 || t <= 1e-6) { out.push([p1[0], p1[1]]); continue; }
    const rr = t * Math.tan(half);
    const start: [number, number] = [p1[0] + ua[0] * t, p1[1] + ua[1] * t];
    const end: [number, number] = [p1[0] + ub[0] * t, p1[1] + ub[1] * t];
    const bis: [number, number] = [ua[0] + ub[0], ua[1] + ub[1]];
    const lbis = Math.hypot(bis[0], bis[1]) || 1;
    const centre: [number, number] = [p1[0] + (bis[0] / lbis) * (rr / Math.sin(half)), p1[1] + (bis[1] / lbis) * (rr / Math.sin(half))];
    const a0 = Math.atan2(start[1] - centre[1], start[0] - centre[0]);
    let a1 = Math.atan2(end[1] - centre[1], end[0] - centre[0]);
    // sweep the short way round
    let da = a1 - a0;
    while (da > Math.PI) da -= TAU;
    while (da < -Math.PI) da += TAU;
    a1 = a0 + da;
    for (let k = 0; k <= segments; k++) {
      const ang = lerp(a0, a1, k / segments);
      out.push([centre[0] + Math.cos(ang) * rr, centre[1] + Math.sin(ang) * rr]);
    }
  }
  return out;
}

/** Plate outline (counter-clockwise, x to the reader's right, y up from the bottom edge) and its size. */
export function plateOutline(kind: SignPlate['kind']): { outline: Outline; width: number; height: number } {
  switch (kind) {
    case 'curve':
    case 'doubleBend': {
      const s = SIGN.triangleSide, h = (s * Math.sqrt(3)) / 2;
      return { outline: roundCorners([[-s / 2, 0], [s / 2, 0], [0, h]], [0.045]), width: s, height: h };
    }
    case 'chevron': {
      const s = SIGN.chevronSize;
      return { outline: roundCorners([[-s / 2, 0], [s / 2, 0], [s / 2, s], [-s / 2, s]], [0.03]), width: s, height: s };
    }
    case 'advisory': {
      const w = SIGN.advisoryWidth, h = SIGN.advisoryHeight;
      return { outline: roundCorners([[-w / 2, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]], [0.03]), width: w, height: h };
    }
    case 'marker': {
      const w = SIGN.markerWidth, h = SIGN.markerHeight;
      return { outline: roundCorners([[-w / 2, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]], [0, 0, w * 0.4, w * 0.4], 6), width: w, height: h };
    }
  }
}

export interface SignOptions {
  seed: number;
  /** atlas UV of a plate key (sign-atlas.ts) */
  rect(key: string): UvRect;
}

interface Placed { plate: SignPlate; bottom: number; width: number; height: number; outline: Outline }

/** Vertical arrangement of the plates one traffic direction reads on a post: heights of their bottom edges. */
export function stackPlates(plates: readonly SignPlate[]): { placed: Placed[]; top: number } {
  const placed: Placed[] = [];
  const warning = plates.find((p) => p.kind === 'curve' || p.kind === 'doubleBend');
  const advisory = plates.find((p) => p.kind === 'advisory');
  let top = 0;
  if (warning) {
    const o = plateOutline(warning.kind);
    const bottom = advisory ? 1.58 : 1.45;
    placed.push({ plate: warning, bottom, ...o });
    top = bottom + o.height * 0.82;
    if (advisory) {
      const a = plateOutline('advisory');
      placed.push({ plate: advisory, bottom: bottom - 0.04 - a.height, ...a });
    }
  }
  for (const p of plates) {
    if (p.kind === 'chevron') {
      const o = plateOutline('chevron');
      placed.push({ plate: p, bottom: 0.78, ...o });
      top = Math.max(top, 0.78 + o.height + 0.04);
    } else if (p.kind === 'marker') {
      const o = plateOutline('marker');
      placed.push({ plate: p, bottom: 0.52, ...o });
      top = Math.max(top, 0.52 + o.height + 0.03);
    }
  }
  return { placed, top };
}

export function buildSignPost(post: SignPost, surface: RoadSurface, parts: Parts, opts: SignOptions): void {
  const f = edgeFrame(surface, post.distance, post.side, post.offset);
  const key = Math.round(post.distance * 10) * 2 + (post.side === 1 ? 1 : 0);
  const rnd = (k: number): number => hash01(key, k, 5, opts.seed);
  const wear = lerp(0.12, 0.92, rnd(1) ** 1.3);
  const base: V3 = [f.p[0], f.ground, f.p[2]];
  // out of plumb by up to a couple of degrees
  const lean = lerp(0.004, 0.034, rnd(2));
  const la = rnd(3) * TAU;
  const axis = norm3([Math.cos(la) * lean, 1, Math.sin(la) * lean]);

  const byFacing = new Map<Facing, SignPlate[]>();
  for (const p of post.plates) byFacing.set(p.facing, [...(byFacing.get(p.facing) ?? []), p]);
  let postTop = 0;
  const steel: ((b: MeshBuilder) => void)[] = [];

  for (const [facing, plates] of byFacing) {
    const { placed, top } = stackPlates(plates);
    postTop = Math.max(postTop, top);
    // the reader travels along `facing`; the plate looks back at them, turned a little toward the road
    const dx = f.along[0] * facing, dz = f.along[2] * facing;
    const n = norm3([-dx - f.out[0] * 0.07, 0, -dz - f.out[2] * 0.07]);
    const ex = cross3(UP, n);
    for (const pl of placed) {
      const rect = opts.rect(plateKey(pl.plate));
      const origin = madd3(madd3(base, axis, pl.bottom), n, SIGN.standoff);
      const at = (x: number, y: number, back = 0): V3 => [origin[0] + ex[0] * x + axis[0] * y - n[0] * back, origin[1] + axis[1] * y, origin[2] + ex[2] * x + axis[2] * y - n[2] * back];
      const centroid: [number, number] = [0, pl.plate.kind === 'curve' || pl.plate.kind === 'doubleBend' ? pl.height / 3 : pl.height / 2];
      const plateSeed = rnd(10 + facing);
      tally(parts, 'sheet', 'signs', () => {
        const b = parts.sheet;
        const uvOf = (x: number, y: number): [number, number, number, number] => {
          const lx = x / pl.width + 0.5, ly = y / pl.height;
          return [lerp(rect.u0, rect.u1, lx), lerp(rect.v0, rect.v1, ly), lx, ly];
        };
        const vtx = (x: number, y: number, rim: number): number => {
          const [u, v, lx, ly] = uvOf(x, y);
          return b.vertex(at(x, y), n, u, v, [wear, plateSeed, 1, rim], lx, ly);
        };
        // outer ring at the rim, an inner ring a little inside, and the centre
        const outer = pl.outline.map(([x, y]) => vtx(x, y, 0));
        const inner = pl.outline.map(([x, y]) => vtx(lerp(x, centroid[0], 0.16), lerp(y, centroid[1], 0.16), 1));
        const c = vtx(centroid[0], centroid[1], 1);
        const m = outer.length;
        for (let i = 0; i < m; i++) {
          const j = (i + 1) % m;
          b.quad(outer[i]!, outer[j]!, inner[j]!, inner[i]!);
          b.tri(inner[i]!, inner[j]!, c);
        }
      });
      // back of the plate, its edge, two stiffening rails and their clamps
      steel.push((b) => {
        const back: V3 = [-n[0], -n[1], -n[2]];
        const data = [lerp(0.2, 0.7, plateSeed), 0, 0, STEEL_KIND.aluminium] as const;
        const t = 0.003;
        const ring = pl.outline.map(([x, y]) => b.vertex(at(x, y, t), back, x, y, [data[0], data[1], pl.bottom + y, data[3]]));
        const c = b.vertex(at(centroid[0], centroid[1], t), back, centroid[0], centroid[1], [data[0], data[1], pl.bottom + centroid[1], data[3]]);
        const m = ring.length;
        for (let i = 0; i < m; i++) b.tri(ring[(i + 1) % m]!, ring[i]!, c);
        for (let i = 0; i < m; i++) {
          const [x0, y0] = pl.outline[i]!, [x1, y1] = pl.outline[(i + 1) % m]!;
          const en = norm3([ex[0] * (y1 - y0) - axis[0] * (x1 - x0), -axis[1] * (x1 - x0), ex[2] * (y1 - y0) - axis[2] * (x1 - x0)]);
          b.flatQuad(at(x0, y0), at(x1, y1), at(x1, y1, t), at(x0, y0, t), [[0, 0], [0.01, 0], [0.01, t], [0, t]], [data[0], 0.1, pl.bottom + y0, data[3]], en);
        }
        const triangle = pl.plate.kind === 'curve' || pl.plate.kind === 'doubleBend';
        for (const frac of triangle ? [0.16, 0.5] : pl.height > 0.45 ? [0.25, 0.75] : [0.5]) {
          const y = pl.height * frac;
          const w = (triangle ? pl.width * (1 - frac) : pl.width) * 0.84;
          // rail: between the plate's back and the post
          b.box(at(0, y, t + 0.012), ex, axis, n, [w / 2, 0.018, 0.012], [data[0], 0, pl.bottom + y, data[3]], ['+z']);
          // clamp round the post
          b.box(at(0, y, SIGN.standoff), ex, axis, n, [0.045, 0.02, 0.04], [0.5, 0.15, pl.bottom + y, STEEL_KIND.galvanised]);
        }
      });
    }
  }

  // ---- post, cap and footing
  const ex0 = norm3(cross3(axis, [f.along[0], 0, f.along[2]]));
  const ez0 = cross3(ex0, axis);
  const buried = 0.25;
  const postBase = madd3(base, axis, -buried);
  const tone = rnd(4);
  steel.push((b) => {
    b.tube(postBase, axis, ex0, ez0, postTop + buried, SIGN.postRadius, SIGN.postRadius, 8, [tone, 0.06 + rnd(5) * 0.2, -buried, STEEL_KIND.galvanised], false, 0, 2);
    b.tube(madd3(base, axis, postTop - 0.005), axis, ex0, ez0, 0.022, SIGN.postRadius + 0.004, SIGN.postRadius + 0.003, 8, [0, 0, postTop, STEEL_KIND.plastic], true);
  });
  tally(parts, 'steelNear', 'signs', () => { for (const fn of steel) fn(parts.steelNear); });
  tally(parts, 'steelFar', 'signs-far', () => { for (const fn of steel) fn(parts.steelFar); });
  if (rnd(6) < 0.55) {
    tally(parts, 'concrete', 'signs', () => {
      const r = lerp(0.13, 0.19, rnd(7));
      parts.concrete.tube([base[0], base[1] - 0.1, base[2]], UP, [1, 0, 0], [0, 0, 1], 0.1 + lerp(0.01, 0.05, rnd(8)), r, r * 0.94, 9, [rnd(9), CONCRETE_KIND.footing, -0.1, 0.4], true);
    });
  }

  // a rigid post: one slim box from the ground to the top
  const half: V3 = [0.04, postTop / 2, 0.04];
  parts.colliders.push({ center: madd3(base, axis, postTop / 2), half, quat: quatFromAxes(ex0, axis, ez0), kind: 'post' });
}
