/**
 * Engine torque: the full-throttle curve (taken from the spec or synthesised from its peak
 * torque, peak power, idle and redline) and engine braking. Pure functions.
 */
import type { CarSpec, TorqueCurve } from './spec';
import { lerp, smoothstep } from './math';

export const RPM_TO_RAD = (2 * Math.PI) / 60;
export const RAD_TO_RPM = 60 / (2 * Math.PI);

/** Engine torque (Nm) at `rpm`: linear between curve points, flat below the first, 0 past the last. */
export function torqueAt(curve: TorqueCurve, rpm: number): number {
  const first = curve[0];
  const last = curve[curve.length - 1];
  if (!first || !last) return 0;
  if (rpm <= first[0]) return first[1];
  if (rpm >= last[0]) return last[1];
  // curves are short (tens of points): a linear scan is as fast as a binary search here
  for (let i = 1; i < curve.length; i++) {
    const b = curve[i]!;
    if (rpm <= b[0]) {
      const a = curve[i - 1]!;
      return lerp(a[1], b[1], (rpm - a[0]) / (b[0] - a[0]));
    }
  }
  return 0;
}

export interface CurvePeak {
  readonly rpm: number;
  readonly value: number;
}

/** Peak torque (Nm) of a curve, sampled every 25 rpm up to `maxRpm`. */
export function peakTorque(curve: TorqueCurve, maxRpm: number): CurvePeak {
  let best = { rpm: 0, value: 0 };
  for (let rpm = 0; rpm <= maxRpm; rpm += 25) {
    const t = torqueAt(curve, rpm);
    if (t > best.value) best = { rpm, value: t };
  }
  return best;
}

/** Peak power (kW) of a curve, sampled every 25 rpm up to `maxRpm`. */
export function peakPower(curve: TorqueCurve, maxRpm: number): CurvePeak {
  let best = { rpm: 0, value: 0 };
  for (let rpm = 0; rpm <= maxRpm; rpm += 25) {
    const kw = (torqueAt(curve, rpm) * rpm * RPM_TO_RAD) / 1000;
    if (kw > best.value) best = { rpm, value: kw };
  }
  return best;
}

/** How far past the redline the curve reaches zero (the fuel cut acts before that). */
const OVERREV = 1.045;

/**
 * Builds a believable full-throttle torque curve from four numbers.
 *
 * - When flat peak torque would already make the peak power well below the redline, the engine
 *   is treated as boosted: torque climbs out of idle, holds its peak on a plateau and then falls
 *   along a constant-power line to the redline.
 * - Otherwise it is treated as naturally aspirated: torque rises to its peak in the mid range and
 *   tapers so that the peak power arrives just before the redline.
 */
export function synthesiseTorqueCurve(spec: Pick<CarSpec, 'torqueNm' | 'powerKw' | 'idleRpm' | 'redlineRpm'>): TorqueCurve {
  const T = spec.torqueNm;
  const P = spec.powerKw * 1000;
  const idle = spec.idleRpm;
  const redline = spec.redlineRpm;
  /** rpm at which flat peak torque makes the peak power */
  const flatRpm = P / T / RPM_TO_RAD;
  const points: [number, number][] = [];
  const step = 100;
  const start = Math.max(0, Math.floor((idle * 0.6) / step) * step);

  if (flatRpm <= 0.9 * redline) {
    const plateauStart = Math.max(idle * 1.6, 0.5 * flatRpm);
    for (let rpm = start; rpm < redline + step; rpm += step) {
      const r = Math.min(rpm, redline);
      let nm: number;
      if (r < plateauStart) {
        // off boost at idle, building quickly through the low range
        const t = smoothstep(idle * 0.6, plateauStart, r);
        nm = T * lerp(0.36, 1, Math.pow(t, 0.85));
      } else if (r <= flatRpm) {
        nm = T;
      } else {
        nm = P / (r * RPM_TO_RAD);
      }
      points.push([r, nm]);
      if (r === redline) break;
    }
  } else {
    // peak power just before the redline (or at it, when the spec leaves no room)
    let powerRpm = 0.955 * redline;
    let powerNm = P / (powerRpm * RPM_TO_RAD);
    if (powerNm > T) {
      powerRpm = redline;
      powerNm = Math.min(T, P / (redline * RPM_TO_RAD));
    }
    const torqueRpm = Math.max(idle * 2, 0.7 * powerRpm);
    for (let rpm = start; rpm < redline + step; rpm += step) {
      const r = Math.min(rpm, redline);
      let nm: number;
      if (r <= torqueRpm) {
        const t = smoothstep(idle * 0.4, torqueRpm, r);
        nm = T * lerp(0.5, 1, Math.pow(t, 0.8));
      } else if (r <= powerRpm) {
        const t = (r - torqueRpm) / (powerRpm - torqueRpm);
        nm = lerp(T, powerNm, t * t);
      } else {
        // past the power peak the torque falls faster than 1/rpm, so power falls too
        const t = (r - powerRpm) / Math.max(1, redline - powerRpm);
        nm = powerNm * (powerRpm / r) * lerp(1, 0.97, t);
      }
      points.push([r, nm]);
      if (r === redline) break;
    }
  }
  points.push([Math.round(redline * OVERREV), 0]);
  return points;
}

/** The spec's own curve when it has one, else a synthesised one. */
export function torqueCurveFor(spec: CarSpec): TorqueCurve {
  return spec.physics?.torqueCurve ?? synthesiseTorqueCurve(spec);
}

/**
 * Friction and pumping torque of a closed-throttle engine (Nm, positive number that opposes
 * rotation): a small constant plus a part that grows with revs, scaled by the engine's size
 * (its peak torque).
 */
export function engineBrakeTorque(peakTorqueNm: number, rpm: number, redlineRpm: number): number {
  return peakTorqueNm * (0.035 + 0.11 * Math.max(0, rpm) / redlineRpm);
}

/** The pedal travel over which engine braking fades out as the throttle opens. */
const OVERRUN_PEDAL = 0.22;

/**
 * Net engine torque (Nm) at `rpm` for a torque request of `demand` (0..1): the full-throttle
 * curve scaled by the request, less engine braking, which acts with the throttle closed and
 * fades out over the first part of the pedal. Engine braking also fades toward idle, where the
 * idle controller holds the revs.
 */
export function netEngineTorque(engine: { readonly curve: TorqueCurve; readonly peakTorque: number; readonly idleRpm: number; readonly redlineRpm: number }, rpm: number, demand: number): number {
  const d = demand < 0 ? 0 : demand > 1 ? 1 : demand;
  const closed = d >= OVERRUN_PEDAL ? 0 : (1 - d / OVERRUN_PEDAL) ** 2;
  const overrun = engineBrakeTorque(engine.peakTorque, rpm, engine.redlineRpm) * closed * smoothstep(engine.idleRpm * 1.05, engine.idleRpm * 1.5, rpm);
  return torqueAt(engine.curve, rpm) * d - overrun;
}
