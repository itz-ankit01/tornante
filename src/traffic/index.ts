/**
 * Traffic domain public API: other cars on the road, in both directions.
 *
 *   const traffic = await createTraffic({ scene, physics, road, tier, baseUrl, player: car.spec, ... });
 *   autopilot.setObstacleSource(traffic.obstacleAhead);       // the autopilot follows a slower car
 *   // per fixed step, before the player's car and the world are stepped:
 *   traffic.step(dt, car.state());
 *   // per frame, after the cameras:
 *   traffic.frame(alpha, frameDt, camera, render.headlights);
 *   // after the player's car was put somewhere in one go (reset, restart):
 *   traffic.playerMoved(car.state());
 *
 * `?traffic=0` leaves it out (parseTrafficOption). Vehicles: public/assets/traffic/*.glb, prepared
 * by scripts/traffic/prep_traffic.py (catalogue: traffic.json). Driving: sim.ts; the road's speeds:
 * plan.ts; physics: bodies.ts; drawing: view.ts.
 */
import { Color, Frustum, Matrix4, NoColorSpace, type Object3D, type PerspectiveCamera, type Scene, Sphere, type Texture, TextureLoader, Vector3 } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { PhysicsContext, QualityTierName, RoadPath, Vec3, VehicleState } from '../app/types';
import { createTrafficBodies, type TrafficBodies, type TrafficContact } from './bodies';
import { PAINTS, TRAFFIC, TRAFFIC_VEHICLE_KEYS, type TrafficVehicleInfo, type TrafficVehicleKey, VEHICLE_HABITS } from './config';
import { TrafficDamage, type TrafficDentDraw } from './damage';
import { buildSpeedProfile, type RoadSpan } from './plan';
import { createPose, PoseSolver } from './pose';
import { createTrafficPlayer, type TrafficObstacle, TrafficSim, type TrafficPlayer } from './sim';
import { beginFrame, type CarDraw, finishFrame, LAMP_LEVELS, type PartMeshes, buildPartMeshes, pushFar, pushNear } from './view';

export { TRAFFIC, TRAFFIC_VEHICLE_KEYS, type TrafficVehicleInfo, type TrafficVehicleKey } from './config';
export { buildSpeedProfile, laneRadius, type SpeedProfile, type RoadSpan } from './plan';
export { TrafficSim, createTrafficPlayer, type TrafficCarState, type TrafficPlayer, type TrafficObstacle } from './sim';
export { PoseSolver, createPose, type Pose } from './pose';
export { TRAFFIC_DAMAGE, TrafficDamage, type TrafficDentDraw } from './damage';

/** `?traffic=0|off|false` turns the traffic off; anything else (or nothing) leaves it on. */
export function parseTrafficOption(search: string): boolean {
  const v = (new URLSearchParams(search).get('traffic') ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no');
}

/** What the traffic needs to know about the player's car (its spec has these). */
export interface TrafficPlayerSpec {
  readonly lengthM: number;
  readonly widthM: number;
  readonly wheelbaseM: number;
  readonly frontOverhangM: number;
  readonly rearOverhangM: number;
  readonly massKg: number;
}

export interface TrafficContext {
  readonly scene: Scene;
  readonly physics: PhysicsContext;
  readonly road: RoadPath;
  readonly tier: QualityTierName;
  /** the site's base URL (import.meta.env.BASE_URL) */
  readonly baseUrl: string;
  readonly player: TrafficPlayerSpec;
  /** the player's starting road distance: no car is put closer than this to it at the start */
  readonly spawnDistance: number;
  /** paved half width (one lane) and the shoulder beyond it, m */
  readonly halfWidth: number;
  readonly shoulder: number;
  /** drop of the crowned pavement at its edge, m */
  readonly crownDrop?: number;
  /** 0 in the open … 1 inside a tunnel, by road distance (lamps on and a lower limit inside) */
  readonly enclosureAt?: (distance: number) => number;
  /** the surface a car stands on at a world point (the world's heightAt), for cars pushed off the road */
  readonly groundAt?: (x: number, z: number) => number;
  /** number of cars (default by tier) */
  readonly count?: number;
  /** the vehicles, if their download was started early (preloadTraffic) */
  readonly vehicles?: Promise<TrafficVehicles>;
  readonly random?: () => number;
}

export interface TrafficStats {
  readonly cars: number;
  readonly near: number;
  readonly far: number;
  readonly hits: number;
  readonly passes: number;
  readonly moves: number;
  readonly waits: number;
}

export interface Traffic {
  readonly sim: TrafficSim;
  /** the player as the traffic saw it on the last step */
  readonly player: Readonly<TrafficPlayer>;
  /** per fixed step, before the player's car and the world are stepped */
  step(dt: number, state: VehicleState): void;
  /** per rendered frame */
  frame(alpha: number, dt: number, camera: PerspectiveCamera, headlights: boolean): void;
  /** for the autopilot (`autopilot.setObstacleSource(traffic.obstacleAhead)`) */
  readonly obstacleAhead: (state: VehicleState, distance: number) => TrafficObstacle | null;
  /** the player's car was moved in one go: cars standing where it now is get out of its way */
  playerMoved(state: VehicleState): void;
  /**
   * Traffic on or off while the game runs (a menu switch): off hides every car and takes it out
   * of the physics; on puts the cars back along the road away from the player.
   */
  setEnabled(on: boolean): void;
  readonly enabled: boolean;
  /** dents and broken lamps of each car (visual only; cleared when a car is moved out of sight) */
  readonly damage: TrafficDamage;
  stats(): TrafficStats;
  dispose(): void;
}

interface Catalogue {
  vehicles: Record<string, TrafficVehicleInfo>;
}

/** The traffic's vehicles, loaded (start it early with `preloadTraffic` and hand the promise to createTraffic). */
export type TrafficVehicles = { key: TrafficVehicleKey; info: TrafficVehicleInfo; root: Object3D; paintMask: Texture | null }[];

/** Starts downloading the traffic's vehicles (about 3 MB) so they load alongside the world. */
export function preloadTraffic(baseUrl: string): Promise<TrafficVehicles> {
  const p = loadVehicles(baseUrl);
  p.catch(() => undefined); // reported where it is awaited
  return p;
}

async function loadVehicles(baseUrl: string): Promise<TrafficVehicles> {
  const base = `${baseUrl}assets/traffic/`;
  const response = await fetch(`${base}traffic.json`);
  if (!response.ok) throw new Error(`traffic: ${base}traffic.json ${response.status}`);
  const catalogue = (await response.json()) as Catalogue;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const images = new TextureLoader();
  const keys = TRAFFIC_VEHICLE_KEYS.filter((k) => catalogue.vehicles[k] !== undefined);
  return Promise.all(
    keys.map(async (key) => {
      const info = catalogue.vehicles[key]!;
      const [gltf, paintMask] = await Promise.all([
        loader.loadAsync(base + info.file),
        info.paintMask ? images.loadAsync(base + info.paintMask) : Promise.resolve(null),
      ]);
      if (paintMask !== null) {
        // laid out like the glb's own textures, which are not flipped
        paintMask.flipY = false;
        paintMask.colorSpace = NoColorSpace;
        paintMask.needsUpdate = true;
      }
      return { key, info, root: gltf.scene as unknown as Object3D, paintMask };
    }),
  );
}

/** spans of road where the enclosure is above zero (the tunnels) */
function tunnelSpans(road: RoadPath, enclosureAt: ((d: number) => number) | undefined): RoadSpan[] {
  if (enclosureAt === undefined) return [];
  const spans: RoadSpan[] = [];
  let start = -1;
  for (let d = 0; d <= road.length; d += 2) {
    const inside = enclosureAt(d) > 0;
    if (inside && start < 0) start = d;
    if (!inside && start >= 0) {
      spans.push({ from: start, to: d });
      start = -1;
    }
  }
  if (start >= 0) spans.push({ from: start, to: road.length });
  return spans;
}

const X = { x: 1, y: 0, z: 0 };
function rotate(q: { x: number; y: number; z: number; w: number }, v: Vec3, out: Vec3): Vec3 {
  const cx = q.y * v.z - q.z * v.y, cy = q.z * v.x - q.x * v.z, cz = q.x * v.y - q.y * v.x;
  out.x = v.x + 2 * (q.w * cx + (q.y * cz - q.z * cy));
  out.y = v.y + 2 * (q.w * cy + (q.z * cx - q.x * cz));
  out.z = v.z + 2 * (q.w * cz + (q.x * cy - q.y * cx));
  return out;
}

export async function createTraffic(ctx: TrafficContext): Promise<Traffic> {
  if (!ctx.road.closed) throw new Error('traffic: needs a closed road');
  const loadedVehicles = await (ctx.vehicles ?? loadVehicles(ctx.baseUrl));
  if (loadedVehicles.length === 0) throw new Error('traffic: no vehicles');
  const infos = loadedVehicles.map((v) => v.info);
  const keys = loadedVehicles.map((v) => v.key);
  const random = ctx.random ?? Math.random;
  const profile = buildSpeedProfile(ctx.road, {
    laneOffset: ctx.halfWidth * TRAFFIC.laneShare,
    latAccel: TRAFFIC.latAccel,
    planDecel: TRAFFIC.planDecel,
    roadLimit: TRAFFIC.roadLimit,
    tunnelLimit: TRAFFIC.tunnelLimit,
    tunnels: tunnelSpans(ctx.road, ctx.enclosureAt),
  });
  const count = ctx.count ?? TRAFFIC.count[ctx.tier];
  const sim = new TrafficSim({
    road: ctx.road,
    profile,
    vehicles: infos,
    weights: keys.map((k) => VEHICLE_HABITS[k].weight),
    cruise: keys.map((k) => VEHICLE_HABITS[k].cruise),
    accel: keys.map((k) => VEHICLE_HABITS[k].accel),
    count,
    paints: PAINTS,
    random,
    halfWidth: ctx.halfWidth,
    shoulder: ctx.shoulder,
  });
  sim.place(ctx.spawnDistance);

  // linear paint per car
  const paintLinear = new Float32Array(count * 3);
  const c = new Color();
  for (let i = 0; i < count; i++) {
    c.setRGB(sim.paint[i * 3]!, sim.paint[i * 3 + 1]!, sim.paint[i * 3 + 2]!).convertSRGBToLinear();
    paintLinear[i * 3] = c.r;
    paintLinear[i * 3 + 1] = c.g;
    paintLinear[i * 3 + 2] = c.b;
  }

  // drawing
  const perType = keys.map((_, t) => sim.cars.filter((car) => car.vehicle === t).length);
  const parts: PartMeshes[] = loadedVehicles.map((v, t) => buildPartMeshes(ctx.scene, v.root, v.key, v.info, Math.max(1, perType[t]!), v.paintMask));
  // until the first frame, one instance of every part stands far below the ground so that the
  // renderer's precompile builds every pipeline (nothing appears later with a stall)
  {
    const hidden: CarDraw = { x: 0, y: -2000, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, r: 0.5, g: 0.5, b: 0.5, head: 0, tail: 0, brake: 0, indicator: 0, spin: 0, steer: 0, dentX: 0, dentY: 0, dentZ: 0, dentR: 0, pushX: 0, pushY: 0, pushZ: 0, brokenFL: 0, brokenFR: 0, brokenRL: 0, brokenRR: 0 };
    for (const p of parts) {
      beginFrame(p);
      pushNear(p, hidden);
      pushFar(p, hidden);
      finishFrame(p);
    }
  }

  // physics
  const bodies: TrafficBodies = createTrafficBodies(ctx.physics, infos, sim.cars.map((car) => car.vehicle));
  const poses = new PoseSolver(ctx.road, ctx.halfWidth, ctx.crownDrop ?? 0, ctx.groundAt);
  const pose = createPose();
  const contact: TrafficContact = { impulseX: 0, impulseZ: 0, pointX: 0, pointY: 0, pointZ: 0, size: 0 };

  // the player
  const spec = ctx.player;
  const front = spec.wheelbaseM / 2 + spec.frontOverhangM;
  const rear = spec.wheelbaseM / 2 + spec.rearOverhangM;
  const player = createTrafficPlayer();
  player.massKg = spec.massKg;
  let hint: number | undefined;
  const fwd: Vec3 = { x: 1, y: 0, z: 0 };
  const updatePlayer = (state: VehicleState): void => {
    const p = state.position;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) {
      player.present = false;
      return;
    }
    rotate(state.quaternion, X, fwd);
    // the middle of the car's length, not its origin (mid-wheelbase)
    const shift = (front - rear) / 2;
    const cx = p.x + fwd.x * shift, cz = p.z + fwd.z * shift;
    const near = ctx.road.closest({ x: cx, y: p.y, z: cz }, hint);
    hint = near.distance;
    const f = poses.frameAt(near.distance);
    player.present = true;
    player.x = p.x;
    player.y = p.y;
    player.z = p.z;
    player.distance = near.distance;
    player.lateral = near.lateral;
    const v = state.linearVelocity;
    player.speedAlong = v.x * f.tx + v.z * f.tz;
    player.speedAcross = v.x * f.rx + v.z * f.rz;
    const h = Math.hypot(fwd.x, fwd.z) || 1;
    player.facing = (fwd.x * f.tx + fwd.z * f.tz) / h;
    const cos = Math.abs(player.facing);
    const sin = Math.abs((fwd.x * f.rx + fwd.z * f.rz) / h);
    const hl = (front + rear) / 2, hw = spec.widthM / 2;
    player.halfAlong = cos * hl + sin * hw;
    player.halfAcross = sin * hl + cos * hw;
  };

  const placeBodies = (): void => {
    for (const car of sim.cars) {
      poses.solve(car.s, car.lat, car.dir, laneYaw(car), 0, 0, pose);
      bodies.move(car.id, pose, car.jumped);
    }
  };
  const laneYaw = (car: TrafficSim['cars'][number]): number => -car.dir * Math.atan2(car.latV, Math.max(car.v, 1.5)) + car.yawOff;
  placeBodies();

  // the autopilot's question: the nearest car ahead in its lane
  const obstacle: TrafficObstacle = { gap: 0, speed: 0 };
  let enabled = true;
  const obstacleAhead = (state: VehicleState, distance: number): TrafficObstacle | null => {
    if (!player.present || !enabled) return null;
    void state;
    return sim.obstacleAhead(distance, player.lateral, Math.max(player.halfAcross, spec.widthM / 2), front, obstacle);
  };

  // drawing state
  const n = sim.cars.length;
  const nearFlag = new Uint8Array(n);
  const pitchVis = new Float32Array(n);
  const rollVis = new Float32Array(n);
  const draw: CarDraw = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, r: 0, g: 0, b: 0, head: 0, tail: 0, brake: 0, indicator: 0, spin: 0, steer: 0, dentX: 0, dentY: 0, dentZ: 0, dentR: 0, pushX: 0, pushY: 0, pushZ: 0, brokenFL: 0, brokenFR: 0, brokenRL: 0, brokenRR: 0 };
  // what each car looks like after the player's car hit it (cleared when the car is moved out of sight)
  const damage = new TrafficDamage(sim.cars.map((car) => infos[car.vehicle]!));
  const lastMoved = new Float32Array(n);
  const dentDraw: TrafficDentDraw = { cx: 0, cy: 0, cz: 0, r: 0, px: 0, py: 0, pz: 0 };
  const hitPoint = { x: 0, y: 0, z: 0 };
  const frustum = new Frustum();
  const projView = new Matrix4();
  const camPos = { x: 0, y: 0, z: 0 };
  const sphere = new Sphere(new Vector3(), 4);
  const visible = (x: number, y: number, z: number, radius: number): boolean => {
    const d = Math.hypot(x - camPos.x, y - camPos.y, z - camPos.z);
    if (d < TRAFFIC.hideDistance) return true;
    sphere.center.set(x, y, z);
    sphere.radius = radius;
    return frustum.intersectsSphere(sphere);
  };
  const positionOf = (s: number, lat: number, out: Vec3): Vec3 => poses.position(s, lat, out);
  let nearNow = 0;
  let farNow = 0;
  let disposed = false;

  const handle: Traffic = {
    sim,
    player,
    obstacleAhead,
    get enabled() {
      return enabled;
    },
    damage,
    setEnabled(on) {
      if (disposed || on === enabled) return;
      enabled = on;
      if (on) {
        // back along the road, well away from the player (the menu is open while this happens)
        if (player.present) sim.place(player.distance, TRAFFIC.hideDistance + 40);
        damage.clearAll();
        placeBodies();
      } else {
        pose.x = 0;
        pose.z = 0;
        pose.qx = 0; pose.qy = 0; pose.qz = 0; pose.qw = 1;
        for (const car of sim.cars) {
          pose.y = -1000 - car.id * 10;
          bodies.move(car.id, pose, true);
        }
        for (const p of parts) {
          beginFrame(p);
          finishFrame(p);
        }
      }
    },
    step(dt, state) {
      if (disposed || !enabled) return;
      updatePlayer(state);
      // contacts of the last world step: the player's car hitting a car
      if (player.present) {
        for (const car of sim.cars) {
          if (Math.abs(sim.delta(player.distance, car.s)) > 12) continue;
          const hit = bodies.contact(car.id, contact);
          if (hit === null || hit.size < 120) continue;
          poses.solve(car.s, car.lat, car.dir, laneYaw(car), 0, 0, pose);
          const info = infos[car.vehicle]!;
          const mid = (info.frontM - info.rearM) / 2;
          sim.hit(car.id, hit.impulseX, hit.impulseZ, hit.pointX, hit.pointZ, pose.x + pose.fx * mid, pose.z + pose.fz * mid, spec.massKg);
          // what it looks like: a dent where it was hit, broken lamps at that corner
          hitPoint.x = hit.pointX;
          hitPoint.y = hit.pointY;
          hitPoint.z = hit.pointZ;
          damage.noteHit(car.id, hit.impulseX, hit.impulseZ, hitPoint, pose);
        }
      }
      sim.step(dt, player);
      placeBodies();
    },
    frame(alpha, dt, camera, headlights) {
      if (disposed || !enabled) return;
      camPos.x = camera.position.x;
      camPos.y = camera.position.y;
      camPos.z = camera.position.z;
      projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projView);
      sim.relocate(dt, player, visible, positionOf);
      for (const p of parts) beginFrame(p);
      nearNow = 0;
      farNow = 0;
      const blink = Math.floor(sim.clock * 1.5 * 2) % 2 === 0;
      const smooth = 1 - Math.exp(-dt / 0.25);
      for (const car of sim.cars) {
        const i = car.id;
        const a = car.jumped ? 1 : alpha;
        const s = car.jumped ? car.s : car.prevS + sim.delta(car.prevS, car.s) * a;
        const lat = car.prevLat + (car.lat - car.prevLat) * a;
        const yawOff = car.prevYawOff + (car.yawOff - car.prevYawOff) * a;
        const yaw = -car.dir * Math.atan2(car.latV, Math.max(car.v, 1.5)) + yawOff;
        // body motion: the nose dips under braking, the body leans out of a bend
        const f = poses.frameAt(s);
        const latAccel = car.v * car.v * car.dir * f.curvature;
        pitchVis[i] = pitchVis[i]! + (Math.max(-0.03, Math.min(0.02, car.accel * 0.0055)) - pitchVis[i]!) * smooth;
        rollVis[i] = rollVis[i]! + (Math.max(-0.035, Math.min(0.035, latAccel * 0.011)) - rollVis[i]!) * smooth;
        poses.solve(s, lat, car.dir, yaw, pitchVis[i]!, rollVis[i]!, pose);
        const info = infos[car.vehicle]!;
        draw.x = pose.x;
        draw.y = pose.y;
        draw.z = pose.z;
        draw.qx = pose.qx;
        draw.qy = pose.qy;
        draw.qz = pose.qz;
        draw.qw = pose.qw;
        draw.r = paintLinear[i * 3]!;
        draw.g = paintLinear[i * 3 + 1]!;
        draw.b = paintLinear[i * 3 + 2]!;
        const enclosed = (ctx.enclosureAt?.(s) ?? 0) > 0.15;
        const lightsOn = headlights || enclosed;
        draw.head = lightsOn ? LAMP_LEVELS.headNight : LAMP_LEVELS.headDay;
        draw.tail = lightsOn ? LAMP_LEVELS.tail : 0;
        draw.brake = car.braking ? LAMP_LEVELS.brake : 0;
        draw.indicator = car.hazard && blink ? LAMP_LEVELS.indicator : 0;
        draw.spin = (car.odometer - car.v * dt * (1 - a)) / info.wheelRadiusM;
        draw.steer = Math.max(-0.6, Math.min(0.6, Math.atan(info.wheelbaseM * pose.curvature) - car.dir * Math.atan2(car.latV, Math.max(car.v, 2)) * 0.8));
        // a car moved out of sight to somewhere new is another car: no dents
        if (car.sinceMoved < (lastMoved[i] as number)) damage.clear(i);
        lastMoved[i] = car.sinceMoved;
        damage.worldDent(i, pose, dentDraw);
        draw.dentX = dentDraw.cx;
        draw.dentY = dentDraw.cy;
        draw.dentZ = dentDraw.cz;
        draw.dentR = dentDraw.r;
        draw.pushX = dentDraw.px;
        draw.pushY = dentDraw.py;
        draw.pushZ = dentDraw.pz;
        draw.brokenFL = damage.lamps[i * 4] as number;
        draw.brokenFR = damage.lamps[i * 4 + 1] as number;
        draw.brokenRL = damage.lamps[i * 4 + 2] as number;
        draw.brokenRR = damage.lamps[i * 4 + 3] as number;
        const d = Math.hypot(pose.x - camPos.x, pose.y - camPos.y, pose.z - camPos.z);
        const near = nearFlag[i] === 1 ? d < TRAFFIC.nearDistance + TRAFFIC.nearHysteresis : d < TRAFFIC.nearDistance;
        nearFlag[i] = near ? 1 : 0;
        const pm = parts[car.vehicle]!;
        if (near) {
          pushNear(pm, draw);
          nearNow += 1;
        } else {
          pushFar(pm, draw);
          farNow += 1;
        }
      }
      for (const p of parts) finishFrame(p);
    },
    playerMoved(state) {
      if (disposed || !enabled) return;
      updatePlayer(state);
      if (player.present && sim.clearAround(player) > 0) placeBodies();
    },
    stats() {
      return { cars: n, near: nearNow, far: farNow, hits: sim.counters.hits, passes: sim.counters.passes, moves: sim.counters.moves, waits: sim.counters.waits };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      bodies.dispose();
      for (const p of parts) {
        for (const m of [...p.near, p.wheel, p.far]) {
          if (m === null) continue;
          m.removeFromParent();
          m.dispose();
        }
      }
    },
  };

  // dev and e2e builds: the live traffic for tools (dev/traffic) and the console
  // (written the way src/main.ts gates its hooks, so a production build drops the whole block)
  if ((import.meta.env.DEV || import.meta.env.MODE === 'e2e') && typeof window !== 'undefined') {
    Object.defineProperty(window, '__stradaTraffic', { value: handle, configurable: true });
  }
  return handle;
}
