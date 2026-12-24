/**
 * A short rock tunnel: a rough-hewn horseshoe bore following the road, and at each end a portal
 * of our own design — a dressed-stone ring of voussoirs set in a natural rock headwall that
 * leans back into the hill, with ivy and grass hanging over the crown and soil carried from the
 * hillside over its rim.
 *
 * The bore is lit: lamps hang from the crown every ten metres or so, and the light they throw is
 * worked out here and carried in the vertices — on the rock, on the walkways, and as pools on the
 * carriageway (a thin additive sheet over the road, since the road is not the kit's). Away from
 * the lamps the bore darkens with depth (the materials read an "enclosure" value). Small
 * reflectors mark the walls, and raised walkways fill the strips between carriageway and rock.
 *
 * Buckets: both rock buckets (bore, headwalls), `ashlar` (portal rings), `concrete` (walkways),
 * `sheet` (reflectors), both steel buckets (lamps), `glow` (light on the road), `gravel` and
 * `foliage` (soil and growth over the portals); box colliders along the walls and beside the
 * portals, and ramps up the walkways. The world's terrain must stand clear above the bore
 * between `from` and `to`.
 */
import { hash01, lerp, madd3, noise2, noise3, norm3, ridged2, smoothstep, sub3, type V3 } from '../math';
import { quatFromAxes } from '../mesh-builder';
import type { RoadSurface } from '../road-profile';
import type { UvRect } from '../sign-atlas';
import type { Facing, Side, TunnelSpec } from '../types';
import { CONCRETE_KIND, GRAVEL_KIND, MASONRY_KIND, ROCK_KIND, STEEL_KIND } from '../materials/kinds';
import { emitGrassTuft, emitHanging, emitIvy } from './foliage';
import { UP } from './frames';
import { tally, type Parts } from './parts';
import { upstandColliders } from './ramps';

export const TUNNEL = {
  /** paved edge → foot of the rock wall */
  walkway: 0.9,
  /** height of the walkway above the paved edge */
  walkwayHeight: 0.16,
  wallHeight: 2.4,
  /** rise of the roof above the top of the walls (4.5 m of headroom at the paved edge) */
  rise: 3.4,
  /** width of the portal's stone ring */
  ring: 0.62,
  /** how far the ring stands out of the headwall */
  proud: 0.22,
  /** points round the bore profile */
  profile: 26,
  /** metres between lamps, and from a portal to the first */
  lampSpacing: 14,
  lampInset: 6,
  /** how far below the crown a lamp hangs */
  lampDrop: 0.42,
  /** metres over which daylight is lost going in (see `tunnelEnclosure`) */
  dusk: 16,
} as const;

/** 0 in the open … 1 deep in the bore, `x` metres from a portal of a tunnel `length` metres long. */
export const boreEnclosure = (x: number, length: number): number => smoothstep(0.5, TUNNEL.dusk, Math.min(x, length - x));

/** The bore's cross-section: (lateral, height) points from the right foot over the roof to the left foot, with outward normals. */
export function boreProfile(halfWidth: number, n: number = TUNNEL.profile): { lat: number; y: number; nx: number; ny: number; s: number }[] {
  const W = halfWidth + TUNNEL.walkway;
  const pts: { lat: number; y: number; nx: number; ny: number; s: number }[] = [];
  const wallSteps = 3, arch = n - 2 * wallSteps;
  for (let i = 0; i < wallSteps; i++) pts.push({ lat: W, y: (i / wallSteps) * TUNNEL.wallHeight, nx: 1, ny: 0, s: 0 });
  for (let i = 0; i <= arch; i++) {
    const th = (i / arch) * Math.PI;
    const nx = Math.cos(th) / W, ny = Math.sin(th) / TUNNEL.rise;
    const l = Math.hypot(nx, ny) || 1;
    pts.push({ lat: W * Math.cos(th), y: TUNNEL.wallHeight + TUNNEL.rise * Math.sin(th), nx: nx / l, ny: ny / l, s: 0 });
  }
  for (let i = wallSteps - 1; i >= 0; i--) pts.push({ lat: -W, y: (i / wallSteps) * TUNNEL.wallHeight, nx: -1, ny: 0, s: 0 });
  for (let i = 1; i < pts.length; i++) pts[i]!.s = pts[i - 1]!.s + Math.hypot(pts[i]!.lat - pts[i - 1]!.lat, pts[i]!.y - pts[i - 1]!.y);
  return pts;
}

/** Where the lamps hang: metres from the tunnel's start and lateral offset from the centre line. */
export function lampStations(length: number): { x: number; lat: number }[] {
  const out: { x: number; lat: number }[] = [];
  const usable = length - 2 * TUNNEL.lampInset;
  if (usable < 0) return out;
  const n = Math.max(1, Math.round(usable / TUNNEL.lampSpacing) + 1);
  for (let i = 0; i < n; i++) out.push({ x: n === 1 ? length / 2 : TUNNEL.lampInset + (usable * i) / (n - 1), lat: i % 2 === 0 ? 0.75 : -0.75 });
  return out;
}

export interface TunnelOptions {
  seed: number;
  rect(key: string): UvRect;
  nearSide(facing: Facing): Side;
  /** ivy over the portals, 0..1 */
  growth: number;
  /** ground cover above the road to assume without a ground sampler, metres */
  cover: number;
}

export interface TunnelResult {
  length: number;
  crown: number;
  /** world positions of the lamps */
  lamps: V3[];
}

/** Light the lamps throw on a surface point with (inward) normal `n`: a pool under each, falling off with distance. */
function lampLight(lamps: readonly V3[], p: Readonly<V3>, n: Readonly<V3>): number {
  let e = 0;
  for (const l of lamps) {
    const dx = l[0] - p[0], dy = l[1] - p[1], dz = l[2] - p[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > 450) continue;
    const d = Math.sqrt(d2) || 1;
    const facing = Math.max(0, (n[0] * dx + n[1] * dy + n[2] * dz) / d);
    // most of a lamp's light goes straight down: pools on the road, a wash on the walls
    const down = Math.max(0, dy / d);
    e += (30.5 * facing * (0.15 + 0.85 * down * down * down)) / (d2 + 1.5);
  }
  return Math.min(1, e);
}

export function buildTunnel(spec: TunnelSpec, surface: RoadSurface, parts: Parts, opts: TunnelOptions): TunnelResult {
  const L = spec.to - spec.from;
  const hw = surface.sample(spec.from).halfWidth;
  const prof = boreProfile(hw);
  const K = prof.length;
  const seed = Math.floor(hash01(Math.round(spec.from), 3, 81, opts.seed) * 1e6);
  const W = hw + TUNNEL.walkway;

  /** A cross-section frame: the bore keeps the road's crossfall, so a banked road does not float above a level walkway. */
  interface Frame { o: V3; along: V3; right: V3; base: number; tilt: number }
  const frame = (x: number): Frame => {
    const s = surface.sample(spec.from + x);
    const th = Math.hypot(s.tangent.x, s.tangent.z) || 1, rh = Math.hypot(s.right.x, s.right.z) || 1;
    const eR = surface.edgeHeight(s, 1), eL = surface.edgeHeight(s, -1);
    return { o: [s.position.x, 0, s.position.z], along: [s.tangent.x / th, 0, s.tangent.z / th], right: [s.right.x / rh, 0, s.right.z / rh], base: (eR + eL) / 2, tilt: (eR - eL) / (2 * s.halfWidth) };
  };
  const pt = (f: Frame, lat: number, y: number, shift = 0): V3 => [f.o[0] + f.right[0] * lat + f.along[0] * shift, f.base + f.tilt * lat + y, f.o[2] + f.right[2] * lat + f.along[2] * shift];

  // ---- lamps
  const lamps: V3[] = lampStations(L).map((s) => pt(frame(s.x), s.lat, TUNNEL.wallHeight + TUNNEL.rise - TUNNEL.lampDrop));
  const fixture = (bucket: 'steelNear' | 'steelFar', withBracket: boolean): void => {
    tally(parts, bucket, bucket === 'steelNear' ? 'tunnel' : 'tunnel-far', () => {
      const b = parts[bucket];
      lampStations(L).forEach((s, i) => {
        const f = frame(s.x);
        const c = lamps[i]!;
        const body = [0.4, 0.045, 0.11] as const;
        // the housing, its lit lens underneath, and the bracket up to the rock
        b.box([c[0], c[1] + 0.06, c[2]], f.along, UP, f.right, [body[0], body[1], body[2]], [0.25, 0.3, 5, STEEL_KIND.plastic], ['-y']);
        b.flatQuad(
          madd3(madd3(c, f.along, -body[0] * 0.92), f.right, -body[2] * 0.85), madd3(madd3(c, f.along, body[0] * 0.92), f.right, -body[2] * 0.85),
          madd3(madd3(c, f.along, body[0] * 0.92), f.right, body[2] * 0.85), madd3(madd3(c, f.along, -body[0] * 0.92), f.right, body[2] * 0.85),
          [[0, 0], [0.8, 0], [0.8, 0.2], [0, 0.2]], [0.5, 0, 5, STEEL_KIND.lamp], [0, -1, 0],
        );
        if (withBracket) {
          for (const a of [-0.26, 0.26]) b.box(madd3([c[0], c[1] + 0.3, c[2]], f.along, a), f.along, UP, f.right, [0.012, 0.22, 0.012], [0.4, 0.35, 5, STEEL_KIND.galvanised], ['-y', '+y']);
        }
      });
    });
  };
  fixture('steelNear', true);
  fixture('steelFar', false);

  // ---- the bore
  const nSt = Math.max(2, Math.round(L / 2));
  const dx = L / nSt;
  for (const [bucket, stride, kStride, kind] of [['rockNear', 1, 1, 'tunnel'], ['rockFar', 2, 2, 'tunnel-far']] as const) {
    tally(parts, bucket, kind, () => {
      const mb = parts[bucket];
      const first = mb.vertexCount, firstI = mb.indexCount;
      const xsList: number[] = [];
      for (let i = 0; i <= nSt; i += stride) xsList.push(i);
      if (xsList[xsList.length - 1] !== nSt) xsList.push(nSt);
      const ks: number[] = [];
      for (let k = 0; k < K; k += kStride) ks.push(k);
      if (ks[ks.length - 1] !== K - 1) ks.push(K - 1);
      for (const i of xsList) {
        const x = i * dx;
        const f = frame(x);
        const depth = Math.min(x, L - x);
        const enclosure = boreEnclosure(x, L);
        for (const k of ks) {
          const p = prof[k]!;
          // rough-hewn: the rock stands in and out of the design line, never into the walkway
          const rough = (noise3(x / 2.7, p.s / 2.1, 0.3, seed) - 0.4) * 0.5 + (ridged2(x / 0.9, p.s / 0.8, seed + 5) - 0.5) * 0.16;
          const d = Math.max(-0.04, rough) * smoothstep(0, 0.5, depth) * (p.y < 0.05 ? 0.3 : 1);
          const pos = pt(f, p.lat + p.nx * d, p.y + p.ny * d - (k === 0 || k === K - 1 ? 0.25 : 0));
          const n: V3 = [-(f.right[0] * p.nx), -p.ny, -(f.right[2] * p.nx)];
          const seep = smoothstep(0.62, 0.8, noise2(x / 5.3, p.s / 3.7, seed + 9));
          mb.vertex(pos, n, x, p.s, [lampLight(lamps, pos, n), p.y, enclosure, ROCK_KIND.tunnel], noise2(x / 3.1, p.s / 1.9, seed + 7), seep);
        }
      }
      // profile runs right foot → roof → left foot; rows advance along the road: faces look inward
      mb.grid(first, xsList.length, ks.length, false);
      mb.smoothNormals(first, firstI);
    });
  }

  // ---- walkways between the carriageway and the rock, darkening with depth like the bore
  const walkInner = hw + 0.05, walkOuter = W + 0.3, walkH = TUNNEL.walkwayHeight;
  tally(parts, 'concrete', 'tunnel', () => {
    const mb = parts.concrete;
    const steps = Math.max(2, Math.round(L / 2.5));
    for (const sgn of [1, -1] as const) {
      for (let i = 0; i < steps; i++) {
        const x0 = (i / steps) * L, x1 = ((i + 1) / steps) * L;
        const f0 = frame(x0), f1 = frame(x1);
        const inner = walkInner * sgn, outer = walkOuter * sgn;
        const d = (x: number, y: number): [number, number, number, number] => [0.45, CONCRETE_KIND.enclosed, y, boreEnclosure(x, L)];
        const toRoad: V3 = [-f0.right[0] * sgn, 0, -f0.right[2] * sgn];
        const quad = (p: [V3, V3, V3, V3], uvs: [number, number][], ys: [number, number, number, number], xs: [number, number, number, number], n: Readonly<V3>): void => {
          const ids = p.map((q, k) => mb.vertex(q, n, uvs[k]![0], uvs[k]![1], d(xs[k]!, ys[k]!), lampLight(lamps, q, n), 0));
          mb.quadFacing(ids[0]!, ids[1]!, ids[2]!, ids[3]!);
        };
        quad([pt(f0, inner, -0.05), pt(f1, inner, -0.05), pt(f1, inner, walkH), pt(f0, inner, walkH)], [[0, x0], [0, x1], [0.25, x1], [0.25, x0]], [0.05, 0.05, walkH, walkH], [x0, x1, x1, x0], toRoad);
        quad([pt(f0, inner, walkH), pt(f1, inner, walkH), pt(f1, outer, walkH), pt(f0, outer, walkH)], [[0.25, x0], [0.25, x1], [1, x1], [1, x0]], [walkH, walkH, walkH, walkH], [x0, x1, x1, x0], UP);
      }
    }
  });

  // ---- the lamps' light on the carriageway: a thin sheet over the road, brightest under each lamp
  tally(parts, 'glow', 'tunnel', () => {
    const mb = parts.glow;
    const along = Math.max(2, Math.round(L / 1.25)), across = 6;
    const first = mb.vertexCount;
    for (let i = 0; i <= along; i++) {
      const x = (i / along) * L;
      const s = surface.sample(spec.from + x);
      const up: V3 = [s.up.x, s.up.y, s.up.z];
      for (let c = 0; c <= across; c++) {
        const lat = lerp(-(hw - 0.02), hw - 0.02, c / across);
        const q = surface.pointOn(s, lat);
        const p: V3 = [q.x + up[0] * 0.012, q.y + up[1] * 0.012, q.z + up[2] * 0.012];
        // (in the daylight of the first metres a lamp adds nothing to see, and the sheet must not end in a line)
        mb.vertex(p, up, c / across, x, [lampLight(lamps, p, up) * smoothstep(0.5, 5, Math.min(x, L - x)), 0, 0, 0]);
      }
    }
    // rows advance along the road, columns to the right: right × along points up
    mb.grid(first, along + 1, across + 1, false);
  });

  // ---- wall reflectors, so the bore reads in the dark
  tally(parts, 'sheet', 'tunnel', () => {
    for (let x = 6; x < L - 4; x += 12) {
      const f = frame(x);
      for (const sgn of [1, -1] as const) {
        for (const facing of [1, -1] as const) {
          const r = opts.rect(opts.nearSide(facing) === sgn ? 'reflRed' : 'reflWhite');
          const n = norm3([-f.along[0] * facing - f.right[0] * sgn * 0.6, 0, -f.along[2] * facing - f.right[2] * sgn * 0.6]);
          const ex: V3 = [n[2], 0, -n[0]];
          const c = pt(f, (W - 0.09) * sgn, 0.95, facing * 0.05);
          const w = 0.07, h = 0.05;
          const q = (a: number, b: number): V3 => [c[0] + ex[0] * a, c[1] + b, c[2] + ex[2] * a];
          const i0 = parts.sheet.vertex(q(-w, -h), n, r.u0, r.v0, [0.5, 0.3, 1, 1], 0, 0.5);
          const i1 = parts.sheet.vertex(q(w, -h), n, r.u1, r.v0, [0.5, 0.3, 1, 1], 1, 0.5);
          const i2 = parts.sheet.vertex(q(w, h), n, r.u1, r.v1, [0.5, 0.3, 1, 1], 1, 1);
          const i3 = parts.sheet.vertex(q(-w, h), n, r.u0, r.v1, [0.5, 0.3, 1, 1], 0, 1);
          parts.sheet.quadFacing(i0, i1, i2, i3);
        }
      }
    }
  });

  // ---- portals
  let crown = 0;
  for (const end of [0, 1] as const) {
    const x = end === 0 ? 0 : L;
    // the portal looks out of the hill: back along the road at the start, onward at the end
    const dir = end === 0 ? -1 : 1;
    const f = frame(x);
    const outA: V3 = [f.along[0] * dir, 0, f.along[2] * dir];
    const groundAbove = (lat: number, back: number): number => {
      if (!surface.ground) return opts.cover;
      const p = pt(f, lat, 0, -dir * back);
      return surface.ground(p[0], p[2]) - (f.base + f.tilt * lat);
    };

    /** the lowest ground just outside the portal and under the headwall's lean, above the road's edge plane */
    const groundBefore = (lat: number): number => {
      if (!surface.ground) return 0;
      let low = 0;
      for (const ahead of [0.1, 1.2]) {
        const p = pt(f, lat, 0, dir * ahead);
        low = Math.min(low, surface.ground(p[0], p[2]) - (f.base + f.tilt * lat));
      }
      return Math.max(low, -12);
    };

    // the stone ring: face, outer edge, and the reveal running into the bore
    tally(parts, 'ashlar', 'tunnel', () => {
      const mb = parts.ashlar;
      const tone = 0.5 + 0.3 * hash01(end, 1, 83, seed);
      for (let k = 0; k + 1 < K; k++) {
        const a = prof[k]!, b = prof[k + 1]!;
        const A0 = pt(f, a.lat, a.y, dir * TUNNEL.proud), B0 = pt(f, b.lat, b.y, dir * TUNNEL.proud);
        const A1 = pt(f, a.lat + a.nx * TUNNEL.ring, a.y + a.ny * TUNNEL.ring, dir * TUNNEL.proud), B1 = pt(f, b.lat + b.nx * TUNNEL.ring, b.y + b.ny * TUNNEL.ring, dir * TUNNEL.proud);
        mb.face([A0, B0, B1, A1], [[a.s, 0], [b.s, 0], [b.s, TUNNEL.ring], [a.s, TUNNEL.ring]], [tone, 5 - a.y, a.y < 0.8 ? 0.6 : 0.12, MASONRY_KIND.ring], outA);
        // outer edge, back to the rock
        const A2 = pt(f, a.lat + a.nx * TUNNEL.ring, a.y + a.ny * TUNNEL.ring, -dir * 0.25), B2 = pt(f, b.lat + b.nx * TUNNEL.ring, b.y + b.ny * TUNNEL.ring, -dir * 0.25);
        const on: V3 = [f.right[0] * (a.nx + b.nx), a.ny + b.ny, f.right[2] * (a.nx + b.nx)];
        mb.face([A1, B1, B2, A2], [[a.s, 0], [b.s, 0], [b.s, 0.4], [a.s, 0.4]], [tone * 0.8, 3, 0.3, MASONRY_KIND.dressed], on);
        // reveal: the ring's inner face, a metre into the bore
        const A3 = pt(f, a.lat, a.y, -dir * 1.1), B3 = pt(f, b.lat, b.y, -dir * 1.1);
        mb.face([A0, B0, B3, A3], [[a.s, 0], [b.s, 0], [b.s, 1.3], [a.s, 1.3]], [tone * 0.75, 4, 0.2, MASONRY_KIND.dressed], [-on[0], -on[1], -on[2]]);
      }
    });

    // the headwall: natural rock fanning out from the ring and leaning back into the hill
    const reach = [0, 0.45, 1.1, 2.1, 3.5, 5.4, 8];
    const J = reach.length;
    /** the fan's vertices, kept for the soil and the growth along its rim */
    const fan: V3[][] = [];
    const fanPoint = (k: number, j: number): V3 => {
      const p = prof[k]!;
      const t = reach[j]!;
      let lat = p.lat + p.nx * (TUNNEL.ring + t), y = p.y + p.ny * (TUNNEL.ring + t);
      // spread the foot of the fan along the ground rather than under it
      // (and down to it where the bank falls away beside the road: the lake showed through the gap under the rock)
      if (y < 0.1) { lat += Math.sign(p.lat) * t * 0.25; y = Math.min(-0.3, groundBefore(lat) - 0.5); }
      const top = groundAbove(lat, 3 + t * 0.5);
      const hillTop = Math.max(top, 2.5);
      y = Math.min(y, hillTop + 0.4);
      const u = j / (J - 1);
      // lean back with height and dive into the hill at the rim
      const back = Math.max(0, y) * 0.16 + u * u * 2.6 + (j === J - 1 ? 1.2 : 0);
      const bump = j === 0 ? 0 : (noise3(lat / 2.3, y / 1.9, end * 7.7, seed + 21) - 0.45) * 0.9 * smoothstep(0, 0.3, u) + (ridged2(lat / 0.9, y / 0.8, seed + 23) - 0.5) * 0.22;
      crown = Math.max(crown, y);
      return [lat, y, back - bump];
    };
    for (let k = 0; k < K; k++) {
      const row: V3[] = [];
      for (let j = 0; j < J; j++) row.push(fanPoint(k, j));
      fan.push(row);
    }
    for (const [bucket, kStride, kind] of [['rockNear', 1, 'tunnel'], ['rockFar', 2, 'tunnel-far']] as const) {
      tally(parts, bucket, kind, () => {
        const mb = parts[bucket];
        const first = mb.vertexCount, firstI = mb.indexCount;
        const ks: number[] = [];
        for (let k = 0; k < K; k += kStride) ks.push(k);
        if (ks[ks.length - 1] !== K - 1) ks.push(K - 1);
        for (const k of ks) {
          const p = prof[k]!;
          for (let j = 0; j < J; j++) {
            const [lat, y, back] = fan[k]![j]!;
            const u = j / (J - 1);
            const pos = pt(f, lat, y, -dir * back - dir * 0.02);
            // a pattern of joints across the headwall, as far from a crack as the noise says
            const seam = 0.5 * (1 - smoothstep(0.55, 0.8, ridged2(lat / 1.7, y / 0.9, seed + 25)));
            mb.vertex(pos, outA, lat + end * 31.7, y + back, [seam, Math.max(0, y), smoothstep(0.55, 1, u), ROCK_KIND.face], noise2(lat / 3.3, y / 1.1, seed + 27), smoothstep(0.6, 0.85, noise2(lat / 4.1, 0.5, seed + 29)) * (p.ny > 0.3 ? 1 : 0.2));
          }
        }
        // rows go round the profile (right foot → roof → left foot), columns outward: flip so faces look out of the hill
        mb.grid(first, ks.length, J, dir === 1);
        mb.smoothNormals(first, firstI);
      });
    }

    // soil carried from the hill over the rim of the headwall: no line where rock meets ground
    if (surface.ground) {
      const ground = surface.ground;
      tally(parts, 'gravel', 'browSoil', () => {
        const mb = parts.gravel;
        let first = mb.vertexCount;
        const across = [0.08, 0.4, 0.75, 1];
        let rowsMade = 0, last = NaN;
        // rows run round the rim (right → left), columns back into the hill: that faces down at the far portal
        const close = (): void => {
          if (rowsMade > 1) mb.grid(first, rowsMade, across.length, dir === 1);
          first = mb.vertexCount;
          rowsMade = 0;
        };
        for (let k = 2; k < K - 2; k++) {
          const [lat, , back] = fan[k]![J - 2]!;
          const fade = smoothstep(0, 0.35, Math.min(k - 2, K - 3 - k) / (K / 2));
          // where the hill steps down beside the bore the strip ends: carried on, it stood there as a post of earth
          const foot = pt(f, lat, 0, -dir * (back + 0.6));
          const h = ground(foot[0], foot[2]);
          if (Math.abs(h - last) > 2) close();
          last = h;
          for (let c = 0; c < across.length; c++) {
            const q = pt(f, lat, 0, -dir * (back - 0.7 + across[c]! * 2.6));
            mb.vertex([q[0], ground(q[0], q[2]) + 0.04, q[2]], UP, q[0], q[2], [across[c]!, fade * 2, 1, GRAVEL_KIND.soil]);
          }
          rowsMade++;
        }
        close();
      });
    }

    // growth: ivy over the crown and down the haunches, grass and dead stems along the rim
    if (opts.growth > 0) {
      tally(parts, 'foliage', 'ivy', () => {
        for (let k = 3; k < K - 3; k++) {
          if (hash01(k, end, 85, seed) > opts.growth * 0.45) continue;
          const p = prof[k]!;
          const anchor = pt(f, p.lat + p.nx * (TUNNEL.ring + 0.25), p.y + p.ny * (TUNNEL.ring + 0.25), dir * 0.1);
          const hgt = lerp(1.0, 2.2, hash01(k, end + 2, 85, seed));
          emitIvy(parts.foliage, anchor, outA, [0, -1, 0], hgt * 0.7, hgt, hash01(k, end + 4, 85, seed), true, 0.12);
        }
      });
      tally(parts, 'foliage', 'tufts', () => {
        for (let k = 1; k < K - 1; k++) {
          for (let i = 0; i < 3; i++) {
            const h = (q: number): number => hash01(k * 7 + i, end + q, 87, seed);
            if (h(1) > opts.growth * 0.8) continue;
            const a = fan[k]![J - 2]!, b = fan[Math.min(K - 1, k + 1)]![J - 2]!;
            const u = h(2);
            const lat = lerp(a[0], b[0], u), back = lerp(a[2], b[2], u) - 0.3 + h(3) * 1.4;
            const q = pt(f, lat, lerp(a[1], b[1], u), -dir * back);
            const y = surface.ground ? Math.max(surface.ground(q[0], q[2]), q[1] - 0.4) : q[1];
            if (h(4) < 0.22) emitHanging(parts.foliage, [q[0], y, q[2]], outA, lerp(0.5, 1.1, h(5)), lerp(0.35, 0.8, h(6)), h(7));
            else emitGrassTuft(parts.foliage, [q[0], y - 0.03, q[2]], lerp(0.3, 0.75, h(5)), lerp(0.2, 1, h(6)), h(7));
          }
        }
      });
    }

    // rock either side of the opening stops a car
    for (const sgn of [1, -1] as const) {
      const c = pt(f, (W + TUNNEL.ring + 4) * sgn, 3, -dir * 0.9);
      parts.colliders.push({ center: c, half: [4, 3.2, 0.9], quat: quatFromAxes([f.right[0], 0, f.right[2]], UP, [-f.right[2], 0, f.right[0]]), kind: 'tunnel', alone: true });
    }
  }

  // ---- colliders along the walls, and ramps up the walkways
  const cSeg = Math.max(1, Math.round(L / 4));
  for (let i = 0; i < cSeg; i++) {
    const x0 = (i / cSeg) * L, x1 = ((i + 1) / cSeg) * L;
    const f0 = frame(x0), f1 = frame(x1), fm = frame((x0 + x1) / 2);
    for (const sgn of [1, -1] as const) {
      const a = pt(f0, (W + 0.5) * sgn, 1.6), b = pt(f1, (W + 0.5) * sgn, 1.6);
      const ex = norm3(sub3(b, a));
      const o: V3 = [fm.right[0], 0, fm.right[2]];
      const dt = o[0] * ex[0] + o[2] * ex[2];
      const ez = norm3([o[0] - ex[0] * dt, -ex[1] * dt, o[2] - ex[2] * dt]);
      const ey: V3 = [ez[1] * ex[2] - ez[2] * ex[1], ez[2] * ex[0] - ez[0] * ex[2], ez[0] * ex[1] - ez[1] * ex[0]];
      parts.colliders.push({ center: madd3(a, sub3(b, a), 0.5), half: [Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 2 + 0.05, 1.7, 0.5], quat: quatFromAxes(ex, ey, ez), kind: 'tunnel' });
      const out: V3 = [fm.right[0] * sgn, 0, fm.right[2] * sgn];
      parts.colliders.push(...upstandColliders(pt(f0, walkInner * sgn, 0), pt(f1, walkInner * sgn, 0), out, walkH, 'kerb', walkOuter - walkInner));
    }
  }
  return { length: L, crown, lamps };
}
