/**
 * CarSpec: the data file that describes one car, and its validating parser.
 *
 * A car's spec lives next to its model (for example public/assets/car/coupe/spec.json, written by
 * the car modeller). Everything the vehicle simulation needs is derived from it in setup.ts:
 * wheel positions, track, wheelbase, tyre radius, mass, inertia, centre of gravity, weight split,
 * the torque curve, rev range, gear ratios, final drive, top speed and the driven wheels.
 *
 * Frame: +X forward, +Y up, +Z right, metres; origin on the ground at mid-wheelbase on the
 * centreline (the same origin as the glb).
 *
 *   const spec = parseCarSpec(await (await fetch(url)).json());   // throws CarSpecError
 *   const report = validateCarSpec(json);                         // never throws
 *
 * The file may carry more fields than the simulation reads (node names, materials, triangle
 * counts). They are kept as they are and ignored here.
 */

export type DrivetrainLayout = 'RWD' | 'FWD' | 'AWD';
export type Triple = readonly [number, number, number];
export type TorqueCurve = readonly (readonly [rpm: number, nm: number])[];

export const WHEEL_IDS = ['FL', 'FR', 'RL', 'RR'] as const;
export type WheelId = (typeof WHEEL_IDS)[number];

/**
 * Optional physics hints. A spec without them gets sensible values for a road car of its size,
 * weight and power; a spec that knows better (a measured torque curve, real aero numbers) can say so.
 */
export interface CarSpecPhysics {
  /** principal inertia about the roll (X), yaw (Y) and pitch (Z) axes, kg m² */
  readonly inertia?: { readonly roll: number; readonly yaw: number; readonly pitch: number };
  /** full-throttle torque curve, [rpm, Nm] pairs in rising rpm order; replaces the synthesised one */
  readonly torqueCurve?: TorqueCurve;
  /** drag area Cd·A (m²) and downforce area Cl·A (m², positive presses the car down) */
  readonly aero?: { readonly cdA?: number; readonly clA?: number; readonly frontShare?: number };
  /** peak tyre friction coefficient on dry asphalt (sideways); road sports tyres are about 1.2 */
  readonly tyreGrip?: number;
  /** ride frequencies (Hz) and damping ratios of the suspension */
  readonly suspension?: {
    readonly frontHz?: number;
    readonly rearHz?: number;
    readonly zetaBump?: number;
    readonly zetaRebound?: number;
    /** anti-roll bar stiffness as a fraction of the springs' own roll stiffness, per axle */
    readonly antiRollFront?: number;
    readonly antiRollRear?: number;
  };
  /** share of the service-brake force on the front axle, 0..1 */
  readonly brakeBias?: number;
  /** largest average road-wheel angle at parking speed, degrees */
  readonly steerLockDeg?: number;
  /** steering-wheel turn per unit of road-wheel angle (visual only) */
  readonly steeringRatio?: number;
  /** share of the drive torque sent to the front axle on an AWD car, 0..1 */
  readonly awdFrontShare?: number;
  /** driveline efficiency, 0..1 */
  readonly efficiency?: number;
  /** rotating inertia of the engine and flywheel, kg m² */
  readonly engineInertia?: number;
  /** full-throttle shift time, seconds */
  readonly shiftTime?: number;
}

export interface CarSpec {
  readonly id: string;
  readonly name: string;
  /** glb path relative to the site base, for example "assets/car/coupe/strada-coupe.glb" */
  readonly asset?: string;
  readonly lengthM: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly wheelbaseM: number;
  readonly trackFrontM: number;
  readonly trackRearM: number;
  readonly frontOverhangM: number;
  readonly rearOverhangM: number;
  readonly groundClearanceM: number;
  readonly tyreRadiusM: number;
  /** wheel centres at static ride height */
  readonly wheelCentres: Readonly<Record<WheelId, Triple>>;
  readonly massKg: number;
  readonly cgHeightM: number;
  /** fraction of the weight on the front axle at rest, 0..1 */
  readonly weightFront: number;
  /** X of the centre of gravity in the model frame (follows from weightFront) */
  readonly cgXM: number;
  readonly drivetrain: DrivetrainLayout;
  readonly powerKw: number;
  readonly torqueNm: number;
  readonly redlineRpm: number;
  readonly idleRpm: number;
  /** gearbox ratios, first gear first (without the final drive) */
  readonly gearRatios: readonly number[];
  readonly reverseRatio: number;
  readonly finalDrive: number;
  readonly topSpeedKmh: number;
  /** steering-wheel node of the model: its pivot and the column axis pointing at the driver */
  readonly steeringWheel?: { readonly node?: string; readonly pivot?: Triple; readonly axis: Triple };
  readonly cockpitCamera?: Triple;
  readonly physics?: CarSpecPhysics;
}

export interface CarSpecReport {
  /** the parsed spec, or null when there are errors */
  readonly spec: CarSpec | null;
  /** problems that make the file unusable */
  readonly errors: readonly string[];
  /** oddities worth a look that do not stop the car from driving */
  readonly warnings: readonly string[];
}

export class CarSpecError extends Error {
  constructor(
    readonly problems: readonly string[],
    label = 'car spec',
  ) {
    super(`${label} is not usable:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'CarSpecError';
  }
}

const RPM_TO_RAD = (2 * Math.PI) / 60;

type Json = Record<string, unknown>;

interface Range {
  readonly min: number;
  readonly max: number;
  readonly unit: string;
}

/** Plausible ranges for a wheeled road or track car. Outside them the value is a mistake. */
const RANGES = {
  lengthM: { min: 2.4, max: 7, unit: 'm' },
  widthM: { min: 1.2, max: 2.6, unit: 'm' },
  heightM: { min: 0.8, max: 2.6, unit: 'm' },
  wheelbaseM: { min: 1.6, max: 4.2, unit: 'm' },
  trackFrontM: { min: 1.0, max: 2.3, unit: 'm' },
  trackRearM: { min: 1.0, max: 2.3, unit: 'm' },
  groundClearanceM: { min: 0.03, max: 0.5, unit: 'm' },
  tyreRadiusM: { min: 0.22, max: 0.6, unit: 'm' },
  massKg: { min: 400, max: 4000, unit: 'kg' },
  cgHeightM: { min: 0.2, max: 1.1, unit: 'm' },
  weightFront: { min: 0.3, max: 0.7, unit: '(fraction)' },
  powerKw: { min: 30, max: 1500, unit: 'kW' },
  torqueNm: { min: 60, max: 2500, unit: 'Nm' },
  redlineRpm: { min: 3000, max: 14000, unit: 'rpm' },
  idleRpm: { min: 400, max: 2000, unit: 'rpm' },
  reverseRatio: { min: 1.5, max: 6.5, unit: '' },
  finalDrive: { min: 2, max: 6.5, unit: '' },
  topSpeedKmh: { min: 80, max: 480, unit: 'km/h' },
} as const satisfies Record<string, Range>;

const GEAR_RATIO: Range = { min: 0.4, max: 6.5, unit: '' };
const MAX_GEARS = 10;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fmt(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return `"${value}"`;
  if (value === undefined) return 'missing';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Checks a parsed JSON value against the CarSpec shape. Collects every problem instead of
 * stopping at the first one, so a broken file can be fixed in one pass.
 */
export function validateCarSpec(input: unknown): CarSpecReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObject(input)) {
    return { spec: null, errors: [`expected an object, got ${input === null ? 'null' : Array.isArray(input) ? 'an array' : typeof input}`], warnings };
  }
  const src = input;

  const num = (key: keyof typeof RANGES, fallback?: number): number => {
    const range: Range = RANGES[key];
    const raw = src[key];
    if (raw === undefined || raw === null) {
      if (fallback !== undefined) return fallback;
      errors.push(`${key} is missing (expected a number in ${range.min}..${range.max} ${range.unit})`.trim());
      return Number.NaN;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      errors.push(`${key} must be a finite number, got ${fmt(raw)}`);
      return Number.NaN;
    }
    if (raw < range.min || raw > range.max) {
      errors.push(`${key} = ${raw} ${range.unit} is outside the plausible range ${range.min}..${range.max}`.replace('  ', ' '));
      return Number.NaN;
    }
    return raw;
  };

  const text = (key: string, fallback?: string): string => {
    const raw = src[key];
    if (typeof raw === 'string' && raw.trim() !== '') return raw;
    if (raw === undefined && fallback !== undefined) return fallback;
    errors.push(`${key} must be a non-empty string, got ${fmt(raw)}`);
    return '';
  };

  const triple = (raw: unknown, label: string): Triple | null => {
    if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      errors.push(`${label} must be [x, y, z] with finite numbers, got ${fmt(raw)}`);
      return null;
    }
    return [raw[0] as number, raw[1] as number, raw[2] as number];
  };

  const id = text('id');
  const name = text('name', id);
  const asset = src.asset === undefined ? undefined : text('asset');

  const lengthM = num('lengthM');
  const widthM = num('widthM');
  const heightM = num('heightM');
  const wheelbaseM = num('wheelbaseM');
  const trackFrontM = num('trackFrontM');
  const trackRearM = num('trackRearM');
  const tyreRadiusM = num('tyreRadiusM');
  const groundClearanceM = num('groundClearanceM', 0.13);
  const massKg = num('massKg');
  const cgHeightM = num('cgHeightM');
  const weightFront = num('weightFront');
  const powerKw = num('powerKw');
  const torqueNm = num('torqueNm');
  const redlineRpm = num('redlineRpm');
  const idleRpm = num('idleRpm');
  const finalDrive = num('finalDrive');
  const topSpeedKmh = num('topSpeedKmh');

  // --- drivetrain layout -----------------------------------------------------------------------
  let drivetrain: DrivetrainLayout = 'RWD';
  const rawLayout = src.drivetrain;
  if (typeof rawLayout === 'string' && ['RWD', 'FWD', 'AWD', '4WD'].includes(rawLayout.toUpperCase())) {
    const upper = rawLayout.toUpperCase();
    drivetrain = upper === '4WD' ? 'AWD' : (upper as DrivetrainLayout);
  } else {
    errors.push(`drivetrain must be "RWD", "FWD" or "AWD", got ${fmt(rawLayout)}`);
  }

  // --- gears -----------------------------------------------------------------------------------
  const gearRatios: number[] = [];
  const rawGears = src.gearRatios;
  if (!Array.isArray(rawGears) || rawGears.length === 0) {
    errors.push(`gearRatios must be a non-empty array of numbers (first gear first), got ${fmt(rawGears)}`);
  } else if (rawGears.length > MAX_GEARS) {
    errors.push(`gearRatios has ${rawGears.length} gears; at most ${MAX_GEARS} are supported`);
  } else {
    rawGears.forEach((g, i) => {
      if (typeof g !== 'number' || !Number.isFinite(g)) errors.push(`gearRatios[${i}] must be a finite number, got ${fmt(g)}`);
      else if (g < GEAR_RATIO.min || g > GEAR_RATIO.max) errors.push(`gearRatios[${i}] = ${g} is outside the plausible range ${GEAR_RATIO.min}..${GEAR_RATIO.max}`);
      else gearRatios.push(g);
    });
    if (gearRatios.length === rawGears.length) {
      for (let i = 1; i < gearRatios.length; i++) {
        if (!(gearRatios[i]! < gearRatios[i - 1]!)) {
          errors.push(`gearRatios must fall from first gear to top gear, but gear ${i + 1} (${gearRatios[i]}) is not shorter than gear ${i} (${gearRatios[i - 1]})`);
          break;
        }
      }
    }
  }
  const reverseRatio = num('reverseRatio', gearRatios.length > 0 ? Math.min(RANGES.reverseRatio.max, Math.max(RANGES.reverseRatio.min, gearRatios[0]! * 0.85)) : 3.5);

  // --- geometry consistency --------------------------------------------------------------------
  if (Number.isFinite(lengthM) && Number.isFinite(wheelbaseM) && wheelbaseM >= lengthM) {
    errors.push(`wheelbaseM (${wheelbaseM}) must be shorter than lengthM (${lengthM})`);
  }
  for (const [key, track] of [['trackFrontM', trackFrontM], ['trackRearM', trackRearM]] as const) {
    if (Number.isFinite(track) && Number.isFinite(widthM) && track > widthM + 0.1) errors.push(`${key} (${track}) is wider than the body (widthM ${widthM})`);
  }
  if (Number.isFinite(cgHeightM) && Number.isFinite(heightM) && cgHeightM >= heightM) {
    errors.push(`cgHeightM (${cgHeightM}) must be below the roof (heightM ${heightM})`);
  }
  if (Number.isFinite(groundClearanceM) && Number.isFinite(tyreRadiusM) && groundClearanceM >= 2 * tyreRadiusM) {
    errors.push(`groundClearanceM (${groundClearanceM}) cannot exceed the tyre diameter (${2 * tyreRadiusM})`);
  }

  // overhangs: optional, default to an even split of what the wheelbase leaves
  const spare = Number.isFinite(lengthM) && Number.isFinite(wheelbaseM) ? Math.max(0.2, lengthM - wheelbaseM) : 1.8;
  const overhang = (key: 'frontOverhangM' | 'rearOverhangM'): number => {
    const raw = src[key];
    if (raw === undefined || raw === null) return spare / 2;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0.1 || raw > 2.5) {
      errors.push(`${key} must be a number in 0.1..2.5 m, got ${fmt(raw)}`);
      return spare / 2;
    }
    return raw;
  };
  const frontOverhangM = overhang('frontOverhangM');
  const rearOverhangM = overhang('rearOverhangM');
  if (src.frontOverhangM !== undefined && src.rearOverhangM !== undefined && Number.isFinite(lengthM) && Number.isFinite(wheelbaseM)) {
    const sum = frontOverhangM + wheelbaseM + rearOverhangM;
    if (Math.abs(sum - lengthM) > 0.12) warnings.push(`overhangs + wheelbase = ${sum.toFixed(3)} m but lengthM is ${lengthM}`);
  }

  // wheel centres: optional, default from wheelbase, tracks and tyre radius
  const derivedCentres: Record<WheelId, Triple> = {
    FL: [wheelbaseM / 2, tyreRadiusM, -trackFrontM / 2],
    FR: [wheelbaseM / 2, tyreRadiusM, trackFrontM / 2],
    RL: [-wheelbaseM / 2, tyreRadiusM, -trackRearM / 2],
    RR: [-wheelbaseM / 2, tyreRadiusM, trackRearM / 2],
  };
  let wheelCentres = derivedCentres;
  const rawCentres = src.wheelCentres;
  if (rawCentres !== undefined) {
    if (!isObject(rawCentres)) {
      errors.push(`wheelCentres must be an object with FL, FR, RL and RR, got ${fmt(rawCentres)}`);
    } else {
      const parsed: Partial<Record<WheelId, Triple>> = {};
      for (const wheel of WHEEL_IDS) {
        const t = triple(rawCentres[wheel], `wheelCentres.${wheel}`);
        if (t) parsed[wheel] = t;
      }
      const { FL, FR, RL, RR } = parsed;
      if (FL && FR && RL && RR) {
        wheelCentres = { FL, FR, RL, RR };
        if (!(FL[2] < 0 && RL[2] < 0 && FR[2] > 0 && RR[2] > 0)) errors.push('wheelCentres: left wheels (FL, RL) must have z < 0 and right wheels (FR, RR) z > 0 (+Z is the car\'s right)');
        if (!(FL[0] > RL[0] && FR[0] > RR[0])) errors.push('wheelCentres: front wheels must be ahead of the rear wheels (+X is forward)');
        const check = (label: string, actual: number, expected: number, what: string): void => {
          if (!Number.isFinite(expected) || !Number.isFinite(actual)) return;
          const off = Math.abs(actual - expected);
          if (off > 0.25) errors.push(`wheelCentres: ${label} is ${actual.toFixed(3)} m but ${what} says ${expected}`);
          else if (off > 0.02) warnings.push(`wheelCentres: ${label} is ${actual.toFixed(3)} m but ${what} says ${expected} (the wheel positions are used)`);
        };
        check('the front-to-rear distance', (FL[0] + FR[0] - RL[0] - RR[0]) / 2, wheelbaseM, 'wheelbaseM');
        check('the front track', FR[2] - FL[2], trackFrontM, 'trackFrontM');
        check('the rear track', RR[2] - RL[2], trackRearM, 'trackRearM');
        for (const wheel of WHEEL_IDS) check(`the height of ${wheel}`, wheelCentres[wheel][1], tyreRadiusM, 'tyreRadiusM');
        if (Math.abs(FL[0] - FR[0]) > 0.05 || Math.abs(RL[0] - RR[0]) > 0.05) errors.push('wheelCentres: the two wheels of an axle must share the same x');
      }
    }
  }

  // centre of gravity: weightFront is the authority; cgXM must agree with it when given
  const frontX = (wheelCentres.FL[0] + wheelCentres.FR[0]) / 2;
  const rearX = (wheelCentres.RL[0] + wheelCentres.RR[0]) / 2;
  const cgFromSplit = rearX + weightFront * (frontX - rearX);
  let cgXM = cgFromSplit;
  const rawCg = src.cgXM;
  if (rawCg !== undefined && rawCg !== null) {
    if (typeof rawCg !== 'number' || !Number.isFinite(rawCg)) errors.push(`cgXM must be a finite number, got ${fmt(rawCg)}`);
    else if (Number.isFinite(cgFromSplit)) {
      const off = Math.abs(rawCg - cgFromSplit);
      if (off > 0.2) errors.push(`cgXM (${rawCg}) disagrees with weightFront (${weightFront}), which puts the centre of gravity at x = ${cgFromSplit.toFixed(3)}`);
      else if (off > 0.02) warnings.push(`cgXM (${rawCg}) differs from the ${cgFromSplit.toFixed(3)} implied by weightFront (the weight split is used)`);
      else cgXM = rawCg;
    }
  }

  // --- engine consistency ----------------------------------------------------------------------
  if (Number.isFinite(idleRpm) && Number.isFinite(redlineRpm) && idleRpm > 0.4 * redlineRpm) {
    errors.push(`idleRpm (${idleRpm}) is too close to redlineRpm (${redlineRpm})`);
  }
  if (Number.isFinite(powerKw) && Number.isFinite(torqueNm) && Number.isFinite(redlineRpm)) {
    const reachable = (torqueNm * redlineRpm * RPM_TO_RAD) / 1000;
    if (powerKw > reachable * 1.001) {
      errors.push(`powerKw (${powerKw}) cannot be reached: ${torqueNm} Nm at the ${redlineRpm} rpm redline is only ${reachable.toFixed(0)} kW`);
    }
    const floor = (torqueNm * Math.max(idleRpm, 1) * RPM_TO_RAD) / 1000;
    if (Number.isFinite(idleRpm) && powerKw < floor) errors.push(`powerKw (${powerKw}) is less than ${torqueNm} Nm delivers at idle (${floor.toFixed(0)} kW)`);
  }
  if (gearRatios.length > 0 && Number.isFinite(finalDrive) && Number.isFinite(redlineRpm) && Number.isFinite(tyreRadiusM) && Number.isFinite(topSpeedKmh)) {
    const top = gearRatios[gearRatios.length - 1]! * finalDrive;
    const geared = ((redlineRpm * RPM_TO_RAD * tyreRadiusM) / top) * 3.6;
    if (geared < topSpeedKmh * 0.99) {
      errors.push(`topSpeedKmh (${topSpeedKmh}) is beyond the gearing: top gear reaches ${geared.toFixed(0)} km/h at the redline`);
    }
  }

  // --- optional presentation fields ------------------------------------------------------------
  let steeringWheel: CarSpec['steeringWheel'];
  if (src.steeringWheel !== undefined) {
    const raw = src.steeringWheel;
    if (!isObject(raw)) {
      errors.push(`steeringWheel must be an object, got ${fmt(raw)}`);
    } else {
      const axis = triple(raw.axis, 'steeringWheel.axis');
      const pivot = raw.pivot === undefined ? undefined : (triple(raw.pivot, 'steeringWheel.pivot') ?? undefined);
      if (axis) {
        if (Math.hypot(axis[0], axis[1], axis[2]) < 1e-6) errors.push('steeringWheel.axis must not be the zero vector');
        else steeringWheel = { node: typeof raw.node === 'string' ? raw.node : undefined, pivot, axis };
      }
    }
  }
  const cockpitCamera = src.cockpitCamera === undefined ? undefined : (triple(src.cockpitCamera, 'cockpitCamera') ?? undefined);

  const physics = parsePhysics(src.physics, errors, { redlineRpm, torqueNm });

  if (errors.length > 0) return { spec: null, errors, warnings };
  const spec: CarSpec = {
    ...(src as object),
    id,
    name,
    asset,
    lengthM,
    widthM,
    heightM,
    wheelbaseM,
    trackFrontM,
    trackRearM,
    frontOverhangM,
    rearOverhangM,
    groundClearanceM,
    tyreRadiusM,
    wheelCentres,
    massKg,
    cgHeightM,
    weightFront,
    cgXM,
    drivetrain,
    powerKw,
    torqueNm,
    redlineRpm,
    idleRpm,
    gearRatios,
    reverseRatio,
    finalDrive,
    topSpeedKmh,
    steeringWheel,
    cockpitCamera,
    physics,
  };
  return { spec, errors, warnings };
}

function parsePhysics(raw: unknown, errors: string[], engine: { redlineRpm: number; torqueNm: number }): CarSpecPhysics | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) {
    errors.push(`physics must be an object, got ${fmt(raw)}`);
    return undefined;
  }
  const opt = (obj: Json, key: string, min: number, max: number, label: string): number | undefined => {
    const v = obj[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      errors.push(`${label} must be a number in ${min}..${max}, got ${fmt(v)}`);
      return undefined;
    }
    return v;
  };
  const section = (key: string): Json | undefined => {
    const v = raw[key];
    if (v === undefined || v === null) return undefined;
    if (!isObject(v)) {
      errors.push(`physics.${key} must be an object, got ${fmt(v)}`);
      return undefined;
    }
    return v;
  };

  let inertia: CarSpecPhysics['inertia'];
  const rawInertia = section('inertia');
  if (rawInertia) {
    const roll = opt(rawInertia, 'roll', 50, 5000, 'physics.inertia.roll');
    const yaw = opt(rawInertia, 'yaw', 200, 20000, 'physics.inertia.yaw');
    const pitch = opt(rawInertia, 'pitch', 200, 20000, 'physics.inertia.pitch');
    if (roll === undefined || yaw === undefined || pitch === undefined) errors.push('physics.inertia needs roll, yaw and pitch (kg m²)');
    else inertia = { roll, yaw, pitch };
  }

  let torqueCurve: TorqueCurve | undefined;
  const rawCurve = raw.torqueCurve;
  if (rawCurve !== undefined && rawCurve !== null) {
    const points: [number, number][] = [];
    let ok = Array.isArray(rawCurve) && rawCurve.length >= 2;
    if (ok) {
      for (const p of rawCurve as unknown[]) {
        if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'number' || typeof p[1] !== 'number' || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || p[1] < 0) {
          ok = false;
          break;
        }
        if (points.length > 0 && p[0] <= points[points.length - 1]![0]) {
          ok = false;
          break;
        }
        points.push([p[0], p[1]]);
      }
    }
    if (!ok) {
      errors.push('physics.torqueCurve must be at least two [rpm, Nm] pairs in rising rpm order with Nm >= 0');
    } else {
      const peak = Math.max(...points.map((p) => p[1]));
      if (Number.isFinite(engine.torqueNm) && Math.abs(peak - engine.torqueNm) > 0.05 * engine.torqueNm) {
        errors.push(`physics.torqueCurve peaks at ${peak} Nm but torqueNm is ${engine.torqueNm}`);
      }
      if (Number.isFinite(engine.redlineRpm) && points[points.length - 1]![0] < engine.redlineRpm) {
        errors.push(`physics.torqueCurve must reach the redline (${engine.redlineRpm} rpm)`);
      }
      torqueCurve = points;
    }
  }

  let aero: CarSpecPhysics['aero'];
  const rawAero = section('aero');
  if (rawAero) {
    aero = {
      cdA: opt(rawAero, 'cdA', 0.3, 2.5, 'physics.aero.cdA'),
      clA: opt(rawAero, 'clA', -0.5, 6, 'physics.aero.clA'),
      frontShare: opt(rawAero, 'frontShare', 0.2, 0.8, 'physics.aero.frontShare'),
    };
  }

  let suspension: CarSpecPhysics['suspension'];
  const rawSusp = section('suspension');
  if (rawSusp) {
    suspension = {
      frontHz: opt(rawSusp, 'frontHz', 0.8, 5, 'physics.suspension.frontHz'),
      rearHz: opt(rawSusp, 'rearHz', 0.8, 5, 'physics.suspension.rearHz'),
      zetaBump: opt(rawSusp, 'zetaBump', 0.1, 1.2, 'physics.suspension.zetaBump'),
      zetaRebound: opt(rawSusp, 'zetaRebound', 0.1, 1.5, 'physics.suspension.zetaRebound'),
      antiRollFront: opt(rawSusp, 'antiRollFront', 0, 3, 'physics.suspension.antiRollFront'),
      antiRollRear: opt(rawSusp, 'antiRollRear', 0, 3, 'physics.suspension.antiRollRear'),
    };
  }

  return {
    inertia,
    torqueCurve,
    aero,
    suspension,
    tyreGrip: opt(raw, 'tyreGrip', 0.5, 2.2, 'physics.tyreGrip'),
    brakeBias: opt(raw, 'brakeBias', 0.4, 0.85, 'physics.brakeBias'),
    steerLockDeg: opt(raw, 'steerLockDeg', 15, 50, 'physics.steerLockDeg'),
    steeringRatio: opt(raw, 'steeringRatio', 1, 25, 'physics.steeringRatio'),
    awdFrontShare: opt(raw, 'awdFrontShare', 0.1, 0.9, 'physics.awdFrontShare'),
    efficiency: opt(raw, 'efficiency', 0.7, 1, 'physics.efficiency'),
    engineInertia: opt(raw, 'engineInertia', 0.03, 1.5, 'physics.engineInertia'),
    shiftTime: opt(raw, 'shiftTime', 0.02, 1, 'physics.shiftTime'),
  };
}

/**
 * Parses a car spec from a JSON string or an already parsed value.
 * Throws `CarSpecError` listing every problem when the file cannot be used.
 */
export function parseCarSpec(input: unknown, label = 'car spec'): CarSpec {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input) as unknown;
    } catch (error) {
      throw new CarSpecError([`not valid JSON (${error instanceof Error ? error.message : String(error)})`], label);
    }
  }
  const report = validateCarSpec(value);
  if (report.spec === null) throw new CarSpecError(report.errors, label);
  return report.spec;
}

/** What `loadCarSpec` needs of a `fetch` response (lets tests and other loaders stand in). */
export interface CarSpecResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Fetches and parses a spec file (for example `${base}assets/car/coupe/spec.json`). Every failure
 * names the file: a network error, an HTTP error, a reply that is not JSON (a dev server answers
 * a missing file with its page) and a spec with missing or absurd values (`CarSpecError`).
 */
export async function loadCarSpec(url: string, fetcher: (url: string) => Promise<CarSpecResponse> = (u) => fetch(u)): Promise<CarSpec> {
  let response: CarSpecResponse;
  try {
    response = await fetcher(url);
  } catch (error) {
    throw new Error(`car spec: could not fetch ${url} (${reason(error)})`);
  }
  if (!response.ok) throw new Error(`car spec: GET ${url} → ${response.status}`);
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    throw new CarSpecError([`not valid JSON (${reason(error)}); is the file at this address?`], url);
  }
  return parseCarSpec(value, url);
}

// ---------------------------------------------------------------------------------------------
// Built-in spec: the first hero car (public/assets/car/strada-car.glb)
// ---------------------------------------------------------------------------------------------

const HYPERCAR_FINAL_DRIVE = 3.5;
/** overall ratios (gearbox × final drive) of the 7-speed dual-clutch box */
const HYPERCAR_OVERALL = [15.7, 11.1, 8.55, 6.95, 5.85, 5.15, 4.6];

/**
 * The mid-engined hypercar the game was first built around. Used whenever no spec is passed to
 * `createCar`, so the game keeps working until the coupe's files are swapped in.
 */
export const HYPERCAR_SPEC: CarSpec = parseCarSpec(
  {
    id: 'strada-hypercar',
    name: 'Hypercar',
    asset: 'assets/car/strada-car.glb',
    lengthM: 4.7,
    widthM: 2.0,
    heightM: 1.07,
    wheelbaseM: 2.75,
    trackFrontM: 1.7,
    trackRearM: 1.7,
    frontOverhangM: 0.955,
    rearOverhangM: 0.995,
    groundClearanceM: 0.11,
    tyreRadiusM: 0.36,
    wheelCentres: {
      FL: [1.375, 0.36, -0.85],
      FR: [1.375, 0.36, 0.85],
      RL: [-1.375, 0.36, -0.85],
      RR: [-1.375, 0.36, 0.85],
    },
    massKg: 1280,
    cgHeightM: 0.4,
    weightFront: 0.43,
    cgXM: -0.1925,
    drivetrain: 'RWD',
    powerKw: 836,
    torqueNm: 850,
    redlineRpm: 11000,
    idleRpm: 950,
    gearRatios: HYPERCAR_OVERALL.map((r) => r / HYPERCAR_FINAL_DRIVE),
    reverseRatio: 13.5 / HYPERCAR_FINAL_DRIVE,
    finalDrive: HYPERCAR_FINAL_DRIVE,
    // limited for the scenic road, as the first build was
    topSpeedKmh: 220,
    steeringWheel: { node: 'steering_wheel', axis: [-0.9, 0.436, 0] },
    physics: {
      inertia: { roll: 480, yaw: 1950, pitch: 1750 },
      torqueCurve: [
        [0, 480],
        [1000, 520],
        [2000, 620],
        [3000, 700],
        [4000, 760],
        [5000, 800],
        [6000, 830],
        [7000, 850],
        [8000, 850],
        [9000, 830],
        [10000, 790],
        [10500, 760],
        [11000, 700],
        [11300, 0],
      ],
      aero: { cdA: 0.72, clA: 1.6, frontShare: 0.42 },
      tyreGrip: 1.45,
      suspension: { frontHz: 2.0, rearHz: 2.0, zetaBump: 0.34, zetaRebound: 0.6, antiRollFront: 0.5, antiRollRear: 0.25 },
      brakeBias: 0.62,
      steerLockDeg: 25.8,
      steeringRatio: 3.2,
      efficiency: 0.92,
      engineInertia: 0.11,
      shiftTime: 0.09,
    },
  },
  'built-in hypercar spec',
);
