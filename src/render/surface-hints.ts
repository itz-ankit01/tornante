/**
 * What the render pipeline in force offers the scene's materials, and what a material can ask of it.
 *
 * `RENDER_HINTS` are uniforms a material reads in its shader. The pipeline sets them each time it is
 * built, so they follow a tier change without recompiling anything:
 *
 *   screenReflections   1 when screen-space reflections are on, 0 when reflections come from the
 *                       environment alone. Mirror-smooth water belongs only where it is 1: with the
 *                       environment alone a puddle mirrors the open sky wherever it lies (a white
 *                       cut-out on a road through a wood).
 *   skyLight            the sky's light on the land against an evening or day sky (1): about 0.03 at
 *                       night (SceneData.environment.intensity × how open the sky is). A material
 *                       that lights itself with a stand-in for daylight (a cabin's fill) scales it
 *                       by this, so it does not glow as if by day at night. Set by the render context.
 *
 * `markWetSurface(material)` asks for the reflection of a wet surface (asphalt after rain): its
 * screen-space reflection covers its whole roughness range instead of handing back to the
 * environment's sky above a tier's reflection roughness. Without it a puddle's shore, where the
 * roughness passes from water to damp asphalt, lights up with the sky's reflection between the
 * traced mirror inside and the rough road outside: a pale outline round a dark hole.
 */
import { float, mix, smoothstep, uniform } from 'three/tsl';

export const RENDER_HINTS = {
  screenReflections: uniform(1),
  skyLight: uniform(1),
};

/** userData key read by the scene pass (gbuffer.ts) */
export const WET_SURFACE_KEY = 'stradaWetSurface';

/**
 * Roughness up to which a wet surface's reflection is traced (its hand-over to the sky starts at
 * 0.55 of it, 0.52). Damp asphalt after rain sits near 0.6 (road-material.ts): traced almost
 * wholly, read from a coarse mip level, so it carries the same reflection as the water beside it.
 */
export const WET_SURFACE_MAX_ROUGHNESS = 0.95;

export function markWetSurface(material: { userData: Record<string, unknown> }): void {
  material.userData[WET_SURFACE_KEY] = true;
}

/** userData key read by the scene pass (gbuffer.ts) */
export const OPEN_WATER_KEY = 'stradaOpenWater';

/**
 * Marks the lake. Its material gives back less of a mirror's share with distance
 * (`openWaterReflectance`); the reflection pass has to take away the same share of the sky that the
 * material added, or water that mirrors a dark hillside under a bright sky goes below black.
 */
export function markOpenWater(material: { userData: Record<string, unknown> }): void {
  material.userData[OPEN_WATER_KEY] = true;
}

/** Share of a flat mirror's reflection that rippled open water gives back at a distance from the eye, metres. */
export function openWaterReflectance<T>(distance: T): T {
  return mix(float(1), float(0.5), smoothstep(15, 220, distance as never)) as unknown as T;
}
