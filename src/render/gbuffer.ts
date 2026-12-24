/**
 * What the one scene pass writes besides colour (three r188 multiple render targets), so that no
 * second pass over the geometry is needed:
 *
 *   output    lit colour (the material's own blending)
 *   surface   xy: view-space normal, signed octahedral · z: reflection roughness · a: write weight
 *   velocity  screen-space motion for temporal anti-aliasing
 *   + the pass's depth texture
 *
 * `surface` is blended by its alpha, so a material chooses whether it owns the pixel: opaque and
 * alpha-tested surfaces write 1; see-through things that leave the depth buffer alone (glows,
 * lamp sprites, smoke, decals) write 0 and the surface behind them stays. Reflection roughness is
 * 1 (never reflects) for anything that is not a standard or physical material, the clear coat's
 * roughness where a clear coat covers the base, the material's roughness otherwise.
 */
import {
  AddEquation,
  BlendMode,
  CustomBlending,
  Node,
  type NodeBuilder,
  OneFactor,
  OneMinusSrcAlphaFactor,
  SrcAlphaFactor,
  type TextureNode,
  ZeroFactor,
} from 'three/webgpu';
import { clearcoat, clearcoatRoughness, float, mix, mrt, normalView, output, roughness, sample, select, vec4, velocity } from 'three/tsl';
import { type LooseNode, packNormalToOctahedral, unpackOctahedralToNormal } from './tsl-extras';
import { OPEN_WATER_KEY, WET_SURFACE_KEY, WET_SURFACE_MAX_ROUGHNESS } from './surface-hints';

/** name of the extra colour attachment (PassNode.getTextureNode(SURFACE)) */
export const SURFACE = 'surface';

interface MaterialFacts {
  readonly userData?: Record<string, unknown>;
  readonly transparent?: boolean;
  readonly depthWrite?: boolean;
  readonly isMeshStandardNodeMaterial?: boolean;
  readonly isMeshPhysicalNodeMaterial?: boolean;
  readonly isMeshStandardMaterial?: boolean;
  readonly isMeshPhysicalMaterial?: boolean;
  readonly clearcoat?: number;
  readonly clearcoatNode?: unknown;
}

/** Whether a material owns the pixels it covers (true) or only tints what is behind them. */
export function writesSurface(material: MaterialFacts): boolean {
  return !(material.transparent === true && material.depthWrite === false);
}

/** How the reflection roughness of a material is found. */
export function surfaceRoughnessSource(material: MaterialFacts): 'none' | 'base' | 'clearcoat' {
  const standard = material.isMeshStandardNodeMaterial === true || material.isMeshStandardMaterial === true;
  const physical = material.isMeshPhysicalNodeMaterial === true || material.isMeshPhysicalMaterial === true;
  if (!standard && !physical) return 'none';
  if (physical && ((material.clearcoat ?? 0) > 0 || (material.clearcoatNode !== undefined && material.clearcoatNode !== null))) return 'clearcoat';
  return 'base';
}

/** The `surface` attachment, built per material. */
class SurfaceDataNode extends Node {
  constructor() {
    super('vec4');
  }

  override setup(builder: NodeBuilder): Node {
    const material = builder.material as unknown as MaterialFacts;
    const source = surfaceRoughnessSource(material);
    let rough: LooseNode = float(1);
    if (source === 'base') rough = roughness;
    else if (source === 'clearcoat') rough = mix(roughness, clearcoatRoughness, clearcoat.clamp(0, 1));
    const weight = writesSurface(material) ? 1 : 0;
    const normal: LooseNode = packNormalToOctahedral(normalView);
    // a wet surface (surface-hints.ts) stores its roughness negated: traced over its whole range
    if (material.userData?.[WET_SURFACE_KEY] === true && source !== 'none') rough = rough.max(0.001).negate();
    // open water stores it two higher, so the reflection pass knows its reflectance (openWaterReflectance)
    else if (material.userData?.[OPEN_WATER_KEY] === true && source !== 'none') rough = rough.clamp(0, 1).add(2);
    return vec4(normal, rough, weight) as unknown as Node;
  }
}

/** src·α + dst·(1 − α) on the colour channels: α = 1 replaces the surface data, α = 0 keeps it. */
function surfaceBlendMode(): BlendMode {
  const mode = new BlendMode(CustomBlending);
  mode.blendEquation = AddEquation;
  mode.blendSrc = SrcAlphaFactor;
  mode.blendDst = OneMinusSrcAlphaFactor;
  mode.blendSrcAlpha = OneFactor;
  mode.blendDstAlpha = ZeroFactor;
  return mode;
}

/** The MRT layout of the scene pass. */
export function createSceneMRT(): ReturnType<typeof mrt> {
  const node = mrt({ output, [SURFACE]: new SurfaceDataNode(), velocity });
  node.setBlendMode(SURFACE, surfaceBlendMode());
  return node;
}

export interface SurfaceBuffer {
  /** unit view-space normal; supports `.sample(uv)` (GTAO) */
  readonly normal: Node<'vec3'>;
  /** view-space normal at a uv */
  normalAt(uv: Node<'vec2'>): Node<'vec3'>;
  /** reflection roughness at a uv (1 = never reflects) */
  roughnessAt(uv: Node<'vec2'>): Node<'float'>;
  /** 1 on open water (markOpenWater), 0 elsewhere */
  openWaterAt(uv: Node<'vec2'>): Node<'float'>;
  /**
   * Roughness above which the reflection at a uv is not traced: `tierMax` for most surfaces,
   * WET_SURFACE_MAX_ROUGHNESS for a wet one (markWetSurface).
   */
  maxRoughnessAt(uv: Node<'vec2'>, tierMax: number): Node<'float'>;
}

/** Decoders for the `surface` attachment. */
export function readSurface(surface: TextureNode): SurfaceBuffer {
  const normalAt = (uv: Node<'vec2'>): Node<'vec3'> => unpackOctahedralToNormal(surface.sample(uv).xy) as unknown as Node<'vec3'>;
  return {
    normal: sample(normalAt as (uv: Node<'vec2'>) => Node) as unknown as Node<'vec3'>,
    normalAt,
    roughnessAt: (uv) => {
      const z: LooseNode = surface.sample(uv).z;
      return select(z.greaterThan(1.5), z.sub(2).max(0), z.abs()) as unknown as Node<'float'>;
    },
    openWaterAt: (uv) => select(surface.sample(uv).z.greaterThan(1.5), float(1), float(0)) as unknown as Node<'float'>,
    maxRoughnessAt: (uv, tierMax) => select(surface.sample(uv).z.lessThan(0), float(Math.max(tierMax, WET_SURFACE_MAX_ROUGHNESS)), float(tierMax)) as unknown as Node<'float'>,
  };
}
