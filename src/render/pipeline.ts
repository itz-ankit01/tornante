/**
 * Post-processing pipeline per quality tier (three r188 RenderPipeline, outputColorTransform off).
 *
 * The scene is rasterised ONCE. On the tiers with temporal anti-aliasing that pass writes, through
 * multiple render targets (gbuffer.ts): colour, `surface` (normal + reflection roughness),
 * velocity, and depth. Everything else works from those:
 *
 *   scene pass ──┬─ ambient occlusion (GTAO, reduced resolution)
 *                ├─ reflections (ssr.ts, reduced resolution)
 *                └─ sun shafts (shafts.ts, reduced resolution)
 *   combine: colour × occlusion (+ the car's contact shadow) + reflections + shafts
 *   → temporal anti-aliasing → + glow → grade and tone curve → display transfer
 *
 * Ambient occlusion multiplies the lit colour (with one pass there is no "indirect light only"
 * to multiply), so it lets go of bright pixels: what is lit by the sun or shines by itself is not
 * darkened, what lives on skylight is.
 *
 * Low tier: scene pass (colour + depth only) → contact shadow + radial shafts + glow → grade →
 * display transfer → FXAA / SMAA.
 *
 * The combine happens before temporal anti-aliasing, so the temporal filter integrates the
 * per-frame jitter of the reduced-resolution effects. The glow always reads the resolved image.
 */
import {
  type Node,
  NoToneMapping,
  type PassNode,
  type PerspectiveCamera,
  RenderPipeline,
  type Scene,
  SRGBColorSpace,
  type Texture,
  type TextureNode,
  type UniformNode,
  Vector2,
  type WebGPURenderer,
} from 'three/webgpu';
import { convertToTexture, float, Fn, getViewPosition, luminance, max, mix, pass, projectionDepth, reference, renderOutput, smoothstep, uniform, uv, vec3, vec4 } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import TRAANode from 'three/addons/tsl/display/TRAANode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import type { QualityTier, ShaftMode } from '../config/quality';
import type { LightingRig } from './lighting';
import { createRadialShafts, createShaftRaymarch, shaftScatter, type ShaftUniforms } from './shafts';
import { applyGrade, type GradeUniforms, type ToneCurve } from './grade';
import { createGlow, type GlowUniforms } from './bloom';
import { createSceneMRT, readSurface, SURFACE } from './gbuffer';
import { createReflections, reflectionComposite, type ReflectionUniforms } from './ssr';
import { createFinish, type Finish } from './finish';
import type { ContactShadow } from './contact';
import type { LooseNode } from './tsl-extras';
import { RENDER_HINTS } from './surface-hints';
import { type Rain, windscreenDrops } from './rain';

const _bufferSize = /*@__PURE__*/ new Vector2();

export interface OcclusionUniforms {
  /** 0 = ambient occlusion off, 1 = full */
  readonly strength: UniformNode<'float'>;
  /** pixels brighter than this (pre-exposed luminance) are left alone */
  readonly release: UniformNode<'float'>;
}

export interface PipelineBuild {
  readonly pipeline: RenderPipeline;
  /** scene passes to precompile with PassNode.compileAsync */
  readonly passes: readonly PassNode[];
  /** the shaft technique actually built */
  readonly shaftMode: ShaftMode;
  /** glow tunables (null without bloom) */
  readonly glow: GlowUniforms | null;
  /** reflection tunables (null without screen-space reflections) */
  readonly reflections: ReflectionUniforms | null;
  readonly occlusion: OcclusionUniforms;
  /** per-frame bookkeeping (call before pipeline.render()) */
  update(): void;
  /** drops temporal history: the next frame is resolved from itself alone */
  resetHistory(): void;
  /** the image-based lighting was replaced */
  setEnvironment(texture: Texture): void;
  dispose(): void;
}

export interface PipelineInputs {
  readonly renderer: WebGPURenderer;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly tier: QualityTier;
  readonly rig: LightingRig;
  readonly shaft: ShaftUniforms;
  readonly grade: GradeUniforms;
  readonly curve: ToneCurve;
  readonly contact: ContactShadow;
  /** scene.environment at build time */
  readonly environment: Texture;
  /** overrides the tier's shaft mode (e.g. 'radial' where godrays are unsupported) */
  readonly shaftModeOverride?: ShaftMode;
  /** haze extinction (1/m) applied to light scattered along the shafts */
  readonly extinction: Node<'float'>;
  /** falling rain and the windscreen's drops (rain.ts), in a mood with rain; drawn after anti-aliasing */
  readonly rain?: Rain | null;
}

interface DepthHistory {
  previousDepthNode: LooseNode;
  getPreviousDepth(uvNode: LooseNode, nearFar: LooseNode): LooseNode;
}

/**
 * Temporal anti-aliasing whose history can be dropped for a camera cut, and which keeps the history
 * of what travels with the camera. TRAANode takes last frame's depth for a point standing still in
 * the world: the car ahead of a chase camera then seems newly uncovered every frame at speed, and is
 * drawn without anti-aliasing. A pixel keeps its history when its old depth fits either a point
 * standing still in the world or one standing still before the camera; something far behind an object
 * that has moved away fits neither.
 */
class CuttableTRAANode extends TRAANode {
  private cut = false;

  constructor(...args: ConstructorParameters<typeof TRAANode>) {
    super(...args);
    const history = (this as unknown as { _reprojection?: DepthHistory })._reprojection;
    if (history === undefined) return;
    const standing = history.getPreviousDepth.bind(history);
    history.getPreviousDepth = (uvNode, nearFar) =>
      max(standing(uvNode, nearFar), projectionDepth(history.previousDepthNode.sample(uvNode).r, nearFar.x, nearFar.y));
  }

  requestCut(): void {
    this.cut = true;
  }

  override updateBefore(frame: Parameters<TRAANode['updateBefore']>[0]): ReturnType<TRAANode['updateBefore']> {
    if (!this.cut) return super.updateBefore(frame);
    this.cut = false;
    // TRAANode restarts its history (copies the current image into it) when its reprojection
    // reports a mismatch; a cut is reported the same way for this one frame
    const reprojection = (this as unknown as { _reprojection?: { needsHistoryReset: () => boolean } })._reprojection;
    if (reprojection === undefined) return super.updateBefore(frame);
    const original = reprojection.needsHistoryReset;
    let asked = false;
    reprojection.needsHistoryReset = () => {
      // only the first question of the frame (the restart decision) is answered with yes
      if (asked) return original.call(reprojection);
      asked = true;
      return true;
    };
    try {
      return super.updateBefore(frame);
    } finally {
      reprojection.needsHistoryReset = original;
    }
  }
}

export function buildPipeline(inputs: PipelineInputs): PipelineBuild {
  const { renderer, scene, camera, tier, rig, shaft, grade, contact } = inputs;
  const pipeline = new RenderPipeline(renderer);
  pipeline.outputColorTransform = false;
  const disposers: (() => void)[] = [];
  const updaters: (() => void)[] = [];
  const passes: PassNode[] = [];
  let shaftMode: ShaftMode = inputs.shaftModeOverride ?? tier.shafts.mode;
  if (shaftMode === 'godrays' && rig.shaftLight === null) shaftMode = 'radial';
  let glowUniforms: GlowUniforms | null = null;
  let reflectionUniforms: ReflectionUniforms | null = null;
  let traaNode: CuttableTRAANode | null = null;
  let finish: Finish | null = null;
  let setEnvironment: (texture: Texture) => void = () => undefined;
  const occlusion: OcclusionUniforms = { strength: uniform(1), release: uniform(1.6) };
  // materials draw standing water only where it is mirrored properly (surface-hints.ts)
  RENDER_HINTS.screenReflections.value = tier.antialias === 'traa' && tier.reflections !== null ? 1 : 0;

  const addGlow = (image: TextureNode, hdr: Node<'vec4'>): Node<'vec4'> => {
    if (tier.bloom === null) return hdr;
    const glow = createGlow(image, tier.bloom);
    glowUniforms = glow.uniforms;
    updaters.push(() => glow.update(renderer.getDrawingBufferSize(_bufferSize).y));
    disposers.push(() => glow.dispose());
    return hdr.add(glow.light) as unknown as Node<'vec4'>;
  };

  /** display-referred output: grade, tone curve, sRGB transfer, 8-bit dither */
  const display = (hdr: Node<'vec4'>): LooseNode =>
    (renderOutput as unknown as (...args: unknown[]) => LooseNode)(applyGrade(hdr, grade, inputs.curve), NoToneMapping, SRGBColorSpace, true);

  /**
   * Rain over an anti-aliased (or, on Low, a plain) image: the windscreen's drops refract `image`,
   * then the falling streaks, drawn by a pass of their own, are added. Rain is not anti-aliased:
   * the temporal filter would smear its thin, fast streaks into a haze.
   */
  const addRain = (image: TextureNode, base: LooseNode, depth: TextureNode): LooseNode => {
    const rain = inputs.rain ?? null;
    if (rain === null) return base;
    rain.useDepth(depth);
    const rainPass = pass(rain.scene, camera);
    rainPass.name = 'Rain';
    passes.push(rainPass);
    const streaks = rainPass.getTextureNode('output');
    const seen = windscreenDrops(image, depth, uv(), base.rgb, rain.uniforms, reference('near', 'float', camera), reference('far', 'float', camera));
    return vec4(seen.add(streaks.sample(uv()).rgb), 1);
  };

  const projectionInverse = uniform(camera.projectionMatrixInverse);
  const cameraWorld = uniform(camera.matrixWorld);
  const cameraNear = reference('near', 'float', camera);
  const cameraFar = reference('far', 'float', camera);
  const worldPositionAt = (depth: TextureNode, uvNode: LooseNode): LooseNode => {
    const d = projectionDepth(depth.sample(uvNode).r, cameraNear, cameraFar);
    return cameraWorld.mul(vec4(getViewPosition(uvNode, d, projectionInverse), 1)).xyz;
  };

  if (tier.antialias === 'traa') {
    // the one scene pass: colour, surface data and velocity, plus depth
    const scenePass = pass(scene, camera);
    scenePass.name = 'Scene';
    scenePass.setMRT(createSceneMRT());
    passes.push(scenePass);
    const sceneColor = scenePass.getTextureNode('output');
    const sceneDepth = scenePass.getTextureNode('depth');
    const sceneVelocity = scenePass.getTextureNode('velocity');
    const surface = readSurface(scenePass.getTextureNode(SURFACE));

    let aoTexture: TextureNode | null = null;
    if (tier.ao !== null) {
      const aoNode = ao(sceneDepth, surface.normal, camera);
      aoNode.resolutionScale = tier.ao.resolutionScale;
      aoNode.useTemporalFiltering = tier.ao.temporal;
      aoNode.samples.value = tier.ao.samples;
      aoNode.radius.value = tier.ao.radius;
      aoNode.thickness.value = 0.6;
      aoTexture = aoNode.getTextureNode();
      disposers.push(() => aoNode.dispose());
    }

    let reflected: ReturnType<typeof reflectionComposite> | null = null;
    if (tier.reflections !== null) {
      const reflections = createReflections({ color: sceneColor, depth: sceneDepth, surface, camera, settings: tier.reflections });
      reflectionUniforms = reflections.uniforms;
      reflected = reflectionComposite({ reflections, depth: sceneDepth, surface, camera, environment: inputs.environment });
      const composite = reflected;
      setEnvironment = (texture) => composite.setEnvironment(texture);
      disposers.push(() => reflections.dispose());
    }

    let scatter: ReturnType<typeof shaftScatter> | null = null;
    let radialLight: Node<'vec4'> | null = null;
    const shaftLight = rig.shaftLight;
    if (shaftMode === 'godrays' && shaftLight !== null) {
      const shafts = createShaftRaymarch(sceneDepth, camera, shaftLight, tier.shafts, shaft, inputs.extinction);
      updaters.push(() => shafts.update());
      disposers.push(() => shafts.dispose());
      scatter = shaftScatter(shafts.amount, sceneDepth, camera, rig.sunUniforms, shaft, tier.shafts.edgeTaps);
    } else if (shaftMode === 'radial') {
      const radial = createRadialShafts(sceneColor, sceneDepth, rig.sunUniforms, shaft, tier.shafts);
      disposers.push(() => radial.dispose());
      radialLight = radial.light;
    }

    // combine, before temporal anti-aliasing so the temporal filter integrates every jitter
    const combined = Fn(() => {
      const uvNode = uv();
      const base = sceneColor.sample(uvNode);
      const color = vec3(base.rgb).toVar();
      // what the sky does not reach: creases, contact lines, and the road under the car
      const sky: LooseNode = contact.occlusion(worldPositionAt(sceneDepth, uvNode)).toVar();
      if (aoTexture !== null) sky.mulAssign(mix(float(1), aoTexture.sample(uvNode).r, occlusion.strength));
      const shines = smoothstep(occlusion.release.mul(0.5), occlusion.release, luminance(color));
      color.mulAssign(mix(sky, float(1), shines));
      if (reflected !== null && reflectionUniforms !== null) {
        const debug = (reflectionUniforms as ReflectionUniforms).debugView;
        color.assign(max(color.add(reflected.delta(uvNode as unknown as Node<'vec2'>)), vec3(0)));
        color.assign(mix(color, reflected.traced(uvNode as unknown as Node<'vec2'>), debug.greaterThan(0).select(float(1), float(0))));
      }
      if (scatter !== null) {
        color.addAssign(scatter.light(uvNode as unknown as Node<'vec2'>));
        const optical = scatter.optical(uvNode as unknown as Node<'vec2'>);
        color.assign(mix(color, vec3(optical.mul(shaft.debugView)), shaft.debugView.greaterThan(0).select(float(1), float(0))));
      }
      if (radialLight !== null) color.addAssign(radialLight.rgb);
      return vec4(color, base.a);
    })();

    // temporal anti-aliasing (MSAA is off)
    const traa = new CuttableTRAANode(convertToTexture(combined) as unknown as TextureNode, sceneDepth, sceneVelocity, camera);
    traaNode = traa;
    disposers.push(() => traa.dispose());
    // TRAANode.getTextureNode() exists at runtime (r188) but is missing from @types/three 0.187
    const resolved = (traa as unknown as { getTextureNode(): TextureNode }).getTextureNode();

    // sharpening and the open shutter, rain, glow, then grade and the display transfer
    const finished = createFinish(resolved, sceneVelocity, uv() as unknown as Node<'vec2'>);
    finish = finished;
    updaters.push(() => {
      renderer.getDrawingBufferSize(_bufferSize);
      finished.update(_bufferSize.x, _bufferSize.y, performance.now() / 1000);
    });
    pipeline.outputNode = display(addGlow(resolved, addRain(resolved, finished.node, sceneDepth) as Node<'vec4'>));
  } else {
    const scenePass = pass(scene, camera);
    scenePass.name = 'Scene';
    passes.push(scenePass);
    const sceneColor = scenePass.getTextureNode('output');
    const sceneDepth = scenePass.getTextureNode('depth');
    let hdr: Node<'vec4'> = Fn(() => {
      const uvNode = uv();
      const base = sceneColor.sample(uvNode);
      const sky: LooseNode = contact.occlusion(worldPositionAt(sceneDepth, uvNode));
      const shines = smoothstep(occlusion.release.mul(0.5), occlusion.release, luminance(base.rgb));
      return vec4(base.rgb.mul(mix(sky, float(1), shines)), base.a);
    })() as unknown as Node<'vec4'>;
    if (shaftMode !== 'off') {
      const radial = createRadialShafts(sceneColor, sceneDepth, rig.sunUniforms, shaft, tier.shafts);
      disposers.push(() => radial.dispose());
      hdr = hdr.add(radial.light) as unknown as Node<'vec4'>;
      shaftMode = 'radial';
    }
    hdr = addRain(sceneColor, hdr, sceneDepth) as Node<'vec4'>;
    const output = display(addGlow(sceneColor, hdr));
    // FXAA / SMAA expect display-referred (tone-mapped sRGB) input
    pipeline.outputNode = tier.antialias === 'smaa' ? smaa(output) : fxaa(output);
  }

  return {
    pipeline,
    passes,
    shaftMode,
    glow: glowUniforms,
    reflections: reflectionUniforms,
    occlusion,
    update(): void {
      for (const update of updaters) update();
    },
    resetHistory(): void {
      traaNode?.requestCut();
      finish?.cut();
    },
    setEnvironment(texture: Texture): void {
      setEnvironment(texture);
    },
    dispose(): void {
      for (const dispose of disposers) dispose();
      for (const p of passes) p.dispose();
      pipeline.dispose();
    },
  };
}
