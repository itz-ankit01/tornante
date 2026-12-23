/**
 * Part kinds carried in `aData` by the kit's stone and concrete geometry (pure constants, so the
 * element builders do not pull in three.js through the material modules).
 */

/**
 * `aData.y` of the concrete material: (tone, kind, height above ground m, wear). For
 * `enclosed` (a tunnel walkway) the last value is the enclosure 0..1 instead of wear.
 */
export const CONCRETE_KIND = { kerbStone: 0, kerbConcrete: 1, channel: 2, footing: 3, deck: 4, pipe: 5, enclosed: 6 } as const;

/**
 * `aData.w` of the masonry materials: (tone, depth below the top m, moss 0..1, kind). `under` is
 * a wall face that never sees the sky (a pier's face beneath an arch).
 */
export const MASONRY_KIND = { wall: 0, ring: 1, dressed: 2, soffit: 3, under: 4 } as const;

/**
 * `aData.w` of the rock material: (distance to the nearest joint or bedding plane m — for the
 * tunnel bore, lamp light 0..1 —, height above the toe m, cap 0..1 — for the bore, enclosure —, kind).
 */
export const ROCK_KIND = { face: 0, loose: 1, tunnel: 2 } as const;

/** `aData.w` of the gravel material: (across 0 inner … 1 outer, end fade 0..1, scree 0..1, kind). A verge strip carries its width in metres where the others carry scree. */
export const GRAVEL_KIND = { shoulder: 0, apron: 1, soil: 2, verge: 3 } as const;

/** `aData.w` of the wood material: (tone, radius m, lichen 0..1, kind). */
export const WOOD_KIND = { bark: 0, heartwood: 1 } as const;

/** `aData.w` of the steel material: (tone, wear, height above ground m, kind). `lamp` is a lit lens: it glows. */
export const STEEL_KIND = { galvanised: 0, hardware: 2, castIron: 3, aluminium: 4, plastic: 5, lamp: 6 } as const;
