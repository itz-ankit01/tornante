/**
 * Tyre forces for one wheel: combined lengthwise and sideways slip with a progressive peak, and
 * true static friction at rest.
 *
 * The force follows the usual normalised curve: it rises with slip (slope `slope0`) to the
 * friction limit at the peak slip, then falls gently to its sliding level. With both kinds of
 * slip at once the force points against the slip velocity (friction circle), so wheelspin or a
 * locked wheel costs sideways grip.
 *
 * The curve is stiff, so it is integrated implicitly: the force returned is the one that is
 * consistent with the slip left at the END of the step, after the force itself has acted on the
 * wheel and the car. That keeps a light wheel stable at 120 Hz, and it has a useful limit: as the
 * car slows, the slip needed for a given force shrinks to nothing and the tyre becomes a rigid
 * friction contact. A parked car therefore stays exactly where it is, with no creep.
 *
 * Pure functions on plain numbers; the vehicle calls `tyreForce` a few times per wheel and step.
 */
import { TYRE } from './tuning';

/** Rising part of the normalised force curve: 0 at 0, 1 at 1 with zero slope, `slope0` at 0. */
export function frictionRise(a: number, slope0: number = TYRE.slope0): number {
  if (a <= 0) return 0;
  if (a >= 1) return 1;
  return a * (slope0 + a * (3 - 2 * slope0 + a * (slope0 - 2)));
}

/** Share of the peak grip available at normalised slip `rho` (1 up to the peak, then falling to `slide`). */
export function frictionFall(rho: number, slide: number, decay: number = TYRE.slideDecay): number {
  if (rho <= 1) return 1;
  const x = (rho - 1) / decay;
  return slide + (1 - slide) / (1 + x * x);
}

/** The whole normalised curve at road speed: force share for a normalised slip. */
export function frictionCurve(rho: number, slide: number, slope0: number = TYRE.slope0, decay: number = TYRE.slideDecay): number {
  return frictionRise(Math.min(rho, 1), slope0) * frictionFall(rho, slide, decay);
}

/** Inputs of one evaluation. All speeds are along the wheel's own axes in the contact plane. */
export interface TyreInput {
  /** load on the tyre, N */
  load: number;
  /** peak friction lengthwise and sideways at this load on this surface */
  muX: number;
  muY: number;
  /** slip ratio and tan(slip angle) of the peak on this surface */
  peakRatio: number;
  peakTan: number;
  /** grip left when fully sliding, as a share of the peak */
  slide: number;
  /** contact-patch speed of the car along the wheel's heading and to its right, m/s */
  vx: number;
  vy: number;
  /** rim speed (angular speed × radius) the wheel would have with no tyre force, m/s; ignored when locked */
  rimSpeed: number;
  /** the brake is holding the wheel still */
  locked: boolean;
  /**
   * How much a unit impulse changes the slip speed, 1/kg: lengthwise (the car's effective mass at
   * the contact plus, for a turning wheel, radius² / wheel inertia), sideways, and the coupling
   * between the two (a push along the wheel also moves the contact sideways, through the car's
   * rotation).
   */
  invMassX: number;
  invMassY: number;
  invMassXY: number;
  dt: number;
}

export interface TyreOutput {
  /** force on the car along the wheel's heading and to its right, N */
  fx: number;
  fy: number;
  /** slip ratio (positive = wheel faster than the road) and slip angle (rad, positive = force to the right), at the end of the step */
  slipRatio: number;
  slipAngle: number;
  /** normalised slip: below 1 gripping, 1 at the peak, above sliding */
  slip: number;
}

export function createTyreOutput(): TyreOutput {
  return { fx: 0, fy: 0, slipRatio: 0, slipAngle: 0, slip: 0 };
}

const BISECTIONS = 26;

// slip speeds left at the end of the step by the latest `solve` (module-level: no allocation per call)
let endX = 0;
let endY = 0;

export function tyreForce(input: TyreInput, out: TyreOutput): TyreOutput {
  const { load, dt } = input;
  out.fx = 0;
  out.fy = 0;
  out.slipRatio = 0;
  out.slipAngle = 0;
  out.slip = 0;
  if (!(load > 0)) return out;
  const speed = Math.abs(input.vx);
  // slip velocity of the contact patch before the tyre acts: the force works to bring it to zero
  const sx = (input.locked ? 0 : input.rimSpeed) - input.vx;
  const sy = -input.vy;
  if (sx === 0 && sy === 0) return out;

  const slope0 = TYRE.slope0;
  const capX = input.muX * load;
  const capY = input.muY * load;
  // normalising factors: slip speed → share of the peak slip. Below the "stiff" floor the tyre
  // needs almost no slip for its force (a rigid contact).
  const vStiff = Math.max(speed, TYRE.stiffSpeedFloor);
  const nx = 1 / (input.peakRatio * vStiff);
  const ny = 1 / (input.peakTan * vStiff);
  // force per unit of slip speed, for a curve of secant slope 1
  const ax = capX * nx;
  const ay = capY * ny;
  const wxx = dt * input.invMassX;
  const wyy = dt * input.invMassY;
  const wxy = dt * input.invMassXY;

  // Solve rho = |u_end(rho)| on the rising curve, where u_end is the normalised slip left at the
  // end of the step when the force is cap · rise(rho) / rho · u_end. Given the curve's secant
  // slope h the end slip is the solution of a 2 × 2 linear system; the right-hand side grows with
  // rho more slowly than rho itself, so bisection finds the root.
  const solve = (h: number): number => {
    const px = 1 + wxx * ax * h;
    const py = 1 + wyy * ay * h;
    const qx = wxy * ax * h;
    const qy = wxy * ay * h;
    const det = px * py - qx * qy;
    endX = (sx * py - qy * sy) / det;
    endY = (sy * px - qx * sx) / det;
    return Math.hypot(endX * nx, endY * ny);
  };
  let lo = solve(slope0);
  let hi = Math.max(Math.hypot(sx * nx, sy * ny), lo);
  let h: number = slope0;
  if (hi - lo > 1e-9 * (1 + hi)) {
    // which side of the peak? One evaluation at rho = 1 halves the work and keeps the precision
    // where it matters when the free slip is enormous (a rigid contact at rest).
    if (lo < 1 && hi > 1) {
      if (solve(1) > 1) lo = 1;
      else hi = 1;
    }
    for (let i = 0; i < BISECTIONS; i++) {
      // past the peak the bracket can span decades: bisect its logarithm there
      const mid = lo >= 1 ? Math.sqrt(lo * hi) : 0.5 * (lo + hi);
      h = mid >= 1 ? 1 / mid : slope0 + mid * (3 - 2 * slope0 + mid * (slope0 - 2));
      if (solve(h) > mid) lo = mid;
      else hi = mid;
      if (hi - lo < 1e-6 * (1 + lo)) break;
    }
  }
  const rho = 0.5 * (lo + hi);
  h = rho >= 1 ? 1 / rho : slope0 + rho * (3 - 2 * slope0 + rho * (slope0 - 2));
  solve(h);

  // Past the peak the grip falls toward its sliding level. This part uses the slip relative to
  // road speed (with floors), so a wheel at walking pace has to slide a real distance to lose grip.
  const vRatio = Math.max(speed, TYRE.slipRatioSpeedFloor);
  const vAngle = Math.max(speed, TYRE.slipAngleSpeedFloor);
  const slip = Math.hypot(endX / (input.peakRatio * vRatio), endY / (input.peakTan * vAngle));
  const fall = frictionFall(slip, input.slide);

  out.fx = ax * h * endX * fall;
  out.fy = ay * h * endY * fall;
  // the slip the wheel really ends the step with, now that the force is known
  const leftX = sx - wxx * out.fx - wxy * out.fy;
  const leftY = sy - wyy * out.fy - wxy * out.fx;
  out.slipRatio = leftX / vRatio;
  out.slipAngle = Math.atan2(leftY, vAngle);
  out.slip = Math.max(slip, Math.min(rho, 1));
  return out;
}

/**
 * Friction multiplier for the load on a tyre: a tyre's grip coefficient falls a little as its
 * load rises, which is why load transfer costs an axle grip.
 */
export function loadSensitivity(load: number, staticLoad: number, sensitivity: number = TYRE.loadSensitivity): number {
  const f = 1 - sensitivity * (load / staticLoad - 1);
  return f < 0.75 ? 0.75 : f > 1.1 ? 1.1 : f;
}
