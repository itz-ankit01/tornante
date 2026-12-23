/**
 * Flora domain public API: the library of trees, shrubs, plants and rocks and the instanced
 * renderer that draws them.
 *
 *   const flora = await createFlora({ scene, assets, tier, physics });
 *   flora.addChunk('lake-12', [{ species: 'fir-a', transforms }]);
 *   flora.update(dt, camera);            // once per rendered frame
 *
 * Species ids, kinds and tags are in `flora.species` (the catalogue is
 * public/assets/flora/index.json, built by scripts/assets/flora-build.mjs).
 */
export { createFlora } from './flora';
export { FLORA_STRIDE } from './types';
export type { Flora, FloraAtlas, FloraBatch, FloraContext, FloraGround, FloraGroundStats, FloraKind, FloraSpecies, FloraStats } from './types';
export { FLORA_TIERS, KIND_POLICY, lodRanges, type FloraTier, type LodRanges } from './tiers';
export type { FloraIndex, SpeciesRecord } from './catalog';
