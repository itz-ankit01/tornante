import { describe, expect, it } from 'vitest';
import { CAR, DRIVETRAIN } from '../../src/car/config';
import { RPM_TO_RAD, peakPower, peakTorque, synthesiseTorqueCurve, torqueAt } from '../../src/car/engine';
import { deriveSetup, dragLimitedSpeed, speedInGear } from '../../src/car/setup';
import { CarSpecError, HYPERCAR_SPEC, WHEEL_IDS, loadCarSpec, parseCarSpec, validateCarSpec } from '../../src/car/spec';
import { GRAVITY } from '../../src/car/tuning';
import { COUPE_SPEC_PATH, readCoupeSpec, readPublicText } from '../../dev/car/node';


const coupeJson = (): Record<string, unknown> => JSON.parse(readPublicText(COUPE_SPEC_PATH)) as Record<string, unknown>;
const without = (key: string): Record<string, unknown> => {
  const copy = coupeJson();
  delete copy[key];
  return copy;
};
const errorsOf = (value: unknown): string => validateCarSpec(value).errors.join('\n');

describe('car spec parser', () => {
  it('accepts the coupe file the car modeller wrote', () => {
    const report = validateCarSpec(coupeJson());
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    const spec = readCoupeSpec();
    expect(spec.id).toBeTruthy();
    expect(spec.drivetrain).toBe('RWD');
    expect(spec.gearRatios).toHaveLength(8);
    expect(spec.massKg).toBeGreaterThan(1500);
    expect(spec.massKg).toBeLessThan(1950);
    // fields the simulation does not read are kept as they are
    expect((spec as unknown as { nodes?: unknown }).nodes).toBeDefined();
  });

  it('accepts a JSON string as well as a parsed value', () => {
    expect(parseCarSpec(readPublicText(COUPE_SPEC_PATH)).id).toBe(readCoupeSpec().id);
    expect(() => parseCarSpec('{ not json')).toThrow(/not valid JSON/);
  });

  it('names every missing required field', () => {
    for (const key of ['massKg', 'wheelbaseM', 'trackFrontM', 'trackRearM', 'tyreRadiusM', 'cgHeightM', 'weightFront', 'powerKw', 'torqueNm', 'redlineRpm', 'idleRpm', 'gearRatios', 'finalDrive', 'topSpeedKmh', 'drivetrain', 'id', 'lengthM', 'widthM', 'heightM']) {
      const text = errorsOf(without(key));
      expect(text, key).toContain(key);
    }
    // and reports all of them in one pass
    const broken = coupeJson();
    delete broken.massKg;
    delete broken.powerKw;
    broken.tyreRadiusM = 'big';
    const report = validateCarSpec(broken);
    expect(report.spec).toBeNull();
    expect(report.errors.length).toBeGreaterThanOrEqual(3);
    expect(() => parseCarSpec(broken, 'coupe/spec.json')).toThrow(CarSpecError);
    expect(() => parseCarSpec(broken, 'coupe/spec.json')).toThrow(/coupe\/spec\.json is not usable/);
  });

  it('rejects absurd values with the offending number and the plausible range', () => {
    const cases: [string, unknown, RegExp][] = [
      ['massKg', 17, /massKg = 17 kg is outside the plausible range 400\.\.4000/],
      ['massKg', 17250, /massKg/],
      ['tyreRadiusM', 3.4, /tyreRadiusM/],
      ['wheelbaseM', 28.6, /wheelbaseM/],
      ['cgHeightM', -0.48, /cgHeightM/],
      ['weightFront', 52, /weightFront/],
      ['powerKw', 375000, /powerKw/],
      ['redlineRpm', 72, /redlineRpm/],
      ['idleRpm', 0, /idleRpm/],
      ['finalDrive', 0, /finalDrive/],
      ['topSpeedKmh', 2900, /topSpeedKmh/],
      ['massKg', Number.NaN, /massKg must be a finite number/],
      ['massKg', '1725', /massKg must be a finite number/],
      ['drivetrain', 'tracked', /drivetrain must be "RWD", "FWD" or "AWD"/],
      ['gearRatios', [], /gearRatios must be a non-empty array/],
      ['gearRatios', [3, 2, 2.5, 1], /must fall from first gear to top gear/],
      ['gearRatios', [5, 3, 'two'], /gearRatios\[2\] must be a finite number/],
      ['gearRatios', [50, 3, 2], /gearRatios\[0\] = 50 is outside/],
    ];
    for (const [key, value, pattern] of cases) {
      const bad = coupeJson();
      bad[key] = value;
      expect(errorsOf(bad), `${key} = ${String(value)}`).toMatch(pattern);
    }
    expect(errorsOf(null)).toMatch(/expected an object, got null/);
    expect(errorsOf([])).toMatch(/expected an object, got an array/);
    expect(errorsOf(42)).toMatch(/expected an object, got number/);
  });

  it('catches numbers that contradict each other', () => {
    const power = coupeJson();
    power.powerKw = 900; // 650 Nm cannot make 900 kW below 7200 rpm
    expect(errorsOf(power)).toMatch(/powerKw \(900\) cannot be reached/);

    const top = coupeJson();
    top.topSpeedKmh = 470; // beyond top gear at the redline
    expect(errorsOf(top)).toMatch(/topSpeedKmh \(470\) is beyond the gearing/);

    const idle = coupeJson();
    idle.idleRpm = 1990;
    idle.redlineRpm = 3100;
    expect(errorsOf(idle)).toMatch(/idleRpm .* too close to redlineRpm/);

    const tall = coupeJson();
    tall.cgHeightM = 1.05;
    tall.heightM = 1.0;
    expect(errorsOf(tall)).toMatch(/cgHeightM .* below the roof/);

    const wheels = coupeJson();
    wheels.wheelCentres = { FL: [1.43, 0.34, 0.81], FR: [1.43, 0.34, -0.81], RL: [-1.43, 0.34, -0.8], RR: [-1.43, 0.34, 0.8] };
    expect(errorsOf(wheels)).toMatch(/left wheels \(FL, RL\) must have z < 0/);

    const shortBase = coupeJson();
    shortBase.wheelCentres = { FL: [0.9, 0.34, -0.81], FR: [0.9, 0.34, 0.81], RL: [-0.9, 0.34, -0.8], RR: [-0.9, 0.34, 0.8] };
    expect(errorsOf(shortBase)).toMatch(/front-to-rear distance is 1\.800 m but wheelbaseM says/);

    const cg = coupeJson();
    cg.cgXM = 0.9;
    expect(errorsOf(cg)).toMatch(/cgXM \(0\.9\) disagrees with weightFront/);

    const triple = coupeJson();
    triple.wheelCentres = { FL: [1.43, 0.34], FR: [1.43, 0.34, 0.81], RL: [-1.43, 0.34, -0.8], RR: [-1.43, 0.34, 0.8] };
    expect(errorsOf(triple)).toMatch(/wheelCentres\.FL must be \[x, y, z\]/);
  });

  it('warns (without failing) about small inconsistencies and uses the wheel positions', () => {
    const json = coupeJson();
    json.wheelbaseM = (json.wheelbaseM as number) + 0.05;
    const report = validateCarSpec(json);
    expect(report.errors).toEqual([]);
    expect(report.warnings.join('\n')).toMatch(/front-to-rear distance/);
    const setup = deriveSetup(report.spec!);
    const c = readCoupeSpec().wheelCentres;
    expect(setup.wheelbase).toBeCloseTo(c.FL[0] - c.RL[0], 9);
  });

  it('fills what a spec may leave out', () => {
    const minimal = without('wheelCentres');
    delete minimal.frontOverhangM;
    delete minimal.rearOverhangM;
    delete minimal.groundClearanceM;
    delete minimal.reverseRatio;
    delete minimal.cgXM;
    delete minimal.name;
    const report = validateCarSpec(minimal);
    expect(report.errors).toEqual([]);
    const spec = report.spec!;
    expect(spec.name).toBe(spec.id);
    expect(spec.wheelCentres.FL).toEqual([spec.wheelbaseM / 2, spec.tyreRadiusM, -spec.trackFrontM / 2]);
    expect(spec.wheelCentres.RR).toEqual([-spec.wheelbaseM / 2, spec.tyreRadiusM, spec.trackRearM / 2]);
    expect(spec.frontOverhangM + spec.rearOverhangM + spec.wheelbaseM).toBeCloseTo(spec.lengthM, 9);
    expect(spec.reverseRatio).toBeGreaterThan(2);
    expect(spec.cgXM).toBeCloseTo((spec.weightFront - 0.5) * spec.wheelbaseM, 9);
  });

  it('validates the optional physics hints', () => {
    const json = coupeJson();
    json.physics = { tyreGrip: 9, aero: { cdA: -1 }, inertia: { roll: 500 }, torqueCurve: [[1000, 300], [900, 400]], suspension: { frontHz: 40 } };
    const text = errorsOf(json);
    expect(text).toMatch(/physics\.tyreGrip must be a number in 0\.5\.\.2\.2/);
    expect(text).toMatch(/physics\.aero\.cdA/);
    expect(text).toMatch(/physics\.inertia needs roll, yaw and pitch/);
    expect(text).toMatch(/physics\.torqueCurve must be at least two \[rpm, Nm\] pairs in rising rpm order/);
    expect(text).toMatch(/physics\.suspension\.frontHz/);

    const curve = coupeJson();
    curve.physics = { torqueCurve: [[800, 300], [3000, 500], [7200, 400]] };
    expect(errorsOf(curve)).toMatch(/torqueCurve peaks at 500 Nm but torqueNm is 650/);
  });

  it('loads a spec over fetch and reports HTTP failures', async () => {
    const ok = await loadCarSpec('/assets/car/coupe/spec.json', async () => ({ ok: true, status: 200, json: async () => coupeJson() }));
    expect(ok.id).toBe(readCoupeSpec().id);
    await expect(loadCarSpec('/missing.json', async () => ({ ok: false, status: 404, json: async () => ({}) }))).rejects.toThrow(/→ 404/);
    await expect(loadCarSpec('/bad.json', async () => ({ ok: true, status: 200, json: async () => ({ id: 'x' }) }))).rejects.toThrow(/\/bad\.json is not usable/);
    // a server that answers a missing file with a page (a dev server's fallback) is named as such
    const page = async (): Promise<unknown> => {
      throw new SyntaxError("Unexpected token '<'");
    };
    const failure = loadCarSpec('/assets/car/nowhere/spec.json', async () => ({ ok: true, status: 200, json: page }));
    await expect(failure).rejects.toBeInstanceOf(CarSpecError);
    await expect(failure).rejects.toThrow(/nowhere\/spec\.json is not usable:\n {2}- not valid JSON/);
    // and a network failure says which file it was fetching
    const offline = loadCarSpec('/assets/car/coupe/spec.json', async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(offline).rejects.toThrow(/car spec: could not fetch \/assets\/car\/coupe\/spec\.json \(Failed to fetch\)/);
  });
});

describe('torque curve', () => {
  it('interpolates, is flat below the first point and zero past the last', () => {
    const curve = HYPERCAR_SPEC.physics!.torqueCurve!;
    expect(torqueAt(curve, 7500)).toBeCloseTo(850, 6);
    expect(torqueAt(curve, 500)).toBeGreaterThan(480);
    expect(torqueAt(curve, -50)).toBe(480);
    expect(torqueAt(curve, 20000)).toBe(0);
    expect(torqueAt([], 3000)).toBe(0);
  });

  it('synthesises a boosted engine: a torque plateau, then constant power to the redline', () => {
    const spec = readCoupeSpec();
    const curve = synthesiseTorqueCurve(spec);
    const torque = peakTorque(curve, spec.redlineRpm);
    const power = peakPower(curve, spec.redlineRpm);
    expect(torque.value).toBeCloseTo(spec.torqueNm, 3);
    expect(power.value / spec.powerKw).toBeGreaterThan(0.985);
    expect(power.value / spec.powerKw).toBeLessThan(1.005);
    // rising rpm order, nothing negative, and the over-rev tail reaches zero
    for (let i = 1; i < curve.length; i++) {
      expect(curve[i]![0]).toBeGreaterThan(curve[i - 1]![0]);
      expect(curve[i]![1]).toBeGreaterThanOrEqual(0);
    }
    expect(curve[curve.length - 1]![1]).toBe(0);
    expect(curve[curve.length - 1]![0]).toBeGreaterThan(spec.redlineRpm);
    // the plateau: peak torque is held across the mid range, and idle torque is well below it
    const flatRpm = (spec.powerKw * 1000) / spec.torqueNm / RPM_TO_RAD;
    expect(torqueAt(curve, 0.6 * flatRpm)).toBeCloseTo(spec.torqueNm, 3);
    expect(torqueAt(curve, 0.95 * flatRpm)).toBeCloseTo(spec.torqueNm, 3);
    expect(torqueAt(curve, spec.idleRpm)).toBeLessThan(0.6 * spec.torqueNm);
    expect(torqueAt(curve, spec.idleRpm)).toBeGreaterThan(0.25 * spec.torqueNm);
    // power is held from the end of the plateau to the redline
    const kw = (rpm: number): number => (torqueAt(curve, rpm) * rpm * RPM_TO_RAD) / 1000;
    expect(kw(spec.redlineRpm) / spec.powerKw).toBeGreaterThan(0.97);
  });

  it('synthesises a naturally aspirated engine: power peaks just before the redline', () => {
    const na = { torqueNm: 420, powerKw: 330, idleRpm: 900, redlineRpm: 8400 };
    const curve = synthesiseTorqueCurve(na);
    const torque = peakTorque(curve, na.redlineRpm);
    const power = peakPower(curve, na.redlineRpm);
    expect(torque.value).toBeCloseTo(na.torqueNm, 3);
    expect(torque.rpm).toBeLessThan(power.rpm);
    expect(power.value / na.powerKw).toBeGreaterThan(0.985);
    expect(power.value / na.powerKw).toBeLessThan(1.005);
    expect(power.rpm).toBeGreaterThan(0.9 * na.redlineRpm);
    expect(power.rpm).toBeLessThanOrEqual(na.redlineRpm);
  });
});

describe.each([
  ['coupe', readCoupeSpec()],
  ['built-in hypercar', HYPERCAR_SPEC],
])('set-up derived from the %s spec', (_name, spec) => {
  const setup = deriveSetup(spec);

  it('takes mass, centre of gravity and weight split from the spec', () => {
    expect(setup.mass).toBe(spec.massKg);
    expect(setup.com.y).toBe(spec.cgHeightM);
    expect(setup.com.z).toBe(0);
    expect(setup.front.weightShare).toBeCloseTo(spec.weightFront, 12);
    expect(setup.rear.weightShare).toBeCloseTo(1 - spec.weightFront, 12);
    // the centre of mass sits where the weight split puts it between the axles
    const moment = setup.front.weightShare * (setup.front.x - setup.com.x) + setup.rear.weightShare * (setup.rear.x - setup.com.x);
    expect(moment).toBeCloseTo(0, 9);
    const load = setup.wheels.reduce((sum, w) => sum + w.staticLoad, 0);
    expect(load).toBeCloseTo(spec.massKg * GRAVITY, 6);
  });

  it('takes wheel positions, wheelbase, tracks and tyre radius from the spec', () => {
    WHEEL_IDS.forEach((id, i) => {
      const w = setup.wheels[i]!;
      const c = spec.wheelCentres[id];
      expect(w.id).toBe(id);
      expect([w.centre.x, w.centre.y, w.centre.z]).toEqual([c[0], c[1], c[2]]);
      expect(w.radius).toBe(spec.tyreRadiusM);
      expect(w.side).toBe(c[2] < 0 ? -1 : 1);
      expect(w.front).toBe(i < 2);
      // the suspension hard point sits straight above the wheel centre, and at rest the spring's
      // static deflection puts the wheel centre exactly where the model has it
      expect(w.connection.x).toBe(c[0]);
      expect(w.connection.z).toBe(c[2]);
      expect(w.connection.y - (w.axle.restLength - w.axle.staticDeflection)).toBeCloseTo(c[1], 12);
      expect(w.axle.maxTravel).toBeGreaterThan(w.axle.staticDeflection);
      expect(w.axle.restLength).toBeGreaterThan(w.axle.maxTravel);
    });
    expect(setup.wheelbase).toBeCloseTo(spec.wheelCentres.FL[0] - spec.wheelCentres.RL[0], 12);
    expect(setup.front.track).toBeCloseTo(spec.wheelCentres.FR[2] - spec.wheelCentres.FL[2], 12);
    expect(setup.rear.track).toBeCloseTo(spec.wheelCentres.RR[2] - spec.wheelCentres.RL[2], 12);
    expect(setup.tyreRadius).toBe(spec.tyreRadiusM);
  });

  it('gives each corner its ride frequency ((pi f)^2 for an even split)', () => {
    for (const w of setup.wheels) {
      const omega = Math.sqrt((2 * w.stiffness) / w.axle.weightShare);
      expect(omega / (2 * Math.PI)).toBeCloseTo(w.axle.frequencyHz, 9);
      // the same spring as a wheel rate: corner mass × omega²
      expect(w.axle.springRate).toBeCloseTo(((spec.massKg * w.axle.weightShare) / 2) * omega * omega, 6);
      expect(w.axle.staticDeflection).toBeCloseTo(GRAVITY / (omega * omega), 12);
    }
    const f = 2.0;
    const omega = 2 * Math.PI * f;
    expect((omega * omega * 0.5) / 2).toBeCloseTo((Math.PI * f) ** 2, 9);
  });

  it('takes the engine, gears, final drive, driven wheels and top speed from the spec', () => {
    expect(setup.engine.idleRpm).toBe(spec.idleRpm);
    expect(setup.engine.redlineRpm).toBe(spec.redlineRpm);
    expect(setup.engine.peakTorque).toBeCloseTo(spec.torqueNm, 1);
    expect(setup.engine.peakPowerKw / spec.powerKw).toBeGreaterThan(0.98);
    expect(setup.engine.peakPowerKw / spec.powerKw).toBeLessThan(1.01);
    expect(setup.gearbox.ratios).toHaveLength(spec.gearRatios.length);
    spec.gearRatios.forEach((g, i) => expect(setup.gearbox.ratios[i]).toBeCloseTo(g * spec.finalDrive, 12));
    expect(setup.gearbox.reverseRatio).toBeCloseTo(spec.reverseRatio * spec.finalDrive, 12);
    expect(setup.topSpeed).toBeCloseTo(spec.topSpeedKmh / 3.6, 12);
    // rear-wheel drive: only the rear axle is driven, and it carries the handbrake
    expect(setup.front.driven).toBe(false);
    expect(setup.rear.driven).toBe(true);
    expect(setup.front.driveShare + setup.rear.driveShare).toBeCloseTo(1, 12);
    expect(setup.wheels[0].handbrakeTorque).toBe(0);
    expect(setup.wheels[2].handbrakeTorque).toBeGreaterThan(0);
    // the top speed is within reach of the gearing and of the power
    const top = setup.gearbox.ratios.length;
    expect(speedInGear(setup, top, spec.redlineRpm)).toBeGreaterThan(setup.topSpeed);
    expect(dragLimitedSpeed(setup.engine.peakPowerKw * 1000 * setup.gearbox.efficiency, setup.aero.cdA, setup.mass)).toBeGreaterThan(setup.topSpeed);
  });

  it('derives plausible inertia, brakes and a collision body from the dimensions', () => {
    const { inertia } = setup;
    expect(inertia.y).toBeGreaterThan(inertia.x); // yaw > roll
    expect(inertia.y).toBeGreaterThan(0.4 * spec.massKg);
    expect(inertia.y).toBeLessThan(2.6 * spec.massKg);
    expect(inertia.x).toBeGreaterThan(0.15 * spec.massKg);
    expect(inertia.x).toBeLessThan(0.6 * spec.massKg);
    // more brake on the front axle, and enough in total to out-brake the tyres
    expect(setup.front.brakeShare).toBeGreaterThan(0.55);
    expect(setup.front.brakeShare + setup.rear.brakeShare).toBeCloseTo(1, 12);
    const brakeForce = setup.wheels.reduce((sum, w) => sum + w.brakeTorque, 0) / setup.tyreRadius;
    expect(brakeForce / (spec.massKg * GRAVITY)).toBeGreaterThan(1.2);
    // the body: as long and as wide as the car, clear of the ground, under the roof
    const C = setup.collider;
    expect(C.parts.length).toBeGreaterThanOrEqual(1);
    const nose = setup.front.x + spec.frontOverhangM;
    const tail = setup.rear.x - spec.rearOverhangM;
    // the surface of a piece is its core grown by its rounding and its skin
    const grown = C.parts.map((part) => ({ part, grow: part.radius + part.skin }));
    const reach = (pick: (p: readonly [number, number]) => number, sign: 1 | -1): number =>
      Math.max(...grown.map(({ part, grow }) => Math.max(...part.outline.map((p) => sign * pick(p))) + grow));
    expect(reach((p) => p[0], 1)).toBeCloseTo(nose, 6);
    expect(-reach((p) => p[0], -1)).toBeCloseTo(tail, 6);
    expect(reach((p) => p[1], 1)).toBeCloseTo(spec.widthM / 2, 6);
    expect(reach((p) => p[1], -1)).toBeCloseTo(spec.widthM / 2, 6);
    const floor = Math.min(...grown.map(({ part, grow }) => part.bottom - grow));
    const waist = Math.max(...grown.map(({ part, grow }) => part.top + grow));
    // kerbs and swales pass under it: the floor is above the true ground clearance, below the hubs
    expect(floor).toBeGreaterThan(spec.groundClearanceM + 0.03);
    expect(floor).toBeLessThan(spec.tyreRadiusM);
    expect(waist).toBeGreaterThan(floor + 0.3);
    expect(waist).toBeLessThan(spec.heightM - 0.2);
    for (const { part, grow } of grown) {
      expect(part.top).toBeGreaterThan(part.bottom);
      expect(part.outline.length).toBeGreaterThanOrEqual(8);
      // The flanks come straight down to the floor and the lower edge is rounded by no more than
      // 3 cm: a well-rounded or chamfered lower edge works as a ramp onto a stone or a log at bumper
      // height and throws the car into the air (the drivetrain review's finding), while a little
      // rounding keeps the contact well defined when a flank lies flush along a wall.
      expect(part.radius).toBeGreaterThan(0.005);
      expect(part.radius).toBeLessThanOrEqual(0.03);
      expect(part.floor).toBeUndefined();
      expect(part.skin).toBeGreaterThanOrEqual(0);
      expect(part.skin).toBeLessThanOrEqual(0.02);
      // mirror-symmetric about the centre line, and convex (every turn the same way)
      for (const [x, z] of part.outline) expect(part.outline.some((p) => Math.abs(p[0] - x) < 1e-9 && Math.abs(p[1] + z) < 1e-9)).toBe(true);
      const n = part.outline.length;
      const turns = part.outline.map((p, i) => {
        const q = part.outline[(i + 1) % n]!;
        const r = part.outline[(i + 2) % n]!;
        return (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
      });
      expect(Math.min(...turns) * Math.max(...turns)).toBeGreaterThanOrEqual(-1e-9);
      // Corners rounded generously in plan: at the very nose and tail the body is well inside its
      // full width, so a post or a wall's corner met off-centre turns the car aside instead of
      // stopping it dead. Between the corners the flanks run straight at the car's full width.
      const coreHalf = spec.widthM / 2 - grow;
      const coreNose = nose - grow;
      const coreTail = tail + grow;
      const atNose = Math.max(...part.outline.filter((p) => p[0] > coreNose - 0.01).map((p) => Math.abs(p[1])));
      const atTail = Math.max(...part.outline.filter((p) => p[0] < coreTail + 0.01).map((p) => Math.abs(p[1])));
      expect(atNose).toBeLessThan(coreHalf - 0.4);
      expect(atTail).toBeLessThan(coreHalf - 0.4);
      const flank = part.outline.filter((p) => Math.abs(Math.abs(p[1]) - coreHalf) < 1e-6);
      const flankLength = Math.max(...flank.map((p) => p[0])) - Math.min(...flank.map((p) => p[0]));
      expect(flankLength).toBeGreaterThan(0.5 * (nose - tail));
      // the corner is a smooth arc: no step between neighbouring points is longer than 0.2 m
      const n2 = part.outline.length;
      for (let i = 0; i < n2; i++) {
        const p = part.outline[i]!;
        const q = part.outline[(i + 1) % n2]!;
        if (Math.abs(Math.abs(p[1]) - coreHalf) < 1e-6 && Math.abs(Math.abs(q[1]) - coreHalf) < 1e-6) continue; // the flank itself
        if (Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(Math.abs(p[0]) - Math.max(Math.abs(coreNose), Math.abs(coreTail))) < 2) {
          // the flat of the nose or tail
          if (Math.abs(p[0] - coreNose) < 1e-6 || Math.abs(p[0] - coreTail) < 1e-6) continue;
        }
        expect(Math.hypot(q[0] - p[0], q[1] - p[1])).toBeLessThan(0.2);
      }
    }
    expect(C.friction).toBeGreaterThan(0);
    expect(C.friction).toBeLessThanOrEqual(0.5);
    expect(C.restitution).toBeGreaterThanOrEqual(0);
    expect(C.restitution).toBeLessThan(0.2);
    expect(C.cabin.center.y + C.cabin.halfExtents.y + C.cabin.radius).toBeLessThanOrEqual(spec.heightM);
    expect(C.cabin.center.y + C.cabin.halfExtents.y + C.cabin.radius).toBeGreaterThan(spec.heightM - 0.1);
    // the cabin stands inside the body's outline
    expect(C.cabin.halfExtents.z + C.cabin.radius).toBeLessThan(spec.widthM / 2);
  });
});

describe('legacy views of the built-in car', () => {
  it('match its spec', () => {
    expect(CAR.mass).toBe(HYPERCAR_SPEC.massKg);
    expect(CAR.wheelbase).toBeCloseTo(HYPERCAR_SPEC.wheelbaseM, 12);
    expect(CAR.track).toBeCloseTo(HYPERCAR_SPEC.trackFrontM, 12);
    expect(CAR.wheelRadius).toBe(HYPERCAR_SPEC.tyreRadiusM);
    expect(CAR.front.x).toBeCloseTo(HYPERCAR_SPEC.wheelCentres.FL[0], 12);
    expect(CAR.rear.x).toBeCloseTo(HYPERCAR_SPEC.wheelCentres.RL[0], 12);
    expect(DRIVETRAIN.ratios).toEqual([15.7, 11.1, 8.55, 6.95, 5.85, 5.15, 4.6].map((r) => expect.closeTo(r, 9)));
    expect(DRIVETRAIN.maxSpeed).toBeCloseTo(220 / 3.6, 12);
    expect(DRIVETRAIN.redlineRpm).toBe(11000);
  });
});
