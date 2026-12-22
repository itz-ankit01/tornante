/**
 * three r188 addons that @types/three 0.187 does not declare.
 */
declare module 'three/addons/tsl/utils/traceLinear.js' {
  import type { Node, TextureNode } from 'three/webgpu';

  export interface TraceLinearOptions {
    /** number of samples (int node) */
    steps: Node;
    /** ray parameter (0..1) of a sample index */
    parameter: (index: Node) => Node;
    near: Node;
    far: Node;
    /** accepts (uv, parameter, raw depth[, parameter of the previous sample]) */
    acceptHit?: (uv: Node, s: Node, raw: Node, lastS?: Node) => Node;
    refine?: boolean;
    refineHit?: (uv: Node, s: Node, raw: Node) => Node;
  }

  export function traceLinear(
    depthNode: TextureNode,
    origin: Node,
    end: Node,
    options: TraceLinearOptions,
  ): { hit: Node; uv: Node; depth: Node; parameter: Node };
}
