/**
 * The eight camera views, look-back and the title orbit (src/camera/views.ts through the director),
 * framed for the M4 (4.78 m long, 1.41 m tall).
 */
import { describe, expect, it } from 'vitest';
import { Object3D, Quaternion, Vector3 } from 'three/webgpu';
import {
  CAMERA_VIEW_LABEL,
  CAMERA_VIEWS,
  type CameraCut,
  type CameraView,
  createCameraDirector,
  fitCamerasToCar,
  type StradaCameraDirector,
  viewFamily,
  viewForMode,
  viewListener,
} from '../../src/camera';
import type { RoadPath, RoadSample, Vec3, VehicleState, WheelState } from '../../src/app/types';

const M4 = { lengthM: 4.778, heightM: 1.4068, wheelbaseM: 2.857, rearOverhangM: 1.0786, cockpitCamera: [-0.324, 1.125, -0.374] as const };
const HALF_LENGTH = M4.lengthM / 2;

function straightRoad(length = 4000, halfWidth = 3.4): RoadPath {
  const sample = (distance: number): RoadSample => {
    const d = Math.min(length, Math.max(0, distance));
    return { position: { x: d, y: 0, z: 0 }, tangent: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, right: { x: 0, y: 0, z: 1 }, distance: d, curvature: 0, halfWidth };
  };
  return { length, closed: false, sample, closest: (point: Vec3) => ({ distance: Math.min(length, Math.max(0, point.x)), lateral: point.z }) };
}

function wheel(): WheelState {
  return { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, inContact: true, suspensionLength: 0.1, steering: 0, spin: 0 };
}

/** The car at road distance `x` in the right-hand lane, heading along +X at `speed`. */
function carAt(x: number, speed = 0): VehicleState {
  return {
    position: { x, y: 0, z: 1.7 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: speed, y: 0, z: 0 },
    speedMps: speed,
    wheels: [wheel(), wheel(), wheel(), wheel()],
  };
}

function cockpitAnchor(state: VehicleState): Object3D {
  const anchor = new Object3D();
  anchor.position.set(state.position.x + M4.cockpitCamera[0], state.position.y + M4.cockpitCamera[1], state.position.z + M4.cockpitCamera[2]);
  anchor.updateMatrixWorld(true);
  return anchor;
}

function director(heightAt?: (x: number, z: number) => number): StradaCameraDirector {
  const fit = fitCamerasToCar(M4);
  return createCameraDirector({ road: straightRoad(), aspect: 16 / 9, heightAt }, { ...fit });
}

function look(d: StradaCameraDirector): Vector3 {
  return d.camera.getWorldDirection(new Vector3());
}

/** The camera in the car's frame (+x forward, +y up, +z right). */
function relative(d: StradaCameraDirector, state: VehicleState): Vector3 {
  return d.camera.position.clone().sub(new Vector3(state.position.x, state.position.y, state.position.z));
}

describe('camera views', () => {
  it('are eight, in key order, each with a label', () => {
    expect(CAMERA_VIEWS).toEqual(['chase', 'cockpit', 'bonnet', 'left', 'right', 'front', 'top', 'roadside']);
    for (const view of CAMERA_VIEWS) expect(CAMERA_VIEW_LABEL[view]).toMatch(/camera$/);
  });

  it('belong to the contract families, and the cabin sound plays only in the cockpit', () => {
    expect(CAMERA_VIEWS.map(viewFamily)).toEqual(['tpv', 'fpv', 'fpv', 'tpv', 'tpv', 'tpv', 'tpv', 'roadside']);
    expect(CAMERA_VIEWS.map(viewListener)).toEqual(['tpv', 'fpv', 'tpv', 'tpv', 'tpv', 'tpv', 'tpv', 'roadside']);
    expect(viewForMode('tpv')).toBe('chase');
    expect(viewForMode('fpv')).toBe('cockpit');
    expect(viewForMode('roadside')).toBe('roadside');
  });

  it('each stand where they should for the M4, outside the body, above the road, facing the car or the road', () => {
    const state = carAt(1000);
    const anchor = cockpitAnchor(state);
    const expectations: Partial<Record<CameraView, (rel: Vector3, dir: Vector3) => void>> = {
      chase: (rel, dir) => {
        expect(rel.x).toBeLessThan(-HALF_LENGTH);
        expect(dir.x).toBeGreaterThan(0.9);
      },
      cockpit: (rel, dir) => {
        expect(rel.distanceTo(new Vector3(...M4.cockpitCamera))).toBeLessThan(0.05);
        expect(dir.x).toBeGreaterThan(0.95);
      },
      bonnet: (rel, dir) => {
        expect(rel.x).toBeGreaterThan(0); // ahead of the driver
        expect(rel.x).toBeLessThan(HALF_LENGTH);
        expect(rel.y).toBeGreaterThan(M4.heightM * 0.8); // above the bonnet line
        expect(Math.abs(rel.z)).toBeLessThan(0.01);
        expect(dir.x).toBeGreaterThan(0.99);
        expect(dir.y).toBeLessThan(0); // a little down, so the bonnet shows
      },
      left: (rel, dir) => {
        expect(rel.z).toBeLessThan(-5);
        expect(dir.z).toBeGreaterThan(0.95);
      },
      right: (rel, dir) => {
        expect(rel.z).toBeGreaterThan(5);
        expect(dir.z).toBeLessThan(-0.95);
      },
      front: (rel, dir) => {
        expect(rel.x).toBeGreaterThan(HALF_LENGTH + 3);
        expect(dir.x).toBeLessThan(-0.95);
      },
      top: (rel, dir) => {
        expect(rel.y).toBeGreaterThan(12);
        expect(dir.y).toBeLessThan(-0.95);
      },
    };
    for (const view of CAMERA_VIEWS) {
      const d = director();
      d.setView(view);
      d.update(state, anchor, 0);
      expect(d.view).toBe(view);
      expect(d.mode).toBe(viewFamily(view));
      const rel = relative(d, state);
      expect(Number.isFinite(rel.x + rel.y + rel.z), view).toBe(true);
      expect(d.camera.position.y, `${view} above the road`).toBeGreaterThan(0.3);
      expectations[view]?.(rel, look(d));
    }
  });

  it('the top view shows the car pointing up the screen', () => {
    const state = carAt(1000);
    const d = director();
    d.setView('top');
    d.update(state, cockpitAnchor(state), 0);
    const nose = new Vector3(state.position.x + 2, 0, state.position.z).project(d.camera);
    const tail = new Vector3(state.position.x - 2, 0, state.position.z).project(d.camera);
    expect(nose.y).toBeGreaterThan(tail.y);
    expect(Math.abs(nose.x - tail.x)).toBeLessThan(0.02);
    // the near plane clips leaves at the lens (a forest canopy), never the car below
    const roof = d.camera.position.y - (state.position.y + M4.heightM);
    expect(d.camera.near).toBeGreaterThan(3);
    expect(d.camera.near).toBeLessThan(roof / 2);
  });

  it('C walks through all eight views and back to the chase', () => {
    const state = carAt(1000);
    const d = director();
    const seen: CameraView[] = [];
    for (let i = 0; i < CAMERA_VIEWS.length; i++) {
      seen.push(d.view);
      d.cycleView();
      d.update(state, cockpitAnchor(state), 1 / 60);
    }
    expect(seen).toEqual([...CAMERA_VIEWS]);
    expect(d.view).toBe('chase');
    expect(d.cycle()).toBe('fpv'); // the contract's cycle() walks the same views
    expect(d.view).toBe('cockpit');
  });

  it('looking back turns each view round, with a cut each way', () => {
    const state = carAt(1000);
    const anchor = cockpitAnchor(state);
    for (const view of CAMERA_VIEWS) {
      const d = director();
      const cuts: CameraCut[] = [];
      d.onCut((cut) => cuts.push(cut));
      d.setView(view);
      d.update(state, anchor, 0);
      const ahead = look(d).clone();
      const before = relative(d, state);
      d.setLookBack(true);
      d.update(state, anchor, 1 / 60);
      expect(d.lookBack).toBe(true);
      const back = look(d);
      const after = relative(d, state);
      if (view === 'left' || view === 'right') {
        expect(Math.sign(after.z), view).toBe(-Math.sign(before.z));
      } else if (view === 'top') {
        // same height, the car now points down the screen
        expect(after.y).toBeGreaterThan(12);
        const nose = new Vector3(state.position.x + 2, 0, state.position.z).project(d.camera);
        const tail = new Vector3(state.position.x - 2, 0, state.position.z).project(d.camera);
        expect(nose.y).toBeLessThan(tail.y);
      } else if (view === 'front') {
        expect(after.x).toBeLessThan(-HALF_LENGTH); // the chase camera, behind the car
        expect(back.x).toBeGreaterThan(0.9);
      } else {
        // chase, cockpit, bonnet, roadside: looking back along the road
        expect(back.x, view).toBeLessThan(-0.85);
      }
      expect(ahead.distanceTo(back) > 0.1 || before.distanceTo(after) > 1, view).toBe(true);
      d.setLookBack(false);
      d.update(state, anchor, 1 / 60);
      expect(look(d).distanceTo(ahead), `${view} returns`).toBeLessThan(1e-6);
      // the first cut places the view (a start, or the switch to it); then one each way
      expect(cuts.map((c) => c.reason).slice(1), view).toEqual(['mode', 'mode']);
    }
  });

  it('the cockpit looks out of the rear window from the same eye while looking back', () => {
    const state = carAt(1000);
    const anchor = cockpitAnchor(state);
    const d = director();
    d.setView('cockpit');
    d.update(state, anchor, 0);
    const eye = d.camera.position.clone();
    d.setLookBack(true);
    d.update(state, anchor, 1 / 60);
    expect(d.camera.position.distanceTo(eye)).toBeLessThan(1e-6);
    expect(look(d).x).toBeLessThan(-0.95);
  });

  it('follow a moving car smoothly: no jumps between frames at 160 km/h', () => {
    for (const view of ['bonnet', 'left', 'right', 'front', 'top'] as const) {
      const d = director();
      d.setView(view);
      const speed = 160 / 3.6;
      let x = 1000;
      let last: Vector3 | null = null;
      for (let i = 0; i < 240; i++) {
        x += speed / 60;
        const state = carAt(x, speed);
        d.update(state, cockpitAnchor(state), 1 / 60);
        const rel = relative(d, state);
        if (last !== null) expect(rel.distanceTo(last), `${view} frame ${i}`).toBeLessThan(0.05);
        last = rel;
      }
    }
  });

  it('a side camera is drawn in, never buried, when a rock wall stands beside the road', () => {
    // ground 4 m high from 3.5 m left of the centre line outwards (the car is in the right lane)
    const wall = (_x: number, z: number): number => (z < -3.5 ? 4 : 0);
    const state = carAt(1000);
    const open = director();
    open.setView('left');
    open.update(state, cockpitAnchor(state), 0);
    const walled = director(wall);
    walled.setView('left');
    walled.update(state, cockpitAnchor(state), 0);
    const freeRel = relative(open, state);
    const rel = relative(walled, state);
    const ground = wall(walled.camera.position.x, walled.camera.position.z);
    expect(walled.camera.position.y).toBeGreaterThan(ground + 0.3);
    // either in front of the wall or lifted over it, and closer than in the open
    expect(Math.hypot(rel.x, rel.z)).toBeLessThan(Math.hypot(freeRel.x, freeRel.z));
  });

  it('the title orbit circles the car slowly and gives the player view back', () => {
    const d = director();
    d.setShowcase(true);
    let state = carAt(1000);
    d.update(state, cockpitAnchor(state), 0);
    const first = relative(d, state);
    for (let i = 0; i < 120; i++) d.update(state, cockpitAnchor(state), 1 / 60);
    const second = relative(d, state);
    const turned = Math.abs(Math.atan2(second.z, second.x) - Math.atan2(first.z, first.x));
    expect(turned).toBeGreaterThan(0.05);
    expect(turned).toBeLessThan(0.3);
    expect(Math.hypot(second.x, second.z)).toBeGreaterThan(HALF_LENGTH + 1.5);
    d.setShowcase(false);
    state = carAt(1000);
    d.update(state, cockpitAnchor(state), 1 / 60);
    expect(relative(d, state).x).toBeLessThan(-HALF_LENGTH);
    expect(d.showcase).toBe(false);
  });

  it('the title view stays on the open-road side: never behind the rail or the start gate beside the car', () => {
    const d = director();
    d.setShowcase(true);
    const state = carAt(1000);
    d.update(state, cockpitAnchor(state), 0);
    let ahead = -Infinity, behind = Infinity;
    for (let i = 0; i < 90 * 30; i++) {
      d.update(state, cockpitAnchor(state), 1 / 30);
      const r = relative(d, state);
      // clear of the car, over the road or its far verge
      expect(r.z).toBeLessThan(-2);
      expect(r.z).toBeGreaterThan(-5.7);
      ahead = Math.max(ahead, r.x);
      behind = Math.min(behind, r.x);
    }
    expect(ahead).toBeGreaterThan(4);
    expect(behind).toBeLessThan(-3);
  });

  it('keeps the heading of a car on a bend without rolling the horizon', () => {
    const d = director();
    d.setView('left');
    const state = carAt(1000);
    const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.6);
    const roll = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.08);
    const q = turn.multiply(roll);
    state.quaternion = { x: q.x, y: q.y, z: q.z, w: q.w };
    d.update(state, cockpitAnchor(state), 0);
    // the camera's right axis stays horizontal
    const right = new Vector3(1, 0, 0).applyQuaternion(d.camera.quaternion);
    expect(Math.abs(right.y)).toBeLessThan(1e-6);
  });
});
