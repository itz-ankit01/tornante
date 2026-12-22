/**
 * Field-of-view policy. Each mode has a design vertical FOV for the reference aspect (16:10,
 * close to the target MacBook's canvas). Wider screens keep that vertical FOV and see more to
 * the sides ("Hor+"); narrower ones (portrait phones and tablets) keep the reference's
 * horizontal FOV, so the road ahead stays in view, and the vertical FOV grows up to a cap.
 */

export const REFERENCE_ASPECT = 16 / 10;
export const MAX_VERTICAL_FOV_DEG = 100;

const DEG = Math.PI / 180;

export function verticalFovForAspect(
  designVerticalDeg: number,
  aspect: number,
  referenceAspect: number = REFERENCE_ASPECT,
  maxDeg: number = MAX_VERTICAL_FOV_DEG,
): number {
  if (!(aspect > 0) || !Number.isFinite(aspect) || aspect >= referenceAspect) return designVerticalDeg;
  const tanHalfHorizontal = Math.tan((designVerticalDeg * DEG) / 2) * referenceAspect;
  const vertical = (2 * Math.atan(tanHalfHorizontal / aspect)) / DEG;
  return Math.min(vertical, Math.max(maxDeg, designVerticalDeg));
}

/** Horizontal FOV (degrees) of a camera with vertical FOV `verticalDeg` at `aspect`. */
export function horizontalFov(verticalDeg: number, aspect: number): number {
  return (2 * Math.atan(Math.tan((verticalDeg * DEG) / 2) * aspect)) / DEG;
}
