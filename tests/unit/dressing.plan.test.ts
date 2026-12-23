import { describe, expect, it } from 'vitest';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { advisorySpeed, clipPlan, createDressingPlan, cutProfile, delineatorSpacing, DELINEATOR_MAX_SPACING, LAYOUT, MIN_TUNNEL, MIN_VIADUCT, occupiedStrips, PLAN_RULES, RAIL_BAY, SCENE_RULES } from '../../src/dressing/plan';
import { createDevRoad, createSyntheticRoad, DEV_ROAD_FEATURES } from '../../src/dressing/synthetic-road';
import { createRoadPath } from '../../src/world';
import { createHillsideRelief, reliefFromGround } from '../../src/dressing/relief';
import { edgeLength, findBends, inSpans, linearise, mergeSpans, rejoin, RoadSurface, sampleRoadProfile, separation, stationsAlongEdge, subtractSpans } from '../../src/dressing/road-profile';
import type { Bend, DressingPlan, Facing, Side, Span } from '../../src/dressing/types';

const road = createDevRoad();
const SEED = 4242;
/** The dev road is a mountain road: the fullest rules. */
const MOUNTAIN = { scene: 'mountain' } as const;

/** Distance from `from` to `to` travelling in `facing` (wrapping on closed roads). */
const ahead = (from: number, to: number, facing: Facing, length: number, closed: boolean): number => {
  const d = (to - from) * facing;
  return closed ? ((d % length) + length) % length : d;
};

const covered = (spans: readonly Span[], d: number, plan: DressingPlan): boolean => inSpans(spans, d, plan.length, plan.closed);

describe('road profile and bends', () => {
  const profile = sampleRoadProfile(road, 2);
  const bends = findBends(profile);

  it('samples the whole road with signed curvature (positive = left)', () => {
    expect(profile.length).toBeCloseTo(1200, 6);
    expect(profile.n * profile.step).toBeGreaterThan(1190);
    // inside the R150 left bend and the R95 right bend
    expect(profile.curvature[Math.round(130 / profile.step)]!).toBeCloseTo(1 / 150, 3);
    expect(profile.curvature[Math.round(275 / profile.step)]!).toBeCloseTo(-1 / 95, 3);
    expect(Math.abs(profile.curvature[Math.round(600 / profile.step)]!)).toBeLessThan(1e-4);
  });

  it('finds the five bends in order with their direction and radius', () => {
    expect(bends.map((b) => b.dir)).toEqual([1, -1, 1, -1, 1]);
    const radii = bends.map((b) => b.radius);
    expect(radii[0]!).toBeGreaterThan(140);
    expect(radii[0]!).toBeLessThan(165);
    expect(radii[2]!).toBeGreaterThan(44);
    expect(radii[2]!).toBeLessThan(50);
    for (const b of bends) {
      expect(b.from).toBeLessThan(b.apex);
      expect(b.apex).toBeLessThan(b.to);
      expect(b.angle).toBeGreaterThan(0.3);
    }
    // the tight bend turns about a quarter circle
    expect(bends[2]!.angle).toBeGreaterThan(1.3);
    expect(bends[2]!.angle).toBeLessThan(1.8);
  });

  it('ignores a straight road and tiny kinks', () => {
    const straight = createSyntheticRoad({ segments: [{ length: 300 }] });
    expect(findBends(sampleRoadProfile(straight))).toEqual([]);
    const kink = createSyntheticRoad({ segments: [{ length: 100 }, { length: 20, radius: 200 }, { length: 100 }] });
    expect(findBends(sampleRoadProfile(kink))).toEqual([]);
  });

  it('joins a bend across the seam of a closed road', () => {
    const r = 60;
    const loop = createSyntheticRoad({ segments: [{ length: Math.PI * 2 * r, radius: r, ease: 0 }], closed: true });
    const loopBends = findBends(sampleRoadProfile(loop));
    expect(loopBends).toHaveLength(1);
    expect(loopBends[0]!.to - loopBends[0]!.from).toBeGreaterThan(loop.length - 5);
    expect(loopBends[0]!.radius).toBeCloseTo(r, 0);
  });
});

describe('stations along an offset edge', () => {
  const surface = new RoadSurface(road);

  it('keeps posts a bay apart along the rail on both sides of a tight bend', () => {
    for (const side of [1, -1] as const) {
      const offset = 3.8;
      const st = stationsAlongEdge(surface, side, offset, 400, 480, RAIL_BAY);
      expect(st.length).toBeGreaterThan(15);
      const pts = st.map((d) => {
        const s = road.sample(d);
        return { x: s.position.x + s.right.x * side * offset, z: s.position.z + s.right.z * side * offset };
      });
      for (let i = 1; i < pts.length; i++) {
        const chord = Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.z - pts[i - 1]!.z);
        // chord of a 4 m arc on a ~42–50 m radius is within a few millimetres of 4 m
        expect(chord).toBeGreaterThan(3.9);
        expect(chord).toBeLessThan(4.02);
      }
    }
    // the outside of the left bend (right side) is longer than the inside
    expect(edgeLength(surface, 1, 3.8, 400, 480)).toBeGreaterThan(edgeLength(surface, -1, 3.8, 400, 480) + 5);
  });

  it('starts at `from` and never passes `to`', () => {
    const st = stationsAlongEdge(surface, 1, 3.8, 100, 131, 4);
    expect(st[0]).toBe(100);
    expect(st[st.length - 1]!).toBeLessThanOrEqual(131);
    expect(st[st.length - 1]!).toBeGreaterThan(125);
  });
});

describe('span arithmetic', () => {
  it('merges, subtracts and re-joins across a closed seam', () => {
    expect(mergeSpans([{ from: 10, to: 20 }, { from: 22, to: 30 }, { from: 50, to: 60 }], 5)).toEqual([{ from: 10, to: 30 }, { from: 50, to: 60 }]);
    expect(subtractSpans([{ from: 0, to: 100 }], [{ from: 20, to: 30 }, { from: 90, to: 120 }])).toEqual([{ from: 0, to: 20 }, { from: 30, to: 90 }]);
    const lin = linearise([{ from: 980, to: 1030 }], 1000, true);
    expect(lin).toEqual([{ from: 980, to: 1000 }, { from: 0, to: 30 }]);
    expect(rejoin(lin, 1000, true)).toEqual([{ from: 980, to: 1030 }]);
    expect(linearise([{ from: -20, to: 30 }], 1000, false)).toEqual([{ from: 0, to: 30 }]);
    expect(separation(990, 10, 1000, true)).toBe(20);
    expect(separation(990, 10, 1000, false)).toBe(980);
    expect(inSpans([{ from: 980, to: 1030 }], 10, 1000, true)).toBe(true);
    expect(inSpans([{ from: 980, to: 1030 }], 10, 1000, false)).toBe(false);
  });
});

describe('rules', () => {
  it('delineators are 25 m apart on straights and closer in bends', () => {
    expect(delineatorSpacing(Infinity)).toBe(DELINEATOR_MAX_SPACING);
    expect(delineatorSpacing(1000)).toBe(DELINEATOR_MAX_SPACING);
    expect(delineatorSpacing(100)).toBeLessThan(17);
    expect(delineatorSpacing(46)).toBeLessThan(11);
    expect(delineatorSpacing(10)).toBe(6);
    expect(delineatorSpacing(60)).toBeLessThan(delineatorSpacing(120));
  });

  it('advisory speeds are whole tens, only where the bend is slow', () => {
    expect(advisorySpeed(46, 70)).toBe(30);
    expect(advisorySpeed(95, 70)).toBe(50);
    expect(advisorySpeed(400, 70)).toBe(0);
    expect(advisorySpeed(8, 70)).toBe(20);
  });
});

describe('plan from curvature alone', () => {
  const plan = createDressingPlan(road, SEED, MOUNTAIN);

  it('is deterministic for a seed and changes with it', () => {
    expect(createDressingPlan(road, SEED, MOUNTAIN)).toEqual(plan);
    expect(plan.scene).toBe('mountain');
    const other = createDressingPlan(road, SEED + 1, MOUNTAIN);
    expect(other.guardrails).toEqual(plan.guardrails);
    expect(other.clutter.branches).not.toEqual(plan.clutter.branches);
  });

  it('has no cuts, drops or structures without relief', () => {
    expect(plan.rockFaces).toEqual([]);
    expect(plan.viaducts).toEqual([]);
    expect(plan.tunnels).toEqual([]);
    expect(plan.walls.every((w) => w.kind === 'drystone')).toBe(true);
    expect(plan.guardrails.every((g) => g.reason === 'bend')).toBe(true);
  });

  it('puts a guardrail round the outside of every bend tighter than the rule', () => {
    const tight = plan.bends.filter((b) => b.radius <= PLAN_RULES.railRadius);
    expect(tight.length).toBeGreaterThanOrEqual(4);
    for (const b of tight) {
      const outside = b.dir as Side;
      const rails = plan.guardrails.filter((g) => g.side === outside);
      for (let d = b.from; d <= b.to; d += 4) expect(covered(rails, d, plan), `bend at ${b.apex.toFixed(0)} m, d=${d}`).toBe(true);
      // and not on the inside because of this bend
      const inside = plan.guardrails.filter((g) => g.side === -outside);
      expect(covered(inside, b.apex, plan)).toBe(false);
    }
    // the gentle R150 bend is left alone
    const gentle = plan.bends.find((b) => b.radius > PLAN_RULES.railRadius)!;
    expect(covered(plan.guardrails.filter((g) => g.side === gentle.dir), gentle.apex, plan)).toBe(false);
  });

  it('builds rails long enough, without overlaps on a side', () => {
    expect(plan.guardrails.length).toBeGreaterThan(0);
    for (const g of plan.guardrails) {
      const len = g.to - g.from;
      expect(len).toBeGreaterThanOrEqual(PLAN_RULES.railMinLength);
      expect(g.offset).toBeCloseTo(plan.halfWidth + LAYOUT.railFace, 9);
      expect(g.from).toBeGreaterThanOrEqual(0);
      expect(g.to).toBeLessThanOrEqual(plan.length);
    }
    for (const side of [1, -1] as const) {
      const rails = plan.guardrails.filter((g) => g.side === side).sort((a, b) => a.from - b.from);
      for (let i = 1; i < rails.length; i++) expect(rails[i]!.from).toBeGreaterThan(rails[i - 1]!.to);
    }
  });

  it('turns the end down that faces the nearer lane and rounds the other', () => {
    for (const g of plan.guardrails) {
      // right-hand traffic: the right side is approached from `from`, the left side from `to`
      if (g.side === 1) expect([g.startTerminal, g.endTerminal]).toEqual(['turndown', 'flare']);
      else expect([g.startTerminal, g.endTerminal]).toEqual(['flare', 'turndown']);
    }
  });

  it('warns of every real bend ahead of it, for both directions, on the driver side', () => {
    const warned = plan.bends.map((b, index) => ({ b, index })).filter((e) => e.b.radius <= PLAN_RULES.warnRadius && e.b.angle >= PLAN_RULES.warnMinAngle);
    expect(warned.length).toBe(5);
    for (const facing of [1, -1] as const) {
      for (const { b } of warned) {
        const entry = facing === 1 ? b.from : b.to;
        const candidates = plan.signs.filter((p) => p.plates.some((pl) => (pl.kind === 'curve' || pl.kind === 'doubleBend') && pl.facing === facing));
        // the nearest warning before the bend, in travel order
        const before = candidates.map((p) => ahead(p.distance, entry, facing, plan.length, plan.closed)).filter((d) => d > 0);
        expect(before.length, `no warning before bend at ${b.apex.toFixed(0)} m for facing ${facing}`).toBeGreaterThan(0);
        expect(Math.min(...before)).toBeLessThan(420);
        expect(Math.min(...before)).toBeGreaterThan(20);
      }
    }
    for (const p of plan.signs) {
      for (const pl of p.plates) {
        if (pl.kind !== 'curve' && pl.kind !== 'doubleBend') continue;
        // right-hand traffic keeps right: forward traffic reads signs on side +1
        expect(p.side).toBe(pl.facing);
        expect(pl.turn === 1 || pl.turn === -1).toBe(true);
      }
    }
  });

  it('points single-bend warnings the way the driver will turn', () => {
    for (const p of plan.signs) {
      for (const pl of p.plates) {
        if (pl.kind !== 'curve') continue;
        const b = plan.bends[p.bend]!;
        expect(pl.turn).toBe(b.dir * pl.facing);
        const entry = pl.facing === 1 ? b.from : b.to;
        const d = ahead(p.distance, entry, pl.facing, plan.length, plan.closed);
        expect(d).toBeGreaterThan(30);
        expect(d).toBeLessThan(160);
      }
    }
  });

  it('signs the left-right pair at the start as a double bend, once per direction', () => {
    const doubles = plan.signs.flatMap((p) => p.plates.filter((pl) => pl.kind === 'doubleBend').map((pl) => ({ p, pl })));
    expect(doubles.filter((e) => e.pl.facing === 1).length).toBeGreaterThanOrEqual(1);
    const first = doubles.filter((e) => e.pl.facing === 1).sort((a, b) => a.p.distance - b.p.distance)[0]!;
    // forward: left first (R150), then right (R95)
    expect(first.pl.turn).toBe(1);
    expect(first.p.distance).toBeLessThan(plan.bends[0]!.from);
  });

  it('adds advisory speeds in tens beneath warnings for slow bends', () => {
    const adv = plan.signs.flatMap((p) => p.plates.filter((pl) => pl.kind === 'advisory').map((pl) => ({ p, pl })));
    expect(adv.length).toBeGreaterThanOrEqual(2);
    for (const { p, pl } of adv) {
      expect(pl.value % 10).toBe(0);
      expect(pl.value).toBeGreaterThanOrEqual(20);
      expect(pl.value).toBeLessThanOrEqual(60);
      // shares its post with the warning it qualifies, facing the same traffic
      expect(p.plates.some((o) => (o.kind === 'curve' || o.kind === 'doubleBend') && o.facing === pl.facing)).toBe(true);
    }
    // the R46 bend is a 30
    const tight = plan.bends.findIndex((b) => b.radius < 50);
    expect(plan.signs.some((p) => p.bend === tight && p.plates.some((pl) => pl.kind === 'advisory' && pl.value === 30))).toBe(true);
  });

  it('lines the outside of tight bends with chevrons, back to back', () => {
    const chev = plan.signs.filter((p) => p.plates.some((pl) => pl.kind === 'chevron'));
    expect(chev.length).toBeGreaterThanOrEqual(6);
    for (const p of chev) {
      const b = plan.bends[p.bend]!;
      expect(b.radius).toBeLessThanOrEqual(PLAN_RULES.chevronRadius);
      expect(p.side).toBe(b.dir); // outside of the bend
      expect(p.distance).toBeGreaterThanOrEqual(b.from - 1);
      expect(p.distance).toBeLessThanOrEqual(b.to + 14);
      expect(p.plates.map((pl) => pl.facing).sort()).toEqual([-1, 1]);
      for (const pl of p.plates) expect(pl.turn).toBe(b.dir * pl.facing);
    }
    // none on the gentle bends
    const gentle = plan.bends.findIndex((b) => b.radius > PLAN_RULES.chevronRadius);
    expect(chev.some((p) => p.bend === gentle)).toBe(false);
    // spacing inside the tight bend is close
    const tight = plan.bends.findIndex((b) => b.radius < 50);
    const ds = chev.filter((p) => p.bend === tight).map((p) => p.distance).sort((a, b) => a - b);
    for (let i = 1; i < ds.length; i++) expect(ds[i]! - ds[i - 1]!).toBeLessThan(19);
  });

  it('places a distance marker every 200 m that both directions can read', () => {
    const markers = plan.signs.filter((p) => p.plates.some((pl) => pl.kind === 'marker')).sort((a, b) => a.distance - b.distance);
    expect(markers.length).toBe(6);
    for (let i = 1; i < markers.length; i++) {
      expect(markers[i]!.distance - markers[i - 1]!.distance).toBeGreaterThan(170);
      expect(markers[i]!.distance - markers[i - 1]!.distance).toBeLessThan(230);
      expect(markers[i]!.plates[0]!.value).toBe(markers[i - 1]!.plates[0]!.value + 2);
    }
    for (const m of markers) expect(m.plates.map((pl) => pl.facing).sort()).toEqual([-1, 1]);
  });

  it('keeps delineator pairs within 25 m and closes them up in bends', () => {
    for (const side of [1, -1] as const) {
      const ds = plan.delineators.filter((d) => d.side === side).map((d) => d.distance).sort((a, b) => a - b);
      expect(ds.length).toBeGreaterThan(45);
      // a post that steps aside from a sign moves at most 5.2 m
      for (let i = 1; i < ds.length; i++) expect(ds[i]! - ds[i - 1]!).toBeLessThanOrEqual(DELINEATOR_MAX_SPACING + 10.5);
      const gaps = ds.slice(1).map((d, i) => d - ds[i]!);
      expect(gaps.filter((g) => g > DELINEATOR_MAX_SPACING + 1e-6).length).toBeLessThanOrEqual(6);
    }
    const tight = plan.bends.find((b) => b.radius < 50)!;
    const inBend = plan.delineators.filter((d) => d.side === 1 && d.distance > tight.from + 20 && d.distance < tight.to - 20).map((d) => d.distance).sort((a, b) => a - b);
    expect(inBend.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < inBend.length; i++) expect(inBend[i]! - inBend[i - 1]!).toBeLessThan(22);
    // straight: the full 25 m
    const straight = plan.delineators.filter((d) => d.side === 1 && d.distance > 540 && d.distance < 660).map((d) => d.distance).sort((a, b) => a - b);
    expect(Math.max(...straight.slice(1).map((d, i) => d - straight[i]!))).toBeCloseTo(DELINEATOR_MAX_SPACING, 6);
  });

  it('clips reflectors to the rail where there is one and stands posts elsewhere', () => {
    for (const d of plan.delineators) {
      const rail = covered(plan.guardrails.filter((g) => g.side === d.side), d.distance, plan);
      expect(d.mount).toBe(rail ? 'rail' : 'post');
      expect(d.offset).toBeCloseTo(plan.halfWidth + (rail ? LAYOUT.railFace : LAYOUT.delineator), 9);
    }
  });

  it('never stands two posts on top of each other', () => {
    for (const side of [1, -1] as const) {
      const posts = plan.signs.filter((p) => p.side === side);
      for (let i = 0; i < posts.length; i++) {
        for (let j = i + 1; j < posts.length; j++) expect(separation(posts[i]!.distance, posts[j]!.distance, plan.length, plan.closed)).toBeGreaterThanOrEqual(3);
        for (const d of plan.delineators.filter((x) => x.side === side)) {
          expect(separation(posts[i]!.distance, d.distance, plan.length, plan.closed)).toBeGreaterThanOrEqual(2.2);
        }
      }
    }
  });

  it('keeps items on the road and on their own side of it', () => {
    const hw = plan.halfWidth;
    for (const p of plan.signs) {
      expect(p.offset).toBeGreaterThan(hw + 0.9);
      expect(p.distance).toBeGreaterThanOrEqual(0);
      expect(p.distance).toBeLessThanOrEqual(plan.length);
    }
    for (const b of plan.clutter.branches) expect(b.offset).toBeGreaterThan(hw);
    for (const p of plan.clutter.puddles) {
      expect(Math.abs(p.lateral)).toBeLessThan(hw);
      expect(Math.abs(p.lateral) + p.width / 2).toBeLessThan(hw + 0.6);
    }
    for (const s of plan.shoulders) expect(s.width).toBeGreaterThan(0.8);
  });

  it('scales clutter with its option and can switch it off', () => {
    const none = createDressingPlan(road, SEED, { ...MOUNTAIN, clutter: 0 });
    expect(none.clutter.branches).toEqual([]);
    expect(none.clutter.leafDrifts).toEqual([]);
    expect(none.clutter.grassTufts).toEqual([]);
    expect(none.clutter.puddles).toEqual([]);
    const more = createDressingPlan(road, SEED, { ...MOUNTAIN, clutter: 2 });
    expect(more.clutter.grassTufts.length).toBeGreaterThan(plan.clutter.grassTufts.length * 1.4);
    expect(more.guardrails).toEqual(plan.guardrails);
    // standing water is part of the road, not of the dressing's detail: it does not scale
    expect(more.clutter.puddles).toEqual(plan.clutter.puddles);
  });

  it('ranks its clutter, so a quality tier can keep a share of it', () => {
    const all = [...plan.clutter.branches, ...plan.clutter.leafDrifts, ...plan.clutter.grassTufts];
    expect(all.length).toBeGreaterThan(200);
    for (const item of all) {
      expect(item.rank).toBeGreaterThanOrEqual(0);
      expect(item.rank).toBeLessThan(1);
    }
    // ranks are spread evenly: about a third of the items lie below a third
    const low = all.filter((i) => i.rank < 1 / 3).length / all.length;
    expect(low).toBeGreaterThan(0.25);
    expect(low).toBeLessThan(0.42);
    // heaps against a kerb or a wall know where its face is
    for (const l of plan.clutter.leafDrifts) {
      if (l.against === 'kerb' || l.against === 'wall') expect(l.edge).toBeCloseTo(l.offset + l.width / 2, 9);
    }
  });

  it('mirrors for left-hand traffic', () => {
    const lh = createDressingPlan(road, SEED, { ...MOUNTAIN, driveSide: 'left' });
    for (const p of lh.signs) {
      for (const pl of p.plates) if (pl.kind === 'curve' || pl.kind === 'doubleBend') expect(p.side).toBe(-pl.facing);
    }
    for (const g of lh.guardrails) {
      if (g.side === 1) expect([g.startTerminal, g.endTerminal]).toEqual(['flare', 'turndown']);
    }
    // guardrails follow geometry, not the rule of the road
    expect(lh.guardrails.map((g) => [g.side, g.from, g.to])).toEqual(plan.guardrails.map((g) => [g.side, g.from, g.to]));
  });
});

describe('plan on a hillside with a viaduct and a tunnel', () => {
  const { viaduct, tunnel } = DEV_ROAD_FEATURES;
  // uphill to the right for the first 500 m, level round the valley, uphill to the left after it
  const crossSlope = (d: number): number => (d < 470 ? 0.62 : d < 700 ? 0 : d < 830 ? -0.6 : d < 960 ? 0 : -0.55);
  const relief = createHillsideRelief(road, SEED, { crossSlope, valleys: [{ ...viaduct, depth: 20 }], ridges: [{ ...tunnel, cover: 12 }] });
  const plan = createDressingPlan(road, SEED, { ...MOUNTAIN, relief, viaducts: [viaduct], tunnels: [tunnel] });

  it('models a bench with a cut above and a drop below', () => {
    const hw = road.halfWidth;
    // under the pavement the ground is kept below the road surface
    expect(relief.heightAt(200, 0)).toBeCloseTo(-0.32, 2);
    expect(relief.heightAt(200, hw + 1)).toBeLessThan(0);
    expect(relief.heightAt(200, hw + 1)).toBeGreaterThan(-0.3);
    expect(relief.heightAt(200, hw + 5)).toBeGreaterThan(3);
    expect(relief.heightAt(200, -(hw + 6))).toBeLessThan(-2);
    expect(relief.heightAt(600, 0)).toBeLessThan(-15);
    expect(relief.heightAt(893, 0)).toBeGreaterThan(8);
    const c = cutProfile(relief, 200, 1, hw + 1.2 + LAYOUT.rockToe);
    expect(c.height).toBeGreaterThan(3.2);
    expect(c.height).toBeLessThan(14);
    expect(c.depth).toBeGreaterThan(0.6);
    expect(cutProfile(relief, 200, -1, hw + 1.2 + LAYOUT.rockToe).height).toBe(0);
  });

  it('the ground sampler agrees with the probe', () => {
    const s = road.sample(250);
    const lat = 9;
    const x = s.position.x + s.right.x * lat, z = s.position.z + s.right.z * lat;
    expect(relief.ground(x, z)).toBeCloseTo(s.position.y + relief.heightAt(250, lat), 1);
    const probe = reliefFromGround(road, relief.ground);
    expect(probe.heightAt(250, lat)).toBeCloseTo(relief.heightAt(250, lat), 1);
  });

  it('puts rock faces on the uphill side and rails on the downhill side', () => {
    expect(plan.rockFaces.length).toBeGreaterThanOrEqual(2);
    for (const r of plan.rockFaces) {
      expect(r.height).toBeGreaterThanOrEqual(PLAN_RULES.rockHeight);
      expect(r.to - r.from).toBeGreaterThanOrEqual(10);
      const mid = (r.from + r.to) / 2;
      // on the hillside the face is on the uphill side; on level ground it is a portal cutting
      if (crossSlope(mid) !== 0) expect(Math.sign(crossSlope(mid))).toBe(r.side);
      else expect(Math.min(Math.abs(mid - tunnel.from), Math.abs(mid - tunnel.to))).toBeLessThan(30);
    }
    // the road runs up to each portal between two rock faces
    for (const side of [1, -1] as const) {
      const faces = plan.rockFaces.filter((r) => r.side === side);
      expect(covered(faces, tunnel.from - 8, plan), `cutting before the tunnel, side ${side}`).toBe(true);
      expect(covered(faces, tunnel.to + 8, plan), `cutting after the tunnel, side ${side}`).toBe(true);
    }
    // sampled along the hillside stretch: the low side always has a rail, the high side a face
    for (let d = 40; d < 440; d += 10) {
      expect(covered(plan.guardrails.filter((g) => g.side === -1), d, plan), `rail at ${d}`).toBe(true);
      expect(covered(plan.rockFaces.filter((r) => r.side === 1), d, plan), `rock at ${d}`).toBe(true);
    }
    expect(plan.guardrails.some((g) => g.reason === 'drop')).toBe(true);
  });

  it('never runs a rail along a cut or through a structure', () => {
    for (const g of plan.guardrails) {
      const cuts = [...plan.rockFaces, ...plan.walls.filter((w) => w.kind === 'retaining')].filter((c) => c.side === g.side);
      for (let d = g.from; d <= g.to; d += 2) {
        expect(covered(cuts, d, plan), `rail over cut at ${d}`).toBe(false);
        expect(d > viaduct.from + 0.5 && d < viaduct.to - 0.5).toBe(false);
        expect(d > tunnel.from + 0.5 && d < tunnel.to - 0.5).toBe(false);
      }
    }
  });

  it('leads rails up to both ends of the viaduct and bolts them to it', () => {
    for (const side of [1, -1] as const) {
      const rails = plan.guardrails.filter((g) => g.side === side);
      const before = rails.find((g) => Math.abs(g.to - viaduct.from) < RAIL_BAY);
      const after = rails.find((g) => Math.abs(g.from - viaduct.to) < RAIL_BAY);
      expect(before, `approach rail side ${side}`).toBeDefined();
      expect(after, `departure rail side ${side}`).toBeDefined();
      expect(before!.endTerminal).toBe('anchor');
      expect(after!.startTerminal).toBe('anchor');
    }
    expect(plan.viaducts).toHaveLength(1);
    expect(plan.viaducts[0]!.spans).toBeGreaterThanOrEqual(5);
    expect(plan.viaducts[0]!.depth).toBeGreaterThan(15);
    expect(plan.tunnels).toEqual([tunnel]);
  });

  it('keeps posts and reflectors out of the tunnel and off the viaduct', () => {
    const inside = (d: number): boolean => (d > viaduct.from && d < viaduct.to) || (d > tunnel.from && d < tunnel.to);
    expect(plan.signs.some((p) => inside(p.distance))).toBe(false);
    expect(plan.delineators.some((p) => inside(p.distance))).toBe(false);
    expect(plan.clutter.branches.some((p) => inside(p.distance))).toBe(false);
  });

  it('runs a kerb and a channel along every cut, with drains in it', () => {
    for (const r of [...plan.rockFaces, ...plan.walls.filter((w) => w.kind === 'retaining')]) {
      const k = plan.kerbs.find((x) => x.side === r.side && x.from <= r.from + 1e-6 && x.to >= r.to - 1e-6);
      expect(k, `kerb along cut ${r.from}`).toBeDefined();
      expect(k!.channel).toBe(true);
      expect(k!.offset).toBeLessThan(r.offset);
      const drains = plan.drains.filter((d) => d.side === r.side && d.distance >= k!.from && d.distance <= k!.to);
      expect(drains.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('lines every bare paved edge with a verge strip, and none over a kerb, a gravel strip or a structure', () => {
    const verges = plan.shoulders.filter((s) => s.kind === 'verge');
    const gravel = plan.shoulders.filter((s) => s.kind !== 'verge');
    expect(verges.length).toBeGreaterThan(0);
    const structures = [...plan.viaducts, ...plan.tunnels];
    for (const v of verges) {
      expect(v.offset).toBeLessThan(plan.halfWidth);
      expect(v.offset + v.width).toBeGreaterThan(plan.halfWidth + 0.4);
      for (let d = v.from + 0.5; d < v.to - 0.5; d += 1) {
        expect(covered(structures, d, plan), `verge in a structure at ${d}`).toBe(false);
        expect(covered(plan.kerbs.filter((k) => k.side === v.side), d, plan), `verge on a kerb at ${d}`).toBe(false);
        expect(covered(gravel.filter((g) => g.side === v.side).map((g) => ({ from: g.from + 2.5, to: g.to - 2.5 })), d, plan), `verge on gravel at ${d}`).toBe(false);
      }
    }
    // every metre of open edge is kerb, gravel or verge (bar short gaps under 6 m)
    for (const side of [1, -1] as const) {
      let open = 0, lined = 0;
      for (let d = 0.5; d < plan.length; d += 1) {
        if (covered(structures, d, plan)) continue;
        open++;
        if ([...plan.kerbs, ...plan.shoulders].some((s) => s.side === side && covered([s], d, plan))) lined++;
      }
      expect(lined / open).toBeGreaterThan(0.97);
    }
  });

  it('keeps leaf drifts off the drain grates', () => {
    expect(plan.drains.length).toBeGreaterThan(5);
    for (const g of plan.drains) {
      for (const l of plan.clutter.leafDrifts) {
        if (l.side !== g.side || l.against !== 'kerb') continue;
        expect(Math.abs(l.distance - g.distance)).toBeGreaterThanOrEqual(l.length / 2 + 0.9 - 1e-9);
      }
    }
    expect(plan.clutter.leafDrifts.filter((l) => l.against === 'kerb').length).toBeGreaterThan(20);
  });

  it('reports the ground its structures occupy', () => {
    const strips = occupiedStrips(plan);
    expect(strips.filter((s) => s.kind === 'rockFace')).toHaveLength(plan.rockFaces.length);
    expect(strips.filter((s) => s.kind === 'viaduct')).toHaveLength(2);
    for (const s of strips) expect(s.outer).toBeGreaterThan(s.inner);
  });

  it('places structures only where it is told to, unless asked to find them', () => {
    const none = createDressingPlan(road, SEED, { ...MOUNTAIN, relief });
    expect(none.viaducts).toEqual([]);
    expect(none.tunnels).toEqual([]);
    const auto = createDressingPlan(road, SEED, { ...MOUNTAIN, relief, autoStructures: true });
    expect(auto.viaducts).toHaveLength(1);
    expect(auto.viaducts[0]!.from).toBeGreaterThan(viaduct.from - 6);
    expect(auto.viaducts[0]!.to).toBeLessThan(viaduct.to + 6);
    expect(auto.tunnels).toHaveLength(1);
    expect(auto.tunnels[0]!.from).toBeGreaterThan(tunnel.from - 4);
    expect(auto.tunnels[0]!.to).toBeLessThan(tunnel.to + 4);
  });
});

describe('plan on a closed loop', () => {
  // an oval: two 180° bends of 70 m radius joined by 160 m straights
  const arc = Math.PI * 70;
  const loop = createSyntheticRoad({
    segments: [{ length: 80 }, { length: arc, radius: 70, ease: 0 }, { length: 160 }, { length: arc, radius: 70, ease: 0 }, { length: 80 }],
    closed: true,
  });
  const plan = createDressingPlan(loop, 7, MOUNTAIN);

  it('covers both bends and wraps nothing wrongly', () => {
    expect(plan.closed).toBe(true);
    expect(plan.bends).toHaveLength(2);
    // left bends: the outside is the right side all the way round
    for (const b of plan.bends) {
      for (let d = b.from; d <= b.to; d += 5) expect(covered(plan.guardrails.filter((g) => g.side === 1), d, plan)).toBe(true);
    }
    for (const g of plan.guardrails) expect(g.to - g.from).toBeGreaterThanOrEqual(PLAN_RULES.railMinLength);
    for (const p of [...plan.signs, ...plan.delineators]) {
      expect(p.distance).toBeGreaterThanOrEqual(0);
      expect(p.distance).toBeLessThan(plan.length);
    }
  });

  it('warns of each bend in each direction', () => {
    for (const facing of [1, -1] as const) {
      const warnings = plan.signs.filter((p) => p.plates.some((pl) => pl.kind === 'curve' && pl.facing === facing));
      expect(warnings).toHaveLength(2);
      for (const w of warnings) {
        const b: Bend = plan.bends[w.bend]!;
        const entry = facing === 1 ? b.from : b.to;
        const d = ahead(w.distance, entry, facing, plan.length, true);
        expect(d).toBeGreaterThan(30);
        expect(d).toBeLessThan(160);
      }
    }
  });

  it('spaces delineators evenly across the seam', () => {
    const ds = plan.delineators.filter((d) => d.side === -1).map((d) => d.distance).sort((a, b) => a - b);
    const seam = ds[0]! + plan.length - ds[ds.length - 1]!;
    expect(seam).toBeGreaterThanOrEqual(5);
    expect(seam).toBeLessThanOrEqual(2 * DELINEATOR_MAX_SPACING);
  });
});

describe('scenes', () => {
  const sum = (spans: readonly Span[]): number => spans.reduce((a, s) => a + (s.to - s.from), 0);

  it('gives a forest road rails only where a bend is really tight, no field walls and no gravel', () => {
    const forest = createDressingPlan(road, SEED, { scene: 'forest' });
    const mountain = createDressingPlan(road, SEED, MOUNTAIN);
    // the default is the quiet set
    expect(createDressingPlan(road, SEED)).toEqual(forest);
    expect(forest.scene).toBe('forest');
    // of the dev road's five bends only the R46 one is under 65 m
    expect(forest.guardrails).toHaveLength(1);
    const tight = forest.bends.find((b) => b.radius < 50)!;
    expect(covered(forest.guardrails, tight.apex, forest)).toBe(true);
    expect(sum(forest.guardrails)).toBeLessThan(sum(mountain.guardrails) * 0.4);
    expect(forest.walls).toEqual([]);
    expect(forest.shoulders).toEqual([]);
    expect(mountain.shoulders.length).toBeGreaterThan(0);
    expect(mountain.walls.some((w) => w.kind === 'drystone')).toBe(true);
    // the forest strews its own branches: the kit adds fewer
    expect(forest.clutter.branches.length).toBeLessThan(mountain.clutter.branches.length * 0.7);
    // it is still signed and marked
    expect(forest.signs.some((p) => p.plates.some((pl) => pl.kind === 'chevron'))).toBe(true);
    expect(forest.delineators.length).toBeGreaterThan(80);
    // walls can be asked for, and then they are short
    const walled = createDressingPlan(road, SEED, { scene: 'forest', dryStoneWalls: true });
    expect(walled.walls.length).toBeGreaterThan(0);
    for (const w of walled.walls) expect(w.to - w.from).toBeLessThanOrEqual(SCENE_RULES.forest.wallMaxLength + 1e-9);
  });

  it('keeps the game\'s autumn loop a forest road: little guardrail, no walls, no gravel', () => {
    const loop = createRoadPath(SCENE_AUTUMN.road);
    const plan = createDressingPlan(loop, SCENE_AUTUMN.forest.seed, { scene: 'forest' });
    expect(plan.closed).toBe(true);
    expect(plan.length).toBeGreaterThan(1500);
    // every bend of the loop is gentler than the forest's rail rule
    expect(sum(plan.guardrails) / plan.length).toBeLessThan(0.25);
    expect(plan.walls).toEqual([]);
    expect(plan.shoulders).toEqual([]);
    expect(plan.rockFaces).toEqual([]);
    // the armoured rules would have fenced most of it
    const armoured = createDressingPlan(loop, SCENE_AUTUMN.forest.seed, MOUNTAIN);
    expect(sum(armoured.guardrails) / plan.length).toBeGreaterThan(0.5);
    // nothing of the plan stands inside the forest's clear corridor's far edge except what must
    for (const d of plan.delineators) expect(d.offset).toBeLessThan(SCENE_AUTUMN.forest.corridor);
    for (const p of plan.signs) expect(p.offset).toBeLessThan(SCENE_AUTUMN.forest.corridor);
  });

  it('changes single rules, and leaves out what the world places itself', () => {
    const stricter = createDressingPlan(road, SEED, { scene: 'forest', rules: { railRadius: 100, markerSpacing: 0 } });
    expect(stricter.guardrails.length).toBeGreaterThan(1);
    expect(stricter.signs.some((p) => p.plates.some((pl) => pl.kind === 'marker'))).toBe(false);
    const bare = createDressingPlan(road, SEED, { ...MOUNTAIN, omit: ['signs', 'delineators', 'branches', 'guardrails'] });
    expect(bare.signs).toEqual([]);
    expect(bare.delineators).toEqual([]);
    expect(bare.clutter.branches).toEqual([]);
    expect(bare.guardrails).toEqual([]);
    // what depended on them is gone with them, and the rest is still there
    expect(bare.clutter.leafDrifts.some((l) => l.against === 'rail')).toBe(false);
    expect(bare.clutter.grassTufts.length).toBeGreaterThan(50);
    expect(bare.walls.length).toBeGreaterThan(0);
  });
});

describe('structure spans', () => {
  const straight = createSyntheticRoad({ segments: [{ length: 400 }] });

  it('refuses a span too short to build, saying how long it must be', () => {
    expect(() => createDressingPlan(straight, 5, { viaducts: [{ from: 100, to: 109 }] })).toThrow(/viaduct needs at least 12 m.*100\.0–109\.0 m is 9\.0 m/);
    expect(() => createDressingPlan(straight, 5, { tunnels: [{ from: 100, to: 106 }] })).toThrow(/tunnel needs at least 10 m/);
    expect(() => createDressingPlan(straight, 5, { viaducts: [{ from: 100, to: Number.NaN }] })).toThrow(/not a pair of distances/);
    expect(MIN_VIADUCT).toBe(12);
    expect(MIN_TUNNEL).toBe(10);
  });

  it('clamps a span to an open road, and refuses one that is mostly off it', () => {
    const plan = createDressingPlan(straight, 5, { viaducts: [{ from: 380, to: 460 }] });
    expect(plan.viaducts).toHaveLength(1);
    expect(plan.viaducts[0]!.from).toBe(380);
    expect(plan.viaducts[0]!.to).toBe(400);
    expect(plan.viaducts[0]!.spans).toBe(1);
    expect(() => createDressingPlan(straight, 5, { viaducts: [{ from: 395, to: 460 }] })).toThrow(/only 5\.0 m of the span lies on it/);
  });

  it('refuses structures that overlap', () => {
    expect(() => createDressingPlan(straight, 5, { viaducts: [{ from: 100, to: 180 }], tunnels: [{ from: 150, to: 220 }] })).toThrow(/viaduct at 100\.0–180\.0 m overlaps the tunnel at 150\.0–220\.0 m/);
    expect(() => createDressingPlan(straight, 5, { viaducts: [{ from: 100, to: 180 }], tunnels: [{ from: 180, to: 220 }] })).not.toThrow();
  });

  it('gives short viaducts fewer arches rather than arches too narrow to stand', () => {
    for (const len of [12, 14, 20, 30, 41, 60, 120]) {
      const plan = createDressingPlan(straight, 5, { viaducts: [{ from: 100, to: 100 + len }] });
      expect(plan.viaducts[0]!.spans).toBeGreaterThanOrEqual(1);
      expect(plan.viaducts[0]!.spans).toBe(len >= 110 ? 7 : plan.viaducts[0]!.spans);
    }
  });
});

describe('a stretch of a plan', () => {
  const { viaduct, tunnel } = DEV_ROAD_FEATURES;
  const relief = createHillsideRelief(road, SEED, { crossSlope: (d) => (d < 470 ? 0.62 : d < 700 ? 0 : d < 830 ? -0.6 : d < 960 ? 0 : -0.55), valleys: [{ ...viaduct, depth: 20 }], ridges: [{ ...tunnel, cover: 12 }] });
  const plan = createDressingPlan(road, SEED, { ...MOUNTAIN, relief, viaducts: [viaduct], tunnels: [tunnel] });
  const a = clipPlan(plan, { from: 0, to: 300 }), b = clipPlan(plan, { from: 300, to: 700 }), c = clipPlan(plan, { from: 700, to: 1200.01 });

  it('keeps what stands inside and cuts runs at the window', () => {
    expect(a.window).toEqual({ from: 0, to: 300 });
    for (const piece of [a, b, c]) {
      const w = piece.window!;
      for (const run of [...piece.guardrails, ...piece.kerbs, ...piece.walls, ...piece.rockFaces, ...piece.shoulders]) {
        expect(run.from).toBeGreaterThanOrEqual(w.from);
        expect(run.to).toBeLessThanOrEqual(w.to);
        expect(run.to - run.from).toBeGreaterThanOrEqual(2);
      }
      for (const item of [...piece.signs, ...piece.delineators, ...piece.drains, ...piece.clutter.branches, ...piece.clutter.leafDrifts, ...piece.clutter.grassTufts, ...piece.clutter.puddles]) {
        expect(item.distance).toBeGreaterThanOrEqual(w.from);
        expect(item.distance).toBeLessThan(w.to);
      }
    }
  });

  it('loses nothing: the pieces add up to the plan', () => {
    const count = (p: DressingPlan): number => p.signs.length + p.delineators.length + p.drains.length + p.clutter.branches.length + p.clutter.leafDrifts.length + p.clutter.grassTufts.length + p.clutter.puddles.length;
    expect(count(a) + count(b) + count(c)).toBe(count(plan));
    const metres = (p: DressingPlan): number => [...p.guardrails, ...p.rockFaces, ...p.kerbs].reduce((s, r) => s + (r.to - r.from), 0);
    expect(metres(a) + metres(b) + metres(c)).toBeCloseTo(metres(plan), 6);
    // a structure is built whole, by the window that holds its start
    expect([a, b, c].map((p) => p.viaducts.length)).toEqual([0, 1, 0]);
    expect([a, b, c].map((p) => p.tunnels.length)).toEqual([0, 0, 1]);
    expect(b.viaducts[0]).toEqual(plan.viaducts[0]);
  });

  it('joins the pieces of a cut run: rails stop flush, rock keeps its strata', () => {
    const cutRail = a.guardrails.find((g) => Math.abs(g.to - 300) < 1e-6);
    expect(cutRail, 'a rail crosses 300 m').toBeDefined();
    expect(cutRail!.endTerminal).toBe('anchor');
    const next = b.guardrails.find((g) => g.side === cutRail!.side && Math.abs(g.from - 300) < 1e-6)!;
    expect(next.startTerminal).toBe('anchor');
    const whole = plan.rockFaces.find((r) => r.from < 300 && r.to > 300)!;
    const left = a.rockFaces.find((r) => Math.abs(r.to - 300) < 1e-6)!, right = b.rockFaces.find((r) => Math.abs(r.from - 300) < 1e-6)!;
    expect(left.abutsEnd).toBe(true);
    expect(right.abutsStart).toBe(true);
    expect(left.key).toBe(whole.from);
    expect(right.key).toBe(whole.from);
    expect(left.pivot).toBeCloseTo((whole.from + whole.to) / 2, 9);
    // cutting a piece again keeps the original face's key
    expect(clipPlan(a, { from: 100, to: 200 }).rockFaces[0]!.key).toBe(whole.from);
    expect(() => clipPlan(plan, { from: 10, to: 10 })).toThrow();
  });

  it('wraps on a closed road', () => {
    const arc = Math.PI * 70;
    const loop = createSyntheticRoad({ segments: [{ length: 80 }, { length: arc, radius: 70, ease: 0 }, { length: 160 }, { length: arc, radius: 70, ease: 0 }, { length: 80 }], closed: true });
    const full = createDressingPlan(loop, 7, MOUNTAIN);
    const seam = clipPlan(full, { from: full.length - 60, to: full.length + 60 });
    expect(seam.delineators.length).toBeGreaterThan(4);
    expect(seam.delineators.some((d) => d.distance < 60)).toBe(true);
    expect(seam.delineators.some((d) => d.distance > full.length - 60)).toBe(true);
  });
});
