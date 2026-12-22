/**
 * Asset access for the flora library. Textures go through the game's AssetLoader when one is given
 * (byte progress, the first-load budget and streaming of the large variants come with it) and are
 * fetched directly otherwise. Meshes are always fetched here: they are meshopt-compressed GLBs.
 */
import { LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, type Object3D } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { AssetLoader } from '../app/types';
import type { TextureRef } from './catalog';

export interface FloraAssets {
  texture(ref: TextureRef, colorSpace: 'srgb' | 'linear'): Promise<Texture>;
  model(mesh: { id: string; url: string }): Promise<Object3D>;
  /** frees the textures this object loaded itself (not the shared loader's) */
  dispose(): void;
}

const BITMAP: ImageBitmapOptions = { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

async function loadDirect(url: string, colorSpace: 'srgb' | 'linear', name: string): Promise<Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`flora: GET ${url} → ${res.status}`);
  const bitmap = await createImageBitmap(await res.blob(), BITMAP);
  const tex = new Texture(bitmap);
  tex.name = name;
  tex.flipY = false;
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.colorSpace = colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * `assetsUrl` is the folder that catalogue urls are relative to (public/assets/). With
 * `preferLarge` the streamed variants are loaded directly (viewers and captures).
 */
export function createFloraAssets(assetsUrl: string, shared: AssetLoader | undefined, preferLarge: boolean): FloraAssets {
  const textures = new Map<string, Promise<Texture>>();
  const models = new Map<string, Promise<Object3D>>();
  const own: Texture[] = [];
  return {
    texture(ref: TextureRef, colorSpace: 'srgb' | 'linear'): Promise<Texture> {
      const key = `${ref.id}|${colorSpace}`;
      let p = textures.get(key);
      if (!p) {
        const direct = (): Promise<Texture> => loadDirect(assetsUrl + (preferLarge && ref.large ? ref.large : ref.small), colorSpace, ref.id).then((t) => { own.push(t); return t; });
        p = shared && !preferLarge ? shared.texture(ref.id, { colorSpace }).catch(direct) : direct();
        textures.set(key, p);
      }
      return p;
    },
    model(mesh: { id: string; url: string }): Promise<Object3D> {
      let p = models.get(mesh.id);
      if (!p) {
        // meshopt-compressed GLBs: loaded here, because the decoder has to be given to the loader
        p = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(assetsUrl + mesh.url).then((g) => g.scene as unknown as Object3D);
        models.set(mesh.id, p);
      }
      return p;
    },
    dispose(): void {
      for (const t of own) t.dispose();
      own.length = 0;
      textures.clear();
      models.clear();
    },
  };
}
