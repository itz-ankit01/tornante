// The CC0 assets Strada's world self-hosts, and how each is served.
// Sources: Poly Haven (https://polyhaven.com, CC0) and ambientCG (https://ambientcg.com, CC0).
// Every asset is downloaded once into a local cache by fetch-assets.mjs, processed into
// public/assets/ and recorded in public/assets/LICENSES.md and public/assets/manifest.json.

/**
 * Ground and road materials from Poly Haven. Served as:
 *  - `diff`  sRGB albedo, WebP
 *  - `nao`   linear, R/G = OpenGL normal X/Y (Z is rebuilt in the shader), B = ambient occlusion
 *  - `nr`    linear, R/G = OpenGL normal X/Y, B = roughness (used where AO is flat, e.g. asphalt)
 */
export const POLYHAVEN_TEXTURES = [
  { id: 'clean_asphalt', packs: ['diff', 'nr'] },
  { id: 'dry_decay_leaves', packs: ['diff', 'nao'] },
  { id: 'leaves_forest_ground', packs: ['diff', 'nao'] },
  { id: 'leafy_grass', packs: ['diff', 'nao'] },
];

/** ambientCG materials. `atlas` keeps colour and opacity separate (read on the CPU to build leaf sprays). */
export const AMBIENTCG_TEXTURES = [
  { id: 'ScatteredLeaves008', packs: ['diff', 'nao'] },
  { id: 'Bark005', packs: ['diff', 'nao'] },
  { id: 'LeafSet007', packs: ['color', 'opacity'] },
];

export const POLYHAVEN_HDRIS = [{ id: 'autumn_forest_04' }];

/**
 * Poly Haven models. `alpha`: the model ships a separate alpha map that the glTF does not
 * reference. `decimate`: target triangles per mesh (Blender collapse) — the scans are far denser
 * than a roadside prop needs (the log alone is 83k triangles).
 */
export const POLYHAVEN_MODELS = [
  { id: 'fern_02', alpha: true, decimate: 1400 },
  { id: 'grass_medium_01', alpha: true, decimate: 900 },
  { id: 'dead_tree_trunk_02', alpha: false, decimate: 7000 },
  { id: 'tree_stump_01', alpha: false, decimate: 5000 },
  { id: 'dry_branches_medium_01', alpha: false, decimate: 1500 },
];

export const BLENDER = 'tools/blender/Blender.app/Contents/MacOS/Blender';

/** Sizes: `small` is the first-load set, `large` is streamed after the first drive (review decision R3). */
export const TEXTURE_SIZES = { small: '1k', large: '2k' };
/** Props are small on screen: 512 px first, Poly Haven's 1k streamed. */
export const MODEL_TEXTURE_SIZES = { small: 512, large: '1k' };

/** First-load budget (R3): 25 MB compressed, including JS, WASM and the car. */
export const FIRST_LOAD_BUDGET_BYTES = 25 * 1024 * 1024;

/**
 * Estimates for the parts of the first load that the world lane does not produce, measured on
 * 2026-12-21 (gzip -9 of the r188 builds and Rapier 0.21 compat bundle) or taken from the spec.
 */
export const EXTERNAL_FIRST_LOAD_ESTIMATES = {
  // three.core.js + three.webgpu.js gzipped (298 KB + 290 KB) plus app code headroom
  js: 900 * 1024,
  // @dimforge/rapier3d-compat 0.21.0 rapier.mjs (inlined WASM) gzipped: 1,655,246 bytes
  wasm: 1_655_246,
  // car lane budget: strada-car.glb <= 6 MB (spec); replaced by the real size when the file exists
  car: 6 * 1024 * 1024,
};

export const USER_AGENT = 'Mozilla/5.0 (asset fetch)';
