// The CC0 assets the roadside kit (src/dressing) self-hosts under public/assets/dressing/.
// Sources: Poly Haven (https://polyhaven.com, CC0) and ambientCG (https://ambientcg.com, CC0).
// fetch-textures.mjs downloads each once into a cache, packs it and writes manifest.json and
// LICENSES.md next to the textures.

/**
 * PBR sets from Poly Haven. Served as:
 *  - `diff`  sRGB albedo, WebP
 *  - `nor`   linear JPEG 4:4:4, R/G = OpenGL normal X/Y (Z rebuilt in the shader), B = roughness
 *  - `aoh`   linear JPEG 4:4:4 at half size, R = ambient occlusion, G = height (displacement)
 * `tile` is the real-world size of one repeat in metres (Poly Haven's `dimensions`), kept in the
 * manifest so materials tile at true scale.
 */
export const POLYHAVEN_SETS = [
  { id: 'marble_cliff_03', tile: 5.75, packs: ['diff', 'nor', 'aoh'], use: 'rock faces: the large-scale fracture pattern of a cliff' },
  { id: 'cliff_side', tile: 1.83, packs: ['diff', 'nor'], use: 'rock faces: bedded close-up detail; fallen stones, tunnel rock, wall copings' },
  { id: 'broken_wall', tile: 3.0, packs: ['diff', 'nor', 'aoh'], use: 'dry-stone walls' },
  { id: 'castle_wall_slates', tile: 2.5, packs: ['diff', 'nor', 'aoh'], use: 'mortared retaining walls' },
  { id: 'large_sandstone_blocks_01', tile: 3.0, packs: ['diff', 'nor', 'aoh'], use: 'viaduct, tunnel portal' },
  { id: 'dirty_concrete', tile: 3.0, packs: ['diff', 'nor'], use: 'kerbs, gullies, footings, viaduct deck' },
  { id: 'rocky_trail', tile: 2.0, packs: ['diff', 'nor', 'aoh'], use: 'scree and soil at the foot and the brow of rock faces' },
  { id: 'dry_decay_leaves', tile: 2.0, packs: ['diff', 'nor', 'aoh'], use: 'heaps of fallen leaves against kerbs, rails and walls' },
];

/**
 * Sets packed elsewhere from sources already on disk (not downloaded by fetch-textures.mjs): this
 * script carries their files, manifest entries and licence lines over as they are. Run the packer
 * named first.
 */
export const LOCAL_SETS = [
  { id: 'gravel_040', tile: 1.8, packs: ['diff', 'nor', 'aoh'], source: 'ambientCG', page: 'https://ambientcg.com/a/Gravel040', asset: 'Gravel040', packedBy: 'scripts/dressing/pack_road.py', use: 'gravel shoulder strips and the verge strip' },
];

/**
 * Scanned props from Poly Haven. The geometry is decimated in Blender and baked into a source
 * module (bake-branches.mjs → src/dressing/elements/branch-data.ts) so the kit can merge it into
 * its chunk meshes; the textures are packed like the PBR sets (`diff` with the scan's ambient
 * occlusion multiplied in, `nor` = normal XY + roughness), served at 512 px and 1k.
 */
export const POLYHAVEN_MODELS = [
  { id: 'dry_branches_medium_01', packs: ['diff', 'nor'], use: 'fallen branches on the verge' },
];

/**
 * ambientCG leaf and grass atlases, read on the CPU by bake-foliage-atlas.mjs and composed into
 * one RGBA atlas of our own layout (ivy sprays, grass tufts, leaf litter clusters) and its
 * normal + occlusion twin.
 */
export const AMBIENTCG_ATLAS_SOURCES = [
  { id: 'LeafSet017', use: 'ivy leaves' },
  { id: 'LeafSet011', use: 'dry beech-like leaves' },
  { id: 'Foliage001', use: 'grass blades' },
  { id: 'Foliage002', use: 'dry grass seed heads' },
];

export const TEXTURE_SIZES = { small: '1k', large: '2k' };
export const USER_AGENT = 'asset-fetch/1.0';
/** Budget for the first-load (1k) set of this lane, bytes. */
export const DRESSING_FIRST_LOAD_BUDGET = 12 * 1024 * 1024;
