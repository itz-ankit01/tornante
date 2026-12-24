/**
 * Where the houses and everything else along the lake road stand (pure data, deterministic): the
 * hamlet of Pradello the road runs through in the Betulleto, farms on the hairpin ledges and at the
 * end of the wood, a lakeside house with a boathouse and a jetty on the east shore, benches at the
 * overlook, a power line along the east shore, street lamps, garden walls, fences, a bus stop and
 * the hamlet's name signs.
 *
 * Everything is placed from the road (distance along it, side, distance from the centre line) and
 * stood on the ground as it is drawn (`height`): a building's floor is set level with the ground at
 * its front, a stone plinth fills in below it wherever the ground falls away, and the back may sit a
 * little into rising ground. Nothing changes the ground, the road or the roadside kit.
 *
 * Model frame (scripts/roadside/prep_roadside.py): metres, +Y up, the front (door, the side that
 * faces the road) toward +Z, origin on the ground in the middle of the footprint. three.js turn θ
 * about +Y sends local +Z to (sin θ, cos θ) and local +X to (cos θ, −sin θ).
 */
import type { Vec3 } from '../../app/types';
import type { CatmullRomRoadPath } from '../../world/road-path';
import { createRoadFrame } from '../../world/road-path';
import type { LakeLamp } from '../lights';
import { hash01 } from '../noise';
import type { KeepOut } from '../placement';
import CATALOGUE from './catalogue.json' with { type: 'json' };

export interface ModelInfo {
  file: string;
  bytes: number;
  /** width (x), height (y), depth (z), metres */
  size: readonly number[];
  min: readonly number[];
  max: readonly number[];
  /** footprint of what stands on the ground: [minX, minZ, maxX, maxZ] */
  base: readonly number[];
  /** height of its largest floor (a jetty's deck) */
  deck: number;
  /** triangles of the near and far level */
  triangles: readonly number[];
  /** the model carries a window mask (its emissive map) */
  windows: boolean;
}

export const ROADSIDE_MODELS: Readonly<Record<string, ModelInfo>> = CATALOGUE as Record<string, ModelInfo>;
export type ModelKey = keyof typeof CATALOGUE;

/** How a model is drawn: how far its levels of detail reach and whether it casts a shadow. */
export type ModelClass = 'building' | 'prop' | 'small' | 'line';
export const MODEL_CLASS: Readonly<Record<ModelKey, ModelClass>> = {
  barn: 'building', boathouse: 'building', chalet: 'building', chapel: 'building', 'house-a': 'building', 'house-b': 'building', 'house-c': 'building',
  'house-d': 'building', kapelle: 'building', jetty: 'building',
  busstop: 'prop', tractor: 'prop', hay: 'prop', gate: 'prop', shrine: 'prop', wall: 'prop', fence: 'prop', lamp: 'line', pole: 'line',
  bench: 'small', bin: 'small', chair: 'small', table: 'small', parasol: 'small', picnic: 'small', planter: 'small', potplant: 'small',
};

export interface Placed {
  key: ModelKey;
  x: number;
  y: number;
  z: number;
  /** turn about +Y, radians */
  rotY: number;
  scale: readonly [number, number, number];
  /** share of its windows lit at night (buildings with a window mask) */
  lights: number;
  /** 0..1, varies the look of one placing from another */
  seed: number;
  /** road distance it stands at (for the stats and the tests) */
  distance: number;
}

/** An oriented box: centre, half extents along its own axes, turn about +Y. */
export interface Box {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  rotY: number;
}

/** A surface laid on the ground: an oriented rectangle (half extents along its own x and z). */
export interface Patch {
  kind: 'cobble' | 'gravel' | 'lawn';
  x: number;
  z: number;
  rotY: number;
  hx: number;
  hz: number;
}

export interface Wire {
  a: Vec3;
  b: Vec3;
  /** how far the middle hangs below the straight line, metres */
  sag: number;
}

export interface NameSign {
  x: number;
  y: number;
  z: number;
  rotY: number;
  name: string;
}

/** A car parked beside the road (one of the traffic lane's models, public/assets/traffic). */
export interface ParkedCar {
  vehicle: 'hatch' | 'saloon' | 'van';
  x: number;
  y: number;
  z: number;
  /** turn about +Y (the car's own +X is its front) */
  rotY: number;
  /** body colour, sRGB hex */
  color: string;
}

/** A garden plant (a species of the flora library), stood on the ground. */
export interface GardenPlant {
  species: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

export interface RoadsidePlan {
  items: Placed[];
  /** hedges, bushes and flowers of the hamlet's gardens */
  garden: GardenPlant[];
  parked: ParkedCar[];
  /** stone plinths under buildings where the ground falls away */
  plinths: Box[];
  /** yards, drives, the square */
  patches: Patch[];
  /** the power line's wires */
  wires: Wire[];
  signs: NameSign[];
  /** fixed colliders: buildings, walls, poles, lamps, the bus stop, machines */
  colliders: Box[];
  /** street lamps' heads, as the render lane's lamp field takes them (lit by the mood) */
  lamps: LakeLamp[];
  /** strips along the road kept clear of planted trees (as placement.ts `KeepOut`) */
  keepOut: KeepOut[];
  /** 0..1: no trees and no shrubs here (gardens, yards, farms, the power line) */
  treeMask(x: number, z: number): number;
  /** 0..1: no grass either (under the buildings, on paved and gravel ground) */
  groundMask(x: number, z: number): number;
}

export interface RoadsidePlanInput {
  road: CatmullRomRoadPath;
  /** the ground as drawn, world height at a point */
  height(x: number, z: number): number;
  /** water level */
  level: number;
  seed: number;
  /** what the roadside kit already stands on (rails, walls, rock faces), so nothing is put there */
  strips?: readonly { from: number; to: number; side: 1 | -1; inner: number; outer: number }[];
  /** centre line → outer edge of the shoulder, metres */
  bench: number;
}

/** The hamlet's name, our own. */
export const HAMLET_NAME = 'Pradello';
/** Where the hamlet is: road distances of its two name signs. */
export const HAMLET_SPAN = { from: 1218, to: 1422 } as const;

const DEG = Math.PI / 180;

interface BuildingSpec {
  key: ModelKey;
  d: number;
  side: 1 | -1;
  /** centre line → its front wall, metres */
  front: number;
  /** extra turn, degrees */
  yaw?: number;
  /** share of windows lit at night */
  lights?: number;
  /** the ground in front: a gravel yard (default), the cobbled square, or nothing */
  yard?: 'gravel' | 'cobble' | 'none';
  /** a front-garden wall along the road with a gap for the drive (lateral of the wall) */
  wall?: number;
}

// Pradello: the road comes out of the birch wood into it, on the flat ground at the Betulleto's far
// end (dev/roadside/tools/site.tool.ts). It must stay clear of 950 to 1210 m: the open birch wood
// there is the stretch the owner likes best, and the hamlet once stood on it (2026-12-23).
const HAMLET: BuildingSpec[] = [
  { key: 'chalet', d: 1241, side: -1, front: 11.5, lights: 0.8, wall: 8.6 },
  { key: 'house-a', d: 1272, side: -1, front: 11.0, lights: 0.7, wall: 8.4 },
  { key: 'house-b', d: 1300, side: -1, front: 15.0, lights: 0.9, yard: 'cobble' },
  { key: 'chapel', d: 1331, side: -1, front: 12.0, lights: 0, yard: 'gravel' },
  { key: 'house-d', d: 1363, side: -1, front: 11.0, lights: 0.65, wall: 8.4 },
  { key: 'house-c', d: 1394, side: -1, front: 11.0, lights: 0.75, wall: 8.4 },
  { key: 'house-c', d: 1249, side: 1, front: 11.0, lights: 0.7, wall: 8.4 },
  { key: 'kapelle', d: 1283, side: 1, front: 10.0, lights: 0, yard: 'gravel' },
  { key: 'house-a', d: 1331, side: 1, front: 11.5, yaw: 2, lights: 0.6, wall: 8.6 },
  { key: 'chalet', d: 1361, side: 1, front: 12.0, yaw: -2, lights: 0.7, wall: 8.6 },
  { key: 'house-d', d: 1396, side: 1, front: 11.0, yaw: 1, lights: 0.8, wall: 8.4 },
  // a second row behind the first
  { key: 'house-b', d: 1303, side: 1, front: 31.0, yaw: 4, lights: 0.6, yard: 'none' },
  { key: 'house-a', d: 1347, side: -1, front: 33.0, yaw: -3, lights: 0.55, yard: 'none' },
];

// Farms on the flat ledges below the hairpins and at the end of the wood; a lakeside house and its
// boathouse on the east shore's shelf, where the water is 40 m out.
const COUNTRY: BuildingSpec[] = [
  { key: 'house-b', d: 1571, side: -1, front: 11.0, lights: 0.6 },
  { key: 'barn', d: 3388, side: -1, front: 17.0, lights: 0 },
  { key: 'house-a', d: 3765, side: 1, front: 14.0, lights: 0.65 },
  { key: 'house-c', d: 296, side: 1, front: 13.0, lights: 0.7 },
  { key: 'chalet', d: 336, side: 1, front: 13.0, yaw: 3, lights: 0.75 },
];

/** Street lamps in the hamlet: road distance and side (they stand 1 m beyond the shoulder). */
const LAMPS: readonly [number, 1 | -1][] = [[1230, 1], [1256, -1], [1286, -1], [1310, 1], [1346, -1], [1376, 1], [1410, -1]];

export function planRoadside(input: RoadsidePlanInput): RoadsidePlan {
  const { road, height, level, seed, bench } = input;
  const strips = input.strips ?? [];
  const fr = createRoadFrame();
  const items: Placed[] = [];
  const plinths: Box[] = [];
  const patches: Patch[] = [];
  const wires: Wire[] = [];
  const signs: NameSign[] = [];
  const colliders: Box[] = [];
  const lamps: LakeLamp[] = [];
  const keepOut: KeepOut[] = [];
  const parked: ParkedCar[] = [];
  const garden: GardenPlant[] = [];
  /** oriented rectangles for the masks: [x, z, rotY, hx, hz, feather, groundToo] */
  const treeRects: { x: number; z: number; rotY: number; hx: number; hz: number; feather: number; weight?: number }[] = [];
  const groundRects: { x: number; z: number; rotY: number; hx: number; hz: number; feather: number; weight?: number }[] = [];
  let n = 0;
  const rnd = (k: number): number => hash01(n, k, 7, seed);

  /** world point of a local (x, z) offset from a placing */
  const toWorld = (cx: number, cz: number, rotY: number, lx: number, lz: number): [number, number] => {
    const c = Math.cos(rotY), s = Math.sin(rotY);
    return [cx + lx * c + lz * s, cz - lx * s + lz * c];
  };
  const occupiedOuter = (d: number, side: 1 | -1): number => {
    let o = 0;
    for (const s of strips) if (s.side === side && road.wrap(d - s.from) <= road.wrap(s.to - s.from)) o = Math.max(o, s.outer);
    return o;
  };
  const place = (key: ModelKey, x: number, y: number, z: number, rotY: number, distance: number, scale: readonly [number, number, number] = [1, 1, 1], lights = 0): Placed => {
    n++;
    const p: Placed = { key, x, y, z, rotY, scale, lights, seed: rnd(1), distance };
    items.push(p);
    return p;
  };
  /** a box collider over the model's footprint, from `bottom` up to `top` */
  const footprintCollider = (key: ModelKey, x: number, z: number, rotY: number, bottom: number, top: number, sx = 1, sz = 1): void => {
    const b = ROADSIDE_MODELS[key]!.base;
    const cx = ((b[0]! + b[2]!) / 2) * sx, cz = ((b[1]! + b[3]!) / 2) * sz;
    const [wx, wz] = toWorld(x, z, rotY, cx, cz);
    colliders.push({ x: wx, y: (bottom + top) / 2, z: wz, hx: Math.max(0.08, ((b[2]! - b[0]!) / 2) * sx), hy: (top - bottom) / 2, hz: Math.max(0.08, ((b[3]! - b[1]!) / 2) * sz), rotY });
  };

  // ------------------------------------------------------------------ buildings
  const building = (spec: BuildingSpec): void => {
    const m = ROADSIDE_MODELS[spec.key]!;
    const side = spec.side;
    road.frameAt(spec.d, fr);
    const rotY = Math.atan2(-side * fr.rx, -side * fr.rz) + (spec.yaw ?? 0) * DEG;
    const [bx0, bz0, bx1, bz1] = m.base as [number, number, number, number];
    // origin so that the front wall stands `front` metres from the centre line
    const lateral = side * (spec.front + bz1);
    const x = fr.px + fr.rx * lateral, z = fr.pz + fr.rz * lateral;
    // the ground under the footprint and at the door
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i <= 4; i++) {
      for (let k = 0; k <= 4; k++) {
        const [wx, wz] = toWorld(x, z, rotY, bx0 + ((bx1 - bx0) * i) / 4, bz0 + ((bz1 - bz0) * k) / 4);
        const h = height(wx, wz);
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
      }
    }
    const [dx, dz] = toWorld(x, z, rotY, 0, bz1 + 0.8);
    const door = height(dx, dz);
    const floor = Math.max(door + 0.12, hi - 0.6);
    const water = spec.key === 'boathouse' || spec.key === 'jetty';
    const y = water ? level : spec.key === 'chapel' ? floor - 0.3 : floor;
    place(spec.key, x, y, z, rotY, spec.d, [1, 1, 1], spec.lights ?? 0);
    // a plinth where the ground falls away under it
    if (!water && floor - lo > 0.06) {
      const bottom = lo - 0.6;
      const [cx, cz] = toWorld(x, z, rotY, (bx0 + bx1) / 2, (bz0 + bz1) / 2);
      plinths.push({ x: cx, y: (floor + 0.03 + bottom) / 2, z: cz, hx: (bx1 - bx0) / 2 + 0.04, hy: (floor + 0.03 - bottom) / 2, hz: (bz1 - bz0) / 2 + 0.04, rotY });
    }
    // the chapel's scan ends in a ragged edge up to 1.3 m above its own ground: rubble stone stands
    // just behind its walls, so the gaps show masonry instead of daylight
    if (spec.key === 'chapel') {
      const [cx, cz] = toWorld(x, z, rotY, (bx0 + bx1) / 2, (bz0 + bz1) / 2);
      plinths.push({ x: cx, y: y + 0.7, z: cz, hx: (bx1 - bx0) / 2 - 0.3, hy: 0.85, hz: (bz1 - bz0) / 2 - 0.3, rotY });
    }
    footprintCollider(spec.key, x, z, rotY, Math.min(lo, floor) - 0.5, floor + Math.min(m.size[1]!, 6));
    // the yard between the road and the front wall
    const yard = spec.yard ?? 'gravel';
    const yardFrom = bench + 0.4, yardTo = spec.front + 0.3;
    if (yard !== 'none' && yardTo - yardFrom > 1) {
      const halfAlong = yard === 'cobble' ? (bx1 - bx0) / 2 + 3 : Math.min(1.7, (bx1 - bx0) / 2);
      const mid = side * (yardFrom + yardTo) / 2;
      patches.push({ kind: yard, x: fr.px + fr.rx * mid, z: fr.pz + fr.rz * mid, rotY, hx: halfAlong, hz: (yardTo - yardFrom) / 2 });
    }
    // a front-garden wall along the road, broken for the drive
    if (spec.wall !== undefined) {
      const half = (bx1 - bx0) / 2 + 1.5;
      wallRun(spec.d - half, spec.d - 2.4, side, spec.wall);
      wallRun(spec.d + 2.4, spec.d + half, side, spec.wall);
    }
    if (spec.wall !== undefined) gardenRound(spec, x, z, rotY, [bx0, bz0, bx1, bz1]);
    // life round a house: pots by the door, a bin at the corner, now and then a bench along the front
    // wall or a table and chairs in the garden (only on houses with a garden wall: the hamlet's)
    if (spec.wall !== undefined && (spec.lights ?? 0) > 0) {
      const at = (lx: number, lz: number): [number, number, number] => {
        const [wx, wz] = toWorld(x, z, rotY, lx, lz);
        return [wx, Math.max(height(wx, wz), floor - 0.05), wz];
      };
      const front = bz1 + 0.55;
      for (const sx of [-1.25, 1.25]) {
        const [px, py, pz] = at(sx, front);
        place('potplant', px, py, pz, rnd(11) * 6.28, spec.d, [2.4 + rnd(12), 2.4 + rnd(12), 2.4 + rnd(12)]);
      }
      const corner = rnd(13) < 0.5 ? -1 : 1;
      const [bx, by, bz] = at(corner * ((bx1 - bx0) / 2 - 0.8), front + 0.2);
      place('bin', bx, by, bz, rotY + (rnd(14) - 0.5) * 0.6, spec.d);
      const extra = rnd(15);
      if (extra < 0.45) {
        const [qx, qy, qz] = at(-corner * ((bx1 - bx0) / 4 + 0.5), front + 0.15);
        place('bench', qx, qy, qz, rotY, spec.d);
      } else if (extra < 0.8) {
        // in the side garden, beside the house
        const [tx, ty, tz] = at(-corner * ((bx1 - bx0) / 2 + 2.2), bz1 - 2.2);
        place('table', tx, ty, tz, rotY + rnd(16), spec.d);
        for (const a of [0.4, 2.4, 4.2]) {
          const cx = tx + Math.sin(rotY + a) * 0.75, cz = tz + Math.cos(rotY + a) * 0.75;
          place('chair', cx, Math.max(height(cx, cz), floor - 0.05), cz, rotY + a + Math.PI, spec.d);
        }
      }
      if (rnd(17) < 0.5) {
        const [ax, ay, az] = at(corner * ((bx1 - bx0) / 2 - 2.2), front + 1.4);
        place('planter', ax, ay, az, rotY, spec.d);
      }
    }
    // keep trees off the house, its yard and its garden, and grass off the house and the yard
    const along = (bx1 - bx0) / 2;
    keepOut.push({ from: spec.d - along - 5, to: spec.d + along + 5, side, inner: 0, outer: spec.front + (bz1 - bz0) + 6 });
    treeRects.push({ x, z, rotY, hx: along + 6, hz: (bz1 - bz0) / 2 + 7, feather: 6 });
    groundRects.push({ x: (toWorld(x, z, rotY, (bx0 + bx1) / 2, (bz0 + bz1) / 2))[0], z: (toWorld(x, z, rotY, (bx0 + bx1) / 2, (bz0 + bz1) / 2))[1], rotY, hx: along + 0.3, hz: (bz1 - bz0) / 2 + 0.3, feather: 1 });
  };

  /** a run of the dry-stone wall along the road at a lateral offset (4 m stones, scaled to fit) */
  function plant(species: string, x: number, z: number, scale: number, k: number): void {
    garden.push({ species, x, y: height(x, z) - 0.04, z, yaw: hash01(k, 21, garden.length, seed) * Math.PI * 2, scale: scale * (0.88 + 0.24 * hash01(k, 22, garden.length, seed)) });
  }

  /** a garden round a hamlet house: mown lawn, hedges down both sides, a rail fence behind, flowers in front */
  function gardenRound(spec: BuildingSpec, x: number, z: number, rotY: number, box: readonly [number, number, number, number]): void {
    const [x0, z0, x1, z1] = box;
    const left = x0 - 3.2, right = x1 + 3.2, back = z0 - 5, front = z1 + spec.front - (spec.wall ?? spec.front) - 0.4;
    const [cx, cz] = toWorld(x, z, rotY, (left + right) / 2, (back + front) / 2);
    patches.push({ kind: 'lawn', x: cx, z: cz, rotY, hx: (right - left) / 2, hz: (front - back) / 2 });
    const k = Math.round(spec.d) * spec.side;
    for (const lx of [left + 0.3, right - 0.3]) {
      for (let lz = back + 0.6; lz < front - 1.2; lz += 0.85) {
        const [px, pz] = toWorld(x, z, rotY, lx, lz);
        plant(Math.floor(lz) % 3 === 0 ? 'bush-leafy-d' : 'bush-leafy-a', px, pz, 0.8, k);
      }
    }
    // flowers under the front windows, clear of the door, and along the garden wall
    for (let lx = x0 + 0.7; lx < x1 - 0.5; lx += 1.15) {
      if (Math.abs(lx) < 2.2) continue;
      const [px, pz] = toWorld(x, z, rotY, lx, z1 + 0.75);
      plant(hash01(k, Math.round(lx * 10), 23, seed) < 0.45 ? 'azalea-pink' : 'flower-pink', px, pz, 0.85, k);
    }
    for (let lx = left + 1.2; lx < right - 1; lx += 1.6) {
      if (Math.abs(lx) < 3.2) continue;
      const [px, pz] = toWorld(x, z, rotY, lx, front - 0.5);
      plant(hash01(k, Math.round(lx * 10), 24, seed) < 0.5 ? 'flower-yellow' : 'azalea-pink', px, pz, 0.9, k);
    }
    const m = ROADSIDE_MODELS.fence!;
    const count = Math.max(1, Math.round((right - left) / m.size[0]!)), seg = (right - left) / count;
    for (let i = 0; i < count; i++) {
      const [px, pz] = toWorld(x, z, rotY, left + seg * (i + 0.5), back);
      const [ax, az] = toWorld(x, z, rotY, left + seg * i, back), [bx, bz] = toWorld(x, z, rotY, left + seg * (i + 1), back);
      const y = Math.min(height(ax, az), height(bx, bz), height(px, pz)) - 0.05;
      place('fence', px, y, pz, rotY, spec.d, [seg / m.size[0]!, 1, 1]);
      footprintCollider('fence', px, pz, rotY, y - 0.3, y + m.size[1]!, seg / m.size[0]!, 1);
    }
  }

  function wallRun(from: number, to: number, side: 1 | -1, lateral: number, key: ModelKey = 'wall', heightScale = 1.5): void {
    const m = ROADSIDE_MODELS[key]!;
    const unit = m.size[0]!;
    const len = to - from;
    if (len < 1) return;
    const count = Math.max(1, Math.round(len / unit));
    const seg = len / count;
    for (let i = 0; i < count; i++) {
      const d = from + seg * (i + 0.5);
      road.frameAt(d, fr);
      const x = fr.px + fr.rx * side * lateral, z = fr.pz + fr.rz * side * lateral;
      // local +X along the road
      const rotY = Math.atan2(-fr.tz, fr.tx) + (key === 'fence' ? 0 : (hash01(i, 3, n, seed) - 0.5) * 0.02);
      const [ax, az] = toWorld(x, z, rotY, -seg / 2, 0), [bx, bz] = toWorld(x, z, rotY, seg / 2, 0);
      const y = Math.min(height(ax, az), height(bx, bz), height(x, z)) - 0.06;
      const sx = (seg / unit) * 1.01;
      place(key, x, y, z, rotY, d, [sx, heightScale, key === 'fence' ? 1 : 1.1]);
      footprintCollider(key, x, z, rotY, y - 0.3, y + m.size[1]! * heightScale, sx, 1);
    }
    keepOut.push({ from: from - 1, to: to + 1, side, inner: lateral - 1.5, outer: lateral + 1.5 });
  }

  for (const s of HAMLET) building(s);
  for (const s of COUNTRY) {
    building(s);
    // a farm keeps a meadow round it
    const p = items[items.length - 1]!;
    const m = ROADSIDE_MODELS[s.key]!;
    treeRects.push({ x: p.x, z: p.z, rotY: p.rotY, hx: m.size[0]! / 2 + 16, hz: m.size[2]! / 2 + 14, feather: 10 });
  }

  // ------------------------------------------------------------------ the hamlet's square, lamps, bus stop, signs
  const lampInfo = ROADSIDE_MODELS.lamp!;
  for (const [d, side] of LAMPS) {
    road.frameAt(d, fr);
    const lateral = Math.max(bench + 1.0, occupiedOuter(d, side) + 0.6);
    const x = fr.px + fr.rx * side * lateral, z = fr.pz + fr.rz * side * lateral;
    // the lantern hangs off its arm toward the road: local −X points at the road
    const rotY = Math.atan2(-side * fr.rz, side * fr.rx);
    const y = height(x, z) - 0.05;
    place('lamp', x, y, z, rotY, d);
    footprintCollider('lamp', x, z, rotY, y - 0.3, y + 3.2);
    const [hx, hz] = toWorld(x, z, rotY, lampInfo.min[0]! + 0.09, 0);
    lamps.push({ position: { x: hx, y: y + lampInfo.max[1]! - 0.78, z: hz }, color: '#ffd59a', radiance: 15, radius: 0.11 });
  }
  {
    // the bus stop on the lake side, opposite the café, with a bin
    const d = 1312, side = 1 as const;
    road.frameAt(d, fr);
    const m = ROADSIDE_MODELS.busstop!;
    const lateral = side * (bench + 1.6 + m.base[3]!);
    const x = fr.px + fr.rx * lateral, z = fr.pz + fr.rz * lateral;
    const rotY = Math.atan2(-side * fr.rx, -side * fr.rz);
    const y = height(x, z) - 0.04;
    place('busstop', x, y, z, rotY, d);
    footprintCollider('busstop', x, z, rotY, y - 0.3, y + 2.6);
    patches.push({ kind: 'cobble', x: fr.px + fr.rx * side * (bench + 1.6), z: fr.pz + fr.rz * side * (bench + 1.6), rotY, hx: 3.2, hz: 1.4 });
    const [bx, bz] = toWorld(x, z, rotY, m.base[2]! + 0.7, 0.6);
    place('bin', bx, height(bx, bz) - 0.02, bz, rotY + 0.3, d);
  }
  {
    // the café's terrace on the square in front of the Italian house: tables, chairs, parasols, planters
    const d = 1300, side = -1 as const;
    road.frameAt(d, fr);
    const face = Math.atan2(-side * fr.rx, -side * fr.rz);
    for (const [k, along, lat, umbrella] of [[0, -4.6, 10.2, true], [1, 0.2, 9.4, false], [2, 4.8, 10.4, true], [3, 1.6, 12.6, false]] as const) {
      const cx = fr.px + fr.tx * along + fr.rx * side * lat, cz = fr.pz + fr.tz * along + fr.rz * side * lat;
      const ty = height(cx, cz);
      place('table', cx, ty, cz, face + k * 0.4, d);
      const chairs = 2 + (k % 2);
      for (let c = 0; c < chairs; c++) {
        const a = face + (c / chairs) * Math.PI * 2 + 0.5 + k;
        const px = cx + Math.sin(a) * 0.72, pz = cz + Math.cos(a) * 0.72;
        // the chair faces the table
        place('chair', px, height(px, pz), pz, a + Math.PI + (rnd(c + 3) - 0.5) * 0.5, d);
      }
      if (umbrella) place('parasol', cx, ty, cz, rnd(9) * 6.28, d);
    }
    for (const along of [-6.5, -3.5, 3.5, 6.5]) {
      const lat = bench + 1.0;
      const px = fr.px + fr.tx * along + fr.rx * side * lat, pz = fr.pz + fr.tz * along + fr.rz * side * lat;
      place('planter', px, height(px, pz), pz, Math.atan2(-fr.tz, fr.tx), d);
    }
    for (const along of [-1.6, 1.6]) {
      const lat = 14.6;
      const px = fr.px + fr.tx * along + fr.rx * side * lat, pz = fr.pz + fr.tz * along + fr.rz * side * lat;
      place('potplant', px, height(px, pz), pz, rnd(4) * 6.28, d, [2.6, 2.6, 2.6]);
    }
    // a bench in front of the chapel, facing the road
    const dc = 1331;
    road.frameAt(dc, fr);
    const bl = 9.0;
    const bxw = fr.px + fr.rx * side * bl, bzw = fr.pz + fr.rz * side * bl;
    place('bench', bxw, height(bxw, bzw), bzw, Math.atan2(-side * fr.rx, -side * fr.rz), dc);
  }
  for (const [d, side, inbound] of [[HAMLET_SPAN.from, 1, true], [HAMLET_SPAN.to, -1, false]] as const) {
    road.frameAt(d, fr);
    const lateral = Math.max(bench + 0.9, occupiedOuter(d, side) + 0.5);
    const x = fr.px + fr.rx * side * lateral, z = fr.pz + fr.rz * side * lateral;
    // the plate faces the drivers coming in
    const rotY = inbound ? Math.atan2(-fr.tx, -fr.tz) : Math.atan2(fr.tx, fr.tz);
    signs.push({ x, y: height(x, z), z, rotY, name: HAMLET_NAME });
    colliders.push({ x, y: height(x, z) + 1, z, hx: 0.6, hy: 1, hz: 0.06, rotY });
  }
  // (where the ground beside the street is level with it: further south it lies two metres lower)
  // cars parked on the gravel beside the road, facing the way the traffic on their side goes
  for (const [vehicle, d, side, color] of [['hatch', 1372, 1, '#2b4a6f'], ['van', 1383, 1, '#e8e6e0'], ['saloon', 1331, -1, '#7a1f1f']] as const) {
    road.frameAt(d, fr);
    const lateral = bench + 2.1;
    const x = fr.px + fr.rx * side * lateral, z = fr.pz + fr.rz * side * lateral;
    const fx = fr.tx * side, fz = fr.tz * side;
    const rotY = Math.atan2(-fz, fx);
    // level parking: the highest ground under the car, on a stone-edged pad where the bank falls away
    let y = -Infinity, low = Infinity;
    for (const lx of [-2.6, 0, 2.6]) {
      for (const lz of [-1.1, 0, 1.1]) {
        const [px, pz] = toWorld(x, z, rotY, lx, lz);
        const h = height(px, pz);
        y = Math.max(y, h);
        low = Math.min(low, h);
      }
    }
    if (y - low > 0.12) plinths.push({ x, y: (y + low) / 2 - 0.2, z, hx: 2.8, hy: (y - low) / 2 + 0.2, hz: 1.2, rotY });
    parked.push({ vehicle, x, y, z, rotY, color });
    // the car's own frame has +X forward: a box 4.4 × 1.8 m, turned so its length runs along the road
    colliders.push({ x, y: y + 0.75, z, hx: 2.2, hy: 0.75, hz: 0.9, rotY });
    patches.push({ kind: 'gravel', x, z, rotY: Math.atan2(fr.tx, fr.tz), hx: 1.4, hz: 3.2 });
    keepOut.push({ from: d - 5, to: d + 5, side, inner: 0, outer: lateral + 3 });
  }

  // a paved footpath down both sides of the street, between the road's edge and the garden walls
  for (const side of [1, -1] as const) {
    for (let d = HAMLET_SPAN.from + 9; d <= HAMLET_SPAN.to - 9; d += 3) {
      road.frameAt(d, fr);
      const from = road.halfWidth + 0.3, to = bench + 0.15, lat = side * (from + to) / 2;
      patches.push({ kind: 'cobble', x: fr.px + fr.rx * lat, z: fr.pz + fr.rz * lat, rotY: Math.atan2(fr.tx, fr.tz), hx: (to - from) / 2, hz: 2.1 });
    }
  }

  // the hamlet's band along the road: the wood thins out between the houses (garden trees stay);
  // the houses, yards, lamps, the bus stop and the cars keep their own strips clear
  for (let d = HAMLET_SPAN.from + 8; d <= HAMLET_SPAN.to - 8; d += 8) {
    road.frameAt(d, fr);
    treeRects.push({ x: fr.px, z: fr.pz, rotY: Math.atan2(fr.tx, fr.tz), hx: 34, hz: 6, feather: 10, weight: 0.6 });
  }
  for (const [d, side] of LAMPS) keepOut.push({ from: d - 3, to: d + 3, side, inner: 0, outer: bench + 4 });
  keepOut.push({ from: 1306, to: 1318, side: 1, inner: 0, outer: bench + 6 });
  for (const s of [HAMLET_SPAN.from, HAMLET_SPAN.to]) for (const side of [1, -1] as const) keepOut.push({ from: s - 3, to: s + 3, side, inner: 0, outer: bench + 3 });

  // ------------------------------------------------------------------ farms: hay, a tractor, fences and a gate, a wayside shrine
  const local = (d: number, side: 1 | -1, lateral: number, along = 0): [number, number] => {
    road.frameAt(d, fr);
    return [fr.px + fr.tx * along + fr.rx * side * lateral, fr.pz + fr.tz * along + fr.rz * side * lateral];
  };
  const along = (d: number): number => { road.frameAt(d, fr); return Math.atan2(-fr.tz, fr.tx); };
  /** turn that faces a model's front toward the road from the given side */
  const facing = (d: number, side: 1 | -1): number => { road.frameAt(d, fr); return Math.atan2(-side * fr.rx, -side * fr.rz); };
  const prop = (key: ModelKey, d: number, side: 1 | -1, lateral: number, rotY: number, solid = true): void => {
    const [x, z] = local(d, side, lateral);
    const y = height(x, z) - 0.03;
    place(key, x, y, z, rotY, d);
    if (solid) footprintCollider(key, x, z, rotY, y - 0.3, y + Math.min(ROADSIDE_MODELS[key]!.size[1]!, 2.5));
  };
  // the farm on the ledge inside the first hairpin
  prop('tractor', 3373, -1, 13.5, along(3373) + 0.25);
  for (const [d, lat, turn] of [[3399, 30, 0.3], [3402, 33, 1.9], [3396, 35, 2.8], [3418, 28, 0.9]] as const) prop('hay', d, -1, lat, turn);
  fenceRun(3352, 3383.5, -1, 7.6);
  fenceRun(3392.5, 3425, -1, 7.6);
  prop('gate', 3388, -1, 7.6, along(3388) + Math.PI / 2);
  // the farm on the ledge of the second hairpin
  fenceRun(3742, 3760.5, 1, 7.8);
  fenceRun(3769.5, 3800, 1, 7.8);
  prop('shrine', 3757, 1, 6.6, facing(3757, 1));
  for (const [d, lat, turn] of [[3779, 30, 0.6], [3783, 27, 2.2], [3794, 31, 1.2]] as const) prop('hay', d, 1, lat, turn);
  prop('tractor', 3792, 1, 21, along(3792) + 1.4);
  // the farmhouse at the end of the wood
  fenceRun(1585, 1615, -1, 7.4);
  prop('shrine', 1553, -1, 6.4, facing(1553, -1));
  // benches and a picnic table at the overlook, facing the view
  {
    const d0 = 4248;
    road.frameAt(d0, fr);
    const out = Math.atan2(fr.rx, fr.rz);
    prop('bench', 4244, 1, 14.5, out);
    prop('bench', 4252, 1, 14.5, out);
    prop('picnic', 4262, 1, 20, out + 0.2);
    prop('bin', 4240, 1, 12.5, out);
    // the lay-by's gravel, in lengths that follow the road and overlap
    for (let d = 4241; d <= 4267; d += 6.5) {
      road.frameAt(d, fr);
      const lat = 7.9;
      patches.push({ kind: 'gravel', x: fr.px + fr.rx * lat, z: fr.pz + fr.rz * lat, rotY: Math.atan2(fr.tx, fr.tz), hx: 3.1, hz: 4.6 });
    }
  }

  /** split-rail fence along the road */
  function fenceRun(from: number, to: number, side: 1 | -1, lateral: number): void {
    wallRun(from, to, side, lateral, 'fence', 1);
  }

  // ------------------------------------------------------------------ the boathouse and the jetty below the lakeside house
  {
    const side = 1 as const;
    // the boathouse stands on its stilts in the shallows, the jetty runs out from the shore
    for (const [key, d] of [['boathouse', 316], ['jetty', 357]] as const) {
      // walk out from the road to the water's edge
      let lat = 30;
      for (; lat < 70; lat += 0.5) {
        const [x, z] = local(d, side, lat);
        if (height(x, z) < level + 0.25) break;
      }
      const m = ROADSIDE_MODELS[key]!;
      road.frameAt(d, fr);
      // its length runs out into the lake (local +Z out)
      const rotY = Math.atan2(side * fr.rx, side * fr.rz);
      const out = key === 'jetty' ? lat + (m.size[2]! / 2) - 2.5 : lat + 1.2;
      const [x, z] = local(d, side, out);
      // the jetty's deck and the boathouse's floor half a metre above the water
      const y = level + (key === 'jetty' ? 0.55 - m.deck : -0.6);
      place(key, x, y, z, rotY, d);
      treeRects.push({ x, z, rotY, hx: m.size[0]! / 2 + 3, hz: m.size[2]! / 2 + 3, feather: 3 });
    }
  }

  // ------------------------------------------------------------------ a power line along the east shore to the lakeside houses
  // (no further: it would clear the birches beside the road, which the owner likes)
  {
    const poleInfo = ROADSIDE_MODELS.pole!;
    const top = poleInfo.deck + 0.12;
    const arms = [-1.42, -0.52, 1.42];
    const line: { x: number; y: number; z: number; rotY: number }[] = [];
    const side = -1 as const;
    const ends: [number, number][] = [[150, 355]];
    for (const [from, to] of ends) {
      let prev: { x: number; y: number; z: number; rotY: number } | null = null;
      for (let d = from; d <= to; d += 41) {
        road.frameAt(d, fr);
        const kindLat = Math.max(7.6, occupiedOuter(d, side) + 1.6);
        const x = fr.px + fr.rx * side * kindLat, z = fr.pz + fr.rz * side * kindLat;
        const y = height(x, z) - 0.1;
        if (y < level + 1) { prev = null; continue; }
        // the cross-arm square to the line, so across the road
        const rotY = Math.atan2(-fr.rz, fr.rx);
        place('pole', x, y, z, rotY, d);
        colliders.push({ x, y: y + 3, z, hx: 0.14, hy: 3.3, hz: 0.14, rotY });
        keepOut.push({ from: d - 22, to: d + 22, side, inner: kindLat - 4, outer: kindLat + 4 });
        treeRects.push({ x, z, rotY, hx: 5, hz: 5, feather: 3 });
        const cur = { x, y, z, rotY };
        if (prev) {
          for (const a of arms) {
            const [ax, az] = toWorld(prev.x, prev.z, prev.rotY, a, 0);
            const [bx, bz] = toWorld(cur.x, cur.z, cur.rotY, a, 0);
            wires.push({ a: { x: ax, y: prev.y + top, z: az }, b: { x: bx, y: cur.y + top, z: bz }, sag: 0.55 + 0.1 * rnd(Math.round(a * 10) + 20) });
          }
        }
        line.push(cur);
        prev = cur;
      }
    }
  }

  // ------------------------------------------------------------------ the masks, rasterised for quick lookups
  const raster = (rects: typeof treeRects): ((x: number, z: number) => number) => {
    if (rects.length === 0) return () => 0;
    const CELL = 2;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const r of rects) {
      const e = Math.hypot(r.hx, r.hz) + r.feather;
      minX = Math.min(minX, r.x - e); maxX = Math.max(maxX, r.x + e);
      minZ = Math.min(minZ, r.z - e); maxZ = Math.max(maxZ, r.z + e);
    }
    const nx = Math.ceil((maxX - minX) / CELL) + 1, nz = Math.ceil((maxZ - minZ) / CELL) + 1;
    const data = new Uint8Array(nx * nz);
    for (const r of rects) {
      const c = Math.cos(r.rotY), s = Math.sin(r.rotY);
      const e = Math.hypot(r.hx, r.hz) + r.feather;
      const i0 = Math.max(0, Math.floor((r.x - e - minX) / CELL)), i1 = Math.min(nx - 1, Math.ceil((r.x + e - minX) / CELL));
      const k0 = Math.max(0, Math.floor((r.z - e - minZ) / CELL)), k1 = Math.min(nz - 1, Math.ceil((r.z + e - minZ) / CELL));
      for (let k = k0; k <= k1; k++) {
        for (let i = i0; i <= i1; i++) {
          const dx = minX + i * CELL - r.x, dz = minZ + k * CELL - r.z;
          // into the rectangle's own frame (inverse turn)
          const lx = dx * c - dz * s, lz = dx * s + dz * c;
          const out = Math.max(Math.abs(lx) - r.hx, Math.abs(lz) - r.hz);
          const w = (out <= 0 ? 1 : out >= r.feather ? 0 : 1 - out / r.feather) * (r.weight ?? 1);
          const v = Math.round(w * 255);
          const o = k * nx + i;
          if (v > data[o]!) data[o] = v;
        }
      }
    }
    return (x: number, z: number): number => {
      const u = (x - minX) / CELL, v = (z - minZ) / CELL;
      if (u < 0 || v < 0 || u > nx - 1 || v > nz - 1) return 0;
      const i = Math.min(nx - 2, Math.floor(u)), k = Math.min(nz - 2, Math.floor(v));
      const fu = u - i, fv = v - k, o = k * nx + i;
      return ((data[o]! * (1 - fu) + data[o + 1]! * fu) * (1 - fv) + (data[o + nx]! * (1 - fu) + data[o + nx + 1]! * fu) * fv) / 255;
    };
  };
  for (const p of patches) {
    treeRects.push({ x: p.x, z: p.z, rotY: p.rotY, hx: p.hx + 2, hz: p.hz + 2, feather: 3 });
    groundRects.push({ x: p.x, z: p.z, rotY: p.rotY, hx: p.hx, hz: p.hz, feather: 0.8 });
  }
  return { items, garden, parked, plinths, patches, wires, signs, colliders, lamps, keepOut, treeMask: raster(treeRects), groundMask: raster(groundRects) };
}
