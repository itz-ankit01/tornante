/**
 * The traffic's driving (src/traffic/sim.ts, plan.ts, pose.ts) on the real lake loop, in Node:
 * lanes, gaps, bends and hairpins, the tunnel, the player's car (followed, met head-on, blocking
 * the lane), hits, and that no car is ever moved where the camera can see it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LAKE_GENERATED, LAKE_SCENES } from '../../src/config/scene-lake';
import { createRoadPath } from '../../src/world/road-path';
import { buildSpeedProfile, laneRadius, profileAt } from '../../src/traffic/plan';
import { createTrafficPlayer, TrafficSim, type TrafficPlayer } from '../../src/traffic/sim';
import { createPose, PoseSolver } from '../../src/traffic/pose';
import { PAINTS, TRAFFIC, TRAFFIC_VEHICLE_KEYS, VEHICLE_HABITS, type TrafficVehicleInfo } from '../../src/traffic/config';

const road = createRoadPath(LAKE_SCENES.day.road);
const HALF = road.halfWidth;
const SHOULDER = LAKE_SCENES.day.road.shoulderWidth;
const catalogue = JSON.parse(readFileSync(new URL('../../public/assets/traffic/traffic.json', import.meta.url), 'utf8')) as { vehicles: Record<string, TrafficVehicleInfo> };
const keys = TRAFFIC_VEHICLE_KEYS.filter((k) => catalogue.vehicles[k]);
const vehicles = keys.map((k) => catalogue.vehicles[k]!);
const profile = buildSpeedProfile(road, {
  laneOffset: HALF * TRAFFIC.laneShare, latAccel: TRAFFIC.latAccel, planDecel: TRAFFIC.planDecel, roadLimit: TRAFFIC.roadLimit, tunnelLimit: TRAFFIC.tunnelLimit,
  tunnels: [LAKE_GENERATED.tunnel],
});
const DT = 1 / 60;

/** a small deterministic random */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeSim(count: number, seed = 7): TrafficSim {
  return new TrafficSim({
    road, profile, vehicles, count, paints: PAINTS, random: rng(seed), halfWidth: HALF, shoulder: SHOULDER,
    weights: keys.map((k) => VEHICLE_HABITS[k].weight), cruise: keys.map((k) => VEHICLE_HABITS[k].cruise), accel: keys.map((k) => VEHICLE_HABITS[k].accel),
  });
}

function absent(): TrafficPlayer {
  return createTrafficPlayer();
}

/** the player standing still (or moving) at a road distance and offset */
function playerAt(distance: number, lateral: number, speedAlong = 0): TrafficPlayer {
  const p = createTrafficPlayer();
  p.present = true;
  p.distance = road.wrap(distance);
  p.lateral = lateral;
  p.speedAlong = speedAlong;
  p.halfAlong = 2.4;
  p.halfAcross = 0.95;
  p.facing = speedAlong < 0 ? -1 : 1;
  const s = road.sample(p.distance);
  p.x = s.position.x + s.right.x * lateral;
  p.y = s.position.y;
  p.z = s.position.z + s.right.z * lateral;
  return p;
}

const halfLen = (sim: TrafficSim, id: number): number => {
  const v = sim.vehicles[sim.cars[id]!.vehicle]!;
  return (v.frontM + v.rearM) / 2;
};
const centreOf = (sim: TrafficSim, id: number): number => {
  const c = sim.cars[id]!;
  const v = sim.vehicles[c.vehicle]!;
  return sim.wrap(c.s + c.dir * (v.frontM - v.rearM) / 2);
};

describe('traffic: what the road allows', () => {
  it('is slower in hairpins than on the straights, 50 km/h at most in the tunnel, and never faster than the limit', () => {
    let minV = Infinity, maxV = 0;
    for (let i = 0; i < profile.count; i++) {
      for (const lane of [0, 1]) {
        const v = profile.limit[lane]![i]!;
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
        expect(profile.envelope[lane]![i]!).toBeLessThanOrEqual(v + 1e-4);
      }
    }
    expect(maxV).toBeCloseTo(TRAFFIC.roadLimit, 3);
    // the lake's hairpins (Tornanti del Sasso): walking pace on the inside lane
    expect(minV).toBeLessThan(25 / 3.6);
    const tunnelMid = (LAKE_GENERATED.tunnel.from + LAKE_GENERATED.tunnel.to) / 2;
    expect(profileAt(profile.limit[0]!, profile, tunnelMid)).toBeLessThanOrEqual(TRAFFIC.tunnelLimit + 1e-4);
    expect(profileAt(profile.limit[1]!, profile, tunnelMid)).toBeLessThanOrEqual(TRAFFIC.tunnelLimit + 1e-4);
  });

  it('brakes in time: the envelope never asks for more than the planning deceleration', () => {
    const b = TRAFFIC.planDecel;
    for (let i = 0; i < profile.count; i++) {
      const next = (i + 1) % profile.count;
      const e0 = profile.envelope[0]!, e1 = profile.envelope[1]!;
      // lane 0 drives towards increasing distance, lane 1 the other way
      expect(e0[i]! ** 2 - e0[next]! ** 2).toBeLessThanOrEqual(2 * b * profile.step + 1e-3);
      expect(e1[next]! ** 2 - e1[i]! ** 2).toBeLessThanOrEqual(2 * b * profile.step + 1e-3);
    }
  });

  it('puts the right-hand lane on the outside of a left bend', () => {
    expect(laneRadius(1 / 20, 1.7)).toBeCloseTo(21.7, 5);
    expect(laneRadius(1 / 20, -1.7)).toBeCloseTo(18.3, 5);
    expect(laneRadius(-1 / 20, 1.7)).toBeCloseTo(18.3, 5);
  });
});

describe('traffic: driving the loop with nobody else', () => {
  const sim = makeSim(14, 3);
  sim.place(60);
  let laneErr = 0;
  let worstOverlap = Infinity;
  let maxLatAccel = 0;
  let fastest = 0;
  let overLimit = 0;
  let minSpeed = Infinity;
  let travelled = 0;
  for (let step = 0; step < 6 * 60 * 60; step++) {
    sim.step(DT, absent());
    for (const c of sim.cars) {
      laneErr = Math.max(laneErr, Math.abs(c.lat - sim.laneCentre(c)));
      const k = profileAt(profile.curvature, profile, c.s);
      const r = laneRadius(c.dir * k * c.dir, c.dir * sim.laneOffset);
      if (Number.isFinite(r)) maxLatAccel = Math.max(maxLatAccel, (c.v * c.v) / Math.max(r, 3));
      fastest = Math.max(fastest, c.v);
      const lim = profileAt(profile.limit[c.dir === 1 ? 0 : 1]!, profile, c.s) * c.boldness;
      if (c.v > lim + 0.5) overLimit += 1;
      minSpeed = Math.min(minSpeed, c.v);
      travelled += c.v * DT;
    }
    // no two cars of one lane ever overlap
    for (const a of sim.cars) {
      for (const b of sim.cars) {
        if (a.id >= b.id || a.dir !== b.dir) continue;
        const gap = Math.abs(sim.delta(centreOf(sim, a.id), centreOf(sim, b.id))) - halfLen(sim, a.id) - halfLen(sim, b.id);
        worstOverlap = Math.min(worstOverlap, gap);
      }
    }
  }

  it('keeps every car within a few centimetres of its lane', () => {
    expect(laneErr).toBeLessThan(0.2);
  });
  it('keeps a gap behind the car in front: no two cars of a lane ever touch', () => {
    expect(worstOverlap).toBeGreaterThan(1.5);
  });
  it('drives at lake-road speeds: up to 80 km/h, slower in bends, never over what a bend allows', () => {
    expect(fastest).toBeLessThanOrEqual(80 / 3.6 + 0.01);
    expect(fastest).toBeGreaterThan(60 / 3.6);
    expect(overLimit).toBe(0);
    expect(maxLatAccel).toBeLessThan(TRAFFIC.latAccel * 1.15 * 1.15);
    // 14 cars for six minutes: an average above 40 km/h means they flow, not queue
    expect(travelled / (14 * 360)).toBeGreaterThan(40 / 3.6);
  });
});

describe('traffic: the player\'s car', () => {
  it('a car behind the player slows to the player\'s speed and keeps its distance', () => {
    const sim = makeSim(1, 11);
    const car = sim.cars[0]!;
    car.dir = 1;
    sim.place(0); // puts it somewhere; move it right behind the player
    const start = 300;
    car.dir = 1;
    car.s = start;
    car.lat = sim.laneCentre(car);
    car.latTarget = car.lat;
    car.v = 18;
    let p = playerAt(start + 70, sim.laneCentre(car), 9);
    let minGap = Infinity;
    for (let step = 0; step < 40 * 60; step++) {
      p = playerAt(p.distance + 9 * DT, p.lateral, 9);
      sim.step(DT, p);
      const gap = sim.delta(centreOf(sim, 0), p.distance) - halfLen(sim, 0) - p.halfAlong;
      minGap = Math.min(minGap, gap);
    }
    expect(car.v).toBeGreaterThan(8);
    expect(car.v).toBeLessThan(10);
    expect(minGap).toBeGreaterThan(6);
  });

  it('a car stops behind the player stopped in its lane, waits, and drives round only when the other lane is clear', () => {
    const sim = makeSim(2, 5);
    const [a, b] = sim.cars as [ReturnType<typeof makeSim>['cars'][number], ReturnType<typeof makeSim>['cars'][number]];
    // a straight, open part of the east shore
    const here = 250;
    expect(profile.open[Math.round(here)]).toBe(1);
    for (const c of [a, b]) {
      c.mode = 'drive';
      c.v = 0;
      c.latV = 0;
    }
    a.dir = 1;
    a.s = here - 60;
    a.lat = sim.laneCentre(a);
    a.latTarget = a.lat;
    a.v = 15;
    // b comes the other way in the other lane, close enough to forbid a pass at first
    b.dir = -1;
    b.s = here + 150;
    b.lat = sim.laneCentre(b);
    b.latTarget = b.lat;
    b.v = 0;
    b.cruise = 3; // crawling towards the scene
    const p = playerAt(here, sim.laneOffset, 0);
    let minGap = Infinity;
    let stoppedGap = Infinity;
    let passedAt = -1;
    let waitedWhileOncoming = 0;
    for (let step = 0; step < 60 * 60; step++) {
      sim.step(DT, p);
      const gapAhead = sim.delta(centreOf(sim, a.id), p.distance) - halfLen(sim, a.id) - p.halfAlong;
      // while behind the player and in its way
      if (gapAhead > -2 * (halfLen(sim, a.id) + p.halfAlong) && Math.abs(a.lat - p.lateral) < 0.95 + 0.95) minGap = Math.min(minGap, gapAhead);
      if (a.mode === 'drive' && a.v < 0.05 && gapAhead > 0) stoppedGap = Math.min(stoppedGap, gapAhead);
      const oncomingNear = sim.delta(p.distance, b.s) < 140 && sim.delta(p.distance, b.s) > -30;
      if (a.mode === 'pass' && passedAt < 0) passedAt = step * DT;
      if (oncomingNear && a.v < 0.5 && a.mode === 'drive') waitedWhileOncoming += DT;
    }
    // it stopped behind the player with room, and never touched it, also while pulling out round it
    expect(stoppedGap).toBeGreaterThan(4);
    expect(minGap).toBeGreaterThan(0.6);
    // it waited while the oncoming car was close, and went round once it was past
    expect(waitedWhileOncoming).toBeGreaterThan(2);
    expect(passedAt).toBeGreaterThan(0);
    expect(sim.delta(p.distance, a.s)).toBeGreaterThan(5);
    expect(Math.abs(a.lat - sim.laneCentre(a))).toBeLessThan(0.3);
  });

  it('an oncoming car meeting the player on its side of the road brakes and eases to its own edge, never towards the player', () => {
    const sim = makeSim(1, 9);
    const car = sim.cars[0]!;
    car.dir = -1;
    car.s = 700;
    car.lat = sim.laneCentre(car); // -1.7
    car.latTarget = car.lat;
    car.v = 16;
    car.mode = 'drive';
    // the player in the car's lane, driving towards it (towards increasing distance) at 12 m/s for 5 s, then stopping
    let p = playerAt(560, -1.4, 12);
    let closest = Infinity;
    let movedTowards = 0;
    let lastLat = car.lat;
    for (let step = 0; step < 15 * 60; step++) {
      const moving = step < 5 * 60;
      p = playerAt(p.distance + (moving ? 12 * DT : 0), -1.4, moving ? 12 : 0);
      sim.step(DT, p);
      const gap = -car.dir * 0 + Math.abs(sim.delta(centreOf(sim, 0), p.distance)) - halfLen(sim, 0) - p.halfAlong;
      closest = Math.min(closest, gap);
      // towards the player = towards larger lat (the player is at -1.4, the car's edge at -lat)
      if (car.lat > lastLat + 1e-4) movedTowards += car.lat - lastLat;
      lastLat = car.lat;
    }
    // stopped, and stays stopped: it does not drive across the nose of a car facing it
    expect(car.v).toBeLessThan(0.05);
    expect(car.mode).toBe('drive');
    expect(car.lat).toBeLessThan(sim.laneCentre(car) - 0.3);
    expect(movedTowards).toBeLessThan(0.01);
    expect(closest).toBeGreaterThan(0.5);
  });
});

describe('traffic: hits', () => {
  it('a hit car slides, stops, waits with its hazard lights, then carries on and finds its lane again', () => {
    const sim = makeSim(1, 2);
    const car = sim.cars[0]!;
    car.dir = 1;
    car.s = 400;
    car.lat = sim.laneCentre(car);
    car.latTarget = car.lat;
    car.v = 10;
    car.mode = 'drive';
    const s = road.sample(400);
    // the player's car got a 6000 N·s shove backwards and to the left, at the car's rear corner
    sim.hit(0, -s.tangent.x * 6000 - s.right.x * 2500, -s.tangent.z * 6000 - s.right.z * 2500, s.position.x - s.tangent.x * 2 + s.right.x * 2.4, s.position.z - s.tangent.z * 2 + s.right.z * 2.4, s.position.x + s.right.x * 1.7, s.position.z + s.right.z * 1.7, 1725);
    expect(car.mode).toBe('hit');
    const modes = new Set<string>();
    let maxYaw = 0;
    let maxLat = 0;
    let hazardSeen = false;
    for (let step = 0; step < 40 * 60; step++) {
      sim.step(DT, absent());
      const mode: string = car.mode;
      modes.add(mode);
      maxYaw = Math.max(maxYaw, Math.abs(car.yawOff));
      maxLat = Math.max(maxLat, Math.abs(car.lat));
      if (mode === 'wait' && car.hazard) hazardSeen = true;
    }
    expect([...modes]).toEqual(expect.arrayContaining(['hit', 'wait', 'drive']));
    expect(hazardSeen).toBe(true);
    expect(maxYaw).toBeLessThanOrEqual(TRAFFIC.hitMaxYaw + 1e-6);
    expect(maxLat).toBeLessThanOrEqual(HALF + SHOULDER);
    expect(car.mode).toBe('drive');
    expect(Math.abs(car.lat - sim.laneCentre(car))).toBeLessThan(0.15);
    expect(Math.abs(car.yawOff)).toBeLessThan(0.02);
    expect(car.v).toBeGreaterThan(5);
  });
});

describe('traffic: nothing appears or vanishes where the camera can see it', () => {
  it('moves cars only between places the camera cannot see, over a long drive', () => {
    const sim = makeSim(12, 21);
    sim.place(60);
    const poses = new PoseSolver(road, HALF, 0.065);
    const pos = { x: 0, y: 0, z: 0 };
    const positionOf = (s: number, lat: number, out: typeof pos) => poses.position(s, lat, out);
    // the camera rides with the player, looking along the road: it sees within 360 m, and ahead within a 70° cone to 3 km
    let cam = { x: 0, y: 0, z: 0, fx: 1, fz: 0 };
    const visible = (x: number, y: number, z: number): boolean => {
      const dx = x - cam.x, dz = z - cam.z;
      const d = Math.hypot(dx, y - cam.y, dz);
      if (d < TRAFFIC.hideDistance) return true;
      const cos = (dx * cam.fx + dz * cam.fz) / Math.hypot(dx, dz);
      return d < 3000 && cos > Math.cos((35 * Math.PI) / 180);
    };
    const last = sim.cars.map((c) => ({ s: c.s, lat: c.lat }));
    let jumps = 0;
    let seenJumps = 0;
    let pDist = 60;
    for (let step = 0; step < 8 * 60 * 60; step++) {
      pDist = road.wrap(pDist + 19 * DT);
      const p = playerAt(pDist, sim.laneOffset, 19);
      const f = road.sample(pDist);
      cam = { x: f.position.x - f.tangent.x * 6, y: f.position.y + 2, z: f.position.z - f.tangent.z * 6, fx: f.tangent.x, fz: f.tangent.z };
      sim.step(DT, p);
      sim.relocate(DT, p, visible, positionOf);
      for (const c of sim.cars) {
        const before = last[c.id]!;
        const moved = Math.abs(sim.delta(before.s, c.s));
        if (moved > 3) {
          jumps += 1;
          poses.position(before.s, before.lat, pos);
          const fromSeen = visible(pos.x, pos.y, pos.z);
          poses.position(c.s, c.lat, pos);
          const toSeen = visible(pos.x, pos.y, pos.z);
          if (fromSeen || toSeen) seenJumps += 1;
        }
        before.s = c.s;
        before.lat = c.lat;
      }
    }
    expect(jumps).toBeGreaterThan(0); // cars were moved to keep the player company …
    expect(seenJumps).toBe(0); // … but never where the camera could see
  });

  it('keeps the player meeting traffic: over a lap at 70 km/h it passes oncoming cars all the way round', () => {
    const sim = makeSim(12, 4);
    sim.place(60);
    const poses = new PoseSolver(road, HALF, 0.065);
    const positionOf = (s: number, lat: number, out: { x: number; y: number; z: number }) => poses.position(s, lat, out);
    let pDist = 60;
    let met = 0;
    const sideOf = new Map<number, number>();
    for (let step = 0; step < 280 * 60; step++) {
      pDist = road.wrap(pDist + 19.4 * DT);
      const p = playerAt(pDist, sim.laneOffset, 19.4);
      sim.step(DT, p);
      // a camera that sees nothing beyond the hide distance (an easy case)
      sim.relocate(DT, p, (x, y, z) => Math.hypot(x - p.x, y - p.y, z - p.z) < TRAFFIC.hideDistance, positionOf);
      for (const c of sim.cars) {
        if (c.dir !== -1) continue;
        const ahead = sim.delta(pDist, c.s) > 0 ? 1 : -1;
        const prev = sideOf.get(c.id);
        if (prev === 1 && ahead === -1 && Math.abs(sim.delta(pDist, c.s)) < 50) met += 1;
        sideOf.set(c.id, ahead);
      }
    }
    // a lap of 5.35 km in about 4.6 minutes: at least one oncoming car a minute
    expect(met).toBeGreaterThanOrEqual(5);
  });
});

describe('traffic: the autopilot\'s question', () => {
  it('reports the nearest car ahead in the player\'s lane, and not the ones coming the other way', () => {
    const sim = makeSim(3, 8);
    const [a, b, c] = sim.cars;
    for (const car of [a!, b!, c!]) car.mode = 'drive';
    a!.dir = 1; a!.s = 520; a!.lat = sim.laneCentre(a!); a!.v = 12;
    b!.dir = 1; b!.s = 600; b!.lat = sim.laneCentre(b!); b!.v = 15;
    c!.dir = -1; c!.s = 505; c!.lat = sim.laneCentre(c!); c!.v = 15;
    sim.step(DT, absent());
    const out = { gap: 0, speed: 0 };
    const o = sim.obstacleAhead(480, sim.laneOffset, 0.95, 2.4, out);
    expect(o).not.toBeNull();
    const v = sim.vehicles[a!.vehicle]!;
    // gap from the player's nose (2.4 m ahead of 480) to car a's tail
    expect(o!.gap).toBeCloseTo(a!.s - v.rearM - (480 + 2.4), 0);
    expect(o!.speed).toBeCloseTo(12, 0);
  });
});

describe('traffic: poses', () => {
  it('stands a car on the crowned road, facing its way, level across a flat road', () => {
    const poses = new PoseSolver(road, HALF, 0.065);
    const pose = createPose();
    const s = road.sample(250);
    poses.solve(250, 1.7, 1, 0, 0, 0, pose);
    expect(pose.x).toBeCloseTo(s.position.x + s.right.x * 1.7, 4);
    expect(pose.y).toBeCloseTo(s.position.y - 0.065 * 0.25, 4);
    expect(pose.fx * s.tangent.x + pose.fz * s.tangent.z).toBeGreaterThan(0.99);
    poses.solve(250, -1.7, -1, 0, 0, 0, pose);
    expect(pose.fx * s.tangent.x + pose.fz * s.tangent.z).toBeLessThan(-0.99);
    // the right vector of a car going the other way points to the road's left
    expect(pose.rx * s.right.x + pose.rz * s.right.z).toBeLessThan(-0.99);
    // unit quaternion
    expect(Math.hypot(pose.qx, pose.qy, pose.qz, pose.qw)).toBeCloseTo(1, 6);
  });
});

describe('pose beyond the paved edge', () => {
  it('stands a car pushed off the road on the ground, not at the pavement height', async () => {
    const { PoseSolver, createPose } = await import('../../src/traffic/pose');
    const flat = {
      length: 1000,
      closed: false,
      halfWidth: 3.4,
      sample: () => ({ position: { x: 0, y: 10, z: 0 }, tangent: { x: 1, y: 0, z: 0 }, curvature: 0 }),
    };
    // the verge falls away: 0.3 m below the pavement's edge
    const solver = new PoseSolver(flat as never, 3.4, 0.065, () => 10 - 0.065 - 0.3);
    const onRoad = solver.solve(100, 1.7, 1, 0, 0, 0, createPose());
    expect(onRoad.y).toBeCloseTo(10 - 0.065 * 0.25, 5);
    const off = solver.solve(100, 3.4 + 1.2, 1, 0, 0, 0, createPose());
    expect(off.y).toBeCloseTo(10 - 0.065 - 0.3, 5);
    // without a ground function it keeps the old behaviour
    const old = new PoseSolver(flat as never, 3.4, 0.065).solve(100, 3.4 + 1.2, 1, 0, 0, 0, createPose());
    expect(old.y).toBeCloseTo(10 - 0.065, 5);
  });
});
