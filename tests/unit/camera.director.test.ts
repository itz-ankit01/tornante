import { describe, expect, it } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three/webgpu';
import { createCameraDirector, REFERENCE_ASPECT } from '../../src/camera';
import type { CameraCut, StradaCameraDirector } from '../../src/camera';
import { createVehicleState, createVehicleStateInterpolator, copyVehicleState } from '../../src/app/loop';
import { CAMERA_MODES, PHYSICS_DT } from '../../src/app/types';
import type { RoadPath, RoadSample, Vec3, VehicleState } from '../../src/app/types';

// ---------------------------------------------------------------------------------------------
// Synthetic road (same construction as camera.roadside.test.ts) and a car that follows it.
// ---------------------------------------------------------------------------------------------

function makeRoad(curve: (t: number) => [number, number, number], closed: boolean, halfWidth = 3.2, n = 4000): RoadPath {
  const pts: Vec3[] = [];
  for (let i = 0; i <= n; i++) {
    const [x, y, z] = curve(i / n);
    pts.push({ x, y, z });
  }
  const cum = [0];
  for (let i = 1; i <= n; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    cum.push(cum[i - 1]! + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
  }
  const length = cum[n]!;
  const locate = (d: number) => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid]! <= d) lo = mid;
      else hi = mid - 1;
    }
    const span = cum[lo + 1]! - cum[lo]!;
    return { i: lo, f: span > 0 ? (d - cum[lo]!) / span : 0 };
  };
  const sample = (distance: number): RoadSample => {
    const d = closed ? distance - length * Math.floor(distance / length) : Math.min(Math.max(distance, 0), length);
    const { i, f } = locate(d);
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const tl = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) || 1;
    const tangent = { x: (b.x - a.x) / tl, y: (b.y - a.y) / tl, z: (b.z - a.z) / tl };
    const rl = Math.hypot(tangent.z, tangent.x) || 1;
    const right = { x: -tangent.z / rl, y: 0, z: tangent.x / rl };
    const up = {
      x: right.y * tangent.z - right.z * tangent.y,
      y: right.z * tangent.x - right.x * tangent.z,
      z: right.x * tangent.y - right.y * tangent.x,
    };
    return {
      position: { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f },
      tangent,
      up,
      right,
      distance: d,
      curvature: 0,
      halfWidth,
    };
  };
  const closest = (point: Vec3, hint?: number) => {
    let best = Infinity;
    let bi = 0;
    const visit = (i: number) => {
      const p = pts[i]!;
      const d2 = (p.x - point.x) ** 2 + (p.z - point.z) ** 2;
      if (d2 < best) {
        best = d2;
        bi = i;
      }
    };
    if (hint === undefined) for (let i = 0; i < n; i++) visit(i);
    else {
      const centre = locate(closed ? hint - length * Math.floor(hint / length) : Math.min(Math.max(hint, 0), length)).i;
      for (let k = -150; k <= 150; k++) {
        let i = centre + k;
        if (closed) i = ((i % n) + n) % n;
        else if (i < 0 || i >= n) continue;
        visit(i);
      }
    }
    const s = sample(cum[bi]!);
    return { distance: cum[bi]!, lateral: (point.x - s.position.x) * s.right.x + (point.z - s.position.z) * s.right.z };
  };
  return { length, closed, sample, closest };
}

const loop = makeRoad((t) => {
  const a = t * Math.PI * 2;
  return [300 * Math.cos(a) + 45 * Math.cos(3 * a), 4 * Math.sin(2 * a), 200 * Math.sin(a) + 35 * Math.sin(2 * a)];
}, true);

const LANE = 1.6;
const RIDE_HEIGHT = 0.45;
const basis = new Matrix4();
const q = new Quaternion();
const vx = new Vector3();
const vy = new Vector3();
const vz = new Vector3();

/** The car in the right-hand lane at road distance `s`, moving at `speed` m/s. */
function carOnRoad(s: number, speed: number, out: VehicleState = createVehicleState()): VehicleState {
  const r = loop.sample(s);
  out.position.x = r.position.x + r.right.x * LANE + r.up.x * RIDE_HEIGHT;
  out.position.y = r.position.y + r.right.y * LANE + r.up.y * RIDE_HEIGHT;
  out.position.z = r.position.z + r.right.z * LANE + r.up.z * RIDE_HEIGHT;
  basis.makeBasis(vx.set(r.tangent.x, r.tangent.y, r.tangent.z), vy.set(r.up.x, r.up.y, r.up.z), vz.set(r.right.x, r.right.y, r.right.z));
  q.setFromRotationMatrix(basis);
  out.quaternion.x = q.x;
  out.quaternion.y = q.y;
  out.quaternion.z = q.z;
  out.quaternion.w = q.w;
  out.linearVelocity.x = r.tangent.x * speed;
  out.linearVelocity.y = r.tangent.y * speed;
  out.linearVelocity.z = r.tangent.z * speed;
  out.speedMps = speed;
  return out;
}

/** A car model root with a driver-eye anchor (car frame: +X forward, +Y up, +Z right). */
function makeCarModel(anchorRotation?: Quaternion) {
  const root = new Object3D();
  const anchor = new Object3D();
  anchor.position.set(0.1, 0.72, -0.35);
  if (anchorRotation) anchor.quaternion.copy(anchorRotation);
  root.add(anchor);
  const sync = (s: VehicleState) => {
    root.position.set(s.position.x, s.position.y, s.position.z);
    root.quaternion.set(s.quaternion.x, s.quaternion.y, s.quaternion.z, s.quaternion.w);
  };
  return { root, anchor, sync };
}

function forwardOf(s: VehicleState): Vector3 {
  return new Vector3(1, 0, 0).applyQuaternion(new Quaternion(s.quaternion.x, s.quaternion.y, s.quaternion.z, s.quaternion.w));
}

function cameraDirection(d: StradaCameraDirector): Vector3 {
  return d.camera.getWorldDirection(new Vector3());
}

function newDirector(options: Parameters<typeof createCameraDirector>[1] = {}) {
  const director = createCameraDirector({ road: loop, aspect: REFERENCE_ASPECT }, options);
  const cuts: CameraCut[] = [];
  director.onCut((c) => cuts.push(c));
  return { director, cuts };
}

/**
 * Drive the road: physics at 120 Hz, rendering at the frame times produced by `nextDt`,
 * with the state interpolated for rendering (as main.ts will do).
 */
function simulate(
  director: StradaCameraDirector,
  opts: { start: number; speed: number; seconds: number; nextDt: () => number; interpolate?: boolean; onFrame?: (t: number, drawn: VehicleState) => void },
) {
  const model = makeCarModel();
  const interpolator = createVehicleStateInterpolator();
  let s = opts.start;
  const physics = carOnRoad(s, opts.speed);
  interpolator.reset(physics);
  let accumulator = 0;
  let time = 0;
  const drawn = createVehicleState();
  director.update(physics, model.anchor, 0);
  while (time < opts.seconds) {
    const dt = opts.nextDt();
    time += dt;
    accumulator += dt;
    while (accumulator >= PHYSICS_DT) {
      accumulator -= PHYSICS_DT;
      s += opts.speed * PHYSICS_DT;
      carOnRoad(s, opts.speed, physics);
      interpolator.push(physics);
    }
    const alpha = accumulator / PHYSICS_DT;
    copyVehicleState(interpolator.sample(alpha), drawn); // what the car model shows
    model.sync(drawn);
    director.update(opts.interpolate === false ? physics : drawn, model.anchor, dt);
    opts.onFrame?.(time, drawn);
  }
  return { model, distance: s };
}

function lcg(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------

describe('createCameraDirector — modes', () => {
  it('starts in TPV and cycles through the eight views (families TPV, FPV, roadside) with one camera object', () => {
    const { director } = newDirector();
    const camera = director.camera;
    expect(director.mode).toBe('tpv');
    expect(director.view).toBe('chase');
    expect(CAMERA_MODES).toEqual(['tpv', 'fpv', 'roadside']);
    // chase → cockpit → bonnet → left → right → front → top → roadside → chase
    const families = Array.from({ length: 8 }, () => director.cycle());
    expect(families).toEqual(['fpv', 'fpv', 'tpv', 'tpv', 'tpv', 'tpv', 'roadside', 'tpv']);
    expect(director.view).toBe('chase');
    const model = makeCarModel();
    const state = carOnRoad(100, 20);
    model.sync(state);
    for (const mode of CAMERA_MODES) {
      director.setMode(mode);
      expect(director.update(state, model.anchor, 1 / 60)).toBe(camera);
    }
  });

  it('honours initialMode and ignores unknown modes', () => {
    const { director } = newDirector({ initialMode: 'roadside' });
    expect(director.mode).toBe('roadside');
    director.setMode('helicopter' as never);
    expect(director.mode).toBe('roadside');
  });

  it('switches instantly: the first frame after a switch is already the new view', () => {
    const { director } = newDirector();
    const model = makeCarModel();
    const state = carOnRoad(300, 25);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);

    director.setMode('fpv');
    director.update(state, model.anchor, 1 / 60);
    const eye = model.anchor.getWorldPosition(new Vector3());
    expect(director.camera.position.distanceTo(eye)).toBeLessThan(1e-9);
    expect(cameraDirection(director).angleTo(forwardOf(state))).toBeLessThan(1e-6);

    director.setMode('roadside');
    director.update(state, model.anchor, 1 / 60);
    const anchor = director.anchors[director.roadsideAnchor]!;
    expect(director.camera.position.distanceTo(new Vector3(anchor.position.x, anchor.position.y, anchor.position.z))).toBeLessThan(1);
    const toCar = new Vector3(state.position.x, state.position.y + 0.5, state.position.z).sub(director.camera.position);
    expect(cameraDirection(director).angleTo(toCar)).toBeLessThan(0.05); // opens with the car framed

    director.setMode('tpv');
    director.update(state, model.anchor, 1 / 60);
    const car = new Vector3(state.position.x, state.position.y, state.position.z);
    const offset = director.camera.position.clone().sub(car);
    expect(offset.dot(forwardOf(state))).toBeLessThan(-5.5); // behind
    expect(offset.y).toBeGreaterThan(1.2); // above
    expect(offset.length()).toBeLessThan(9);
  });

  it('applies each mode lens with a constant far plane', () => {
    const { director } = newDirector();
    const model = makeCarModel();
    const state = carOnRoad(500, 15);
    model.sync(state);
    const seen: Record<string, { fov: number; near: number; far: number }> = {};
    for (const mode of CAMERA_MODES) {
      director.setMode(mode);
      director.update(state, model.anchor, 1 / 60);
      seen[mode] = { fov: director.camera.fov, near: director.camera.near, far: director.camera.far };
    }
    expect(seen.tpv!.fov).toBe(60);
    expect(seen.fpv!.fov).toBe(70);
    expect(seen.roadside!.fov).toBeGreaterThanOrEqual(35);
    expect(seen.roadside!.fov).toBeLessThanOrEqual(50);
    expect(new Set(Object.values(seen).map((s) => s.far)).size).toBe(1);
    expect(seen.fpv!.near).toBeLessThan(seen.tpv!.near);
  });

  it('bumps projectionVersion only when the projection changes', () => {
    const { director } = newDirector();
    const model = makeCarModel();
    let s = 200;
    const step = () => {
      s += 0.5;
      const state = carOnRoad(s, 30);
      model.sync(state);
      director.update(state, model.anchor, 1 / 60);
    };
    step();
    const v0 = director.projectionVersion;
    for (let i = 0; i < 120; i++) step();
    expect(director.projectionVersion).toBe(v0); // steady TPV driving: fixed projection
    director.setMode('fpv');
    step();
    expect(director.projectionVersion).toBe(v0 + 1);
    director.setAspect(4 / 3);
    expect(director.projectionVersion).toBe(v0 + 2);
    expect(director.camera.aspect).toBeCloseTo(4 / 3, 12);
    expect(director.camera.fov).toBeGreaterThan(70); // narrower screen keeps the horizontal FOV
    director.setAspect(4 / 3);
    director.setAspect(Number.NaN);
    director.setAspect(-1);
    expect(director.projectionVersion).toBe(v0 + 2);
  });
});

describe('createCameraDirector — cuts', () => {
  it('reports start, mode, teleport and snap cuts once each', () => {
    const { director, cuts } = newDirector();
    const model = makeCarModel();
    const at = (s: number) => {
      const state = carOnRoad(s, 20);
      model.sync(state);
      director.update(state, model.anchor, 1 / 60);
    };
    at(100);
    at(100.3);
    director.cycle();
    at(100.6);
    at(100.9);
    at(900); // car reset elsewhere
    director.snap();
    at(900.3);
    expect(cuts.map((c) => c.reason)).toEqual(['start', 'mode', 'teleport', 'snap']);
    expect(cuts.map((c) => c.count)).toEqual([1, 2, 3, 4]);
    expect(director.cutCount).toBe(4);
  });

  it('re-locates the car on the road after snap() following a far reset (no stale search hint)', () => {
    const { director, cuts } = newDirector({ initialMode: 'roadside' });
    const model = makeCarModel();
    for (let s = 100; s < 103; s += 0.5) {
      const state = carOnRoad(s, 20);
      model.sync(state);
      director.update(state, model.anchor, 1 / 60);
    }
    const target = 1200;
    director.snap(); // what main.ts does right after car.resetTo(1200)
    const state = carOnRoad(target, 0);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);
    expect(cuts.at(-1)?.reason).toBe('snap');
    const anchor = director.anchors[director.roadsideAnchor]!;
    const gap = Math.abs(anchor.station - target);
    expect(Math.min(gap, loop.length - gap)).toBeLessThan(250);
  });

  it('snaps TPV straight behind the car after a teleport instead of flying there', () => {
    const { director } = newDirector();
    const model = makeCarModel();
    let state = carOnRoad(100, 20);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);
    state = carOnRoad(1200, 0);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);
    const distance = director.camera.position.distanceTo(new Vector3(state.position.x, state.position.y, state.position.z));
    expect(distance).toBeGreaterThan(6);
    expect(distance).toBeLessThan(7.5);
  });

  it('treats a sudden flip of the car (rollover reset) as a teleport', () => {
    const { director, cuts } = newDirector();
    const model = makeCarModel();
    const state = carOnRoad(100, 0);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);
    const flipped = carOnRoad(100, 0);
    const turned = new Quaternion(flipped.quaternion.x, flipped.quaternion.y, flipped.quaternion.z, flipped.quaternion.w).multiply(
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI),
    );
    Object.assign(flipped.quaternion, { x: turned.x, y: turned.y, z: turned.z, w: turned.w });
    director.update(flipped, model.anchor, 1 / 60);
    expect(cuts.at(-1)?.reason).toBe('teleport');
  });

  it('holds the last view on a non-finite state and recovers with a cut', () => {
    const { director, cuts } = newDirector();
    const model = makeCarModel();
    const state = carOnRoad(100, 20);
    model.sync(state);
    director.update(state, model.anchor, 1 / 60);
    const before = director.camera.position.clone();
    const broken = carOnRoad(100, 20);
    broken.position.x = Number.NaN;
    expect(() => director.update(broken, model.anchor, 1 / 60)).not.toThrow();
    expect(director.camera.position.equals(before)).toBe(true);
    director.update(carOnRoad(100.4, 20), model.anchor, 1 / 60);
    expect(Number.isFinite(director.camera.position.x)).toBe(true);
    expect(cuts.at(-1)?.reason).toBe('teleport');
  });

  it('unsubscribes cut listeners and survives a throwing one', () => {
    const { director } = newDirector();
    const model = makeCarModel();
    const seen: string[] = [];
    const off = director.onCut((c) => seen.push(c.reason));
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    director.onCut(() => {
      throw new Error('listener bug');
    });
    const state = carOnRoad(10, 0);
    director.update(state, model.anchor, 0);
    off();
    director.cycle();
    director.update(state, model.anchor, 1 / 60);
    console.error = original;
    expect(seen).toEqual(['start']);
    expect(errors.length).toBe(2);
  });
});

describe('createCameraDirector — smoothness', () => {
  /** Max deviation of the car's screen position from a straight line through its neighbours. */
  function screenJitter(interpolate: boolean): number {
    const { director } = newDirector();
    const random = lcg(7);
    const samples: { t: number; x: number; y: number }[] = [];
    const ndc = new Vector3();
    simulate(director, {
      start: 50,
      speed: 33,
      seconds: 6,
      interpolate,
      nextDt: () => 0.006 + random() * 0.019, // 6–25 ms: 40–165 fps, irregular
      onFrame: (t, drawn) => {
        ndc.set(drawn.position.x, drawn.position.y + 0.5, drawn.position.z).project(director.camera);
        if (t > 1) samples.push({ t, x: ndc.x, y: ndc.y });
      },
    });
    let worst = 0;
    for (let i = 1; i < samples.length - 1; i++) {
      const a = samples[i - 1]!;
      const b = samples[i]!;
      const c = samples[i + 1]!;
      const f = (b.t - a.t) / (c.t - a.t);
      worst = Math.max(worst, Math.abs(b.x - (a.x + (c.x - a.x) * f)), Math.abs(b.y - (a.y + (c.y - a.y) * f)));
    }
    return worst;
  }

  it('keeps the drawn car steady on screen at irregular frame rates (no 120 Hz stepping)', () => {
    const smooth = screenJitter(true);
    const stepped = screenJitter(false);
    // < 0.0006 NDC is under half a pixel on a 1664 px tall canvas.
    expect(smooth).toBeLessThan(0.0006);
    expect(stepped).toBeGreaterThan(smooth * 10);
  });

  it('moves the same way at 30, 60 and 144 fps', () => {
    /** camera position at the frame nearest t = 3.5 s (every rate has a frame there) */
    const at = (fps: number) => {
      const { director } = newDirector();
      let best = { gap: Infinity, position: new Vector3() };
      simulate(director, {
        start: 400,
        speed: 27,
        seconds: 4,
        nextDt: () => 1 / fps,
        onFrame: (t) => {
          const gap = Math.abs(t - 3.5);
          if (gap < best.gap) best = { gap, position: director.camera.position.clone() };
        },
      });
      expect(best.gap).toBeLessThan(1e-6);
      return best.position;
    };
    const at60 = at(60);
    expect(at(144).distanceTo(at60)).toBeLessThan(0.02);
    expect(at(30).distanceTo(at60)).toBeLessThan(0.05);
  });

  it('TPV trails a little farther at speed and stays above the road for a whole lap', () => {
    const { director } = newDirector();
    let minClearance = Infinity;
    const distances: number[] = [];
    const v = new Vector3();
    let hint = 0;
    simulate(director, {
      start: 0,
      speed: 40,
      seconds: loop.length / 40,
      nextDt: () => 1 / 60,
      onFrame: (_t, drawn) => {
        const cam = director.camera.position;
        const nearest = loop.closest(cam, hint);
        hint = nearest.distance;
        minClearance = Math.min(minClearance, cam.y - loop.sample(nearest.distance).position.y);
        distances.push(cam.distanceTo(v.set(drawn.position.x, drawn.position.y, drawn.position.z)));
      },
    });
    expect(minClearance).toBeGreaterThan(0.6 - 1e-6);
    const mean = distances.slice(120).reduce((a, b) => a + b, 0) / (distances.length - 120);
    expect(mean).toBeGreaterThan(6.8); // 6.4 m boom + pull-back at 40 m/s
    expect(mean).toBeLessThan(8.5);
  });
});

describe('createCameraDirector — FPV', () => {
  it('looks along the car whatever axis convention the cockpit anchor uses', () => {
    const state = carOnRoad(700, 20);
    const conventions = [
      undefined, // car frame: +X forward
      new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2), // camera frame: −Z forward
      new Quaternion().setFromEuler({ x: -Math.PI / 2, y: 0, z: 0, order: 'XYZ' } as never), // Z-up export
    ];
    for (const rotation of conventions) {
      const { director } = newDirector({ initialMode: 'fpv' });
      const model = makeCarModel(rotation);
      model.sync(state);
      director.update(state, model.anchor, 0);
      expect(cameraDirection(director).angleTo(forwardOf(state))).toBeLessThan(1e-6);
      const up = new Vector3(0, 1, 0).applyQuaternion(director.camera.quaternion);
      const carUp = new Vector3(0, 1, 0).applyQuaternion(new Quaternion(state.quaternion.x, state.quaternion.y, state.quaternion.z, state.quaternion.w));
      expect(up.angleTo(carUp)).toBeLessThan(1e-6);
    }
  });

  it('keeps a small authored tilt of the anchor', () => {
    const state = carOnRoad(700, 20);
    const tilt = (4 * Math.PI) / 180;
    // camera-frame anchor (−Z forward) pitched 4° down
    const rotation = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -tilt));
    const { director } = newDirector({ initialMode: 'fpv' });
    const model = makeCarModel(rotation);
    model.sync(state);
    director.update(state, model.anchor, 0);
    expect(cameraDirection(director).angleTo(forwardOf(state))).toBeCloseTo(tilt, 6);
  });

  it('leans subtly under braking and settles back', () => {
    const { director } = newDirector({ initialMode: 'fpv' });
    const model = makeCarModel();
    let s = 300;
    let speed = 40;
    const frame = (decel: number) => {
      speed = Math.max(0, speed - decel / 60);
      s += speed / 60;
      const state = carOnRoad(s, speed);
      model.sync(state);
      director.update(state, model.anchor, 1 / 60);
      return state;
    };
    /** gaze pitch in the car's own frame, radians (negative = looking down) */
    const carPitch = (state: VehicleState) => {
      const local = cameraDirection(director).applyQuaternion(
        new Quaternion(state.quaternion.x, state.quaternion.y, state.quaternion.z, state.quaternion.w).invert(),
      );
      return Math.asin(local.y);
    };
    for (let i = 0; i < 60; i++) frame(0);
    let maxPitch = 0;
    let maxShift = 0;
    for (let i = 0; i < 230; i++) {
      const state = frame(10); // 1 g braking from 40 m/s, nearly to a stop
      const pitch = carPitch(state);
      // Braking tips the gaze down once the head responds (a few frames); before that only a
      // residue of earlier cornering remains, far below perception.
      expect(pitch).toBeLessThan(5e-4);
      if (i >= 4) expect(pitch).toBeLessThan(0);
      maxPitch = Math.max(maxPitch, -pitch);
      maxShift = Math.max(maxShift, director.camera.position.distanceTo(model.anchor.getWorldPosition(new Vector3())));
    }
    expect(maxPitch).toBeGreaterThan((0.5 * Math.PI) / 180); // perceptible...
    expect(maxPitch).toBeLessThan((3 * Math.PI) / 180); // ...but subtle
    expect(maxShift).toBeGreaterThan(0.005);
    expect(maxShift).toBeLessThanOrEqual(0.035 * Math.sqrt(3) + 1e-9);
    for (let i = 0; i < 30; i++) frame(10); // to a standstill
    expect(speed).toBe(0);
    for (let i = 0; i < 180; i++) frame(0); // stopped: the lean decays
    expect(director.camera.position.distanceTo(model.anchor.getWorldPosition(new Vector3()))).toBeLessThan(0.001);
  });
});

describe('createCameraDirector — roadside', () => {
  it('cuts between anchors along a lap, always keeping the car in frame', () => {
    const { director, cuts } = newDirector({ initialMode: 'roadside' });
    let worstAngle = 0;
    const toCar = new Vector3();
    const anchorsUsed = new Set<number>();
    simulate(director, {
      start: 0,
      speed: 25,
      seconds: loop.length / 25,
      nextDt: () => 1 / 60,
      onFrame: (_t, drawn) => {
        anchorsUsed.add(director.roadsideAnchor);
        toCar.set(drawn.position.x, drawn.position.y + 0.5, drawn.position.z).sub(director.camera.position);
        worstAngle = Math.max(worstAngle, cameraDirection(director).angleTo(toCar));
        expect(director.camera.fov).toBeGreaterThanOrEqual(35);
        expect(director.camera.fov).toBeLessThanOrEqual(50);
      },
    });
    const shotCuts = cuts.filter((c) => c.reason === 'shot').length;
    expect(shotCuts).toBeGreaterThan(director.anchors.length * 0.4);
    // every shot is a different anchor, except the lap closing back onto the first one
    expect(anchorsUsed.size).toBeGreaterThanOrEqual(shotCuts);
    expect(anchorsUsed.size).toBeLessThanOrEqual(shotCuts + 1);
    expect(anchorsUsed.has(-1)).toBe(false);
    // within 60% of the half vertical FOV of the widest lens, plus a little for the frame step
    expect(worstAngle).toBeLessThan(0.6 * ((50 * Math.PI) / 360) + 0.02);
  });

  it('uses drone anchors high above the road during a lap', () => {
    const { director } = newDirector({ initialMode: 'roadside' });
    let highest = 0;
    simulate(director, {
      start: 0,
      speed: 22,
      seconds: loop.length / 22,
      nextDt: () => 1 / 30,
      onFrame: () => {
        const r = loop.sample(loop.closest(director.camera.position).distance);
        highest = Math.max(highest, director.camera.position.y - r.position.y);
      },
    });
    expect(highest).toBeGreaterThan(19);
    expect(highest).toBeLessThan(36);
  });
});
