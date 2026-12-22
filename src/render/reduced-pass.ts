/**
 * Renders a fragment node into its own render target once per frame, at a fraction of the
 * drawing buffer, and exposes the result as a pass texture (so that effects such as
 * BilateralBlurNode can rebind it). The building block of the reduced-resolution effects
 * (sun shafts, reflections).
 */
import { HalfFloatType, LinearFilter, LinearMipmapLinearFilter, Node, NodeMaterial, NodeUpdateType, QuadMesh, RendererUtils, RenderTarget, type TextureNode, Vector2 } from 'three/webgpu';
import type { NodeBuilder, NodeFrame } from 'three/webgpu';
import { context, passTexture } from 'three/tsl';

const _quad = /*@__PURE__*/ new QuadMesh(new NodeMaterial());
const _size = /*@__PURE__*/ new Vector2();
let _rendererState: ReturnType<typeof RendererUtils.resetRendererState> | undefined;

export class ReducedPassNode extends Node {
  private readonly target: RenderTarget;
  private readonly material = new NodeMaterial();
  private readonly output: TextureNode;
  /** called with the target size in pixels before each render */
  onSize: ((width: number, height: number) => void) | null = null;

  constructor(
    private readonly fragment: Node,
    private readonly dependencies: readonly Node[],
    private resolutionScale: number,
    name: string,
    /** keep a mip chain of the result (regenerated after every render), for blurred lookups */
    mipmaps = false,
  ) {
    super('vec4');
    this.target = new RenderTarget(1, 1, {
      depthBuffer: false,
      type: HalfFloatType,
      generateMipmaps: mipmaps,
      minFilter: mipmaps ? LinearMipmapLinearFilter : LinearFilter,
      magFilter: LinearFilter,
    });
    this.updateBeforeType = NodeUpdateType.FRAME;
    this.target.texture.name = name;
    this.material.name = name;
    this.output = passTexture(this as unknown as Parameters<typeof passTexture>[0], this.target.texture);
  }

  getTextureNode(): TextureNode {
    return this.output;
  }

  setResolutionScale(scale: number): void {
    this.resolutionScale = scale;
  }

  override updateBefore(frame: NodeFrame): undefined {
    const renderer = frame.renderer;
    if (renderer === null) return undefined;
    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState as ReturnType<typeof RendererUtils.resetRendererState>);
    renderer.getDrawingBufferSize(_size);
    const width = Math.max(1, Math.round(_size.x * this.resolutionScale));
    const height = Math.max(1, Math.round(_size.y * this.resolutionScale));
    if (this.target.width !== width || this.target.height !== height) this.target.setSize(width, height);
    this.onSize?.(width, height);
    _quad.material = this.material;
    _quad.name = this.material.name;
    renderer.setRenderTarget(this.target);
    _quad.render(renderer);
    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  override setup(builder: NodeBuilder): Node {
    // inputs rendered by other passes (the scene pass's depth) must update before this pass
    for (const dependency of this.dependencies) dependency.build(builder);
    const shared = (builder as unknown as { getSharedContext(): Record<string, unknown> }).getSharedContext();
    this.material.contextNode = context(shared);
    this.material.fragmentNode = this.fragment;
    this.material.needsUpdate = true;
    return this.output;
  }

  override dispose(): void {
    super.dispose();
    this.target.dispose();
    this.material.dispose();
  }
}
