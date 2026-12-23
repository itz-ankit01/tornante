/**
 * What the renderer knows about each prepared sky (written by `scripts/assets/render-sky.mjs
 * fetch` into sky-library.json): how the dome image is cropped and encoded, which HDR lights it,
 * and where its sun is. A dome that is not in the library is taken to be a full panorama.
 */
import library from './sky-library.json';
import { rotatedAzimuth } from './sky-analysis';

export interface SkyInfo {
  readonly name: string;
  /** texture id of the dome image (SceneData.skyDome.image) */
  readonly dome: string;
  /** HDR id that lights it (SceneData.environment.hdri) */
  readonly hdr: string;
  /** equirect v (0 = nadir, 1 = zenith) of the bottom edge of the dome image */
  readonly vMin: number;
  /** radiance, in the HDR's units, that the dome image stores as 1 */
  readonly range: number;
  /** where the sun or the brightest glow is in the unrotated image */
  readonly sunAzimuthDeg: number;
  readonly sunElevationDeg: number;
  readonly hasSunDisc: boolean;
  /** SceneData.sun values that agree with the image at rotation 0 (and a haze colour) */
  readonly suggestedSun?: { readonly azimuthDeg: number; readonly elevationDeg: number; readonly illuminance: number; readonly color: string; readonly fogColor: string };
  /**
   * SceneData.environment.intensity for this sky: how strongly its image-based light falls on the
   * land against an evening or day sky (1). A night sky is far weaker than the lamps and the car's
   * headlights, which shine in the renderer's absolute units. Its dome exposure carries the same
   * factor (log2), so the visible sky agrees with the light it casts.
   */
  readonly suggestedEnvironment?: number;
  /** SceneData.skyDome.exposure for this sky, stops */
  readonly suggestedDomeExposure?: number;
  /** SceneData.grade for this sky */
  readonly suggestedGrade?: { readonly exposure: number; readonly contrast: number; readonly saturation: number; readonly warmth: number };
  /**
   * The render context's own look under this sky, on top of DOME_LOOK (grade.ts): read by the
   * context itself, not through SceneData. A midday sky wants a different curve exposure, white
   * balance and shadow depth than the evening the dome look was tuned for.
   */
  readonly suggestedLook?: SkyLook;
}

/** The parts of the dome look (grade.ts GradeLook) a sky may set. */
export interface SkyLook {
  readonly curveExposure?: number;
  readonly contrast?: number;
  readonly autoBalance?: number;
  readonly domeStops?: number;
  readonly punch?: number;
  readonly vibrance?: number;
  readonly vignette?: number;
  readonly interiorStops?: number;
}

const SKIES: Readonly<Record<string, SkyInfo>> = library;

/** Looks a sky up by its dome texture id, its HDR id or its library key. */
export function skyInfo(id: string): SkyInfo | null {
  const direct = SKIES[id];
  if (direct !== undefined) return direct;
  for (const info of Object.values(SKIES)) if (info.dome === id || info.hdr === id) return info;
  return null;
}

/** Every prepared sky, by library key. */
export function listSkies(): Readonly<Record<string, SkyInfo>> {
  return SKIES;
}

/** The assumption for a dome image that was not prepared by the script: a full panorama, values up to 1. */
export function defaultSkyInfo(dome: string, hdr: string): SkyInfo {
  return { name: dome, dome, hdr, vMin: 0, range: 1, sunAzimuthDeg: 0, sunElevationDeg: 30, hasSunDisc: false };
}

/**
 * SceneData.sun (and a matching fog colour) for a prepared sky turned by `rotationDeg`:
 * `sun: sunForSky('the_sky_is_on_fire', 140).sun`. Null for a sky that is not in the library.
 */
export function sunForSky(
  id: string,
  rotationDeg: number,
): { sun: { azimuthDeg: number; elevationDeg: number; illuminance: number; color: string }; fogColor: string } | null {
  const info = skyInfo(id);
  const suggested = info?.suggestedSun;
  if (info === null || suggested === undefined) return null;
  return {
    sun: {
      azimuthDeg: Math.round(rotatedAzimuth(info.sunAzimuthDeg, rotationDeg) * 10) / 10,
      elevationDeg: suggested.elevationDeg,
      illuminance: suggested.illuminance,
      color: suggested.color,
    },
    fogColor: suggested.fogColor,
  };
}
