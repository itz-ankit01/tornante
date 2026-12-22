import { describe, expect, it } from 'vitest';
import {
  arbitrateControls,
  assetsLabel,
  AUTO_WORLD_TIER,
  chassisUpY,
  createRecoveryMonitor,
  createRoadTracker,
  decodeResume,
  describeBootError,
  encodeResume,
  LOADING_PHASES,
  parseBootOptions,
  phaseProgress,
  RESUME_MAX_AGE_MS,
  RESUME_STORAGE_KEY,
  roadDelta,
  saveResume,
  takeResume,
  type KeyValueStore,
  type LoadingPhase,
} from '../../src/app/boot';
import type { Autopilot, Controls, RoadPath, RoadSample, Vec3, VehicleState, WheelState } from '../../src/app/types';
import { NEUTRAL_CONTROLS } from '../../src/app/types';

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

/** A circle of the given radius in the XZ plane, driven anticlockwise seen from above. */
function circleRoad(radius: number, halfWidth = 3.2): RoadPath {
  const length = 2 * Math.PI * radius;
  const sample = (distance: number): RoadSample => {
    const d = ((distance % length) + length) % length;
    const a = d / radius;
    const position = { x: radius * Math.cos(a), y: 0, z: -radius * Math.sin(a) };
    const tangent = { x: -Math.sin(a), y: 0, z: -Math.cos(a) };
    // right = tangent × up; for this direction of travel it points away from the centre
    return { position, tangent, up: { x: 0, y: 1, z: 0 }, right: { x: -tangent.z, y: 0, z: tangent.x }, distance: d, curvature: 1 / radius, halfWidth };
  };
  return {
    length,
    closed: true,
    sample,
    closest(point: Vec3): { distance: number; lateral: number } {
      let a = Math.atan2(-point.z, point.x);
      if (a < 0) a += 2 * Math.PI;
      const r = Math.hypot(point.x, point.z);
      // centre is to the left when driving anticlockwise, so outside (r > radius) is right
      return { distance: a * radius, lateral: r - radius };
    },
  };
}

function wheel(): WheelState {
  return { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, inContact: true, suspensionLength: 0.1, steering: 0, spin: 0 };
}

function vehicle(position: Vec3, quaternion = { x: 0, y: 0, z: 0, w: 1 }, velocity: Vec3 = { x: 0, y: 0, z: 0 }): VehicleState {
  return { position, quaternion, linearVelocity: velocity, speedMps: 0, wheels: [wheel(), wheel(), wheel(), wheel()] };
}

class FakeAutopilot implements Autopilot {
  engaged = false;
  computeCalls = 0;
  readonly output: Controls = { throttle: 0.4, brake: 0, steer: 0.1, handbrake: false };
  compute(): Controls {
    this.computeCalls++;
    return this.output;
  }
  shouldDisengage(player: Controls): boolean {
    return Math.abs(player.steer) > 0.15 || player.brake > 0.05 || player.handbrake;
  }
}

class MemoryStore implements KeyValueStore {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class ThrowingStore implements KeyValueStore {
  getItem(): string | null {
    throw new Error('SecurityError');
  }
  setItem(): void {
    throw new Error('QuotaExceededError');
  }
  removeItem(): void {
    throw new Error('SecurityError');
  }
}

// ---------------------------------------------------------------------------------------------
// URL options
// ---------------------------------------------------------------------------------------------

describe('parseBootOptions', () => {
  it('defaults: WebGPU, benchmark tier, world built at the auto world tier', () => {
    const o = parseBootOptions('', null);
    expect(o).toEqual({ forceWebGL: false, tier: 'auto', worldTier: AUTO_WORLD_TIER, spawnDistance: null, camera: null, autopilot: false, hud: true });
  });

  it('?renderer=webgl2 forces WebGL2 (case-insensitive, webgl accepted)', () => {
    expect(parseBootOptions('?renderer=webgl2', null).forceWebGL).toBe(true);
    expect(parseBootOptions('?renderer=WebGL', null).forceWebGL).toBe(true);
    expect(parseBootOptions('?renderer=webgpu', null).forceWebGL).toBe(false);
  });

  it('tier precedence: URL, then the stored tier, then auto', () => {
    expect(parseBootOptions('?tier=low', 'ultra').tier).toBe('low');
    expect(parseBootOptions('?tier=LOW', null).worldTier).toBe('low');
    expect(parseBootOptions('', 'medium').tier).toBe('medium');
    expect(parseBootOptions('', 'medium').worldTier).toBe('medium');
    expect(parseBootOptions('?tier=bogus', 'ultra').tier).toBe('ultra');
    expect(parseBootOptions('?tier=auto', 'ultra').tier).toBe('auto');
    expect(parseBootOptions('?tier=auto', 'ultra').worldTier).toBe(AUTO_WORLD_TIER);
  });

  it('parses the start distance, camera, autopilot and HUD flags', () => {
    const o = parseBootOptions('?d=435.5&camera=FPV&autopilot=1&hud=0', null);
    expect(o.spawnDistance).toBe(435.5);
    expect(o.camera).toBe('fpv');
    expect(o.autopilot).toBe(true);
    expect(o.hud).toBe(false);
    expect(parseBootOptions('?autopilot', null).autopilot).toBe(true);
    expect(parseBootOptions('?autopilot=0', null).autopilot).toBe(false);
    expect(parseBootOptions('?hud=1', null).hud).toBe(true);
  });

  it('ignores malformed values', () => {
    const o = parseBootOptions('?d=abc&camera=drone&d2=1', null);
    expect(o.spawnDistance).toBeNull();
    expect(o.camera).toBeNull();
    expect(parseBootOptions('?d=', null).spawnDistance).toBeNull();
    expect(parseBootOptions('?d=Infinity', null).spawnDistance).toBeNull();
    expect(parseBootOptions('?d=-20', null).spawnDistance).toBe(-20);
  });
});

// ---------------------------------------------------------------------------------------------
// R4 resume
// ---------------------------------------------------------------------------------------------

describe('device-loss resume (R4)', () => {
  const now = 1_700_000_000_000;

  it('round-trips through JSON', () => {
    const raw = encodeResume({ distance: 812.5, camera: 'roadside', autopilot: true }, now);
    expect(decodeResume(raw, now + 1000)).toEqual({ distance: 812.5, camera: 'roadside', autopilot: true });
  });

  it('rejects malformed, stale and future records', () => {
    expect(decodeResume(null, now)).toBeNull();
    expect(decodeResume('', now)).toBeNull();
    expect(decodeResume('{not json', now)).toBeNull();
    expect(decodeResume('42', now)).toBeNull();
    expect(decodeResume(JSON.stringify({ v: 2, savedAt: now, distance: 1, camera: 'tpv' }), now)).toBeNull();
    expect(decodeResume(JSON.stringify({ v: 1, savedAt: now, distance: 'x', camera: 'tpv' }), now)).toBeNull();
    expect(decodeResume(JSON.stringify({ v: 1, savedAt: now, distance: 1, camera: 'drone' }), now)).toBeNull();
    expect(decodeResume(JSON.stringify({ v: 1, savedAt: now, distance: null, camera: 'tpv' }), now)).toBeNull();
    const raw = encodeResume({ distance: 1, camera: 'tpv', autopilot: false }, now);
    expect(decodeResume(raw, now + RESUME_MAX_AGE_MS + 1)).toBeNull();
    expect(decodeResume(raw, now - 120_000)).toBeNull();
  });

  it('treats a missing autopilot flag as off', () => {
    expect(decodeResume(JSON.stringify({ v: 1, savedAt: now, distance: 3, camera: 'fpv' }), now)).toEqual({ distance: 3, camera: 'fpv', autopilot: false });
  });

  it('takeResume reads once and removes the record', () => {
    const store = new MemoryStore();
    expect(saveResume(store, { distance: 99, camera: 'fpv', autopilot: false }, now)).toBe(true);
    expect(store.map.has(RESUME_STORAGE_KEY)).toBe(true);
    expect(takeResume(store, now)).toEqual({ distance: 99, camera: 'fpv', autopilot: false });
    expect(store.map.has(RESUME_STORAGE_KEY)).toBe(false);
    expect(takeResume(store, now)).toBeNull();
  });

  it('survives blocked storage', () => {
    expect(takeResume(new ThrowingStore(), now)).toBeNull();
    expect(saveResume(new ThrowingStore(), { distance: 1, camera: 'tpv', autopilot: false }, now)).toBe(false);
    expect(takeResume(null, now)).toBeNull();
    expect(saveResume(null, { distance: 1, camera: 'tpv', autopilot: false }, now)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// R5 arbitration
// ---------------------------------------------------------------------------------------------

describe('arbitrateControls (R5)', () => {
  const state = (): VehicleState => vehicle({ x: 0, y: 0, z: 0 });

  it('passes the player through while the autopilot is off', () => {
    const ap = new FakeAutopilot();
    const player: Controls = { throttle: 1, brake: 0, steer: -0.5, handbrake: false };
    const d = arbitrateControls(player, ap, state);
    expect(d.controls).toBe(player);
    expect(d.disengaged).toBe(false);
    expect(ap.computeCalls).toBe(0);
  });

  it('drives with the autopilot while engaged; throttle alone does not take over', () => {
    const ap = new FakeAutopilot();
    ap.engaged = true;
    for (const player of [NEUTRAL_CONTROLS, { throttle: 1, brake: 0, steer: 0.05, handbrake: false }]) {
      const d = arbitrateControls(player, ap, state);
      expect(d.controls).toBe(ap.output);
      expect(d.disengaged).toBe(false);
    }
    expect(ap.engaged).toBe(true);
    expect(ap.computeCalls).toBe(2);
  });

  it.each([
    ['steering', { throttle: 0, brake: 0, steer: 0.6, handbrake: false }],
    ['braking', { throttle: 0, brake: 0.3, steer: 0, handbrake: false }],
    ['handbrake', { throttle: 0, brake: 0, steer: 0, handbrake: true }],
  ] as const)('%s hands control back at once and reports it once', (_name, player) => {
    const ap = new FakeAutopilot();
    ap.engaged = true;
    const first = arbitrateControls(player, ap, state);
    expect(first.disengaged).toBe(true);
    expect(first.controls).toBe(player);
    expect(ap.engaged).toBe(false);
    expect(ap.computeCalls).toBe(0);
    const second = arbitrateControls(player, ap, state);
    expect(second.disengaged).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// road tracking
// ---------------------------------------------------------------------------------------------

describe('roadDelta', () => {
  it('takes the short way across a closed loop seam', () => {
    expect(roadDelta(1990, 5, 2000, true)).toBeCloseTo(15);
    expect(roadDelta(5, 1990, 2000, true)).toBeCloseTo(-15);
    expect(roadDelta(100, 160, 2000, true)).toBeCloseTo(60);
    expect(roadDelta(100, 160, 2000, false)).toBeCloseTo(60);
    expect(roadDelta(1990, 5, 2000, false)).toBeCloseTo(-1985);
  });
});

describe('createRoadTracker', () => {
  it('accumulates distance travelled across the seam of a closed loop', () => {
    const road = circleRoad(100);
    const tracker = createRoadTracker(road, road.length - 30);
    let travelled = 0;
    // drive 1.5 laps in 1 m steps on the right-hand lane
    for (let s = 0; s <= road.length * 1.5; s += 1) {
      const d = road.length - 30 + s;
      const p = road.sample(d);
      tracker.update({ x: p.position.x * (101.6 / 100), y: 0, z: p.position.z * (101.6 / 100) });
      travelled = tracker.travelled;
    }
    expect(travelled).toBeCloseTo(road.length * 1.5, 0);
    expect(tracker.maxAbsLateral).toBeCloseTo(1.6, 5);
    expect(tracker.lateral).toBeCloseTo(1.6, 5);
  });

  it('counts reversing as negative progress and reset clears the history', () => {
    const road = circleRoad(80);
    const tracker = createRoadTracker(road, 50);
    tracker.update(road.sample(50).position);
    tracker.update(road.sample(40).position);
    expect(tracker.travelled).toBeCloseTo(-10, 6);
    tracker.reset(300);
    expect(tracker.travelled).toBe(0);
    expect(tracker.maxAbsLateral).toBe(0);
    // after a reset the first fix only seeds the position (a teleport is not travel)
    tracker.update(road.sample(120).position);
    expect(tracker.travelled).toBe(0);
    expect(tracker.distance).toBeCloseTo(120, 6);
  });

  it('resetStats keeps the fix but restarts the statistics', () => {
    const road = circleRoad(80);
    const tracker = createRoadTracker(road, 0);
    tracker.update({ x: 85, y: 0, z: 0 });
    tracker.update(road.sample(30).position);
    tracker.resetStats();
    expect(tracker.travelled).toBe(0);
    expect(tracker.maxAbsLateral).toBeCloseTo(0, 6);
    expect(tracker.distance).toBeCloseTo(30, 6);
  });

  it('ignores non-finite fixes', () => {
    const road = circleRoad(80);
    const bad: RoadPath = { ...road, closest: () => ({ distance: Number.NaN, lateral: 0 }) };
    const tracker = createRoadTracker(bad, 12);
    expect(tracker.update({ x: 0, y: 0, z: 0 })).toEqual({ distance: 12, lateral: 0 });
    expect(tracker.travelled).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// recovery
// ---------------------------------------------------------------------------------------------

describe('createRecoveryMonitor', () => {
  const upright = { x: 0, y: 0, z: 0, w: 1 };
  const onRoof = { x: 1, y: 0, z: 0, w: 0 }; // 180° about X
  const onSide = { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }; // 90° about X

  it('chassisUpY matches the rotated up axis', () => {
    expect(chassisUpY(upright)).toBeCloseTo(1);
    expect(chassisUpY(onRoof)).toBeCloseTo(-1);
    expect(chassisUpY(onSide)).toBeCloseTo(0);
  });

  it('flags non-finite states and falls through the ground immediately', () => {
    const m = createRecoveryMonitor();
    expect(m.update(vehicle({ x: Number.NaN, y: 0, z: 0 }), 0, 1 / 60)).toBe('invalid');
    expect(m.update(vehicle({ x: 0, y: -20, z: 0 }), 0, 1 / 60)).toBe('fell');
    expect(m.update(vehicle({ x: 0, y: -5, z: 0 }), 0, 1 / 60)).toBeNull();
    // unknown ground height never counts as a fall
    expect(m.update(vehicle({ x: 0, y: -500, z: 0 }), Number.NaN, 1 / 60)).toBeNull();
  });

  it('resets a car left on its roof after the grace period, not a tumbling one', () => {
    const m = createRecoveryMonitor({ flippedSeconds: 1 });
    const still = vehicle({ x: 0, y: 0.5, z: 0 }, onRoof);
    let reason: string | null = null;
    let t = 0;
    while (reason === null && t < 5) {
      reason = m.update(still, 0, 0.1);
      t += 0.1;
    }
    expect(reason).toBe('flipped');
    expect(t).toBeGreaterThanOrEqual(0.95);
    expect(t).toBeLessThan(1.15);

    const tumbling = vehicle({ x: 0, y: 0.5, z: 0 }, onSide, { x: 8, y: 0, z: 0 });
    for (let i = 0; i < 50; i++) expect(m.update(tumbling, 0, 0.1)).toBeNull();
  });

  it('forgets a brief flip once the car is upright again', () => {
    const m = createRecoveryMonitor({ flippedSeconds: 1 });
    const roof = vehicle({ x: 0, y: 0.5, z: 0 }, onRoof);
    const wheels = vehicle({ x: 0, y: 0.5, z: 0 }, upright);
    for (let i = 0; i < 8; i++) m.update(roof, 0, 0.1);
    expect(m.update(wheels, 0, 0.1)).toBeNull();
    for (let i = 0; i < 8; i++) expect(m.update(roof, 0, 0.1)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// loading screen
// ---------------------------------------------------------------------------------------------

describe('loading progress', () => {
  it('phases tile [0, 1] in boot order', () => {
    const order: LoadingPhase[] = ['renderer', 'assets', 'world', 'car', 'compile'];
    let edge = 0;
    for (const phase of order) {
      const [a, b] = LOADING_PHASES[phase];
      expect(a).toBeCloseTo(edge, 10);
      expect(b).toBeGreaterThan(a);
      edge = b;
    }
    expect(edge).toBe(1);
  });

  it('maps and clamps phase progress', () => {
    expect(phaseProgress('renderer', 0)).toBe(0);
    expect(phaseProgress('compile', 1)).toBe(1);
    const [a, b] = LOADING_PHASES.assets;
    expect(phaseProgress('assets', 0.5)).toBeCloseTo((a + b) / 2);
    expect(phaseProgress('assets', 7)).toBeCloseTo(b);
    expect(phaseProgress('assets', -1)).toBeCloseTo(a);
    expect(phaseProgress('assets', Number.NaN)).toBeCloseTo(a);
  });

  it('formats downloaded megabytes', () => {
    expect(assetsLabel(0, 0)).toBe('Loading the forest');
    expect(assetsLabel(4.2 * 1048576, 13 * 1048576)).toBe('Loading the forest · 4.2 / 13.0 MB');
    expect(assetsLabel(20 * 1048576, 13 * 1048576)).toBe('Loading the forest · 13.0 / 13.0 MB');
  });

  it('describes boot failures without leaking internals', () => {
    expect(describeBootError(new Error('No WebGPU adapter and WebGL2 is unavailable'))).toMatch(/3D graphics/);
    expect(describeBootError(new Error('AssetLoader: GET /assets/x.webp → 404'))).toMatch(/downloaded/);
    expect(describeBootError('weird')).toMatch(/Retry/);
    expect(describeBootError(new Error('x'))).not.toContain('x.');
  });
});
