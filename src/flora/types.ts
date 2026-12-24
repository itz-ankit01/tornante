/**
 * Flora contract: the library of trees, shrubs, plants and rocks, and the instanced renderer
 * that draws them.
 *
 * Division of labour: a world (for example `src/route`) decides WHERE things go and hands over
 * batches of placements per chunk; flora decides how each species looks, how it is drawn
 * (levels of detail, impostors, culling, wind) and what it collides with.
 *
 * The flora lane owns this file and may add optional members; it must not remove or rename
 * what is here, because worlds are written against it.
 */
import type { PerspectiveCamera, Scene, Texture } from 'three/webgpu';
import type { AssetLoader, PhysicsContext, QualityTierName } from '../app/types';

export type FloraKind = 'tree' | 'sapling' | 'shrub' | 'plant' | 'grass' | 'rock' | 'cliff' | 'log';

/** What a world needs to know about a species in order to place it. */
export interface FloraSpecies {
  /** stable id, for example 'fir-a' */
  readonly id: string;
  readonly kind: FloraKind;
  /**
   * Free-form tags that placement rules match on, for example 'conifer', 'broadleaf', 'birch',
   * 'flower', 'fern', 'moss', 'ivy', 'lakeside', 'alpine', 'forest-floor', 'cliff-face'.
   */
  readonly tags: readonly string[];
  /** size of the model at scale 1, metres */
  readonly height: number;
  readonly radius: number;
  /** trunk or solid radius at the ground for collisions, metres (0 = nothing to hit) */
  readonly colliderRadius: number;
  /** triangles at full detail, so placement can budget */
  readonly triangles: number;
}

/** Number of floats per placement in `FloraBatch.transforms`: x, y, z, yaw, scale. */
export const FLORA_STRIDE = 5;

/** Placements of one species inside one chunk (struct of arrays: no per-item objects). */
export interface FloraBatch {
  readonly species: string;
  /**
   * `count × FLORA_STRIDE` floats: world position of the base (x, y, z), rotation about +Y in
   * radians, and a uniform scale (1 = the species' natural size).
   */
  readonly transforms: Float32Array;
  /** optional `count × 3` floats: unit ground normal to lean with (default: straight up) */
  readonly normals?: Float32Array;
  /** optional `count` floats in 0..1: per-instance colour variation */
  readonly tints?: Float32Array;
}

export interface FloraContext {
  readonly scene: Scene;
  readonly assets?: AssetLoader;
  readonly tier: QualityTierName;
  /** when given, solid species get fixed colliders as their chunks are added */
  readonly physics?: PhysicsContext;
  /** loading progress, 0..1 */
  readonly onProgress?: (fraction: number) => void;
  /** optional: load only these species (default: the whole catalogue) */
  readonly species?: readonly string[];
  /** optional: folder of the flora catalogue, with a trailing slash (default: `<base>assets/flora/`) */
  readonly baseUrl?: string;
  /** optional: 0 dry .. 1 soaked; darkens and glosses wood, rock and leaves (default 0.5) */
  readonly wetness?: number;
  /** optional: colours of leaves and wood, for daylight ('green', the default) or the warm evening ('autumn') */
  readonly palette?: 'autumn' | 'green';
  /** optional: load the streamed (large) textures straight away; for viewers and captures */
  readonly preferLarge?: boolean;
}

export interface FloraStats {
  readonly species: number;
  readonly chunks: number;
  /** placements held in all chunks */
  readonly instances: number;
  /** instances drawn in the last update, by level */
  readonly drawn: { readonly near: number; readonly mid: number; readonly impostor: number };
  /** triangles and draw calls submitted to the main pass in the last update */
  readonly triangles: number;
  readonly drawCalls: number;
  /** optional: shadow stand-ins listed in the last update (they are drawn in every shadow pass) */
  readonly shadowCasters?: number;
  /** optional: the ground-cover field (setGround): its raster in texels and its grids */
  readonly cover?: FloraGroundStats & { readonly texels: number; readonly bytes: number };
}

/**
 * The ground a world lets the library grow its ground cover on (grass, ferns, herbs, flowers),
 * as a raster over a rectangle. The library then draws that cover itself, all round the camera,
 * placed on the GPU (no per-frame CPU work and nothing to add per chunk).
 */
export interface FloraGround {
  /** world x and z of texel (0, 0), and the texel size, metres */
  readonly minX: number;
  readonly minZ: number;
  readonly cell: number;
  readonly nx: number;
  readonly nz: number;
  /** height of the drawn ground at each texel, metres; `nx × nz` floats, row 0 at `minZ` */
  readonly heights: Float32Array;
  /**
   * `nx × nz × 4` bytes: R where cover may grow (0 none … 255 fully), G how wooded the ground is
   * (0 open … 255 wood), B the conifer share of that wood, A the verge (255 at the road's edge,
   * falling to 0 some fourteen metres out)
   */
  readonly mask: Uint8Array;
}

export interface FloraGroundStats {
  /** instances the cover field may draw (its grids), and species with a field */
  readonly slots: number;
  readonly species: number;
  /** triangles if every slot were shown */
  readonly triangles: number;
}

/** A species' baked impostor views, for a world that draws its own far woods with them. */
export interface FloraAtlas {
  /** colour and alpha of `views` views round the vertical, in `cols × rows` tiles (row 0 at the top) */
  readonly color: Texture;
  readonly cols: number;
  readonly rows: number;
  readonly views: number;
  /** world size (m) one tile covers and the subject's extent inside it, at scale 1 */
  readonly tileWorld: readonly [number, number];
  readonly card: readonly [number, number];
  /** the card's centre above the base, and the species' height, at scale 1 */
  readonly centerY: number;
  readonly height: number;
}

export interface Flora {
  readonly species: readonly FloraSpecies[];
  /** Adds one chunk's placements. Chunk ids are the caller's; adding an existing id replaces it. */
  /** `solid: false`: its rocks and trunks get no colliders (something else already stops the car there) */
  addChunk(id: string, batches: readonly FloraBatch[], options?: { readonly solid?: boolean }): void;
  removeChunk(id: string): void;
  /** Once per rendered frame: level-of-detail selection, culling and wind. */
  update(dt: number, camera: PerspectiveCamera): void;
  /** Global wind: strength 0..1 and the direction it blows toward (radians about +Y). */
  setWind(strength: number, directionRad: number): void;
  stats(): FloraStats;
  dispose(): void;
  /** optional: 0 dry .. 1 soaked */
  setWetness?(wetness: number): void;
  /**
   * optional: scales every level-of-detail distance (1 = the tier's). Lets a caller trade detail
   * for speed at run time without rebuilding.
   */
  setDetailScale?(scale: number): void;
  /**
   * optional: grows the ground cover on this ground all round the camera (null removes it). A
   * world that gives a ground leaves grass, ferns, herbs and flowers out of its batches.
   */
  setGround?(ground: FloraGround | null): FloraGroundStats | null;
  /** optional: the impostor atlas of a species (null when it has none or it did not load) */
  impostorAtlas?(id: string): FloraAtlas | null;
}
