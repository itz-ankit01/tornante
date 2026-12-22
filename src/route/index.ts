/**
 * Route domain public API (Phase 2b: the lake route).
 *
 *   buildLakeWorld(ctx) → Promise<LakeWorld>   the landform with the road built in, the lake, the
 *                                              wet road, the roadside kit and the planting
 *   LAKE_VIEW_DISTANCE                         the far plane the scene needs (the peaks are far off)
 *
 * The scene's data (road, landform, sections, sky) is src/config/scene-lake.ts.
 */
export { buildLakeWorld, LAKE_VIEW_DISTANCE, type LakeSection, type LakeWorld, type LakeWorldContext, type LakeWorldStats } from './world';
export type { LakeLamp } from './lights';
export { LakeGround, CORRIDOR } from './ground';
export { createLandform, Landform, type LandformSpec } from './landform';
