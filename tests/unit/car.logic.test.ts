import { describe, expect, it, vi } from 'vitest';
import { AntiLock, StabilityControl, TractionControl } from '../../src/car/assists';
import { Drivetrain, type DrivetrainInput, rpmFor } from '../../src/car/drivetrain';
import { RAD_TO_RPM, netEngineTorque, torqueAt } from '../../src/car/engine';
import { Gearbox, HYSTERESIS } from '../../src/car/gearbox';
import { ImpactDetector, IMPACT_TUNING, type ChassisPose, impactZone } from '../../src/car/impact';
import { axisAngle, quatFromForwardUp, quatMul, rotate, rotateInv, slerp, wrapTau } from '../../src/car/math';
import { DRIVE_MODES, DRIVE_MODE_ORDER, type DriveModeId, findDriveMode, nextDriveMode } from '../../src/car/modes';
import { type CarSetup, deriveSetup } from '../../src/car/setup';
import { HYPERCAR_SPEC } from '../../src/car/spec';
import { ASSIST_DEADBAND, SteeringController, ackermann, bodySlip, counterSteer, steerLimit } from '../../src/car/steering';
import { ASSISTS, DRIVELINE, SURFACES, TYRE } from '../../src/car/tuning';
import { type TyreInput, createTyreOutput, frictionCurve, frictionFall, frictionRise, loadSensitivity, tyreForce } from '../../src/car/tyre';
import { readCoupeSpec } from '../../dev/car/node';

// These tests simulate minutes of driving. They take seconds on a quiet machine, but far longer when
// it is busy with other work, so no test here sets a tighter limit of its own.
vi.setConfig({ testTimeout: 600_000 });

const close = (a: number, b: number, eps = 1e-9): void => expect(Math.abs(a - b)).toBeLessThan(eps);
const DT = 1 / 120;
const coupe = deriveSetup(readCoupeSpec());
const hypercar = deriveSetup(HYPERCAR_SPEC);
const cars: [string, CarSetup][] = [
  ['coupe', coupe],
  ['hypercar', hypercar],
];
const MODES: DriveModeId[] = ['comfort', 'sport', 'track'];

describe('car math', () => {
  it('builds the vehicle frame from forward and up (+X forward, +Y up, +Z right)', () => {
    const q = quatFromForwardUp({ x: 0, y: 0, z: -1 }, { x: 0, y: 1, z: 0 });
    const f = rotate(q, { x: 1, y: 0, z: 0 });
    const r = rotate(q, { x: 0, y: 0, z: 1 });
    close(f.z, -1, 1e-12);
    // facing -Z, the right-hand side is +X
    close(r.x, 1, 1e-12);
    const back = rotateInv(q, f);
    close(back.x, 1, 1e-12);
  });

  it('positive rotation about +Y turns the heading to the left', () => {
    const q = axisAngle({ x: 0, y: 1, z: 0 }, 0.3);
    const f = rotate(q, { x: 1, y: 0, z: 0 });
    expect(f.z).toBeLessThan(0); // -Z is the car's left
  });

  it('slerps along the shortest arc and wraps angles', () => {
    const a = axisAngle({ x: 0, y: 1, z: 0 }, 0);
    const b = axisAngle({ x: 0, y: 1, z: 0 }, 1);
    const m = slerp(a, { x: -b.x, y: -b.y, z: -b.z, w: -b.w }, 0.5);
    const f = rotate(m, { x: 1, y: 0, z: 0 });
    close(Math.atan2(-f.z, f.x), 0.5, 1e-9);
    close(wrapTau(-0.5), 2 * Math.PI - 0.5);
    close(wrapTau(7 * Math.PI), Math.PI, 1e-9);
    const q = quatMul(axisAngle({ x: 0, y: 1, z: 0 }, 0.2), axisAngle({ x: 0, y: 1, z: 0 }, 0.3));
    close(rotate(q, { x: 1, y: 0, z: 0 }).x, Math.cos(0.5), 1e-12);
  });
});

// ---------------------------------------------------------------------------------------------
// Tyres
// ---------------------------------------------------------------------------------------------

function tyre(over: Partial<TyreInput> = {}): TyreInput {
  return {
    load: 4500,
    muX: 1.3,
    muY: 1.2,
    peakRatio: TYRE.peakSlipRatio,
    peakTan: Math.tan(TYRE.peakSlipAngle),
    slide: SURFACES.asphalt.slideRatio,
    vx: 25,
    vy: 0,
    rimSpeed: 25,
    locked: false,
    // a quarter of a 1700 kg car, and a 1.5 kg m² wheel of 0.34 m radius
    invMassX: 1 / 430 + 0.34 ** 2 / 1.5,
    invMassY: 1 / 700,
    invMassXY: 0,
    dt: DT,
    ...over,
  };
}

describe('tyre model', () => {
  it('has a normalised curve that rises to 1 at the peak and falls gently to the sliding level', () => {
    expect(frictionRise(0)).toBe(0);
    expect(frictionRise(1)).toBe(1);
    expect(frictionRise(2)).toBe(1);
    // slope at zero slip, and no slope at the peak
    expect(frictionRise(1e-4) / 1e-4).toBeCloseTo(TYRE.slope0, 3);
    expect(frictionRise(0.9999)).toBeGreaterThan(0.99999);
    let prev = 0;
    for (let a = 0.02; a <= 1; a += 0.02) {
      const g = frictionRise(a);
      expect(g).toBeGreaterThan(prev); // monotonic: more slip, more force, up to the peak
      prev = g;
    }
    const slide = SURFACES.asphalt.slideRatio;
    expect(frictionFall(0.5, slide)).toBe(1);
    expect(frictionFall(1, slide)).toBe(1);
    expect(frictionFall(1.5, slide)).toBeGreaterThan(0.97); // progressive: little is lost just past the peak
    expect(frictionFall(100, slide)).toBeCloseTo(slide, 2);
    expect(frictionCurve(1, slide)).toBe(1);
    expect(frictionCurve(3, slide)).toBeLessThan(1);
    expect(frictionCurve(3, slide)).toBeGreaterThan(slide);
    // leaf litter never snaps: it keeps almost all of its (lower) peak when sliding
    expect(SURFACES.leaves.slideRatio).toBeGreaterThan(SURFACES.asphalt.slideRatio);
    expect(SURFACES.leaves.grip).toBeLessThan(0.7);
    expect(SURFACES.leaves.rolling).toBeGreaterThan(4 * SURFACES.asphalt.rolling);
  });

  it('gives no force to a wheel rolling freely in a straight line', () => {
    const out = tyreForce(tyre(), createTyreOutput());
    expect(out.fx).toBe(0);
    expect(out.fy).toBe(0);
    expect(tyreForce(tyre({ load: 0, vy: 3 }), createTyreOutput()).fy).toBe(0);
  });

  it('builds sideways force with slip angle, linearly at first and up to friction × load', () => {
    const out = createTyreOutput();
    const input = tyre();
    const cap = input.muY * input.load;
    // one degree of slip angle: on the linear part of the curve
    const small = Math.tan((1 * Math.PI) / 180) * 25;
    tyreForce(tyre({ vy: small }), out);
    expect(out.fy).toBeLessThan(0); // moving right: pushed left
    const stiffness = (cap * TYRE.slope0) / Math.tan(TYRE.peakSlipAngle); // N per unit of tan(slip angle)
    expect(-out.fy / (stiffness * Math.tan((1 * Math.PI) / 180))).toBeGreaterThan(0.9);
    expect(-out.fy / (stiffness * Math.tan((1 * Math.PI) / 180))).toBeLessThanOrEqual(1.0001);
    // at the peak slip angle: the whole friction limit
    tyreForce(tyre({ vy: Math.tan(TYRE.peakSlipAngle) * 25 * 1.02 }), out);
    expect(-out.fy / cap).toBeGreaterThan(0.985);
    expect(-out.fy / cap).toBeLessThanOrEqual(1.0001);
    expect(out.slip).toBeGreaterThan(0.95);
    // far past it: sliding, a little less grip, never a cliff
    tyreForce(tyre({ vy: 12 }), out);
    expect(-out.fy / cap).toBeLessThan(0.95);
    expect(-out.fy / cap).toBeGreaterThan(SURFACES.asphalt.slideRatio - 0.01);
    expect(out.slip).toBeGreaterThan(2);
  });

  it('pushes the car forward when the wheel is driven and back when it is braked', () => {
    const out = createTyreOutput();
    tyreForce(tyre({ rimSpeed: 26 }), out);
    expect(out.fx).toBeGreaterThan(0);
    expect(out.slipRatio).toBeGreaterThan(0);
    tyreForce(tyre({ rimSpeed: 24 }), out);
    expect(out.fx).toBeLessThan(0);
    expect(out.slipRatio).toBeLessThan(0);
    // a locked wheel at speed slides: about the sliding share of the lengthwise limit
    tyreForce(tyre({ locked: true, invMassX: 1 / 430 }), out);
    const cap = 1.3 * 4500;
    expect(-out.fx / cap).toBeGreaterThan(SURFACES.asphalt.slideRatio - 0.01);
    expect(-out.fx / cap).toBeLessThan(0.95);
    expect(out.slipRatio).toBeCloseTo(-1, 1);
  });

  it('never applies more force than brings the slip to zero within the step', () => {
    // any speed, any slip: the slip left at the end of the step has the sign it started with
    const out = createTyreOutput();
    for (const vx of [0, 0.02, 0.3, 2, 8, 30, 80]) {
      for (const slipX of [-6, -0.5, -0.01, 0.01, 0.4, 5]) {
        for (const vy of [-4, -0.05, 0, 0.02, 3]) {
          const input = tyre({ vx, rimSpeed: vx + slipX, vy });
          tyreForce(input, out);
          const leftX = slipX - out.fx * input.dt * input.invMassX;
          const leftY = -vy - out.fy * input.dt * input.invMassY;
          expect(leftX * slipX, `vx ${vx} slipX ${slipX} vy ${vy}`).toBeGreaterThanOrEqual(-1e-9);
          expect(leftY * -vy, `vx ${vx} slipX ${slipX} vy ${vy}`).toBeGreaterThanOrEqual(-1e-9);
          // and the force stays inside the friction limit (an ellipse: more grip lengthwise)
          expect(Math.hypot(out.fx / (input.muX * input.load), out.fy / (input.muY * input.load))).toBeLessThanOrEqual(1 + 1e-9);
        }
      }
    }
  });

  it('is a rigid friction contact at rest: a parked car is held exactly', () => {
    // a locked wheel creeping at 5 mm/s: the force removes (almost) all of that speed in one step
    const out = createTyreOutput();
    const input = tyre({ vx: 0.005, vy: -0.003, locked: true, invMassX: 1 / 430 });
    tyreForce(input, out);
    const leftX = -0.005 - out.fx * input.dt * input.invMassX;
    const leftY = 0.003 - out.fy * input.dt * input.invMassY;
    expect(Math.abs(leftX)).toBeLessThan(0.005 * 0.03);
    expect(Math.abs(leftY)).toBeLessThan(0.003 * 0.03);
    expect(out.slip).toBeLessThan(0.05); // nowhere near the limit
  });

  it('shares one friction limit between the two directions (wheelspin costs sideways grip)', () => {
    const out = createTyreOutput();
    const cornering = Math.tan(TYRE.peakSlipAngle) * 25;
    tyreForce(tyre({ vy: cornering }), out);
    const alone = -out.fy;
    tyreForce(tyre({ vy: cornering, rimSpeed: 25 * 1.6 }), out); // the same slip angle with heavy wheelspin
    expect(-out.fy).toBeLessThan(0.5 * alone);
    expect(out.fx).toBeGreaterThan(0);
    tyreForce(tyre({ vy: cornering, locked: true }), out); // or with the wheel locked
    expect(-out.fy).toBeLessThan(0.35 * alone);
  });

  it('loses a little friction coefficient as the load rises', () => {
    expect(loadSensitivity(4000, 4000)).toBe(1);
    expect(loadSensitivity(6000, 4000)).toBeLessThan(1);
    expect(loadSensitivity(2000, 4000)).toBeGreaterThan(1);
    // an axle with load moved from one wheel to the other has less total grip than one sharing it evenly
    const even = 2 * 4000 * loadSensitivity(4000, 4000);
    const moved = 6000 * loadSensitivity(6000, 4000) + 2000 * loadSensitivity(2000, 4000);
    expect(moved).toBeLessThan(even);
    expect(loadSensitivity(1e6, 4000)).toBe(0.75);
  });
});

// ---------------------------------------------------------------------------------------------
// Steering
// ---------------------------------------------------------------------------------------------

describe('steering', () => {
  const geometry = { wheelbase: coupe.wheelbase, maxAngle: coupe.steering.maxAngle, characteristicSpeed: coupe.characteristicSpeed };

  it('limits lock with speed and never exceeds the static maximum', () => {
    const L = coupe.wheelbase;
    const max = coupe.steering.maxAngle;
    expect(steerLimit(0, L, max, 8)).toBe(max);
    let prev = Infinity;
    for (let v = 1; v < 90; v += 1) {
      const l = steerLimit(v, L, max, 8, coupe.characteristicSpeed);
      expect(l).toBeLessThanOrEqual(prev + 1e-12);
      expect(l).toBeGreaterThan(0);
      prev = l;
    }
    // without the understeer allowance, full lock at 100 km/h is the geometric angle for the asked acceleration
    const v = 100 / 3.6;
    expect((v * v * Math.tan(steerLimit(v, L, max, 8))) / L).toBeCloseTo(8, 6);
    // with it, the car gets more lock the faster it goes: twice as much at the characteristic speed
    const vc = coupe.characteristicSpeed;
    expect(steerLimit(vc, L, max, 8, vc) / steerLimit(vc, L, max, 8)).toBeCloseTo(2, 6);
  });

  it('splits angles with Ackermann: the inner wheel steers more', () => {
    const split = (delta: number): [number, number] => ackermann(delta, coupe.wheelbase, coupe.front.track, coupe.steering.ackermann);
    const [l, r] = split(0.3);
    expect(l).toBeGreaterThan(0.3);
    expect(r).toBeLessThan(0.3);
    expect(r).toBeGreaterThan(0);
    const [l2, r2] = split(-0.3);
    expect(r2).toBeLessThan(-0.3);
    expect(l2).toBeGreaterThan(-0.3);
    expect(split(0)).toEqual([0, 0]);
  });

  it('follows the request at the mode\'s rate and returns to centre faster than it turns in', () => {
    const T = DRIVE_MODES.comfort.steering;
    const s = new SteeringController(geometry, T);
    s.update(1, 0, 0, 10, 0.1);
    expect(s.value).toBeCloseTo(T.rateIn * 0.1, 9);
    const v1 = s.value;
    s.update(0, 0, 0, 10, 0.05);
    expect(v1 - s.value).toBeCloseTo(T.rateOut * 0.05, 9);
    for (let i = 0; i < 300; i++) s.update(1, 0, 0, 10, 0.01);
    expect(s.angle).toBeCloseTo(coupe.steering.maxAngle, 6);
    expect(s.lock).toBe(coupe.steering.maxAngle);
  });

  it('is heavier and gives less lock in Comfort than in Sport and Track', () => {
    const angles = MODES.map((id) => {
      const s = new SteeringController(geometry, DRIVE_MODES[id].steering);
      // 0.2 s of full left at 100 km/h
      for (let i = 0; i < 24; i++) s.update(1, 100 / 3.6, 0, 11.8, DT);
      return { after: s.angle, lock: s.lock };
    });
    expect(angles[0]!.after).toBeLessThan(angles[1]!.after);
    expect(angles[1]!.after).toBeLessThan(angles[2]!.after);
    expect(angles[0]!.lock).toBeLessThan(angles[1]!.lock);
    expect(angles[1]!.lock).toBeLessThan(angles[2]!.lock);
  });

  it('never turns the wheels by itself unless the player switches the steering assist on', () => {
    for (const id of MODES) {
      const s = new SteeringController(geometry, DRIVE_MODES[id].steering);
      expect(s.preferences.assist).toBe(false);
      // a slide with no steering input: the wheels stay straight
      for (let i = 0; i < 120; i++) expect(s.update(0, 20, 3, 11.8, DT)).toBe(0);
      expect(s.assist).toBe(0);
    }
  });

  it('counter-steers into a slide when the assist is on, more in Comfort, and leaves ordinary cornering alone', () => {
    // moving forward with the velocity pointing to the right of the heading (the tail stepping out left)
    expect(bodySlip(20, 3)).toBeLessThan(0);
    expect(counterSteer(ASSIST_DEADBAND * 0.9, 1, 1)).toBe(0); // the body slip of a normal corner
    expect(counterSteer(-ASSIST_DEADBAND * 0.9, 1, 1)).toBe(0);
    const amounts = MODES.map((id) => {
      const T = DRIVE_MODES[id].steering;
      const s = new SteeringController(geometry, T);
      s.setPreferences({ sensitivity: 5, returnSpeed: 5, assist: true });
      let a = 0;
      for (let i = 0; i < 120; i++) a = s.update(0, 20, 3, 11.8, DT);
      expect(a).toBeLessThan(0); // steer right, toward the direction of travel
      expect(Math.abs(a)).toBeLessThanOrEqual(T.assistMax + 1e-9);
      expect(s.assist).toBeCloseTo(a, 6);
      return Math.abs(a);
    });
    expect(amounts[0]!).toBeGreaterThan(amounts[2]!);
    const parked = new SteeringController(geometry, DRIVE_MODES.comfort.steering);
    parked.setPreferences({ sensitivity: 5, returnSpeed: 5, assist: true });
    expect(parked.update(0, 2, 3, 11.8, DT)).toBe(0); // no assist at walking pace
  });
});

// ---------------------------------------------------------------------------------------------
// Assists
// ---------------------------------------------------------------------------------------------

describe('anti-lock brakes', () => {
  it('passes the pedal through while the wheel grips', () => {
    const abs = new AntiLock();
    for (let i = 0; i < 60; i++) expect(abs.update(0, -0.05, 30, 0.8, 0.1, 1.35, DT)).toBe(0.8);
    expect(abs.active).toBe(false);
    expect(abs.cycles).toBe(0);
  });

  it('dumps pressure when a wheel slips past the threshold and restores it when it spins back up', () => {
    const abs = new AntiLock();
    abs.update(0, -0.05, 30, 1, 0.1, 1.35, DT);
    // the wheel starts to lock
    let p = 1;
    for (let i = 0; i < 6; i++) p = abs.update(0, -0.3, 30, 1, 0.1, 1.35, DT);
    expect(p).toBeLessThan(0.35);
    expect(abs.active).toBe(true);
    expect(abs.releasing).toBe(true);
    expect(abs.cycles).toBe(1);
    // it spins back up: straight back to just under the pressure that locked it, then a slow climb
    for (let i = 0; i < 12; i++) p = abs.update(0, -0.03, 30, 1, 0.1, 1.35, DT);
    expect(abs.releasing).toBe(false);
    expect(p).toBeGreaterThan(ASSISTS.absLearnedShare - 0.02);
    expect(p).toBeLessThan(1);
    const before = p;
    p = abs.update(0, -0.03, 30, 1, 0.1, 1.35, DT);
    expect(p - before).toBeCloseTo(ASSISTS.absSlowReapplyRate * DT, 6);
    // the lamp outlasts the pulse, so it does not flicker
    abs.tick(ASSISTS.lampHold / 2);
    expect(abs.active).toBe(true);
  });

  it('never applies more than the pedal asks, and lets go with the pedal', () => {
    const abs = new AntiLock();
    for (let i = 0; i < 20; i++) abs.update(1, -0.4, 30, 0.6, 0.1, 1.35, DT);
    for (let i = 0; i < 200; i++) expect(abs.update(1, -0.02, 30, 0.6, 0.1, 1.35, DT)).toBeLessThanOrEqual(0.6);
    expect(abs.update(1, -0.02, 30, 0, 0.1, 1.35, DT)).toBe(0);
  });

  it('stands down at walking pace and works in reverse too', () => {
    const abs = new AntiLock();
    expect(abs.update(0, -1, ASSISTS.absMinSpeed - 0.2, 1, 0.1, 1.35, DT)).toBe(1);
    expect(abs.active).toBe(false);
    // reversing at 6 m/s with the wheel locked: the slip ratio is positive
    for (let i = 0; i < 6; i++) abs.update(2, 0.5, -6, 1, 0.1, 1.35, DT);
    expect(abs.releasing).toBe(true);
  });
});

describe('traction control', () => {
  it('stays out of the way when the tyres can carry the torque', () => {
    const tc = new TractionControl();
    for (let i = 0; i < 120; i++) expect(tc.update(0.02, 1, 3, 1, DRIVE_MODES.comfort.traction, DT)).toBe(1);
    expect(tc.active).toBe(false);
  });

  it('holds torque at what the tyres can carry, a little under in Comfort and a little over in Sport', () => {
    const limit = (id: DriveModeId): number => {
      const tc = new TractionControl();
      let out = 1;
      // the engine could send twice what the tyres can carry; the wheels are not slipping
      for (let i = 0; i < 600; i++) out = tc.update(0.03, 1, 0.5, 1, DRIVE_MODES[id].traction, DT);
      expect(tc.active).toBe(true);
      return out / 0.5;
    };
    expect(limit('comfort')).toBeCloseTo(DRIVE_MODES.comfort.traction.ceiling, 6);
    expect(limit('comfort')).toBeLessThan(1);
    expect(limit('sport')).toBeGreaterThan(1);
    expect(limit('track')).toBeGreaterThan(limit('sport'));
  });

  it('cuts torque when the wheels slip past the target, sooner in Comfort than in Track', () => {
    const after = (id: DriveModeId, slip: number): number => {
      const tc = new TractionControl();
      let out = 1;
      for (let i = 0; i < 30; i++) out = tc.update(slip, 1, 1, 1, DRIVE_MODES[id].traction, DT);
      return out;
    };
    // 13 % slip: past Comfort's and Sport's targets, inside Track's
    expect(after('comfort', 0.13)).toBeLessThan(0.9);
    expect(after('sport', 0.13)).toBeLessThan(1);
    expect(after('track', 0.13)).toBe(1);
    expect(after('comfort', 0.13)).toBeLessThan(after('sport', 0.13));
    // and it gives the torque back once the wheels grip again
    const tc = new TractionControl();
    for (let i = 0; i < 60; i++) tc.update(0.4, 1, 1, 1, DRIVE_MODES.comfort.traction, DT);
    const low = tc.output;
    for (let i = 0; i < 600; i++) tc.update(0.01, 1, 1, 1, DRIVE_MODES.comfort.traction, DT);
    expect(tc.output).toBeGreaterThan(low + 0.3);
  });
});

describe('stability control', () => {
  const base = {
    speed: 28,
    yawRate: 0,
    steerAngle: 0,
    rearSlip: 0,
    rearPeakSlip: 0.108,
    frontSlip: 0.3,
    gripAccel: 11.8,
    wheelbase: coupe.wheelbase,
    track: coupe.track,
    characteristicSpeed: coupe.characteristicSpeed,
    yawInertia: coupe.inertia.y,
    tyreRadius: coupe.tyreRadius,
    frontBrakeMax: 2000,
    rearBrakeMax: 900,
    available: true,
  };

  /** Runs the controller with constant inputs until its reference has caught up with the steering. */
  const settle = (esc: StabilityControl, input: typeof base, mode: DriveModeId): void => {
    for (let i = 0; i < 240; i++) esc.update(input, DRIVE_MODES[mode].stability, DT);
  };

  it('does nothing while the car does what the steering asks', () => {
    const esc = new StabilityControl();
    const reference = (28 * 0.03) / (coupe.wheelbase * (1 + (28 / coupe.characteristicSpeed) ** 2));
    settle(esc, { ...base, steerAngle: 0.03, yawRate: reference }, 'comfort');
    expect(esc.reference).toBeCloseTo(reference, 4);
    expect(esc.brake).toEqual([0, 0, 0, 0]);
    expect(esc.active).toBe(false);
    expect(esc.torqueLimit).toBe(1);
  });

  it('gives the car time to answer a quick jab at the wheel', () => {
    // the keyboard throws in a third of a degree of lock in a tenth of a second; the car has not
    // started to turn yet. That is turn-in, not a skid.
    const esc = new StabilityControl();
    let acted = false;
    for (let i = 0; i < 12; i++) {
      esc.update({ ...base, steerAngle: 0.03 * Math.min(1, i / 6), yawRate: 0.002 * i }, DRIVE_MODES.comfort.stability, DT);
      acted = acted || esc.active;
    }
    expect(acted).toBe(false);
    expect(esc.reference).toBeGreaterThan(0);
    expect(esc.reference).toBeLessThan((28 * 0.03) / coupe.wheelbase);
  });

  it('brakes the outer front wheel when the tail steps out', () => {
    const esc = new StabilityControl();
    // turning left much faster than asked, the tail sliding to the right
    settle(esc, { ...base, steerAngle: 0.02, yawRate: 0.7, rearSlip: 0.2 }, 'comfort');
    expect(esc.moment).toBeLessThan(0); // a right-turning moment
    expect(esc.brake[1]).toBeGreaterThan(0); // front right = the outer front in a left turn
    expect(esc.brake[0]).toBe(0);
    expect(esc.brake[2]).toBe(0);
    expect(esc.brake[3]).toBe(0);
    expect(esc.brake[1]).toBeLessThanOrEqual(base.frontBrakeMax);
    expect(esc.active).toBe(true);
    expect(esc.torqueLimit).toBeLessThan(1);
    // mirrored for a right turn
    esc.reset();
    settle(esc, { ...base, steerAngle: -0.02, yawRate: -0.7, rearSlip: -0.2 }, 'comfort');
    expect(esc.brake[0]).toBeGreaterThan(0);
  });

  it('brakes the inner rear wheel when the nose pushes wide, but only once the front tyres are spent', () => {
    const esc = new StabilityControl();
    // asking for a left turn, the car turning far less, the front tyres past their peak
    settle(esc, { ...base, steerAngle: 0.08, yawRate: 0.08, frontSlip: 1.3 }, 'comfort');
    expect(esc.moment).toBeGreaterThan(0);
    expect(esc.brake[2]).toBeGreaterThan(0); // rear left = the inner rear in a left turn
    expect(esc.brake[0]).toBe(0);
    expect(esc.brake[1]).toBe(0);
    // the same shortfall with grip in hand is just the car still turning in
    const calm = new StabilityControl();
    settle(calm, { ...base, steerAngle: 0.08, yawRate: 0.08, frontSlip: 0.5 }, 'comfort');
    expect(calm.brake).toEqual([0, 0, 0, 0]);
    expect(calm.active).toBe(false);
  });

  it('steps in early in Comfort, later in Sport, and in Track only when the tail is well out', () => {
    const acts = (id: DriveModeId, rearSlip: number, yawRate: number): boolean => {
      const esc = new StabilityControl();
      settle(esc, { ...base, steerAngle: 0.02, yawRate, rearSlip }, id);
      return esc.active;
    };
    const reference = (28 * 0.02) / (coupe.wheelbase * (1 + (28 / coupe.characteristicSpeed) ** 2));
    // a small excess of yaw rate and 8 degrees of rear slip
    expect(acts('comfort', 0.14, reference + 0.1)).toBe(true);
    expect(acts('sport', 0.14, reference + 0.1)).toBe(false);
    expect(acts('track', 0.14, reference + 0.1)).toBe(false);
    // 15 degrees
    expect(acts('sport', 0.26, reference + 0.1)).toBe(true);
    expect(acts('track', 0.26, reference + 0.1)).toBe(false);
    // 20 degrees
    expect(acts('track', 0.35, reference + 0.4)).toBe(true);
    const thresholds = MODES.map((id) => DRIVE_MODES[id].stability.slipLimit);
    expect(thresholds[0]!).toBeLessThan(thresholds[1]!);
    expect(thresholds[1]!).toBeLessThan(thresholds[2]!);
  });

  it('is idle at parking speeds and when it cannot help', () => {
    const esc = new StabilityControl();
    esc.update({ ...base, speed: ASSISTS.escMinSpeed - 1, yawRate: 1.5, rearSlip: 0.5 }, DRIVE_MODES.comfort.stability, DT);
    expect(esc.active).toBe(false);
    esc.update({ ...base, yawRate: 1.5, rearSlip: 0.5, available: false }, DRIVE_MODES.comfort.stability, DT);
    expect(esc.active).toBe(false);
    expect(esc.brake).toEqual([0, 0, 0, 0]);
  });
});

// ---------------------------------------------------------------------------------------------
// Drive modes
// ---------------------------------------------------------------------------------------------

describe('drive modes', () => {
  it('cycle Comfort → Sport → Track → Comfort', () => {
    expect(DRIVE_MODE_ORDER).toEqual(['comfort', 'sport', 'track']);
    expect(nextDriveMode('comfort')).toBe('sport');
    expect(nextDriveMode('sport')).toBe('track');
    expect(nextDriveMode('track')).toBe('comfort');
    expect(MODES.map((id) => DRIVE_MODES[id].name)).toEqual(['Comfort', 'Sport', 'Track']);
    expect(findDriveMode('SPORT')?.id).toBe('sport');
    expect(findDriveMode('eco')).toBeNull();
  });

  it('get sharper from Comfort to Track in every respect', () => {
    const rising = (pick: (id: DriveModeId) => number): void => {
      const [a, b, c] = MODES.map(pick) as [number, number, number];
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(c);
    };
    const falling = (pick: (id: DriveModeId) => number): void => rising((id) => -pick(id));
    falling((id) => DRIVE_MODES[id].throttleExponent); // more torque for the same pedal
    falling((id) => DRIVE_MODES[id].throttleLag); // sooner
    rising((id) => DRIVE_MODES[id].shift.upLight); // gears held longer
    rising((id) => DRIVE_MODES[id].shift.downBrake); // earlier downshifts under braking
    falling((id) => DRIVE_MODES[id].shift.timeFull); // quicker shifts
    rising((id) => DRIVE_MODES[id].steering.gripShare); // more lock at speed
    falling((id) => DRIVE_MODES[id].steering.weight); // lighter, quicker steering
    rising((id) => DRIVE_MODES[id].steering.calmSpeed); // and less slowed down at speed
    falling((id) => DRIVE_MODES[id].steering.assistGain); // less help
    rising((id) => DRIVE_MODES[id].traction.slipTarget); // traction control later
    rising((id) => DRIVE_MODES[id].traction.ceiling);
    rising((id) => DRIVE_MODES[id].stability.slipLimit); // stability control later
    rising((id) => DRIVE_MODES[id].absRelease);
    rising((id) => DRIVE_MODES[id].exhaust); // and a louder exhaust on the overrun
    for (const id of MODES) {
      expect(DRIVE_MODES[id].exhaust).toBeGreaterThanOrEqual(0);
      expect(DRIVE_MODES[id].exhaust).toBeLessThanOrEqual(1);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Gearbox
// ---------------------------------------------------------------------------------------------

/** Angular speed of the driven wheels at `rpm` in `gear`. */
const wheelSpeedAt = (setup: CarSetup, gear: number, rpm: number): number => rpm / RAD_TO_RPM / (setup.gearbox.ratios[gear - 1] ?? 1);

function box(setup: CarSetup, mode: DriveModeId = 'comfort'): Gearbox {
  return new Gearbox(setup, DRIVE_MODES[mode]);
}

/** Runs the box at a fixed wheel speed and pedal until it has stopped shifting; returns the gear. */
function settle(g: Gearbox, wheelSpeed: number, throttle: number, brake = 0, seconds = 12): number {
  for (let i = 0; i < seconds * 120; i++) g.update({ wheelSpeed, throttle, demand: throttle, brake, load: 0, lateralAccel: 0, dt: DT });
  return g.gear;
}

describe.each(cars)('gearbox schedule: %s', (_name, setup) => {
  const { idleRpm, redlineRpm } = setup.engine;
  const gears = setup.gearbox.ratios.length;

  it('shifts up near the redline at full throttle and early at a light throttle, in every mode', () => {
    for (const mode of MODES) {
      const g = box(setup, mode);
      const full = g.upshiftRpm(1);
      expect(full).toBeGreaterThan(0.95 * redlineRpm);
      expect(full).toBeLessThan(redlineRpm);
      const light = g.upshiftRpm(0);
      expect(light).toBeCloseTo(idleRpm + (redlineRpm - idleRpm) * DRIVE_MODES[mode].shift.upLight, 6);
      expect(light).toBeLessThan(0.62 * redlineRpm);
      expect(g.upshiftRpm(0.1)).toBeLessThan(light + 0.08 * (redlineRpm - idleRpm)); // still early with a little pedal
      // the upshift point only ever rises with the pedal
      let prev = 0;
      for (let t = 0; t <= 1.0001; t += 0.05) {
        const up = g.upshiftRpm(t);
        expect(up).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = up;
      }
    }
    // Comfort changes up earlier than Sport, Sport earlier than Track
    const light = MODES.map((mode) => box(setup, mode).upshiftRpm(0.2));
    expect(light[0]!).toBeLessThan(light[1]!);
    expect(light[1]!).toBeLessThan(light[2]!);
  });

  it('has an upshift and a downshift point for every gear, with a clear gap between them', () => {
    for (const mode of MODES) {
      const g = box(setup, mode);
      for (const throttle of [0, 0.1, 0.25, 0.5, 0.75, 1]) {
        for (let gear = 1; gear < gears; gear++) {
          // out of `gear` at this speed…
          const upSpeed = g.upshiftSpeed(gear, throttle);
          // …and back into it from the next gear only well below that speed
          const downSpeed = g.downshiftSpeed(gear + 1, throttle);
          expect(upSpeed, `${mode} ${gear}→${gear + 1} at ${throttle}`).toBeGreaterThan(0);
          expect(downSpeed, `${mode} ${gear + 1}→${gear} at ${throttle}`).toBeGreaterThan(0);
          expect(upSpeed / downSpeed, `${mode} gear ${gear} at ${throttle}`).toBeGreaterThanOrEqual(HYSTERESIS - 1e-9);
          // each gear's upshift is at a higher road speed than the one below
          if (gear > 1) expect(upSpeed).toBeGreaterThan(g.upshiftSpeed(gear - 1, throttle));
        }
        expect(g.downshiftRpm(1, throttle)).toBe(0); // nothing below first
      }
      // coasting, the box changes down just above idle so the engine never lugs or stalls
      for (let gear = 2; gear <= gears; gear++) {
        const coast = g.downshiftRpm(gear, 0);
        expect(coast).toBeGreaterThan(idleRpm);
        expect(coast).toBeLessThan(0.45 * redlineRpm);
      }
    }
  });

  it('really shifts at those points', () => {
    for (const mode of MODES) {
      for (const throttle of [0.2, 0.6, 1]) {
        for (let gear = 1; gear < gears; gear++) {
          const g = box(setup, mode);
          g.reset(gear);
          const up = g.upshiftRpm(throttle);
          expect(settle(g, wheelSpeedAt(setup, gear, up * 0.985), throttle, 0, 3), `${mode} holds ${gear} just under the point`).toBe(gear);
          // (a part-throttle upshift is taken once the revs have stayed past the point for a moment)
          expect(settle(g, wheelSpeedAt(setup, gear, up * 1.01), throttle, 0, 0.5), `${mode} ${gear}→${gear + 1} at ${throttle}`).toBe(gear + 1);
        }
        for (let gear = gears; gear > 1; gear--) {
          const g = box(setup, mode);
          g.reset(gear);
          const down = g.downshiftRpm(gear, 0);
          expect(settle(g, wheelSpeedAt(setup, gear, down * 1.02), 0, 0, 1), `${mode} holds ${gear} just above the point`).toBeGreaterThanOrEqual(gear);
          g.reset(gear);
          g.update({ wheelSpeed: wheelSpeedAt(setup, gear, down * 0.97), throttle: 0, demand: 0, brake: 0, load: 0, lateralAccel: 0, dt: DT });
          expect(g.gear, `${mode} ${gear}→${gear - 1} coasting`).toBe(gear - 1);
        }
      }
    }
  });

  it('never hunts: at any steady speed and pedal it settles in one gear', () => {
    for (const mode of MODES) {
      for (const throttle of [0.1, 0.3, 0.55, 0.8, 1]) {
        for (let kmh = 15; kmh <= setup.topSpeed * 3.6; kmh += 9) {
          const wheelSpeed = kmh / 3.6 / setup.tyreRadius;
          const g = box(setup, mode);
          settle(g, wheelSpeed, throttle, 0, 20);
          const gear = g.gear;
          let changes = 0;
          for (let i = 0; i < 20 * 120; i++) {
            g.update({ wheelSpeed, throttle, demand: throttle, brake: 0, load: 0, lateralAccel: 0, dt: DT });
            if (g.gear !== gear) changes++;
          }
          expect(changes, `${mode} ${kmh} km/h pedal ${throttle}`).toBe(0);
          // and the gear it settled in keeps the engine in its working range
          const rpm = g.rpmIn(gear, wheelSpeed);
          expect(rpm, `${mode} ${kmh} km/h pedal ${throttle} gear ${gear}`).toBeLessThan(redlineRpm);
          if (gear > 1) expect(rpm).toBeGreaterThan(idleRpm);
        }
      }
    }
  });

  it('kicks down, once the pedal has been held down, to the lowest gear that stays under the upshift point', () => {
    for (const mode of MODES) {
      const g = box(setup, mode);
      const hold = DRIVE_MODES[mode].shift.kickdownHold;
      const floored = { throttle: 1, demand: 1, brake: 0, load: 0, lateralAccel: 0, dt: DT };
      const top = gears;
      const cruise = wheelSpeedAt(setup, top, idleRpm + 0.22 * (redlineRpm - idleRpm));
      g.reset(top);
      settle(g, cruise, 0.15, 0, 4);
      const before = g.gear;
      // a stab at the pedal, shorter than the hold, changes nothing: not then and not afterwards
      for (let i = 0; i < Math.round((0.6 * hold) / DT); i++) g.update({ wheelSpeed: cruise, ...floored });
      expect(g.gear, `${mode}: a stab`).toBe(before);
      expect(settle(g, cruise, 0.15, 0, 6), `${mode}: after a stab`).toBe(before);
      // held down, it kicks: after the hold, not before
      let event = 0;
      let held = 0;
      while (event === 0 && held < hold + 1) {
        event = g.update({ wheelSpeed: cruise, ...floored }).event;
        held += DT;
      }
      expect(event, mode).toBe(-1);
      expect(held, mode).toBeGreaterThan(hold - 2 * DT);
      expect(held, mode).toBeLessThan(hold + 0.1);
      expect(g.gear, mode).toBeLessThan(before - 1); // more than one gear at once
      const limit = DRIVE_MODES[mode].shift.kickdown * g.upshiftRpm(1);
      expect(g.rpmIn(g.gear, cruise)).toBeLessThanOrEqual(limit);
      // one lower would be too much (first gear has a limit of its own: it is a launch gear)
      if (g.gear > 2) expect(g.rpmIn(g.gear - 1, cruise)).toBeGreaterThan(limit);
      // and it stays there: no shift back up while the pedal is down at this speed
      expect(settle(g, cruise, 1, 0, 5)).toBe(g.gear);
    }
    // Comfort makes the driver mean it; Track answers at once
    const holds = MODES.map((mode) => DRIVE_MODES[mode].shift.kickdownHold);
    expect(holds[0]!).toBeGreaterThan(holds[1]!);
    expect(holds[1]!).toBeGreaterThan(holds[2]!);
    expect(holds[2]!).toBeGreaterThan(0);
  });

  it('holds a speed on an on-off pedal without changing gear, in every mode', () => {
    // a key: fully on for a moment every few seconds, off in between (what holding a speed takes)
    for (const mode of MODES) {
      const hold = DRIVE_MODES[mode].shift.kickdownHold;
      for (const fraction of [0.18, 0.3, 0.45]) {
        const g = box(setup, mode);
        const speed = wheelSpeedAt(setup, Math.min(4, gears), idleRpm + fraction * (redlineRpm - idleRpm));
        g.reset(Math.min(4, gears));
        const press = Math.min(0.5, 0.8 * hold);
        let changes = 0;
        let lastGear = -1;
        for (let i = 0; i < 60 * 120; i++) {
          const t = (i * DT) % 3;
          const pedal = t < press ? 1 : 0;
          const out = g.update({ wheelSpeed: speed, throttle: pedal, demand: pedal, brake: 0, load: 0, lateralAccel: 0, dt: DT });
          // let it find its gear for this speed first, then count
          if (i > 20 * 120 && out.gear !== lastGear) changes++;
          lastGear = out.gear;
        }
        expect(changes, `${mode} at ${Math.round(fraction * 100)} % of the rev range`).toBe(0);
      }
    }
  });

  it('never changes up just as the driver goes for the pedal', () => {
    for (const mode of MODES) {
      for (const lift of [0.25, 1, 2.5, 6]) {
        const g = box(setup, mode);
        // revs between the light-throttle and the full-throttle upshift points
        const rpm = (g.upshiftRpm(0) + g.upshiftRpm(1)) / 2;
        const speed = wheelSpeedAt(setup, 3, rpm);
        g.reset(3);
        // a steady half pedal for a while (no kickdown, the box is in the gear it likes), then a lift
        settle(g, speed, 0.5, 0, 8);
        settle(g, speed, 0, 0, lift);
        const gear = g.gear;
        // back on it, the way a key or a foot goes down: no upshift on the way
        for (let i = 0; i < 180; i++) {
          const pedal = Math.min(1, (i * DT) / 0.25);
          const out = g.update({ wheelSpeed: speed, throttle: pedal, demand: pedal, brake: 0, load: 0, lateralAccel: 0, dt: DT });
          expect(out.event, `${mode}, ${lift} s off the pedal, step ${i}`).not.toBe(1);
        }
        expect(g.gear, mode).toBeLessThanOrEqual(gear);
      }
    }
  });

  it('holds the lower gear after a kickdown and a lift, then changes up one gear at a time', () => {
    for (const mode of MODES) {
      const s = DRIVE_MODES[mode].shift;
      const g = box(setup, mode);
      const top = gears;
      const cruise = wheelSpeedAt(setup, top, idleRpm + 0.22 * (redlineRpm - idleRpm));
      g.reset(top);
      settle(g, cruise, 0.15, 0, 4);
      const cruising = g.gear;
      settle(g, cruise, 1, 0, s.kickdownHold + 0.6);
      const low = g.gear;
      expect(low, mode).toBeLessThan(cruising - 1);
      // a light, steady pedal again: nothing happens for the kick memory…
      const light = { wheelSpeed: cruise, throttle: 0.15, demand: 0.15, brake: 0, load: 0, lateralAccel: 0, dt: DT };
      const times: number[] = [];
      for (let i = 0; i < 40 * 120; i++) {
        const out = g.update(light);
        if (out.event !== 0) {
          expect(out.event, mode).toBe(1);
          times.push(i * DT);
        }
      }
      expect(times.length, mode).toBeGreaterThanOrEqual(1);
      expect(times[0]!, mode).toBeGreaterThan(s.kickMemory - 0.05);
      // …then the gears come back one by one, never in a rush
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!, mode).toBeGreaterThan(s.dwell - 0.02);
      expect(g.gear, mode).toBeGreaterThan(low);
      expect(g.gear, mode).toBeLessThanOrEqual(cruising);
    }
  });

  it('changes down early under braking in Sport and Track, late in Comfort', () => {
    const points = MODES.map((mode) => box(setup, mode).downshiftRpm(4, 0, true));
    expect(points[0]!).toBeLessThan(points[1]!);
    expect(points[1]!).toBeLessThanOrEqual(points[2]!);
    for (const mode of MODES) {
      const g = box(setup, mode);
      for (let gear = 2; gear <= gears; gear++) {
        // a braking downshift never takes the lower gear to the redline
        const rpmAfter = (g.downshiftRpm(gear, 0, true) * setup.gearbox.ratios[gear - 2]!) / setup.gearbox.ratios[gear - 1]!;
        expect(rpmAfter, `${mode} ${gear}→${gear - 1}`).toBeLessThan(0.93 * redlineRpm);
      }
    }
    // no upshift while the brake is on, however high the revs
    const g = box(setup, 'sport');
    g.reset(2);
    expect(settle(g, wheelSpeedAt(setup, 2, 0.8 * redlineRpm), 0, 0.5, 3)).toBe(2);
  });

  it('brings the braking downshifts in with the brake pressure: a brush of the pedal changes nothing', () => {
    for (const mode of ['sport', 'track'] as DriveModeId[]) {
      const g = box(setup, mode);
      for (let gear = 3; gear <= gears; gear++) {
        const coasting = g.downshiftRpm(gear, 0);
        const brushed = g.downshiftRpm(gear, 0, 0.1);
        const medium = g.downshiftRpm(gear, 0, 0.3);
        const hard = g.downshiftRpm(gear, 0, 0.9);
        expect(brushed, `${mode} ${gear}`).toBe(coasting);
        expect(medium, `${mode} ${gear}`).toBeGreaterThanOrEqual(coasting);
        expect(hard, `${mode} ${gear}`).toBeGreaterThanOrEqual(medium);
        expect(hard, `${mode} ${gear}`).toBe(g.downshiftRpm(gear, 0, true));
      }
      // in the car: a touch of the brake at a speed where hard braking would take two gears
      const speed = wheelSpeedAt(setup, 4, g.downshiftRpm(4, 0, true) * 0.9);
      g.reset(4);
      expect(settle(g, speed, 0, 0.1, 4), `${mode}: a brush`).toBe(4);
      g.reset(4);
      expect(settle(g, speed, 0, 1, 2), `${mode}: hard on the brakes`).toBeLessThan(4);
    }
  });

  it('treats first as a launch gear: back to it only at low speed, braking or kicking down', () => {
    for (const mode of MODES) {
      const g = box(setup, mode);
      const s = DRIVE_MODES[mode].shift;
      const firstLimit = 0.55 * redlineRpm;
      // braking never fetches first early: the 2→1 point is the same with and without the brake, and low
      expect(g.downshiftRpm(2, 0, true)).toBe(g.downshiftRpm(2, 0));
      const step = setup.gearbox.ratios[0]! / setup.gearbox.ratios[1]!;
      expect(g.downshiftRpm(2, 1) * step).toBeLessThanOrEqual(firstLimit + 1e-6);
      // a kickdown in second at a speed where first would be past that limit stays in second
      const fast = wheelSpeedAt(setup, 1, firstLimit * 1.08);
      if (g.rpmIn(1, fast) <= s.kickdown * g.upshiftRpm(1)) {
        g.reset(2);
        expect(settle(g, fast, 1, 0, s.kickdownHold + 1), `${mode}: too fast for first`).toBe(2);
      }
      // slower than that, it takes first
      const slow = wheelSpeedAt(setup, 1, firstLimit * 0.8);
      g.reset(2);
      expect(settle(g, slow, 1, 0, s.kickdownHold + 1), `${mode}: slow enough for first`).toBe(1);
    }
  });

  it('settles after a shift: a part-throttle shift back the other way waits, an urgent one does not', () => {
    for (const mode of MODES) {
      const s = DRIVE_MODES[mode].shift;
      expect(s.settle).toBeGreaterThan(s.dwell * 2);
      const pedal = 0.6;
      const at = (g: Gearbox, wheelSpeed: number, throttle: number): -1 | 0 | 1 =>
        g.update({ wheelSpeed, throttle, demand: throttle, brake: 0, load: 0, lateralAccel: 0, dt: DT }).event;
      /** Third gear with the revs just past the upshift point: runs until it has changed up to fourth. */
      const upToFourth = (g: Gearbox): void => {
        const speed = wheelSpeedAt(setup, 3, g.upshiftRpm(pedal) * 1.02);
        g.reset(3);
        let t = 0;
        while (at(g, speed, pedal) !== 1 && t < 3) t += DT;
        expect(g.gear, mode).toBe(4);
      };

      // the car then slows (the road steepens) to where this pedal would like third back
      const g = box(setup, mode);
      expect(g.downshiftRpm(4, pedal), mode).toBeGreaterThan(g.downshiftRpm(4, 0) * 1.2);
      upToFourth(g);
      const slower = wheelSpeedAt(setup, 4, g.downshiftRpm(4, pedal) * 0.97);
      let waited = 0;
      while (at(g, slower, pedal) !== -1 && waited < 10) waited += DT;
      expect(g.gear, mode).toBe(3);
      expect(waited, mode).toBeGreaterThan(s.settle - 0.05);
      expect(waited, mode).toBeLessThan(s.settle + 0.2);

      // an engine that would labour is not kept waiting that long
      const h = box(setup, mode);
      upToFourth(h);
      const labouring = wheelSpeedAt(setup, 4, h.downshiftRpm(4, 0) * 0.9);
      let quick = 0;
      while (at(h, labouring, 0) !== -1 && quick < 10) quick += DT;
      expect(h.gear, mode).toBeLessThan(4);
      expect(quick, mode).toBeLessThan(s.dwell + 0.05);

      // nor is a driver who holds the pedal down
      const k = box(setup, mode);
      upToFourth(k);
      let kick = 0;
      while (at(k, slower, 1) !== -1 && kick < 10) kick += DT;
      expect(k.gear, mode).toBeLessThan(4);
      expect(kick, mode).toBeLessThan(Math.max(s.dwell, s.kickdownHold) + 0.3);
    }
  });

  it('holds the gear off the pedal in Sport and Track; Comfort settles into a higher one', () => {
    const speed = wheelSpeedAt(setup, 3, 0.6 * redlineRpm);
    for (const mode of ['sport', 'track'] as DriveModeId[]) {
      const g = box(setup, mode);
      g.reset(3);
      expect(settle(g, speed, 0, 0, 6), mode).toBe(3);
    }
    const g = box(setup, 'comfort');
    g.reset(3);
    expect(settle(g, speed, 0, 0, 6)).toBeGreaterThan(3);
  });

  it('takes a moment over a shift, cuts torque during it and blends the ratio', () => {
    const g = box(setup, 'comfort');
    g.reset(2);
    const speed = wheelSpeedAt(setup, 2, g.upshiftRpm(1) * 1.01);
    const first = g.update({ wheelSpeed: speed, throttle: 1, demand: 1, brake: 0, load: 0, lateralAccel: 0, dt: DT });
    expect(first.event).toBe(1);
    expect(first.gear).toBe(3);
    expect(first.shifting).toBe(true);
    let steps = 1;
    let lowest = first.torqueFactor;
    let prevRatio = first.ratio;
    let out = first;
    while (out.shifting && steps < 600) {
      out = g.update({ wheelSpeed: speed, throttle: 1, demand: 1, brake: 0, load: 0, lateralAccel: 0, dt: DT });
      lowest = Math.min(lowest, out.torqueFactor);
      expect(out.ratio).toBeLessThanOrEqual(prevRatio + 1e-9); // from the old ratio down to the new one, never jumping back
      expect(out.event).toBe(0); // reported once
      prevRatio = out.ratio;
      steps++;
    }
    const seconds = steps * DT;
    expect(seconds).toBeGreaterThan(0.05);
    expect(seconds).toBeLessThan(0.4);
    expect(lowest).toBeCloseTo(DRIVE_MODES.comfort.shift.torqueDuringShift, 1);
    expect(out.torqueFactor).toBe(1);
    expect(out.ratio).toBeCloseTo(setup.gearbox.ratios[2]!, 9);
    // a light-throttle shift is slower and smoother than a full-throttle one
    const slow = box(setup, 'comfort');
    slow.reset(2);
    const lightSpeed = wheelSpeedAt(setup, 2, slow.upshiftRpm(0.1) * 1.01);
    const light = { wheelSpeed: lightSpeed, throttle: 0.1, demand: 0.1, brake: 0, load: 0, lateralAccel: 0, dt: DT };
    // (it waits a moment before a part-throttle upshift; the count starts when the shift does)
    let waiting = 0;
    do {
      out = slow.update(light);
      waiting++;
    } while (out.event === 0 && waiting < 600);
    expect(out.event).toBe(1);
    expect(waiting * DT).toBeLessThan(0.6);
    let lightSteps = 1;
    while (out.shifting && lightSteps < 600) {
      out = slow.update(light);
      lightSteps++;
    }
    expect(lightSteps).toBeGreaterThan(steps * 1.5);
  });

  it('will not shift up into a gear that cannot hold the speed (a climb)', () => {
    const g = box(setup, 'comfort');
    g.reset(2);
    const throttle = 0.6;
    const speed = wheelSpeedAt(setup, 2, g.upshiftRpm(throttle) * 1.03);
    const rpmNext = g.rpmIn(3, speed);
    const forceNext = (netEngineTorque(setup.engine, rpmNext, throttle) * setup.gearbox.ratios[2]! * setup.gearbox.efficiency) / setup.tyreRadius;
    // the car needs more than third gear can give at this pedal: stay in second
    for (let i = 0; i < 600; i++) g.update({ wheelSpeed: speed, throttle, demand: throttle, brake: 0, load: forceNext * 1.2, lateralAccel: 0, dt: DT });
    expect(g.gear).toBe(2);
    // on the flat it changes up at once
    g.update({ wheelSpeed: speed, throttle, demand: throttle, brake: 0, load: forceNext * 0.5, lateralAccel: 0, dt: DT });
    expect(g.gear).toBe(3);
  });
});

describe.each(cars)('manual gear requests: %s', (_name, setup) => {
  const { idleRpm, redlineRpm } = setup.engine;
  const gears = setup.gearbox.ratios.length;
  const input = (wheelSpeed: number, throttle = 0.3): Parameters<Gearbox['update']>[0] => ({ wheelSpeed, throttle, demand: throttle, brake: 0, load: 0, lateralAccel: 0, dt: DT });

  it('override the automatic, which takes over again by itself after a few seconds', () => {
    for (const mode of MODES) {
      const g = box(setup, mode);
      const speed = wheelSpeedAt(setup, 4, 0.6 * redlineRpm);
      // from first gear the automatic shifts up to the gear it wants at this speed and pedal
      const preferred = settle(g, speed, 0.3, 0, 12);
      expect(preferred).toBeGreaterThan(2);
      expect(g.manual).toBe(false);
      // one gear lower than the automatic wants, well within the rev range
      expect(g.requestShift(-1, speed)).toBe(true);
      const chosen = g.gear;
      expect(chosen).toBe(preferred - 1);
      expect(g.manual).toBe(true);
      const hold = DRIVE_MODES[mode].shift.manualHold;
      expect(hold).toBeGreaterThanOrEqual(3);
      expect(hold).toBeLessThanOrEqual(10);
      // it holds the chosen gear for the whole manual period…
      let t = 0;
      while (t < hold - 0.1) {
        const out = g.update(input(speed));
        expect(out.gear, `${mode} at ${t.toFixed(2)} s`).toBe(chosen);
        expect(out.manual).toBe(true);
        t += DT;
      }
      // …then goes back to automatic and to the gear it prefers
      for (let i = 0; i < 4 * 120; i++) g.update(input(speed));
      expect(g.manual, mode).toBe(false);
      expect(g.gear, mode).toBe(preferred);
    }
  });

  it('each new request restarts the manual period', () => {
    const g = box(setup, 'comfort');
    const speed = wheelSpeedAt(setup, 4, 0.45 * redlineRpm);
    g.reset(4);
    g.requestShift(-1, speed);
    for (let i = 0; i < 3 * 120; i++) g.update(input(speed));
    expect(g.manualLeft).toBeLessThan(DRIVE_MODES.comfort.shift.manualHold - 2.9);
    g.requestShift(1, speed);
    expect(g.manualLeft).toBe(DRIVE_MODES.comfort.shift.manualHold);
  });

  it('are refused when they would over-rev or stall the engine, or there is no such gear', () => {
    const g = box(setup, 'sport');
    g.reset(2);
    const fast = wheelSpeedAt(setup, 2, 0.9 * redlineRpm);
    expect(g.requestShift(-1, fast)).toBe(false); // first gear at this speed is past the redline
    expect(g.lastRefusal).toBe('over-rev');
    expect(g.gear).toBe(2);
    expect(g.manual).toBe(false); // a refused request does not take the box out of automatic
    g.reset(1);
    expect(g.requestShift(-1, 3)).toBe(false);
    expect(g.lastRefusal).toBe('first-gear');
    g.reset(gears);
    expect(g.requestShift(1, wheelSpeedAt(setup, gears, 0.5 * redlineRpm))).toBe(false);
    expect(g.lastRefusal).toBe('top-gear');
    g.reset(1);
    expect(g.requestShift(1, wheelSpeedAt(setup, 1, idleRpm * 1.02))).toBe(false); // second would be below idle
    expect(g.lastRefusal).toBe('too-slow');
    expect(g.requestShift(1, 0)).toBe(false); // standing still
  });

  it('queue up when tapped quickly, each checked when its turn comes', () => {
    const g = box(setup, 'sport');
    g.reset(5);
    const speed = wheelSpeedAt(setup, 5, 0.42 * redlineRpm);
    expect(g.requestShift(-1, speed)).toBe(true);
    expect(g.requestShift(-1, speed)).toBe(true); // tapped again during the first shift
    expect(g.gear).toBe(4);
    for (let i = 0; i < 120; i++) g.update(input(speed));
    expect(g.gear).toBe(3);
    expect(g.rpmIn(3, speed)).toBeLessThan(redlineRpm);
  });

  it('still protect the engine in manual: down before it stalls, up at the limiter except in Track', () => {
    const g = box(setup, 'sport');
    g.reset(4);
    const speed = wheelSpeedAt(setup, 4, 0.5 * redlineRpm);
    g.requestShift(1, speed); // manual, fifth
    expect(g.gear).toBe(5);
    // the car slows right down while the driver holds the gear
    settle(g, wheelSpeedAt(setup, 5, idleRpm * 0.9), 0, 0, 1);
    expect(g.gear).toBeLessThan(5);
    expect(g.rpmIn(g.gear, wheelSpeedAt(setup, 5, idleRpm * 0.9))).toBeGreaterThan(idleRpm);

    const limiter = (mode: DriveModeId): number => {
      const b = box(setup, mode);
      b.reset(3);
      const slow = wheelSpeedAt(setup, 3, 0.55 * redlineRpm);
      expect(b.requestShift(-1, slow)).toBe(true); // manual, second
      for (let i = 0; i < 120; i++) b.update(input(wheelSpeedAt(setup, 2, redlineRpm), 1));
      return b.gear;
    };
    expect(limiter('sport')).toBe(3); // shifted up for the driver
    expect(limiter('comfort')).toBe(3);
    expect(limiter('track')).toBe(2); // Track sits on the limiter
  });
});

// ---------------------------------------------------------------------------------------------
// Drivetrain
// ---------------------------------------------------------------------------------------------

function drive(setup: CarSetup, mode: DriveModeId = 'comfort'): Drivetrain {
  return new Drivetrain(setup, DRIVE_MODES[mode]);
}
const pedals = (over: Partial<DrivetrainInput>): DrivetrainInput => ({ throttle: 0, brake: 0, wheelSpeed: 0, speed: 0, dt: DT, ...over });
/** Wheel speed and car speed of a car rolling without slip at `v` m/s. */
const rolling = (setup: CarSetup, v: number): { wheelSpeed: number; speed: number } => ({ wheelSpeed: v / setup.tyreRadius, speed: v });

describe.each(cars)('drivetrain: %s', (_name, setup) => {
  const E = setup.engine;
  const R = setup.tyreRadius;

  it('relates revs, speed and ratio', () => {
    // rpm = v / R * ratio * 60 / (2 pi): this ratio makes rpm numerically equal to the speed
    expect(rpmFor(10, (R * 2 * Math.PI) / 60, R)).toBeCloseTo(10, 6);
    expect(rpmFor(-10, 5, R)).toBeCloseTo(rpmFor(10, 5, R), 9);
  });

  it('holds the car at rest until the throttle is pressed', () => {
    const d = drive(setup);
    const rest = d.update(pedals({}));
    expect(rest.hold).toBe(true);
    expect(rest.wheelTorque).toBe(0);
    expect(rest.gear).toBe(1);
    expect(rest.rpm).toBeCloseTo(E.idleRpm, 6);
    const go = d.update(pedals({ throttle: 1 }));
    expect(go.hold).toBe(false);
    expect(go.throttle).toBe(1);
  });

  it('launches in first gear with the engine held at its launch revs', () => {
    const d = drive(setup, 'sport');
    let out = d.update(pedals({ throttle: 1 }));
    for (let i = 0; i < 240; i++) out = d.update(pedals({ throttle: 1 }));
    expect(out.gear).toBe(1);
    const launch = E.idleRpm + (E.redlineRpm - E.idleRpm) * DRIVE_MODES.sport.launchRevs;
    expect(out.rpm).toBeCloseTo(launch, -1);
    // the converter passes the engine's torque: far more than the tyres can take in first gear
    const force = out.wheelTorque / R;
    expect(force).toBeGreaterThan(setup.mass * 9.81);
    expect(out.load).toBeGreaterThan(0.9);
    // only the gearbox input turns with the wheels while the converter slips
    expect(out.wheelInertia).toBeCloseTo(DRIVELINE.inputInertia * setup.gearbox.ratios[0]! ** 2, 6);
  });

  it('locks up once the wheels catch the engine, and the engine then turns with them', () => {
    const d = drive(setup, 'sport');
    let out = d.update(pedals({ throttle: 0.5 }));
    let v = 0;
    for (; v < 30 && out.gear === 1; v += 0.05) out = d.update(pedals({ throttle: 0.5, ...rolling(setup, v) }));
    const gear = out.gear;
    out = d.update(pedals({ throttle: 0.5, ...rolling(setup, v) }));
    const ratio = setup.gearbox.ratios[gear - 1]!;
    expect(out.rpm).toBeGreaterThan(E.idleRpm * 1.2);
    // locked: the engine's inertia is now felt at the wheels
    expect(out.wheelInertia).toBeGreaterThan(E.inertia * ratio * ratio * 0.5);
  });

  it('maps the pedal by mode and follows it with a short lag', () => {
    const after = (mode: DriveModeId, seconds: number): number => {
      const d = drive(setup, mode);
      d.gearbox.reset(5); // a gear that suits 30 m/s, so no shift gets in the way
      d.update(pedals({ throttle: 0.01, ...rolling(setup, 30) })); // rolling, converter locked
      let out = d.update(pedals({ throttle: 0.3, ...rolling(setup, 30) }));
      for (let i = 0; i < seconds * 120; i++) out = d.update(pedals({ throttle: 0.3, ...rolling(setup, 30) }));
      return out.load;
    };
    // the same 30 % pedal gives more of the engine in Sport than in Comfort, and more again in Track
    const settled = MODES.map((mode) => after(mode, 3));
    expect(settled[0]!).toBeLessThan(settled[1]!);
    expect(settled[1]!).toBeLessThan(settled[2]!);
    expect(settled[1]!).toBeCloseTo(0.3, 1);
    // and it arrives sooner
    const early = MODES.map((mode) => after(mode, 0.08));
    expect(early[0]! / settled[0]!).toBeLessThan(early[2]! / settled[2]!);
    expect(early[0]!).toBeGreaterThan(0);
    expect(early[0]!).toBeLessThan(settled[0]!);
  });

  it('engine-brakes with the throttle closed, more at higher revs, and not at all near idle', () => {
    const d = drive(setup, 'sport');
    d.gearbox.reset(3);
    const fast = rolling(setup, (0.7 * E.redlineRpm) / RAD_TO_RPM / setup.gearbox.ratios[2]! * R);
    let out = d.update(pedals({ throttle: 1, ...fast })); // get it rolling in gear with the converter locked
    for (let i = 0; i < 30; i++) out = d.update(pedals({ throttle: 1, ...fast }));
    for (let i = 0; i < 120; i++) out = d.update(pedals({ ...fast }));
    expect(out.gear).toBe(3); // Sport holds the gear off the pedal
    expect(out.wheelTorque).toBeLessThan(0);
    const force = -out.wheelTorque / R;
    expect(force).toBeGreaterThan(400);
    expect(force).toBeLessThan(0.4 * setup.mass * 9.81);
    expect(out.load).toBe(0);
    // part throttle: the request scaled, with engine braking fading out over the first part of the pedal
    expect(netEngineTorque(E, 0.6 * E.redlineRpm, 0)).toBeLessThan(0);
    expect(netEngineTorque(E, 0.6 * E.redlineRpm, 0.1)).toBeGreaterThan(netEngineTorque(E, 0.6 * E.redlineRpm, 0));
    expect(netEngineTorque(E, 0.6 * E.redlineRpm, 0.5)).toBeCloseTo(0.5 * torqueAt(E.curve, 0.6 * E.redlineRpm), 6);
    expect(netEngineTorque(E, E.idleRpm, 0)).toBeCloseTo(0, 6);
    expect(-netEngineTorque(E, 0.9 * E.redlineRpm, 0)).toBeGreaterThan(-netEngineTorque(E, 0.4 * E.redlineRpm, 0));
  });

  it('creeps at idle once moving, and stops creeping as it nears idle speed in first', () => {
    const d = drive(setup);
    d.update(pedals({ throttle: 0.4 }));
    // rolling slowly with no pedal: a gentle push
    let out = d.update(pedals({ ...rolling(setup, 0.5) }));
    for (let i = 0; i < 60; i++) out = d.update(pedals({ ...rolling(setup, 0.5) }));
    expect(out.hold).toBe(false);
    expect(out.wheelTorque).toBeGreaterThan(0);
    const push = out.wheelTorque / R;
    expect(push).toBeGreaterThan(300);
    expect(push).toBeLessThan(0.25 * setup.mass * 9.81);
    // at the road speed of idle in first there is nothing left to push with
    const idleSpeed = (E.idleRpm / RAD_TO_RPM / setup.gearbox.ratios[0]!) * R;
    for (let i = 0; i < 120; i++) out = d.update(pedals({ ...rolling(setup, idleSpeed * 1.06) }));
    expect(Math.abs(out.wheelTorque / R)).toBeLessThan(120);
    expect(idleSpeed * 3.6).toBeGreaterThan(3);
    expect(idleSpeed * 3.6).toBeLessThan(12);
  });

  it('holds again after braking to a stop, and rolls on when the brake is only touched at speed', () => {
    const d = drive(setup);
    d.update(pedals({ throttle: 0.5 }));
    let out = d.update(pedals({ brake: 0.4, ...rolling(setup, 0.2) }));
    expect(out.hold).toBe(true);
    out = d.update(pedals({ ...rolling(setup, 0.1) }));
    expect(out.hold).toBe(true); // stays held with the pedals released
    expect(out.wheelTorque).toBe(0);
    const e = drive(setup);
    e.update(pedals({ throttle: 0.5 }));
    out = e.update(pedals({ brake: 0.4, ...rolling(setup, 10) }));
    expect(out.hold).toBe(false);
    expect(out.brake).toBe(0.4);
    expect(out.brakeLight).toBeGreaterThan(0.5);
  });

  it('selects reverse when the brake is held at rest, and drive again with the throttle', () => {
    const d = drive(setup);
    let out = d.update(pedals({ brake: 1 }));
    expect(out.gear).toBe(1);
    for (let t = 0; t < DRIVELINE.reverseDelay + 0.05; t += DT) out = d.update(pedals({ brake: 1 }));
    expect(out.gear).toBe(-1);
    expect(out.reversing).toBe(true);
    expect(out.hold).toBe(false);
    for (let i = 0; i < 60; i++) out = d.update(pedals({ brake: 1 }));
    expect(out.wheelTorque).toBeLessThan(0); // drives backwards
    expect(out.brake).toBe(0); // the brake pedal is the throttle now
    expect(out.throttle).toBe(1);
    // reversing at the limit: no more drive
    const limit = d.update(pedals({ brake: 1, wheelSpeed: -(DRIVELINE.maxReverseSpeed + 1) / R, speed: -(DRIVELINE.maxReverseSpeed + 1) }));
    expect(limit.wheelTorque).toBeGreaterThanOrEqual(0);
    // in reverse the throttle pedal brakes…
    const braking = d.update(pedals({ throttle: 1, wheelSpeed: -3 / R, speed: -3 }));
    expect(braking.brake).toBe(1);
    expect(braking.gear).toBe(-1);
    // …and held at rest it selects drive
    for (let t = 0; t < DRIVELINE.forwardDelay + 0.05; t += DT) out = d.update(pedals({ throttle: 1 }));
    expect(out.gear).toBe(1);
    expect(out.reversing).toBe(false);
    // manual gear requests mean nothing in reverse
    const r = drive(setup);
    for (let t = 0; t < DRIVELINE.reverseDelay + 0.05; t += DT) r.update(pedals({ brake: 1 }));
    expect(r.requestShift(1, 0)).toBe(false);
  });

  it('cuts fuel at the redline and gives it back just below', () => {
    const d = drive(setup, 'track');
    const ratio = setup.gearbox.ratios[1]!;
    const at = (rpm: number): { wheelSpeed: number; speed: number } => rolling(setup, (rpm / RAD_TO_RPM / ratio) * R);
    // second gear held by hand: in Track the box sits on the limiter instead of shifting up
    d.update(pedals({ throttle: 0.2, ...at(0.5 * E.redlineRpm) })); // moving, out of the hold
    d.gearbox.reset(3);
    expect(d.requestShift(-1, at(0.8 * E.redlineRpm).wheelSpeed)).toBe(true);
    let out = d.update(pedals({ throttle: 1, ...at(0.8 * E.redlineRpm) }));
    for (let i = 0; i < 120; i++) out = d.update(pedals({ throttle: 1, ...at(0.8 * E.redlineRpm) }));
    expect(out.gear).toBe(2);
    expect(out.manual).toBe(true);
    expect(out.limiter).toBe(false);
    expect(out.wheelTorque).toBeGreaterThan(0);
    out = d.update(pedals({ throttle: 1, ...at(E.redlineRpm * 1.005) }));
    expect(out.limiter).toBe(true);
    expect(out.wheelTorque).toBeLessThanOrEqual(0); // fuel cut: the engine only brakes
    out = d.update(pedals({ throttle: 1, ...at(E.redlineRpm * 0.995) }));
    expect(out.limiter).toBe(true); // not yet: hysteresis
    out = d.update(pedals({ throttle: 1, ...at(E.redlineRpm * (1 - DRIVELINE.limiterHysteresis) * 0.995) }));
    expect(out.limiter).toBe(false);
    expect(out.wheelTorque).toBeGreaterThan(0);
  });

  it('fades the drive out at the top speed', () => {
    const d = drive(setup, 'sport');
    const top = setup.gearbox.ratios.length;
    d.gearbox.reset(top);
    let out = d.update(pedals({ throttle: 1, ...rolling(setup, setup.topSpeed - 10) }));
    for (let i = 0; i < 240; i++) out = d.update(pedals({ throttle: 1, ...rolling(setup, setup.topSpeed - 10) }));
    expect(out.wheelTorque).toBeGreaterThan(0);
    for (let i = 0; i < 240; i++) out = d.update(pedals({ throttle: 1, ...rolling(setup, setup.topSpeed + 0.2) }));
    expect(out.wheelTorque).toBeLessThanOrEqual(0);
  });

  it('applies the traction limit to drive torque only', () => {
    const d = drive(setup, 'sport');
    const cruise = rolling(setup, 30);
    let full = d.update(pedals({ throttle: 1, ...cruise }));
    for (let i = 0; i < 240; i++) full = d.update(pedals({ throttle: 1, ...cruise }));
    const torque = full.wheelTorque;
    const half = d.update(pedals({ throttle: 1, ...cruise, torqueLimit: 0.5 }));
    expect(half.wheelTorque / torque).toBeCloseTo(0.5, 2);
    expect(half.load).toBeCloseTo(0.5, 2);
  });
});

// ---------------------------------------------------------------------------------------------
// Impacts
// ---------------------------------------------------------------------------------------------

describe('impact detector', () => {
  const pose: ChassisPose = { toLocal: (v) => v, pointToLocal: (p) => p, worldCom: { x: 0, y: 0.5, z: 0 }, halfWidth: 1 };
  const G = -9.81;
  const none = (): null => null;

  it('ignores gravity and ordinary driving', () => {
    const d = new ImpactDetector(1700);
    let v = { x: 20, y: 0, z: 0 };
    for (let i = 0; i < 200; i++) {
      d.expect(v, G, DT);
      // the world step adds gravity; the tyres (already in `v` next step) change the speed gently
      v = { x: v.x - 0.08, y: v.y + G * DT, z: 0 };
      expect(d.observe(v, DT, pose, none)).toBeNull();
      v = { x: v.x, y: 0, z: 0 };
    }
  });

  it('sums a hit that takes several steps into one event', () => {
    const d = new ImpactDetector(1700);
    const events = [];
    let v = { x: 14, y: 0, z: 0 };
    const pushes = [0, 0, -9, -4.5, -1.2, -0.3, -0.02, 0, 0, 0, 0];
    for (const push of pushes) {
      d.expect(v, G, DT);
      const after = { x: v.x + push, y: v.y + G * DT, z: 0 };
      const e = d.observe(after, DT, pose, () => ({ point: { x: 2.3, y: 0.5, z: 0.1 }, impulse: -push, otherCollider: 7, otherFixed: true }));
      if (e) events.push(e);
      v = { x: after.x, y: 0, z: 0 };
    }
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.speedChange).toBeCloseTo(15, 6);
    expect(e.impulse).toBeCloseTo(1700 * 15, 3);
    expect(e.normal.x).toBeCloseTo(-1, 6); // pushed backwards
    expect(e.zone).toBe('front');
    expect(e.approachSpeed).toBeCloseTo(14, 6);
    expect(e.speedBefore).toBeCloseTo(14, 1);
    expect(e.point).toEqual({ x: 2.3, y: 0.5, z: 0.1 }); // the contact that carried the largest impulse
    expect(e.pan).toBeCloseTo(0.1, 9); // a touch right of centre
    expect(e.otherCollider).toBe(7);
    expect(e.otherFixed).toBe(true);
    expect(e.strength01).toBeCloseTo(15 / IMPACT_TUNING.wreckDeltaV, 6);
    expect(d.busy).toBe(false);
  });

  it('does not report a nudge, and places a hit without a contact on the far side of the push', () => {
    const d = new ImpactDetector(1700);
    d.expect({ x: 5, y: 0, z: 0 }, G, DT);
    expect(d.observe({ x: 4.6, y: G * DT, z: 0 }, DT, pose, none)).toBeNull(); // 0.4 m/s in one step starts a hit…
    d.expect({ x: 4.6, y: 0, z: 0 }, G, DT);
    expect(d.observe({ x: 4.6, y: G * DT, z: 0 }, DT, pose, none)).toBeNull(); // …but in total it is below the reporting threshold
    d.expect({ x: 0, y: 0, z: 6 }, G, DT);
    d.observe({ x: 0, y: G * DT, z: 2 }, DT, pose, none);
    d.expect({ x: 0, y: 0, z: 2 }, G, DT);
    const e = d.observe({ x: 0, y: G * DT, z: 2 }, DT, pose, none);
    expect(e).not.toBeNull();
    expect(e!.zone).toBe('right'); // moving right, pushed back to the left: hit on the right side
    expect(e!.point.z).toBeGreaterThan(0);
    expect(e!.pan).toBe(1);
    expect(e!.otherCollider).toBeNull();
    expect(e!.strength01).toBeCloseTo(4 / IMPACT_TUNING.wreckDeltaV, 6);
  });

  it('names the side that was hit from the direction of the push', () => {
    expect(impactZone({ x: -1, y: 0, z: 0 })).toBe('front');
    expect(impactZone({ x: 1, y: 0.2, z: 0 })).toBe('rear');
    expect(impactZone({ x: 0.1, y: 0, z: 1 })).toBe('left');
    expect(impactZone({ x: 0.1, y: 0, z: -1 })).toBe('right');
    expect(impactZone({ x: 0, y: 1, z: 0.2 })).toBe('bottom');
    expect(impactZone({ x: 0, y: -1, z: 0.2 })).toBe('top');
  });

  it('forgets the pending velocity on reset (a teleport is not a crash)', () => {
    const d = new ImpactDetector(1700);
    d.expect({ x: 30, y: 0, z: 0 }, G, DT);
    d.reset();
    expect(d.observe({ x: 0, y: 0, z: 0 }, DT, pose, none)).toBeNull();
  });
});
