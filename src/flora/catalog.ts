/**
 * The flora catalogue: `public/assets/flora/index.json`, written by scripts/assets/flora-build.mjs.
 * One record per species with its prepared mesh (near and middle levels in one GLB), material
 * slots, optional impostor atlas and shading notes. Pure types and validation.
 */
import type { FloraKind, FloraSpecies } from './types';

/** A texture in two sizes. `id` is the asset-manifest id; urls are relative to the assets folder. */
export interface TextureRef {
  readonly id: string;
  readonly small: string;
  readonly large?: string;
}

export interface SlotRecord {
  readonly name: string;
  /** alpha-tested foliage (two-sided) when true, wood or rock otherwise */
  readonly cutout: boolean;
  readonly color: TextureRef;
  /** R, G = OpenGL normal x, y; B = roughness */
  readonly nr?: TextureRef;
  readonly roughness: number;
}

export interface LevelGroup {
  readonly slot: number;
  readonly triangles: number;
  /** texture coordinates are stored 0..1 in the GLB: uv = offset + stored × size */
  readonly uv: readonly [number, number, number, number];
}

export interface LevelRecord {
  readonly triangles: number;
  readonly vertices: number;
  readonly groups: readonly LevelGroup[];
}

export interface ImpostorRecord {
  readonly color: TextureRef;
  /** RGB = object-space normal (three.js axes) packed to 0..1, A = depth toward the camera */
  readonly normal: TextureRef;
  readonly views: number;
  readonly cols: number;
  readonly rows: number;
  /** world size (m) that one atlas tile covers, at scale 1 */
  readonly tileWorld: readonly [number, number];
  /** world size (m) of the card (the subject's extent inside a tile) */
  readonly card: readonly [number, number];
  /** height of the card's centre above the base */
  readonly centerY: number;
  readonly depthHalf: number;
}

/** Per-species shading notes from the species table (all optional). */
export interface LookRecord {
  /** back-lit glow of the foliage, 0..1 */
  readonly transmission?: number;
  /** how far foliage normals bend toward the crown's outward direction, 0..1 */
  readonly bend?: number;
  /** multiplies the foliage albedo (linear RGB) */
  readonly leafTint?: readonly [number, number, number];
  /** multiplies the wood / rock albedo */
  readonly woodTint?: readonly [number, number, number];
  /** pulls the wood / rock albedo toward grey before tinting, 0..1 (red desert rock → mountain rock) */
  readonly desaturate?: number;
  /** moss on upward and lower faces, 0..1 */
  readonly moss?: number;
  /** wind response, 1 = default for the kind */
  readonly wind?: number;
}

export interface SpeciesRecord {
  readonly id: string;
  readonly kind: FloraKind;
  readonly tags: readonly string[];
  readonly height: number;
  readonly radius: number;
  readonly colliderRadius: number;
  readonly triangles: number;
  readonly mesh: { readonly id: string; readonly url: string; readonly bytes: number };
  /** `shadow`: a very light single-slot stand-in drawn only into the shadow maps (trees) */
  readonly levels: { readonly near: LevelRecord; readonly mid: LevelRecord; readonly shadow?: LevelRecord };
  /** quantisation box of the GLB positions: min and max corners */
  readonly bounds: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] };
  readonly crown: { readonly centerY: number; readonly radiusY: number; readonly radiusXZ: number };
  readonly slots: readonly SlotRecord[];
  readonly impostor?: ImpostorRecord;
  /** ground cover drawn as crossed cards at every distance (its near level is the cards too) */
  readonly cardsOnly?: boolean;
  readonly look?: LookRecord;
  /** where the model came from (for the credits screen) */
  readonly source?: { readonly title: string; readonly author: string; readonly url: string; readonly licence: string };
}

export interface FloraIndex {
  readonly version: 1;
  readonly generated: string;
  readonly species: readonly SpeciesRecord[];
}

export function isFloraIndex(value: unknown): value is FloraIndex {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<FloraIndex>;
  if (v.version !== 1 || !Array.isArray(v.species)) return false;
  return v.species.every((s: unknown) => {
    const r = s as Partial<SpeciesRecord>;
    return typeof r?.id === 'string' && typeof r.kind === 'string' && typeof r.height === 'number' && typeof r.mesh?.url === 'string'
      && Array.isArray(r.slots) && r.slots.length > 0 && Array.isArray(r.levels?.near?.groups) && Array.isArray(r.levels?.mid?.groups);
  });
}

/** The contract view of a catalogue record. */
export function toSpecies(r: SpeciesRecord): FloraSpecies {
  return { id: r.id, kind: r.kind, tags: r.tags, height: r.height, radius: r.radius, colliderRadius: r.colliderRadius, triangles: r.triangles };
}
