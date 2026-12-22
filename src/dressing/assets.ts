/**
 * The kit's textures (public/assets/dressing/manifest.json): packed CC0 PBR sets, the scanned
 * branches' maps and the foliage atlas with its normal twin. They come either from a shared
 * AssetLoader made on the kit's manifest (same format as the game's; ids as in the manifest, so
 * its first-load accounting and progress see them) or from the kit's own small loader, which
 * reads the small files first and can swap the large ones in place later, one at a time.
 *
 * Like the world's loader, bitmaps are decoded off the main thread, pre-flipped and not
 * premultiplied, and uploaded with flipY = false (correct on WebGPU and WebGL2).
 */
import { ClampToEdgeWrapping, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture } from 'three/webgpu';
import type { AssetLoader } from '../app/types';
import type { PbrMaps } from './materials/tsl';

const SITE_BASE: string = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
/** Where the kit's manifest lives: under the site's base path, so a build hosted in a sub-folder finds it. */
export const DEFAULT_ASSET_BASE = `${SITE_BASE.replace(/\/?$/, '/')}assets/dressing/`;

/** PBR sets by role → manifest id and fallback tile size (metres per repeat). */
export const DRESSING_SETS = {
  rockA: { id: 'marble_cliff_03', tile: 5.75, aoh: true },
  rockB: { id: 'cliff_side', tile: 1.83, aoh: false },
  drystone: { id: 'broken_wall', tile: 3.0, aoh: true },
  retaining: { id: 'castle_wall_slates', tile: 2.5, aoh: true },
  ashlar: { id: 'large_sandstone_blocks_01', tile: 3.0, aoh: true },
  concrete: { id: 'dirty_concrete', tile: 3.0, aoh: false },
  gravel: { id: 'gravel_floor_02', tile: 2.0, aoh: true },
  scree: { id: 'rocky_trail', tile: 2.0, aoh: true },
  litter: { id: 'dry_decay_leaves', tile: 2.0, aoh: true },
  /** the scanned branches' own unwrap (no tiling) */
  branches: { id: 'dry_branches_medium_01', tile: 1, aoh: false },
} as const;
export type DressingSetName = keyof typeof DRESSING_SETS;
export const FOLIAGE_ATLAS_ID = 'atlas/foliage';
export const FOLIAGE_NORMAL_ID = 'atlas/foliage_nor';

/** A texture group: one of the PBR sets, or the foliage atlas (with its normal twin). */
export type DressingTextureGroup = DressingSetName | 'foliage';

/** Only the groups that were asked for are present. */
export type DressingTextures = Partial<Record<DressingSetName, PbrMaps>> & { foliage?: Texture; foliageNormal?: Texture };

export interface DressingTextureSet {
  readonly textures: DressingTextures;
  /** bytes of the files loaded so far (0 when a shared loader did the loading) */
  readonly loadedBytes: number;
  /**
   * Swaps the large variants in place, one every `pauseMs` (so no frame uploads more than one),
   * and resolves when done (no-op with a shared loader, which streams by itself).
   */
  streamLarge(pauseMs?: number): Promise<void>;
  dispose(): void;
}

/** The texture ids of the given groups (all of them by default), with their colour spaces. */
export function dressingTextureIds(groups?: Iterable<DressingTextureGroup>): { id: string; colorSpace: 'srgb' | 'linear' }[] {
  const want = groups ? new Set(groups) : null;
  const out: { id: string; colorSpace: 'srgb' | 'linear' }[] = [];
  for (const [name, set] of Object.entries(DRESSING_SETS) as [DressingSetName, (typeof DRESSING_SETS)[DressingSetName]][]) {
    if (want && !want.has(name)) continue;
    out.push({ id: `${set.id}/diff`, colorSpace: 'srgb' }, { id: `${set.id}/nor`, colorSpace: 'linear' });
    if (set.aoh) out.push({ id: `${set.id}/aoh`, colorSpace: 'linear' });
  }
  if (!want || want.has('foliage')) out.push({ id: FOLIAGE_ATLAS_ID, colorSpace: 'srgb' }, { id: FOLIAGE_NORMAL_ID, colorSpace: 'linear' });
  return out;
}

interface ManifestVariant { url: string; bytes: number }
interface ManifestEntry { small: ManifestVariant; large?: ManifestVariant }
interface DressingManifest { textures: Record<string, ManifestEntry>; tiles?: Record<string, number> }

const BITMAP_OPTIONS: ImageBitmapOptions = { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
/** Atlases and unwraps do not tile. */
const CLAMPED = new Set<string>([FOLIAGE_ATLAS_ID, FOLIAGE_NORMAL_ID]);

function configure(tex: Texture, id: string, colorSpace: 'srgb' | 'linear'): Texture {
  tex.name = `dressing/${id}`;
  tex.flipY = false;
  const clamped = CLAMPED.has(id);
  tex.wrapS = tex.wrapT = clamped ? ClampToEdgeWrapping : RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.anisotropy = clamped ? 4 : 8;
  tex.colorSpace = colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

async function fetchBitmap(url: string): Promise<{ bitmap: ImageBitmap; bytes: number }> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`dressing: GET ${url} → ${res.status}`);
      const blob = await res.blob();
      return { bitmap: await createImageBitmap(blob, BITMAP_OPTIONS), bytes: blob.size };
    } catch (err) {
      last = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 250 * attempt * attempt));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function assemble(get: (id: string) => Texture, has: (id: string) => boolean, tiles: Record<string, number> | undefined): DressingTextures {
  const out: DressingTextures = {};
  for (const [name, set] of Object.entries(DRESSING_SETS) as [DressingSetName, (typeof DRESSING_SETS)[DressingSetName]][]) {
    if (!has(`${set.id}/diff`)) continue;
    out[name] = {
      diff: get(`${set.id}/diff`),
      nor: get(`${set.id}/nor`),
      ...(set.aoh ? { aoh: get(`${set.id}/aoh`) } : {}),
      tile: tiles?.[set.id] ?? set.tile,
    };
  }
  if (has(FOLIAGE_ATLAS_ID)) out.foliage = get(FOLIAGE_ATLAS_ID);
  if (has(FOLIAGE_NORMAL_ID)) out.foliageNormal = get(FOLIAGE_NORMAL_ID);
  return out;
}

const closeImage = (image: unknown): void => {
  const b = image as { close?: () => void } | null | undefined;
  if (b && typeof b.close === 'function') b.close();
};

/**
 * Loads the kit's textures: every group, or only `groups` (the kit asks for just the ones the
 * plan's elements use, which keeps a rail-and-signs road well under a megabyte of first load).
 * `assets` is a loader made on the kit's own manifest (`${base}manifest.json`).
 */
export async function loadDressingTextures(opts: { assets?: Pick<AssetLoader, 'texture'>; base?: string; groups?: Iterable<DressingTextureGroup> } = {}): Promise<DressingTextureSet> {
  const ids = dressingTextureIds(opts.groups);
  const map = new Map<string, Texture>();
  const get = (id: string): Texture => {
    const t = map.get(id);
    if (!t) throw new Error(`dressing: texture "${id}" was not loaded`);
    return t;
  };

  if (opts.assets) {
    const loader = opts.assets;
    await Promise.all(ids.map(async ({ id, colorSpace }) => {
      let tex: Texture;
      try {
        tex = await loader.texture(id, { colorSpace });
      } catch (err) {
        throw new Error(`dressing: the shared loader has no texture "${id}" — make it on the kit's manifest (${DEFAULT_ASSET_BASE}manifest.json). ${String(err)}`);
      }
      if (CLAMPED.has(id)) { tex.wrapS = tex.wrapT = ClampToEdgeWrapping; tex.needsUpdate = true; }
      map.set(id, tex);
    }));
    return { textures: assemble(get, (id) => map.has(id), undefined), loadedBytes: 0, streamLarge: () => Promise.resolve(), dispose: () => undefined };
  }
  if (ids.length === 0) return { textures: {}, loadedBytes: 0, streamLarge: () => Promise.resolve(), dispose: () => undefined };

  const base = (opts.base ?? DEFAULT_ASSET_BASE).replace(/\/?$/, '/');
  const res = await fetch(`${base}manifest.json`);
  if (!res.ok) throw new Error(`dressing: GET ${base}manifest.json → ${res.status}`);
  const manifest = (await res.json()) as DressingManifest;
  let loadedBytes = 0;
  await Promise.all(ids.map(async ({ id, colorSpace }) => {
    const entry = manifest.textures[id];
    if (!entry) throw new Error(`dressing: manifest has no texture "${id}"`);
    const { bitmap, bytes } = await fetchBitmap(base + entry.small.url);
    loadedBytes += bytes;
    map.set(id, configure(new Texture(bitmap), id, colorSpace));
  }));

  let streaming: Promise<void> | null = null;
  let disposed = false;
  return {
    textures: assemble(get, (id) => map.has(id), manifest.tiles),
    get loadedBytes() { return loadedBytes; },
    streamLarge(pauseMs = 120): Promise<void> {
      streaming ??= (async () => {
        for (const { id } of ids) {
          const entry = manifest.textures[id];
          if (!entry?.large || disposed) continue;
          try {
            const { bitmap, bytes } = await fetchBitmap(base + entry.large.url);
            if (disposed) { bitmap.close(); return; }
            loadedBytes += bytes;
            const tex = get(id);
            const old: unknown = tex.image;
            // sizes differ, so the GPU copy is recreated on next use
            tex.dispose();
            tex.image = bitmap;
            tex.needsUpdate = true;
            closeImage(old);
            // one upload, then a breath: a frame never has to take two
            if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
          } catch (err) {
            console.warn(`dressing: streaming ${id} failed`, err);
          }
        }
      })();
      return streaming;
    },
    dispose(): void {
      disposed = true;
      for (const t of map.values()) {
        t.dispose();
        closeImage(t.image);
      }
      map.clear();
    },
  };
}
