/**
 * Lens glow ("bloom") in six small passes instead of BloomNode's twelve.
 *
 * Two Gaussian lobes approximate a camera's point-spread function: a 1/4-resolution lobe for the
 * halo around bright sky gaps and highlights, and a 1/16-resolution lobe for the wide veil around
 * the sun that washes over the canopy in the reference photo. Each lobe is one downsample (with a
 * soft luminance knee) plus a separable Gaussian. On a GPU shared with other work, the number of
 * passes dominates the cost, which is why this replaces three's BloomNode (see report).
 */
import { HalfFloatType, type Node, type TextureNode, type UniformNode } from 'three/webgpu';
import { Fn, luminance, max, min, rtt, smoothstep, uniform, uv, vec4 } from 'three/tsl';
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';
import type { BloomSettings } from '../config/quality';

export interface GlowUniforms {
  readonly strength: UniformNode<'float'>;
  readonly threshold: UniformNode<'float'>;
  /** share of the wide (1/16) lobe */
  readonly wideMix: UniformNode<'float'>;
}

export interface Glow {
  /** the glow light to add to the image */
  readonly light: Node<'vec4'>;
  readonly uniforms: GlowUniforms;
  /**
   * Keeps the lobes a fixed fraction of the screen height whatever the resolution, pixel ratio,
   * render scale or tier (call once per frame with the drawing-buffer height).
   */
  update(bufferHeight: number): void;
  dispose(): void;
}

/** lobe render-target heights in texels: the blur kernel then spans a fixed share of the screen */
const NEAR_LOBE_TEXELS = 360;
const FAR_LOBE_TEXELS = 90;

/** HDR values above this are clamped before blurring (keeps the sun disc from flooding the frame). */
const GLOW_INPUT_CLAMP = 64;

export function createGlow(input: TextureNode, settings: BloomSettings): Glow {
  const uniforms: GlowUniforms = {
    strength: uniform(settings.strength),
    threshold: uniform(settings.threshold),
    wideMix: uniform(0.45),
  };

  // soft knee: bright light passes, mid-tones fade out smoothly
  const bright = Fn(() => {
    const color = min(input.sample(uv()).rgb, GLOW_INPUT_CLAMP);
    const lum = luminance(color);
    const knee = smoothstep(uniforms.threshold.mul(0.5), uniforms.threshold.mul(1.5), lum);
    return vec4(color.mul(knee), 1);
  })();

  // settings.resolutionScale caps the near lobe's share of the buffer (cost bound on huge screens)
  const maxScale = Math.max(0.1, Math.min(0.5, settings.resolutionScale));
  const near = rtt(bright as unknown as Node, null, null, { type: HalfFloatType, resolutionScale: maxScale / 2 });
  const nearBlur = gaussianBlur(near, 1, 5);
  const far = rtt(nearBlur.getTextureNode(), null, null, { type: HalfFloatType, resolutionScale: maxScale / 8 });
  const farBlur = gaussianBlur(far, 1, 5);
  let lastHeight = 0;

  const light = Fn(() => {
    const a = nearBlur.getTextureNode().rgb.mul(uniforms.wideMix.oneMinus());
    const b = farBlur.getTextureNode().rgb.mul(uniforms.wideMix);
    return vec4(max(a.add(b), 0).mul(uniforms.strength), 0);
  })() as unknown as Node<'vec4'>;

  return {
    light,
    uniforms,
    update(bufferHeight: number): void {
      if (!(bufferHeight > 0) || bufferHeight === lastHeight) return;
      lastHeight = bufferHeight;
      near.setResolutionScale(Math.min(maxScale, NEAR_LOBE_TEXELS / bufferHeight));
      far.setResolutionScale(Math.min(maxScale / 4, FAR_LOBE_TEXELS / bufferHeight));
    },
    dispose(): void {
      near.dispose();
      nearBlur.dispose();
      far.dispose();
      farBlur.dispose();
    },
  };
}
