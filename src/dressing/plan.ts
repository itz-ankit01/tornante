/**
 * The DressingPlan: a deterministic description of what stands where along a road, derived from
 * the RoadPath (curvature, slope, side), an optional relief probe and a seed. Pure functions —
 * the builders turn a plan into meshes and colliders, and the world can read it to keep trees
 * and terrain clear of the structures.
 *
 * Rules of the road encoded here (generic international practice, right- or left-hand traffic):
 * - guardrail on the outside of tight bends and wherever the ground falls away, in whole 4 m
 *   bays, never where a rock face or wall already closes that side;
 * - a curve warning (or a double-bend warning for an S) ahead of every real bend for each
 *   direction, on the driver's own side, with an advisory speed where the bend is slow;
 * - chevron boards around the outside of tight bends, back to back for both directions;
 * - delineator posts in pairs, at most 25 m apart and closer the tighter the bend;
 * - kerb and a drainage channel at the foot of cut slopes; distance markers every 200 m.
 *
 * How much of this a road gets depends on the country it runs through: `scene` picks a set of
 * rules (SCENE_RULES). A forest road is quiet — rails only on really tight bends and at drops, no
 * field walls, leaf litter instead of gravel; a mountain road is armoured.
 */
import type { RoadPath } from '../app/types';
import { archesFor, VIADUCT } from './elements/viaduct';
import { clamp, createRng, hash01, lerp, noise1 } from './math';
import {
  DEFAULT_SHOULDER_WIDTH, findBends, inSpans, linearise, mergeSpans, rejoin, sampleRoadProfile, separation, subtractSpans,
  type RoadProfile,
} from './road-profile';
import type {
  Bend, BranchItem, DelineatorItem, DrainItem, DressingElement, DressingPlan, DressingPlanOptions, DressingScene, Facing, GrassTuftItem, GuardrailRun, KerbRun,
  LeafDriftItem, PlanRules, PuddleItem, ReliefProbe, RockFaceRun, ShoulderRun, Side, SignPlate, SignPost, Span, TunnelSpec, ViaductSpec, WallRun,
} from './types';

/** Guardrail post spacing, metres (one bay). */
export const RAIL_BAY = 4;
/** Longest gap between delineator pairs, metres. */
export const DELINEATOR_MAX_SPACING = 25;
/** Rise per metre of a cut face; shared by the plan's height estimate and the rock builder. */
export const CUT_FACE_SLOPE = 4.6;
/** How far a face is cut into ground that only slopes, metres. */
export const CUT_REACH = 2.6;
/** Shortest stretches the structures can be built on, metres. */
export const MIN_VIADUCT = VIADUCT.minLength;
export const MIN_TUNNEL = 10;
/**
 * The plan holds all the clutter the highest quality tier shows; each item has a `rank`, and a
 * tier keeps those below its share. This is how much denser than "1" that full set is.
 */
export const CLUTTER_FULL = 1.2;

/** Lateral layout: metres beyond the paved edge. */
export const LAYOUT = {
  kerbFace: 0.04,
  railFace: 0.6,
  delineator: 0.75,
  delineatorBehindRail: 0.98,
  signPost: 1.15,
  signPostBehindRail: 1.35,
  chevron: 1.3,
  marker: 1.0,
  channelWidth: 0.55,
  retainingFace: 0.75,
  rockToe: 0.9,
  dryStoneWall: 2.3,
  parapetFace: 0.55,
} as const;

/** Width of the verge strip (it wanders between 0.65 and 1.15 of this), metres. */
export const VERGE_WIDTH = 0.85;

/** The rules of an armoured mountain road: the fullest set. */
export const PLAN_RULES: Readonly<PlanRules> = {
  railRadius: 140,
  warnRadius: 165,
  warnMinAngle: (18 * Math.PI) / 180,
  chevronRadius: 85,
  doubleBendGap: 130,
  comfortLatAccel: 2.2,
  railLead: 16,
  railMinLength: 24,
  railMergeGap: 22,
  cutHeight: 1.5,
  rockHeight: 3.2,
  dropHeight: 1.6,
  markerSpacing: 200,
  kerbRadius: 48,
  dryStoneWalls: true,
  wallMaxLength: 140,
  gravelUnderRails: true,
  laybys: true,
  verges: true,
  branches: 1,
  openDrifts: 0.4,
  tufts: 1,
};

/**
 * Rules by the country the road runs through.
 * - `forest`: a quiet road under trees (the autumn loop). Rails only where a bend is really tight
 *   or the ground drops away; field walls only when asked for, and short; no gravel — the verge
 *   is leaf litter, which the world lays; fewer branches of the kit's own, since the forest
 *   strews its own.
 * - `mountain`: PLAN_RULES.
 * - `open`: farmland and moor. Rails on tighter bends only, walls and lay-bys as on the mountain.
 */
export const SCENE_RULES: Readonly<Record<DressingScene, Readonly<PlanRules>>> = {
  mountain: PLAN_RULES,
  forest: {
    ...PLAN_RULES,
    railRadius: 65, warnRadius: 150, railLead: 12,
    dryStoneWalls: false, wallMaxLength: 60, gravelUnderRails: false, laybys: false, verges: false,
    branches: 0.4, openDrifts: 0.7, tufts: 0.8,
  },
  open: { ...PLAN_RULES, railRadius: 95, wallMaxLength: 110 },
};

/** Delineator spacing for a radius: 25 m on straights, tightening with the bend. */
export function delineatorSpacing(radius: number): number {
  if (!(radius > 0) || !Number.isFinite(radius)) return DELINEATOR_MAX_SPACING;
  return clamp(DELINEATOR_MAX_SPACING * Math.sqrt(radius / 260), 6, DELINEATOR_MAX_SPACING);
}

/** Advisory speed for a radius, km/h, rounded down to a ten; 0 when no plate is needed. */
export function advisorySpeed(radius: number, designSpeedKmh: number, comfortLatAccel: number = PLAN_RULES.comfortLatAccel): number {
  const safe = Math.sqrt(comfortLatAccel * radius) * 3.6;
  if (safe > designSpeedKmh - 12) return 0;
  return clamp(Math.floor(safe / 10) * 10, 20, 90);
}

/**
 * Height and depth of a cut beside the road, from a toe `toeOffset` metres out: how high the
 * face stands and how far back its brow lies. Where the terrain already has a steep step (a
 * quarried or carved cut) the brow is where that step eases off; where it only slopes, the face
 * is cut `CUT_REACH` metres into the slope. Zeros where the ground does not rise.
 */
export function cutProfile(relief: ReliefProbe, distance: number, side: Side, toeOffset: number): { height: number; depth: number } {
  const base = relief.heightAt(distance, side * toeOffset);
  const step = 0.4;
  let prev = 0, steep = false;
  for (let d = step; d <= 16; d += step) {
    const g = relief.heightAt(distance, side * (toeOffset + d)) - base;
    const slope = (g - prev) / step;
    if (slope > 2.2) steep = true;
    else if (steep && slope < 1.5) return { height: Math.max(0, prev), depth: d - step };
    if (!steep && d >= 3.2) break;
    prev = g;
  }
  if (steep) return { height: Math.max(0, prev), depth: 16 };
  return { height: Math.max(0, relief.heightAt(distance, side * (toeOffset + CUT_REACH)) - base), depth: CUT_REACH };
}

interface SideClass {
  cut: Float32Array;
  drop: Float32Array;
}

function classifySides(profile: RoadProfile, relief: ReliefProbe | undefined, shoulder: number): Record<'left' | 'right', SideClass> {
  const mk = (): SideClass => ({ cut: new Float32Array(profile.n), drop: new Float32Array(profile.n) });
  const out = { left: mk(), right: mk() };
  if (!relief) return out;
  const bench = profile.halfWidth + shoulder;
  for (let i = 0; i < profile.n; i++) {
    const d = i * profile.step;
    for (const side of [1, -1] as const) {
      const c = out[side === 1 ? 'right' : 'left'];
      c.cut[i] = Math.max(relief.heightAt(d, side * (bench + 2)), relief.heightAt(d, side * (bench + 3.5)));
      c.drop[i] = -Math.min(relief.heightAt(d, side * (bench + 2.5)), relief.heightAt(d, side * (bench + 6)) * 0.6);
    }
  }
  return out;
}

/** Linear spans (inside [0, length]) of the samples where `test` holds. */
function spansWhere(profile: RoadProfile, test: (i: number) => boolean): Span[] {
  const out: Span[] = [];
  let start = -1;
  for (let i = 0; i < profile.n; i++) {
    const on = test(i);
    if (on && start < 0) start = i;
    if ((!on || i === profile.n - 1) && start >= 0) {
      const end = on ? i + 1 : i;
      out.push({ from: start * profile.step, to: Math.min(profile.length, end * profile.step) });
      start = -1;
    }
  }
  return out;
}

const sideKey = (side: Side): 'left' | 'right' => (side === 1 ? 'right' : 'left');

/** A structure's span, checked: finite, long enough, on the road. Throws with a message that says what to change. */
function checkSpan(kind: 'viaduct' | 'tunnel', s: Span, length: number, closed: boolean, min: number): Span {
  if (!Number.isFinite(s.from) || !Number.isFinite(s.to)) throw new Error(`dressing: the ${kind} span ${s.from}–${s.to} is not a pair of distances`);
  let { from, to } = s;
  if (closed) {
    if (to - from >= length) throw new Error(`dressing: the ${kind} span ${from.toFixed(1)}–${to.toFixed(1)} m is as long as the road (${length.toFixed(1)} m)`);
  } else {
    from = clamp(from, 0, length);
    to = clamp(to, 0, length);
  }
  if (to - from < min) {
    const where = !closed && (s.from < 0 || s.to > length) ? ` (the road is ${length.toFixed(1)} m long: only ${Math.max(0, to - from).toFixed(1)} m of the span lies on it)` : '';
    throw new Error(`dressing: a ${kind} needs at least ${min} m of road; ${s.from.toFixed(1)}–${s.to.toFixed(1)} m is ${(s.to - s.from).toFixed(1)} m${where}`);
  }
  return { from, to };
}

export function createDressingPlan(road: RoadPath, seed: number, opts: DressingPlanOptions = {}): DressingPlan {
  const profile = sampleRoadProfile(road, 2);
  const { length, closed, halfWidth: hw } = profile;
  const scene: DressingScene = opts.scene ?? 'forest';
  const rules: PlanRules = { ...SCENE_RULES[scene], ...opts.rules };
  if (opts.dryStoneWalls !== undefined) rules.dryStoneWalls = opts.dryStoneWalls;
  const omit = new Set<DressingElement>(opts.omit ?? []);
  const want = (e: DressingElement): boolean => !omit.has(e);
  const shoulder = opts.shoulderWidth ?? DEFAULT_SHOULDER_WIDTH;
  const rightHand = (opts.driveSide ?? 'right') === 'right';
  const design = opts.designSpeedKmh ?? 70;
  // the plan holds the fullest set; a tier keeps the items whose rank is below its share
  const amount = (opts.clutter ?? 1) * CLUTTER_FULL;
  const relief = opts.relief;
  const rng = createRng((seed ^ 0x5eed1e) >>> 0);
  const wrap = (d: number): number => (closed ? ((d % length) + length) % length : clamp(d, 0, length));
  const valid = (d: number): boolean => closed || (d >= 0 && d <= length);
  const lin = (spans: readonly Span[]): Span[] => linearise(spans, length, closed);
  const SIDES: readonly Side[] = [1, -1];
  /** the side a driver travelling in `facing` keeps to */
  const nearSide = (facing: Facing): Side => ((rightHand ? 1 : -1) * facing) as Side;

  const bends = findBends(profile);

  // ---------------------------------------------------------------- structures
  // only where the caller says (or, when asked, wherever the relief shows a valley or a ridge)
  let viaductSpans: Span[] = [];
  let tunnelSpans: Span[] = [];
  if (opts.viaducts) viaductSpans = opts.viaducts.map((s) => checkSpan('viaduct', s, length, closed, MIN_VIADUCT));
  else if (opts.autoStructures && relief) viaductSpans = spansWhere(profile, (i) => relief.heightAt(i * profile.step, 0) < -5).filter((s) => s.to - s.from >= 24);
  if (opts.tunnels) tunnelSpans = opts.tunnels.map((s) => checkSpan('tunnel', s, length, closed, MIN_TUNNEL));
  else if (opts.autoStructures && relief) tunnelSpans = spansWhere(profile, (i) => relief.heightAt(i * profile.step, 0) > 6).filter((s) => s.to - s.from >= 20);
  {
    const all = [...viaductSpans.map((s) => ({ s, kind: 'viaduct' })), ...tunnelSpans.map((s) => ({ s, kind: 'tunnel' }))];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i]!, b = all[j]!;
        const overlap = lin([a.s]).some((p) => lin([b.s]).some((q) => p.from < q.to && q.from < p.to));
        if (overlap) throw new Error(`dressing: the ${a.kind} at ${a.s.from.toFixed(1)}–${a.s.to.toFixed(1)} m overlaps the ${b.kind} at ${b.s.from.toFixed(1)}–${b.s.to.toFixed(1)} m`);
      }
    }
  }
  const structures = [...viaductSpans, ...tunnelSpans];
  const structLin = lin(structures);
  const inStructure = (d: number, margin = 0): boolean => inSpans(structures, d, length, closed, margin);

  const viaducts: ViaductSpec[] = viaductSpans.map((s) => {
    let depth = 12;
    if (relief) {
      depth = 0;
      for (let d = s.from; d <= s.to; d += 2) depth = Math.max(depth, -relief.heightAt(d, 0));
    }
    return { from: s.from, to: s.to, spans: archesFor(s.to - s.from), depth };
  });
  const tunnels: TunnelSpec[] = tunnelSpans.map((s) => ({ from: s.from, to: s.to }));

  // ---------------------------------------------------------------- cut and drop sides
  const classes = classifySides(profile, relief, shoulder);
  const rockFaces: RockFaceRun[] = [];
  const walls: WallRun[] = [];
  const cutLin: Record<'left' | 'right', Span[]> = { left: [], right: [] };
  const dropLin: Record<'left' | 'right', Span[]> = { left: [], right: [] };
  for (const side of SIDES) {
    const c = classes[sideKey(side)];
    let cuts = mergeSpans(spansWhere(profile, (i) => c.cut[i]! >= rules.cutHeight), 10);
    cuts = subtractSpans(cuts, structLin.map((s) => ({ from: s.from - 1, to: s.to + 1 }))).filter((s) => s.to - s.from >= 10);
    cutLin[sideKey(side)] = cuts;
    for (const s of rejoin(cuts, length, closed)) {
      let peak = 0;
      const toe = hw + shoulder + LAYOUT.rockToe;
      if (relief) for (let d = s.from; d <= s.to; d += 2) peak = Math.max(peak, cutProfile(relief, d, side, toe).height);
      if (peak >= rules.rockHeight) {
        const abuts = (d: number): boolean => inSpans(tunnelSpans, wrap(d), length, closed, 2.5);
        if (want('rockFaces')) rockFaces.push({ from: s.from, to: s.to, side, offset: toe, height: peak, abutsStart: abuts(s.from), abutsEnd: abuts(s.to) });
      }
      else if (want('walls')) walls.push({ from: s.from, to: s.to, side, offset: hw + shoulder + LAYOUT.retainingFace, height: clamp(peak + 0.25, 1.1, 3.2), kind: 'retaining' });
    }
    const drops = mergeSpans(spansWhere(profile, (i) => c.drop[i]! >= rules.dropHeight).map((s) => ({ from: s.from - 8, to: s.to + 8 })), 0);
    dropLin[sideKey(side)] = lin(drops);
  }

  // ---------------------------------------------------------------- guardrails
  const guardrails: GuardrailRun[] = [];
  const railLin: Record<'left' | 'right', Span[]> = { left: [], right: [] };
  for (const side of SIDES) {
    interface Tagged extends Span { reason: GuardrailRun['reason'] }
    const wanted: Tagged[] = [];
    for (const b of bends) {
      // the outside of a left bend is the right side
      if (b.radius <= rules.railRadius && b.dir === side) {
        for (const s of lin([{ from: b.from - rules.railLead, to: b.to + rules.railLead }])) wanted.push({ ...s, reason: 'bend' });
      }
    }
    for (const s of dropLin[sideKey(side)]) wanted.push({ ...s, reason: 'drop' });
    for (const v of viaductSpans) {
      for (const s of lin([{ from: v.from - 34, to: v.from }, { from: v.to, to: v.to + 34 }])) wanted.push({ ...s, reason: 'approach' });
    }
    // rails never run where the side is closed by a cut, nor through a structure
    const blocked = [...cutLin[sideKey(side)].map((s) => ({ from: s.from - 2, to: s.to + 2 })), ...structLin];
    const free = subtractSpans(mergeSpans(wanted, rules.railMergeGap), blocked);
    const runs = want('guardrails') ? rejoin(free, length, closed).filter((s) => s.to - s.from >= rules.railMinLength) : [];
    const ownLin: Span[] = [];
    for (const s of runs) {
      // the builder fits a whole number of ~4 m bays along the real edge of this span
      const to = s.to;
      const reason = wanted.find((w) => w.reason === 'drop' && inSpans([w], wrap((s.from + to) / 2), length, closed))
        ? 'drop'
        : wanted.find((w) => w.reason === 'bend' && inSpans([w], wrap((s.from + to) / 2), length, closed)) ? 'bend' : 'approach';
      // an end that meets a structure or a cut is bolted to it; otherwise the end facing the
      // traffic of the nearer lane is turned down and the trailing end gets a rounded piece
      const meets = (d: number): boolean => inStructure(d, 3) || inSpans(cutLin[sideKey(side)], wrap(d), length, closed, 4);
      const approachFromStart = nearSide(1) === side;
      const startTerminal = meets(s.from) ? 'anchor' : approachFromStart ? 'turndown' : 'flare';
      const endTerminal = meets(to) ? 'anchor' : approachFromStart ? 'flare' : 'turndown';
      guardrails.push({ from: s.from, to, side, offset: hw + LAYOUT.railFace, reason, startTerminal, endTerminal });
      ownLin.push(...lin([{ from: s.from, to }]));
    }
    railLin[sideKey(side)] = ownLin;
  }
  const hasRail = (d: number, side: Side, margin = 0): boolean => inSpans(railLin[sideKey(side)], wrap(d), length, false, margin);
  const hasCut = (d: number, side: Side, margin = 0): boolean => inSpans(cutLin[sideKey(side)], wrap(d), length, false, margin);

  // ---------------------------------------------------------------- dry-stone walls
  if (rules.dryStoneWalls && want('walls')) {
    for (const side of SIDES) {
      const wanted = spansWhere(profile, (i) => noise1((i * profile.step) / 85, seed + (side === 1 ? 41 : 67)) > 0.64);
      const blocked = [
        ...cutLin[sideKey(side)], ...dropLin[sideKey(side)], ...structLin, ...railLin[sideKey(side)],
      ].map((s) => ({ from: s.from - 10, to: s.to + 10 }));
      for (const s of rejoin(subtractSpans(wanted, blocked), length, closed)) {
        if (s.to - s.from < 26) continue;
        // a field wall is a stretch, not a boundary for the whole road
        const to = Math.min(s.to, s.from + rules.wallMaxLength);
        walls.push({ from: s.from, to, side, offset: hw + shoulder + LAYOUT.dryStoneWall, height: lerp(0.85, 1.1, hash01(Math.round(s.from), side, 3, seed)), kind: 'drystone' });
      }
    }
  }

  // ---------------------------------------------------------------- kerbs, channels, drains, shoulders
  const kerbs: KerbRun[] = [];
  const drains: DrainItem[] = [];
  const shoulders: ShoulderRun[] = [];
  for (const side of SIDES) {
    for (const s of want('kerbs') ? rejoin(cutLin[sideKey(side)], length, closed) : []) {
      // a dished channel against the pavement, with the kerb at its outer edge
      kerbs.push({ from: s.from, to: s.to, side, offset: hw + LAYOUT.channelWidth, kind: 'concrete', channel: true });
      const count = want('drains') ? Math.max(1, Math.round((s.to - s.from) / 38)) : 0;
      for (let k = 0; k < count; k++) {
        const d = s.from + ((k + 0.5 + (rng() - 0.5) * 0.3) / count) * (s.to - s.from);
        drains.push({ distance: wrap(d), side, offset: hw + LAYOUT.channelWidth / 2, width: LAYOUT.channelWidth + 0.02 });
      }
    }
    for (const b of want('kerbs') ? bends : []) {
      // the inside of a tight bend gets a stone kerb where tyres would otherwise cut the corner
      if (b.radius <= rules.kerbRadius && b.dir === -side) {
        const span = { from: b.from + 2, to: b.to - 2 };
        const free = subtractSpans(lin([span]), [...cutLin[sideKey(side)], ...structLin, ...railLin[sideKey(side)]].map((s) => ({ from: s.from - 1, to: s.to + 1 })));
        for (const s of rejoin(free, length, closed)) if (s.to - s.from >= 10) kerbs.push({ from: s.from, to: s.to, side, offset: hw + LAYOUT.kerbFace, kind: 'stone', channel: false });
      }
    }
    if (!want('shoulders')) continue;
    // gravel under the guardrails, and the odd gravel lay-by strip on a quiet stretch (not in
    // forest, where the verge is leaf litter)
    if (rules.gravelUnderRails) for (const r of guardrails) if (r.side === side) shoulders.push({ from: r.from - 1.5, to: r.to + 1.5, side, offset: hw - 0.08, width: 1.25 });
    if (!rules.laybys) continue;
    const laybys = spansWhere(profile, (i) => noise1((i * profile.step) / 60, seed + (side === 1 ? 211 : 307)) > 0.8);
    const blocked = [...cutLin[sideKey(side)], ...structLin, ...railLin[sideKey(side)]].map((s) => ({ from: s.from - 4, to: s.to + 4 }));
    for (const s of rejoin(subtractSpans(laybys, blocked), length, closed)) {
      if (s.to - s.from >= 12) shoulders.push({ from: s.from, to: Math.min(s.to, s.from + 46), side, offset: hw - 0.08, width: lerp(1.0, 1.7, hash01(Math.round(s.from), side, 5, seed)) });
    }
  }
  // the verge: wherever the paved edge would meet the ground with nothing between, a strip of
  // grit, soil and weeds runs over it (it overlaps the asphalt a little, so the edge is ragged,
  // and runs a couple of metres under the gravel strips' feathered ends, so no gap shows)
  if (rules.verges && want('shoulders')) {
    for (const side of SIDES) {
      const taken = lin([
        ...kerbs.filter((k) => k.side === side).map((k) => ({ from: k.from - 0.4, to: k.to + 0.4 })),
        ...shoulders.filter((s) => s.side === side && s.kind !== 'verge').map((s) => ({ from: s.from + 2, to: s.to - 2 })),
        ...structures.map((s) => ({ from: s.from - 1, to: s.to + 1 })),
      ]);
      for (const s of rejoin(subtractSpans([{ from: 0, to: length }], taken), length, closed)) {
        if (s.to - s.from >= 6) shoulders.push({ from: s.from, to: s.to, side, offset: hw - 0.16, width: VERGE_WIDTH, kind: 'verge' });
      }
    }
  }

  // ---------------------------------------------------------------- signs
  const signs: SignPost[] = [];
  const postsOn = (side: Side): SignPost[] => signs.filter((p) => p.side === side);
  const clearOfPosts = (d: number, side: Side, gap: number): boolean => postsOn(side).every((p) => separation(p.distance, d, length, closed) >= gap);
  /** Adds a post, sliding it away from `slide` direction's obstacles; returns false when no place is free. */
  const addPost = (distance: number, side: Side, offset: number, plates: SignPlate[], bend: number, slide: number, gap = 4): boolean => {
    let d = distance;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (valid(d) && !inStructure(d, 2) && clearOfPosts(wrap(d), side, gap)) {
        signs.push({ distance: wrap(d), side, offset, plates, bend });
        return true;
      }
      d += slide;
    }
    return false;
  };
  const signOffset = (d: number, side: Side, plain: number, behindRail: number): number => hw + (hasRail(d, side, 2) ? behindRail : plain);

  // order of bends along each travel direction, to pair S-bends
  const warned = (b: Bend): boolean => want('signs') && b.radius <= rules.warnRadius && b.angle >= rules.warnMinAngle;
  const warnDistance = clamp(lerp(55, 110, (design - 50) / 50), 45, 130);
  for (const facing of [1, -1] as const) {
    const order = bends.map((b, index) => ({ b, index })).filter((e) => warned(e.b));
    order.sort((p, q) => (facing === 1 ? p.b.from - q.b.from : q.b.to - p.b.to));
    const done = new Set<number>();
    for (let k = 0; k < order.length; k++) {
      const { b, index } = order[k]!;
      if (done.has(index)) continue;
      done.add(index);
      const entry = facing === 1 ? b.from : b.to;
      const seenTurn = (b.dir * facing) as 1 | -1;
      // a following opposite bend close behind makes this a double bend
      let nextE = order[k + 1];
      if (!nextE && closed && order.length > 1) nextE = order[0];
      let double = false;
      if (nextE && !done.has(nextE.index) && nextE.b.dir !== b.dir) {
        const exit = facing === 1 ? b.to : b.from;
        const nextEntry = facing === 1 ? nextE.b.from : nextE.b.to;
        const gap = facing === 1 ? nextEntry - exit : exit - nextEntry;
        const wrapped = closed ? ((gap % length) + length) % length : gap;
        if (wrapped >= 0 && wrapped <= rules.doubleBendGap) {
          double = true;
          done.add(nextE.index);
        }
      }
      const side = nearSide(facing);
      let d = entry - facing * warnDistance;
      if (!closed) {
        // a bend near the end of an open road: warn from as far back as the road allows
        d = clamp(d, 3, length - 3);
        if ((entry - d) * facing < 12) continue;
      }
      const plates: SignPlate[] = [{ kind: double ? 'doubleBend' : 'curve', facing, turn: seenTurn, value: 0 }];
      const tightest = double && nextE ? Math.min(b.radius, nextE.b.radius) : b.radius;
      const speed = advisorySpeed(tightest, design, rules.comfortLatAccel);
      if (speed > 0) plates.push({ kind: 'advisory', facing, turn: 0, value: speed });
      addPost(d, side, signOffset(wrap(d), side, LAYOUT.signPost, LAYOUT.signPostBehindRail), plates, index, -facing * 5);
    }
  }

  // chevron boards round the outside of tight bends, back to back
  bends.forEach((b, index) => {
    if (!want('signs') || b.radius > rules.chevronRadius || b.angle < (22 * Math.PI) / 180) return;
    const side = b.dir as Side;
    // the tight part: where the curvature is at least 55 % of its peak
    const kPeak = 1 / b.radius;
    let a = b.apex, z = b.apex;
    const curvAt = (d: number): number => Math.abs(profile.curvature[Math.round(wrap(d) / profile.step) % profile.n]!);
    while (a - 2 >= b.from && curvAt(a - 2) >= kPeak * 0.55) a -= 2;
    while (z + 2 <= b.to && curvAt(z + 2) >= kPeak * 0.55) z += 2;
    a = Math.max(b.from, a - 6);
    z = Math.min(b.to, z + 6);
    const spacing = clamp(b.radius * 0.24, 7, 18);
    const count = Math.max(3, Math.round((z - a) / spacing) + 1);
    for (let i = 0; i < count; i++) {
      const d = a + ((z - a) * i) / (count - 1);
      const plates: SignPlate[] = [
        { kind: 'chevron', facing: 1, turn: b.dir, value: 0 },
        { kind: 'chevron', facing: -1, turn: (-b.dir) as 1 | -1, value: 0 },
      ];
      addPost(d, side, hw + (hasRail(d, side, 1) ? LAYOUT.chevron + 0.15 : LAYOUT.chevron), plates, index, 1.5, 3);
    }
  });

  // distance markers, read from both directions
  const baseKm = opts.markerBaseKm ?? 3 + Math.floor(hash01(seed, 9) * 38);
  for (let d = rules.markerSpacing / 2, i = 0; want('signs') && rules.markerSpacing > 0 && d < length - 10; d += rules.markerSpacing, i++) {
    const side = nearSide(1);
    const hecto = Math.round(d / 100);
    const value = baseKm * 10 + hecto;
    const plates: SignPlate[] = [
      { kind: 'marker', facing: 1, turn: 0, value },
      { kind: 'marker', facing: -1, turn: 0, value },
    ];
    addPost(d, side, signOffset(d, side, LAYOUT.marker, LAYOUT.signPostBehindRail), plates, -1, 3, 3);
  }

  // ---------------------------------------------------------------- delineators
  const delineators: DelineatorItem[] = [];
  if (want('delineators')) {
    const radiusAt = (d: number): number => {
      const k = Math.abs(profile.curvature[Math.min(profile.n - 1, Math.round(wrap(d) / profile.step) % profile.n)]!);
      return k > 1e-5 ? 1 / k : Infinity;
    };
    // march so that no gap exceeds the spacing its tightest end asks for
    const stations: number[] = [];
    let d = closed ? 0 : 6;
    const end = closed ? length : length - 6;
    while (d < end) {
      stations.push(d);
      let step = delineatorSpacing(radiusAt(d));
      // look ahead: if the road tightens within this step, shorten it
      for (let probe = 2; probe <= step; probe += 2) step = Math.min(step, Math.max(probe, delineatorSpacing(radiusAt(d + probe))));
      d += step;
    }
    // closed roads: even out the last gap
    if (closed && stations.length > 2) {
      const last = stations[stations.length - 1]!;
      if (length - last < 5) stations.pop();
    }
    for (const st of stations) {
      if (inStructure(st, 1)) continue;
      for (const side of SIDES) {
        // step aside from a sign post rather than leave a gap in the line
        for (const shift of [0, 2.6, -2.6, 5.2, -5.2]) {
          const d2 = st + shift;
          if (!valid(d2) || inStructure(d2, 1) || !clearOfPosts(wrap(d2), side, 2.2)) continue;
          const w = wrap(d2);
          const rail = hasRail(w, side);
          delineators.push({ distance: w, side, offset: hw + (rail ? LAYOUT.railFace : LAYOUT.delineator), mount: rail ? 'rail' : 'post' });
          break;
        }
      }
    }
  }

  // ---------------------------------------------------------------- clutter
  const branches: BranchItem[] = [];
  const leafDrifts: LeafDriftItem[] = [];
  const grassTufts: GrassTuftItem[] = [];
  const puddles: PuddleItem[] = [];
  if (amount > 0) {
    const nBranch = amount * rules.branches, nOpen = amount * rules.openDrifts, nTuft = amount * rules.tufts;
    for (const side of SIDES) {
      // fallen branches on the verge
      for (let d = 15 + rng() * 40; want('branches') && nBranch > 0 && d < length - 5; d += (30 + rng() * 60) / nBranch) {
        const offset = rng(), len = rng() * rng(), yaw = rng(), variant = rng(), rank = rng();
        if (inStructure(d, 2)) continue;
        const limit = hasCut(d, side) ? shoulder + LAYOUT.rockToe - 0.5 : hasRail(d, side) ? 3.4 : 2.8;
        const lo = hasRail(d, side) ? LAYOUT.railFace + 0.5 : 0.35;
        if (limit <= lo) continue;
        branches.push({ distance: d, side, offset: hw + lerp(lo, limit, offset), length: lerp(1.0, 2.7, Math.sqrt(len)), yaw: (yaw - 0.5) * Math.PI, variant: Math.floor(variant * 6), rank });
      }
      if (want('leafDrifts')) {
        // leaves pile up against anything that stops the wind
        for (const r of guardrails) {
          if (r.side !== side) continue;
          for (let d = r.from + 2 + rng() * 6; d < r.to - 2; d += (7 + rng() * 9) / amount) {
            leafDrifts.push({ distance: wrap(d), side, offset: r.offset + 0.12, length: lerp(1.4, 4.2, rng()), width: lerp(0.45, 0.95, rng()), against: 'rail', rank: rng() });
          }
        }
        for (const k of kerbs) {
          if (k.side !== side) continue;
          for (let d = k.from + 1 + rng() * 5; d < k.to - 1; d += (6 + rng() * 8) / amount) {
            const width = lerp(0.3, 0.55, rng());
            // the heap fills the angle of the kerb: its outer edge is the kerb's face
            const drift: LeafDriftItem = { distance: wrap(d), side, offset: k.offset - width / 2, length: lerp(1.8, 5.5, rng()), width, against: 'kerb', edge: k.offset, channel: k.channel, rank: rng() };
            // water carries the leaves to the grates but the grates themselves stay clear enough to see
            if (drains.some((g) => g.side === side && separation(g.distance, drift.distance, length, closed) < drift.length / 2 + 0.9)) continue;
            leafDrifts.push(drift);
          }
        }
        for (const w of walls) {
          if (w.side !== side) continue;
          for (let d = w.from + 1 + rng() * 6; d < w.to - 1; d += (8 + rng() * 10) / amount) {
            const width = lerp(0.5, 1.0, rng());
            leafDrifts.push({ distance: wrap(d), side, offset: w.offset - width / 2, length: lerp(1.5, 4.5, rng()), width, against: 'wall', edge: w.offset, rank: rng() });
            if (rng() < 0.8 && want('grassTufts')) grassTufts.push({ distance: wrap(d + 1.5 + rng() * 3), side, offset: w.offset - 0.12, size: lerp(0.28, 0.6, rng()), dry: rng(), rank: rng() });
          }
        }
        for (let d = rng() * 30; nOpen > 0 && d < length; d += (22 + rng() * 40) / nOpen) {
          const offset = rng(), len = rng(), width = rng(), rank = rng();
          if (inStructure(d, 1) || hasCut(d, side) || hasRail(d, side)) continue;
          leafDrifts.push({ distance: d, side, offset: hw + lerp(-0.25, 0.7, offset), length: lerp(1.2, 3.6, len), width: lerp(0.5, 1.1, width), against: 'open', rank });
        }
      }
      // tufts along the edge of the verge
      for (let d = rng() * 8; want('grassTufts') && nTuft > 0 && d < length; d += (3.5 + rng() * 9) / nTuft) {
        const where = rng(), wide = rng() * rng(), size = rng(), dry = rng(), rank = rng();
        if (inStructure(d, 1)) continue;
        const cut = hasCut(d, side);
        const off = cut ? shoulder + LAYOUT.rockToe - lerp(0.05, 0.4, where) : lerp(0.25, 2.2, wide);
        grassTufts.push({ distance: d, side, offset: hw + off, size: lerp(0.22, 0.62, size), dry: clamp(dry * 1.2 - 0.1, 0, 1), rank });
      }
    }
    if (want('grassTufts')) {
      // tufts at the foot of sign posts and delineators
      for (const p of signs) if (rng() < 0.75) grassTufts.push({ distance: p.distance, side: p.side, offset: p.offset + (rng() - 0.5) * 0.25, size: lerp(0.3, 0.6, rng()), dry: rng(), rank: rng() });
      for (const p of delineators) if (p.mount === 'post' && rng() < 0.45) grassTufts.push({ distance: p.distance + (rng() - 0.5) * 0.3, side: p.side, offset: p.offset + 0.1 + rng() * 0.15, size: lerp(0.2, 0.45, rng()), dry: rng(), rank: rng() });
    }

    // standing water: in sags, and along the low edge now and then. The same at every quality
    // tier (the car feels it), and not scaled with the rest of the clutter.
    for (let i = 1; want('puddles') && i < profile.n - 1; i++) {
      const sag = profile.grade[i - 1]! < -0.004 && profile.grade[i + 1]! > 0.004;
      const lucky = hash01(i, 77, 0, seed) < 0.012;
      if (!sag && !lucky) continue;
      const d = i * profile.step;
      if (tunnelSpans.length && inSpans(tunnelSpans, d, length, closed, 2)) continue;
      const count = sag ? 2 : 1;
      for (let k = 0; k < count; k++) {
        const edge = hash01(i, k, 1, seed) < 0.5 ? 1 : -1;
        // water gathers at the paved edge, below the crown
        const lateral = edge * (hw - lerp(0.35, 1.25, hash01(i, k, 2, seed)));
        puddles.push({
          distance: wrap(d + (hash01(i, k, 3, seed) - 0.5) * 6),
          lateral,
          length: lerp(1.8, 6.5, hash01(i, k, 4, seed)),
          width: lerp(0.5, 1.5, hash01(i, k, 5, seed)),
          seed: Math.floor(hash01(i, k, 6, seed) * 65536),
        });
      }
    }
  }

  return {
    seed, length, closed, halfWidth: hw, driveSide: rightHand ? 'right' : 'left', scene,
    bends, guardrails, kerbs, shoulders, drains, signs, delineators, rockFaces, walls, viaducts, tunnels,
    clutter: { branches, leafDrifts, grassTufts, puddles },
  };
}

/** A strip of ground a dressing structure occupies: keep trees, cover and terrain detail out of it. */
export interface OccupiedStrip extends Span {
  side: Side;
  /** metres from the centre line */
  inner: number;
  outer: number;
  kind: 'rockFace' | 'wall' | 'guardrail' | 'viaduct' | 'tunnel';
}

/** Ground the planned structures stand on, for the world's forest and ground cover to avoid. */
export function occupiedStrips(plan: DressingPlan): OccupiedStrip[] {
  const out: OccupiedStrip[] = [];
  for (const r of plan.rockFaces) out.push({ from: r.from, to: r.to, side: r.side, inner: r.offset - 0.6, outer: r.offset + r.height / CUT_FACE_SLOPE + 3.5, kind: 'rockFace' });
  for (const w of plan.walls) out.push({ from: w.from, to: w.to, side: w.side, inner: w.offset - 0.4, outer: w.offset + (w.kind === 'drystone' ? 1.0 : 1.6), kind: 'wall' });
  for (const g of plan.guardrails) out.push({ from: g.from, to: g.to, side: g.side, inner: g.offset - 0.2, outer: g.offset + 0.7, kind: 'guardrail' });
  for (const side of [1, -1] as const) {
    for (const v of plan.viaducts) out.push({ from: v.from - 4, to: v.to + 4, side, inner: 0, outer: plan.halfWidth + 6, kind: 'viaduct' });
    for (const t of plan.tunnels) out.push({ from: t.from - 6, to: t.to + 6, side, inner: 0, outer: plan.halfWidth + 9, kind: 'tunnel' });
  }
  return out;
}

/** The part of [a, b] inside the window, trying the span as it is and shifted a road length either way (closed roads). */
function clipSpan<T extends Span>(item: T, window: Span, length: number, closed: boolean): (T & { cutStart: boolean; cutEnd: boolean })[] {
  const out: (T & { cutStart: boolean; cutEnd: boolean })[] = [];
  for (const shift of closed ? [0, length, -length] : [0]) {
    const from = Math.max(item.from + shift, window.from), to = Math.min(item.to + shift, window.to);
    if (to - from < 2) continue;
    out.push({ ...item, from, to, cutStart: from > item.from + shift + 1e-6, cutEnd: to < item.to + shift - 1e-6 });
  }
  return out;
}

/**
 * The part of a plan between two distances, for building a long road a stretch at a time: runs
 * are cut at the window's ends (a cut guardrail stops flush, a cut rock face keeps its height and
 * its strata, so the piece in the next window carries on from it), point items are kept when
 * they stand inside, and a viaduct or tunnel is kept whole by the window that holds its start.
 * On a closed road the window may run past the road's length. The result's `window` records the
 * stretch; its puddle mask covers just that.
 */
export function clipPlan(plan: DressingPlan, window: Span): DressingPlan {
  const { length, closed } = plan;
  if (!(window.to > window.from)) throw new Error(`dressing: the window ${window.from}–${window.to} is empty`);
  const inside = (d: number): boolean => {
    for (const shift of closed ? [0, length, -length] : [0]) if (d + shift >= window.from && d + shift < window.to) return true;
    return false;
  };
  const strip = <T extends Span>(x: T & { cutStart: boolean; cutEnd: boolean }): T => {
    const { cutStart: _a, cutEnd: _b, ...rest } = x;
    return rest as unknown as T;
  };
  return {
    ...plan,
    window: { from: window.from, to: window.to },
    guardrails: plan.guardrails.flatMap((g) => clipSpan(g, window, length, closed).map((c) => ({ ...strip<GuardrailRun>(c), startTerminal: c.cutStart ? 'anchor' as const : g.startTerminal, endTerminal: c.cutEnd ? 'anchor' as const : g.endTerminal }))),
    kerbs: plan.kerbs.flatMap((k) => clipSpan(k, window, length, closed).map((c) => strip<KerbRun>(c))),
    shoulders: plan.shoulders.flatMap((k) => clipSpan(k, window, length, closed).map((c) => strip<ShoulderRun>(c))),
    walls: plan.walls.flatMap((k) => clipSpan(k, window, length, closed).map((c) => strip<WallRun>(c))),
    rockFaces: plan.rockFaces.flatMap((r) => clipSpan(r, window, length, closed).map((c) => ({
      ...strip<RockFaceRun>(c),
      abutsStart: c.cutStart ? true : r.abutsStart, abutsEnd: c.cutEnd ? true : r.abutsEnd,
      key: r.key ?? r.from, pivot: r.pivot ?? (r.from + r.to) / 2,
    }))),
    drains: plan.drains.filter((x) => inside(x.distance)),
    signs: plan.signs.filter((x) => inside(x.distance)),
    delineators: plan.delineators.filter((x) => inside(x.distance)),
    viaducts: plan.viaducts.filter((x) => inside(x.from)),
    tunnels: plan.tunnels.filter((x) => inside(x.from)),
    clutter: {
      branches: plan.clutter.branches.filter((x) => inside(x.distance)),
      leafDrifts: plan.clutter.leafDrifts.filter((x) => inside(x.distance)),
      grassTufts: plan.clutter.grassTufts.filter((x) => inside(x.distance)),
      puddles: plan.clutter.puddles.filter((x) => inside(x.distance)),
    },
  };
}
