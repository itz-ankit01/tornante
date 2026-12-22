// Off the road and into the wood, on the lake's real colliders (dev/car/lab/lakeworld.ts with the
// planting): from many places round the loop, on both sides, the M4 runs up to a speed on its
// lane, turns off the road at an angle and holds that line with W held, as a player driving into
// the woods by hand. Every stop is recorded (speed, wheels down, revs, gear, pedal and torque
// actually delivered, traction and stability control, slip, what the body touches, its height
// over the ground, the slope). Then the driver tries to get out as a person would: back up with
// the wheel turned, drive for the road, and again, for up to a minute.
//   dev/car/lab/run.sh offwood
//   OW_TIER=medium OW_TERRAIN=game|full OW_STEP=200 OW_SPEEDS=20,50,80 OW_ANGLE=35 OW_MODE=comfort
//   OW_START=1230 OW_SIDE=1 OW_SPEED=50 (one run, with a timeline)   OW_WOOD=25 (s of W held in the wood)
import { beforeAll, it } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type Vec3 } from '../../../src/app/types';
import { rotate, rotateInv } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle, type Vehicle } from '../../../src/car/vehicle';
import { type LakeLab, lakePhysics } from './lakeworld';
import { init, m4Spec } from './rig';
import { env } from './scrape';

beforeAll(init);

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const deg = (r: number): number => (r * 180) / Math.PI;
const f1 = (x: number): string => x.toFixed(1);
const f2 = (x: number): string => x.toFixed(2);

interface Touch { kind: string; impulse: number; n: Vec3; p: Vec3; size: string }

/** What the car's body is touching after the latest world step, strongest first (chassis frame). */
function touches(lab: LakeLab, car: Vehicle): Touch[] {
  const { world } = lab.physics;
  const q = car.body.rotation();
  const byOther = new Map<number, Touch>();
  for (let c = 0; c < car.body.numColliders(); c++) {
    const mine = car.body.collider(c);
    const off = mine.translationWrtParent() ?? { x: 0, y: 0, z: 0 };
    world.contactPairsWith(mine, (other) => {
      world.contactPair(mine, other, (m, flipped) => {
        const n = m.normal();
        const sg = flipped ? 1 : -1;
        const nl = rotateInv(q, { x: sg * n.x, y: sg * n.y, z: sg * n.z });
        for (let k = 0; k < m.numContacts(); k++) {
          const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
          if (!lp) continue;
          const J = m.contactImpulse(k);
          const dist = m.contactDist(k);
          if (dist > 0.02 && J <= 0) continue;
          let t = byOther.get(other.handle);
          if (!t) {
            const rec = lab.floraOf(other.handle);
            let size = '';
            if (rec) {
              const tr = other.translation();
              const st = other.shapeType();
              const S = lab.physics.RAPIER.ShapeType;
              if (st === S.Cylinder) size = `r ${f2(other.radius())} top ${f2(tr.y + other.halfHeight() - lab.lake.surface(tr.x, tr.z))}`;
              else if (st === S.Cuboid) { const h = other.halfExtents(); if (h) size = `box ${f2(h.x * 2)}×${f2(h.z * 2)} top ${f2(tr.y + h.y - lab.lake.surface(tr.x, tr.z))}`; }
            }
            t = { kind: lab.kindOf(other.handle) ?? 'other', impulse: 0, n: nl, p: { x: lp.x + off.x, y: lp.y + off.y, z: lp.z + off.z }, size };
            byOther.set(other.handle, t);
          }
          t.impulse += J;
        }
      });
    });
  }
  return [...byOther.values()].sort((a, b) => b.impulse - a.impulse);
}

it('offwood', () => {
  const tier = (env('OW_TIER') ?? 'medium') as 'low' | 'medium' | 'high';
  const terrain = (env('OW_TERRAIN') ?? 'game') as 'game' | 'full';
  const t0 = Date.now();
  const lab = lakePhysics({ tier, flora: env('OW_FLORA') !== '0', terrain });
  const { physics, lake } = lab;
  const road = lake.road;
  const spec = m4Spec();
  const mode = (env('OW_MODE') ?? 'comfort') as DriveModeId;
  const car = createVehicle(physics, road, lake.spawnDistance, { spec, mode });
  const setupMs = Date.now() - t0;
  const speeds = (env('OW_SPEEDS') ?? '20,50,80').split(',').map(Number);
  const angle = (Number(env('OW_ANGLE') ?? 35) * Math.PI) / 180;
  const woodSeconds = Number(env('OW_WOOD') ?? 25);
  const stepM = Number(env('OW_STEP') ?? 200);
  const only = env('OW_START');
  const onlySide = env('OW_SIDE');
  const onlySpeed = env('OW_SPEED');
  const trace = only !== undefined || env('OW_POSE') !== undefined;
  const weight = spec.massKg * 9.81;
  const rows: string[] = [];
  let stepMs = 0, stepCount = 0;
  const ray = new physics.RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  /** height of the body origin over what is under it, and the slope there along the car's heading (rad, + = uphill ahead) */
  const under = (p: Vec3, fwd: Vec3): { height: number; slope: number; cross: number; what: string } => {
    ray.origin = { x: p.x, y: p.y + 3, z: p.z };
    const hit = physics.world.castRayAndGetNormal(ray, 60, true, undefined, undefined, undefined, car.body);
    if (!hit) return { height: Infinity, slope: 0, cross: 0, what: 'nothing' };
    const n = hit.normal;
    const fl = Math.hypot(fwd.x, fwd.z) || 1;
    const fx = fwd.x / fl, fz = fwd.z / fl;
    // slope along the heading: rise per metre = −(n·f_h)/n.y
    const along = -(n.x * fx + n.z * fz) / Math.max(n.y, 1e-3);
    const acrossS = -(n.x * -fz + n.z * fx) / Math.max(n.y, 1e-3);
    return { height: hit.timeOfImpact - 3, slope: Math.atan(along), cross: Math.atan(acrossS), what: lab.kindOf(hit.collider.handle) ?? '?' };
  };

  type Outcome = { depth: number; stopped: boolean; cause: string; detail: string; tWood: number; back: number | null; fell: boolean; tries: number; rolled: boolean; pose: number[] };
  const results: { start: number; side: number; speed: number; o: Outcome }[] = [];

  /** Back up with the wheel turned, then drive for the road; again whenever blocked, for up to OW_BACK seconds. */
  const getBack = (stopped: boolean, now: () => number, step: (c: Controls) => void, hint0: number | undefined, timeline: string[]): { back: number | null; tries: number; fell: boolean; rolled: boolean; t?: number } => {
    let hint = hint0;
    const heading = (): number => { const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 }); return Math.atan2(-f.z, f.x); };
    let back: number | null = null;
    let tries = 0;
    let fell = false;
    let rolled = false;
    const tBack = now();
    let phase: 'reverse' | 'forward' = stopped ? 'reverse' : 'forward';
    let tPhase = now();
    let slowFor = 0;
    let lastErr = 0;
    while (now() - tBack < Number(env('OW_BACK') ?? 45)) {
      const t = now();
      const s = car.state();
      const fix = road.closest(s.position, hint);
      hint = fix.distance;
      const hw = road.sample(fix.distance).halfWidth;
      if (Math.abs(fix.lateral) < hw - 1) { back = t - tBack; break; }
      const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
      const tan = road.sample(fix.distance).tangent;
      const dir = f.x * tan.x + f.z * tan.z >= 0 ? 1 : -1;
      const aim = road.sample(fix.distance + dir * 10).position;
      const err = wrap(Math.atan2(-(aim.z - s.position.z), aim.x - s.position.x) - heading());
      lastErr = err;
      let c: Controls;
      if (phase === 'reverse') {
        c = { ...NEUTRAL_CONTROLS, brake: 1, steer: -Math.sign(lastErr || 1) };
        if (t - tPhase > 3.5) { phase = 'forward'; tPhase = t; slowFor = 0; }
      } else {
        c = { ...NEUTRAL_CONTROLS, throttle: 1, steer: clamp(2.2 * err, -1, 1) };
        if (Math.abs(s.speedMps) < 0.5) slowFor += PHYSICS_DT; else slowFor = 0;
        if (t - tPhase > 1 && slowFor > 1.5) { phase = 'reverse'; tPhase = t; tries++; }
      }
      step(c);
      const s1 = car.state();
      if (trace && Math.round(now() / PHYSICS_DT) % 30 === 0) {
        const tm = car.telemetry();
        const u = under(s1.position, rotate(s1.quaternion, { x: 1, y: 0, z: 0 }));
        const tt = touches(lab, car).slice(0, 2).map((x) => `${x.kind}${x.size ? `(${x.size})` : ''} J${x.impulse.toFixed(0)} n(${f2(x.n.x)},${f2(x.n.y)},${f2(x.n.z)}) at (${f2(x.p.x)},${f2(x.p.y)},${f2(x.p.z)})`).join(', ');
        timeline.push(`    back ${phase} t ${f1(now())} lat ${f1(fix.lateral)} v ${f1(tm.speedKmh)} km/h g${tm.gear} ${tm.rpm.toFixed(0)} rpm thr ${f2(tm.throttle)} brk ${f2(tm.brake)} load ${f2(tm.engineLoad)} tc ${tm.tc ? 1 : 0} steer ${f2(c.steer)} err ${f1(deg(err))}° wheels ${tm.wheelsInContact} loads ${tm.wheelLoad.map((l) => (l / 1000).toFixed(1)).join('/')} kN slip ${tm.wheelSlipRatio.map(f2).join('/')} surf ${tm.wheelSurface.map((x) => x[0]).join('')} h ${f2(u.height)} slope ${f1(deg(u.slope))}° across ${f1(deg(u.cross))}° ${tt}`);
      }
      if (s1.position.y < lake.surface(s1.position.x, s1.position.z) - 3) { fell = true; break; }
      // on its side or roof: the game puts the car back on the road (app/boot.ts recovery, 'flipped')
      if (rotate(s1.quaternion, { x: 0, y: 1, z: 0 }).y < 0.3) { rolled = true; break; }
    }
    return { back, tries, fell, rolled, t: now() };
  };

  const drive = (start: number, side: 1 | -1, speedKmh: number): Outcome | null => {
    const target = speedKmh / 3.6;
    const runUp = Math.max(25, target * 4.5);
    const from = road.wrap(start - runUp);
    car.resetTo(from);
    let hint: number | undefined = from;
    let t = 0;
    const step = (c: Controls): void => { const a = performance.now(); car.step(c, PHYSICS_DT); physics.step(); stepMs += performance.now() - a; stepCount++; t += PHYSICS_DT; };
    const heading = (): number => { const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 }); return Math.atan2(-f.z, f.x); };
    const roadHeading = (d: number): number => { const s = road.sample(d); return Math.atan2(-s.tangent.z, s.tangent.x); };
    // 1. run up on the lane (pure pursuit on the lane centre, a speed loop on the pedal)
    let integral = 0.3;
    for (let i = 0; i < Math.round(12 / PHYSICS_DT); i++) {
      const s = car.state();
      const fix = road.closest(s.position, hint);
      hint = fix.distance;
      const aim = road.sample(fix.distance + 6 + s.speedMps * 0.6);
      const lane = road.sample(fix.distance + 6 + s.speedMps * 0.6).halfWidth / 2;
      const px = aim.position.x + aim.right.x * lane, pz = aim.position.z + aim.right.z * lane;
      const want = Math.atan2(-(pz - s.position.z), px - s.position.x);
      const err = target - s.speedMps;
      integral = clamp(integral + err * 0.4 * PHYSICS_DT, 0, 1);
      step({ ...NEUTRAL_CONTROLS, throttle: clamp(integral + err * 0.5, 0, 1), steer: clamp(2.2 * wrap(want - heading()), -1, 1) });
      // turn off once past the start (the run-up is long enough to be at speed by then)
      const along = road.wrap(fix.distance - start);
      if (along < 40) break;
    }
    // 2. turn off and hold the line into the wood with W held
    const desired = roadHeading(hint ?? start) - side * angle;
    let depth = 0;
    let offRoad = false;
    let slowFor = 0;
    let tOff = -1;
    let stopped = false;
    let cause = 'drove on';
    let detail = '';
    let fell = false;
    const timeline: string[] = [];
    const tEnd = t + woodSeconds + 8;
    while (t < tEnd) {
      const s = car.state();
      const fix = road.closest(s.position, hint);
      hint = fix.distance;
      const off = Math.abs(fix.lateral) - road.sample(fix.distance).halfWidth;
      if (!offRoad && off > 0.5) { offRoad = true; tOff = t; }
      const err = target - s.speedMps;
      integral = clamp(integral + err * 0.4 * PHYSICS_DT, 0, 1);
      const throttle = offRoad ? 1 : clamp(integral + err * 0.5, 0, 1);
      step({ ...NEUTRAL_CONTROLS, throttle, steer: clamp(2.2 * wrap(desired - heading()), -1, 1) });
      const s1 = car.state();
      if (s1.position.y < lake.surface(s1.position.x, s1.position.z) - 3) { fell = true; cause = lake.land.heightAt(s1.position.x, s1.position.z) < lake.level - 2 ? 'went into the lake' : 'fell through the ground'; stopped = true; break; }
      if (offRoad) depth = Math.max(depth, off);
      if (trace && Math.round(t / PHYSICS_DT) % 30 === 0) {
        const tm = car.telemetry();
        const u = under(s1.position, rotate(s1.quaternion, { x: 1, y: 0, z: 0 }));
        const tt = touches(lab, car).slice(0, 2).map((x) => `${x.kind}${x.size ? `(${x.size})` : ''} J${x.impulse.toFixed(0)}`).join(', ');
        timeline.push(`    t ${f1(t)} off ${f1(off)} m v ${f1(tm.speedKmh)} km/h g${tm.gear} ${tm.rpm.toFixed(0)} rpm thr ${f2(tm.throttle)} load ${f2(tm.engineLoad)} tc ${tm.tc ? 1 : 0} esc ${tm.esc ? 1 : 0} wheels ${tm.wheelsInContact} slip ${tm.wheelSlipRatio.map(f2).join('/')} surf ${tm.wheelSurface.map((x) => x[0]).join('')} h ${f2(u.height)} slope ${f1(deg(u.slope))}° ${tt}`);
      }
      if (offRoad && Math.abs(s1.speedMps) < 0.5) slowFor += PHYSICS_DT; else slowFor = 0;
      if (offRoad && slowFor >= 1.5) {
        stopped = true;
        // what holds it?
        const tm = car.telemetry();
        const u = under(s1.position, rotate(s1.quaternion, { x: 1, y: 0, z: 0 }));
        const tt = touches(lab, car);
        const load = tm.wheelLoad.reduce((a, b) => a + b, 0);
        const solid = tt.filter((x) => x.kind !== 'ground' && x.kind !== 'verge' && x.kind !== 'terrain' && x.impulse > 1);
        const floor = tt.filter((x) => x.p.y < 0.35 && x.impulse > 1);
        const front = solid.find((x) => x.n.x < -0.3);
        if (front) cause = `blocked by ${front.kind}${front.size ? ` (${front.size})` : ''}`;
        else if (floor.length > 0 && load < 0.75 * weight) cause = `beached on ${floor[0]!.kind}${floor[0]!.size ? ` (${floor[0]!.size})` : ''}`;
        else if (solid.length > 0) cause = `held by ${solid[0]!.kind}${solid[0]!.size ? ` (${solid[0]!.size})` : ''}`;
        else if (tm.wheelsInContact < 3) cause = `wheels off the ground (${tm.wheelsInContact} down)`;
        else cause = `no drive (slope ${f1(deg(u.slope))}°)`;
        detail = `v ${f2(tm.speedMps)} m/s, ${tm.wheelsInContact} wheels down, load ${(load / weight * 100).toFixed(0)} % of weight, g${tm.gear} ${tm.rpm.toFixed(0)} rpm, pedal ${f2(tm.throttle)}, engine load ${f2(tm.engineLoad)}, tc ${tm.tc ? 'on' : 'off'}, esc ${tm.esc ? 'on' : 'off'}, slip ${tm.wheelSlipRatio.map(f2).join('/')}, surf ${tm.wheelSurface.map((x) => x[0]).join('')}, body ${f2(u.height)} m over ${u.what}, slope ${f1(deg(u.slope))}° across ${f1(deg(u.cross))}°, touching ${tt.slice(0, 3).map((x) => `${x.kind}${x.size ? `(${x.size})` : ''} J${x.impulse.toFixed(0)} n(${f2(x.n.x)},${f2(x.n.y)},${f2(x.n.z)}) at (${f2(x.p.x)},${f2(x.p.y)},${f2(x.p.z)})`).join('; ') || 'nothing'}`;
        break;
      }
      if (offRoad && t - tOff > woodSeconds) break;
    }
    if (tOff < 0) return null; // never left the road (a rail or a wall in the way)
    const tWood = t - tOff;
    // 3. get back to the road
    const q0 = car.body.rotation(), p0 = car.body.translation();
    const pose = [p0.x, p0.y, p0.z, q0.x, q0.y, q0.z, q0.w].map((v) => Number(v.toFixed(4)));
    const g = fell ? { back: null, tries: 0, fell: true, rolled: false } : getBack(stopped, () => t, step, hint, timeline);
    t = g.t ?? t;
    if (trace) rows.push(...timeline);
    return { depth, stopped, cause, detail, tWood, back: g.back, fell: g.fell, tries: g.tries, rolled: g.rolled, pose };
  };

  const poseEnv = env('OW_POSE');
  if (poseEnv) {
    // a return attempt from a recorded pose: the car is put there at rest, settles, then tries to get back
    const [px, py, pz, qx, qy, qz, qw] = JSON.parse(poseEnv) as number[];
    const fix = road.closest({ x: px!, y: py!, z: pz! });
    car.resetTo(fix.distance);
    car.body.setTranslation({ x: px!, y: py! + 0.02, z: pz! }, true);
    car.body.setRotation({ x: qx!, y: qy!, z: qz!, w: qw! }, true);
    let t = 0;
    const step = (c: Controls): void => { car.step(c, PHYSICS_DT); physics.step(); t += PHYSICS_DT; };
    for (let i = 0; i < Math.round(1.5 / PHYSICS_DT); i++) step({ ...NEUTRAL_CONTROLS });
    const timeline: string[] = [];
    const g = getBack(true, () => t, step, fix.distance, timeline);
    console.log([...timeline, `from pose: back on the road ${g.back === null ? (g.fell ? 'never (fell)' : g.rolled ? 'never (rolled)' : 'NEVER') : `in ${f1(g.back)} s`} (${g.tries} retries)`].join('\n'));
    return;
  }

  for (const speed of speeds) {
    if (onlySpeed && Number(onlySpeed) !== speed) continue;
    for (let start = only ? Number(only) : 100; only ? start === Number(only) : start < road.length - 50; start += stepM) {
      for (const side of [1, -1] as const) {
        if (onlySide && Number(onlySide) !== side) continue;
        const o = drive(start, side, speed);
        if (!o) { rows.push(`${String(speed).padStart(3)} km/h ${String(start).padStart(4)} m ${side > 0 ? 'R' : 'L'}: never left the road`); continue; }
        results.push({ start, side, speed, o });
        rows.push(`${String(speed).padStart(3)} km/h ${String(start).padStart(4)} m ${side > 0 ? 'R' : 'L'}: ${o.stopped ? 'STOP' : 'ok  '} after ${f1(o.tWood)} s, ${f1(o.depth)} m in; ${o.cause}; back on the road ${o.back === null ? (o.fell ? 'never (fell)' : o.rolled ? 'never (rolled over on the way)' : 'NEVER') : `in ${f1(o.back)} s`} (${o.tries} retries)${o.detail ? `\n      ${o.detail}` : ''}${o.back === null && !o.fell && !o.rolled ? `\n      pose ${JSON.stringify(o.pose)}` : ''}`);
      }
    }
  }
  const n = results.length;
  const stops = results.filter((r) => r.o.stopped);
  const byCause = new Map<string, number>();
  for (const r of stops) {
    const key = r.o.cause.replace(/ \(.*\)$/, '').replace(/\(slope.*$/, '');
    byCause.set(key, (byCause.get(key) ?? 0) + 1);
  }
  const backs = results.map((r) => r.o.back).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const depths = results.map((r) => r.o.depth).sort((a, b) => a - b);
  const median = (a: number[]): number => (a.length ? a[Math.floor(a.length / 2)]! : NaN);
  rows.push(`M4 ${mode}, tier ${tier}, terrain ${terrain}, ${lab.floraColliders} flora colliders, ${lake.boxes.length} kit boxes (world built in ${(setupMs / 1000).toFixed(1)} s)${lab.terrainStats ? `; ${lab.terrainStats}` : ''}; ${f2(stepMs / Math.max(1, stepCount))} ms a step (car + world, shared machine)`);
  rows.push(`${n} runs: stopped in the wood ${stops.length} (${[...byCause].map(([k, v]) => `${k}: ${v}`).join(', ')}); fell ${results.filter((r) => r.o.fell).length}`);
  const never = results.filter((r) => r.o.back === null && !r.o.fell && !r.o.rolled);
  const neverBy = new Map<string, number>();
  for (const r of never) { const key = r.o.cause.replace(/ \(.*\)$/, '').replace(/\(slope.*$/, ''); neverBy.set(key, (neverBy.get(key) ?? 0) + 1); }
  rows.push(`never back (not fallen, not rolled): ${never.length} (${[...neverBy].map(([k, v]) => `${k}: ${v}`).join(', ')}); rolled over on the way back ${results.filter((r) => r.o.rolled).length}`);
  rows.push(`depth into the wood: median ${f1(median(depths))} m, max ${f1(depths[depths.length - 1] ?? NaN)} m; back on the road: ${backs.length} of ${n}, median ${f1(median(backs))} s, worst ${f1(backs[backs.length - 1] ?? NaN)} s`);
  console.log(rows.join('\n'));
});
