/**
 * The flora library's species table: which source objects become which species, at what detail,
 * and how each is tagged and shaded. Read by scripts/assets/flora-build.mjs.
 *
 * Fields
 *   id, kind, tags       the FloraSpecies contract (src/flora/types.ts)
 *   src                  'ph:<asset>' (Poly Haven .blend) or 'ov:<key>' (Objaverse .glb), see flora-sources.mjs
 *   near / mid           object names ('*' = every mesh, '/regex/') of the near and middle levels.
 *                        A missing middle level is derived from the near one by reduction; the
 *                        impostor is baked from the prepared near level.
 *   nearTris / midTris   triangle targets (wood and rock by collapse, foliage by card pruning)
 *   scale / height       uniform scale, or the height in metres to scale to
 *   clump                small plants gathered into one patch: { objects, mid?, count, radius, scale:[lo,hi] }
 *   impostor             { views, size } bakes the far level; omitted for rocks, logs and plants
 *   cards                small plants: crossed cards with baked side views are the far level
 *                        ({ only: true } = the cards are the only level, as for grass)
 *   look                 shading notes passed to the runtime (catalog.ts LookRecord)
 *   group                species sharing textures use the same texture group name automatically
 */

const ph = (asset, name, lod) => `${asset}_${name}_LOD${lod}`;
const IMP = { views: 12, size: 2048 };
const IMP_SMALL = { views: 8, size: 1024 };

const firYoung = (v, near, mid) => ({
  id: `fir-young-${v}`, kind: 'tree', tags: ['conifer', 'fir', 'alpine', 'forest', 'young'], src: 'ph:fir_sapling_medium', near: [ph('fir_sapling_medium', v, 1)], nearTris: near, midTris: mid, midWoodShare: 0.25, impostor: IMP,
  look: { transmission: 0.3, bend: 0.5, leafTint: [0.82, 0.95, 0.8] },
});
const fir = (v, near, mid) => ({
  id: `fir-${v}`, kind: 'tree', tags: ['conifer', 'fir', 'alpine', 'forest', 'tall'], src: 'ph:fir_tree_01', near: [`fir_tree_01_${v}_LOD2`], nearTris: near, midTris: mid, woodShare: 0.3, midWoodShare: 0.25, impostor: IMP,
  look: { transmission: 0.3, bend: 0.5, leafTint: [0.82, 0.95, 0.8] },
});
const birch = (id, key, near, mid, kind = 'tree', extra = {}) => ({
  id, kind, tags: ['broadleaf', 'birch', 'lakeside', 'forest', ...(kind === 'sapling' ? ['young'] : [])], src: `ov:${key}`,
  near: ['*'], nearTris: near, midTris: mid, impostor: IMP, look: { transmission: 0.75, bend: 0.5, moss: 0.1 }, ...extra,
});
const bush = (id, v, near, mid, scale) => ({
  id, kind: 'shrub', tags: ['shrub', 'broadleaf', 'undergrowth', 'forest-floor', 'verge'], src: 'ph:searsia_lucida',
  near: [ph('searsia_lucida', v, 2)], nearTris: near, midTris: mid, scale, woodShare: 0.25, impostor: IMP_SMALL,
  look: { transmission: 0.6, bend: 0.45, leafTint: [0.8, 1.0, 0.72] },
});
const brush = (id, v, near, mid) => ({
  id, kind: 'shrub', tags: ['shrub', 'brush', 'twigs', 'undergrowth', 'forest-floor'], src: 'ph:shrub_02',
  near: [ph('shrub_02', v, 1)], mid: [ph('shrub_02', v, 2)], nearTris: near, midTris: mid, impostor: IMP_SMALL,
  look: { transmission: 0.6, bend: 0.3 },
});
const fern = (v, near) => ({
  id: `fern-${v}`, kind: 'plant', tags: ['fern', 'forest-floor', 'undergrowth', 'cliff-foot'], src: 'ph:fern_02', near: [`fern_02_${v}`], scale: 2.0, nearTris: near, cards: { views: 3, size: 1024 },
  look: { transmission: 0.7, bend: 0.35 },
});
const mossRock = (id, obj, near, mid) => ({
  id, kind: 'rock', tags: ['rock', 'boulder', 'moss', 'forest-floor', 'lakeside'], src: 'ph:rock_moss_set_01', near: [obj], nearTris: near, midTris: mid, look: { moss: 0.5 },
});
const smallRock = (id, obj, near, mid) => ({
  id, kind: 'rock', tags: ['rock', 'stone', 'moss', 'verge', 'forest-floor'], src: 'ph:rock_moss_set_02', near: [obj], nearTris: near, midTris: mid, look: { moss: 0.45 },
});

export const SPECIES = [
  // ---------------------------------------------------------------- conifers
  firYoung('a', 14000, 1900), firYoung('b', 10500, 1600), firYoung('c', 9500, 1400),
  fir('a', 16000, 2400), fir('b', 13500, 2100), fir('c', 11500, 1900),

  // ---------------------------------------------------------------- broadleaf
  birch('birch-a', 'gt-birch-05', 11000, 2600),
  birch('birch-b', 'gt-birch-06', 10500, 2500),
  birch('birch-young-a', 'gt-birch-01', 4200, 900, 'sapling', { height: 5.6 }),
  birch('birch-young-b', 'gt-birch-02', 4000, 850, 'sapling', { height: 6.2 }),
  {
    id: 'oak-a', kind: 'tree', tags: ['broadleaf', 'oak', 'forest', 'canopy', 'spreading'], src: 'ov:europan-tree-a',
    near: ['*'], nearTris: 17500, midTris: 2800, woodShare: 0.3, midWoodShare: 0.2, impostor: IMP, look: { transmission: 0.65, bend: 0.55, moss: 0.4, leafTint: [1.9, 1.45, 1.7] },
  },
  {
    id: 'oak-b', kind: 'tree', tags: ['broadleaf', 'oak', 'forest', 'canopy'], src: 'ov:europan-tree-b',
    near: ['*'], nearTris: 15500, midTris: 2500, woodShare: 0.25, midWoodShare: 0.2, impostor: IMP, look: { transmission: 0.65, bend: 0.55, moss: 0.4, leafTint: [1.9, 1.45, 1.7] },
  },

  // ---------------------------------------------------------------- shrubs
  bush('bush-leafy-a', 'e', 3400, 600, 1.5),
  bush('bush-leafy-b', 'f', 2600, 480, 1.9),
  bush('bush-leafy-c', 'g', 2400, 450, 1.9),
  bush('bush-leafy-d', 'd', 4200, 700, 1.3),
  {
    id: 'bush-large-a', kind: 'shrub', tags: ['shrub', 'broadleaf', 'undergrowth', 'forest-edge', 'large'], src: 'ph:searsia_burchellii',
    near: ['searsia_burchellii_small_LOD2'], nearTris: 5200, midTris: 900, scale: 1.25, woodShare: 0.25, impostor: IMP_SMALL,
    look: { transmission: 0.55, bend: 0.45, leafTint: [0.85, 1.0, 0.75] },
  },
  brush('brush-a', 'a', 2600, 500), brush('brush-b', 'c', 2800, 550),
  {
    id: 'azalea-pink', kind: 'shrub', tags: ['shrub', 'flower', 'pink', 'verge', 'lakeside'], src: 'ov:azalea',
    near: ['*'], scale: 2.1, nearTris: 3200, midTris: 600, impostor: IMP_SMALL, look: { transmission: 0.6, bend: 0.35 },
  },

  // ---------------------------------------------------------------- ferns, grass, flowers (one level, fade by distance)
  fern('a', 420), fern('b', 560), fern('c', 560), fern('d', 420),
  {
    id: 'grass-tuft-a', kind: 'grass', tags: ['grass', 'verge', 'meadow', 'lakeside', 'tall'], src: 'ph:grass_medium_01',
    clump: { objects: ['grass_medium_01_tall_a_LOD0', 'grass_medium_01_tall_b_LOD0', 'grass_medium_01_mid_a_LOD0', 'grass_medium_01_tall_c_LOD0', 'grass_medium_01_mid_b_LOD0', 'grass_medium_01_large_b_LOD1', 'grass_medium_01_mid_c_LOD0', 'grass_medium_01_small_a_LOD0'], count: 26, radius: 0.5, scale: [1.7, 2.6], seed: 11 },
    cards: { views: 3, size: 1024, only: true }, look: { transmission: 0.55, bend: 0.6, leafTint: [0.72, 0.95, 0.5] },
  },
  {
    id: 'grass-tuft-b', kind: 'grass', tags: ['grass', 'verge', 'meadow', 'forest-floor'], src: 'ph:grass_medium_01',
    clump: { objects: ['grass_medium_01_mid_a_LOD0', 'grass_medium_01_large_a_LOD1', 'grass_medium_01_mid_b_LOD0', 'grass_medium_01_large_c_LOD1', 'grass_medium_01_small_b_LOD0', 'grass_medium_01_tall_a_LOD0', 'grass_medium_01_mid_c_LOD0'], count: 22, radius: 0.55, scale: [1.5, 2.2], seed: 12 },
    cards: { views: 3, size: 1024, only: true }, look: { transmission: 0.55, bend: 0.6, leafTint: [0.72, 0.95, 0.5] },
  },
  {
    id: 'grass-low', kind: 'grass', tags: ['grass', 'verge', 'meadow', 'low'], src: 'ph:grass_medium_02',
    clump: { objects: ['grass_medium_02_a', 'grass_medium_02_c', 'grass_medium_02_e', 'grass_medium_02_b', 'grass_medium_02_d'], count: 16, radius: 0.55, scale: [1.2, 1.8], seed: 13 },
    cards: { views: 3, size: 1024, only: true }, look: { transmission: 0.55, bend: 0.6, leafTint: [0.72, 0.95, 0.5] },
  },
  {
    id: 'flower-yellow', kind: 'plant', tags: ['flower', 'yellow', 'verge', 'meadow', 'forest-floor'], src: 'ph:celandine_01', nearTris: 420, cards: { views: 3, size: 1024 },
    clump: { objects: ['celandine_01_a_LOD1', 'celandine_01_b_LOD1', 'celandine_01_c_LOD2', 'celandine_01_d_LOD2', 'celandine_01_e_LOD1'], count: 7, radius: 0.42, scale: [1.6, 2.4], seed: 21 },
    look: { transmission: 0.55, bend: 0.3 },
  },
  {
    id: 'flower-pink', kind: 'plant', tags: ['flower', 'pink', 'magenta', 'verge', 'forest-floor', 'lakeside'], src: 'ph:periwinkle_plant', nearTris: 520, cards: { views: 3, size: 1024 },
    clump: { objects: ['periwinkle_plant_01_LOD4', 'periwinkle_plant_02_LOD4', 'periwinkle_plant_03_LOD3', 'periwinkle_plant_04_LOD3', 'periwinkle_plant_05_LOD3', 'periwinkle_plant_02_LOD4'], count: 8, radius: 0.42, scale: [1.3, 2.0], seed: 22 },
    look: { transmission: 0.55, bend: 0.3 },
  },
  {
    id: 'dandelion', kind: 'plant', tags: ['flower', 'yellow', 'verge', 'meadow', 'low'], src: 'ph:dandelion_01', nearTris: 360, cards: { views: 3, size: 1024 },
    clump: { objects: ['dandelion_01_a_LOD3', 'dandelion_01_b_LOD3', 'dandelion_01_c_LOD2', 'dandelion_01_d_LOD2', 'dandelion_01_e_LOD2'], count: 5, radius: 0.36, scale: [1.5, 2.2], seed: 23 },
    look: { transmission: 0.55, bend: 0.3 },
  },
  {
    id: 'flower-orange', kind: 'plant', tags: ['flower', 'orange', 'meadow', 'verge', 'alpine'], src: 'ph:flower_gazania', nearTris: 420, cards: { views: 3, size: 1024 },
    clump: { objects: ['flower_gazania_e_LOD2', 'flower_gazania_f_LOD2', 'flower_gazania_g_LOD3', 'flower_gazania_h_LOD3', 'flower_gazania_d_LOD2'], count: 5, radius: 0.4, scale: [1.3, 1.9], seed: 24 },
    look: { transmission: 0.5, bend: 0.3 },
  },
  {
    id: 'herb-white', kind: 'plant', tags: ['flower', 'white', 'herb', 'undergrowth', 'forest-floor', 'verge', 'tall'], src: 'ph:shrub_01', nearTris: 520, cards: { views: 3, size: 1024 },
    clump: { objects: ['shrub_01_a_LOD3', 'shrub_01_b_LOD3', 'shrub_01_c_LOD3', 'shrub_01_d_LOD3', 'shrub_01_e_LOD3'], count: 7, radius: 0.36, scale: [1.6, 2.4], seed: 27 },
    look: { transmission: 0.6, bend: 0.3 },
  },
  {
    id: 'sprigs', kind: 'plant', tags: ['plant', 'leafy', 'undergrowth', 'forest-floor', 'cliff-foot'], src: 'ph:shrub_04', nearTris: 600, cards: { views: 3, size: 1024 },
    clump: { objects: ['shrub_04_a_LOD2', 'shrub_04_b_LOD2', 'shrub_04_c_LOD2', 'shrub_04_d_LOD2'], count: 6, radius: 0.34, scale: [2.0, 3.0], seed: 28 },
    look: { transmission: 0.65, bend: 0.35 },
  },
  {
    id: 'clover', kind: 'plant', tags: ['plant', 'clover', 'flower', 'low', 'verge', 'forest-floor'], src: 'ph:shrub_sorrel_01', nearTris: 420, cards: { views: 3, size: 1024 },
    clump: { objects: ['shrub_sorrel_01_a', 'shrub_sorrel_01_b', 'shrub_sorrel_01_d', 'shrub_sorrel_01_e', 'shrub_sorrel_01_f'], count: 9, radius: 0.3, scale: [2.4, 3.4], seed: 29 },
    look: { transmission: 0.6, bend: 0.4 },
  },
  {
    id: 'nettle', kind: 'plant', tags: ['plant', 'undergrowth', 'forest-floor', 'verge', 'tall'], src: 'ph:nettle_plant', nearTris: 480, cards: { views: 3, size: 1024 },
    clump: { objects: ['nettle_plant_tall_a_LOD3', 'nettle_plant_tall_b_LOD3', 'nettle_plant_medium_a_LOD3', 'nettle_plant_medium_b_LOD3'], count: 6, radius: 0.3, scale: [2.4, 3.6], seed: 25 },
    look: { transmission: 0.6, bend: 0.3 },
  },
  {
    id: 'weeds', kind: 'plant', tags: ['plant', 'verge', 'undergrowth', 'low'], src: 'ph:weed_plant_02', nearTris: 380, cards: { views: 3, size: 1024 },
    clump: { objects: ['weed_plant_02_a_LOD2', 'weed_plant_02_b_LOD2', 'weed_plant_02_c_LOD2', 'weed_plant_02_d_LOD2', 'weed_plant_02_e_LOD2'], count: 6, radius: 0.4, scale: [1.6, 2.4], seed: 26 },
    look: { transmission: 0.55, bend: 0.3 },
  },
  {
    id: 'ivy-hanging', kind: 'shrub', tags: ['ivy', 'creeper', 'cliff-face', 'hanging'], src: 'ov:ivy-hanging',
    near: ['/Material\\.001/'], scale: 0.01, frame: 'bbox', nearTris: 1100, midTris: 300, look: { transmission: 0.6, bend: 0.1, wind: 0.4 },
  },

  // ---------------------------------------------------------------- rocks
  mossRock('rock-mossy-a', 'rock_moss_set_01_rock01', 3600, 480),
  mossRock('rock-mossy-b', 'rock_moss_set_01_rock02', 3600, 480),
  mossRock('rock-mossy-c', 'rock_moss_set_01_rock04', 3400, 460),
  mossRock('rock-mossy-d', 'rock_moss_set_01_rock05', 3600, 480),
  mossRock('rock-mossy-e', 'rock_moss_set_01_rock06', 3200, 440),
  smallRock('rock-small-a', 'rock_moss_set_02_rock08', 1800, 260),
  smallRock('rock-small-b', 'rock_moss_set_02_rock11', 2000, 280),
  smallRock('rock-small-c', 'rock_moss_set_02_rock13', 2000, 280),
  {
    id: 'boulder-a', kind: 'rock', tags: ['rock', 'boulder', 'lichen', 'lakeside', 'alpine'], src: 'ph:boulder_01',
    near: ['boulder_01_LOD3'], nearTris: 4200, midTris: 560, look: { moss: 0.4 },
  },
  {
    id: 'boulder-b', kind: 'rock', tags: ['rock', 'boulder', 'alpine', 'scree'], src: 'ph:namaqualand_boulder_03',
    near: ['namaqualand_boulder_03_LOD3'], nearTris: 4000, midTris: 520, look: { moss: 0.45, desaturate: 0.7, woodTint: [0.84, 0.86, 0.9] },
  },
  {
    id: 'boulder-c', kind: 'rock', tags: ['rock', 'boulder', 'alpine', 'scree'], src: 'ph:namaqualand_boulder_04',
    near: ['namaqualand_boulder_04_LOD3'], nearTris: 4000, midTris: 520, look: { moss: 0.45, desaturate: 0.7, woodTint: [0.84, 0.86, 0.9] },
  },

  // ---------------------------------------------------------------- cliffs and rock faces
  {
    id: 'cliff-a', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting', 'moss'], src: 'ph:rock_face_01',
    near: ['rock_face_01'], nearTris: 12000, midTris: 2400, look: { moss: 0.5, desaturate: 0.5 },
  },
  {
    id: 'cliff-b', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting', 'moss'], src: 'ph:rock_face_02',
    near: ['rock_face_02'], nearTris: 12000, midTris: 2400, look: { moss: 0.5, desaturate: 0.5 },
  },
  {
    id: 'cliff-c', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting', 'tall', 'lichen'], src: 'ph:mountainside',
    near: ['mountainside_LOD3'], nearTris: 15000, midTris: 3000, look: { moss: 0.45, desaturate: 0.5 },
  },
  {
    id: 'cliff-d', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting', 'long'], src: 'ph:namaqualand_cliff_02',
    near: ['namaqualand_cliff_02_LOD3'], nearTris: 16000, midTris: 3200, look: { moss: 0.5, desaturate: 0.7, woodTint: [0.84, 0.86, 0.9] },
  },
  {
    id: 'cliff-e', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting'], src: 'ph:namaqualand_cliff_01',
    near: ['namaqualand_cliff_01_LOD3'], nearTris: 10000, midTris: 2000, look: { moss: 0.5, desaturate: 0.7, woodTint: [0.84, 0.86, 0.9] },
  },
  {
    id: 'cliff-long', kind: 'cliff', tags: ['cliff', 'rock-face', 'cutting', 'long', 'tall'], src: 'ph:coastal_cliff_02',
    near: ['coastal_cliff_02_LOD3'], nearTris: 30000, midTris: 6000, look: { moss: 0.45 },
  },

  // ---------------------------------------------------------------- logs, stumps, roots
  {
    id: 'log-a', kind: 'log', tags: ['log', 'deadwood', 'forest-floor', 'moss'], src: 'ph:dead_tree_trunk_02',
    near: ['dead_tree_trunk_02_LOD3'], nearTris: 4200, midTris: 600, look: { moss: 0.6 },
  },
  {
    id: 'log-b', kind: 'log', tags: ['log', 'deadwood', 'forest-floor'], src: 'ph:dead_tree_trunk', near: ['dead_tree_trunk'], nearTris: 2600, midTris: 400, look: { moss: 0.5 },
  },
  {
    id: 'stump-a', kind: 'log', tags: ['stump', 'deadwood', 'forest-floor', 'moss'], src: 'ph:tree_stump_01', near: ['tree_stump_01'], nearTris: 3600, midTris: 500, look: { moss: 0.6 },
  },
  {
    id: 'stump-b', kind: 'log', tags: ['stump', 'deadwood', 'forest-floor', 'moss'], src: 'ph:tree_stump_02', near: ['tree_stump_02'], nearTris: 3600, midTris: 500, look: { moss: 0.6 },
  },
  {
    id: 'roots-a', kind: 'log', tags: ['roots', 'deadwood', 'forest-floor', 'cliff-foot'], src: 'ph:root_cluster_01', near: ['root_cluster_01'], nearTris: 5000, midTris: 700, look: { moss: 0.5 },
  },
  {
    id: 'branch-a', kind: 'log', tags: ['branch', 'deadwood', 'forest-floor', 'verge'], src: 'ph:dry_branches_medium_01', near: ['dry_branches_medium_01_a'], nearTris: 1500, midTris: 300, look: { moss: 0.2 },
  },
];
