/**
 * World domain public API (spec: World lane).
 *
 *   buildWorld(ctx)                 → Promise<WorldHandle & extras>  road, terrain, forest, cover, colliders
 *   createAssetLoader(manifestUrl)  → AssetLoader (25 MB first load, 2k streamed in place)
 *   createRoadPath(sceneData.road)  → RoadPath (centripetal Catmull–Rom, arc length, closest, curvature)
 */
export { buildWorld, sunDirectionFromSceneData, type StradaWorld, type WorldBuildContext, type WorldStats } from './world';
export { createAssetLoader, type WorldAssetLoader } from './assets';
export { createRoadPath, CatmullRomRoadPath, type RoadPathSpec } from './road-path';
export { firstLoadTotal, manifestFirstLoadBytes, manifestStreamedBytes, type AssetManifest } from './asset-manifest';
export { FOREST_TIERS } from './forest/forest';
