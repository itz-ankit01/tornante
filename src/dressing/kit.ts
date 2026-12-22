/**
 * The roadside kit's parts, for custom assemblies (a world placing one viaduct, a test scene with
 * a single rail, a dev page): the element builders, which write into mesh builders; the node
 * materials; the geometry and plan helpers. The game itself needs only './index'.
 */
export { buildDressingGeometry, createDressingColliders, LEAF_TINT, tunnelEnclosure, type DressingColliders } from './dressing';
export { chunkLod, LANDMARK_DISTANCE, type ChunkLod } from './tiers';
export {
  cutProfile, delineatorSpacing, advisorySpeed, LAYOUT, RAIL_BAY, DELINEATOR_MAX_SPACING, CUT_FACE_SLOPE, CLUTTER_FULL, MIN_VIADUCT, MIN_TUNNEL,
} from './plan';
export { RoadSurface, sampleRoadProfile, findBends, stationsAlongEdge, edgeLength, type RoadProfile, type SurfaceOptions } from './road-profile';
export { puddleDepth } from './puddle-mask';
export { SyntheticRoad, createSyntheticRoad, createDevRoad, DEV_ROAD_SEGMENTS, DEV_ROAD_FEATURES, type RoadSegment, type SyntheticRoadOptions } from './synthetic-road';
export { loadDressingTextures, DRESSING_SETS, type DressingTextures, type DressingTextureGroup, type DressingTextureSet } from './assets';
export { layoutSignAtlas, drawSignAtlas, cellUv, plateKey, type SignAtlasLayout } from './sign-atlas';

// element builders
export { ChunkSet, createParts, BUCKETS, type BucketName, type Parts } from './elements/parts';
export { buildGuardrail, wBeamProfile, RAIL, type GuardrailOptions, type GuardrailResult } from './elements/guardrail';
export { buildSignPost, plateOutline, SIGN, type SignOptions } from './elements/signs';
export { buildDelineator, DELINEATOR, type DelineatorOptions } from './elements/delineators';
export { buildRockFace, rockFaceLayout, rockFaceColliders, bedding, ROCK, type RockOptions, type RockFaceResult, type RockFaceLayout } from './elements/rock';
export { buildRetainingWall, buildDryStoneWall, type WallOptions } from './elements/walls';
export { buildKerb, buildDrain, buildShoulder, KERB, DRAIN, type KerbOptions } from './elements/kerbs';
export { buildViaduct, viaductLayout, intradosAt, archesFor, VIADUCT, type ViaductOptions, type ViaductLayout, type ViaductResult } from './elements/viaduct';
export { buildTunnel, boreProfile, boreEnclosure, lampStations, TUNNEL, type TunnelOptions, type TunnelResult } from './elements/tunnel';
export { buildBranch, buildLeafDrift, buildGrassTuft, branchPrefab } from './elements/clutter';
export { emitGrassTuft, emitLeafCard, emitLeaf, emitIvy, emitHanging, foliageRect, FOLIAGE_CELLS } from './elements/foliage';
export { emitStone, emitSlab } from './elements/stones';
export { upstandColliders, rampRun } from './elements/ramps';
export { MeshBuilder, type MeshData, type ColliderBox } from './mesh-builder';
export { toGeometry } from './three-geometry';

// materials (for assemblies that build their own meshes from the buckets)
export { createSteelMaterial } from './materials/steel';
export { createSheetMaterial, SUN_REFERENCE, type SheetMaterial } from './materials/sheet';
export { createRockMaterial, LAMP_COLOR, type RockMaterial } from './materials/rock';
export { createMasonryMaterial, type MasonryOptions } from './materials/masonry';
export { createConcreteMaterial } from './materials/concrete';
export { createGravelMaterial } from './materials/gravel';
export { createLitterMaterial } from './materials/litter';
export { createFoliageMaterial } from './materials/foliage';
export { createWoodMaterial } from './materials/wood';
export { createGlowMaterial } from './materials/glow';
