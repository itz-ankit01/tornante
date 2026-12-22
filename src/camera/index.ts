/**
 * camera/ — the player's eight camera views (views.ts: chase, cockpit, bonnet, left, right, front,
 * top, roadside), each also turned round while the player looks back, and the title screen's orbit.
 *
 *   const cameras = createCameraDirector({ road: world.road, aspect: w / h });
 *   render.setCamera(cameras.camera);           // one camera object for every mode
 *   cameras.onCut(() => resetTemporalHistory());
 *   // per frame, after loop.advance():
 *   const cam = cameras.update(interpolator.sample(alpha), car.cockpitAnchor, frameDt);
 *   if (cameras.projectionVersion !== seenVersion) { seenVersion = cameras.projectionVersion; render.setCamera(cam); }
 *
 * The default tunings frame the built-in hypercar. For any other car pass what `fitCamerasToCar(car.spec)`
 * returns (car-fit.ts): chase distance and height, the cockpit's near plane and the roadside aim then
 * follow the car's length, height, wheelbase and cockpit geometry.
 */
export { createCameraDirector } from './director';
export type {
  CameraCut,
  CameraCutReason,
  CameraDirectorContext,
  CameraDirectorOptions,
  StradaCameraDirector,
} from './director';
export { generateRoadsideAnchors, DEFAULT_ANCHOR_OPTIONS } from './anchors';
export type { AnchorKind, AnchorOptions, RoadsideAnchor } from './anchors';
export { DEFAULT_CHASE_TUNING } from './chase';
export type { ChaseTuning } from './chase';
export { DEFAULT_COCKPIT_TUNING } from './cockpit';
export type { CockpitTuning } from './cockpit';
export { DEFAULT_ROADSIDE_TUNING } from './roadside';
export type { RoadsideTuning } from './roadside';
export { DEFAULT_SELECTION_PARAMS } from './selection';
export type { SelectionParams } from './selection';
export type { SpringParams } from './spring';
export { CHASE_HEIGHT_PULL, DESIGN_CAR, eyeToWheel, fitCamerasToCar, MIN_CHASE_STANDOFF } from './car-fit';
export type { CameraCarSize, CarCameraFit } from './car-fit';
export { REFERENCE_ASPECT, verticalFovForAspect } from './fov';
export { CAMERA_VIEW_LABEL, CAMERA_VIEWS, isCameraView, viewFamily, viewForMode, viewListener, viewTunings } from './views';
export type { CameraView, HeightAt, MountTuning, OrbitTuning, ViewCarSize, ViewTunings } from './views';
