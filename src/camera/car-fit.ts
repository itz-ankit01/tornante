/**
 * Fits the cameras to the car on screen.
 *
 * The default tunings in chase.ts, cockpit.ts, roadside.ts and anchors.ts were made for the
 * built-in hypercar: 4.7 m long and only 1.07 m tall, with the driver in the middle and the yoke
 * 0.45 m from the eye. A coupe a third taller, seen through the same chase camera, hides the road
 * behind its roof (the camera would look along the roof instead of over it), and the roadside
 * tripods would aim at its sills.
 *
 * `fitCamerasToCar(spec)` returns the parts of those tunings that depend on the car, computed
 * from its length, height, wheelbase and cockpit geometry. Hand them to `createCameraDirector`:
 *
 *   const fit = fitCamerasToCar(car.spec);
 *   createCameraDirector(ctx, { tpv: fit.tpv, fpv: fit.fpv, roadside: fit.roadside, anchors: { ...fit.anchors, ...own } });
 *
 * For a car with the built-in car's measurements every number comes out exactly as the default
 * (tests/unit/camera.car-fit.test.ts), so that car is framed as it always was.
 *
 * Chase camera, in a side view of the car (origin on the road at mid-wheelbase):
 *
 *   - `height` and `lookHeight` grow in proportion to the car's height. Whatever the boom's
 *     length, the sight line over the roof then meets the road at the same multiple of the
 *     camera's distance (similar triangles): the road ahead shows over a tall roof as it does over
 *     a low one.
 *   - `distance` follows the car's length and shrinks with its height (CHASE_HEIGHT_PULL): the
 *     camera that rises also closes in, the near, steep chase view driving games give a road car.
 *     Tuned on the coupe-class stand-in (4.79 x 1.39 m) against the owner's reference
 *     screenshots: at rest the camera is 5.2 m behind the origin and 2.15 m up, the tail takes a
 *     good quarter of the frame's width, the road under it stays inside the frame and the road
 *     ahead is seen from about 7 m beyond the nose. The camera never comes closer to the tail
 *     than MIN_CHASE_STANDOFF, whatever the car.
 *   - `lookAhead` keeps the aim point just ahead of the front axle (it follows the wheelbase), and
 *     `lookAheadMax` follows the length.
 */
import { DEFAULT_ANCHOR_OPTIONS } from './anchors';
import type { AnchorOptions } from './anchors';
import { DEFAULT_CHASE_TUNING } from './chase';
import type { ChaseTuning } from './chase';
import { DEFAULT_COCKPIT_TUNING } from './cockpit';
import type { CockpitTuning } from './cockpit';
import { DEFAULT_ROADSIDE_TUNING } from './roadside';
import type { RoadsideTuning } from './roadside';
import { viewTunings, type ViewTunings } from './views';

type Triple = readonly [number, number, number];

/**
 * The measurements of a car the cameras are framed by. A car spec (src/car `CarSpec`) has all of
 * them; the frame is the car's: +X forward, +Y up, +Z right, origin on the road at mid-wheelbase.
 */
export interface CameraCarSize {
  readonly lengthM: number;
  readonly heightM: number;
  readonly wheelbaseM: number;
  /** rear axle to the tail; half of what the wheelbase leaves of the length when not given */
  readonly rearOverhangM?: number;
  /** the driver's eye (where the model's `cockpit_camera` node sits) */
  readonly cockpitCamera?: Triple;
  /** the steering wheel's hub, the nearest thing in front of the eye */
  readonly steeringWheel?: { readonly pivot?: Triple };
}

/**
 * The car the default tunings were made for: the built-in hypercar (src/car `HYPERCAR_SPEC` and
 * the nodes of public/assets/car/strada-car.glb; a unit test keeps the two in step).
 */
export const DESIGN_CAR = Object.freeze({
  lengthM: 4.7,
  heightM: 1.07,
  wheelbaseM: 2.75,
  /** eye (-0.3, 0.9, 0) to the yoke's hub (0.07, 0.64, 0), metres */
  eyeToWheelM: Math.hypot(0.37, 0.26),
});

/**
 * How strongly a taller car pulls the chase camera in: distance ∝ length / height^CHASE_HEIGHT_PULL.
 * 0 would keep the boom's length (a small car far away), 1 brings a coupe so close that the road
 * under its tail touches the bottom of the frame; 0.85 leaves that road a margin of about 5 %.
 */
export const CHASE_HEIGHT_PULL = 0.85;
/** The chase camera stays at least this far behind the car's tail, metres. */
export const MIN_CHASE_STANDOFF = 2.3;

/** Cars outside these ratios to the design car are treated as the nearest car inside them. */
const MIN_RATIO = 0.6;
const MAX_RATIO = 1.9;
/** The near plane never comes closer than this, metres (depth precision), nor farther than the default. */
const MIN_COCKPIT_NEAR = 0.03;

export interface CarCameraFit {
  readonly tpv: Pick<ChaseTuning, 'distance' | 'height' | 'lookHeight' | 'lookAhead' | 'lookAheadMax'>;
  readonly fpv: Pick<CockpitTuning, 'near'>;
  readonly roadside: Pick<RoadsideTuning, 'lookHeight' | 'zoomDistance'>;
  readonly anchors: Pick<AnchorOptions, 'carTargetHeight'>;
  /** the bonnet, side, front, top and look-back cameras (views.ts) */
  readonly views: ViewTunings;
}

function ratio(value: number, design: number): number {
  if (!Number.isFinite(value) || !(value > 0)) return 1;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, value / design));
}

/** Distance from the driver's eye to the steering wheel's hub, or null when the spec does not say. */
export function eyeToWheel(car: CameraCarSize): number | null {
  const eye = car.cockpitCamera;
  const hub = car.steeringWheel?.pivot;
  if (eye === undefined || hub === undefined) return null;
  const d = Math.hypot(hub[0] - eye[0], hub[1] - eye[1], hub[2] - eye[2]);
  return Number.isFinite(d) && d > 0 ? d : null;
}

/** How far the tail is behind the car's origin, metres. */
function tailBehindOrigin(car: CameraCarSize): number {
  const wheelbase = Number.isFinite(car.wheelbaseM) && car.wheelbaseM > 0 ? car.wheelbaseM : DESIGN_CAR.wheelbaseM;
  const length = Number.isFinite(car.lengthM) && car.lengthM > wheelbase ? car.lengthM : wheelbase + 1.9;
  const overhang = car.rearOverhangM !== undefined && Number.isFinite(car.rearOverhangM) && car.rearOverhangM > 0 ? car.rearOverhangM : (length - wheelbase) / 2;
  return wheelbase / 2 + overhang;
}

export function fitCamerasToCar(car: CameraCarSize): CarCameraFit {
  const tall = ratio(car.heightM, DESIGN_CAR.heightM);
  const long = ratio(car.lengthM, DESIGN_CAR.lengthM);
  const axles = ratio(car.wheelbaseM, DESIGN_CAR.wheelbaseM);
  const chase = DEFAULT_CHASE_TUNING;
  const cockpit = DEFAULT_COCKPIT_TUNING;
  const roadside = DEFAULT_ROADSIDE_TUNING;

  // Cockpit: the near plane keeps its share of the distance to the steering wheel when the wheel
  // is closer to the eye than in the design car, so a rim that close is never cut open. It is
  // never pushed out: a roomier cabin has pillars and a headlining just as near as a tight one.
  const reach = eyeToWheel(car);
  const near = reach === null ? cockpit.near : Math.min(cockpit.near, Math.max(MIN_COCKPIT_NEAR, cockpit.near * (reach / DESIGN_CAR.eyeToWheelM)));

  const tail = tailBehindOrigin(car);
  const length = Number.isFinite(car.lengthM) && car.lengthM > tail ? car.lengthM : DESIGN_CAR.lengthM * long;
  const views = viewTunings({
    lengthM: length,
    heightM: DESIGN_CAR.heightM * tall,
    frontM: Math.max(0.5, length - tail),
    tailM: tail,
    chaseHeightM: chase.height * tall,
  });

  return {
    tpv: {
      distance: Math.max((chase.distance * long) / tall ** CHASE_HEIGHT_PULL, tailBehindOrigin(car) + MIN_CHASE_STANDOFF),
      height: chase.height * tall,
      lookHeight: chase.lookHeight * tall,
      lookAhead: chase.lookAhead * axles,
      lookAheadMax: chase.lookAheadMax * long,
    },
    fpv: { near },
    roadside: {
      // the tripods aim at the same share of the body's height, and zoom by the car's length
      lookHeight: roadside.lookHeight * tall,
      zoomDistance: [roadside.zoomDistance[0] * long, roadside.zoomDistance[1] * long],
    },
    anchors: { carTargetHeight: DEFAULT_ANCHOR_OPTIONS.carTargetHeight * tall },
    views,
  };
}
