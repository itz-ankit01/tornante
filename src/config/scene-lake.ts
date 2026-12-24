/**
 * The lake route (Phase 2b): "Giro del Mirolo", a closed loop round a mountain lake, just after
 * rain. Our own place and names. It comes in five moods (LAKE_MOODS), the time of day the player
 * picks in the pause menu: `dusk`, the fiery evening of the title screen (the default); `day`, the
 * afternoon after the rain with broken cloud; `golden`, a clear golden hour; `rain`, a wet grey
 * afternoon with rain falling; and `night`, a clear moonlit night.
 *
 * Driven clockwise on the right, so the water is on the driver's right behind a guardrail and
 * the mountain rises on the left. Going round from the start:
 *
 *   Riva Levante        the open east shore: the far shore and its lights across the water, the
 *                       sun going down over the valley opposite
 *   Betulleto           a birch and broadleaf wood on the flat ground at the south end, the canopy
 *                       closed over the road, which runs toward the low sun
 *   Gola del Corvo      a rock cutting and a short tunnel through the spur at the south-west
 *   Viadotto di Valmora a stone-arch viaduct across the inlet, on the cliff road of the west shore
 *   Tornanti del Sasso  hairpins climbing the north-west slope
 *   Belvedere Mirolo    the overlook at the north end, looking down the length of the lake
 *   Abetaia             the descent through a conifer forest back to the east shore
 *
 * Conventions (as config/scene-autumn.ts): X east, Z south, Y up, metres. Sun azimuth 0° = +Z,
 * 90° = +X. Bearings round the lake (`thetaDeg`) are 0° east, 90° south, 180° west, 270° north.
 *
 * The file has four parts: the landform (LAKE_LANDFORM), the surveyor's description of the road
 * (LAKE_ROUTE_DESIGN), what `dev/route/tools/design.tool.ts` works out from the two — the
 * road's control points, where the sections and structures lie along it and the ledges under the
 * hairpins (generated: change the first two and run the tool again) — and the moods.
 */
import type { SceneData } from '../app/types';
import type { LandformSpec, Pad } from '../route/landform';
import type { RouteDesign } from '../route/design';
// The render lane's sky library, read as data: which dome and HDR a sky is, where its sun stands
// in the image, and the light, exposure and grade its owner suggests for it. No number of a sky
// is repeated in this file. (A JSON import, so that the file still loads in plain Node: the
// capture scripts read the road's landmarks from it.)
import SKY_LIBRARY from '../render/sky-library.json' with { type: 'json' };
// The far-shore village's ground and its windows, written by scripts/route/pack-village.mjs.
import VILLAGE_DATA from '../route/village-data.json' with { type: 'json' };

// ---------------------------------------------------------------------------------------------
// The landform
// ---------------------------------------------------------------------------------------------

export const LAKE_LEVEL = 0;

/** Everything about the land except the ledges, which follow from the road (LAKE_GENERATED.pads). */
export const LAKE_LANDFORM_BASE: Omit<LandformSpec, 'pads'> = {
  seed: 2611,
  lake: {
    cx: 0,
    cz: 0,
    a: 490,
    b: 715,
    level: LAKE_LEVEL,
    harmonics: [
      { k: 2, amp: 0.05, phaseDeg: 40 },
      { k: 3, amp: 0.035, phaseDeg: 100 },
      { k: 5, amp: 0.02, phaseDeg: 17 },
      { k: 7, amp: 0.011, phaseDeg: 63 },
    ],
    features: [
      // the headland the east-shore road swings round
      { thetaDeg: 18, amp: -0.1, sigmaDeg: 9 },
      { thetaDeg: 42, amp: 0.035, sigmaDeg: 5 },
      { thetaDeg: 64, amp: -0.04, sigmaDeg: 5 },
      // the bay in front of the wood
      { thetaDeg: 95, amp: 0.08, sigmaDeg: 16 },
      { thetaDeg: 121, amp: -0.035, sigmaDeg: 5 },
      // the foot of the Corvo spur, standing out into the lake
      { thetaDeg: 150, amp: -0.05, sigmaDeg: 4 },
      // the inlet under the viaduct
      { thetaDeg: 193, amp: 0.42, sigmaDeg: 2.6 },
      { thetaDeg: 228, amp: -0.04, sigmaDeg: 6 },
      { thetaDeg: 256, amp: 0.045, sigmaDeg: 8 },
      { thetaDeg: 300, amp: -0.05, sigmaDeg: 7 },
      { thetaDeg: 322, amp: 0.05, sigmaDeg: 9 },
      { thetaDeg: 345, amp: -0.035, sigmaDeg: 6 },
    ],
  },
  bank: { height: 2.2, width: 7 },
  shore: [
    // the east shore: the slope comes down to the road in places (rock cuttings) and stands back
    // in others (a verge, a meadow), so the hill side of the road changes every few hundred metres
    { thetaDeg: 348, shelfWidth: 30, shelfHeight: 4.0, gradient: 0.52, rise: 230 },
    { thetaDeg: 4, shelfWidth: 21, shelfHeight: 3.8, gradient: 0.56, rise: 220 },
    { thetaDeg: 16, shelfWidth: 46, shelfHeight: 4.4, gradient: 0.48, rise: 210 },
    { thetaDeg: 28, shelfWidth: 20, shelfHeight: 3.8, gradient: 0.55, rise: 210 },
    { thetaDeg: 40, shelfWidth: 38, shelfHeight: 4.2, gradient: 0.46, rise: 200 },
    { thetaDeg: 50, shelfWidth: 23, shelfHeight: 4.2, gradient: 0.5, rise: 190 },
    { thetaDeg: 60, shelfWidth: 80, shelfHeight: 6.0, gradient: 0.42, rise: 180 },
    { thetaDeg: 95, shelfWidth: 200, shelfHeight: 9.5, gradient: 0.3, rise: 150 },
    { thetaDeg: 124, shelfWidth: 96, shelfHeight: 10.5, gradient: 0.5, rise: 200 },
    { thetaDeg: 142, shelfWidth: 8, shelfHeight: 2.4, gradient: 0.82, rise: 210 },
    { thetaDeg: 175, shelfWidth: 6, shelfHeight: 2.2, gradient: 0.86, rise: 160 },
    { thetaDeg: 205, shelfWidth: 6, shelfHeight: 2.2, gradient: 0.82, rise: 170 },
    { thetaDeg: 224, shelfWidth: 16, shelfHeight: 3.4, gradient: 0.42, rise: 240 },
    { thetaDeg: 250, shelfWidth: 22, shelfHeight: 4.0, gradient: 0.34, rise: 270 },
    { thetaDeg: 288, shelfWidth: 22, shelfHeight: 4.0, gradient: 0.36, rise: 270 },
    { thetaDeg: 322, shelfWidth: 30, shelfHeight: 4.5, gradient: 0.46, rise: 250 },
  ],
  spurs: [
    // the Corvo spur: a wall of rock from the lake up into the mountain
    { thetaDeg: 150, sigmaDeg: 4.4, height: 38, from: -70, full: 30 },
    // ribs the road is cut through
    { thetaDeg: 6, sigmaDeg: 2.1, height: 13, from: 26, full: 62 },
    { thetaDeg: 37, sigmaDeg: 2.4, height: 15, from: 22, full: 60 },
    { thetaDeg: 338, sigmaDeg: 2.6, height: 14, from: 30, full: 80 },
    { thetaDeg: 114, sigmaDeg: 2.2, height: 9, from: 60, full: 110 },
    { thetaDeg: 226, sigmaDeg: 2.4, height: 16, from: 30, full: 90 },
    { thetaDeg: 296, sigmaDeg: 2.6, height: 14, from: 120, full: 200 },
  ],
  // the valley the sun goes down in: a gorge at the lake, opening out inland
  valleys: [{ thetaDeg: 193, width: 46, widen: 0.3, floor: 1.5, grade: 0.02, length: 9000 }],
  peaks: [
    // either side of the valley
    { x: -3600, z: -3100, height: 900, radius: 2300, sharpness: 1.3 },
    { x: -4300, z: 1300, height: 800, radius: 2400, sharpness: 1.25 },
    // the south-western horn, side-lit from the east shore
    { x: -2300, z: 3500, height: 980, radius: 2200, sharpness: 1.45 },
    // behind the wood and behind the east shore
    { x: 900, z: 4300, height: 560, radius: 2100, sharpness: 1.2 },
    { x: 3600, z: 300, height: 520, radius: 2400, sharpness: 1.15 },
    // the north wall, behind the overlook
    { x: 500, z: -4200, height: 850, radius: 2500, sharpness: 1.3 },
    { x: 3000, z: -3200, height: 600, radius: 2100, sharpness: 1.2 },
  ],
  mountains: { from: 330, full: 1500, amplitude: 130, scale: 950, climb: 0.06, climbMax: 120 },
  gullies: { spacing: 150, length: 650, depth: 0.14, maxDepth: 26 },
  roughness: { coarse: 1.3, coarseScale: 85, fine: 0.4, fineScale: 19 },
};

// ---------------------------------------------------------------------------------------------
// The road, as laid out
// ---------------------------------------------------------------------------------------------

/** Radius of the hairpins, metres. */
const HAIRPIN_RADIUS = 23;

export const LAKE_ROUTE_DESIGN: RouteDesign = {
  step: 3,
  legs: [
    {
      kind: 'shore',
      name: 'shore',
      sway: { wavelength: 270, phase: 0.1 },
      knots: [
        // Riva Levante: the east shore, a few metres above the water
        { thetaDeg: -8, off: 30, y: 5.0, follow: 1, sway: 0 },
        { thetaDeg: 0, off: 27, y: 4.7, follow: 0.8, sway: 5 },
        { thetaDeg: 10, off: 25, y: 4.6, follow: 0.75, sway: 6 },
        { thetaDeg: 18, off: 30, y: 5.0, follow: 0.75, sway: 4 },
        { thetaDeg: 30, off: 25, y: 4.6, follow: 0.75, sway: 7 },
        { thetaDeg: 45, off: 27, y: 4.9, follow: 0.8, sway: 8 },
        { thetaDeg: 56, off: 36, y: 5.8, follow: 0.8, sway: 10 },
        // Betulleto: back from the water, in the wood, lying on the flat ground
        { thetaDeg: 66, off: 62, follow: 0.6, sway: 16 },
        { thetaDeg: 80, off: 104, follow: 0.45, sway: 20 },
        { thetaDeg: 95, off: 128, follow: 0.4, sway: 20 },
        { thetaDeg: 110, off: 100, follow: 0.5, sway: 18 },
        { thetaDeg: 122, off: 64, y: 11.0, follow: 0.5, sway: 10 },
        // Gola del Corvo: up onto the cliff road and straight through the spur
        { thetaDeg: 131, y: 12.4, follow: 0.2, sway: 3 },
        { thetaDeg: 140, y: 13.4, follow: 0, sway: 0 },
        { thetaDeg: 150, y: 14.2, follow: 0, sway: 0 },
        { thetaDeg: 160, y: 14.8, follow: 0, sway: 0 },
        // the west shore: benched into the cliff, and across the inlet
        { thetaDeg: 170, y: 15.2, follow: 0, sway: 3 },
        { thetaDeg: 182, y: 15.7, follow: 0, sway: 0 },
        { thetaDeg: 193, y: 16.0, follow: 0, sway: 0 },
        { thetaDeg: 204, y: 16.0, follow: 0, sway: 0 },
        { thetaDeg: 213, y: 16.2, follow: 1, sway: 0 },
      ],
    },
    // Tornanti del Sasso
    { kind: 'hill', name: 'climb-1', fromDeg: 213, toDeg: 261, fromY: 16.2, toY: 46.5, sway: { amp: 7, wavelength: 210, phase: 0.3 } },
    { kind: 'hairpin', name: 'hairpin-a', radius: HAIRPIN_RADIUS, lead: 115 },
    { kind: 'hill', name: 'climb-2', fromDeg: 261, toDeg: 237, fromY: 48.5, toY: 66.5, sway: { amp: 4, wavelength: 190, phase: 0.6 } },
    { kind: 'hairpin', name: 'hairpin-b', radius: HAIRPIN_RADIUS, lead: 115 },
    { kind: 'hill', name: 'climb-3', fromDeg: 237, toDeg: 274, fromY: 68.5, toY: 82, sway: { amp: 6, wavelength: 230, phase: 0.2 } },
    // Belvedere Mirolo, then Abetaia: down through the firs to the shore
    { kind: 'hill', name: 'descent', fromDeg: 274, toDeg: 352, fromY: 82, toY: 5.0, toOff: 30, blend: 120, sway: { amp: 13, wavelength: 250, phase: 0.45 } },
  ],
};

/** The sections of the route, in driving order, by the bearing at which each begins. */
export const LAKE_SECTION_PLAN = [
  { id: 'riva-levante', name: 'Riva Levante', leg: 'shore', fromDeg: -8 },
  { id: 'betulleto', name: 'Betulleto', leg: 'shore', fromDeg: 60 },
  { id: 'gola-del-corvo', name: 'Gola del Corvo', leg: 'shore', fromDeg: 127 },
  { id: 'valmora', name: 'Viadotto di Valmora', leg: 'shore', fromDeg: 166 },
  { id: 'tornanti-del-sasso', name: 'Tornanti del Sasso', leg: 'climb-1', fromDeg: 216 },
  { id: 'belvedere', name: 'Belvedere Mirolo', leg: 'climb-3', fromDeg: 268 },
  { id: 'abetaia', name: 'Abetaia', leg: 'descent', fromDeg: 281 },
] as const;

export type LakeSectionId = (typeof LAKE_SECTION_PLAN)[number]['id'];

// ---------------------------------------------------------------------------------------------
// Generated by dev/route/tools/design.tool.ts — do not edit between the markers
// ---------------------------------------------------------------------------------------------

export interface LakeGenerated {
  /** x, y, z of the road's control points, metres */
  controlPoints: readonly (readonly [number, number, number])[];
  /** road length the distances below were measured on, metres */
  length: number;
  sections: readonly { id: LakeSectionId; name: string; from: number }[];
  tunnel: { from: number; to: number };
  viaduct: { from: number; to: number };
  /** the overlook's lay-by: road distance of its middle */
  overlook: number;
  pads: readonly Pad[];
}

// <generated:begin>
export const LAKE_GENERATED: LakeGenerated = {
  controlPoints: [
    [512.48, 5.08, -103.19], [525.19, 4.86, -60.52], [530.93, 4.74, -18.47], [529.05, 4.66, 24.13], [524.3, 4.6, 66.14],
    [519.3, 4.58, 107.52], [512.08, 4.64, 147.76], [499.17, 4.86, 189.73], [484.03, 5, 229], [471.12, 4.93, 267.63],
    [460.16, 4.78, 306.24], [449.46, 4.64, 348.9], [439.14, 4.6, 391.6], [426.59, 4.62, 432.15], [412.17, 4.67, 470.52],
    [395.93, 4.74, 501.26], [366.81, 4.88, 528.66], [337.22, 5.11, 551.55], [313.1, 5.45, 586.29], [295.6, 5.74, 622.3],
    [274.94, 6.03, 659.31], [248.74, 6.35, 690.96], [218.89, 6.58, 720.48], [188.01, 6.7, 747.37], [160.05, 6.76, 778.64],
    [136.31, 6.77, 812.52], [111.07, 6.74, 846.83], [85.72, 6.65, 871.13], [63.6, 6.49, 883.11], [35.59, 6.26, 887.09],
    [-2.7, 5.98, 878.81], [-42.53, 5.89, 864.76], [-81.98, 6.15, 855.11], [-117.09, 6.6, 850.87], [-144.65, 7.05, 844.5],
    [-170.49, 7.55, 827.86], [-194.6, 8.11, 793.66], [-210.75, 8.63, 754.51], [-222.9, 9.17, 715.9], [-233.41, 9.68, 684.37],
    [-243.54, 10.14, 661.57], [-255.07, 10.57, 643.55], [-266.12, 10.92, 631.27], [-279.24, 11.22, 623.52], [-297.24, 11.54, 619.26],
    [-309.81, 11.75, 614.69], [-320.55, 11.95, 605.88], [-329.98, 12.17, 588.62], [-336.67, 12.42, 561.41], [-342.49, 12.73, 523.51],
    [-348.96, 13.05, 483.65], [-359.86, 13.39, 442.07], [-379.52, 13.73, 406.56], [-401.73, 14.03, 371.67], [-422.26, 14.29, 337],
    [-442.14, 14.53, 299.25], [-459.03, 14.73, 261.49], [-473.33, 14.91, 220.33], [-484.1, 15.04, 180.45], [-494.88, 15.16, 139.26],
    [-502.5, 15.31, 96.02], [-504.69, 15.44, 55.69], [-505.16, 15.58, 15.08], [-505.67, 15.7, -25.57], [-505.17, 15.81, -66.24],
    [-503.98, 15.9, -106.87], [-502.3, 15.97, -147.48], [-500.18, 16.01, -188.08], [-497.5, 16.01, -228.65], [-494.06, 15.99, -269.1],
    [-489.62, 16, -309.26], [-484.1, 16.04, -349], [-478.22, 16.1, -388.8], [-471.51, 16.17, -428.3], [-464.76, 17.34, -471.57],
    [-451.13, 19.22, -510.32], [-437.27, 21.06, -548.79], [-419.38, 23.04, -587.66], [-394.79, 25.16, -622.05], [-370.28, 27.24, -655.15],
    [-345.97, 29.28, -687.65], [-322.37, 31.28, -721.26], [-298.46, 33.25, -754.66], [-270.34, 35.35, -785.81], [-237.01, 37.59, -810.04],
    [-200.15, 39.95, -830.3], [-170.48, 41.82, -844.25], [-144.72, 43.36, -848.96], [-123.9, 44.6, -849.19], [-108.19, 45.52, -846.72],
    [-95.48, 46.26, -844.21], [-85.59, 46.64, -843.83], [-77.52, 46.84, -846.43], [-70.92, 47.05, -851.93], [-66.94, 47.26, -859.54],
    [-66.19, 47.47, -868.09], [-68.77, 47.67, -876.28], [-76.59, 47.95, -884.68], [-89.43, 48.3, -891.93], [-108.56, 49.23, -901.11],
    [-133.52, 50.86, -904.67], [-169.32, 53.24, -901.5], [-211.52, 56.01, -895.46], [-250.29, 58.62, -881.71], [-285.64, 61.08, -863.27],
    [-308.99, 62.8, -845.74], [-327.32, 64.15, -831.93], [-343.51, 65.31, -820.74], [-356.71, 66.24, -811.8], [-365.85, 66.64, -807.15],
    [-374.27, 66.84, -805.89], [-382.76, 67.05, -807.64], [-390.06, 67.26, -812.31], [-395.23, 67.47, -819.27], [-397.58, 67.67, -827.61],
    [-396.8, 67.88, -836.25], [-391.38, 68.16, -846.53], [-379.08, 68.6, -860.93], [-363.57, 69.17, -876.88], [-345.6, 69.73, -886.88],
    [-316.13, 70.57, -893.17], [-286.74, 71.5, -906.57], [-254.96, 72.6, -932.01], [-223.55, 73.69, -959.45], [-196.15, 74.59, -977.99],
    [-169.95, 75.39, -986.64], [-130.4, 76.55, -984.1], [-91.17, 77.7, -971.76], [-53.74, 78.84, -962.18], [-23.1, 79.81, -959.78],
    [1.75, 80.6, -959.51], [21.01, 81.21, -956.86], [34.68, 81.65, -953.73], [46.61, 81.81, -950.46], [61.41, 80.57, -940.34],
    [79.07, 78.91, -922.28], [103.55, 76.52, -898.14], [138.45, 73.16, -878.57], [174.21, 69.79, -865.16], [201.22, 67.11, -848.69],
    [226.39, 64.16, -814.93], [242.8, 61.69, -774.72], [254.57, 59.69, -741.79], [266.01, 57.92, -718.26], [279.83, 56.15, -701.89],
    [304.24, 53.58, -689.18], [341.26, 50.2, -679.96], [369, 47.55, -667.36], [398.75, 44.05, -636.23], [418.47, 41.03, -599.94],
    [436.81, 37.94, -561.35], [457.65, 34.8, -525.16], [480.38, 31.58, -489.45], [493.84, 28.59, -448.58], [493.94, 26.16, -406.78],
    [488.52, 24, -367.14], [482.97, 21.49, -324.26], [484.33, 18.62, -282.62], [494.17, 15.37, -241.34], [501.58, 12.06, -198.26],
    [502.69, 9.38, -161.8], [502.87, 7.35, -134.4],
  ],
  length: 5348.5,
  sections: [
    { id: 'riva-levante', name: "Riva Levante", from: 0 },
    { id: 'betulleto', name: "Betulleto", from: 848.1 },
    { id: 'gola-del-corvo', name: "Gola del Corvo", from: 1662.3 },
    { id: 'valmora', name: "Viadotto di Valmora", from: 2133.1 },
    { id: 'tornanti-del-sasso', name: "Tornanti del Sasso", from: 2802.7 },
    { id: 'belvedere', name: "Belvedere Mirolo", from: 4220.7 },
    { id: 'abetaia', name: "Abetaia", from: 4384.4 },
  ],
  tunnel: { from: 1875, to: 2021 },
  viaduct: { from: 2410, to: 2552 },
  overlook: 4253.7,
  pads: [
    { x: -76.4, z: -868.6, y: 47.2, radius: 57.5, inner: 0.5 },
    { x: -386.9, z: -824.7, y: 67.2, radius: 57.5, inner: 0.5 },
    { x: 10.9, z: -947.4, y: 80.84, radius: 46, inner: 0.42, tilt: [0.0316, 0.0047] },
  ],
};
// <generated:end>

/**
 * The villages on the shore, two placings of the one scanned harbour town (the village's frame:
 * see src/route/village.ts; `sink`: its scanned sea stands this far under our water, so only our
 * lake shows):
 *   south   on a rocky headland at the south end, across the water from the east shore and
 *           straight down the lake from the overlook: its castle rock points north up the lake,
 *           its harbour opens east toward the east shore, the town climbs south to where it meets
 *           the shore; the Betulleto road passes behind it in the wood
 *   north   on the north-east shore under the Abetaia descent, 400 m below the overlook: the castle
 *           points out into the lake, the harbour opens west toward the cliff road and the viaduct
 * Their ground is laid into the landform 62 m or more from the road's centre line, so the road's
 * own ground (CORRIDOR.reach, 58 m) is untouched (dev/route/tools/village.tool.ts checks it).
 */
export const LAKE_VILLAGES = [
  { id: 'south', x: 0, z: 652, rotationDeg: -90, sink: 1.0 },
  { id: 'north', x: 128, z: -573, rotationDeg: 77.4, sink: 1.0 },
] as const;
/** the main village (the one the boats moor at) */
export const LAKE_VILLAGE = LAKE_VILLAGES[0];

export const LAKE_LANDFORM: LandformSpec = {
  ...LAKE_LANDFORM_BASE,
  pads: LAKE_GENERATED.pads,
  inserts: LAKE_VILLAGES.map((v) => ({ x: v.x, z: v.z, y: LAKE_LEVEL - v.sink, rotationDeg: v.rotationDeg, grid: VILLAGE_DATA.ground })),
};

/** The sections with their start distances, for the HUD's route card. */
export const LAKE_SECTIONS = LAKE_GENERATED.sections;

export const LAKE_ROUTE_NAME = 'Giro del Mirolo';
export const LAKE_NAME = 'Lago Mirolo';

// ---------------------------------------------------------------------------------------------
// The moods
// ---------------------------------------------------------------------------------------------

export type LakeMood = 'day' | 'golden' | 'dusk' | 'rain' | 'night';
/** every mood, in the order the pause menu offers them (the time of day) */
export const LAKE_MOOD_NAMES: readonly LakeMood[] = ['dusk', 'day', 'golden', 'rain', 'night'];
/** what the pause menu calls each mood */
export const LAKE_MOOD_LABELS: Readonly<Record<LakeMood, string>> = { dusk: 'Evening', day: 'Day', golden: 'Golden hour', rain: 'Rain', night: 'Night' };
/**
 * The drive opens in the evening (owner, 2026-12-23: "what happened to the evening view, that was
 * better"); the other moods are chosen in the pause menu or with `?mood=`.
 */
export const LAKE_DEFAULT_MOOD: LakeMood = 'dusk';

/**
 * How the land beside the road looks:
 *   autumn  warm golden grass, open birch and oak woods, ferns and tufts along the verge: the evening
 *           the owner praised (git tag liked-look-061f773; "earlier surrounding looks good and
 *           stunning", 2026-12-23). Do not retune it towards the green set.
 *   green   lush grass grown round the camera, dense woods with undergrowth and deadwood, gritty
 *           verges: made for daylight, where the autumn ground read as flat and fake.
 */
export type Surroundings = 'autumn' | 'green';

/** Whether a string names a mood (`?mood=`, a stored choice). */
export function isLakeMood(value: string | null | undefined): value is LakeMood {
  return (LAKE_MOOD_NAMES as readonly (string | null | undefined)[]).includes(value);
}

/** `?mood=dusk|day|golden|rain|night` → a mood; anything else is the default. */
export function parseLakeMood(value: string | null | undefined): LakeMood {
  const v = (value ?? '').trim().toLowerCase();
  return isLakeMood(v) ? v : LAKE_DEFAULT_MOOD;
}

/**
 * What the route decides for a mood. How a sky is lit and graded (sun colour and strength,
 * exposure, grade, haze colour) is the render lane's and comes from its sky library.
 */
export interface LakeMoodSpec {
  /** sky library keys in order of preference: the first one the library holds is used */
  skies: readonly string[];
  /**
   * Where the sun stands, as a world azimuth (0° = +Z south, 90° = +X east, 270° = west): the dome
   * is turned to put its sun there. Its height is the photograph's.
   */
  sunAzimuthDeg: number;
  /** haze: density at the water and how fast it thins with height (per metre) */
  haze: { density: number; heightFalloff: number };
  /** the lake: deep-water colour, how far down the bed shows (0..1), ripple height in metres */
  water: { color: string; clarity: number; waveHeight: number };
  /**
   * 0 dry … 1 soaked: road, rock, bark and leaves alike. Every mood but the rain is dry (owner,
   * 2026-12-22: the wet road "looks like it has water on it, not like an actual road"); wet weather
   * is the player's choice (the rain).
   */
  wetness: number;
  /** rain falling, 0 none … 1 a downpour (the render context draws it: render/rain.ts) */
  rain: number;
  /** the car's headlights (and the traffic's) are on from the start */
  headlights: boolean;
  /**
   * Strength of the dipped beams against the evening they were tuned for (1). At night the eye and
   * the camera have adapted to the lamps: the beams carry the road (the lamps' own glow, the lit
   * windows and the street lamps already shine in the renderer's absolute units).
   */
  beams: number;
  /** the lights across the water and in the village: 0 off … 1 all lit */
  lights: number;
  /**
   * The village's light of its own, a share of its colour (see src/route/village.ts `setFill`):
   * enough by day that its painted walls read across the water, next to nothing at dusk.
   */
  villageFill: number;
  /** wind over the lake and in the trees, 0..1 */
  wind: number;
  /** how the land beside the road looks (see Surroundings) */
  surroundings: Surroundings;
}

export const LAKE_MOODS: Readonly<Record<LakeMood, LakeMoodSpec>> = {
  // The afternoon after the rain: broken cloud with blue between. The sun stands high in the
  // south-west, over the lake as seen from the east shore: it lights the lake side of the road
  // and the rock above it, and comes through the canopy of the Betulleto from ahead and to the
  // left, which is what draws shafts in the wet air there. Mist lies low over the water and in
  // the valleys and the peaks stand clear above it.
  day: {
    skies: ['kloofendal_48d_partly_cloudy_puresky', 'overcast_soil_puresky', 'the_sky_is_on_fire'],
    sunAzimuthDeg: 306,
    // blue-grey layers between the shores and the far slopes (render lane's suggestion 01:24 was
    // 0.0006 / 0.0018; a little less, so the far shore's village keeps its colours at a kilometre)
    haze: { density: 0.0005, heightFalloff: 0.0021 },
    water: { color: '#143b45', clarity: 0.5, waveHeight: 0.07 },
    wetness: 0,
    rain: 0,
    headlights: false,
    beams: 1,
    lights: 0,
    villageFill: 0.35,
    wind: 0.32,
    surroundings: 'green',
  },
  // A clear golden hour: the sun low in the west, across the water from the east shore. The road
  // has had an hour to dry: damp, with water left in the hollows.
  golden: {
    skies: ['syferfontein_6d_clear_puresky', 'the_sky_is_on_fire'],
    sunAzimuthDeg: 276,
    haze: { density: 0.0003, heightFalloff: 0.0028 },
    water: { color: '#143f4a', clarity: 0.5, waveHeight: 0.06 },
    wetness: 0,
    rain: 0,
    headlights: false,
    beams: 1,
    lights: 0.3,
    villageFill: 0.22,
    wind: 0.25,
    surroundings: 'green',
  },
  // The fiery evening: the sun going down over the mouth of the Valmora valley as it is seen from
  // the southern end of the east shore, so the glow stands in the gap between the western ridges.
  // Evening haze after rain: thin enough that the peaks stand clear, thicker low over the water.
  dusk: {
    skies: ['the_sky_is_on_fire'],
    sunAzimuthDeg: 242,
    // (0.00016 left a hillside two kilometres off as brown and as sharp as the bank beside the road)
    haze: { density: 0.00034, heightFalloff: 0.0032 },
    water: { color: '#12303a', clarity: 0.4, waveHeight: 0.06 },
    wetness: 0,
    rain: 0,
    headlights: true,
    beams: 1,
    lights: 1,
    villageFill: 0.04,
    wind: 0.3,
    surroundings: 'autumn',
  },
  // Rain: a grey afternoon under heavy cloud, rain falling steadily. The road is wet (an even sheen
  // where the tier cannot mirror puddles, puddles where it can), the woods dark and wet, the haze
  // close: the far shore greys out across the water and the peaks are in the cloud. Headlights on,
  // as every driver has them in the rain; a few windows lit.
  rain: {
    skies: ['overcast_soil_puresky'],
    sunAzimuthDeg: 306,
    haze: { density: 0.0034, heightFalloff: 0.0009 },
    water: { color: '#1a3940', clarity: 0.3, waveHeight: 0.1 },
    wetness: 0.85,
    rain: 0.75,
    headlights: true,
    beams: 1.6,
    lights: 0.45,
    villageFill: 0.12,
    wind: 0.6,
    surroundings: 'green',
  },
  // A clear night with the moon just risen over the south-west, low over the water as the drive
  // sets off down the east shore: a path of moonlight on the lake ahead and to the right. The car's
  // headlights light the road; the villages, the lamps and the traffic's lamps are all lit. A thin
  // mist lies on the water.
  night: {
    skies: ['qwantani_moonrise_puresky'],
    sunAzimuthDeg: 320,
    haze: { density: 0.0002, heightFalloff: 0.0045 },
    water: { color: '#0c1c26', clarity: 0.25, waveHeight: 0.05 },
    wetness: 0,
    rain: 0,
    headlights: true,
    beams: 9,
    lights: 1,
    villageFill: 0,
    wind: 0.15,
    surroundings: 'green',
  },
};

/** What the render context needs of a mood beyond its scene (createRenderContext's `weather`). */
export function lakeWeather(mood: LakeMood): { rain: number; headlights: boolean; beams: number } {
  const spec = LAKE_MOODS[mood];
  return { rain: spec.rain, headlights: spec.headlights, beams: spec.beams };
}

/** One sky of the render lane's library, as far as this file reads it (see src/render/sky-library.ts). */
interface SkySuggestion {
  dome: string;
  hdr: string;
  /** where the sun or the brightest glow is in the unrotated image */
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  suggestedSun?: { elevationDeg: number; illuminance: number; color: string; fogColor: string };
  /** strength of the sky's light on the land (1 = an evening or day sky; a night sky far less) */
  suggestedEnvironment?: number;
  /** exposure offset in stops for the visible dome */
  suggestedDomeExposure?: number;
  suggestedGrade?: { exposure: number; contrast: number; saturation: number; warmth: number };
}
const SKIES: Readonly<Record<string, SkySuggestion | undefined>> = SKY_LIBRARY;

/**
 * Stand-ins for what the library does not say about a sky. The grade is the one the evening was
 * tuned with in round 1: it applies until the library carries a grade for each sky.
 */
const UNSUGGESTED = {
  sun: { illuminance: 5000, color: '#fff1dc', fogColor: '#c9d3dc' },
  grade: { exposure: 0.7, contrast: 1.06, saturation: 1.04, warmth: 0.08 },
} as const;

/** The sky a mood is shown under: the first of its preferences that the library holds. */
export function lakeSky(mood: LakeMood): { key: string; dome: string; hdr: string; imageAzimuthDeg: number; placeholder: boolean } {
  const spec = LAKE_MOODS[mood];
  for (const [i, key] of spec.skies.entries()) {
    const sky = SKIES[key];
    if (sky !== undefined) return { key, dome: sky.dome, hdr: sky.hdr, imageAzimuthDeg: sky.sunAzimuthDeg, placeholder: i > 0 };
  }
  throw new Error(`scene-lake: the sky library holds none of the skies of the ${mood} mood (${spec.skies.join(', ')})`);
}

/** The scene of a mood: the road and the landform are the same in all of them. */
export function lakeScene(mood: LakeMood = LAKE_DEFAULT_MOOD): SceneData {
  const spec = LAKE_MOODS[mood];
  const chosen = lakeSky(mood);
  const sky = SKIES[chosen.key]!;
  const sun = sky.suggestedSun;
  // a rotation of R moves every feature of the sky from azimuth a to a + R
  const rotationDeg = ((spec.sunAzimuthDeg - sky.sunAzimuthDeg + 540) % 360) - 180;
  return {
    id: `lake-mirolo-${mood}`,
    road: {
      controlPoints: LAKE_GENERATED.controlPoints,
      closed: true,
      laneWidth: 3.4,
      shoulderWidth: 1.2,
      marking: 'white-dashed',
      spawnDistance: 60,
    },
    sun: {
      azimuthDeg: spec.sunAzimuthDeg,
      elevationDeg: sun?.elevationDeg ?? Math.max(2, sky.sunElevationDeg),
      illuminance: sun?.illuminance ?? UNSUGGESTED.sun.illuminance,
      color: sun?.color ?? UNSUGGESTED.sun.color,
    },
    // The analytic sky only shows where a render context does not draw the photographed dome.
    sky: { turbidity: 9, rayleigh: 2.6, mieCoefficient: 0.012, mieDirectionalG: 0.82 },
    environment: { hdri: sky.hdr, intensity: sky.suggestedEnvironment ?? 1 },
    skyDome: { image: sky.dome, rotationDeg, exposure: sky.suggestedDomeExposure ?? 0 },
    fog: { color: sun?.fogColor ?? UNSUGGESTED.sun.fogColor, density: spec.haze.density, heightFalloff: spec.haze.heightFalloff, baseHeight: LAKE_LEVEL },
    // SceneData asks for a forest block: the lake's woods are placed by src/route; of these numbers
    // only the seed and the clear strip beside the road (for roadside cameras) are still read.
    forest: {
      species: 'beech',
      density: 280,
      corridor: 4.4,
      canopyColors: ['#5e7a34', '#6f8a3c', '#8a9a48', '#b9a04a'],
      trunkColor: '#5c5448',
      leafLitter: 0.25,
      seed: 2611,
    },
    grade: { ...(sky.suggestedGrade ?? UNSUGGESTED.grade) },
    water: { level: LAKE_LEVEL, ...spec.water },
    wetness: spec.wetness,
  };
}

/** The mood a lake scene was made for (the default for any other scene). */
export function lakeMoodOf(scene: Pick<SceneData, 'id'>): LakeMood {
  const match = /^lake-mirolo-([a-z]+)$/.exec(scene.id);
  return parseLakeMood(match?.[1]);
}

/** The lake scenes, one per mood. */
export const LAKE_SCENES: Readonly<Record<LakeMood, SceneData>> = {
  day: lakeScene('day'),
  golden: lakeScene('golden'),
  dusk: lakeScene('dusk'),
  rain: lakeScene('rain'),
  night: lakeScene('night'),
};

/** The lake scene in its default mood (the game picks one with `?mood=`: see LAKE_SCENES). */
export const SCENE_LAKE: SceneData = LAKE_SCENES[LAKE_DEFAULT_MOOD];
