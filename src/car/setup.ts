/**
 * CarSetup: every number the simulation uses, derived from a CarSpec (spec.ts) and the shared
 * tunables (tuning.ts). Pure and cheap: `deriveSetup(spec)` can run in a unit test.
 *
 * The chassis frame is the model's frame: +X forward, +Y up, +Z right, origin on the ground at
 * static ride height. Wheel order is FL, FR, RL, RR everywhere.
 */
import type { Vec3 } from '../app/types';
import { RPM_TO_RAD, peakPower, peakTorque, torqueAt, torqueCurveFor } from './engine';
import { type CarSpec, type TorqueCurve, WHEEL_IDS, type WheelId } from './spec';
import { CHASSIS_DEFAULTS, GRAVITY, SURFACES, TYRE } from './tuning';

export interface AxleSetup {
  readonly front: boolean;
  /** chassis-frame X of the axle */
  readonly x: number;
  readonly track: number;
  /** fraction of the car's weight carried by this axle at rest */
  readonly weightShare: number;
  /** suspension natural frequency, Hz */
  readonly frequencyHz: number;
  /** damping ratio in bump and rebound */
  readonly zetaBump: number;
  readonly zetaRebound: number;
  /** wheel rate of one spring, N/m */
  readonly springRate: number;
  /** spring compression at rest, m */
  readonly staticDeflection: number;
  /** anti-roll bar: force per metre of left-right travel difference, N/m */
  readonly antiRoll: number;
  /** suspension rest length (the ray is this plus the tyre radius) and travel either side of it */
  readonly restLength: number;
  readonly maxTravel: number;
  /** share of the service-brake force on this axle */
  readonly brakeShare: number;
  /** share of the drive torque sent to this axle (0 = not driven) */
  readonly driveShare: number;
  readonly driven: boolean;
  /** tyre grip and cornering-stiffness multipliers of this axle */
  readonly grip: number;
  readonly stiffness: number;
}

export interface WheelSetup {
  readonly id: WheelId;
  readonly index: number;
  readonly axle: AxleSetup;
  readonly front: boolean;
  /** -1 left, +1 right */
  readonly side: -1 | 1;
  /** suspension hard point in the chassis frame (the ray starts here and points down) */
  readonly connection: Vec3;
  /** wheel centre at static ride height, chassis frame */
  readonly centre: Vec3;
  readonly radius: number;
  /** rotating inertia of the wheel alone, kg m² */
  readonly inertia: number;
  /** load at rest, N */
  readonly staticLoad: number;
  /** Rapier per-mass spring and damper coefficients */
  readonly stiffness: number;
  readonly compression: number;
  readonly relaxation: number;
  /** service-brake torque at full pedal, N m */
  readonly brakeTorque: number;
  /** handbrake torque, N m (rear wheels only) */
  readonly handbrakeTorque: number;
  readonly maxSuspensionForce: number;
}

export interface EngineSetup {
  readonly curve: TorqueCurve;
  readonly idleRpm: number;
  readonly redlineRpm: number;
  readonly peakTorque: number;
  readonly peakTorqueRpm: number;
  readonly peakPowerKw: number;
  readonly peakPowerRpm: number;
  /** rotating inertia of the engine and flywheel, kg m² */
  readonly inertia: number;
}

export interface GearboxSetup {
  /** overall ratios (gearbox × final drive), first gear first */
  readonly ratios: readonly number[];
  readonly reverseRatio: number;
  readonly efficiency: number;
  /** full-throttle shift time in Sport, seconds */
  readonly shiftTime: number;
}

/** One convex piece of the lower body: a prism (an outline in plan, pulled up from `bottom` to `top`). */
export interface ColliderPart {
  /**
   * Outline of the piece's core, points [x, z] in the chassis frame, counter-clockwise from above.
   * The surface that meets the world is the core grown by `radius` and by `skin`.
   */
  readonly outline: readonly (readonly [number, number])[];
  /** bottom and top faces of the core, m above the ground at ride height */
  readonly bottom: number;
  readonly top: number;
  /**
   * A chamfered floor: the bottom face is this smaller outline, and the body reaches its full
   * `outline` `rise` metres higher up. The slope that results at the nose, the tail and the sills
   * rides over a step a few centimetres high (a kerb stone's joint, a slab's end) instead of
   * catching on it. Absent: the flanks run straight down to the floor.
   */
  readonly floor?: { readonly outline: readonly (readonly [number, number])[]; readonly rise: number };
  /** rounding added all round the core, m (0 = a plain prism with sharp edges) */
  readonly radius: number;
  /** distance the physics engine keeps between this piece and what it touches, m */
  readonly skin: number;
}

export interface ColliderSetup {
  /** the lower body, from just above the ground clearance to the waistline */
  readonly parts: readonly ColliderPart[];
  /** cabin: a rounded box on top of the body */
  readonly cabin: { readonly center: Vec3; readonly halfExtents: Vec3; readonly radius: number };
  readonly friction: number;
  readonly restitution: number;
}

export interface CarSetup {
  readonly spec: CarSpec;
  readonly mass: number;
  /** centre of mass, chassis frame */
  readonly com: Vec3;
  /** principal inertia about X (roll), Y (yaw), Z (pitch), kg m² */
  readonly inertia: Vec3;
  readonly wheelbase: number;
  /** mean of the front and rear tracks */
  readonly track: number;
  readonly cgHeight: number;
  readonly tyreRadius: number;
  readonly front: AxleSetup;
  readonly rear: AxleSetup;
  readonly wheels: readonly [WheelSetup, WheelSetup, WheelSetup, WheelSetup];
  readonly engine: EngineSetup;
  readonly gearbox: GearboxSetup;
  /** peak sideways and lengthwise tyre friction on dry asphalt at the static load */
  readonly gripY: number;
  readonly gripX: number;
  readonly aero: { readonly rho: number; readonly cdA: number; readonly clA: number; readonly frontShare: number; readonly pressureHeight: number };
  readonly steering: { readonly maxAngle: number; readonly ackermann: number; readonly wheelRatio: number; readonly columnAxis: Vec3 };
  readonly diff: { readonly lock: number; readonly lockMax: number };
  /** speed limiter, m/s */
  readonly topSpeed: number;
  /**
   * Characteristic speed, m/s: the speed at which the car needs twice the steering angle that
   * geometry alone would give (a measure of its built-in understeer).
   */
  readonly characteristicSpeed: number;
  readonly collider: ColliderSetup;
}

const mean = (a: number, b: number): number => (a + b) / 2;

/** Measured understeer of the simulated cars relative to the linear two-axle estimate. */
const UNDERSTEER_ALLOWANCE = 1.55;

/**
 * Speed (m/s) at which the given wheel power is all spent on drag and rolling resistance.
 * Solved by bisection; used to check that a spec's top speed is within reach.
 */
export function dragLimitedSpeed(powerW: number, cdA: number, mass: number, rho: number = CHASSIS_DEFAULTS.airDensity, rolling: number = SURFACES.asphalt.rolling): number {
  let lo = 1;
  let hi = 200;
  for (let i = 0; i < 48; i++) {
    const v = (lo + hi) / 2;
    const need = 0.5 * rho * cdA * v * v * v + rolling * mass * GRAVITY * v;
    if (need < powerW) lo = v;
    else hi = v;
  }
  return (lo + hi) / 2;
}

export function deriveSetup(spec: CarSpec): CarSetup {
  const hint = spec.physics ?? {};
  const D = CHASSIS_DEFAULTS;
  const mass = spec.massKg;
  const radius = spec.tyreRadiusM;
  const c = spec.wheelCentres;
  const frontX = mean(c.FL[0], c.FR[0]);
  const rearX = mean(c.RL[0], c.RR[0]);
  const wheelbase = frontX - rearX;
  const trackFront = c.FR[2] - c.FL[2];
  const trackRear = c.RR[2] - c.RL[2];
  const weightFront = spec.weightFront;
  const comX = rearX + weightFront * wheelbase;
  const com: Vec3 = { x: comX, y: spec.cgHeightM, z: 0 };
  const a = frontX - comX; // CoM to front axle
  const b = comX - rearX;

  const inertia: Vec3 = hint.inertia
    ? { x: hint.inertia.roll, y: hint.inertia.yaw, z: hint.inertia.pitch }
    : {
        x: mass * (0.32 * spec.widthM) ** 2,
        y: 0.92 * mass * a * b,
        z: 0.85 * mass * a * b,
      };

  // --- engine and gearbox ----------------------------------------------------------------------
  const curve = torqueCurveFor(spec);
  const pt = peakTorque(curve, spec.redlineRpm);
  const pp = peakPower(curve, spec.redlineRpm);
  const engine: EngineSetup = {
    curve,
    idleRpm: spec.idleRpm,
    redlineRpm: spec.redlineRpm,
    peakTorque: pt.value,
    peakTorqueRpm: pt.rpm,
    peakPowerKw: pp.value,
    peakPowerRpm: pp.rpm,
    inertia: hint.engineInertia ?? 0.1 + 0.00025 * pt.value,
  };
  const efficiency = hint.efficiency ?? D.efficiency;
  const gearbox: GearboxSetup = {
    ratios: spec.gearRatios.map((g) => g * spec.finalDrive),
    reverseRatio: spec.reverseRatio * spec.finalDrive,
    efficiency,
    shiftTime: hint.shiftTime ?? D.shiftTime,
  };

  // --- tyres -----------------------------------------------------------------------------------
  const gripY = hint.tyreGrip ?? D.tyreGrip;
  const gripX = gripY * TYRE.longitudinalGain;

  // --- aero ------------------------------------------------------------------------------------
  const topSpeed = spec.topSpeedKmh / 3.6;
  let cdA = hint.aero?.cdA ?? D.dragCoefficient * D.frontalFill * spec.widthM * spec.heightM;
  if (hint.aero?.cdA === undefined) {
    // the spec's top speed must be reachable: slim the drag area if the default would stop short of it
    const wheelPower = pp.value * 1000 * efficiency;
    if (dragLimitedSpeed(wheelPower, cdA, mass) < topSpeed * 1.05) {
      const v = topSpeed * 1.05;
      cdA = Math.max(0.3, (wheelPower - SURFACES.asphalt.rolling * mass * GRAVITY * v) / (0.5 * D.airDensity * v * v * v));
    }
  }
  const aero = {
    rho: D.airDensity,
    cdA,
    clA: hint.aero?.clA ?? D.downforceArea,
    frontShare: hint.aero?.frontShare ?? D.aeroFrontShare,
    pressureHeight: Math.min(spec.cgHeightM + 0.05, 0.42 * spec.heightM),
  };

  // --- axles -----------------------------------------------------------------------------------
  const layout = spec.drivetrain;
  const awdFront = hint.awdFrontShare ?? D.awdFrontShare;
  const driveFront = layout === 'FWD' ? 1 : layout === 'AWD' ? awdFront : 0;
  // ideal brake split at about 1 g, nudged forward so the rear axle never leads
  const brakeFront = hint.brakeBias ?? Math.min(0.82, weightFront + (1.0 * spec.cgHeightM) / wheelbase + 0.015);
  const susp = hint.suspension ?? {};
  const bumpTravel = D.bumpTravel;

  const axle = (front: boolean): AxleSetup => {
    const frequencyHz = (front ? susp.frontHz : susp.rearHz) ?? (front ? D.frontHz : D.rearHz);
    const omega = 2 * Math.PI * frequencyHz;
    const weightShare = front ? weightFront : 1 - weightFront;
    const cornerMass = (mass * weightShare) / 2;
    const springRate = cornerMass * omega * omega;
    const staticDeflection = GRAVITY / (omega * omega);
    const maxTravel = staticDeflection + bumpTravel;
    const antiRollShare = (front ? susp.antiRollFront : susp.antiRollRear) ?? (front ? D.antiRollFront : D.antiRollRear);
    const driveShare = front ? driveFront : 1 - driveFront;
    // the driven axle of a rear-drive car wears the wider tyres; a front-drive car is set up the other way round
    const rearBias = layout === 'FWD' ? 1 : D.rearGrip;
    return {
      front,
      x: front ? frontX : rearX,
      track: front ? trackFront : trackRear,
      weightShare,
      frequencyHz,
      zetaBump: susp.zetaBump ?? D.zetaBump,
      zetaRebound: susp.zetaRebound ?? D.zetaRebound,
      springRate,
      staticDeflection,
      // the springs alone give a roll stiffness of springRate·track²/2; the bar adds a share of that
      antiRoll: (antiRollShare * springRate) / 2,
      restLength: maxTravel + 0.01,
      maxTravel,
      brakeShare: front ? brakeFront : 1 - brakeFront,
      driveShare,
      driven: driveShare > 0,
      grip: front ? 1 : rearBias,
      stiffness: front ? D.frontStiffness : D.rearStiffness,
    };
  };
  const front = axle(true);
  const rear = axle(false);

  const brakeTotal = D.brakeAuthority * mass * GRAVITY * radius;
  const wheels = WHEEL_IDS.map((id, index): WheelSetup => {
    const ax = index < 2 ? front : rear;
    const centre = c[id];
    const omega = 2 * Math.PI * ax.frequencyHz;
    const staticLoad = (mass * GRAVITY * ax.weightShare) / 2;
    return {
      id,
      index,
      axle: ax,
      front: ax.front,
      side: centre[2] < 0 ? -1 : 1,
      centre: { x: centre[0], y: centre[1], z: centre[2] },
      // at rest the spring is compressed by its static deflection, which puts the wheel centre
      // exactly where the model has it
      connection: { x: centre[0], y: centre[1] + ax.restLength - ax.staticDeflection, z: centre[2] },
      radius,
      inertia: TYRE.inertiaPerRadiusSq * radius * radius,
      staticLoad,
      // Rapier (like Bullet) multiplies spring and damper terms by the chassis mass, so a per-wheel
      // stiffness of omega² · axleShare / 2 gives each corner its target frequency
      stiffness: (omega * omega * ax.weightShare) / 2,
      compression: ax.zetaBump * ax.weightShare * omega,
      relaxation: ax.zetaRebound * ax.weightShare * omega,
      brakeTorque: (brakeTotal * ax.brakeShare) / 2,
      handbrakeTorque: ax.front ? 0 : 1.6 * gripX * staticLoad * radius,
      maxSuspensionForce: staticLoad * 5 + 4000,
    };
  }) as unknown as CarSetup['wheels'];

  // --- steering --------------------------------------------------------------------------------
  const axis = spec.steeringWheel?.axis ?? [-0.9, 0.436, 0];
  const axisLength = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const steering = {
    maxAngle: ((hint.steerLockDeg ?? D.steerLockDeg) * Math.PI) / 180,
    ackermann: D.ackermann,
    wheelRatio: hint.steeringRatio ?? D.steeringRatio,
    columnAxis: { x: axis[0] / axisLength, y: axis[1] / axisLength, z: axis[2] / axisLength },
  };

  // --- differential ----------------------------------------------------------------------------
  const firstGear = gearbox.ratios[0] ?? 1;
  const diff = { lock: D.diffLock, lockMax: D.diffLockMaxShare * pt.value * firstGear * 0.5 };

  // understeer gradient (rad per g) from the cornering stiffness of each axle relative to its
  // load, with an allowance for what load transfer and the curve's bend add at real cornering forces
  const compliance = Math.tan(TYRE.peakSlipAngle) / (gripY * TYRE.slope0);
  const understeer = UNDERSTEER_ALLOWANCE * Math.max(1e-4, compliance / front.stiffness - compliance / (rear.stiffness * rear.grip));
  const characteristicSpeed = Math.sqrt((wheelbase * GRAVITY) / understeer);

  return {
    spec,
    mass,
    com,
    inertia,
    wheelbase,
    track: mean(trackFront, trackRear),
    cgHeight: spec.cgHeightM,
    tyreRadius: radius,
    front,
    rear,
    wheels,
    engine,
    gearbox,
    gripY,
    gripX,
    aero,
    steering,
    diff,
    topSpeed,
    characteristicSpeed,
    collider: deriveCollider(spec, frontX, rearX),
  };
}

/** Shape of the lower body's collision pieces (see `deriveCollider`). */
export interface ColliderTuning {
  /** corners are rounded in plan with this radius, m, but no more than `cornerShare` of the half width */
  readonly cornerRadius: number;
  readonly cornerShare: number;
  /** straight segments in each rounded corner */
  readonly cornerSegments: number;
  /**
   * The flanks are bowed in plan: the body is widest beside the centre of mass and this much
   * narrower (each side, m) where the corners begin.
   */
  readonly tuck: number;
  /** straight segments in each flank */
  readonly sideSegments: number;
  /** rounding of the edges, m (0 = sharp) and the engine's contact skin, m */
  readonly radius: number;
  readonly skin: number;
  /**
   * Chamfered floor (see ColliderPart.floor): how far the floor's outline is drawn in at the nose
   * and the tail (`apron`) and along the flanks (`sill`), m, and how high above the floor the
   * body reaches its full outline (`chamferRise`), m. Zeros give a plain prism.
   */
  readonly apron: number;
  readonly sill: number;
  readonly chamferRise: number;
  readonly friction: number;
  readonly restitution: number;
}

/**
 * The lower body is a prism with straight flanks and a sharp-cornered outline rounded by only
 * 2 cm, with its corners rounded generously in plan so that a post or a wall's corner met
 * off-centre turns the car aside instead of stopping it dead. The 2 cm rounding keeps the contact
 * well defined when a flank lies flush along a wall (a sharp hull there gave the solver a contact
 * normal along the direction of travel: 99 → 14 km/h in one step); more rounding works as a ramp
 * onto stones and logs at bumper height (the drivetrain review: a 7 cm radius launched the car),
 * and the contact guard (tuning.ts CHASSIS_CONTACT) keeps a hit from throwing the car up or over.
 * Measured 2026-12-22 with 8 solver iterations (dev/car/lab/scrape.lab.ts SCRAPE_SHAPES,
 * cornerpick.lab.ts): a post met 0.1 m inside the flank at 60 km/h takes 0.68-0.75 of the
 * square-hit speed change (1.03 with the earlier 0.34 m corner); no launch in 600 low hits; no
 * scrape in 144 ends stopped or turned in (2 outside the lab's limits: deflected 18.6° away, and
 * still turning with a curved wall).
 */
export const COLLIDER_TUNING: ColliderTuning = Object.freeze({
  cornerRadius: 0.6,
  cornerShare: 0.65,
  cornerSegments: 5,
  tuck: 0,
  sideSegments: 1,
  radius: 0.02,
  skin: 0,
  apron: 0,
  sill: 0,
  chamferRise: 0,
  friction: 0.25,
  restitution: 0.08,
});

export interface OutlineShape {
  readonly nose: number;
  readonly tail: number;
  /** half width at the widest point, which is at x = `widest` */
  readonly half: number;
  readonly widest: number;
  readonly corner: number;
  readonly tuck: number;
  readonly cornerSegments: number;
  readonly sideSegments: number;
}

/**
 * Outline of the body in plan, drawn `inset` inside the shape: flanks bowed about the widest
 * point, corners rounded. Convex; points [x, z] run right flank → tail → left flank → nose.
 */
export function bodyOutline(shape: OutlineShape, inset = 0): [number, number][] {
  const { nose, tail, half, widest, corner, tuck } = shape;
  const r = Math.max(0, corner - inset);
  const sideFront = nose - corner;
  const sideRear = tail + corner;
  // half width of the flank at x: a parabola through the widest point, `tuck` narrower at its ends
  const flank = (x: number): number => {
    const reach = x >= widest ? sideFront - widest : widest - sideRear;
    const u = reach > 1e-6 ? (x - widest) / reach : 0;
    return half - inset - tuck * u * u;
  };
  const endHalf = half - tuck;
  const outline: [number, number][] = [];
  const sides = Math.max(1, Math.round(shape.sideSegments));
  const corners = Math.max(1, Math.round(shape.cornerSegments));
  const arc = (cx: number, cz: number, start: number): void => {
    for (let i = 0; i <= corners; i++) {
      const a = start + (i / corners) * (Math.PI / 2);
      outline.push([cx + r * Math.cos(a), cz + r * Math.sin(a)]);
    }
  };
  const side = (from: number, to: number, sign: 1 | -1): void => {
    // interior points only: the corner arcs supply both ends
    for (let i = 1; i < sides; i++) {
      const x = from + ((to - from) * i) / sides;
      outline.push([x, sign * flank(x)]);
    }
  };
  side(sideFront, sideRear, 1);
  arc(sideRear, endHalf - corner, Math.PI / 2);
  arc(sideRear, -(endHalf - corner), Math.PI);
  side(sideRear, sideFront, -1);
  arc(sideFront, -(endHalf - corner), 1.5 * Math.PI);
  arc(sideFront, endHalf - corner, 0);
  return outline;
}

export function deriveCollider(spec: CarSpec, frontX: number, rearX: number, tuning: ColliderTuning = COLLIDER_TUNING): ColliderSetup {
  const nose = frontX + spec.frontOverhangM;
  const tail = rearX - spec.rearOverhangM;
  const half = spec.widthM / 2;
  // corners are rounded in plan so a glancing hit on a trunk slides off instead of catching
  const corner = Math.min(tuning.cornerRadius, half * tuning.cornerShare);
  const comX = rearX + spec.weightFront * (frontX - rearX);
  const shape: OutlineShape = { nose, tail, half, widest: comX, corner, tuck: tuning.tuck, cornerSegments: tuning.cornerSegments, sideSegments: tuning.sideSegments };
  const grow = tuning.radius + tuning.skin;
  const bodyBottom = spec.groundClearanceM + CHASSIS_DEFAULTS.colliderClearance;
  const bodyTop = Math.max(bodyBottom + 0.3, Math.min(0.62 * spec.heightM, spec.heightM - 0.35));
  const length = nose - tail;
  // the cabin box spans from just inside the body's top to just under the roof
  const cabinRadius = 0.09;
  const cabinTop = spec.heightM - 0.02;
  const cabinBottom = bodyTop - 0.04;
  const chamfered = tuning.chamferRise > 0 && (tuning.apron > 0 || tuning.sill > 0);
  const floorShape: OutlineShape = { ...shape, nose: nose - tuning.apron, tail: tail + tuning.apron, half: half - tuning.sill };
  return {
    parts: [
      {
        outline: bodyOutline(shape, grow),
        bottom: bodyBottom + grow,
        top: bodyTop - grow,
        radius: tuning.radius,
        skin: tuning.skin,
        ...(chamfered ? { floor: { outline: bodyOutline(floorShape, grow), rise: Math.min(tuning.chamferRise, 0.5 * (bodyTop - bodyBottom)) } } : {}),
      },
    ],
    cabin: {
      center: { x: (nose + tail) / 2 - 0.06 * length, y: (cabinTop + cabinBottom) / 2, z: 0 },
      halfExtents: { x: 0.2 * length, y: Math.max(0.03, (cabinTop - cabinBottom) / 2 - cabinRadius), z: Math.max(0.2, 0.36 * spec.widthM - cabinRadius) },
      radius: cabinRadius,
    },
    friction: tuning.friction,
    restitution: tuning.restitution,
  };
}

/** Engine torque (Nm) of a set-up at `rpm` and full throttle. */
export function engineTorqueOf(setup: CarSetup, rpm: number): number {
  return torqueAt(setup.engine.curve, rpm);
}

/** Road speed (m/s) at `rpm` in forward gear `gear` (1-based) without slip. */
export function speedInGear(setup: CarSetup, gear: number, rpm: number): number {
  const ratio = setup.gearbox.ratios[gear - 1] ?? setup.gearbox.ratios[0] ?? 1;
  return (rpm * RPM_TO_RAD * setup.tyreRadius) / ratio;
}
