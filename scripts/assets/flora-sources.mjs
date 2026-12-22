/**
 * Where the flora library's source models come from.
 *
 *  - POLYHAVEN: scanned and artist-made models with ready levels of detail inside their .blend
 *    files (https://polyhaven.com). `tex` is the resolution of the texture maps fetched for the
 *    streamed (large) variant; the first-load variant is made from it.
 *  - OBJAVERSE: Sketchfab models through the Objaverse mirror on Hugging Face.
 *
 * `scripts/assets/flora-fetch.mjs` downloads these into work/flora/raw (never served);
 * `scripts/assets/flora-build.mjs` prepares what is listed in flora-species.mjs.
 */
export const USER_AGENT = 'asset-fetch/1.0';
export const BLENDER = 'tools/blender/Blender.app/Contents/MacOS/Blender';

/** Poly Haven model ids. `tex`: map resolution to fetch ('2k' trees, '1k' everything else). */
export const POLYHAVEN = [
  // conifers
  { asset: 'fir_tree_01', tex: '2k' },
  { asset: 'fir_sapling_medium', tex: '2k' },
  { asset: 'pine_tree_01', tex: '2k' },
  { asset: 'pine_sapling_medium', tex: '2k' },
  // broadleaf
  { asset: 'jacaranda_tree', tex: '2k' },
  { asset: 'island_tree_01', tex: '2k' },
  { asset: 'island_tree_02', tex: '2k' },
  { asset: 'island_tree_03', tex: '2k' },
  { asset: 'tree_small_02', tex: '2k' },
  // shrubs and saplings
  { asset: 'shrub_01', tex: '1k' },
  { asset: 'shrub_02', tex: '1k' },
  { asset: 'shrub_03', tex: '1k' },
  { asset: 'shrub_04', tex: '1k' },
  { asset: 'searsia_lucida', tex: '1k' },
  { asset: 'searsia_burchellii', tex: '1k' },
  { asset: 'wild_rooibos_bush', tex: '1k' },
  { asset: 'anthurium_botany_01', tex: '1k' },
  // plants, flowers, grass
  { asset: 'fern_02', tex: '1k' },
  { asset: 'nettle_plant', tex: '1k' },
  { asset: 'weed_plant_02', tex: '1k' },
  { asset: 'celandine_01', tex: '1k' },
  { asset: 'dandelion_01', tex: '1k' },
  { asset: 'periwinkle_plant', tex: '1k' },
  { asset: 'shrub_sorrel_01', tex: '1k' },
  { asset: 'flower_empodium', tex: '1k' },
  { asset: 'flower_gazania', tex: '1k' },
  { asset: 'flower_ursinia', tex: '1k' },
  { asset: 'flower_heliophila', tex: '1k' },
  { asset: 'grass_medium_01', tex: '1k' },
  { asset: 'grass_medium_02', tex: '1k' },
  { asset: 'grass_bermuda_01', tex: '1k' },
  { asset: 'moss_01', tex: '1k' },
  // rocks and cliffs
  { asset: 'boulder_01', tex: '1k' },
  { asset: 'rock_moss_set_01', tex: '1k' },
  { asset: 'rock_moss_set_02', tex: '1k' },
  { asset: 'namaqualand_boulder_03', tex: '1k' },
  { asset: 'namaqualand_boulder_04', tex: '1k' },
  { asset: 'rock_face_01', tex: '2k' },
  { asset: 'rock_face_02', tex: '2k' },
  { asset: 'mountainside', tex: '2k' },
  { asset: 'namaqualand_cliff_01', tex: '2k' },
  { asset: 'namaqualand_cliff_02', tex: '2k' },
  { asset: 'coastal_cliff_01', tex: '2k' },
  { asset: 'coastal_cliff_02', tex: '2k' },
  // logs, stumps, roots
  { asset: 'dead_tree_trunk_02', tex: '1k' },
  { asset: 'dead_tree_trunk', tex: '1k' },
  { asset: 'tree_stump_01', tex: '1k' },
  { asset: 'tree_stump_02', tex: '1k' },
  { asset: 'root_cluster_01', tex: '1k' },
  { asset: 'dry_branches_medium_01', tex: '1k' },
];

/** Sketchfab models via the Objaverse mirror: `shard` is the folder under glbs/. */
export const OBJAVERSE = [
  { key: 'gt-birch-01', uid: '57070f9908c3436fa7af78ee041bd9eb', shard: '000-155', title: 'Gt 016 Birch 01', author: 'ztrztr3', licence: 'CC-BY-4.0' },
  { key: 'gt-birch-02', uid: '1e234ab6faf74f8f91d2bddff77d9cc2', shard: '000-139', title: 'Gt 016 Birch 02', author: 'ztrztr3', licence: 'CC-BY-4.0' },
  { key: 'gt-birch-05', uid: 'c80ae9f38332487fb6f96eb87e5d75f8', shard: '000-112', title: 'Gt 016 Birch 05', author: 'ztrztr3', licence: 'CC-BY-4.0' },
  { key: 'gt-birch-06', uid: '004401bcd30e42d2a6c65788d4818ada', shard: '000-097', title: 'Gt 016 Birch 06', author: 'ztrztr3', licence: 'CC-BY-4.0' },
  { key: 'evolved-birch', uid: 'aa842dffd9654d33b8b91170ce83c172', shard: '000-001', title: 'Birch tree', author: 'evolveduk', licence: 'CC-BY-4.0' },
  { key: 'ivy-hanging', uid: 'd8991bd2a8c84e96b15a721a833bd4c3', shard: '000-059', title: 'Ivy', author: 'dangry', licence: 'CC-BY-4.0' },
  { key: 'ivy-set', uid: 'ad5c44d6fd0a4bf5b11bfee5752a8d4b', shard: '000-108', title: 'Ivy Set', author: '3dynamite', licence: 'CC-BY-4.0' },
  { key: 'azalea', uid: '30cdf765befd45c08d629fedc5290604', shard: '000-110', title: 'SpeedTree, Open Research Content Archive (ORCA)', author: 'cedric', licence: 'CC-BY-4.0' },
  { key: 'europan-tree-a', uid: '9d714d7fbc3e498ba5a358665c795fd0', shard: '000-001', title: 'Realistic Europan Tree', author: 'BazukaliKartal', licence: 'CC-BY-4.0' },
  { key: 'europan-tree-b', uid: 'f2c2271c1cdb4db298f5f4e7b5896a1c', shard: '000-118', title: 'Realistic Europan Tree', author: 'BazukaliKartal', licence: 'CC-BY-4.0' },
  { key: 'realistic-trees-2', uid: '08b4a9eac77a40419fd59402cc7b2deb', shard: '000-097', title: 'Realistic Trees Pack of 2 Free', author: 'Nicholas01', licence: 'CC-BY-4.0' },
  { key: 'realistic-trees-more', uid: 'b5b506fc4f5d4af9b546283bdf0c6a15', shard: '000-140', title: 'More Realistic Trees Free!', author: 'Nicholas01', licence: 'CC-BY-4.0' },
  { key: 'broadleaf-eme', uid: 'dc421c0d90d9429bbc1a2c81b9417653', shard: '000-101', title: 'Broadleaftree', author: 'eme.shanii', licence: 'CC-BY-4.0' },
  { key: 'evolved-spruce', uid: 'a50a5df3164246a5af97992cec33a143', shard: '000-116', title: 'Spruce', author: 'evolveduk', licence: 'CC-BY-4.0' },
];
