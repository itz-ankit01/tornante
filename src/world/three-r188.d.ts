/**
 * Typings for three r188 additions that @types/three 0.187 does not describe yet (world lane
 * only). Kept minimal: just the members the world uses.
 */
declare module 'three/addons/utils/ImpostorAtlas.js' {
  import type { Object3D, Sphere, Texture, Vector2, Vector3 } from 'three/webgpu';

  /** three r188 `ImpostorAtlas` (experimental): views of an object baked into atlases. */
  export class ImpostorAtlas {
    constructor(object: Object3D);
    readonly isImpostorAtlas: true;
    object: Object3D;
    azimuths: number;
    elevations: number;
    maxElevation: number;
    tileWidth: number;
    samples: number;
    needsUpdate: boolean;
    alphaTest: number;
    readonly textures: Record<string, Texture> | null;
    readonly center: Vector3;
    readonly halfWidth: number;
    readonly halfHeights: number[];
    readonly tileSize: Vector2;
    readonly boundingSphere: Sphere;
    /** renders the views; the renderer must be initialised */
    bake(renderer: unknown): this;
    dispose(): void;
  }
}
