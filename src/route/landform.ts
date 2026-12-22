/**
 * The natural landform of a mountain lake, as an analytic height function (pure maths, no
 * three.js): a lake basin with a shaped shoreline (bays, headlands, an inlet), a bank and a
 * shelf, slopes that climb away from the water at a rate that changes round the lake, rocky
 * spurs that run down to it, a valley, flattened ledges, and beyond the first slopes ridged
 * mountains with named peaks high enough to carry snow.
 *
 * The lake is described in elliptical polar coordinates about its centre: a point is
 * (rho, theta) with x = cx + rho·a·cos(theta), z = cz + rho·b·sin(theta); theta = 0 is east (+X),
 * 90° south (+Z), 180° west, 270° north, so theta grows clockwise seen from above. The shoreline
 * is rho = R(theta), and `s` is the radial distance outside it in metres (negative in the water).
 *
 * This is the ground before the road is built: src/route/ground.ts cuts and fills the road bed
 * into it.
 */
import { fbm, noise2, ridged } from './noise';

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

export interface ShoreHarmonic {
  /** lobes round the lake */
  k: number;
  /** amplitude as a share of the mean radius */
  amp: number;
  phaseDeg: number;
}

/** A local bulge of the shoreline: positive pushes the water outward (a bay, an inlet), negative the land inward (a headland). */
export interface ShoreFeature {
  thetaDeg: number;
  amp: number;
  sigmaDeg: number;
}

/** How the land rises from the water at one bearing; values are interpolated round the lake. */
export interface ShoreProfile {
  thetaDeg: number;
  /** width of the gently rising shelf behind the bank, metres */
  shelfWidth: number;
  /** height of the back of the shelf above the lake, metres */
  shelfHeight: number;
  /** slope of the hillside where it leaves the shelf, rise per metre */
  gradient: number;
  /** height the first slope levels off at, metres */
  rise: number;
}

/** A rib of rock running down the hillside toward the water. */
export interface Spur {
  thetaDeg: number;
  sigmaDeg: number;
  height: number;
  /** radial distance outside the shore where it starts and where it is at full height, metres */
  from: number;
  full: number;
}

/** A ledge: the ground is drawn toward `y` inside `radius`, fully within `inner` of it. */
export interface Pad {
  x: number;
  z: number;
  y: number;
  radius: number;
  /** share of the radius that is flat (default 0.45) */
  inner?: number;
  /** rise of the ledge per metre along +x and +z (default level): a lay-by follows its road's grade */
  tilt?: readonly [number, number];
}

/** A valley running away from the lake along a bearing, from a point on its shore. */
export interface Valley {
  /** where its mouth meets the lake */
  thetaDeg: number;
  /** half width of the floor at the mouth and how fast it widens, metres and metres per metre */
  width: number;
  widen: number;
  /** floor height at the mouth and its rise per metre going up the valley */
  floor: number;
  grade: number;
  /** how far up the valley the carving reaches, metres */
  length: number;
}

/**
 * A piece of ground laid into the landform: the scanned village's own ground (under the houses, a
 * little below their lowest surface; round the edges where the scan simply stops, a slope up to
 * bury the cut). Heights on a grid in the insert's own frame, as written by scripts/route.
 */
export interface GroundInsert {
  /** world x, z of the frame's origin, and the world height of its y = 0 */
  x: number;
  z: number;
  y: number;
  /** turn of the frame about +Y, degrees (as three.js: +x turns toward -z) */
  rotationDeg: number;
  /**
   * Cell centres at x0 + (i + ½)·cell along the frame's +x and y0 + (j + ½)·cell along its -z
   * (row j); heights in decimetres (int16, base64) and how much each cell has its say (0..255,
   * base64): 255 under the village itself, falling to 0 round it.
   */
  grid: { x0: number; y0: number; cell: number; nx: number; ny: number; heightDm: string; weight: string };
}

export interface Peak {
  x: number;
  z: number;
  /** summit height above the lake, metres */
  height: number;
  /** radius of the massif at its foot, metres */
  radius: number;
  /** 1 = a cone, larger = a sharper horn */
  sharpness: number;
}

export interface LandformSpec {
  seed: number;
  lake: {
    cx: number;
    cz: number;
    /** semi-axes along X and Z, metres */
    a: number;
    b: number;
    /** water level, world Y */
    level: number;
    harmonics: readonly ShoreHarmonic[];
    features: readonly ShoreFeature[];
  };
  /** bank at the water's edge: height and width, metres */
  bank: { height: number; width: number };
  shore: readonly ShoreProfile[];
  spurs: readonly Spur[];
  pads: readonly Pad[];
  /** ground laid in last of all (the village): optional */
  inserts?: readonly GroundInsert[];
  valleys: readonly Valley[];
  peaks: readonly Peak[];
  mountains: {
    /** radial distance at which the mountains begin and where they are at full strength, metres */
    from: number;
    full: number;
    /** height of the ridged relief, metres, and its wavelength */
    amplitude: number;
    scale: number;
    /** general rise of the country away from the lake, metres per metre, and its cap */
    climb: number;
    climbMax: number;
  };
  /**
   * Ribs and gullies running down the slopes: their spacing round the lake and their length down
   * the slope (metres), and their depth as a share of the slope's height above its foot, capped.
   */
  gullies: { spacing: number; length: number; depth: number; maxDepth: number };
  /** small undulation of the ground everywhere: amplitude in metres at two wavelengths */
  roughness: { coarse: number; coarseScale: number; fine: number; fineScale: number };
}

export interface PolarPoint {
  rho: number;
  /** radians, 0 = east, clockwise seen from above */
  theta: number;
  /** radial distance outside the shoreline, metres (negative in the lake) */
  s: number;
  /** metres per unit rho along this bearing */
  metric: number;
}

const smooth01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};
const smoother01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * c * (c * (c * 6 - 15) + 10);
};
/** Shortest signed angle from b to a, radians. */
const angleDiff = (a: number, b: number): number => {
  let d = (a - b) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d < -Math.PI) d += TAU;
  return d;
};
/** A smooth version of max(0, x): 0 well below −k, x well above k. */
const softPlus = (x: number, k: number): number => (x <= -k ? 0 : x >= k ? x : ((x + k) * (x + k)) / (4 * k));

interface ProfileValues { shelfWidth: number; shelfHeight: number; gradient: number; rise: number }

function base64Bytes(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** An insert, decoded: heights already weighted, so a bilinear read blends cleanly at its edges. */
interface InsertField {
  x: number; z: number; y: number; cos: number; sin: number;
  x0: number; y0: number; cell: number; nx: number; ny: number;
  /** height × weight (metres), weight (0..1), and 1 where the cell is under the village itself */
  hw: Float32Array; w: Float32Array; core: Float32Array;
  /** bounding radius of the grid round the origin, metres */
  radius: number;
}

function decodeInsert(s: GroundInsert): InsertField {
  const { nx, ny } = s.grid;
  const hb = base64Bytes(s.grid.heightDm), wb = base64Bytes(s.grid.weight);
  if (hb.length !== nx * ny * 2 || wb.length !== nx * ny) throw new Error('landform: a ground insert does not match its grid');
  const heights = new Int16Array(hb.buffer, hb.byteOffset, nx * ny);
  const hw = new Float32Array(nx * ny), w = new Float32Array(nx * ny), core = new Float32Array(nx * ny);
  for (let i = 0; i < nx * ny; i++) {
    w[i] = wb[i]! / 255;
    hw[i] = (heights[i]! / 10) * w[i]!;
    core[i] = wb[i] === 255 ? 1 : 0;
  }
  const r = s.rotationDeg * DEG;
  const corners = [[s.grid.x0, s.grid.y0], [s.grid.x0 + nx * s.grid.cell, s.grid.y0 + ny * s.grid.cell], [s.grid.x0, s.grid.y0 + ny * s.grid.cell], [s.grid.x0 + nx * s.grid.cell, s.grid.y0]];
  return {
    x: s.x, z: s.z, y: s.y, cos: Math.cos(r), sin: Math.sin(r), x0: s.grid.x0, y0: s.grid.y0, cell: s.grid.cell, nx, ny, hw, w, core,
    radius: Math.max(...corners.map(([a, b]) => Math.hypot(a!, b!))),
  };
}

export class Landform {
  readonly spec: LandformSpec;
  readonly level: number;
  private readonly profile: ShoreProfile[];
  private readonly valleyFrames: { x: number; z: number; dx: number; dz: number; v: Valley }[];
  private readonly inserts: InsertField[];

  constructor(spec: LandformSpec) {
    this.spec = spec;
    this.level = spec.lake.level;
    this.inserts = (spec.inserts ?? []).map(decodeInsert);
    if (spec.shore.length < 2) throw new Error('landform: at least two shore profiles are needed');
    this.profile = [...spec.shore].map((p) => ({ ...p, thetaDeg: ((p.thetaDeg % 360) + 360) % 360 })).sort((p, q) => p.thetaDeg - q.thetaDeg);
    this.valleyFrames = spec.valleys.map((v) => {
      const th = v.thetaDeg * DEG;
      const [x, z] = this.pointAt(th, 0);
      // the outward direction of the shore at the mouth
      const ox = spec.lake.a * Math.cos(th), oz = spec.lake.b * Math.sin(th);
      const l = Math.hypot(ox, oz) || 1;
      return { x, z, dx: ox / l, dz: oz / l, v };
    });
  }

  /** Shoreline radius (in units of the semi-axes) at a bearing. */
  shoreRadius(theta: number): number {
    const { harmonics, features } = this.spec.lake;
    let r = 1;
    for (const h of harmonics) r += h.amp * Math.cos(h.k * (theta - h.phaseDeg * DEG));
    for (const f of features) {
      const d = angleDiff(theta, f.thetaDeg * DEG) / (f.sigmaDeg * DEG);
      if (d > -4 && d < 4) r += f.amp * Math.exp(-d * d);
    }
    return r;
  }

  /** The shoreline without its local features: the smooth oval the road is laid out against. */
  baseRadius(theta: number): number {
    let r = 1;
    for (const h of this.spec.lake.harmonics) r += h.amp * Math.cos(h.k * (theta - h.phaseDeg * DEG));
    return r;
  }

  /** Metres per unit rho along a bearing. */
  metric(theta: number): number {
    return Math.hypot(this.spec.lake.a * Math.cos(theta), this.spec.lake.b * Math.sin(theta));
  }

  polar(x: number, z: number, out: PolarPoint = { rho: 0, theta: 0, s: 0, metric: 1 }): PolarPoint {
    const { cx, cz, a, b } = this.spec.lake;
    const u = (x - cx) / a, v = (z - cz) / b;
    const rho = Math.hypot(u, v);
    const theta = Math.atan2(v, u);
    const metric = rho > 1e-9 ? Math.hypot((a * u) / rho, (b * v) / rho) : a;
    out.rho = rho;
    out.theta = theta;
    out.metric = metric;
    out.s = (rho - this.shoreRadius(theta)) * metric;
    return out;
  }

  /** World (x, z) of the point `s` metres outside the shoreline at a bearing (`base`: outside the smooth oval). */
  pointAt(theta: number, s: number, base = false): [number, number] {
    const { cx, cz, a, b } = this.spec.lake;
    const rho = (base ? this.baseRadius(theta) : this.shoreRadius(theta)) + s / this.metric(theta);
    return [cx + rho * a * Math.cos(theta), cz + rho * b * Math.sin(theta)];
  }

  /** Radial distance outside the shoreline, metres (negative in the lake). */
  shoreDistance(x: number, z: number): number {
    return this.polar(x, z, this.scratch).s;
  }

  private readonly scratch: PolarPoint = { rho: 0, theta: 0, s: 0, metric: 1 };
  private get meanRadius(): number {
    return (this.spec.lake.a + this.spec.lake.b) / 2;
  }

  /**
   * Height of the plain shore profile at a bearing, `s` metres outside the shoreline: bank, shelf
   * and first slope, without spurs, gullies or anything else. Monotonic in `s`.
   */
  profileHeight(theta: number, s: number): number {
    const p = this.profileAt(theta, this.pv);
    const { bank } = this.spec;
    if (s <= 0) return this.level;
    const bankH = bank.height * smooth01(s / bank.width);
    const shelf = (p.shelfHeight - bank.height) * smoother01((s - bank.width * 0.4) / Math.max(1, p.shelfWidth - bank.width * 0.4));
    const t = softPlus(s - p.shelfWidth, 7);
    return this.level + bankH + shelf + p.rise * (1 - Math.exp((-t * p.gradient) / p.rise));
  }

  /** The distance outside the shoreline at which the plain shore profile stands `y` high, by bisection. */
  profileContour(theta: number, y: number, lo = 4, hi = 900): number {
    if (this.profileHeight(theta, lo) >= y) return lo;
    if (this.profileHeight(theta, hi) <= y) return hi;
    let a = lo, b = hi;
    for (let i = 0; i < 44; i++) {
      const m = (a + b) / 2;
      if (this.profileHeight(theta, m) < y) a = m; else b = m;
    }
    return (a + b) / 2;
  }
  private readonly pv: ProfileValues = { shelfWidth: 0, shelfHeight: 0, gradient: 0, rise: 0 };

  /** The shore profile at a bearing: the knots either side, blended smoothly. */
  private profileAt(theta: number, out: ProfileValues): ProfileValues {
    const deg = (((theta / DEG) % 360) + 360) % 360;
    const p = this.profile;
    const n = p.length;
    let i1 = 0;
    while (i1 < n && p[i1]!.thetaDeg <= deg) i1++;
    const a = p[(i1 - 1 + n) % n]!, b = p[i1 % n]!;
    let span = b.thetaDeg - a.thetaDeg;
    if (span <= 0) span += 360;
    let off = deg - a.thetaDeg;
    if (off < 0) off += 360;
    const t = smooth01(off / span);
    out.shelfWidth = a.shelfWidth + (b.shelfWidth - a.shelfWidth) * t;
    out.shelfHeight = a.shelfHeight + (b.shelfHeight - a.shelfHeight) * t;
    out.gradient = a.gradient + (b.gradient - a.gradient) * t;
    out.rise = a.rise + (b.rise - a.rise) * t;
    return out;
  }

  /**
   * The designed landform without mountains, noise, valleys or ledges: lakebed, bank, shelf, the
   * first slope and the spurs. Smooth and monotonic away from the water, which is what the road
   * is laid out on.
   */
  base(x: number, z: number): number {
    const q = this.polar(x, z, this.scratch);
    return this.baseFrom(q);
  }

  private baseFrom(q: PolarPoint): number {
    const { level } = this;
    const s = q.s;
    if (s <= 0) {
      // the bed: a shelving shore, then deep water
      const d = -s;
      return level - 0.35 * Math.min(d, 6) - 22 * (1 - Math.exp(-Math.max(0, d - 6) / 34)) - Math.min(18, Math.max(0, d - 6) * 0.012);
    }
    const p = this.profileAt(q.theta, this.pv);
    const { bank } = this.spec;
    const bankH = bank.height * smooth01(s / bank.width);
    const shelf = (p.shelfHeight - bank.height) * smoother01((s - bank.width * 0.4) / Math.max(1, p.shelfWidth - bank.width * 0.4));
    const t = softPlus(s - p.shelfWidth, 7);
    let hill = p.rise * (1 - Math.exp((-t * p.gradient) / p.rise));
    if (hill > 0.5) {
      // ribs and gullies run down the slope: noise on a cone, so it has no seam round the lake
      const g = this.spec.gullies;
      const k = this.meanRadius / g.spacing + s / g.length;
      const cx = Math.cos(q.theta) * k, cz = Math.sin(q.theta) * k;
      const n = noise2(cx, cz, this.spec.seed + 3) * 0.68 + noise2(cx * 2.3 + 11.3, cz * 2.3 - 4.1, this.spec.seed + 5) * 0.32;
      hill += Math.min(g.maxDepth, hill * g.depth) * n;
    }
    let h = level + bankH + shelf + hill;
    for (const sp of this.spec.spurs) {
      const d = angleDiff(q.theta, sp.thetaDeg * DEG) / (sp.sigmaDeg * DEG);
      if (d <= -3.5 || d >= 3.5) continue;
      h += sp.height * Math.exp(-d * d) * smooth01((s - sp.from) / Math.max(1, sp.full - sp.from));
    }
    return h;
  }

  /** How much of the mountains' relief reaches a point `s` metres from the shore, 0..1. */
  private mountainWeight(s: number): number {
    const m = this.spec.mountains;
    return smooth01((s - m.from) / (m.full - m.from));
  }

  /** Ground height before the road is built, metres (world Y). */
  heightAt(x: number, z: number): number {
    const q = this.polar(x, z, this.scratch);
    const s = q.s;
    let h = this.baseFrom(q);
    const { seed, mountains: m, roughness: r, peaks, pads } = this.spec;
    if (s > 0) {
      // ---- mountains: a general climb, ridged relief and the named peaks
      const w = this.mountainWeight(s);
      if (w > 0) {
        const rid = ridged(x / m.scale, z / m.scale, seed + 11, 5);
        const broad = fbm(x / (m.scale * 2.3), z / (m.scale * 2.3), seed + 23, 3);
        h += w * (Math.min(m.climbMax, (s - m.from) * m.climb) + m.amplitude * (rid * 1.25 - 0.3 + broad * 0.55));
        // ravines run on up the mountainsides, deeper than on the slopes by the road
        const g = this.spec.gullies;
        const k = this.meanRadius / (g.spacing * 1.7) + s / (g.length * 2.2);
        h += w * g.maxDepth * 1.6 * noise2(Math.cos(q.theta) * k, Math.sin(q.theta) * k, seed + 7);
        for (const pk of peaks) {
          const d = Math.hypot(x - pk.x, z - pk.z) / pk.radius;
          if (d >= 1) continue;
          const cone = Math.pow(1 - d, pk.sharpness);
          // crags: the ridged relief stands taller the nearer the summit
          h += w * pk.height * cone * (0.8 + 0.4 * ridged(x / (pk.radius * 0.42), z / (pk.radius * 0.42), seed + 37, 3));
        }
      }
      // ---- valleys: a floor carved up from the lake
      for (const f of this.valleyFrames) {
        const along = (x - f.x) * f.dx + (z - f.z) * f.dz;
        if (along <= -40 || along >= f.v.length) continue;
        const across = Math.abs((x - f.x) * -f.dz + (z - f.z) * f.dx);
        const half = f.v.width + Math.max(0, along) * f.v.widen;
        const wAcross = 1 - smooth01((across - half * 0.35) / (half * 1.65));
        if (wAcross <= 0) continue;
        const wAlong = smooth01((along + 40) / 80) * (1 - smooth01((along - f.v.length * 0.7) / (f.v.length * 0.3)));
        const floor = this.level + f.v.floor + Math.max(0, along) * f.v.grade + (across / half) * (across / half) * 6;
        if (floor < h) h += (floor - h) * wAcross * wAlong;
      }
      // ---- the undulation of real ground, growing a little with height
      const lift = Math.min(1, s / 60);
      h += lift * (fbm(x / r.coarseScale, z / r.coarseScale, seed + 51, 3) * r.coarse + fbm(x / r.fineScale, z / r.fineScale, seed + 67, 2) * r.fine);
    }
    // ---- ledges
    for (const pad of pads) {
      const d = Math.hypot(x - pad.x, z - pad.z);
      if (d >= pad.radius) continue;
      const inner = pad.radius * (pad.inner ?? 0.45);
      const w = 1 - smooth01((d - inner) / (pad.radius - inner));
      const level = pad.tilt ? pad.y + pad.tilt[0] * (x - pad.x) + pad.tilt[1] * (z - pad.z) : pad.y;
      h += (level - h) * w;
    }
    // ---- laid-in ground (the village)
    for (const f of this.inserts) {
      const read = this.insertRead(f, x, z);
      if (read === null) continue;
      h += (f.y + read.height - h) * read.weight;
    }
    return h;
  }

  /** The insert at a world point: its height (frame y) and how much it has its say, or null outside it. */
  private insertRead(f: InsertField, x: number, z: number, layer: 'hw' | 'core' = 'hw'): { height: number; weight: number } | null {
    const dx = x - f.x, dz = z - f.z;
    if (dx * dx + dz * dz > f.radius * f.radius) return null;
    // world → frame: turn back by the rotation; the grid's second axis is the frame's -z
    const fx = dx * f.cos - dz * f.sin;
    const fz = dx * f.sin + dz * f.cos;
    const u = (fx - f.x0) / f.cell - 0.5, v = (-fz - f.y0) / f.cell - 0.5;
    if (u < 0 || v < 0 || u > f.nx - 1 || v > f.ny - 1) return null;
    const i = Math.min(f.nx - 2, Math.floor(u)), j = Math.min(f.ny - 2, Math.floor(v));
    const a = u - i, b = v - j;
    const o = j * f.nx + i;
    const bl = (arr: Float32Array): number => (arr[o]! * (1 - a) + arr[o + 1]! * a) * (1 - b) + (arr[o + f.nx]! * (1 - a) + arr[o + f.nx + 1]! * a) * b;
    if (layer === 'core') return { height: 0, weight: bl(f.core) };
    const w = bl(f.w);
    if (w <= 1e-4) return null;
    return { height: bl(f.hw) / w, weight: w };
  }

  /** 0 … 1: how much a world point lies under laid-in ground's own structures (the village), where nothing may grow. */
  insertCore(x: number, z: number): number {
    let c = 0;
    for (const f of this.inserts) {
      const read = this.insertRead(f, x, z, 'core');
      if (read !== null && read.weight > c) c = read.weight;
    }
    return c;
  }

}

export function createLandform(spec: LandformSpec): Landform {
  return new Landform(spec);
}
