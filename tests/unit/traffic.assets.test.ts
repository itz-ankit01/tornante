/**
 * The prepared traffic vehicles (public/assets/traffic, scripts/traffic/prep_traffic.py): real
 * sizes, symmetric wheels on the ground, the parts the game draws, small files.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TRAFFIC_VEHICLE_KEYS, type TrafficVehicleInfo } from '../../src/traffic/config';

const dir = new URL('../../public/assets/traffic/', import.meta.url);
const catalogue = JSON.parse(readFileSync(new URL('traffic.json', dir), 'utf8')) as { vehicles: Record<string, TrafficVehicleInfo> };

/** node names and their meshes' attributes, from the glb's JSON chunk */
function glbNodes(file: URL): Map<string, string[]> {
  const b = readFileSync(file);
  const length = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + length).toString('utf8')) as {
    nodes: { name?: string; mesh?: number }[];
    meshes: { primitives: { attributes: Record<string, number> }[] }[];
  };
  const out = new Map<string, string[]>();
  for (const n of json.nodes) out.set(n.name ?? '', n.mesh === undefined ? [] : Object.keys(json.meshes[n.mesh]!.primitives[0]!.attributes));
  return out;
}

/** real lengths of the five cars, m */
const REAL: Record<string, readonly [number, number]> = { hatch: [3.7, 4.0], estate: [4.4, 4.6], saloon: [4.6, 4.8], van: [4.8, 5.5], suv: [4.2, 4.5] };

describe('traffic vehicles', () => {
  it('has all five, each a small file', () => {
    for (const key of TRAFFIC_VEHICLE_KEYS) {
      const v = catalogue.vehicles[key];
      expect(v, key).toBeDefined();
      const file = new URL(v!.file, dir);
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).size).toBeLessThan(1_000_000);
    }
  });

  it('is the size of the real car, wheels symmetric and touching the ground', () => {
    for (const key of TRAFFIC_VEHICLE_KEYS) {
      const v = catalogue.vehicles[key]!;
      const [lo, hi] = REAL[key]!;
      expect(v.lengthM, key).toBeGreaterThanOrEqual(lo);
      expect(v.lengthM, key).toBeLessThanOrEqual(hi);
      expect(v.wheelbaseM, key).toBeGreaterThan(2.3);
      expect(v.wheelbaseM, key).toBeLessThan(3.2);
      const { FL, FR, RL, RR } = v.hubs;
      // FL and FR mirror each other across the centre line (+Z is right), as do RL and RR
      expect(FL[2], key).toBeLessThan(0);
      expect(FR[2], key).toBeCloseTo(-FL[2], 3);
      expect(RR[2], key).toBeCloseTo(-RL[2], 3);
      expect(FL[0], key).toBeCloseTo(-RL[0], 3);
      // the hubs stand one wheel radius above the ground
      for (const h of [FL, FR, RL, RR]) expect(h[1], key).toBeCloseTo(v.wheelRadiusM, 2);
      expect(v.wheelRadiusM, key).toBeGreaterThan(0.26);
      expect(v.wheelRadiusM, key).toBeLessThan(0.45);
    }
  });

  it('holds the parts the game draws: paint, glass, lamps, one wheel, the far level of detail', () => {
    for (const key of TRAFFIC_VEHICLE_KEYS) {
      const v = catalogue.vehicles[key]!;
      const nodes = glbNodes(new URL(v.file, dir));
      for (const part of ['paint', 'glass', 'wheel', 'far', 'hub_FL', 'hub_FR', 'hub_RL', 'hub_RR', ...v.lamps]) expect(nodes.has(part), `${key} ${part}`).toBe(true);
      // the baked parts carry their colours per vertex
      expect(nodes.get('far'), key).toContain('COLOR_0');
      expect(nodes.get('wheel'), key).toContain('COLOR_0');
      expect(v.lamps.length, key).toBeGreaterThan(0);
      expect(v.provenance, key).toMatch(/sketchfab\.com/);
      expect(v.triangles['far'], key).toBeLessThan(2000);
    }
  });
});
