/**
 * Exposure, colour grade and tone mapping: the last step before the display transfer.
 *
 * Scene-linear: exposure compensation, white balance (warmth), saturation, photographic contrast
 * around mid-grey and a lens vignette. Then the tone curve, then a little shaping in display
 * space (a gamma for the depth of the shadows, vibrance). The pipeline dithers the 8-bit output,
 * which keeps the gradients of a dusk sky from banding.
 *
 * Tone curves (GradeLook.curve):
 *  - `filmic`  the default: ACES-fitted filmic curve applied per channel. Deep blacks, a long
 *              shoulder, and bright saturated light that turns towards yellow and white the way
 *              film and games of this look do (the fiery sky, the tail-light bar);
 *  - `agx`     three's AgX: softer, highlights lose their colour early (kept for the beech tunnel);
 *  - `neutral` Khronos PBR Neutral: colours as authored, hard shoulder.
 *
 * SceneData.grade semantics (render lane is the consumer):
 * - exposure:   exposure compensation in EV stops on top of the scene's exposure (0 = neutral)
 * - contrast:   1 = neutral, >1 more contrast (applied in log space around 0.18)
 * - saturation: 1 = neutral, 0 = greyscale
 * - warmth:     0 = neutral, +1 ≈ warm late-afternoon balance, −1 ≈ cool
 */
import { type Node, type UniformNode, Vector3 } from 'three/webgpu';
import { acesFilmicToneMapping, agxToneMapping, dot, float, Fn, luminance, max, mix, neutralToneMapping, pow, uniform, uv, vec3, vec4 } from 'three/tsl';
import type { SceneData } from '../app/types';
import type { LooseNode } from './tsl-extras';

export type ToneCurve = 'filmic' | 'agx' | 'neutral';

export interface GradeSettings {
  /** linear exposure multiplier = 2^(EV compensation) */
  readonly exposure: number;
  readonly contrast: number;
  readonly saturation: number;
  readonly warmth: number;
}

/** Clamps SceneData.grade into the ranges the grade was designed for. */
export function sanitizeGrade(grade: SceneData['grade']): GradeSettings {
  const finite = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback);
  const ev = Math.min(4, Math.max(-4, finite(grade.exposure, 0)));
  return {
    exposure: 2 ** ev,
    contrast: Math.min(1.6, Math.max(0.6, finite(grade.contrast, 1))),
    saturation: Math.min(2, Math.max(0, finite(grade.saturation, 1))),
    warmth: Math.min(1, Math.max(-1, finite(grade.warmth, 0))),
  };
}

/**
 * White-balance multipliers for a warmth value, normalised to keep Rec.709 luminance constant.
 */
export function warmthBalance(warmth: number): [number, number, number] {
  const w = Math.min(1, Math.max(-1, warmth));
  const r = 1 + 0.1 * w;
  const g = 1 + 0.012 * w;
  const b = 1 - 0.16 * w;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return [r / lum, g / lum, b / lum];
}

/** The tone curve and the display-space shaping that go with a kind of scene. */
export interface GradeLook {
  readonly curve: ToneCurve;
  /** exposure the curve is fed with, on top of everything else (the curves differ in mid-grey) */
  readonly curveExposure: number;
  /** multiplies SceneData.grade.contrast */
  readonly contrast: number;
  /**
   * How much of the colour cast of the sky's light the white balance takes out (0..1), as a
   * camera would: under a violet dusk sky asphalt reads as grey, not as violet.
   */
  readonly autoBalance: number;
  /**
   * Stops added to SceneData.skyDome.exposure: where the visible sky sits against the light it
   * casts. A curve with a long shoulder keeps the colour of a sunset only if the bright clouds
   * stay under its knee, so the dome is shown a little darker than a white card would suggest.
   */
  readonly domeStops: number;
  /** display-space gamma after the curve: > 1 deepens the shadows */
  readonly punch: number;
  /** display-space saturation after the curve */
  readonly vibrance: number;
  readonly vignette: number;
  /**
   * Stops the exposure opens by while the camera sits in the car's cabin, as a dash camera
   * meters the darker cabin: the cabin reads, the view through the glass goes a little brighter.
   */
  readonly interiorStops: number;
}

/** The look of a scene under a photographed sky, judged against the owner's screenshots. */
export const DOME_LOOK: GradeLook = { curve: 'filmic', curveExposure: 0.56, contrast: 1.1, autoBalance: 0.4, domeStops: -1, punch: 1.04, vibrance: 1.12, vignette: 0.2, interiorStops: 0.6 };
/** The look of the beech tunnel (analytic sky). */
export const FOREST_LOOK: GradeLook = { curve: 'agx', curveExposure: 1, contrast: 1, autoBalance: 0, domeStops: 0, punch: 1, vibrance: 1, vignette: 0.22, interiorStops: 0.6 };

export interface GradeUniforms {
  /** linear multiplier on the image before the curve (2^EV of SceneData.grade.exposure) */
  readonly exposure: UniformNode<'float'>;
  readonly balance: UniformNode<'vec3'>;
  readonly contrast: UniformNode<'float'>;
  readonly saturation: UniformNode<'float'>;
  readonly punch: UniformNode<'float'>;
  readonly vibrance: UniformNode<'float'>;
  readonly vignette: UniformNode<'float'>;
}

export function createGradeUniforms(settings: GradeSettings, look: GradeLook = FOREST_LOOK): GradeUniforms {
  const [r, g, b] = warmthBalance(settings.warmth);
  return {
    exposure: uniform(settings.exposure * look.curveExposure),
    balance: uniform(new Vector3(r, g, b)),
    contrast: uniform(settings.contrast * look.contrast),
    saturation: uniform(settings.saturation),
    punch: uniform(look.punch),
    vibrance: uniform(look.vibrance),
    vignette: uniform(look.vignette),
  };
}

const MID_GREY = 0.18;

function toneCurve(curve: ToneCurve, color: LooseNode, exposure: LooseNode): LooseNode {
  if (curve === 'agx') return agxToneMapping(color, exposure);
  if (curve === 'neutral') return neutralToneMapping(color, exposure);
  return acesFilmicToneMapping(color, exposure);
}

/**
 * Grades and tone-maps a scene-linear image. The result is display-linear (0..1): hand it to
 * `renderOutput(node, NoToneMapping, outputColorSpace)` for the transfer function only.
 */
export function applyGrade(color: Node<'vec4'>, grade: GradeUniforms, curve: ToneCurve): Node<'vec4'> {
  return Fn(() => {
    const balanced = color.rgb.mul(grade.balance);
    const lum = luminance(balanced);
    const saturated = max(mix(vec3(lum), balanced, grade.saturation), vec3(0));
    const contrasted = pow(saturated.div(MID_GREY).add(1e-6), vec3(grade.contrast)).mul(MID_GREY);
    const centred = uv().sub(0.5);
    const falloff = max(float(1).sub(dot(centred, centred).mul(grade.vignette).mul(1.8)), 0);
    const mapped: LooseNode = max(toneCurve(curve, contrasted.mul(falloff), grade.exposure), vec3(0)).min(vec3(1));
    // display space: a gentle gamma for depth in the shadows, then vibrance
    const punched: LooseNode = pow(mapped, vec3(grade.punch));
    const grey = luminance(punched);
    const vivid = max(mix(vec3(grey), punched, grade.vibrance), vec3(0));
    return vec4(vivid, color.a);
  })() as unknown as Node<'vec4'>;
}
