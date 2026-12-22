/**
 * The cameras follow the car on screen (src/camera/car-fit.ts): the built-in hypercar is framed
 * exactly as the default tunings frame it, and a car of the M4's size class is framed so that the
 * whole car is in the chase view with the road visible over its roof.
 */
import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three/webgpu';
import {
  CHASE_HEIGHT_PULL,
  createCameraDirector,
  DEFAULT_ANCHOR_OPTIONS,
  DEFAULT_CHASE_TUNING,
  DEFAULT_COCKPIT_TUNING,
  DEFAULT_ROADSIDE_TUNING,
  DESIGN_CAR,
  eyeToWheel,
  fitCamerasToCar,
  generateRoadsideAnchors,
  MIN_CHASE_STANDOFF,
  type CameraCarSize,
  type StradaCameraDirector,
} from '../../src/camera';
import type { RoadPath, RoadSample, Vec3, VehicleState, WheelState } from '../../src/app/types';
import { HYPERCAR_SPEC } from '../../src/car';
import { publicFile, readCoupeSpec } from '../../dev/car/node';

const COUPE = readCoupeSpec();
/** The player's car as its maker publishes it: 4.794 x 1.887 x 1.393 m on a 2.857 m wheelbase. */
const M4: CameraCarSize = { lengthM: 4.794, heightM: 1.393, wheelbaseM: 2.857 };

// ---------------------------------------------------------------------------------------------
// A straight, level road along +X and a car standing on it
// ---------------------------------------------------------------------------------------------

function straightRoad(length = 2000, halfWidth = 3.4): RoadPath {
  const sample = (distance: number): RoadSample => {
    const d = Math.min(length, Math.max(0, distance));
    return { position: { x: d, y: 0, z: 0 }, tangent: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, right: { x: 0, y: 0, z: 1 }, distance: d, curvature: 0, halfWidth };
  };
  return { length, closed: false, sample, closest: (point: Vec3) => ({ distance: Math.min(length, Math.max(0, point.x)), lateral: point.z }) };
}

function wheel(): WheelState {
  return { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, inContact: true, suspensionLength: 0.1, steering: 0, spin: 0 };
}

/** A car at rest at road distance 500 in the right-hand lane, heading along the road. */
const CAR_AT: Vec3 = { x: 500, y: 0, z: 1.7 };
function parked(): VehicleState {
  return { position: { ...CAR_AT }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, linearVelocity: { x: 0, y: 0, z: 0 }, speedMps: 0, wheels: [wheel(), wheel(), wheel(), wheel()] };
}

function anchorAt(eye: readonly [number, number, number]): Object3D {
  const anchor = new Object3D();
  anchor.position.set(CAR_AT.x + eye[0], CAR_AT.y + eye[1], CAR_AT.z + eye[2]);
  anchor.updateMatrixWorld(true);
  return anchor;
}

function directorFor(car: CameraCarSize | null, mode: 'tpv' | 'fpv' | 'roadside' = 'tpv'): StradaCameraDirector {
  const fit = car === null ? {} : fitCamerasToCar(car);
  const director = createCameraDirector({ road: straightRoad(), aspect: 16 / 9 }, { initialMode: mode, ...fit });
  director.update(parked(), anchorAt([-0.4, 1.1, -0.37]), 0);
  return director;
}

/** A point of the car (car frame: x forward, y up, z right) on screen: x and y from -1 to 1, y up. */
function onScreen(director: StradaCameraDirector, x: number, y: number, z: number): Vector3 {
  return new Vector3(CAR_AT.x + x, CAR_AT.y + y, CAR_AT.z + z).project(director.camera);
}

/**
 * Metres of road beyond the nose that the roof hides from the chase camera: the first point of
 * the car's lane that shows above the roof line (the roof over the rear seats, x = -0.4).
 */
function roadHiddenBeyondNose(director: StradaCameraDirector, car: { heightM: number; wheelbaseM: number; lengthM: number; frontOverhangM?: number }): number {
  const nose = car.wheelbaseM / 2 + (car.frontOverhangM ?? (car.lengthM - car.wheelbaseM) / 2);
  const roof = onScreen(director, -0.4, car.heightM, 0).y;
  for (let d = 0; d <= 200; d += 0.25) if (onScreen(director, nose + d, 0, 0).y > roof) return d;
  return Infinity;
}

// ---------------------------------------------------------------------------------------------

describe('the design car', () => {
  it('is the built-in hypercar', () => {
    expect(DESIGN_CAR.lengthM).toBe(HYPERCAR_SPEC.lengthM);
    expect(DESIGN_CAR.heightM).toBe(HYPERCAR_SPEC.heightM);
    expect(DESIGN_CAR.wheelbaseM).toBe(HYPERCAR_SPEC.wheelbaseM);
  });

  it('has its eye and its yoke where the built-in model has them', () => {
    // the nodes of public/assets/car/strada-car.glb, read from the file's JSON chunk
    interface NodeFs {
      readFileSync(path: URL): { readUInt32LE(offset: number): number; subarray(start: number, end: number): { toString(encoding: 'utf8'): string } };
    }
    const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process.getBuiltinModule('node:fs') as NodeFs;
    const file = fs.readFileSync(publicFile(HYPERCAR_SPEC.asset ?? ''));
    const json = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8')) as { nodes: { name?: string; translation?: number[] }[] };
    const at = (name: string): number[] => json.nodes.find((node) => node.name === name)?.translation ?? [Number.NaN, Number.NaN, Number.NaN];
    const eye = at('cockpit_camera');
    const yoke = at('steering_wheel');
    expect(Math.hypot(yoke[0]! - eye[0]!, yoke[1]! - eye[1]!, yoke[2]! - eye[2]!)).toBeCloseTo(DESIGN_CAR.eyeToWheelM, 6);
  });
});

describe('fitCamerasToCar — the built-in car is framed exactly as before', () => {
  const fit = fitCamerasToCar(HYPERCAR_SPEC);

  it('returns the default numbers, bit for bit', () => {
    expect(fit.tpv.distance).toBe(DEFAULT_CHASE_TUNING.distance);
    expect(fit.tpv.height).toBe(DEFAULT_CHASE_TUNING.height);
    expect(fit.tpv.lookHeight).toBe(DEFAULT_CHASE_TUNING.lookHeight);
    expect(fit.tpv.lookAhead).toBe(DEFAULT_CHASE_TUNING.lookAhead);
    expect(fit.tpv.lookAheadMax).toBe(DEFAULT_CHASE_TUNING.lookAheadMax);
    expect(fit.fpv.near).toBe(DEFAULT_COCKPIT_TUNING.near);
    expect(fit.roadside.lookHeight).toBe(DEFAULT_ROADSIDE_TUNING.lookHeight);
    expect(fit.roadside.zoomDistance).toEqual(DEFAULT_ROADSIDE_TUNING.zoomDistance);
    expect(fit.anchors.carTargetHeight).toBe(DEFAULT_ANCHOR_OPTIONS.carTargetHeight);
    // nothing the fit returns is outside the tunings it stands in for
    expect({ ...DEFAULT_CHASE_TUNING, ...fit.tpv }).toEqual(DEFAULT_CHASE_TUNING);
    expect({ ...DEFAULT_COCKPIT_TUNING, ...fit.fpv }).toEqual(DEFAULT_COCKPIT_TUNING);
    expect({ ...DEFAULT_ROADSIDE_TUNING, ...fit.roadside }).toEqual(DEFAULT_ROADSIDE_TUNING);
  });

  it('places every camera where a director without the fit places it', () => {
    for (const mode of ['tpv', 'fpv', 'roadside'] as const) {
      const plain = directorFor(null, mode).camera;
      const fitted = directorFor(HYPERCAR_SPEC, mode).camera;
      expect(fitted.position.toArray(), mode).toEqual(plain.position.toArray());
      expect(fitted.quaternion.toArray(), mode).toEqual(plain.quaternion.toArray());
      expect(fitted.fov, mode).toBe(plain.fov);
      expect(fitted.near, mode).toBe(plain.near);
    }
  });

  it('leaves the roadside tripods and what they see unchanged', () => {
    const road = straightRoad();
    expect(generateRoadsideAnchors(road, fit.anchors)).toEqual(generateRoadsideAnchors(road));
  });

  it('a spec without any size gives the defaults too', () => {
    const blank = fitCamerasToCar({ lengthM: Number.NaN, heightM: 0, wheelbaseM: -1 });
    expect(blank.tpv).toEqual(fit.tpv);
    expect(blank.fpv).toEqual(fit.fpv);
    expect(blank.roadside).toEqual(fit.roadside);
  });
});

describe('fitCamerasToCar — a car of the M4\'s size', () => {
  it('raises the chase camera with the roof and closes in', () => {
    for (const car of [COUPE, M4]) {
      const tall = car.heightM / DESIGN_CAR.heightM;
      const { tpv } = fitCamerasToCar(car);
      expect(tpv.height).toBeCloseTo(DEFAULT_CHASE_TUNING.height * tall, 9);
      expect(tpv.lookHeight).toBeCloseTo(DEFAULT_CHASE_TUNING.lookHeight * tall, 9);
      expect(tpv.distance).toBeCloseTo((DEFAULT_CHASE_TUNING.distance * (car.lengthM / DESIGN_CAR.lengthM)) / tall ** CHASE_HEIGHT_PULL, 9);
      // about 5.2 m behind the origin and 2.15 m up: a near chase view, above the roof
      expect(tpv.distance).toBeGreaterThan(5.0);
      expect(tpv.distance).toBeLessThan(5.4);
      expect(tpv.height).toBeGreaterThan(car.heightM + 0.6);
      expect(tpv.height).toBeLessThan(2.3);
      expect(tpv.lookAhead).toBeCloseTo(DEFAULT_CHASE_TUNING.lookAhead * (car.wheelbaseM / DESIGN_CAR.wheelbaseM), 9);
    }
    // the stand-in and the M4 are framed alike: that is what the stand-in is for
    const a = fitCamerasToCar(COUPE).tpv;
    const b = fitCamerasToCar(M4).tpv;
    expect(Math.abs(a.distance - b.distance)).toBeLessThan(0.05);
    expect(Math.abs(a.height - b.height)).toBeLessThan(0.01);
  });

  it('holds the whole car in the chase frame with the road visible over the roof', () => {
    const director = directorFor(COUPE);
    const nose = COUPE.wheelbaseM / 2 + COUPE.frontOverhangM;
    const tail = -(COUPE.wheelbaseM / 2 + COUPE.rearOverhangM);
    const half = COUPE.widthM / 2;
    for (const x of [tail, nose]) {
      for (const y of [0, COUPE.heightM]) {
        for (const z of [-half, half]) {
          const p = onScreen(director, x, y, z);
          expect(Math.abs(p.x), `corner ${x}, ${y}, ${z} across`).toBeLessThan(0.98);
          expect(Math.abs(p.y), `corner ${x}, ${y}, ${z} up and down`).toBeLessThan(0.98);
        }
      }
    }
    // the car sits in the lower middle of the frame: its roof near the centre line, its tail well above the bottom edge
    expect(onScreen(director, -0.4, COUPE.heightM, 0).y).toBeGreaterThan(-0.05);
    expect(onScreen(director, -0.4, COUPE.heightM, 0).y).toBeLessThan(0.25);
    // the road under the tail is inside the frame with a margin: the car is seated, not cut off
    expect(onScreen(director, tail, 0, 0).y).toBeGreaterThan(-0.93);
    expect(onScreen(director, tail, 0, 0).y).toBeLessThan(-0.8);
    // the tail takes about a quarter of the frame's width (the reference game: three tenths)
    const width = (onScreen(director, tail, 0.6, half).x - onScreen(director, tail, 0.6, -half).x) / 2;
    expect(width).toBeGreaterThan(0.24);
    expect(width).toBeLessThan(0.32);
    // and the road is seen from a few metres beyond the nose
    expect(roadHiddenBeyondNose(director, COUPE)).toBeLessThan(9);
  });

  it('without the fit the same car hides the road behind its roof (why the fit exists)', () => {
    const unfitted = directorFor(null);
    expect(roadHiddenBeyondNose(unfitted, COUPE)).toBeGreaterThan(25);
    // while the built-in car, through that same default camera, shows it from close by
    expect(roadHiddenBeyondNose(unfitted, HYPERCAR_SPEC)).toBeLessThan(9);
    // fitted, the coupe shows as much road as the built-in car does
    expect(roadHiddenBeyondNose(directorFor(COUPE), COUPE)).toBeLessThan(roadHiddenBeyondNose(unfitted, HYPERCAR_SPEC) + 1);
  });

  it('never brings the chase camera closer to the tail than the minimum standoff', () => {
    const van: CameraCarSize = { lengthM: 4.9, heightM: 1.95, wheelbaseM: 3.0, rearOverhangM: 1.0 };
    const { tpv } = fitCamerasToCar(van);
    expect(tpv.distance).toBeCloseTo(3.0 / 2 + 1.0 + MIN_CHASE_STANDOFF, 9);
    // and a spec without a rear overhang splits what the wheelbase leaves of the length
    expect(fitCamerasToCar({ lengthM: 4.9, heightM: 1.95, wheelbaseM: 3.0 }).tpv.distance).toBeCloseTo(3.0 / 2 + 0.95 + MIN_CHASE_STANDOFF, 9);
    for (const car of [COUPE, HYPERCAR_SPEC]) {
      expect(fitCamerasToCar(car).tpv.distance - (car.wheelbaseM / 2 + car.rearOverhangM)).toBeGreaterThanOrEqual(MIN_CHASE_STANDOFF);
    }
  });

  it('aims the roadside tripods at the same share of a taller body', () => {
    const fit = fitCamerasToCar(COUPE);
    const tall = COUPE.heightM / DESIGN_CAR.heightM;
    const long = COUPE.lengthM / DESIGN_CAR.lengthM;
    expect(fit.roadside.lookHeight).toBeCloseTo(DEFAULT_ROADSIDE_TUNING.lookHeight * tall, 9);
    expect(fit.roadside.lookHeight / COUPE.heightM).toBeCloseTo(DEFAULT_ROADSIDE_TUNING.lookHeight / DESIGN_CAR.heightM, 9);
    expect(fit.roadside.zoomDistance[0]).toBeCloseTo(DEFAULT_ROADSIDE_TUNING.zoomDistance[0] * long, 9);
    expect(fit.roadside.zoomDistance[1]).toBeCloseTo(DEFAULT_ROADSIDE_TUNING.zoomDistance[1] * long, 9);
    expect(fit.anchors.carTargetHeight).toBeCloseTo(DEFAULT_ANCHOR_OPTIONS.carTargetHeight * tall, 9);
    // the roadside camera of a fitted director looks at that point of the car
    const director = directorFor(COUPE, 'roadside');
    const aim = onScreen(director, 0, fit.roadside.lookHeight, 0);
    expect(Math.abs(aim.x)).toBeLessThan(0.02);
    expect(Math.abs(aim.y)).toBeLessThan(0.02);
  });
});

describe('fitCamerasToCar — the cockpit lens', () => {
  it('keeps the default near plane in a cabin at least as roomy as the design car\'s', () => {
    expect(eyeToWheel(COUPE)).toBeCloseTo(Math.hypot(0.525, 0.265), 3);
    expect(eyeToWheel(COUPE)!).toBeGreaterThan(DESIGN_CAR.eyeToWheelM);
    expect(fitCamerasToCar(COUPE).fpv.near).toBe(DEFAULT_COCKPIT_TUNING.near);
    expect(fitCamerasToCar(M4).fpv.near).toBe(DEFAULT_COCKPIT_TUNING.near); // no cockpit data: the default
    expect(eyeToWheel(M4)).toBeNull();
  });

  it('pulls the near plane in when the steering wheel is closer to the eye, down to a floor', () => {
    const tight: CameraCarSize = { ...M4, cockpitCamera: [-0.3, 1.1, -0.36], steeringWheel: { pivot: [-0.05, 0.95, -0.36] } };
    const reach = Math.hypot(0.25, 0.15);
    expect(fitCamerasToCar(tight).fpv.near).toBeCloseTo(DEFAULT_COCKPIT_TUNING.near * (reach / DESIGN_CAR.eyeToWheelM), 9);
    expect(fitCamerasToCar(tight).fpv.near).toBeLessThan(DEFAULT_COCKPIT_TUNING.near);
    const absurd: CameraCarSize = { ...M4, cockpitCamera: [0, 1, 0], steeringWheel: { pivot: [0.01, 1, 0] } };
    expect(fitCamerasToCar(absurd).fpv.near).toBe(0.03);
    // the director takes the lens from the fit
    const director = createCameraDirector({ road: straightRoad(), aspect: 16 / 9 }, { initialMode: 'fpv', ...fitCamerasToCar(tight) });
    director.update(parked(), anchorAt([-0.3, 1.1, -0.36]), 0);
    expect(director.camera.near).toBeCloseTo(DEFAULT_COCKPIT_TUNING.near * (reach / DESIGN_CAR.eyeToWheelM), 9);
    expect(director.camera.position.y).toBeCloseTo(1.1, 6);
  });
});
