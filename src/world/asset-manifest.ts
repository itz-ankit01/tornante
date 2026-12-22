/**
 * The asset manifest written by scripts/assets/fetch-assets.mjs (public/assets/manifest.json):
 * small (first-load) and large (streamed) variants of every texture, HDRI and glTF, with byte
 * counts. Pure: shared by the browser loader and the Node unit tests.
 */

export interface ManifestVariant {
  /** relative to the manifest's directory */
  url: string;
  bytes: number;
  width?: number;
  height?: number;
  /** the file did not exist when the manifest was written; `bytes` is the owner lane's budget */
  estimated?: boolean;
  /** glTF only: image name → large texture url, swapped in place when streaming */
  images?: Record<string, string>;
}

export interface ManifestEntry {
  firstLoad: boolean;
  colorSpace?: 'srgb' | 'linear';
  owner?: string;
  small: ManifestVariant;
  large?: ManifestVariant;
}

export interface AssetManifest {
  version: 1;
  generated: string;
  budget: {
    firstLoadMaxBytes: number;
    /** JS/WASM estimates (bytes, compressed) that load before driving but are not in the manifest */
    external: Record<string, number>;
    firstLoadTotalWithExternal?: number;
  };
  textures: Record<string, ManifestEntry>;
  hdr: Record<string, ManifestEntry>;
  gltf: Record<string, ManifestEntry>;
  firstLoadBytes: number;
  streamedBytes: number;
}

export type AssetKind = 'textures' | 'hdr' | 'gltf';

export function isAssetManifest(value: unknown): value is AssetManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Partial<AssetManifest>;
  const entries = (r: unknown): boolean =>
    typeof r === 'object' && r !== null && Object.values(r).every((e: unknown) => {
      const x = e as Partial<ManifestEntry>;
      return typeof x?.firstLoad === 'boolean' && typeof x.small?.url === 'string' && typeof x.small.bytes === 'number' && x.small.bytes >= 0;
    });
  return m.version === 1 && typeof m.budget?.firstLoadMaxBytes === 'number' && entries(m.textures) && entries(m.hdr) && entries(m.gltf);
}

/** Bytes of every first-load (small) variant in the manifest. */
export function manifestFirstLoadBytes(m: AssetManifest): number {
  let total = 0;
  for (const kind of ['textures', 'hdr', 'gltf'] as const) {
    for (const e of Object.values(m[kind])) if (e.firstLoad) total += e.small.bytes;
  }
  return total;
}

/** First-load bytes including the JS/WASM estimates: what R3 caps at 25 MB. */
export function firstLoadTotal(m: AssetManifest): number {
  return manifestFirstLoadBytes(m) + Object.values(m.budget.external).reduce((a, b) => a + b, 0);
}

/** Bytes downloaded by `startStreaming()` (large variants). */
export function manifestStreamedBytes(m: AssetManifest): number {
  let total = 0;
  for (const kind of ['textures', 'hdr', 'gltf'] as const) {
    for (const e of Object.values(m[kind])) if (e.large) total += e.large.bytes;
  }
  return total;
}

/** Resolves a manifest-relative url against the manifest's own url. */
export function resolveAssetUrl(manifestUrl: string, relative: string): string {
  const base = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
  if (/^([a-z]+:)?\/\//i.test(relative) || relative.startsWith('/')) return relative;
  return base + relative;
}
