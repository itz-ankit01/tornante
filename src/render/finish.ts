/**
 * The camera's part of the image, after temporal anti-aliasing and before the grade:
 *
 *  - sharpening: the temporal filter resolves every pixel from a neighbourhood and leaves the whole
 *    picture soft. A contrast-adaptive sharpen (after AMD's CAS: the cross of four neighbours,
 *    weaker where the contrast is already high, never past the neighbours' own range) gives leaves,
 *    stone and asphalt their edge back;
 *  - motion blur: a camera's shutter stays open for a moment, so at speed the scenery at the sides
 *    streaks while the car, which moves with the camera, stays sharp. Taps lie along each pixel's own
 *    motion (the velocity the temporal filter already uses); taps on something that moves with the
 *    camera are left out, so the car does not bleed into the road. Its length follows the shutter
 *    time, not the frame time: the same at 45 and at 120 frames a second.
 */
import type { Node, TextureNode, UniformNode } from 'three/webgpu';
import { Vector2 } from 'three/webgpu';
import { float, Fn, If, interleavedGradientNoise, length, max, min, mix, screenCoordinate, sqrt, uniform, vec2, vec3, vec4 } from 'three/tsl';
import type { LooseNode } from './tsl-extras';

/** how long the shutter is open, seconds */
const SHUTTER = 1 / 110;
/** longest streak, as a share of the picture's height */
const MAX_STREAK = 0.035;
const TAPS = 8;

export interface FinishUniforms {
  /** 0 = off, 1 = full */
  readonly sharpness: UniformNode<'float'>;
  /** share of one frame's motion the streak covers (set every frame) */
  readonly shutter: UniformNode<'float'>;
}

export interface Finish {
  readonly node: Node<'vec4'>;
  readonly uniforms: FinishUniforms;
  /** once a frame: the drawing buffer's size and the time (seconds) */
  update(width: number, height: number, now: number): void;
  /** no streaks across a camera cut */
  cut(): void;
}

/** Share of one frame's motion that a shutter open for `SHUTTER` seconds sees; at most 1.5 frames of it. */
export function shutterShare(frameSeconds: number): number {
  if (!(frameSeconds > 0) || frameSeconds > 0.25) return 0;
  return Math.min(1.5, SHUTTER / frameSeconds);
}

export function createFinish(image: TextureNode, velocity: TextureNode, uvNode: Node<'vec2'>): Finish {
  const uniforms: FinishUniforms = { sharpness: uniform(0.75), shutter: uniform(0) };
  const texel = uniform(new Vector2(1 / 1920, 1 / 1080));
  const at = (uv: LooseNode): LooseNode => (image.sample(uv) as LooseNode).level(0);
  /** motion of a pixel over the last frame, in uv */
  const motion = (uv: LooseNode): LooseNode => (velocity.sample(uv) as LooseNode).level(0).xy.mul(vec2(0.5, -0.5));

  const node = Fn(() => {
    const uv = uvNode as LooseNode;
    const centre = at(uv).toVar();
    // ---- sharpen, in a compressed range so a lamp does not ring
    // (by the brightest channel, not the luminance: a tail lamp's pure red has little luminance, went
    // past the range and came back white)
    const peak = (c: LooseNode): LooseNode => max(c.r, max(c.g, c.b));
    const squash = (c: LooseNode): LooseNode => c.div(peak(c).add(1));
    const n = squash(at(uv.add(vec2(0, texel.y.negate()))).rgb).toVar();
    const s = squash(at(uv.add(vec2(0, texel.y))).rgb).toVar();
    const e = squash(at(uv.add(vec2(texel.x, 0))).rgb).toVar();
    const w = squash(at(uv.add(vec2(texel.x.negate(), 0))).rgb).toVar();
    const c = squash(centre.rgb).toVar();
    const lo = min(min(min(n, s), min(e, w)), c).toVar();
    const hi = max(max(max(n, s), max(e, w)), c).toVar();
    const room = sqrt(min(lo, float(1).sub(hi)).div(max(hi, 1e-4)).clamp(0, 1));
    const k = room.mul(mix(float(-0.125), float(-0.2), uniforms.sharpness)).mul(uniforms.sharpness);
    const crisp = n.add(s).add(e).add(w).mul(k).add(c).div(k.mul(4).add(1));
    const held = max(crisp, vec3(0)).min(vec3(0.999)).toVar();
    const result = held.div(max(float(1).sub(peak(held)), 1e-3)).toVar();

    // ---- the open shutter
    const aspect = texel.y.div(texel.x);
    const v = motion(uv).mul(uniforms.shutter).toVar();
    const len = length(v.mul(vec2(aspect, 1))).toVar();
    v.mulAssign(min(float(1), float(MAX_STREAK).div(max(len, 1e-6))));
    len.assign(min(len, MAX_STREAK));
    const pixels = len.div(texel.y).toVar();
    If(pixels.greaterThan(1), () => {
      const jitter = interleavedGradientNoise(screenCoordinate.xy).sub(0.5);
      const sum = vec4(centre.rgb, 1).toVar();
      for (let i = 0; i < TAPS; i++) {
        const t = jitter.add(i + 0.5).div(TAPS).sub(0.5);
        const p = uv.add(v.mul(t)).clamp(0, 1).toVar();
        const other = length(motion(p).mul(uniforms.shutter).mul(vec2(aspect, 1)));
        const moves = other.greaterThan(len.mul(0.4)).select(float(1), float(0));
        sum.addAssign(vec4(at(p).rgb, 1).mul(moves));
      }
      result.assign(mix(result, sum.rgb.div(sum.a), pixels.sub(1).div(2).clamp(0, 1)));
    });
    return vec4(result, centre.a);
  })() as unknown as Node<'vec4'>;

  let last = -1;
  let cutFrames = 0;
  return {
    node,
    uniforms,
    update(width, height, now): void {
      texel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
      const dt = last < 0 ? 0 : now - last;
      last = now;
      uniforms.shutter.value = cutFrames > 0 ? 0 : shutterShare(dt);
      if (cutFrames > 0) cutFrames--;
    },
    cut(): void {
      cutFrames = 2;
    },
  };
}
