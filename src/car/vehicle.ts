/**
 * The car's simulation on top of Rapier (see docs/designs/strada-wedge-build-spec.md, Vehicle).
 *
 * Rapier supplies the rigid body, the chassis collider and the suspension (its ray-cast vehicle
 * controller, with its own tyre friction switched off). Everything else is computed here, in the
 * chassis frame, from the car's spec:
 *
 *   per fixed step:  suspension (Rapier)  →  steering  →  aero  →  anti-roll bars and bump stops
 *                    →  assists (anti-lock, traction, stability)  →  engine and gearbox
 *                    →  tyres (combined slip, per-wheel spin)  →  write the chassis velocity
 *
 * All forces are applied as impulses before the caller steps the world, which keeps the step
 * order of CarHandle ("apply controls, then the caller steps") and lets impacts be measured as
 * the velocity change the world step adds beyond gravity.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { Controls, PhysicsContext, Quat, RoadPath, Vec3, VehicleState, WheelState } from '../app/types';
import { AntiLock, StabilityControl, TractionControl, gripAcceleration } from './assists';
import { Drivetrain } from './drivetrain';
import { type ContactSample, ImpactDetector, type ImpactEvent, type ImpactTuning, IMPACT_TUNING } from './impact';
import { linkVehicle, unlinkVehicle } from './link';
import { add, axisAngle, clamp, cross, lerp, lerpVec, quatFromForwardUp, quatMul, rotate, rotateInv, scale, slerp, smoothstep, wrapTau } from './math';
import { DEFAULT_DRIVE_MODE, DRIVE_MODES, type DriveMode, type DriveModeId, type DriveModeName, nextDriveMode, type SteeringTuning } from './modes';
import { type AxleSetup, type CarSetup, type ColliderSetup, deriveSetup } from './setup';
import { type CarSpec, HYPERCAR_SPEC } from './spec';
import type { SteeringSettings } from '../input';
import { SteeringController, ackermann, carSteeringSettings } from './steering';
import { ASSISTS, CHASSIS_CONTACT, CHASSIS_DEFAULTS, type ChassisContactTuning, EDGE_BLEND, GRAVITY, ROAD_WEATHER, rollingAt, SURFACES, type SurfaceId, TYRE } from './tuning';
import { type TyreInput, createTyreOutput, loadSensitivity, tyreForce } from './tyre';

export type { ImpactEvent } from './impact';

export interface VehicleTelemetry {
  /** -1 reverse, 1..n forward */
  gear: number;
  gearCount: number;
  rpm: number;
  idleRpm: number;
  redlineRpm: number;
  /** revs as a fraction of the rev limit, 0..1 (the HUD's `rpm01`) */
  rpmLimit01: number;
  /** revs from idle (0) to the redline (1) (the sound engine's `rpm01`) */
  rpmBand01: number;
  /** pedal position in the direction of travel, 0..1 */
  throttle: number;
  /** service-brake pedal, 0..1 */
  brake: number;
  /** engine torque being delivered as a share of what is available at these revs, 0..1 */
  engineLoad: number;
  /** the rev limiter is cutting fuel */
  limiter: boolean;
  shifting: boolean;
  /** the gearbox is holding a manually requested gear */
  manualShift: boolean;
  driveMode: DriveModeName;
  driveModeId: DriveModeId;
  /** anti-lock, traction control and stability control are intervening (held briefly, for lamps) */
  abs: boolean;
  tc: boolean;
  esc: boolean;
  /** true on the steps the anti-lock is dumping pressure (the pulse itself) */
  absPulse: boolean;
  /** signed speed along the car's forward axis */
  speedMps: number;
  speedKmh: number;
  /** rate-limited normalised steering, -1..1 (positive = left) */
  steer: number;
  /** average road-wheel angle, rad */
  steerAngle: number;
  /** road-wheel angle that full steering asks for at this speed, rad */
  steerLock: number;
  /** counter-steer the assist is adding, rad */
  steerAssist: number;
  brakeLight: number;
  reversing: boolean;
  /** held at rest by the auto-hold */
  hold: boolean;
  wheelsInContact: number;
  onGround: boolean;
  /** per wheel (FL, FR, RL, RR): normalised slip (below 1 gripping, 1 at the peak, above sliding) */
  wheelSlip: [number, number, number, number];
  /** per wheel: slip ratio (positive = spinning faster than the road) and slip angle, rad */
  wheelSlipRatio: [number, number, number, number];
  wheelSlipAngle: [number, number, number, number];
  /** per wheel: what it is rolling on */
  wheelSurface: [SurfaceId, SurfaceId, SurfaceId, SurfaceId];
  /** per wheel: load, N, and angular speed, rad/s */
  wheelLoad: [number, number, number, number];
  wheelSpeed: [number, number, number, number];
  /** tyre slip for sound: 0 gripping .. 1 sliding freely (the worst wheel) */
  slip01: number;
  /** surface under most of the car */
  surface: SurfaceId;
  /** rad/s, positive = turning left */
  yawRate: number;
  /** m/s², smoothed: forward and to the left are positive */
  longitudinalAccel: number;
  lateralAccel: number;
}

export interface VehicleOptions {
  /** the car to simulate (default: the built-in hypercar) */
  readonly spec?: CarSpec;
  readonly mode?: DriveModeId;
  readonly impact?: Partial<ImpactTuning>;
  /** a collision body to use instead of the one derived from the spec (experiments and tests) */
  readonly collider?: ColliderSetup;
  /** limits on what a chassis contact may do to the car (default: CHASSIS_CONTACT) */
  readonly contactGuard?: ChassisContactTuning;
  /** steering tunings to use instead of the drive modes' own, per mode (experiments and tests) */
  readonly steeringTuning?: Partial<Record<DriveModeId, Partial<SteeringTuning>>>;
}

export interface Vehicle {
  readonly body: RAPIER.RigidBody;
  readonly controller: RAPIER.DynamicRayCastVehicleController;
  readonly setup: CarSetup;
  step(controls: Controls, dt: number): void;
  /** authoritative state after the most recent physics step */
  state(): VehicleState;
  /** pose interpolated between the previous and current physics states (for rendering) */
  interpolatedState(alpha: number): VehicleState;
  resetTo(distance: number): void;
  telemetry(): Readonly<VehicleTelemetry>;
  /** manual gear requests; false when refused (top or first gear, or it would over-rev or stall) */
  shiftUp(): boolean;
  shiftDown(): boolean;
  readonly driveMode: DriveMode;
  setDriveMode(id: DriveModeId): DriveMode;
  cycleDriveMode(): DriveMode;
  /** the player's steering settings in use */
  readonly steering: SteeringSettings;
  /**
   * The player's steering settings (the shape the pause menu sends; see src/input/steering.ts):
   * sensitivity scales how far full lock goes at speed, assist switches the counter-steer help on.
   * Partial or out-of-range objects are normalised; kept across resets and drive-mode changes.
   */
  setSteering(settings: Partial<SteeringSettings>): SteeringSettings;
  /** subscribe to chassis impacts; returns an unsubscribe function */
  onImpact(cb: (event: ImpactEvent) => void): () => void;
  /** checks for an impact after the latest world step (the next `step` does this anyway) */
  pollImpacts(): void;
  dispose(): void;
}

/** Spawn pose on the right-hand lane centre (lane = half the paved half-width). */
export function lanePose(road: RoadPath, distance: number, lateral?: number): { position: Vec3; quaternion: Quat } {
  const s = road.sample(distance);
  const offset = lateral ?? s.halfWidth / 2;
  const right = cross(s.tangent, s.up);
  const rl = Math.hypot(right.x, right.y, right.z) || 1;
  const r = { x: right.x / rl, y: right.y / rl, z: right.z / rl };
  const up = cross(r, s.tangent);
  return {
    position: add(add(s.position, scale(r, offset)), scale(up, 0.02)),
    quaternion: quatFromForwardUp(s.tangent, up),
  };
}

interface Snapshot {
  position: Vec3;
  quaternion: Quat;
  linvel: Vec3;
  susp: number[];
  steer: number[];
  rot: number[];
  contact: boolean[];
}

const X: Vec3 = { x: 1, y: 0, z: 0 };
const Y: Vec3 = { x: 0, y: 1, z: 0 };
const Z: Vec3 = { x: 0, y: 0, z: 1 };

/** Mutable per-wheel working data (chassis frame, relative to the centre of mass). */
interface WheelWork {
  contact: boolean;
  load: number;
  /** unit heading and right vectors in the contact plane */
  fx: number; fy: number; fz: number;
  sx: number; sy: number; sz: number;
  /** r × f and r × s (r = contact point relative to the centre of mass) */
  rfx: number; rfy: number; rfz: number;
  rsx: number; rsy: number; rsz: number;
  /** how much a unit impulse along f or s changes the contact's speed along f or s, 1/kg */
  invMassX: number;
  invMassY: number;
  invMassXY: number;
  /** gravity pre-compensation along the heading and to the right, m/s */
  biasX: number;
  biasY: number;
  /** surface under the wheel: 0 asphalt .. 1 leaf litter */
  mix: number;
  muX: number; muY: number;
  peakRatio: number; peakTan: number;
  slide: number; rolling: number;
  /** torques for this step */
  drive: number;
  brake: number;
  inertia: number;
  /** results */
  jx: number; jy: number;
  forceX: number; forceY: number;
  omegaNext: number;
  locked: boolean;
}

function wheelWork(): WheelWork {
  return {
    contact: false, load: 0,
    fx: 1, fy: 0, fz: 0, sx: 0, sy: 0, sz: 1,
    rfx: 0, rfy: 0, rfz: 0, rsx: 0, rsy: 0, rsz: 0,
    invMassX: 0, invMassY: 0, invMassXY: 0, biasX: 0, biasY: 0,
    mix: 0, muX: 1, muY: 1, peakRatio: TYRE.peakSlipRatio, peakTan: Math.tan(TYRE.peakSlipAngle),
    slide: SURFACES.asphalt.slideRatio, rolling: SURFACES.asphalt.rolling,
    drive: 0, brake: 0, inertia: 1,
    jx: 0, jy: 0, forceX: 0, forceY: 0, omegaNext: 0, locked: false,
  };
}

/** Wheel rays only see the ground: trunks, posts and other small solids are left to the chassis. */
function isGroundShape(R: PhysicsContext['RAPIER'], type: number): boolean {
  const S = R.ShapeType;
  return !(
    type === S.Ball || type === S.Capsule || type === S.Cylinder || type === S.Cone || type === S.Segment ||
    type === S.RoundCylinder || type === S.RoundCone || type === S.ConvexPolyhedron || type === S.RoundConvexPolyhedron
  );
}

export function createVehicle(physics: PhysicsContext, road: RoadPath, spawnDistance: number, options: VehicleOptions = {}): Vehicle {
  const { RAPIER: R, world } = physics;
  const setup = deriveSetup(options.spec ?? HYPERCAR_SPEC);
  const { mass, com, inertia } = setup;
  const invMass = 1 / mass;
  const invIx = 1 / inertia.x;
  const invIy = 1 / inertia.y;
  const invIz = 1 / inertia.z;
  const radius = setup.tyreRadius;
  const wheels = setup.wheels;
  const spawn = lanePose(road, spawnDistance);
  let mode: DriveMode = DRIVE_MODES[options.mode ?? DEFAULT_DRIVE_MODE];

  // --- rigid body and collision shape ----------------------------------------------------------
  const bodyDesc = R.RigidBodyDesc.dynamic()
    .setTranslation(spawn.position.x, spawn.position.y, spawn.position.z)
    .setRotation(spawn.quaternion)
    .setCanSleep(false)
    .setCcdEnabled(true)
    .setAngularDamping(0.02)
    .setAdditionalMassProperties(mass, com, inertia, { x: 0, y: 0, z: 0, w: 1 });
  const body = world.createRigidBody(bodyDesc);
  const C = options.collider ?? setup.collider;
  const material = <T extends RAPIER.ColliderDesc>(desc: T): T =>
    desc
      .setDensity(0)
      .setFriction(C.friction)
      .setRestitution(C.restitution)
      // the car's own low friction wins (a glancing hit slides off) and a hit always has a little give
      .setFrictionCombineRule(R.CoefficientCombineRule.Min)
      .setRestitutionCombineRule(R.CoefficientCombineRule.Max) as T;
  const colliders: RAPIER.Collider[] = [];
  for (const part of C.parts) {
    const points: number[] = [];
    if (part.floor) {
      // chamfered floor: the small outline at the bottom, the full one from `rise` above it
      for (const [x, z] of part.floor.outline) points.push(x, part.bottom, z);
      for (const y of [part.bottom + part.floor.rise, part.top]) for (const [x, z] of part.outline) points.push(x, y, z);
    } else {
      for (const y of [part.bottom, part.top]) for (const [x, z] of part.outline) points.push(x, y, z);
    }
    const vertices = new Float32Array(points);
    let desc = part.radius > 0 ? R.ColliderDesc.roundConvexHull(vertices, part.radius) : R.ColliderDesc.convexHull(vertices);
    if (!desc) {
      // a degenerate outline cannot happen with a validated spec; a plain box keeps the car driveable
      const xs = part.outline.map((p) => p[0]);
      const zs = part.outline.map((p) => p[1]);
      const hx = (Math.max(...xs) - Math.min(...xs)) / 2;
      const hy = (part.top - part.bottom) / 2;
      desc = R.ColliderDesc.cuboid(hx, hy, Math.max(...zs)).setTranslation((Math.max(...xs) + Math.min(...xs)) / 2, part.bottom + hy, 0);
    }
    if (part.skin > 0) desc.setContactSkin(part.skin);
    colliders.push(world.createCollider(material(desc), body));
  }
  const cabin = C.cabin;
  colliders.push(
    world.createCollider(
      material(R.ColliderDesc.roundCuboid(cabin.halfExtents.x, cabin.halfExtents.y, cabin.halfExtents.z, cabin.radius).setTranslation(cabin.center.x, cabin.center.y, cabin.center.z)),
      body,
    ),
  );

  // --- suspension: Rapier's ray-cast controller with its tyre friction switched off -------------
  const vc = world.createVehicleController(body);
  wheels.forEach((w, i) => {
    vc.addWheel(w.connection, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, w.axle.restLength, w.radius);
    vc.setWheelSuspensionStiffness(i, w.stiffness);
    vc.setWheelSuspensionCompression(i, w.compression);
    vc.setWheelSuspensionRelaxation(i, w.relaxation);
    vc.setWheelMaxSuspensionTravel(i, w.axle.maxTravel);
    vc.setWheelMaxSuspensionForce(i, w.maxSuspensionForce);
    vc.setWheelFrictionSlip(i, 0);
    vc.setWheelSideFrictionStiffness(i, 0);
  });
  const filterFlags = R.QueryFilterFlags.EXCLUDE_DYNAMIC | R.QueryFilterFlags.EXCLUDE_SENSORS;
  const groundCache = new Map<number, boolean>();
  const groundOnly = (collider: RAPIER.Collider): boolean => {
    let ok = groundCache.get(collider.handle);
    if (ok === undefined) {
      ok = isGroundShape(R, collider.shapeType());
      groundCache.set(collider.handle, ok);
    }
    return ok;
  };

  // --- controllers and state -------------------------------------------------------------------
  const drivetrain = new Drivetrain(setup, mode);
  const steeringOf = (m: DriveMode): SteeringTuning => ({ ...m.steering, ...options.steeringTuning?.[m.id] });
  const steering = new SteeringController({ wheelbase: setup.wheelbase, maxAngle: setup.steering.maxAngle, characteristicSpeed: setup.characteristicSpeed }, steeringOf(mode));
  const antiLock = new AntiLock();
  const traction = new TractionControl();
  const stability = new StabilityControl();
  const impacts = new ImpactDetector(mass, { ...IMPACT_TUNING, ...options.impact });
  const impactListeners = new Set<(event: ImpactEvent) => void>();

  const omega = [0, 0, 0, 0];
  const spin = [0, 0, 0, 0];
  const steerAngles = [0, 0, 0, 0];
  const suspLength = wheels.map((w) => w.axle.restLength - w.axle.staticDeflection);
  // the car is created standing on the road; the first step's ray casts confirm it
  const contact = [true, true, true, true];
  const brakeShare = [0, 0, 0, 0];
  /** slip ratio of each wheel in the direction of drive, before this step's forces */
  const wheelRatio = [0, 0, 0, 0];
  /** per axle (front, rear): how far the traction control follows the gripping wheel, 0..1 (a crawl with one wheel light) */
  const axleFollow = [0, 0];
  const work = [wheelWork(), wheelWork(), wheelWork(), wheelWork()];
  const tyreIn: TyreInput = {
    load: 0, muX: 1, muY: 1, peakRatio: 0.1, peakTan: 0.13, slide: 0.85, vx: 0, vy: 0, rimSpeed: 0, locked: false, invMassX: 1, invMassY: 1, invMassXY: 0, dt: 1 / 120,
  };
  const tyreOut = createTyreOutput();
  const drivenCount = wheels.filter((w) => w.axle.driven).length || 1;
  let brakePressure = 0;
  let prevSpeed = 0;
  let accelLong = 0;
  let accelLat = 0;
  /**
   * Grip of the surface under the tyres relative to dry asphalt, smoothed (0.56 on leaf litter):
   * full lock at speed asks for a share of the grip that is really there, so on leaves a held key
   * does not overdrive the front tyres into a slide (which only the counter-steer assist could catch).
   */
  let surfaceGrip = 1;
  let roadHint: number | undefined;
  let needsImpactPoll = false;
  // what the car's own forces left the chassis with before the latest world step: linear velocity
  // in world space (gravity added), roll and pitch rate in the chassis frame
  const expectedLinear = { x: 0, y: 0, z: 0 };
  let expectedRoll = 0;
  let expectedPitch = 0;
  let expectedYaw = 0;
  /** fastest yaw rate the tyres could follow at the speed of the latest step, rad/s */
  let followYaw = Infinity;
  const guard = options.contactGuard ?? CHASSIS_CONTACT;
  // pedal state the assists saw last step (the drivetrain runs after them)
  const drivetrainPreview = { brake: 0, hold: true, reversing: false };
  let lastRequestedTorque = 0;
  let lastWheelInertia = 0;
  let lastDemand = 0;
  let stepCount = 0;
  const scratch = { x: 0, y: 0, z: 0 };
  const scratchQ = { x: 0, y: 0, z: 0, w: 1 };

  const telemetry: VehicleTelemetry = {
    gear: 1,
    gearCount: setup.gearbox.ratios.length,
    rpm: setup.engine.idleRpm,
    idleRpm: setup.engine.idleRpm,
    redlineRpm: setup.engine.redlineRpm,
    rpmLimit01: setup.engine.idleRpm / setup.engine.redlineRpm,
    rpmBand01: 0,
    throttle: 0,
    brake: 0,
    engineLoad: 0,
    limiter: false,
    shifting: false,
    manualShift: false,
    driveMode: mode.name,
    driveModeId: mode.id,
    abs: false,
    tc: false,
    esc: false,
    absPulse: false,
    speedMps: 0,
    speedKmh: 0,
    steer: 0,
    steerAngle: 0,
    steerLock: setup.steering.maxAngle,
    steerAssist: 0,
    brakeLight: 0,
    reversing: false,
    hold: true,
    wheelsInContact: 0,
    onGround: false,
    wheelSlip: [0, 0, 0, 0],
    wheelSlipRatio: [0, 0, 0, 0],
    wheelSlipAngle: [0, 0, 0, 0],
    wheelSurface: ['asphalt', 'asphalt', 'asphalt', 'asphalt'],
    wheelLoad: [0, 0, 0, 0],
    wheelSpeed: [0, 0, 0, 0],
    slip01: 0,
    surface: 'asphalt',
    yawRate: 0,
    longitudinalAccel: 0,
    lateralAccel: 0,
  };

  const snapshot = (): Snapshot => {
    const t = body.translation();
    const q = body.rotation();
    const v = body.linvel();
    return {
      position: { x: t.x, y: t.y, z: t.z },
      quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
      linvel: { x: v.x, y: v.y, z: v.z },
      susp: suspLength.slice(),
      steer: steerAngles.slice(),
      rot: spin.slice(),
      contact: contact.slice(),
    };
  };
  let prev = snapshot();

  const buildState = (s: Snapshot): VehicleState => {
    const forward = rotate(s.quaternion, X);
    const wheelStates = wheels.map((w, i): WheelState => {
      const suspensionLength = s.susp[i] ?? w.axle.restLength;
      const local = { x: w.connection.x, y: w.connection.y - suspensionLength, z: w.connection.z };
      const steeringAngle = s.steer[i] ?? 0;
      const wheelSpin = wrapTau(s.rot[i] ?? 0);
      const q = quatMul(s.quaternion, quatMul(axisAngle(Y, steeringAngle), axisAngle(Z, -wheelSpin)));
      return {
        position: add(s.position, rotate(s.quaternion, local)),
        quaternion: q,
        inContact: s.contact[i] ?? false,
        suspensionLength,
        steering: steeringAngle,
        spin: wheelSpin,
      };
    }) as unknown as VehicleState['wheels'];
    return {
      position: s.position,
      quaternion: s.quaternion,
      linearVelocity: s.linvel,
      speedMps: s.linvel.x * forward.x + s.linvel.y * forward.y + s.linvel.z * forward.z,
      wheels: wheelStates,
    };
  };

  // --- impacts ---------------------------------------------------------------------------------
  /** The chassis contact carrying the largest impulse after the latest world step. */
  const strongestContact = (): ContactSample | null => {
    let best = null as ContactSample | null;
    for (const collider of colliders) {
      world.contactPairsWith(collider, (other) => {
        world.contactPair(collider, other, (manifold, flipped) => {
          const n = manifold.numContacts();
          for (let k = 0; k < n; k++) {
            const impulse = manifold.contactImpulse(k);
            if (best !== null && impulse <= best.impulse) continue;
            // the point on the car's own collider, in that collider's frame (the solver's list of
            // contacts is shorter and in another order, so it cannot be indexed alongside)
            const local = flipped ? manifold.localContactPoint2(k) : manifold.localContactPoint1(k);
            if (!local) continue;
            const offset = collider.translationWrtParent();
            const t = body.translation();
            const p = rotate(body.rotation(), { x: local.x + (offset?.x ?? 0), y: local.y + (offset?.y ?? 0), z: local.z + (offset?.z ?? 0) });
            const parent = other.parent();
            best = { point: { x: p.x + t.x, y: p.y + t.y, z: p.z + t.z }, impulse, otherCollider: other.handle, otherFixed: parent === null || parent.isFixed() };
          }
        });
      });
    }
    return best;
  };

  /**
   * The body is not a rigid ramp. A stone or a stump that meets the lower edge of the collision
   * body pushes it up and back at once, and at speed that one push would throw a rigid car metres
   * into the air or onto its roof; a real body gives way instead. So what a contact may do to the
   * chassis in one step is limited: it can stop it and push it aside as hard as it likes, but it
   * cannot send it upward faster than `maxLift`, nor set it rolling or pitching faster than
   * `maxRoll` / `maxPitch`, nor yawing faster than its tyres could follow (or than it already was).
   * The yaw limit is what keeps a brush against a wall or a rock face from spinning the car: the
   * contact still stops the corner going into the obstacle, but by pushing the car sideways (the
   * solver does that on the next step) instead of by spinning it about its centre of mass.
   */
  const guardContacts = (v: RAPIER.Vector, q: RAPIER.Rotation): void => {
    const dx = v.x - expectedLinear.x, dy = v.y - expectedLinear.y, dz = v.z - expectedLinear.z;
    const w = body.angvel();
    // roll, yaw and pitch rate in the chassis frame
    const local = rotateInv(q, w);
    const dRoll = local.x - expectedRoll;
    const dYaw = local.y - expectedYaw;
    const dPitch = local.z - expectedPitch;
    // nothing touched the chassis: the world step added gravity and nothing else
    if (dx * dx + dy * dy + dz * dz < 4e-4 && dRoll * dRoll + dPitch * dPitch + dYaw * dYaw < 4e-4) return;
    const lift = Math.max(expectedLinear.y, guard.maxLift);
    if (dy > 0 && v.y > lift) {
      scratch.x = v.x;
      scratch.y = lift;
      scratch.z = v.z;
      body.setLinvel(scratch, true);
    }
    const rollLimit = Math.max(Math.abs(expectedRoll), guard.maxRoll);
    const pitchLimit = Math.max(Math.abs(expectedPitch), guard.maxPitch);
    const yawLimit = Math.max(Math.abs(expectedYaw), guard.minYaw, guard.yawGripShare * followYaw);
    const roll = clamp(local.x, -rollLimit, rollLimit);
    const pitch = clamp(local.z, -pitchLimit, pitchLimit);
    const yaw = clamp(local.y, -yawLimit, yawLimit);
    if (roll !== local.x || pitch !== local.z || yaw !== local.y) {
      const fixed = rotate(q, { x: roll, y: yaw, z: pitch });
      body.setAngvel(fixed, true);
    }
    if (yaw !== local.y) {
      // The solver stopped the corner going into the obstacle partly by turning the car. Without
      // that turn the corner would carry on into it, sink in and catch on the next step; so the
      // speed at which the removed turn was carrying the contact point out of the obstacle is given
      // to the car as a sideways push instead (as if that part of the hit had acted through the
      // centre of mass).
      const c = strongestPush(q);
      if (c) {
        const excess = local.y - yaw;
        // (0, excess, 0) × r, chassis frame
        const ex = excess * c.r.z;
        const ez = -excess * c.r.x;
        const out = Math.min(2, ex * c.n.x + ez * c.n.z);
        if (out > 0) {
          const horizontal = Math.hypot(c.n.x, c.n.z) || 1;
          const push = rotate(q, { x: (out * c.n.x) / horizontal, y: 0, z: (out * c.n.z) / horizontal });
          const lv = body.linvel();
          scratch.x = lv.x + push.x;
          scratch.y = lv.y;
          scratch.z = lv.z + push.z;
          body.setLinvel(scratch, true);
        }
      }
    }
  };

  /**
   * The chassis contact carrying the largest impulse in the latest world step: where it is
   * relative to the centre of mass and which way it pushes the car, both in the chassis frame.
   */
  const strongestPush = (q: RAPIER.Rotation): { r: Vec3; n: Vec3 } | null => {
    let best = 0;
    let found: { r: Vec3; n: Vec3 } | null = null;
    for (const collider of colliders) {
      world.contactPairsWith(collider, (other) => {
        world.contactPair(collider, other, (manifold, flipped) => {
          const n = manifold.numContacts();
          for (let k = 0; k < n; k++) {
            const impulse = manifold.contactImpulse(k);
            if (impulse <= best) continue;
            const local = flipped ? manifold.localContactPoint2(k) : manifold.localContactPoint1(k);
            if (!local) continue;
            const offset = collider.translationWrtParent();
            const normal = manifold.normal();
            // the manifold's normal points from its first collider to its second: the push on the car is away from the other
            const sign = flipped ? 1 : -1;
            best = impulse;
            found = {
              r: { x: local.x + (offset?.x ?? 0) - com.x, y: local.y + (offset?.y ?? 0) - com.y, z: local.z + (offset?.z ?? 0) - com.z },
              n: rotateInv(q, { x: sign * normal.x, y: sign * normal.y, z: sign * normal.z }),
            };
          }
        });
      });
    }
    return found;
  };

  const pollImpacts = (): void => {
    if (!needsImpactPoll) return;
    needsImpactPoll = false;
    const q = body.rotation();
    if (guard.enabled) guardContacts(body.linvel(), q);
    const v = body.linvel();
    const t = body.translation();
    const quat = { x: q.x, y: q.y, z: q.z, w: q.w };
    const origin = { x: t.x, y: t.y, z: t.z };
    const event = impacts.observe(
      { x: v.x, y: v.y, z: v.z },
      world.timestep,
      {
        toLocal: (d) => rotateInv(quat, d),
        pointToLocal: (p) => rotateInv(quat, { x: p.x - origin.x, y: p.y - origin.y, z: p.z - origin.z }),
        worldCom: add(origin, rotate(quat, com)),
        halfWidth: setup.spec.widthM / 2,
      },
      strongestContact,
    );
    if (event) {
      for (const listener of [...impactListeners]) {
        try {
          listener(event);
        } catch (error) {
          console.error('[car] impact listener failed:', error);
        }
      }
    }
  };

  // --- one fixed step --------------------------------------------------------------------------
  const step = (controls: Controls, dt: number): void => {
    pollImpacts();
    prev = snapshot();
    // the caller steps the world once after each of these (CarHandle contract)
    const worldSteps = stepCount;

    // 1. suspension: ray casts, springs and dampers (changes the chassis velocity directly)
    vc.updateVehicle(dt, filterFlags, undefined, groundOnly);

    // 2. chassis state in its own frame
    const t = body.translation();
    const q = body.rotation(scratchQ);
    const lv = body.linvel();
    const av = body.angvel();
    const xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
    const xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
    const wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
    // rotation matrix, chassis → world (columns are the chassis axes in world space)
    const m00 = 1 - 2 * (yy + zz), m01 = 2 * (xy - wz), m02 = 2 * (xz + wy);
    const m10 = 2 * (xy + wz), m11 = 1 - 2 * (xx + zz), m12 = 2 * (yz - wx);
    const m20 = 2 * (xz - wy), m21 = 2 * (yz + wx), m22 = 1 - 2 * (xx + yy);
    let vx = m00 * lv.x + m10 * lv.y + m20 * lv.z;
    let vy = m01 * lv.x + m11 * lv.y + m21 * lv.z;
    let vz = m02 * lv.x + m12 * lv.y + m22 * lv.z;
    let ox = m00 * av.x + m10 * av.y + m20 * av.z;
    let oy = m01 * av.x + m11 * av.y + m21 * av.z;
    let oz = m02 * av.x + m12 * av.y + m22 * av.z;
    // gravity in the chassis frame (world gravity is -Y)
    const gx = -GRAVITY * m10, gy = -GRAVITY * m11, gz = -GRAVITY * m12;
    // The world's solver integrates gravity in substeps, so over one step a body moves by
    // v·dt + bias·g·dt². Tyres at rest aim for that much velocity against gravity, which is what
    // makes a parked car stay exactly where it is on a slope.
    const substeps = Math.max(1, world.numSolverIterations);
    const gravityBias = ((substeps + 1) / (2 * substeps)) * dt;

    const speed = vx;
    const yawRate = oy;
    const blendA = 1 - Math.exp(-dt / 0.15);
    accelLong += ((speed - prevSpeed) / dt - accelLong) * blendA;
    accelLat += (speed * yawRate - accelLat) * blendA;
    prevSpeed = speed;

    // 3. steering
    const down = 0.5 * setup.aero.rho * setup.aero.clA * speed * speed;
    const gripAccel = gripAcceleration(setup.gripY, mass, Math.max(0, down));
    const steerAngle = steering.update(controls.steer, speed, vz, gripAccel * surfaceGrip, dt);
    const [steerLeft, steerRight] = ackermann(steerAngle, setup.wheelbase, setup.front.track, setup.steering.ackermann);
    steerAngles[0] = steerLeft;
    steerAngles[1] = steerRight;

    // helpers: an impulse J along unit d at point p (relative to the centre of mass), chassis frame
    const push = (dx: number, dy: number, dz: number, px: number, py: number, pz: number, J: number): void => {
      vx += dx * J * invMass;
      vy += dy * J * invMass;
      vz += dz * J * invMass;
      ox += (py * dz - pz * dy) * J * invIx;
      oy += (pz * dx - px * dz) * J * invIy;
      oz += (px * dy - py * dx) * J * invIz;
    };

    // 4. aero: drag at the centre of pressure, downforce over the axles
    const A = setup.aero;
    const airSpeed = Math.hypot(vx, vy, vz);
    if (airSpeed > 0.5) {
      const k = 0.5 * A.rho * A.cdA * airSpeed * dt;
      const jx = -k * vx, jy = -k * vy, jz = -k * vz;
      const py = A.pressureHeight - com.y;
      vx += jx * invMass;
      vy += jy * invMass;
      vz += jz * invMass;
      // torque of the drag about the centre of mass: (0, py, 0) × J
      ox += py * jz * invIx;
      oz -= py * jx * invIz;
    }
    if (down > 1) {
      push(0, -1, 0, setup.front.x - com.x, 0, 0, down * A.frontShare * dt);
      push(0, -1, 0, setup.rear.x - com.x, 0, 0, down * (1 - A.frontShare) * dt);
    }

    // 5. road position → what each wheel is rolling on
    const fix = road.closest(t, roadHint);
    roadHint = Number.isFinite(fix.distance) ? fix.distance : undefined;
    const roadHere = road.sample(fix.distance);
    const rrx = roadHere.right.x, rrz = roadHere.right.z;
    const rpx = roadHere.position.x, rpz = roadHere.position.z;
    const halfWidth = roadHere.halfWidth;

    // 6. wheels: contact, load, frames
    let contacts = 0;
    for (let i = 0; i < 4; i++) {
      const w = wheels[i]!;
      const k = work[i]!;
      const inContact = vc.wheelIsInContact(i);
      // before the world's first step its ray casts see nothing: keep "standing on the road" until then
      if (worldSteps > 0) contact[i] = inContact;
      k.contact = inContact;
      // jx and jy keep last step's impulses: they are the first guess of this step's solve
      if (!inContact) {
        k.jx = 0;
        k.jy = 0;
      }
      k.forceX = 0;
      k.forceY = 0;
      suspLength[i] = vc.wheelSuspensionLength(i) ?? w.axle.restLength;
      if (!inContact) {
        k.load = 0;
        continue;
      }
      contacts++;
      k.load = Math.max(0, vc.wheelSuspensionForce(i) ?? 0);
      const n = vc.wheelContactNormal(i, scratch);
      let nx = 0, ny = 1, nz = 0;
      if (n) {
        nx = m00 * n.x + m10 * n.y + m20 * n.z;
        ny = m01 * n.x + m11 * n.y + m21 * n.z;
        nz = m02 * n.x + m12 * n.y + m22 * n.z;
      }
      const p = vc.wheelContactPoint(i, scratch);
      let px = w.centre.x, py = 0, pz = w.centre.z;
      if (p) {
        const wxp = p.x - t.x, wyp = p.y - t.y, wzp = p.z - t.z;
        // surface: sideways distance of this wheel from the paved edge
        const lateral = (p.x - rpx) * rrx + (p.z - rpz) * rrz;
        k.mix = smoothstep(EDGE_BLEND.from, EDGE_BLEND.to, Math.abs(lateral) - halfWidth);
        px = m00 * wxp + m10 * wyp + m20 * wzp;
        py = m01 * wxp + m11 * wyp + m21 * wzp;
        pz = m02 * wxp + m12 * wyp + m22 * wzp;
      }
      // contact point relative to the centre of mass
      const rx = px - com.x, ry = py - com.y, rz = pz - com.z;
      // wheel heading projected into the contact plane, and its right-hand vector (f × n)
      const delta = steerAngles[i]!;
      let fx = Math.cos(delta), fy = 0, fz = -Math.sin(delta);
      const fn = fx * nx + fy * ny + fz * nz;
      fx -= nx * fn; fy -= ny * fn; fz -= nz * fn;
      const fl = Math.hypot(fx, fy, fz) || 1;
      fx /= fl; fy /= fl; fz /= fl;
      const sx = fy * nz - fz * ny, sy = fz * nx - fx * nz, sz = fx * ny - fy * nx;
      k.fx = fx; k.fy = fy; k.fz = fz;
      k.sx = sx; k.sy = sy; k.sz = sz;
      k.rfx = ry * fz - rz * fy; k.rfy = rz * fx - rx * fz; k.rfz = rx * fy - ry * fx;
      k.rsx = ry * sz - rz * sy; k.rsy = rz * sx - rx * sz; k.rsz = rx * sy - ry * sx;
      k.invMassX = invMass + k.rfx * k.rfx * invIx + k.rfy * k.rfy * invIy + k.rfz * k.rfz * invIz;
      k.invMassY = invMass + k.rsx * k.rsx * invIx + k.rsy * k.rsy * invIy + k.rsz * k.rsz * invIz;
      k.invMassXY = k.rfx * k.rsx * invIx + k.rfy * k.rsy * invIy + k.rfz * k.rsz * invIz;
      k.biasX = gravityBias * (gx * fx + gy * fy + gz * fz);
      k.biasY = gravityBias * (gx * sx + gy * sy + gz * sz);
    }

    // 7. anti-roll bars, bump stops and the load the roll centres carry directly
    for (let a = 0; a < 2; a++) {
      const il = a * 2;
      const ir = il + 1;
      const axle: AxleSetup = a === 0 ? setup.front : setup.rear;
      const kl = work[il]!;
      const kr = work[ir]!;
      if (kl.contact && kr.contact) {
        // the more compressed side is pushed up, the other pulled down
        const bar = axle.antiRoll * (suspLength[ir]! - suspLength[il]!);
        const limited = clamp(bar, -kl.load, kr.load);
        if (limited !== 0) {
          const wl = wheels[il]!, wr = wheels[ir]!;
          push(0, 1, 0, wl.connection.x - com.x, wl.connection.y - com.y, wl.connection.z, limited * dt);
          push(0, 1, 0, wr.connection.x - com.x, wr.connection.y - com.y, wr.connection.z, -limited * dt);
          kl.load += limited;
          kr.load -= limited;
        }
      }
      for (const i of [il, ir]) {
        const k = work[i]!;
        if (!k.contact) continue;
        const w = wheels[i]!;
        const depth = axle.restLength - suspLength[i]! - (axle.maxTravel - CHASSIS_DEFAULTS.bumpStopZone);
        if (depth > 0) {
          const zone = CHASSIS_DEFAULTS.bumpStopZone;
          const stop = 3 * w.staticLoad * Math.min(1.5, (depth / zone) ** 2);
          push(0, 1, 0, w.connection.x - com.x, w.connection.y - com.y, w.connection.z, stop * dt);
          k.load += stop;
        }
      }
    }

    // 8. friction of each tyre on its surface
    const asphalt = SURFACES.asphalt;
    const leaves = SURFACES.leaves;
    // a wet road keeps only part of its grip (tuning.ts ROAD_WEATHER, set from the scene)
    const asphaltGrip = asphalt.grip * ROAD_WEATHER.asphaltGrip;
    let leafShare = 0;
    for (let i = 0; i < 4; i++) {
      const k = work[i]!;
      const w = wheels[i]!;
      const mix = k.contact ? k.mix : 0;
      leafShare += mix;
      telemetry.wheelSurface[i as 0] = mix > 0.5 ? 'leaves' : 'asphalt';
      const surfaceGrip = lerp(asphaltGrip, leaves.grip, mix);
      const peakScale = lerp(asphalt.peakScale, leaves.peakScale, mix);
      const mu = setup.gripY * w.axle.grip * surfaceGrip * loadSensitivity(k.load, w.staticLoad);
      k.muY = mu;
      k.muX = mu * TYRE.longitudinalGain;
      k.peakRatio = TYRE.peakSlipRatio * peakScale;
      k.peakTan = (Math.tan(TYRE.peakSlipAngle) * peakScale) / w.axle.stiffness;
      k.slide = lerp(asphalt.slideRatio, leaves.slideRatio, mix);
      k.rolling = lerp(rollingAt(asphalt, speed), rollingAt(leaves, speed), mix);
    }

    surfaceGrip += (lerp(asphaltGrip, leaves.grip, leafShare / 4) - surfaceGrip) * (1 - Math.exp(-dt / 0.25));

    // 9. assists: slip of each wheel against the road before this step's forces
    const out0 = drivetrainPreview;
    antiLock.tick(dt);
    let drivenSlip = 0;
    let drivenPeak = 1;
    let drivenSpeed = 0;
    let capacity = 0;
    const direction = out0.reversing ? -1 : 1;
    for (let i = 0; i < 4; i++) {
      const k = work[i]!;
      const w = wheels[i]!;
      const along = k.contact ? vx * k.fx + vy * k.fy + vz * k.fz + oy * k.rfy + ox * k.rfx + oz * k.rfz : speed;
      const ratio = (omega[i]! * radius - along) / Math.max(Math.abs(along), TYRE.slipRatioSpeedFloor);
      wheelRatio[i] = ratio * direction;
      if (w.axle.driven) drivenSpeed += omega[i]! / drivenCount;
      const braking = out0.brake > 0.02 && !out0.hold && k.contact;
      antiLock.update(i, ratio, along, braking ? brakePressure : 0, k.peakRatio, mode.absRelease, dt);
    }
    // What the traction control regulates, per driven axle. Normally: the wheel that slips most,
    // against what both tyres can carry (a spinning inside wheel is what makes a car step out). But
    // at a crawl with one wheel of the axle able to carry far less than the other (light in a ditch,
    // the sill on a kerb, a cross slope, a wheel in the air, one wheel on leaves and one on tarmac)
    // that wheel spins at once, and regulating on it cuts the engine to what it can carry: the car
    // stands with the pedal down, its wheels on the ground and no drive. There the system works as
    // a locking differential with brake traction control does: it follows the wheel that grips and
    // gives the axle enough for that wheel to pull. (Cornering at a crawl never unloads a wheel that much.)
    const crawl = 1 - smoothstep(ASSISTS.tractionCrawlFrom, ASSISTS.tractionCrawlTo, Math.abs(speed));
    axleFollow[0] = axleFollow[1] = 0;
    for (let a = 0; a < 2; a++) {
      const axle = a === 0 ? setup.front : setup.rear;
      if (!axle.driven) continue;
      let hi = -Infinity, lo = Infinity, cHi = 0, cLo = Infinity, cSum = 0, n = 0;
      for (let i = a * 2; i < a * 2 + 2; i++) {
        const k = work[i]!;
        // a wheel in the air carries nothing
        const c = k.contact ? k.muX * k.load * radius : 0;
        if (c > cHi) cHi = c;
        if (c < cLo) cLo = c;
        if (!k.contact) continue;
        const s = wheelRatio[i]!;
        if (s > hi) hi = s;
        if (s < lo) lo = s;
        cSum += c;
        drivenPeak = Math.max(drivenPeak, k.peakRatio / TYRE.peakSlipRatio);
        n++;
      }
      if (n === 0) continue;
      const uneven = cHi > 0 ? 1 - cLo / cHi : 0;
      const follow = crawl * smoothstep(ASSISTS.tractionUnevenFrom, ASSISTS.tractionUnevenTo, uneven);
      axleFollow[a] = follow;
      drivenSlip = Math.max(drivenSlip, hi + (lo - hi) * follow);
      capacity += cSum + (2 * cHi - cSum) * follow;
    }

    const rearL = work[2]!, rearR = work[3]!;
    // sideways speed at the rear axle: the z component of v + ω × r
    const rearSide = vz - oy * (setup.rear.x - com.x);
    stability.update(
      {
        speed,
        yawRate,
        steerAngle,
        rearSlip: Math.atan2(rearSide, Math.max(Math.abs(speed), 3)),
        rearPeakSlip: Math.atan((rearL.peakTan + rearR.peakTan) / 2),
        frontSlip: Math.max(telemetry.wheelSlip[0], telemetry.wheelSlip[1]),
        gripAccel: gripAccel * lerp(asphaltGrip, leaves.grip, leafShare / 4),
        wheelbase: setup.wheelbase,
        track: setup.track,
        characteristicSpeed: setup.characteristicSpeed,
        yawInertia: inertia.y,
        tyreRadius: radius,
        frontBrakeMax: wheels[0]!.brakeTorque * 0.75,
        rearBrakeMax: wheels[2]!.brakeTorque * 0.75,
        available: !out0.reversing && contacts >= 3,
      },
      mode.stability,
      dt,
    );

    // torque the engine would send at this pedal, against what the driven tyres can carry plus
    // what it takes to spin the driveline up along with the car
    const requested = Math.abs(lastRequestedTorque);
    const spinUp = (lastWheelInertia + drivenCount * wheels[2]!.inertia) * Math.max(0, accelLong * direction) / radius;
    const capacityShare = requested > 1 ? (capacity + spinUp) / requested : 10;
    const tcShare = traction.update(drivenSlip, drivenPeak, capacityShare, lastDemand, mode.traction, dt);

    // 10. engine and gearbox
    const drive = drivetrain.update({
      throttle: controls.throttle,
      brake: controls.brake,
      wheelSpeed: drivenSpeed,
      speed,
      accel: accelLong,
      lateralAccel: accelLat,
      torqueLimit: Math.min(tcShare, stability.torqueLimit),
      handbrake: controls.handbrake,
      dt,
    });
    drivetrainPreview.brake = drive.brake;
    drivetrainPreview.hold = drive.hold;
    drivetrainPreview.reversing = drive.reversing;
    // what the engine would have sent without the traction limit (for the next step's ceiling)
    const limit = Math.min(tcShare, stability.torqueLimit);
    lastRequestedTorque = limit > 0.02 ? drive.wheelTorque / limit : drive.wheelTorque;
    lastWheelInertia = drive.wheelInertia;
    lastDemand = drive.throttle;

    // 11. torques on each wheel
    brakePressure += clamp(drive.brake - brakePressure, -dt / (CHASSIS_DEFAULTS.brakeRise * 0.5), dt / CHASSIS_DEFAULTS.brakeRise);
    // Brake pressure per wheel. With one side on a slippery surface the anti-lock would brake the
    // grippy side much harder and swing the car round: the rear wheels share the lower pressure,
    // the front pair may differ only so much, and the stability system eases the side that is
    // turning the car the wrong way.
    const P = antiLock.pressure;
    const frontLow = Math.min(P[0], P[1]) + ASSISTS.absFrontSplit * brakePressure;
    const rearLow = Math.min(P[2], P[3]);
    brakeShare[0] = Math.min(P[0], frontLow);
    brakeShare[1] = Math.min(P[1], frontLow);
    brakeShare[2] = rearLow;
    brakeShare[3] = rearLow;
    if (brakePressure > 0.05 && stability.moment !== 0) {
      const ease = 1 - clamp(Math.abs(stability.moment) / inertia.y, 0, 0.85);
      // braking on the left turns the car left: to turn left more, ease the right side
      const side = stability.moment > 0 ? 1 : 0;
      brakeShare[side] = brakeShare[side]! * ease;
      brakeShare[side + 2] = brakeShare[side + 2]! * ease;
    }
    for (let a = 0; a < 2; a++) {
      const axle = a === 0 ? setup.front : setup.rear;
      const il = a * 2;
      const ir = il + 1;
      let left = 0;
      let right = 0;
      if (axle.driven) {
        const half = (drive.wheelTorque * axle.driveShare) / 2;
        // limited slip: move torque from the faster wheel to the slower one. At a crawl with one
        // wheel light the differential may lock up altogether (all of the drive to the wheel that
        // grips), so the light wheel does not flail while the other pulls (see the traction control above).
        const lockMax = setup.diff.lockMax + Math.max(0, Math.abs(half) - setup.diff.lockMax) * axleFollow[a]!;
        const lock = clamp(setup.diff.lock * (omega[il]! - omega[ir]!), -lockMax, lockMax);
        left = half - lock;
        right = half + lock;
      }
      for (const i of [il, ir]) {
        const k = work[i]!;
        const w = wheels[i]!;
        k.drive = i === il ? left : right;
        // a stability-control pulse never asks for more than the tyre can turn into force
        let brake = brakeShare[i]! * w.brakeTorque + Math.min(stability.brake[i as 0], 0.85 * k.muX * k.load * radius);
        if (drive.hold) brake = Math.max(brake, w.brakeTorque * 0.7);
        // the parking brake proper only holds a car that has stopped: on the move it would lock the rear
        // wheels alone and throw the tail out, so there Space is the anti-lock service brake (drivetrain.ts)
        if (controls.handbrake && Math.abs(speed) < 1) brake += w.handbrakeTorque;
        brake += k.rolling * k.load * radius;
        k.brake = brake;
        k.inertia = w.inertia + (axle.driven ? (drive.wheelInertia * axle.driveShare) / 2 : 0);
      }
    }

    // 12. tyres: two Gauss-Seidel sweeps over the wheels in contact
    // Each wheel is solved against the others' latest impulses, starting from last step's (the
    // forces change little from one step to the next, and at rest not at all: a parked car's
    // solution is simply kept). The order alternates left-first and right-first from step to
    // step, so the small bias a sequential solve has toward the wheels it visits last cancels
    // out instead of steering the car.
    tyreIn.dt = dt;
    const mirror = (stepCount++ & 1) === 1;
    for (let i = 0; i < 4; i++) {
      const k = work[i]!;
      if (!k.contact || (k.jx === 0 && k.jy === 0)) continue;
      vx += (k.fx * k.jx + k.sx * k.jy) * invMass;
      vy += (k.fy * k.jx + k.sy * k.jy) * invMass;
      vz += (k.fz * k.jx + k.sz * k.jy) * invMass;
      ox += (k.rfx * k.jx + k.rsx * k.jy) * invIx;
      oy += (k.rfy * k.jx + k.rsy * k.jy) * invIy;
      oz += (k.rfz * k.jx + k.rsz * k.jy) * invIz;
    }
    for (let sweep = 0; sweep < 2; sweep++) {
      for (let n = 0; n < 4; n++) {
        const visit = sweep === 0 ? n : 3 - n;
        const i = mirror ? visit ^ 1 : visit;
        const k = work[i]!;
        if (!k.contact) continue;
        // take this wheel's own impulse back out, then solve it against everything else
        if (k.jx !== 0 || k.jy !== 0) {
          vx -= (k.fx * k.jx + k.sx * k.jy) * invMass;
          vy -= (k.fy * k.jx + k.sy * k.jy) * invMass;
          vz -= (k.fz * k.jx + k.sz * k.jy) * invMass;
          ox -= (k.rfx * k.jx + k.rsx * k.jy) * invIx;
          oy -= (k.rfy * k.jx + k.rsy * k.jy) * invIy;
          oz -= (k.rfz * k.jx + k.rsz * k.jy) * invIz;
        }
        const along = vx * k.fx + vy * k.fy + vz * k.fz + ox * k.rfx + oy * k.rfy + oz * k.rfz + k.biasX;
        const side = vx * k.sx + vy * k.sy + vz * k.sz + ox * k.rsx + oy * k.rsy + oz * k.rsz + k.biasY;
        const I = k.inertia;
        const omegaDriven = omega[i]! + (k.drive * dt) / I;
        tyreIn.load = k.load;
        tyreIn.muX = k.muX;
        tyreIn.muY = k.muY;
        tyreIn.peakRatio = k.peakRatio;
        tyreIn.peakTan = k.peakTan;
        tyreIn.slide = k.slide;
        tyreIn.vx = along;
        tyreIn.vy = side;
        tyreIn.invMassY = k.invMassY;
        tyreIn.invMassXY = k.invMassXY;
        let locked = false;
        let omegaFree = omegaDriven;
        const momentum = (I * omegaDriven) / dt;
        // can the brake stop the wheel this step at all? (skips a tyre evaluation when clearly not)
        if (Math.abs(momentum) <= k.brake + k.muX * k.load * radius) {
          tyreIn.locked = true;
          tyreIn.rimSpeed = 0;
          tyreIn.invMassX = k.invMassX;
          tyreForce(tyreIn, tyreOut);
          // torque the brake must supply to end the step with the wheel stopped
          const needed = -momentum + tyreOut.fx * radius;
          if (Math.abs(needed) <= k.brake) locked = true;
          else omegaFree = omegaDriven + (Math.sign(needed) * k.brake * dt) / I;
        } else {
          omegaFree = omegaDriven - (Math.sign(omegaDriven) * k.brake * dt) / I;
        }
        if (!locked) {
          tyreIn.locked = false;
          tyreIn.rimSpeed = omegaFree * radius;
          tyreIn.invMassX = k.invMassX + (radius * radius) / I;
          tyreForce(tyreIn, tyreOut);
          k.omegaNext = omegaFree - (tyreOut.fx * radius * dt) / I;
        } else {
          k.omegaNext = 0;
        }
        k.locked = locked;
        k.forceX = tyreOut.fx;
        k.forceY = tyreOut.fy;
        k.jx = tyreOut.fx * dt;
        k.jy = tyreOut.fy * dt;
        vx += (k.fx * k.jx + k.sx * k.jy) * invMass;
        vy += (k.fy * k.jx + k.sy * k.jy) * invMass;
        vz += (k.fz * k.jx + k.sz * k.jy) * invMass;
        ox += (k.rfx * k.jx + k.rsx * k.jy) * invIx;
        oy += (k.rfy * k.jx + k.rsy * k.jy) * invIy;
        oz += (k.rfz * k.jx + k.rsz * k.jy) * invIz;
        if (sweep === 1) {
          telemetry.wheelSlip[i as 0] = tyreOut.slip;
          telemetry.wheelSlipRatio[i as 0] = tyreOut.slipRatio;
          telemetry.wheelSlipAngle[i as 0] = tyreOut.slipAngle;
        }
      }
    }

    // 13. wheel spin
    let worstSlip = 0;
    for (let i = 0; i < 4; i++) {
      const k = work[i]!;
      if (k.contact) {
        omega[i] = k.omegaNext;
        worstSlip = Math.max(worstSlip, telemetry.wheelSlip[i as 0]);
      } else {
        // in the air: the wheel answers only to the engine and the brake
        let o = omega[i]! + (k.drive * dt) / k.inertia;
        const stop = (k.brake * dt) / k.inertia;
        o = Math.abs(o) <= stop ? 0 : o - Math.sign(o) * stop;
        omega[i] = o;
        telemetry.wheelSlip[i as 0] = 0;
        telemetry.wheelSlipRatio[i as 0] = 0;
        telemetry.wheelSlipAngle[i as 0] = 0;
      }
      spin[i] = spin[i]! + omega[i]! * dt;
      telemetry.wheelLoad[i as 0] = k.load;
      telemetry.wheelSpeed[i as 0] = omega[i]!;
    }

    // 14. write the chassis velocity back in world space
    scratch.x = m00 * vx + m01 * vy + m02 * vz;
    scratch.y = m10 * vx + m11 * vy + m12 * vz;
    scratch.z = m20 * vx + m21 * vy + m22 * vz;
    body.setLinvel(scratch, true);
    impacts.expect(scratch, world.gravity.y, world.timestep);
    expectedLinear.x = scratch.x;
    expectedLinear.y = scratch.y + world.gravity.y * world.timestep;
    expectedLinear.z = scratch.z;
    expectedRoll = ox;
    expectedYaw = oy;
    expectedPitch = oz;
    followYaw = gripAccel / Math.max(1, Math.hypot(vx, vz));
    needsImpactPoll = true;
    scratch.x = m00 * ox + m01 * oy + m02 * oz;
    scratch.y = m10 * ox + m11 * oy + m12 * oz;
    scratch.z = m20 * ox + m21 * oy + m22 * oz;
    body.setAngvel(scratch, true);

    // 15. telemetry
    const E = setup.engine;
    telemetry.gear = drive.gear;
    telemetry.rpm = drive.rpm;
    telemetry.rpmLimit01 = clamp(drive.rpm / E.redlineRpm, 0, 1);
    telemetry.rpmBand01 = clamp((drive.rpm - E.idleRpm) / (E.redlineRpm - E.idleRpm), 0, 1);
    telemetry.throttle = drive.throttle;
    telemetry.brake = drive.brake;
    telemetry.engineLoad = drive.load;
    telemetry.limiter = drive.limiter;
    telemetry.shifting = drive.shifting;
    telemetry.manualShift = drive.manual;
    telemetry.abs = antiLock.active;
    telemetry.absPulse = antiLock.releasing;
    telemetry.tc = traction.active;
    telemetry.esc = stability.active;
    telemetry.speedMps = speed;
    telemetry.speedKmh = speed * 3.6;
    telemetry.steer = steering.value;
    telemetry.steerAngle = steerAngle;
    telemetry.steerLock = steering.lock;
    telemetry.steerAssist = steering.assist;
    telemetry.brakeLight = drive.brakeLight;
    telemetry.reversing = drive.reversing;
    telemetry.hold = drive.hold;
    telemetry.wheelsInContact = contacts;
    telemetry.onGround = contacts > 0;
    // sound: nothing below 45 % of the peak slip, full at twice the peak
    telemetry.slip01 = clamp((worstSlip - 0.45) / 1.55, 0, 1);
    telemetry.surface = leafShare >= 2 ? 'leaves' : 'asphalt';
    telemetry.yawRate = yawRate;
    telemetry.longitudinalAccel = accelLong;
    telemetry.lateralAccel = accelLat;
  };

  const drivenWheelSpeed = (): number => {
    let sum = 0;
    for (let i = 0; i < 4; i++) if (wheels[i]!.axle.driven) sum += omega[i]! / drivenCount;
    return sum;
  };

  const applyMode = (next: DriveMode): DriveMode => {
    mode = next;
    drivetrain.setMode(next);
    steering.setTuning(steeringOf(next));
    telemetry.driveMode = next.name;
    telemetry.driveModeId = next.id;
    return next;
  };

  const resetTo = (distance: number): void => {
    const pose = lanePose(road, distance);
    body.setTranslation(pose.position, true);
    body.setRotation(pose.quaternion, true);
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    body.resetForces(true);
    body.resetTorques(true);
    for (let i = 0; i < 4; i++) {
      omega[i] = 0;
      steerAngles[i] = 0;
      work[i]!.jx = 0;
      work[i]!.jy = 0;
      contact[i] = true;
      suspLength[i] = wheels[i]!.axle.restLength - wheels[i]!.axle.staticDeflection;
    }
    brakePressure = 0;
    prevSpeed = 0;
    accelLong = 0;
    accelLat = 0;
    surfaceGrip = 1;
    roadHint = undefined;
    lastRequestedTorque = 0;
    lastWheelInertia = 0;
    lastDemand = 0;
    drivetrainPreview.brake = 0;
    drivetrainPreview.hold = true;
    drivetrainPreview.reversing = false;
    drivetrain.reset();
    steering.reset();
    antiLock.reset();
    traction.reset();
    stability.reset();
    impacts.reset();
    needsImpactPoll = false;
    telemetry.gear = 1;
    telemetry.rpm = setup.engine.idleRpm;
    telemetry.speedMps = 0;
    telemetry.speedKmh = 0;
    telemetry.hold = true;
    prev = snapshot();
  };

  const vehicle: Vehicle = {
    body,
    controller: vc,
    setup,
    step,
    state: () => buildState(snapshot()),
    interpolatedState(alpha: number): VehicleState {
      const cur = snapshot();
      const a = clamp(alpha, 0, 1);
      const mix: Snapshot = {
        position: lerpVec(prev.position, cur.position, a),
        quaternion: slerp(prev.quaternion, cur.quaternion, a),
        linvel: lerpVec(prev.linvel, cur.linvel, a),
        susp: cur.susp.map((v, i) => lerp(prev.susp[i] ?? v, v, a)),
        steer: cur.steer.map((v, i) => lerp(prev.steer[i] ?? v, v, a)),
        rot: cur.rot.map((v, i) => lerp(prev.rot[i] ?? v, v, a)),
        contact: cur.contact,
      };
      return buildState(mix);
    },
    resetTo,
    telemetry: () => telemetry,
    shiftUp: () => drivetrain.requestShift(1, drivenWheelSpeed()),
    shiftDown: () => drivetrain.requestShift(-1, drivenWheelSpeed()),
    get driveMode(): DriveMode {
      return mode;
    },
    setDriveMode: (id: DriveModeId) => applyMode(DRIVE_MODES[id]),
    cycleDriveMode: () => applyMode(DRIVE_MODES[nextDriveMode(mode.id)]),
    get steering(): SteeringSettings {
      return steering.preferences;
    },
    setSteering(settings: Partial<SteeringSettings>): SteeringSettings {
      const next = carSteeringSettings(settings, steering.preferences);
      steering.setPreferences(next);
      return next;
    },
    onImpact(cb: (event: ImpactEvent) => void): () => void {
      impactListeners.add(cb);
      return () => {
        impactListeners.delete(cb);
      };
    },
    pollImpacts,
    dispose(): void {
      unlinkVehicle(road, vehicle);
      impactListeners.clear();
      world.removeVehicleController(vc);
      world.removeRigidBody(body);
    },
  };
  // an autopilot created for this road finds the vehicle through the link (see link.ts)
  linkVehicle(road, vehicle);
  return vehicle;
}

/** Signed yaw rate about the chassis up axis (rad/s, positive = turning left). */
export function yawRate(body: RAPIER.RigidBody): number {
  const w = body.angvel();
  const q = body.rotation();
  const up = rotate(q, Y);
  return w.x * up.x + w.y * up.y + w.z * up.z;
}

/** Chassis-frame velocity (forward, up, right components) of a world velocity. */
export function localVelocity(q: Quat, v: Vec3): Vec3 {
  return rotateInv(q, v);
}
