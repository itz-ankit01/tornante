/**
 * Test and dev fixtures for the car lane: synthetic RoadPaths (a closed loop of gentle S-bends on
 * a polar Fourier curve, a straight with an optional gradient) and Rapier worlds to drive them on
 * (a flat or tilted plane, a ribbon that follows any RoadPath, fixed posts). Used by
 * tests/unit/car.*.test.ts (Node) and the dev harness (browser).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PhysicsContext, RoadPath, RoadSample, Vec3 } from '../../src/app/types';
import { PHYSICS_DT } from '../../src/app/types';
import { SOLVER_ITERATIONS } from '../../src/app/physics';

export interface LoopRoadOptions {
  /** mean radius, m */
  radius?: number;
  /** [harmonic, relative amplitude, phase] terms of r(theta) */
  harmonics?: readonly (readonly [number, number, number])[];
  halfWidth?: number;
  /** resample spacing, m */
  spacing?: number;
  /** ground height of the road */
  y?: number;
}

export interface LoopRoad extends RoadPath {
  /** max |curvature| along the loop, 1/m */
  readonly maxCurvature: number;
  readonly minCurvature: number;
}

/** A closed loop in the XZ plane (Y up) with S-bends; distances wrap. */
export function createLoopRoad(options: LoopRoadOptions = {}): LoopRoad {
  const R0 = options.radius ?? 210;
  const harmonics = options.harmonics ?? [
    [3, 0.13, 0.4],
    [5, 0.025, 1.3],
  ];
  const halfWidth = options.halfWidth ?? 3.2;
  const spacing = options.spacing ?? 0.5;
  const y = options.y ?? 0;

  // dense polar samples
  const dense: Vec3[] = [];
  const N = 40000;
  for (let i = 0; i < N; i++) {
    const th = (2 * Math.PI * i) / N;
    let r = 1;
    for (const [k, a, ph] of harmonics) r += a * Math.sin(k * th + ph);
    r *= R0;
    dense.push({ x: r * Math.cos(th), y, z: r * Math.sin(th) });
  }
  const cum: number[] = [0];
  for (let i = 1; i <= N; i++) {
    const a = dense[i - 1]!;
    const b = dense[i % N]!;
    cum.push(cum[i - 1]! + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const length = cum[N]!;
  const count = Math.floor(length / spacing);
  const step = length / count;
  const pts: Vec3[] = [];
  let j = 0;
  for (let i = 0; i < count; i++) {
    const s = i * step;
    while (cum[j + 1]! < s) j++;
    const t = (s - cum[j]!) / (cum[j + 1]! - cum[j]!);
    const a = dense[j]!;
    const b = dense[(j + 1) % N]!;
    pts.push({ x: a.x + (b.x - a.x) * t, y, z: a.z + (b.z - a.z) * t });
  }
  const at = (i: number): Vec3 => pts[((i % count) + count) % count]!;
  const tangents: Vec3[] = [];
  const curv: number[] = [];
  for (let i = 0; i < count; i++) {
    const a = at(i - 1);
    const b = at(i + 1);
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dz);
    tangents.push({ x: dx / l, y: 0, z: dz / l });
  }
  for (let i = 0; i < count; i++) {
    const t0 = tangents[(i - 1 + count) % count]!;
    const t1 = tangents[(i + 1) % count]!;
    // signed: positive = turning left (counter-clockwise seen from +Y): (t0 x t1) . Y
    const crossY = t0.z * t1.x - t0.x * t1.z;
    curv.push(Math.asin(Math.max(-1, Math.min(1, crossY))) / (2 * step));
  }
  const maxCurvature = Math.max(...curv.map(Math.abs));
  const minCurvature = Math.min(...curv);

  const wrap = (d: number): number => ((d % length) + length) % length;

  const sample = (distance: number): RoadSample => {
    const d = wrap(distance);
    const f = d / step;
    const i = Math.floor(f);
    const t = f - i;
    const a = at(i);
    const b = at(i + 1);
    const ta = tangents[i % count]!;
    const tb = tangents[(i + 1) % count]!;
    let tx = ta.x + (tb.x - ta.x) * t;
    let tz = ta.z + (tb.z - ta.z) * t;
    const tl = Math.hypot(tx, tz);
    tx /= tl;
    tz /= tl;
    const tangent = { x: tx, y: 0, z: tz };
    const up = { x: 0, y: 1, z: 0 };
    // right = tangent x up
    const right = { x: -tz, y: 0, z: tx };
    const ka = curv[i % count]!;
    const kb = curv[(i + 1) % count]!;
    return {
      position: { x: a.x + (b.x - a.x) * t, y, z: a.z + (b.z - a.z) * t },
      tangent,
      up,
      right,
      distance: d,
      curvature: ka + (kb - ka) * t,
      halfWidth,
    };
  };

  const project = (p: Vec3, i: number): { d2: number; distance: number; lateral: number } => {
    const a = at(i);
    const b = at(i + 1);
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const len2 = abx * abx + abz * abz;
    let t = ((p.x - a.x) * abx + (p.z - a.z) * abz) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = a.x + abx * t;
    const cz = a.z + abz * t;
    const dx = p.x - cx;
    const dz = p.z - cz;
    const l = Math.sqrt(len2);
    // right of travel = (-tz, tx)
    const lateral = dx * (-abz / l) + dz * (abx / l);
    return { d2: dx * dx + dz * dz, distance: wrap((((i % count) + count) % count) * step + t * step), lateral };
  };

  const closest = (point: Vec3, hintDistance?: number): { distance: number; lateral: number } => {
    let best = { d2: Infinity, distance: 0, lateral: 0 };
    if (hintDistance !== undefined && Number.isFinite(hintDistance)) {
      const c = Math.round(wrap(hintDistance) / step);
      const w = Math.ceil(60 / step);
      for (let k = -w; k <= w; k++) {
        const r = project(point, c + k);
        if (r.d2 < best.d2) best = r;
      }
      if (best.d2 < 30 * 30) return { distance: best.distance, lateral: best.lateral };
    }
    for (let i = 0; i < count; i++) {
      const r = project(point, i);
      if (r.d2 < best.d2) best = r;
    }
    return { distance: best.distance, lateral: best.lateral };
  };

  return { length, closed: true, sample, closest, maxCurvature, minCurvature };
}

/**
 * A straight, open road along +X (for straight-line tests). `grade` is its rise per metre
 * travelled along X (0.05 = a 5 % climb); distances are arc lengths along the slope.
 */
export function createStraightRoad(length = 3000, halfWidth = 3.2, y = 0, grade = 0): RoadPath {
  const slope = Math.hypot(1, grade);
  const tangent = { x: 1 / slope, y: grade / slope, z: 0 };
  const up = { x: -grade / slope, y: 1 / slope, z: 0 };
  const sample = (distance: number): RoadSample => {
    const d = Math.max(0, Math.min(length, distance));
    const x = d / slope;
    return {
      position: { x, y: y + grade * x, z: 0 },
      tangent,
      up,
      right: { x: 0, y: 0, z: 1 },
      distance: d,
      curvature: 0,
      halfWidth,
    };
  };
  return {
    length,
    closed: false,
    sample,
    closest: (p) => ({ distance: Math.max(0, Math.min(length, p.x * slope)), lateral: p.z }),
  };
}

/** Rapier world at PHYSICS_DT with a large flat trimesh ground at height y. */
export function createFlatPhysics(R: typeof RAPIER, halfSize = 2500, y = 0): PhysicsContext {
  return createSlopePhysics(R, 0, 0, halfSize, y);
}

/**
 * Rapier world at PHYSICS_DT whose ground is one large tilted plane through (0, y, 0):
 * height = y + grade · x − crossfall · z, so a positive `grade` climbs along +X and a positive
 * `crossfall` falls away to the right of a car driving along +X.
 */
export function createSlopePhysics(R: typeof RAPIER, grade = 0, crossfall = 0, halfSize = 2500, y = 0): PhysicsContext {
  const world = new R.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = PHYSICS_DT;
  world.numSolverIterations = SOLVER_ITERATIONS; // as the game's world (src/app/physics.ts)
  // EXPERIMENT (lab only, to be removed): solver parameters from the environment
  {
    const e = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    if (e.P_PRED) world.integrationParameters.normalizedPredictionDistance = Number(e.P_PRED);
    if (e.P_ERR) world.integrationParameters.normalizedAllowedLinearError = Number(e.P_ERR);
    if (e.P_FREQ) world.integrationParameters.contact_natural_frequency = Number(e.P_FREQ);
    if (e.P_ITERS) world.numSolverIterations = Number(e.P_ITERS);
  }
  const h = halfSize;
  const at = (x: number, z: number): number[] => [x, y + grade * x - crossfall * z, z];
  const vertices = new Float32Array([...at(-h, -h), ...at(h, -h), ...at(h, h), ...at(-h, h)]);
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2]);
  const ground = world.createRigidBody(R.RigidBodyDesc.fixed());
  world.createCollider(R.ColliderDesc.trimesh(vertices, indices).setFriction(0.9), ground);
  return { RAPIER: R, world, step: () => world.step() };
}

/**
 * Rapier world at PHYSICS_DT with a ground ribbon that follows any RoadPath: flat across, as wide
 * as `halfWidth` either side of the centre line (asphalt plus verge), with the road's own
 * elevation. Enough to drive the real route's curves and gradients without the world lane.
 */
export function createRibbonPhysics(R: typeof RAPIER, road: RoadPath, halfWidth = 16, spacing = 2): PhysicsContext {
  const world = new R.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = PHYSICS_DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  const count = Math.max(8, Math.round(road.length / spacing));
  const rows = road.closed ? count : count + 1;
  const positions = new Float32Array(rows * 2 * 3);
  for (let i = 0; i < rows; i++) {
    const s = road.sample((i / count) * road.length);
    const right = normalise(cross3(s.tangent, s.up));
    for (let k = 0; k < 2; k++) {
      const side = k === 0 ? -halfWidth : halfWidth;
      positions[(i * 2 + k) * 3] = s.position.x + right.x * side;
      positions[(i * 2 + k) * 3 + 1] = s.position.y + right.y * side;
      positions[(i * 2 + k) * 3 + 2] = s.position.z + right.z * side;
    }
  }
  const quads = road.closed ? rows : rows - 1;
  const indices = new Uint32Array(quads * 6);
  for (let i = 0; i < quads; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = ((i + 1) % rows) * 2;
    const d = c + 1;
    // a = left, b = right of this row; c, d of the next: wound so the normals point up
    indices.set([a, b, c, b, d, c], i * 6);
  }
  const flags = R.TriMeshFlags.FIX_INTERNAL_EDGES | R.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  world.createCollider(R.ColliderDesc.trimesh(positions, indices, flags).setFriction(0.9));
  return { RAPIER: R, world, step: () => world.step() };
}

/** A fixed upright post (a tree trunk stand-in) standing on the ground at (x, z). */
export function addPost(physics: PhysicsContext, x: number, z: number, radius = 0.2, height = 6, groundY = 0): RAPIER.Collider {
  const { RAPIER: R, world } = physics;
  return world.createCollider(R.ColliderDesc.cylinder(height / 2, radius).setTranslation(x, groundY + height / 2, z).setFriction(0.6).setRestitution(0));
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
}

function normalise(a: Vec3): Vec3 {
  const l = Math.hypot(a.x, a.y, a.z) || 1;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}
