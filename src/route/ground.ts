/**
 * The ground with the road built into it (pure maths): the natural landform, cut and filled
 * along the road bed.
 *
 * Across the road, from the centre line outward: the pavement (the ground lies just under it);
 * the shoulder, falling a little; a shallow gutter; then, where the land stands above the road,
 * a steep cut face from a toe two metres beyond the shoulder up to the natural slope, and where
 * it lies below, an embankment falling to meet it. In between the natural ground is left alone.
 * These are the conventions of the roadside kit's own hillside (src/dressing/relief.ts), so its
 * rock faces, retaining walls, kerbs and guardrails stand where it expects them.
 *
 * Every stretch of road near a point has its say: between the legs of a hairpin the ground
 * respects both beds. Inside a tunnel the hill is left standing over the bore; under a viaduct
 * the valley is left open, with a cone of fill at each abutment.
 */
import type { Landform } from './landform';
import { RoadField, type Branch } from './road-field';
import type { CatmullRomRoadPath } from '../world/road-path';
import { createRoadFrame } from '../world/road-path';

export interface Span {
  from: number;
  to: number;
}

export const CORRIDOR = {
  /** the paved edge sits this far below the centre line (as world/road-mesh CROWN_DROP and the kit) */
  crownDrop: 0.065,
  /** fall across the shoulder, metres */
  shoulderFall: 0.05,
  gutterDepth: 0.2,
  /** shoulder edge → toe of a cut face, metres (dressing HILLSIDE_CUT_SETBACK) */
  cutSetback: 2.0,
  /** rise per metre of a cut face (dressing CUT_FACE_SLOPE) */
  cutSlope: 4.6,
  /** fall per metre of an embankment, and of its foot further out */
  fillSlope: 0.8,
  fillSteep: 1.7,
  fillSteepFrom: 6,
  /** beyond this distance from the centre line the road has no say in the ground, metres */
  reach: 58,
  /** half width and height of the space kept clear for a tunnel bore, from the centre line and the road */
  boreHalf: 6.2,
  boreTop: 7.3,
  /** at a tunnel's mouth the hill stands this far above the bore's roof, then climbs back this steeply (rise per metre) */
  mouthCap: 2.6,
  mouthSlope: 1.05,
  /** the climb starts this far in, where the portal's leaning headwall has reached that height; the ground before it is not drawn */
  mouthSetback: 2.7,
  /** ground under a viaduct stays this far below the deck */
  deckClearance: 2.4,
} as const;

export interface GroundOptions {
  /** paved half width, metres */
  halfWidth: number;
  shoulderWidth: number;
  tunnels: readonly Span[];
  viaducts: readonly Span[];
  /** water level: the bed is not built on (embankments stop at the shore line as they fall) */
  level: number;
}

const smooth01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};
/** Polynomial smooth minimum and maximum: equal to min / max except within `k` of the crossing. */
const smin = (a: number, b: number, k: number): number => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};
const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k);
const softPlus = (x: number, k: number): number => (x <= -k ? 0 : x >= k ? x : ((x + k) * (x + k)) / (4 * k));

export type SpanKind = 'open' | 'tunnel' | 'viaduct';

export class LakeGround {
  readonly land: Landform;
  readonly road: CatmullRomRoadPath;
  readonly field: RoadField;
  readonly opts: GroundOptions;
  /** centre line → outer edge of the shoulder */
  readonly bench: number;
  private readonly frame = createRoadFrame();
  /** per road-field sample: another stretch of road passes within reach (hairpins) */
  private readonly crowded: Uint8Array;

  constructor(land: Landform, road: CatmullRomRoadPath, opts: GroundOptions) {
    this.land = land;
    this.road = road;
    this.opts = opts;
    this.bench = opts.halfWidth + opts.shoulderWidth;
    this.field = new RoadField(road);
    const f = this.field;
    this.crowded = new Uint8Array(f.count);
    for (let i = 0; i < f.count; i++) this.crowded[i] = f.query(f.px[i]!, f.pz[i]!, CORRIDOR.reach * 2).length > 1 ? 1 : 0;
  }

  /** What the road is doing at an arc length: on the ground, in the tunnel or on the viaduct. */
  kindAt(distance: number): SpanKind {
    if (this.inSpans(this.opts.tunnels, distance, 0) >= 0) return 'tunnel';
    if (this.inSpans(this.opts.viaducts, distance, 0) >= 0) return 'viaduct';
    return 'open';
  }

  /** Metres inside the nearest end of the span that holds `distance`, or -1 when none does. */
  private inSpans(spans: readonly Span[], distance: number, shrink: number): number {
    const L = this.road.length;
    for (const s of spans) {
      for (const shift of this.road.closed ? [0, L, -L] : [0]) {
        const d = distance + shift;
        if (d > s.from + shrink && d < s.to - shrink) return Math.min(d - s.from, s.to - d);
      }
    }
    return -1;
  }

  /** Height of the paved surface at a lateral offset (crowned), given the centre-line height. */
  pavedHeight(roadY: number, lateral: number): number {
    const u = lateral / this.opts.halfWidth;
    return roadY - CORRIDOR.crownDrop * Math.min(1, u * u);
  }

  /** Height of the bench (pavement underside or shoulder) at `a` metres from the centre line. */
  private benchHeight(roadY: number, a: number): number {
    const hw = this.opts.halfWidth;
    if (a <= hw) return this.pavedHeight(roadY, a) - 0.14 * smooth01((hw - a) / 0.25);
    return roadY - CORRIDOR.crownDrop - CORRIDOR.shoulderFall * Math.min(1, (a - hw) / this.opts.shoulderWidth);
  }

  /**
   * Ground height given the natural height and the stretches of road near the point.
   * `natural` is the landform's height there.
   */
  private shape(natural: number, branches: readonly Branch[]): number {
    const C = CORRIDOR;
    const bench = this.bench;
    let ground = natural;
    let minUpper = Infinity, maxLower = -Infinity, bore = -Infinity;
    for (const b of branches) {
      const a = b.gap;
      const inTunnel = this.inSpans(this.opts.tunnels, b.distance, 0);
      if (inTunnel >= 0) {
        // the hill stays, but climbs back from the mouth as a slope: left at its full height it stood
        // over the portal as one sheer, flat wall
        const across = b.y - C.crownDrop - C.shoulderFall - C.gutterDepth + Math.max(0, a - bench - C.cutSetback) * C.cutSlope;
        const over = b.y + C.boreTop + C.mouthCap - Math.max(0, a - C.boreHalf - 3.4) * 1.5;
        let upper = Math.max(across, over) + Math.max(0, inTunnel - C.mouthSetback) * C.mouthSlope;
        const fade = smooth01((a - C.reach * 0.62) / (C.reach * 0.3));
        if (fade > 0) upper += fade * 600;
        if (upper < minUpper) minUpper = upper;
        // over the bore it stands clear of the roof
        if (a < C.boreHalf) bore = Math.max(bore, b.y + C.boreTop + (C.boreHalf - a) * 0.15);
        continue;
      }
      // (the bench runs a metre and a half into the abutment, so the step in the ground is inside the masonry)
      const inViaduct = this.inSpans(this.opts.viaducts, b.distance, 1.5);
      const edge = b.y - C.crownDrop - C.shoulderFall;
      if (inViaduct >= 0) {
        // a cone of fill falls away from the abutment; under the deck the ground keeps its distance
        const cone = edge - inViaduct * 1.25 - Math.max(0, a - bench) * C.fillSlope;
        maxLower = Math.max(maxLower, cone);
        if (a < bench + 1.2) minUpper = Math.min(minUpper, Math.max(cone, b.y - C.deckClearance - inViaduct * 0.2));
        continue;
      }
      if (a <= bench) return this.benchHeight(b.y, a);
      const t = a - bench;
      const gutter = edge - C.gutterDepth * Math.sin(Math.min(1, t / 0.7) * Math.PI * 0.5);
      let upper = t <= C.cutSetback ? gutter : gutter + (t - C.cutSetback) * C.cutSlope;
      let lower = edge - C.fillSlope * softPlus(t - 0.3, 0.3) - (C.fillSteep - C.fillSlope) * Math.max(0, t - C.fillSteepFrom);
      // the road's say ends smoothly well before the reach
      const fade = smooth01((a - C.reach * 0.62) / (C.reach * 0.3));
      if (fade > 0) { upper += fade * 600; lower -= fade * 600; }
      if (upper < minUpper) minUpper = upper;
      if (lower > maxLower) maxLower = lower;
    }
    if (maxLower > -Infinity) ground = smax(ground, maxLower, 0.8);
    if (minUpper < Infinity) ground = smin(ground, minUpper, 0.8);
    return Math.max(ground, bore);
  }

  /** Terrain height at a world point: the landform with the road built in. */
  heightAt(x: number, z: number): number {
    const natural = this.land.heightAt(x, z);
    const branches = this.field.query(x, z, CORRIDOR.reach);
    if (branches.length === 0) return natural;
    return this.shape(natural, branches);
  }

  /** Terrain height and distance to the nearest road in one go (for placement and meshes). */
  sample(x: number, z: number, out: { height: number; gap: number; distance: number; lateral: number; natural: number }): void {
    const natural = this.land.heightAt(x, z);
    const branches = this.field.query(x, z, CORRIDOR.reach);
    out.natural = natural;
    if (branches.length === 0) {
      out.height = natural;
      out.gap = Infinity;
      out.distance = -1;
      out.lateral = 0;
      return;
    }
    const b = branches[0]!;
    out.gap = b.gap;
    out.distance = b.distance;
    out.lateral = b.lateral;
    out.height = this.shape(natural, branches);
  }

  private readonly one: Branch[] = [{ distance: 0, lateral: 0, gap: 0, y: 0 }];

  /**
   * Terrain height at road coordinates (signed lateral, positive = right). Fast where the road
   * runs alone; where another stretch is near, the full query is made.
   */
  heightAtRoad(distance: number, lateral: number): number {
    const f = this.road.frameAt(distance, this.frame);
    const x = f.px + f.rx * lateral, z = f.pz + f.rz * lateral;
    const a = Math.abs(lateral);
    const sampleIndex = Math.min(this.field.count - 1, Math.floor(f.distance / this.field.step));
    if (a > CORRIDOR.reach || this.crowded[sampleIndex] === 1 || Math.abs(f.curvature) * a > 0.6) return this.heightAt(x, z);
    const b = this.one[0]!;
    b.distance = f.distance;
    b.lateral = lateral;
    b.gap = a;
    b.y = f.py;
    return this.shape(this.land.heightAt(x, z), this.one);
  }

  /** Terrain relative to the road surface, as the roadside kit's planner reads it. */
  readonly relief = {
    heightAt: (distance: number, lateral: number): number => this.heightAtRoad(distance, lateral) - this.road.frameAt(distance, this.frame2).py,
  };

  private readonly frame2 = createRoadFrame();

  /**
   * The surface a car stands on: the pavement (also in the tunnel and on the viaduct) near the
   * centre line, the terrain elsewhere, and never below the water.
   */
  surfaceAt(x: number, z: number): number {
    const b = this.field.nearest(x, z, this.bench + 1.5);
    if (b) return this.pavedHeight(b.y, Math.min(Math.abs(b.lateral), this.opts.halfWidth));
    return Math.max(this.heightAt(x, z), this.opts.level);
  }

  /** Unit normal of the terrain at a point, by central differences `eps` metres apart. */
  normalAt(x: number, z: number, eps = 1, out: { x: number; y: number; z: number } = { x: 0, y: 1, z: 0 }): { x: number; y: number; z: number } {
    const dx = this.heightAt(x + eps, z) - this.heightAt(x - eps, z);
    const dz = this.heightAt(x, z + eps) - this.heightAt(x, z - eps);
    const l = Math.hypot(dx, 2 * eps, dz);
    out.x = -dx / l;
    out.y = (2 * eps) / l;
    out.z = -dz / l;
    return out;
  }
}
