/**
 * The traffic's driving: kinematic cars that follow the road in both directions.
 *
 * Every car has a road distance `s`, a direction (+1 drives towards increasing distance on the
 * right of the centre line, -1 the other way on the other side), a speed along that direction and
 * a lateral offset from the centre line. Each fixed step:
 *
 *  - Speed: the intelligent-driver model. The wanted speed is the car's own cruise speed, capped
 *    by the road's speed envelope at that point (bends, hairpins, the tunnel, braking in time for
 *    the next slow part: plan.ts). The gap and closing speed are to whatever is nearest ahead in
 *    the car's corridor: another car (either direction) or the player's car.
 *  - Lane: each car keeps its lane centre (with a small bias of its own). It moves sideways only
 *    while moving forward, as a car does.
 *  - The player's car: followed like any car (a car behind it slows to its speed and stops behind
 *    it with room to spare). One coming the other way in a car's corridor makes that car brake and
 *    ease to its own edge of the road, never towards the player. A car stopped behind a stopped
 *    obstacle for a few seconds drives round it at walking pace, only where the road ahead is open
 *    and the other lane clear; otherwise it waits.
 *  - Hit by the player (impulse from the physics): it slides and turns a little with that impulse,
 *    scrubs to a stop on its tyres, waits with its hazard lights on, then carries on and finds its
 *    lane again. It never leaves the road surface and never rises off it.
 *  - Out of sight (far from the camera and outside its view), a car far along the road from the
 *    player may be moved to a place ahead of the player that is also out of sight, so the player
 *    keeps meeting traffic. Nothing is ever moved, added or removed where the camera can see it.
 *
 * No three.js, no Rapier: positions are road distances and offsets; pose.ts turns them into world
 * poses. Allocation-free per step.
 */
import type { RoadPath, Vec3 } from '../app/types';
import { TRAFFIC, type TrafficVehicleInfo } from './config';
import { profileAt, type SpeedProfile } from './plan';

export type TrafficMode = 'drive' | 'pass' | 'hit' | 'wait';

export interface TrafficCarState {
  readonly id: number;
  /** index into the vehicles the simulation was given */
  vehicle: number;
  dir: 1 | -1;
  /** road distance of the car's origin (mid-wheelbase), wrapped to [0, length) */
  s: number;
  /** speed along its direction of travel, m/s */
  v: number;
  /** longitudinal acceleration of the last step, m/s² */
  accel: number;
  /** metres right of the centre line (right as seen driving towards increasing distance) */
  lat: number;
  /** m/s */
  latV: number;
  latTarget: number;
  /** extra yaw from a hit, rad (positive = turned left) */
  yawOff: number;
  yawRate: number;
  /** a hit's slide: along the road (+ = increasing distance) and across it, m/s */
  slideS: number;
  slideLat: number;
  mode: TrafficMode;
  /** seconds left in a wait; seconds stopped behind something while driving */
  timer: number;
  blocked: number;
  /** the obstacle being driven round (-2 the player, else a car id), and where the pass ends (road distance) */
  passing: number;
  passUntil: number;
  /** this driver's habits */
  cruise: number;
  boldness: number;
  timeGap: number;
  accelMax: number;
  bias: number;
  /** what is ahead: -1 nothing, -2 the player, else a car id; and the gap to it, m */
  leader: number;
  leaderGap: number;
  /** lamps */
  braking: boolean;
  hazard: boolean;
  /** the state before the last step, for drawing between steps */
  prevS: number;
  prevLat: number;
  prevYawOff: number;
  /** set when the car was moved in one go: drawing must not blend across it */
  jumped: boolean;
  /** metres driven (for the wheels), and seconds since the car was last moved out of sight */
  odometer: number;
  sinceMoved: number;
}

/** The player's car as the traffic sees it, refreshed every step. */
export interface TrafficPlayer {
  present: boolean;
  x: number;
  y: number;
  z: number;
  /** road distance and metres right of the centre line */
  distance: number;
  lateral: number;
  /** velocity along the road (+ = towards increasing distance) and across it, m/s */
  speedAlong: number;
  speedAcross: number;
  /** cosine of its heading against the road's direction (+1 = pointing towards increasing distance) */
  facing: number;
  /** half its extent along the road and across it (its footprint turned by its heading), m */
  halfAlong: number;
  halfAcross: number;
  massKg: number;
}

export const createTrafficPlayer = (): TrafficPlayer => ({
  present: false, x: 0, y: 0, z: 0, distance: 0, lateral: 0, speedAlong: 0, speedAcross: 0, facing: 1, halfAlong: 2.4, halfAcross: 1, massKg: 1700,
});

/** Can the camera see a sphere of this radius here? (false when it cannot: the car may be moved) */
export type VisibilityTest = (x: number, y: number, z: number, radius: number) => boolean;

export interface TrafficSimOptions {
  readonly road: RoadPath;
  readonly profile: SpeedProfile;
  readonly vehicles: readonly TrafficVehicleInfo[];
  /** relative frequency of each vehicle */
  readonly weights?: readonly number[];
  /** cruise speed range of each vehicle, m/s */
  readonly cruise?: readonly (readonly [number, number])[];
  readonly accel?: readonly number[];
  readonly count: number;
  /** paint colours to draw from */
  readonly paints: readonly (readonly [number, number, number])[];
  /** deterministic choices (tests); default Math.random */
  readonly random?: () => number;
  /** paved half width and the shoulder beyond it, m */
  readonly halfWidth: number;
  readonly shoulder: number;
}

export interface TrafficObstacle {
  gap: number;
  speed: number;
}

/** an obstacle as the leader search sees it */
interface Body {
  id: number;
  /** road distance of its centre */
  s: number;
  lat: number;
  halfAlong: number;
  halfAcross: number;
  /** velocity along the road, + = increasing distance */
  vAlong: number;
  active: boolean;
}

const TAU = Math.PI * 2;

export class TrafficSim {
  readonly cars: TrafficCarState[] = [];
  readonly paint: Float32Array;
  readonly road: RoadPath;
  readonly profile: SpeedProfile;
  readonly vehicles: readonly TrafficVehicleInfo[];
  readonly laneOffset: number;
  private readonly length: number;
  private readonly random: () => number;
  private readonly bodies: Body[];
  private readonly playerBody: Body = { id: -2, s: 0, lat: 0, halfAlong: 2.4, halfAcross: 1, vAlong: 0, active: false };
  private readonly halfWidth: number;
  private readonly shoulder: number;
  private relocateClock = 0;
  private time = 0;
  /** counters for diagnostics and tests */
  readonly counters = { hits: 0, passes: 0, moves: 0, waits: 0 };

  constructor(private readonly o: TrafficSimOptions) {
    this.road = o.road;
    this.profile = o.profile;
    this.vehicles = o.vehicles;
    this.length = o.road.length;
    this.random = o.random ?? Math.random;
    this.halfWidth = o.halfWidth;
    this.shoulder = o.shoulder;
    this.laneOffset = o.halfWidth * TRAFFIC.laneShare;
    this.paint = new Float32Array(o.count * 3);
    // each kind once (shuffled), then the extra copies their weights ask for (shuffled), and again:
    // a dozen cars always show all five kinds
    const weights = o.weights ?? o.vehicles.map(() => 1);
    const shuffle = (list: number[]): number[] => {
      for (let j = list.length - 1; j > 0; j--) {
        const r = Math.floor(this.random() * (j + 1));
        [list[j], list[r]] = [list[r]!, list[j]!];
      }
      return list;
    };
    const deck: number[] = [];
    while (deck.length < o.count) {
      deck.push(...shuffle(weights.map((_, k) => k)));
      const extra: number[] = [];
      weights.forEach((w, k) => {
        for (let j = 1; j < Math.round(w); j++) extra.push(k);
      });
      deck.push(...shuffle(extra));
    }
    for (let i = 0; i < o.count; i++) {
      const vehicle = deck[i]!;
      const range = o.cruise?.[vehicle] ?? [65 / 3.6, 78 / 3.6];
      const paint = o.paints[Math.floor(this.random() * o.paints.length) % o.paints.length]!;
      this.paint.set(paint, i * 3);
      this.cars.push({
        id: i, vehicle, dir: i % 2 === 0 ? 1 : -1, s: 0, v: 0, accel: 0, lat: 0, latV: 0, latTarget: 0, yawOff: 0, yawRate: 0, slideS: 0, slideLat: 0,
        mode: 'drive', timer: 0, blocked: 0, passing: -1, passUntil: 0,
        cruise: range[0] + (range[1] - range[0]) * this.random(),
        boldness: 0.94 + 0.12 * this.random(),
        timeGap: TRAFFIC.timeGap[0] + (TRAFFIC.timeGap[1] - TRAFFIC.timeGap[0]) * this.random(),
        accelMax: o.accel?.[vehicle] ?? 1.4,
        bias: (this.random() - 0.5) * 0.3,
        leader: -1, leaderGap: Infinity, braking: false, hazard: false,
        prevS: 0, prevLat: 0, prevYawOff: 0, jumped: true, odometer: 0, sinceMoved: 0,
      });
    }
    this.bodies = this.cars.map((c) => ({ id: c.id, s: 0, lat: 0, halfAlong: 2, halfAcross: 0.9, vAlong: 0, active: true }));
  }

  // ------------------------------------------------------------------------------------------
  // geometry helpers
  // ------------------------------------------------------------------------------------------

  wrap(d: number): number {
    const L = this.length;
    const r = d % L;
    return r < 0 ? r + L : r;
  }

  /** signed shortest road distance from a to b, in (-L/2, L/2] */
  delta(a: number, b: number): number {
    const L = this.length;
    let d = (b - a) % L;
    if (d > L / 2) d -= L;
    else if (d <= -L / 2) d += L;
    return d;
  }

  laneCentre(car: TrafficCarState): number {
    return car.dir * this.laneOffset + car.dir * car.bias;
  }

  info(car: TrafficCarState): TrafficVehicleInfo {
    return this.vehicles[car.vehicle]!;
  }

  /** half the body's length and width (without mirrors) */
  private halfLength(car: TrafficCarState): number {
    const v = this.info(car);
    return (v.frontM + v.rearM) / 2;
  }

  private halfWidthOf(car: TrafficCarState): number {
    return Math.min(this.info(car).widthM, 2.1) * 0.46;
  }

  /** the largest offset from the centre line a car of this half width may take */
  private edge(halfWidth: number): number {
    return this.halfWidth + this.shoulder * 0.6 - halfWidth;
  }

  private wanted(car: TrafficCarState): number {
    const env = profileAt(this.profile.envelope[car.dir === 1 ? 0 : 1]!, this.profile, car.s);
    return Math.min(car.cruise, env * car.boldness);
  }

  // ------------------------------------------------------------------------------------------
  // placement
  // ------------------------------------------------------------------------------------------

  /**
   * Spreads the cars along the road around the player's start: both directions, none closer than
   * `clear` metres of road to the player, each at the speed the road allows there.
   */
  place(playerDistance: number, clear = 160): void {
    const n = this.cars.length;
    const span = Math.min(this.length - 2 * clear, TRAFFIC.window * 2);
    for (let i = 0; i < n; i++) {
      const car = this.cars[i]!;
      // alternate directions; spread evenly over the span with a little jitter
      const slot = (i + 0.5) / n;
      const along = clear + span * slot + (this.random() - 0.5) * (span / n) * 0.5;
      // half the cars ahead of the player, half behind (by the order of their slots)
      const offset = i % 4 < 2 ? along / 2 + clear / 2 : -(along / 2 + clear / 2);
      this.putAt(car, this.wrap(playerDistance + offset), car.dir);
    }
  }

  private putAt(car: TrafficCarState, s: number, dir: 1 | -1): void {
    car.dir = dir;
    car.s = s;
    car.lat = this.laneCentre(car);
    car.latTarget = car.lat;
    car.latV = 0;
    car.v = this.wanted(car) * 0.95;
    car.accel = 0;
    car.mode = 'drive';
    car.yawOff = 0;
    car.yawRate = 0;
    car.slideS = 0;
    car.slideLat = 0;
    car.timer = 0;
    car.blocked = 0;
    car.passing = -1;
    car.hazard = false;
    car.prevS = car.s;
    car.prevLat = car.lat;
    car.prevYawOff = 0;
    car.jumped = true;
    car.sinceMoved = 0;
  }

  // ------------------------------------------------------------------------------------------
  // the step
  // ------------------------------------------------------------------------------------------

  step(dt: number, player: TrafficPlayer): void {
    this.time += dt;
    this.refreshBodies(player);
    for (const car of this.cars) {
      car.prevS = car.s;
      car.prevLat = car.lat;
      car.prevYawOff = car.yawOff;
      car.jumped = false;
      car.sinceMoved += dt;
      if (car.mode === 'hit') this.slide(car, dt);
      else if (car.mode === 'wait') this.waitStep(car, dt);
      else this.drive(car, dt, player);
    }
  }

  private refreshBodies(player: TrafficPlayer): void {
    for (const car of this.cars) {
      const b = this.bodies[car.id]!;
      const info = this.info(car);
      const hl = this.halfLength(car);
      const hw = this.halfWidthOf(car);
      // the body's centre lies (front - rear) / 2 ahead of the origin
      b.s = this.wrap(car.s + car.dir * ((info.frontM - info.rearM) / 2));
      b.lat = car.lat;
      const c = Math.abs(Math.cos(car.yawOff));
      const sn = Math.abs(Math.sin(car.yawOff));
      b.halfAlong = c * hl + sn * hw;
      b.halfAcross = sn * hl + c * hw;
      b.vAlong = car.mode === 'hit' ? car.slideS : car.dir * car.v;
    }
    const p = this.playerBody;
    p.active = player.present;
    p.s = player.distance;
    p.lat = player.lateral;
    p.halfAlong = player.halfAlong;
    p.halfAcross = player.halfAcross;
    p.vAlong = player.speedAlong;
  }

  /**
   * Nearest thing ahead of `car` whose sideways extent meets the car's corridor, skipping `skip`.
   * Writes the leader into the car and returns the leader's body (or null).
   */
  private findLeader(car: TrafficCarState, skip: number): Body | null {
    const me = this.bodies[car.id]!;
    const hw = this.halfWidthOf(car);
    let best: Body | null = null;
    let bestGap = Infinity;
    const consider = (b: Body): void => {
      if (!b.active || b.id === car.id || b.id === skip) return;
      if (Math.abs(b.lat - car.lat) >= b.halfAcross + hw + 0.25) return;
      const ahead = car.dir * this.delta(me.s, b.s);
      const reach = b.halfAlong + me.halfAlong;
      if (ahead <= -reach * 0.6 || ahead > TRAFFIC.lookAhead) return;
      // overlapping along the road (a touch, a car spun across): gap 0
      const gap = Math.max(0, ahead - reach);
      if (ahead > 0 || gap === 0) {
        if (gap < bestGap) {
          bestGap = gap;
          best = b;
        }
      }
    };
    for (const b of this.bodies) consider(b);
    consider(this.playerBody);
    car.leader = best === null ? -1 : (best as Body).id;
    car.leaderGap = bestGap;
    return best;
  }

  private idm(car: TrafficCarState, v0: number, leader: Body | null, gap: number, standstill: number): number {
    const a = car.accelMax;
    const b = TRAFFIC.comfortDecel;
    const v = car.v;
    const free = 1 - Math.pow(v / Math.max(v0, 0.1), 4);
    let interaction = 0;
    if (leader !== null) {
      const vLead = car.dir * leader.vAlong; // the leader's speed in this car's direction
      const dv = v - vLead;
      const sStar = standstill + Math.max(0, v * car.timeGap + (v * dv) / (2 * Math.sqrt(a * b)));
      interaction = gap > 0.05 ? (sStar / gap) ** 2 : 400;
    }
    return Math.max(-TRAFFIC.maxDecel, Math.min(a, a * (free - interaction)));
  }

  private drive(car: TrafficCarState, dt: number, player: TrafficPlayer): void {
    const passing = car.mode === 'pass';
    // (the obstacle being driven round stays a leader until the car is clear of it sideways)
    const leader = this.findLeader(car, -3);
    const playerAhead = leader !== null && leader.id === -2;
    let v0 = this.wanted(car);
    if (passing) v0 = Math.min(v0, TRAFFIC.passSpeed);
    // a stopped obstacle (or the player) is given more room; the one being driven round, less
    const stoppedLead = leader !== null && Math.abs(leader.vAlong) < 0.5;
    const standstill = passing && leader !== null && leader.id === car.passing ? 1.2 : playerAhead ? 6 : stoppedLead ? 5.5 : TRAFFIC.standstill;
    let a = this.idm(car, v0, leader, car.leaderGap, standstill);
    // the road's envelope already brakes in time for every bend: over it, follow it down closely
    // (the model's own free-road term would let a gentle car run on well into the bend)
    if (car.v > v0) a = Math.min(a, Math.max(-3.5, (v0 - car.v) * 5));

    // lateral: lane centre, or away from the player coming towards the car in its corridor
    let target = passing ? car.latTarget : this.laneCentre(car);
    const headOn = playerAhead && car.leaderGap < 120 && (car.dir * leader!.vAlong < -1 || car.dir * player.facing < -0.3);
    if (headOn) {
      // ease to its own edge (its right): never towards the player
      target = this.laneCentre(car) + car.dir * Math.min(0.8, Math.max(0, this.edge(this.halfWidthOf(car)) - this.laneOffset));
    } else if (player.present && !passing) {
      // the player alongside in the other lane, close: hold the lane a little further from it
      const along = Math.abs(this.delta(car.s, player.distance));
      if (along < 12 && Math.abs(player.lateral - car.lat) < 3.2) {
        const away = car.lat >= player.lateral ? 1 : -1;
        if (away === car.dir) target = this.laneCentre(car) + car.dir * 0.3;
      }
    }
    car.latTarget = target;

    // stopped behind something that does not move: wait, then drive round it where it is safe
    if (!passing && leader !== null && stoppedLead && car.v < 0.6 && car.leaderGap < 12) {
      car.blocked += dt;
      // never round the player's car when it faces this car: that would be driving across its nose
      const faceToFace = playerAhead && car.dir * player.facing < 0.3;
      if (car.blocked > TRAFFIC.passAfter && !faceToFace) this.tryPass(car, leader);
    } else if (!passing) {
      car.blocked = 0;
    }
    if (passing) {
      const left = car.dir * this.delta(car.s, car.passUntil);
      if (left <= 0) {
        car.mode = 'drive';
        car.passing = -1;
        car.latTarget = this.laneCentre(car);
      }
    }

    // integrate speed
    car.v = Math.max(0, car.v + a * dt);
    if (car.v === 0 && a < 0) a = 0;
    car.accel = a;
    // integrate position
    const ds = car.v * dt;
    car.s = this.wrap(car.s + car.dir * ds);
    car.odometer += ds;
    // a hit's turn fades as the car drives on
    if (car.yawOff !== 0) {
      car.yawOff *= Math.exp(-ds * TRAFFIC.hitYawFade);
      if (Math.abs(car.yawOff) < 1e-3) car.yawOff = 0;
    }
    this.steerSideways(car, dt, passing ? 0.75 : Math.abs(car.yawOff) > 0.05 ? 0.6 : headOn ? 0.35 : 0.22, headOn ? 2.5 : 0.9);

    car.braking = a < -0.45 || (car.v < 0.3 && leader !== null && car.leaderGap < 15);
    car.hazard = false;
  }

  /** moves the car towards its lateral target, sideways only as fast as its forward speed allows */
  private steerSideways(car: TrafficCarState, dt: number, slope: number, gain = 0.9): void {
    const err = car.latTarget - car.lat;
    const maxRate = slope * car.v;
    let want = Math.max(-maxRate, Math.min(maxRate, err * gain));
    if (Math.abs(err) < 0.01) want = 0;
    const accel = (gain > 1 ? 3 : 1.6) * dt;
    car.latV += Math.max(-accel, Math.min(accel, want - car.latV));
    if (Math.abs(car.latV) > maxRate) car.latV = Math.sign(car.latV) * maxRate;
    car.lat += car.latV * dt;
    const e = this.edge(this.halfWidthOf(car));
    if (car.lat > e) car.lat = e;
    else if (car.lat < -e) car.lat = -e;
  }

  /** Drives round a stopped obstacle if the road ahead is open and the other lane is clear. */
  private tryPass(car: TrafficCarState, obstacle: Body): void {
    const hw = this.halfWidthOf(car);
    const edge = this.edge(hw);
    // the side away from the car's own edge first (that is: into the other lane), then the other
    const sides: (1 | -1)[] = [car.dir === 1 ? -1 : 1, car.dir === 1 ? 1 : -1];
    let target: number | null = null;
    for (const side of sides) {
      const t = side < 0 ? obstacle.lat - obstacle.halfAcross - 0.7 - hw : obstacle.lat + obstacle.halfAcross + 0.7 + hw;
      if (Math.abs(t) <= edge) {
        target = t;
        break;
      }
    }
    if (target === null) return;
    if (this.profile.open[Math.floor(car.s / this.profile.step) % this.profile.count] !== 1) return;
    // clear: nothing else in the band the car will drive through, from a little behind to well ahead
    const me = this.bodies[car.id]!;
    const lo = Math.min(target, car.lat) - hw - 0.4;
    const hi = Math.max(target, car.lat) + hw + 0.4;
    const passLength = car.leaderGap + 2 * obstacle.halfAlong + 2 * me.halfAlong + 6;
    const passTime = passLength / TRAFFIC.passSpeed + 2;
    const check = (b: Body): boolean => {
      if (!b.active || b.id === car.id || b.id === obstacle.id) return true;
      if (b.lat + b.halfAcross < lo || b.lat - b.halfAcross > hi) return true;
      const ahead = car.dir * this.delta(me.s, b.s);
      const towards = Math.max(0, -car.dir * b.vAlong);
      const needAhead = passLength + TRAFFIC.passClearAhead + towards * passTime;
      return ahead < -TRAFFIC.passClearBehind || ahead > needAhead;
    };
    for (const b of this.bodies) if (!check(b)) return;
    if (!check(this.playerBody)) return;
    car.mode = 'pass';
    car.passing = obstacle.id;
    car.latTarget = target;
    car.passUntil = this.wrap(obstacle.s + car.dir * (obstacle.halfAlong + me.halfAlong + 6));
    car.blocked = 0;
    this.counters.passes += 1;
  }

  // ------------------------------------------------------------------------------------------
  // hits
  // ------------------------------------------------------------------------------------------

  /**
   * The player's car hit this car: `impulse` (N·s, world X and Z) is what the contact gave the
   * player's car, at a point. The traffic car gets its share as a slide and a turn.
   */
  hit(id: number, impulseX: number, impulseZ: number, pointX: number, pointZ: number, centreX: number, centreZ: number, playerMass: number): void {
    const car = this.cars[id];
    if (car === undefined) return;
    const info = this.info(car);
    const m = info.massKg;
    // a kinematic body takes the whole impulse; between two real cars it is shared by their masses
    const k = -1 / (m + playerMass);
    const dvx = impulseX * k;
    const dvz = impulseZ * k;
    const f = this.frame(car.s);
    const dAlong = dvx * f.tx + dvz * f.tz;
    const dAcross = dvx * f.rx + dvz * f.rz;
    if (car.mode !== 'hit') {
      car.slideS = car.mode === 'wait' ? 0 : car.dir * car.v;
      car.slideLat = car.latV;
    }
    car.slideS += dAlong;
    car.slideLat += dAcross;
    // the turn: torque of the impulse about the car's centre over its yaw inertia
    const rx = pointX - centreX;
    const rz = pointZ - centreZ;
    const L = info.lengthM;
    const W = info.widthM;
    const inertia = (m * (L * L + W * W)) / 12;
    // yaw about +Y: (r × J)_y = rz Jx - rx Jz; the car gets the opposite of what the player got
    const torque = -(rz * impulseX - rx * impulseZ) * (m / (m + playerMass));
    car.yawRate = Math.max(-1.2, Math.min(1.2, car.yawRate + torque / inertia));
    car.mode = 'hit';
    car.passing = -1;
    car.hazard = true;
    this.counters.hits += 1;
  }

  private readonly f = { tx: 1, tz: 0, rx: 0, rz: 1 };
  private frame(s: number): { tx: number; tz: number; rx: number; rz: number } {
    const smp = this.road.sample(s);
    const h = Math.hypot(smp.tangent.x, smp.tangent.z) || 1;
    this.f.tx = smp.tangent.x / h;
    this.f.tz = smp.tangent.z / h;
    this.f.rx = -this.f.tz;
    this.f.rz = this.f.tx;
    return this.f;
  }

  private slide(car: TrafficCarState, dt: number): void {
    // tyres scrub the slide away
    const sp = Math.hypot(car.slideS, car.slideLat);
    const drop = TRAFFIC.hitDecel * dt;
    if (sp <= drop) {
      car.slideS = 0;
      car.slideLat = 0;
    } else {
      const k = (sp - drop) / sp;
      car.slideS *= k;
      car.slideLat *= k;
    }
    car.yawRate *= Math.exp(-4 * dt);
    car.yawOff = Math.max(-TRAFFIC.hitMaxYaw, Math.min(TRAFFIC.hitMaxYaw, car.yawOff + car.yawRate * dt));
    car.s = this.wrap(car.s + car.slideS * dt);
    car.lat += car.slideLat * dt;
    const e = this.edge(this.halfWidthOf(car));
    if (car.lat > e) {
      car.lat = e;
      car.slideLat = Math.min(0, car.slideLat);
    } else if (car.lat < -e) {
      car.lat = -e;
      car.slideLat = Math.max(0, car.slideLat);
    }
    car.v = Math.max(0, car.dir * car.slideS);
    car.latV = car.slideLat;
    car.accel = -TRAFFIC.hitDecel;
    car.odometer += Math.abs(car.slideS) * dt;
    car.braking = true;
    car.hazard = true;
    if (Math.hypot(car.slideS, car.slideLat) < 0.05 && Math.abs(car.yawRate) < 0.05) {
      car.mode = 'wait';
      car.v = 0;
      car.latV = 0;
      car.yawRate = 0;
      car.timer = TRAFFIC.hitWait[0] + (TRAFFIC.hitWait[1] - TRAFFIC.hitWait[0]) * this.random();
      this.counters.waits += 1;
    }
  }

  private waitStep(car: TrafficCarState, dt: number): void {
    car.timer -= dt;
    car.v = 0;
    car.accel = 0;
    car.braking = true;
    car.hazard = true;
    if (car.timer <= 0) {
      car.mode = 'drive';
      car.hazard = false;
      car.latTarget = this.laneCentre(car);
      car.blocked = 0;
    }
  }

  // ------------------------------------------------------------------------------------------
  // keeping the player company
  // ------------------------------------------------------------------------------------------

  /**
   * Moves cars that are far along the road from the player to places ahead of it, only where the
   * camera cannot see either end of the move. Call every frame; it acts every relocateEvery s.
   */
  relocate(dt: number, player: TrafficPlayer, visible: VisibilityTest, positionOf: (s: number, lat: number, out: Vec3) => Vec3): number {
    this.relocateClock += dt;
    if (this.relocateClock < TRAFFIC.relocateEvery || !player.present) return 0;
    this.relocateClock = 0;
    const pDir: 1 | -1 = player.speedAlong < -1 ? -1 : 1;
    const pSpeed = Math.abs(player.speedAlong);
    let moved = 0;
    for (const car of this.cars) {
      if (car.mode !== 'drive' || car.sinceMoved < 3) continue;
      const along = this.delta(player.distance, car.s); // + = ahead along increasing distance
      if (Math.abs(along) <= TRAFFIC.window) continue;
      positionOf(car.s, car.lat, this.scratch);
      if (visible(this.scratch.x, this.scratch.y, this.scratch.z, 4)) continue;
      // a car going the player's way that the player is not catching goes behind the player
      const sameWay = car.dir === pDir;
      const behind = sameWay && pSpeed < car.cruise - 2;
      for (let attempt = 0; attempt < 6; attempt++) {
        const d = TRAFFIC.placeAhead[0] + (TRAFFIC.placeAhead[1] - TRAFFIC.placeAhead[0]) * this.random();
        const s = this.wrap(player.distance + pDir * (behind ? -d : d));
        if (!this.laneFree(car, s, car.dir)) continue;
        positionOf(s, car.dir * this.laneOffset, this.scratch);
        if (visible(this.scratch.x, this.scratch.y, this.scratch.z, 4)) continue;
        this.putAt(car, s, car.dir);
        moved += 1;
        this.counters.moves += 1;
        break;
      }
    }
    return moved;
  }

  private readonly scratch: Vec3 = { x: 0, y: 0, z: 0 };

  private laneFree(except: TrafficCarState, s: number, dir: 1 | -1): boolean {
    for (const c of this.cars) {
      if (c === except) continue;
      if (Math.abs(this.delta(c.s, s)) < TRAFFIC.placeGap && (c.dir === dir || Math.abs(c.lat - dir * this.laneOffset) < 2.5)) return false;
    }
    return true;
  }

  /**
   * The player's car was put somewhere in one go (a reset): cars standing where it now is are
   * moved along their lane out of its way. Returns how many were moved.
   */
  clearAround(player: TrafficPlayer, radius = 14): number {
    let moved = 0;
    for (const car of this.cars) {
      const along = this.delta(player.distance, car.s);
      if (Math.abs(along) > radius || Math.abs(car.lat - player.lateral) > 3.5) continue;
      const s = this.wrap(player.distance + car.dir * (radius + 8));
      this.putAt(car, s, car.dir);
      car.v = Math.min(car.v, 8);
      moved += 1;
    }
    return moved;
  }

  // ------------------------------------------------------------------------------------------
  // queries
  // ------------------------------------------------------------------------------------------

  /**
   * The nearest car ahead of a vehicle driving towards increasing distance at `distance`, in the
   * corridor `lateral ± halfAcross`: the gap from that vehicle's nose and the car's speed along
   * the road (for the autopilot). Null when none within `reach` metres.
   */
  obstacleAhead(distance: number, lateral: number, halfAcross: number, nose: number, out: TrafficObstacle, reach = 160): TrafficObstacle | null {
    let best = Infinity;
    let speed = 0;
    for (const b of this.bodies) {
      if (Math.abs(b.lat - lateral) >= b.halfAcross + halfAcross + 0.2) continue;
      const ahead = this.delta(distance, b.s) - nose - b.halfAlong;
      if (ahead < -1.5 || ahead > reach) continue;
      if (ahead < best) {
        best = ahead;
        speed = b.vAlong;
      }
    }
    if (best === Infinity) return null;
    out.gap = Math.max(0, best);
    out.speed = speed;
    return out;
  }

  /** the time the simulation has run, s (hazard lights blink on it) */
  get clock(): number {
    return this.time;
  }
}

/** wraps an angle to (-π, π] */
export function wrapAngle(a: number): number {
  let r = a % TAU;
  if (r > Math.PI) r -= TAU;
  else if (r <= -Math.PI) r += TAU;
  return r;
}
