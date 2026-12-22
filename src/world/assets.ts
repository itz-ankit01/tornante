/**
 * AssetLoader (review decision R3): loads the small (first-load) variant of each asset with byte
 * progress, and once `startStreaming()` is called swaps the large variants into the same Texture
 * objects in place, so materials never need to be rebuilt.
 *
 * Textures are decoded off the main thread with createImageBitmap (pre-flipped, not
 * premultiplied, no colour conversion) and uploaded with flipY = false, which is correct on both
 * WebGPU and WebGL2. Resizing a texture's image on WebGPU needs a new GPU texture, so the swap
 * disposes the GPU copy first; the renderer recreates it and rebinds on the next use.
 */
import {
  DataTexture,
  EquirectangularReflectionMapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
  type Object3D,
} from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import type { AssetLoader } from '../app/types';
import { type AssetManifest, type ManifestEntry, isAssetManifest, manifestFirstLoadBytes, resolveAssetUrl } from './asset-manifest';

type ProgressCb = (loadedBytes: number, totalBytes: number) => void;
type TextureOpts = { colorSpace?: 'srgb' | 'linear'; repeat?: number };

/** The loader returned by `createAssetLoader`: the shared contract plus inspection helpers. */
export interface WorldAssetLoader extends AssetLoader {
  /** resolves once the manifest is loaded */
  manifest(): Promise<AssetManifest>;
  /** resolves when every large variant requested so far has been swapped in */
  streamingDone(): Promise<void>;
  /** bytes received so far (first load + streaming) */
  readonly receivedBytes: number;
}

const BITMAP_OPTIONS: ImageBitmapOptions = { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
const GLTF_BITMAP_OPTIONS: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
const MAX_ATTEMPTS = 3;

export function createAssetLoader(manifestUrl: string): WorldAssetLoader {
  return new ManifestAssetLoader(manifestUrl);
}

class ManifestAssetLoader implements WorldAssetLoader {
  private manifestPromise: Promise<AssetManifest> | null = null;
  private readonly progressCbs: ProgressCb[] = [];
  private firstLoadTotal = 0;
  private firstLoadReceived = 0;
  private received = 0;
  private streaming = false;
  private readonly textures = new Map<string, Promise<Texture>>();
  /** every Texture object handed out per id (clones share the image), for in-place upgrades */
  private readonly handed = new Map<string, Set<Texture>>();
  private readonly hdrs = new Map<string, Promise<DataTexture>>();
  private readonly gltfs = new Map<string, Promise<{ scene: Object3D }>>();
  private readonly upgrades: Promise<void>[] = [];
  private readonly upgraded = new Set<string>();

  constructor(private readonly manifestUrl: string) {}

  get receivedBytes(): number {
    return this.received;
  }

  manifest(): Promise<AssetManifest> {
    this.manifestPromise ??= fetchWithRetry(this.manifestUrl).then(async (res) => {
      const json: unknown = await res.json();
      if (!isAssetManifest(json)) throw new Error(`AssetLoader: ${this.manifestUrl} is not a valid asset manifest`);
      this.firstLoadTotal = manifestFirstLoadBytes(json);
      this.emit();
      return json;
    });
    return this.manifestPromise;
  }

  onProgress(cb: ProgressCb): void {
    this.progressCbs.push(cb);
    if (this.firstLoadTotal > 0) cb(this.firstLoadReceived, this.firstLoadTotal);
  }

  texture(id: string, opts: TextureOpts = {}): Promise<Texture> {
    let base = this.textures.get(id);
    if (!base) {
      base = this.loadTexture(id, opts.colorSpace);
      this.textures.set(id, base);
    }
    return base.then((tex) => {
      // a distinct Texture (sharing the image source) per repeat value or colour space, so callers
      // never change each other's sampling
      const cs = opts.colorSpace === undefined ? tex.colorSpace : opts.colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace;
      let out = tex;
      if ((opts.repeat !== undefined && opts.repeat !== 1) || cs !== tex.colorSpace) {
        out = tex.clone();
        if (opts.repeat !== undefined) out.repeat.set(opts.repeat, opts.repeat);
        out.colorSpace = cs;
        out.needsUpdate = true;
      }
      this.track(id, out);
      if (this.streaming) this.queueTextureUpgrade(id);
      return out;
    });
  }

  hdr(id: string): Promise<DataTexture> {
    let p = this.hdrs.get(id);
    if (!p) {
      p = this.manifest().then(async (m) => {
        const entry = requireEntry(m.hdr, id, 'hdr');
        const buf = await this.fetchBytes(resolveAssetUrl(this.manifestUrl, entry.small.url), entry.firstLoad);
        const tex = parseHdr(buf);
        if (this.streaming) this.queueHdrUpgrade(id, tex);
        return tex;
      });
      this.hdrs.set(id, p);
    }
    return p;
  }

  gltf(id: string): Promise<{ scene: Object3D }> {
    let p = this.gltfs.get(id);
    if (!p) {
      p = this.manifest().then(async (m) => {
        const entry = requireEntry(m.gltf, id, 'gltf');
        const url = resolveAssetUrl(this.manifestUrl, entry.small.url);
        const gltf = await withRetry(() => new GLTFLoader().loadAsync(url));
        this.addReceived(entry.small.bytes, entry.firstLoad);
        if (this.streaming) this.queueGltfUpgrade(id, gltf.scene);
        return { scene: gltf.scene };
      });
      this.gltfs.set(id, p);
    }
    return p;
  }

  startStreaming(): void {
    if (this.streaming) return;
    this.streaming = true;
    for (const id of this.textures.keys()) this.queueTextureUpgrade(id);
    for (const [id, p] of this.hdrs) void p.then((tex) => this.queueHdrUpgrade(id, tex)).catch(() => undefined);
    for (const [id, p] of this.gltfs) void p.then((g) => this.queueGltfUpgrade(id, g.scene)).catch(() => undefined);
  }

  async streamingDone(): Promise<void> {
    // upgrades can be queued while waiting
    for (let n = -1; n !== this.upgrades.length;) {
      n = this.upgrades.length;
      await Promise.allSettled(this.upgrades);
    }
  }

  // ------------------------------------------------------------------ internals

  private track(id: string, tex: Texture): void {
    let set = this.handed.get(id);
    if (!set) this.handed.set(id, (set = new Set()));
    set.add(tex);
  }

  private async loadTexture(id: string, colorSpace?: 'srgb' | 'linear'): Promise<Texture> {
    const m = await this.manifest();
    const entry = requireEntry(m.textures, id, 'texture');
    const url = resolveAssetUrl(this.manifestUrl, entry.small.url);
    const bitmap = await this.fetchBitmap(url, entry.firstLoad, BITMAP_OPTIONS);
    const tex = new Texture(bitmap);
    tex.name = id;
    tex.flipY = false;
    tex.wrapS = tex.wrapT = RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.magFilter = LinearFilter;
    tex.anisotropy = 8;
    const cs = colorSpace ?? entry.colorSpace ?? 'linear';
    tex.colorSpace = cs === 'srgb' ? SRGBColorSpace : NoColorSpace;
    tex.needsUpdate = true;
    this.track(id, tex);
    return tex;
  }

  private queueTextureUpgrade(id: string): void {
    const key = `tex:${id}`;
    if (this.upgraded.has(key)) return;
    this.upgraded.add(key);
    this.upgrades.push((async () => {
      const m = await this.manifest();
      const entry = m.textures[id];
      if (!entry?.large) return;
      const bitmap = await this.fetchBitmap(resolveAssetUrl(this.manifestUrl, entry.large.url), false, BITMAP_OPTIONS);
      await this.textures.get(id);
      for (const tex of this.handed.get(id) ?? []) swapImage(tex, bitmap);
    })().catch((err: unknown) => console.warn(`AssetLoader: streaming ${id} failed`, err)));
  }

  private queueHdrUpgrade(id: string, tex: DataTexture): void {
    const key = `hdr:${id}`;
    if (this.upgraded.has(key)) return;
    this.upgraded.add(key);
    this.upgrades.push((async () => {
      const m = await this.manifest();
      const entry = m.hdr[id];
      if (!entry?.large) return;
      const big = parseHdr(await this.fetchBytes(resolveAssetUrl(this.manifestUrl, entry.large.url), false));
      tex.dispose();
      tex.image = big.image;
      tex.needsUpdate = true;
    })().catch((err: unknown) => console.warn(`AssetLoader: streaming ${id} failed`, err)));
  }

  private queueGltfUpgrade(id: string, scene: Object3D): void {
    const key = `gltf:${id}`;
    if (this.upgraded.has(key)) return;
    this.upgraded.add(key);
    this.upgrades.push((async () => {
      const m = await this.manifest();
      const images = m.gltf[id]?.large?.images;
      if (!images) return;
      const byName = new Map<string, Texture[]>();
      scene.traverse((o) => {
        const mats = (o as { material?: unknown }).material;
        for (const mat of Array.isArray(mats) ? mats : mats ? [mats] : []) {
          for (const value of Object.values(mat as Record<string, unknown>)) {
            if (value instanceof Texture && value.name && images[value.name]) {
              const list = byName.get(value.name) ?? [];
              if (!list.includes(value)) list.push(value);
              byName.set(value.name, list);
            }
          }
        }
      });
      await Promise.all([...byName].map(async ([name, list]) => {
        const bitmap = await this.fetchBitmap(resolveAssetUrl(this.manifestUrl, images[name]!), false, GLTF_BITMAP_OPTIONS);
        for (const tex of list) swapImage(tex, bitmap);
      }));
    })().catch((err: unknown) => console.warn(`AssetLoader: streaming ${id} failed`, err)));
  }

  private async fetchBitmap(url: string, firstLoad: boolean, options: ImageBitmapOptions): Promise<ImageBitmap> {
    const bytes = await this.fetchBytes(url, firstLoad);
    return createImageBitmap(new Blob([bytes]), options);
  }

  /** Fetches with byte-level progress and retries. */
  private fetchBytes(url: string, firstLoad: boolean): Promise<ArrayBuffer> {
    return withRetry(async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`AssetLoader: GET ${url} → ${res.status}`);
      if (!res.body) {
        const buf = await res.arrayBuffer();
        this.addReceived(buf.byteLength, firstLoad);
        return buf;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let got = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.byteLength;
          this.addReceived(value.byteLength, firstLoad);
        }
      } catch (err) {
        this.addReceived(-got, firstLoad); // the retry counts again
        throw err;
      }
      const out = new Uint8Array(got);
      let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.byteLength; }
      return out.buffer;
    });
  }

  private addReceived(bytes: number, firstLoad: boolean): void {
    this.received += bytes;
    if (firstLoad) {
      this.firstLoadReceived += bytes;
      this.emit();
    }
  }

  private emit(): void {
    const total = Math.max(this.firstLoadTotal, this.firstLoadReceived);
    for (const cb of this.progressCbs) cb(Math.min(this.firstLoadReceived, total), total);
  }
}

function requireEntry(table: Record<string, ManifestEntry>, id: string, kind: string): ManifestEntry {
  const e = table[id];
  if (!e) throw new Error(`AssetLoader: unknown ${kind} "${id}"`);
  return e;
}

function parseHdr(buf: ArrayBuffer): DataTexture {
  const loader = new HDRLoader();
  const data = loader.parse(buf);
  const tex = new DataTexture(data.data, data.width, data.height, undefined, data.type);
  tex.mapping = EquirectangularReflectionMapping;
  tex.flipY = true;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = 'srgb-linear';
  tex.needsUpdate = true;
  return tex;
}

/** Replaces a texture's image in place (sizes may differ, so the GPU copy is recreated). */
function swapImage(tex: Texture, image: ImageBitmap): void {
  tex.dispose();
  tex.image = image;
  tex.needsUpdate = true;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 250 * attempt * attempt));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function fetchWithRetry(url: string): Promise<Response> {
  return withRetry(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`AssetLoader: GET ${url} → ${res.status}`);
    return res;
  });
}
