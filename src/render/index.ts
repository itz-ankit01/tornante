/**
 * Render domain public surface.
 *
 * createRenderContext(canvas, opts) builds the WebGPU renderer (WebGL2 fallback), the scene with
 * sun + cascaded shadows, the sky (a photographed dome when SceneData.skyDome is set, the analytic
 * sky otherwise), image-based lighting, haze, sun shafts, reflections, headlights and the tiered
 * post-processing pipeline. World and car add their objects to `ctx.scene`.
 *
 * For scene authors:
 *   listSkies() / skyInfo(id)      the prepared skies and where their sun is
 *   sunForSky(id, rotationDeg)     SceneData.sun values that agree with a sky and its rotation
 *   DOME_SKY_LUX                   the nominal illuminance SceneData.sun.illuminance is read against
 * For lights that should glow: see LampSpec (ctx.createLamps) and EMISSIVE_GUIDE.
 */
export { createRenderContext, findVehicle, measureVehicle } from './context';
export type { RenderContextOptions, RenderContextDiagnostics, RenderContextExtras, StradaRenderContext } from './context';
export { sunDirection, ev100ToExposure } from './math';
export { FrameClock } from './timing';
export { analyseSky, DOME_SKY_LUX, recommendSun, rotatedAzimuth, rotationForAzimuth } from './sky-analysis';
export type { SkyAnalysis, SunRecommendation } from './sky-analysis';
export { listSkies, skyInfo, sunForSky } from './sky-library';
export type { SkyInfo } from './sky-library';
export type { VehicleLink } from './headlights';
export type { LampField, LampSpec } from './lamps';
export type { ToneCurve } from './grade';
export { DOME_SKY_IRRADIANCE, EMISSIVE_GUIDE } from './lighting';
export { markOpenWater, markWetSurface, openWaterReflectance, RENDER_HINTS } from './surface-hints';
export { rearViewReflection } from './rear-view';
