/**
 * Terrain beside the road, for planning: a probe over a real ground function, and a synthetic
 * mountain-side model (cut slope on one side, drop on the other, valleys under viaducts and
 * ridges over tunnels) that a world can adopt as its terrain so the dressing has somewhere
 * believable to stand. Pure maths on the RoadPath contract.
 */
import type { RoadPath } from '../app/types';
import { clamp, fbm2, lerp, noise1, plateau, smoothstep } from './math';
import { DEFAULT_SHOULDER_WIDTH } from './road-profile';
import type { GroundSampler, ReliefProbe, Span } from './types';

/** A relief probe over a world ground function (heights relative to the centre-line elevation). */
export function reliefFromGround(road: RoadPath, ground: GroundSampler): ReliefProbe {
  return {
    heightAt(distance: number, lateral: number): number {
      const s = road.sample(road.closed ? distance : clamp(distance, 0, road.length));
      const h = Math.hypot(s.right.x, s.right.z) || 1;
      const x = s.position.x + (s.right.x / h) * lateral;
      const z = s.position.z + (s.right.z / h) * lateral;
      return ground(x, z) - s.position.y;
    },
  };
}

export interface HillsideOptions {
  /**
   * Tangent of the natural cross slope at a distance: positive = the ground rises to the right.
   * Default: a slow seeded wander between about ±0.75 with level stretches in between.
   */
  crossSlope?: (distance: number) => number;
  shoulderWidth?: number;
  /** valleys to drop under viaducts; `depth` metres below the road at the deepest point (default 22) */
  valleys?: readonly (Span & { depth?: number })[];
  /** ridges to raise over tunnels; `cover` metres of ground above the road (default 14) */
  ridges?: readonly (Span & { cover?: number })[];
  /** amplitude of the natural undulation, metres (default 1) */
  roughness?: number;
}

export interface HillsideRelief extends ReliefProbe {
  /** world-space ground height, through RoadPath.closest() */
  readonly ground: GroundSampler;
  /** the natural cross slope used at a distance (tangent, positive = rises to the right) */
  crossSlope(distance: number): number;
  /** world elevation of the ground at road coordinates */
  elevation(distance: number, lateral: number): number;
}

/** The cut face starts this far beyond the shoulder, behind a ditch (and behind the kit's rock face). */
export const HILLSIDE_CUT_SETBACK = 2.0;

/** Steepness of a cut face (rise per metre of run). */
const CUT_SLOPE = 4.6;

/**
 * A road benched into a hillside. Across the road, from the low side to the high side: the
 * ground falls away at the natural slope from the edge of the shoulder; the bench carries the
 * road and shoulders; a shallow ditch; a steep cut face; then the natural slope again.
 */
export function createHillsideRelief(road: RoadPath, seed: number, opts: HillsideOptions = {}): HillsideRelief {
  const shoulder = opts.shoulderWidth ?? DEFAULT_SHOULDER_WIDTH;
  const rough = opts.roughness ?? 1;
  const valleys = opts.valleys ?? [];
  const ridges = opts.ridges ?? [];
  const length = road.length;

  const defaultSlope = (d: number): number => {
    // a slow wander with flat shelves: |n| below 0.25 is level ground
    const n = noise1(d / 230, seed + 17) * 2 - 1;
    const m = smoothstep(0.22, 0.62, Math.abs(n));
    return Math.sign(n) * m * lerp(0.5, 0.78, noise1(d / 140, seed + 29));
  };
  const crossSlope = opts.crossSlope ?? defaultSlope;

  const spanWeight = (span: Span, d: number, ramp: number): number => {
    // 0 outside, 1 inside, with `ramp` metres of transition inside each end; wraps on closed roads
    let best = 0;
    for (const off of road.closed ? [0, length, -length] : [0]) {
      const x = d + off;
      if (x <= span.from || x >= span.to) continue;
      best = Math.max(best, plateau(span.from, span.to, Math.min(ramp, (span.to - span.from) / 2), x));
    }
    return best;
  };

  const heightAt = (distance: number, lateral: number): number => {
    const smp = road.sample(road.closed ? distance : clamp(distance, 0, length));
    const hw = smp.halfWidth;
    const bench = hw + shoulder;
    // the bench follows the road's banking; beyond it the ground keeps the edge's level
    const bank = (smp.right.y / (Math.hypot(smp.right.x, smp.right.z) || 1)) * clamp(lateral, -bench, bench);
    const slope = crossSlope(distance);
    const a = Math.abs(lateral);
    const uphill = lateral * slope > 0;
    const steep = Math.abs(slope);

    // the bench: a slight fall across the shoulder; under the pavement the ground is kept clear
    // below the road surface, which a road mesh covers
    const benchH = -0.07 - 0.05 * clamp((a - hw) / shoulder, 0, 1) - 0.25 * (1 - smoothstep(hw - 0.45, hw - 0.05, a));
    // natural ground: level with the road at the low edge of the bench, undulating further out
    const zero = -Math.sign(slope || 1) * bench * 0.8;
    const und = (fbm2(distance / 31, lateral / 23, seed + 5, 3) - 0.5) * 2 * rough * smoothstep(bench, bench + 14, a);
    const natural = (lateral - zero) * slope + und;

    let h: number;
    if (a <= bench) h = benchH;
    else if (steep < 0.04) {
      // level country: a soft swale, then the gentle natural ground
      const swale = -0.14 * Math.sin(clamp((a - bench) / 2.2, 0, 1) * Math.PI);
      h = lerp(benchH + swale, natural - 0.1, smoothstep(bench + 0.6, bench + 9, a));
    } else if (uphill) {
      // ditch, then the cut face up to the natural slope
      const toe = bench + HILLSIDE_CUT_SETBACK;
      const ditch = -0.2 * Math.sin(clamp((a - bench) / 0.7, 0, 1) * Math.PI * 0.5) - 0.07;
      if (a <= toe) h = ditch;
      else {
        const face = ditch + (a - toe) * CUT_SLOPE;
        // smooth minimum so the brow of the cut is rounded
        const k = 0.9;
        const m = Math.max(0, k - Math.abs(face - natural)) / k;
        h = Math.min(face, natural) - m * m * k * 0.25;
      }
    } else {
      // low side: the ground falls away from the edge of the shoulder
      const fall = Math.min(natural, benchH);
      h = lerp(benchH, fall, smoothstep(bench, bench + 1.4, a));
    }

    // valleys under viaducts: the whole cross-section drops between the abutments
    for (const v of valleys) {
      const w = spanWeight(v, distance, 30);
      if (w > 0) {
        const depth = v.depth ?? 22;
        // deepest mid-span, a little shallower toward the abutments
        const mid = Math.sin(clamp((distance - v.from) / (v.to - v.from), 0, 1) * Math.PI);
        h = lerp(h, -depth * (0.72 + 0.28 * mid) + und * 1.5 + lateral * slope * 0.35, w);
      }
    }
    // ridges over tunnels: the ground stands above the bore between the portals, and the road
    // runs up to each portal in a short cutting through the rising hill
    for (const r of ridges) {
      const w = spanWeight({ from: r.from - 22, to: r.to + 22 }, distance, 14);
      if (w <= 0) continue;
      const cover = r.cover ?? 14;
      const crest = cover * (0.75 + 0.25 * Math.sin(clamp((distance - r.from) / (r.to - r.from), 0, 1) * Math.PI)) + und * 2 + Math.abs(lateral) * 0.04 + lateral * slope * 0.5;
      let ridge = lerp(h, Math.max(h, crest), w);
      if (!(distance > r.from && distance < r.to)) {
        // outside the bore the road stays open: cut faces stand either side of it
        const toe = bench + HILLSIDE_CUT_SETBACK;
        ridge = a <= toe ? h : Math.min(ridge, Math.max(h, benchH - 0.2 + (a - toe) * CUT_SLOPE));
      }
      h = ridge;
    }
    return h + bank;
  };

  const elevation = (distance: number, lateral: number): number => road.sample(road.closed ? distance : clamp(distance, 0, length)).position.y + heightAt(distance, lateral);
  const ground: GroundSampler = (x, z) => {
    const c = road.closest({ x, y: 0, z });
    return elevation(c.distance, c.lateral);
  };

  return { heightAt, ground, crossSlope, elevation };
}
