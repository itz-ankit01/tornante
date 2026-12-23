import { describe, expect, it } from 'vitest';
import type { TrafficVehicleInfo } from '../../src/traffic/config';
import { TRAFFIC_DAMAGE, TrafficDamage, type TrafficDentDraw } from '../../src/traffic/damage';

const info = (massKg = 1300): TrafficVehicleInfo => ({
  file: 'x.glb',
  lengthM: 4.3,
  widthM: 1.8,
  heightM: 1.45,
  frontM: 2.1,
  rearM: 2.2,
  wheelbaseM: 2.6,
  trackM: 1.55,
  wheelRadiusM: 0.32,
  hubs: { FL: [1.3, 0.32, -0.78], FR: [1.3, 0.32, 0.78], RL: [-1.3, 0.32, -0.78], RR: [-1.3, 0.32, 0.78] },
  paintRef: null,
  massKg,
  lamps: [],
  triangles: {},
  provenance: '',
});

/** a car at (10, 0, 5) facing +X (identity rotation) */
const pose = { x: 10, y: 0, z: 5, qx: 0, qy: 0, qz: 0, qw: 1 };
/** a car at the same place turned to face +Z (90° to the left about +Y) */
const turned = { x: 10, y: 0, z: 5, qx: 0, qy: -Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2 };
const draw = (): TrafficDentDraw => ({ cx: 0, cy: 0, cz: 0, r: 0, px: 0, py: 0, pz: 0 });

describe('traffic damage', () => {
  it('dents a car where the player hit it, pushing it the way it was pushed, as deep as the hits add up to', () => {
    const d = new TrafficDamage([info(), info()]);
    // the player's car ran into its tail: the player's car was pushed back (-X), the traffic car forward (+X)
    expect(d.noteHit(0, -4000, 0, { x: 7.9, y: 0.6, z: 5.2 }, pose)).toBe(true);
    const o = d.dents;
    expect(o[0]).toBeCloseTo(-2.2, 5); // on its tail
    expect(o[4]).toBeCloseTo(1, 5); // pushed forward
    const first = o[7]!;
    expect(first).toBeGreaterThan(0.02);
    for (let i = 0; i < 30; i++) d.noteHit(0, -4000, 0, { x: 7.9, y: 0.6, z: 5.2 }, pose);
    expect(o[7]).toBeGreaterThan(first);
    expect(o[7]).toBeLessThanOrEqual(TRAFFIC_DAMAGE.maxDepth + 1e-6);
    // the tail lamps broke, the headlights did not; the other car is untouched
    expect(d.lamps[2]! + d.lamps[3]!).toBeGreaterThan(1);
    expect(d.lamps[0]).toBe(0);
    expect(d.strength[1]).toBe(0);
    // in the world, for the pose it has now
    const w = d.worldDent(0, turned, draw());
    expect(w.r).toBeGreaterThan(0.2);
    expect(w.pz).toBeGreaterThan(0.05); // its forward is +Z now
    expect(w.cz).toBeLessThan(5 - 2); // its tail is behind it, at -Z
    d.clear(0);
    expect(d.worldDent(0, pose, draw()).r).toBe(0);
    expect(Array.from(d.lamps.slice(0, 4))).toEqual([0, 0, 0, 0]);
  });

  it('ignores nonsense and keeps a car without hits clean', () => {
    const d = new TrafficDamage([info()]);
    expect(d.noteHit(0, 0, 0, { x: 0, y: 0, z: 0 }, pose)).toBe(false);
    expect(d.noteHit(0, 100, 0, { x: Number.NaN, y: 0, z: 0 }, pose)).toBe(false);
    expect(d.noteHit(3, 100, 0, { x: 0, y: 0, z: 0 }, pose)).toBe(false);
    expect(d.version).toBe(0);
    expect(d.worldDent(0, pose, draw())).toEqual({ cx: 0, cy: 0, cz: 0, r: 0, px: 0, py: 0, pz: 0 });
  });
});
