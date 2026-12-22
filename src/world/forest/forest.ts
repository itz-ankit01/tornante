/**
 * The beech forest: seeded procedural variants drawn as InstancedMesh per (level, variant), with
 * per-tree levels of detail chosen on the CPU from a spatial grid (frustum-culled per 32 m cell,
 * with a margin so off-screen trees still cast shadows into view), screen-door cross-fades
 * between levels (the per-instance equivalent of `LOD.transition` + `lodDither()`), and
 * instanced impostor cards baked with three's ImpostorAtlas on the first render.
 *
 * Why not one THREE.LOD per chunk: ~400 chunks × levels × variants is ~5,000 scene objects that
 * every render pass (prepass, shadow cascades, main) would traverse. Per-tree selection keeps the
 * forest at 4 variants × 3 levels = 12 draw calls, with no chunk-sized popping.
 */
import {
  BufferAttribute, BufferGeometry, DataTexture, Frustum, Group, InstancedBufferAttribute, InstancedBufferGeometry,
  InterleavedBuffer, InterleavedBufferAttribute, LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh, RGBAFormat, SRGBColorSpace,
  Sphere, UnsignedByteType, Vector3, type Camera, type PerspectiveCamera, type Texture,
} from 'three/webgpu';
import { ImpostorAtlas } from 'three/addons/utils/ImpostorAtlas.js';
import type { QualityTierName, SceneData, Vec3 } from '../../app/types';
import type { CatmullRomRoadPath } from '../road-path';
import type { TerrainModel } from '../terrain-model';
import { beechVariantParams, generateBeech, triangleCount, type BeechVariant, type TreeArrays } from './beech';
import { createImpostorMaterial, createTreeMaterials, ForestUniforms, type ForestLook, type ImpostorBindings } from './forest-materials';
import type { SprayAtlas } from './leaf-spray';
import { placeForest, type TreeInstances } from './placement';
import { bucketOrder } from './lod';

export interface ForestTier {
  /** canopy variants */
  variants: number;
  /** understory (young beech) variants */
  understory: number;
  /** understory trees per hectare */
  understoryDensity: number;
  /** distance where LOD0 has fully faded to LOD1 */
  lod0: number;
  /** distance where LOD1 has fully faded to impostors */
  lod1: number;
  /** impostors fade out by this distance */
  max: number;
  /** cross-fade band, metres */
  band: number;
  density: number;
  sprayAtlas: number;
  impostorTile: number;
}

export const FOREST_TIERS: Readonly<Record<QualityTierName, ForestTier>> = {
  low: { variants: 3, understory: 1, understoryDensity: 90, lod0: 26, lod1: 80, max: 300, band: 8, density: 0.7, sprayAtlas: 512, impostorTile: 128 },
  medium: { variants: 4, understory: 2, understoryDensity: 130, lod0: 34, lod1: 100, max: 340, band: 9, density: 0.85, sprayAtlas: 1024, impostorTile: 192 },
  high: { variants: 4, understory: 2, understoryDensity: 160, lod0: 42, lod1: 125, max: 400, band: 10, density: 1, sprayAtlas: 1024, impostorTile: 256 },
  ultra: { variants: 5, understory: 3, understoryDensity: 200, lod0: 60, lod1: 170, max: 520, band: 12, density: 1, sprayAtlas: 2048, impostorTile: 256 },
};

const CELL = 32;
const IMPOSTOR_AZIMUTHS = 8;
/** cells within this distance are kept even when outside the view frustum (shadow casters) */
const ALWAYS_KEEP = 26;
/** camera travel (m) between near-tree re-selections; the shader fades per frame in between */
const SELECT_STEP = 3;
/** distance margin (m) so the selection stays valid for SELECT_STEP of travel */
const SELECT_MARGIN = 6;
const FRUSTUM_MARGIN = 18;

export interface ForestStats {
  trees: number;
  variants: number;
  drawn: { lod0: number; lod1: number; impostor: number };
  trianglesPerVariant: { lod0: number[]; lod1: number[] };
  /** triangles submitted by the forest in the last update (main pass) */
  triangles: number;
  impostorsBaked: boolean;
  /** re-bucketing runs and their last CPU cost */
  updates: number;
  updateMs: number;
  bakeMs: number;
}

/**
 * One draw per (level, variant): a Mesh over an InstancedBufferGeometry with two per-instance
 * vec4 attributes, `instPos` (x, y, z, scale) and `instData` (tint, phase, fade, yaw). Plain
 * (non-interleaved) attributes, so partial uploads honour the update ranges — an InstancedMesh's
 * matrix is split into four interleaved views and re-uploaded whole by three r188.
 */
interface LevelMeshes {
  meshes: Mesh[];
  geometries: InstancedBufferGeometry[];
  pos: InstancedBufferAttribute[];
  data: InstancedBufferAttribute[];
  capacity: number[];
}

export interface ForestInputs {
  road: CatmullRomRoadPath;
  terrain: TerrainModel;
  scene: SceneData;
  tier: QualityTierName;
  bark: { diff: Texture; nao: Texture };
  spray: SprayAtlas;
}

export class Forest {
  readonly group = new Group();
  readonly uniforms = new ForestUniforms();
  readonly trees: TreeInstances;
  readonly variants: BeechVariant[];
  readonly tier: ForestTier;
  readonly stats: ForestStats;

  private readonly levels: [LevelMeshes, LevelMeshes, LevelMeshes];
  private readonly cutoff: Float32Array;
  private readonly cells: Map<number, Uint32Array>;
  private readonly cellsX: number;
  private readonly cellsZ: number;
  private readonly cellCenterY: Float32Array;
  private readonly atlases: ImpostorAtlas[] = [];
  private readonly bindings: ImpostorBindings[] = [];
  private baked = false;
  private impostorCount = 0;
  private camera: PerspectiveCamera | null = null;
  private readonly frustum = new Frustum();
  private readonly projView = new Matrix4();
  private readonly sphere = new Sphere();
  private lastPos = new Vector3(Infinity, 0, 0);
  private lastCamVersion = '';
  private readonly counts: number[][] = [[], [], []];
  private selection = { index: new Uint32Array(4096), dist: new Float32Array(4096) };

  private growSelection(): void {
    const n = this.selection.index.length * 2;
    const index = new Uint32Array(n), dist = new Float32Array(n);
    index.set(this.selection.index); dist.set(this.selection.dist);
    this.selection = { index, dist };
  }

  constructor(private readonly input: ForestInputs) {
    this.tier = FOREST_TIERS[input.tier];
    this.group.name = 'world/forest';
    this.uniforms.lod0.value = this.tier.lod0;
    this.uniforms.lod1.value = this.tier.lod1;
    this.uniforms.band.value = this.tier.band;
    const { scene, terrain, road } = input;
    const look: ForestLook = { canopyColors: scene.forest.canopyColors, trunkColor: scene.forest.trunkColor, sprayMean: input.spray.meanColor.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))) as [number, number, number] };

    // ---- variants
    const grid = input.spray.grid;
    this.variants = [
      ...Array.from({ length: this.tier.variants }, (_, i) => generateBeech(beechVariantParams(i, scene.forest.seed, grid))),
      ...Array.from({ length: this.tier.understory }, (_, i) => generateBeech(beechVariantParams(i, scene.forest.seed, grid, true))),
    ];

    // ---- placement
    this.trees = placeForest(road, terrain, scene.forest, { variants: this.tier.variants, understoryVariants: this.tier.understory, understoryDensity: this.tier.understoryDensity, densityScale: this.tier.density });
    this.cutoff = new Float32Array(this.trees.count);
    for (let i = 0; i < this.trees.count; i++) this.cutoff[i] = this.tier.max * (0.55 + 0.45 * Math.sqrt(this.trees.tint[i]!));

    // ---- spatial grid
    const b = terrain.bounds;
    this.cellsX = Math.ceil((b.maxX - b.minX) / CELL);
    this.cellsZ = Math.ceil((b.maxZ - b.minZ) / CELL);
    const lists = new Map<number, number[]>();
    for (let i = 0; i < this.trees.count; i++) {
      const cx = Math.min(this.cellsX - 1, Math.max(0, Math.floor((this.trees.x[i]! - b.minX) / CELL)));
      const cz = Math.min(this.cellsZ - 1, Math.max(0, Math.floor((this.trees.z[i]! - b.minZ) / CELL)));
      const key = cz * this.cellsX + cx;
      const l = lists.get(key);
      if (l) l.push(i); else lists.set(key, [i]);
    }
    this.cells = new Map([...lists].map(([k, v]) => [k, Uint32Array.from(v)]));
    this.cellCenterY = new Float32Array(this.cellsX * this.cellsZ);
    for (const [k, list] of this.cells) {
      let y = 0;
      for (const i of list) y += this.trees.y[i]!;
      this.cellCenterY[k] = y / list.length;
    }

    // ---- textures
    const sprayTex = sprayTexture(input.spray);

    // ---- meshes per level and variant
    const perVariant = new Array<number>(this.variants.length).fill(0);
    for (let i = 0; i < this.trees.count; i++) perVariant[this.trees.variant[i]!]!++;
    const area = (r: number): number => Math.PI * r * r;
    const densityPerM2 = (scene.forest.density * this.tier.density) / 10000;
    const densityPerM2U = (this.tier.understoryDensity * this.tier.density) / 10000;
    const cap = (r: number, v: number): number => {
      const understory = v >= this.tier.variants;
      const per = understory ? (area(r) * densityPerM2U * 2.2) / Math.max(1, this.tier.understory) : (area(r) * densityPerM2 * 2.2) / this.tier.variants;
      return Math.min(perVariant[v]!, Math.ceil(per) + 256);
    };

    const instanced = (base: BufferGeometry, capacity: number): { geometry: InstancedBufferGeometry; pos: InstancedBufferAttribute; data: InstancedBufferAttribute } => {
      const geometry = new InstancedBufferGeometry();
      for (const [name, attr] of Object.entries(base.attributes)) geometry.setAttribute(name, attr);
      geometry.setIndex(base.index);
      for (const g of base.groups) geometry.addGroup(g.start, g.count, g.materialIndex);
      const pos = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      const data = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      geometry.setAttribute('instPos', pos);
      geometry.setAttribute('instData', data);
      geometry.instanceCount = 0;
      geometry.boundingSphere = new Sphere(new Vector3(), 1e5);
      return { geometry, pos, data };
    };
    const mkLevel = (lod: 0 | 1): LevelMeshes => {
      const out: LevelMeshes = { meshes: [], geometries: [], pos: [], data: [], capacity: [] };
      this.variants.forEach((variant, v) => {
        const capacity = Math.max(16, cap(lod === 0 ? this.tier.lod0 + 4 : this.tier.lod1 + 8, v));
        const { geometry, pos, data } = instanced(treeGeometry(lod === 0 ? variant.lod0 : variant.lod1), capacity);
        const mats = createTreeMaterials({ barkDiff: input.bark.diff, barkNao: input.bark.nao, spray: sprayTex }, look, this.uniforms, { instanced: true, level: lod, height: variant.height, instancePos: pos, instanceData: data });
        const mesh = new Mesh(geometry, [mats.bark, mats.leaf]);
        mesh.name = `forest/lod${lod}-v${v}`;
        // near levels first: their foliage occludes the far levels' fragments early
        mesh.renderOrder = lod;
        mesh.frustumCulled = false;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.visible = false;
        mesh.onBeforeRender = (_r, _s, camera): void => this.captureCamera(camera);
        out.meshes.push(mesh); out.geometries.push(geometry); out.pos.push(pos); out.data.push(data); out.capacity.push(capacity);
        this.group.add(mesh);
      });
      return out;
    };
    const lod0 = mkLevel(0);
    const lod1 = mkLevel(1);

    // ---- impostors: atlases baked from LOD0 with a non-instanced, windless material
    const placeholder = placeholderTexture();
    const impostors: LevelMeshes = { meshes: [], geometries: [], pos: [], data: [], capacity: [] };
    // one pair of bake materials for every variant: each distinct material is another pipeline
    // to compile at the first render (seconds on WebGL2)
    const bakeMats = createTreeMaterials({ barkDiff: input.bark.diff, barkNao: input.bark.nao, spray: sprayTex }, look, this.uniforms, { instanced: false, height: 30 });
    this.variants.forEach((variant, v) => {
      const bakeObject = new Group();
      bakeObject.add(new Mesh(treeGeometry(variant.lod0), [bakeMats.bark, bakeMats.leaf]));
      const atlas = new ImpostorAtlas(bakeObject);
      atlas.azimuths = IMPOSTOR_AZIMUTHS;
      atlas.elevations = 1;
      atlas.tileWidth = this.tier.impostorTile;
      atlas.samples = 4;
      this.atlases.push(atlas);

      const capacity = Math.max(16, perVariant[v]!);
      const { geometry, pos, data } = instanced(impostorGeometry(variant), capacity);
      const { material, bindings } = createImpostorMaterial(placeholder, IMPOSTOR_AZIMUTHS, this.uniforms, pos, data);
      this.bindings.push(bindings);
      const mesh = new Mesh(geometry, material);
      mesh.name = `forest/impostor-v${v}`;
      mesh.renderOrder = 2;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.visible = false;
      mesh.onBeforeRender = (renderer, _s, camera): void => {
        this.captureCamera(camera);
        if (!this.baked) this.bake(renderer as unknown as Parameters<ImpostorAtlas['bake']>[0]);
      };
      impostors.meshes.push(mesh); impostors.geometries.push(geometry); impostors.pos.push(pos); impostors.data.push(data); impostors.capacity.push(capacity);
      this.group.add(mesh);
    });
    this.levels = [lod0, lod1, impostors];

    // impostors are static: every tree, written once; the vertex shader hides the near ones and
    // fades the far ones, so the large far-tree buffers are never re-uploaded
    const impCounts = new Array<number>(this.variants.length).fill(0);
    for (let i = 0; i < this.trees.count; i++) {
      const v = this.trees.variant[i]!;
      const n = impCounts[v]!;
      if (n >= impostors.capacity[v]!) continue;
      impCounts[v] = n + 1;
      writeInstance(impostors, v, n, this.trees, i, this.cutoff[i]!);
    }
    impostors.meshes.forEach((mesh, v) => {
      impostors.geometries[v]!.instanceCount = impCounts[v]!;
      mesh.visible = impCounts[v]! > 0;
      impostors.pos[v]!.needsUpdate = true;
      impostors.data[v]!.needsUpdate = true;
    });
    this.impostorCount = impCounts.reduce((a, c) => a + c, 0);

    this.stats = {
      trees: this.trees.count,
      variants: this.variants.length,
      drawn: { lod0: 0, lod1: 0, impostor: 0 },
      trianglesPerVariant: { lod0: this.variants.map((v) => triangleCount(v.lod0)), lod1: this.variants.map((v) => triangleCount(v.lod1)) },
      triangles: 0,
      impostorsBaked: false,
      updates: 0,
      updateMs: 0,
      bakeMs: 0,
    };
  }

  /** Bakes every variant's impostor atlas (called from the first impostor draw). */
  private bake(renderer: Parameters<ImpostorAtlas['bake']>[0]): void {
    this.baked = true;
    const t0 = performance.now();
    // WebGL2 compiles each bake/fill program slowly (seconds for every variant): bake one canopy
    // and one understory atlas there, without MSAA, and share them across variants
    const webgpu = (renderer as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true;
    const canopy = this.tier.variants;
    const representative = (v: number): number => (webgpu ? v : v < canopy ? 0 : canopy);
    this.atlases.forEach((atlas, v) => {
      const src = this.atlases[representative(v)]!;
      if (src === atlas) {
        if (!webgpu) atlas.samples = 0;
        atlas.bake(renderer);
      }
      const bound = src;
      const tex = bound.textures;
      const bind = this.bindings[v]!;
      if (!tex?.['albedo'] || !tex['normal']) return;
      bind.albedo.value = tex['albedo'];
      bind.normal.value = tex['normal'];
      bind.center.value.copy(bound.center);
      bind.halfWidth.value = bound.halfWidth;
      bind.halfHeight.value = bound.halfHeights[0] ?? bound.halfWidth * 2;
    });
    this.stats.impostorsBaked = true;
    this.stats.bakeMs = Math.round(performance.now() - t0);
  }

  private captureCamera(camera: Camera): void {
    if ((camera as PerspectiveCamera).isPerspectiveCamera) this.camera = camera as PerspectiveCamera;
  }

  /** Re-buckets trees by distance (and the last rendered camera's frustum). Cheap when static. */
  update(cameraPosition: Vec3, force = false): void {
    // every pass (main, prepass, shadow maps) fades LODs from the view camera (integration fix)
    this.uniforms.viewPosition.value.set(cameraPosition.x, cameraPosition.y, cameraPosition.z);
    const cam = this.camera;
    let camKey = '';
    if (cam) {
      // coarse view direction (~1.5°) and fov: a camera cut or a turn re-selects the near trees
      const e = cam.matrixWorld.elements;
      camKey = `${Math.round(e[8]! * 40)},${Math.round(e[9]! * 40)},${Math.round(e[10]! * 40)},${Math.round(cam.fov)}`;
    }
    const moved = Math.hypot(cameraPosition.x - this.lastPos.x, cameraPosition.y - this.lastPos.y, cameraPosition.z - this.lastPos.z);
    if (!force && moved < SELECT_STEP && camKey === this.lastCamVersion) return;
    this.lastPos.set(cameraPosition.x, cameraPosition.y, cameraPosition.z);
    this.lastCamVersion = camKey;
    const tStart = performance.now();
    this.stats.updates++;

    let useFrustum = false;
    if (cam) {
      cam.updateMatrixWorld();
      this.projView.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.projView, cam.coordinateSystem);
      useFrustum = true;
    }

    // Near levels only: which trees may need LOD0 / LOD1 within the next SELECT_STEP metres.
    // The exact cross-fade state is computed per frame in the vertex shader from the distance.
    const t = this.tier;
    const { trees } = this;
    const b = this.input.terrain.bounds;
    const counts = this.counts;
    for (let l = 0; l < 2; l++) counts[l] = new Array<number>(this.variants.length).fill(0);
    const reach = t.lod1 + SELECT_MARGIN;
    const c0 = Math.max(0, Math.floor((cameraPosition.x - reach - b.minX) / CELL)), c1 = Math.min(this.cellsX - 1, Math.floor((cameraPosition.x + reach - b.minX) / CELL));
    const r0 = Math.max(0, Math.floor((cameraPosition.z - reach - b.minZ) / CELL)), r1 = Math.min(this.cellsZ - 1, Math.floor((cameraPosition.z + reach - b.minZ) / CELL));
    const cellRadius = Math.SQRT2 * CELL * 0.5;

    const write = (level: number, v: number, i: number): void => {
      const L = this.levels[level]!;
      const cnt = counts[level]!;
      const n = cnt[v]!;
      if (n >= L.capacity[v]!) return;
      cnt[v] = n + 1;
      writeInstance(L, v, n, trees, i, this.cutoff[i]!);
    };

    // collect (tree, distance) pairs, then write instances front to back (distance buckets) so
    // near foliage occludes far fragments before they are shaded
    let ns = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const key = cz * this.cellsX + cx;
        const list = this.cells.get(key);
        if (!list) continue;
        const ccx = b.minX + (cx + 0.5) * CELL, ccz = b.minZ + (cz + 0.5) * CELL;
        const dc = Math.hypot(ccx - cameraPosition.x, ccz - cameraPosition.z);
        if (dc - cellRadius > reach) continue;
        if (useFrustum && dc > ALWAYS_KEEP + cellRadius) {
          this.sphere.center.set(ccx, this.cellCenterY[key]! + 14, ccz);
          this.sphere.radius = cellRadius + 16 + FRUSTUM_MARGIN;
          if (!this.frustum.intersectsSphere(this.sphere)) continue;
        }
        for (let j = 0; j < list.length; j++) {
          const i = list[j]!;
          const d = lodDistance(trees, i, cameraPosition);
          if (d >= reach) continue;
          if (ns >= this.selection.index.length) this.growSelection();
          this.selection.index[ns] = i;
          this.selection.dist[ns] = d;
          ns++;
        }
      }
    }
    const order = bucketOrder(this.selection.dist, ns, reach, 48);
    const near0 = t.lod0 + SELECT_MARGIN, far1 = t.lod0 - t.band - SELECT_MARGIN;
    for (let k = 0; k < ns; k++) {
      const j = order[k]!;
      const i = this.selection.index[j]!;
      const d = this.selection.dist[j]!;
      const v = trees.variant[i]!;
      if (d < near0) write(0, v, i);
      if (d > far1) write(1, v, i);
    }

    let tris = 0;
    const drawn = [0, 0, 0];
    for (let l = 0; l < 2; l++) {
      const L = this.levels[l]!;
      L.meshes.forEach((mesh, v) => {
        const n = counts[l]![v]!;
        L.geometries[v]!.instanceCount = n;
        mesh.visible = n > 0;
        drawn[l]! += n;
        if (n > 0) {
          for (const attr of [L.pos[v]!, L.data[v]!]) {
            attr.clearUpdateRanges();
            attr.addUpdateRange(0, n * 4);
            attr.needsUpdate = true;
          }
        }
        tris += n * (l === 0 ? this.stats.trianglesPerVariant.lod0[v]! : this.stats.trianglesPerVariant.lod1[v]!);
      });
    }
    drawn[2] = this.impostorCount;
    tris += this.impostorCount * 4;
    this.stats.drawn = { lod0: drawn[0]!, lod1: drawn[1]!, impostor: drawn[2]! };
    this.stats.triangles = tris;
    this.stats.updateMs = performance.now() - tStart;
  }

  /** Points the translucency at the scene's sun light (direction toward the sun, radiance). */
  setSun(direction: Vector3, radiance: { r: number; g: number; b: number }): void {
    this.uniforms.sunDirection.value.copy(direction).normalize();
    this.uniforms.sunRadiance.value.setRGB(radiance.r, radiance.g, radiance.b);
  }
}

/** The LOD distance metric shared with the shaders: vertical offsets count half (tall trees). */
function lodDistance(trees: TreeInstances, i: number, c: Vec3): number {
  const dx = trees.x[i]! - c.x, dy = trees.y[i]! + 12 - c.y, dz = trees.z[i]! - c.z;
  return Math.sqrt(dx * dx + dy * dy * 0.25 + dz * dz);
}

/** instPos = (x, y, z, scale), instData = (tint, wind phase, impostor cut-off distance, yaw). */
function writeInstance(L: LevelMeshes, v: number, n: number, trees: TreeInstances, i: number, cutoff: number): void {
  const o4 = n * 4;
  const pos = L.pos[v]!.array as Float32Array;
  pos[o4] = trees.x[i]!; pos[o4 + 1] = trees.y[i]!; pos[o4 + 2] = trees.z[i]!; pos[o4 + 3] = trees.scale[i]!;
  const data = L.data[v]!.array as Float32Array;
  data[o4] = trees.tint[i]!;
  data[o4 + 1] = (trees.x[i]! * 0.013 + trees.z[i]! * 0.007) % 1;
  data[o4 + 2] = cutoff;
  data[o4 + 3] = trees.yaw[i]!;
}

function treeGeometry(a: TreeArrays): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(a.positions, 3));
  g.setAttribute('normal', new BufferAttribute(a.normals, 3));
  g.setAttribute('uv', new BufferAttribute(a.uvs, 2));
  // treeA/treeB interleaved in one vertex buffer
  const n = a.treeA.length / 4;
  const inter = new Float32Array(n * 8);
  for (let i = 0; i < n; i++) {
    inter.set(a.treeA.subarray(i * 4, i * 4 + 4), i * 8);
    inter.set(a.treeB.subarray(i * 4, i * 4 + 4), i * 8 + 4);
  }
  const ib = new InterleavedBuffer(inter, 8);
  g.setAttribute('treeA', new InterleavedBufferAttribute(ib, 4, 0));
  g.setAttribute('treeB', new InterleavedBufferAttribute(ib, 4, 4));
  g.setIndex(new BufferAttribute(a.indices, 1));
  g.addGroup(0, a.barkIndexCount, 0);
  g.addGroup(a.barkIndexCount, a.indices.length - a.barkIndexCount, 1);
  g.computeBoundingSphere();
  return g;
}

/**
 * Impostor card for a variant: the crown quad plus a narrow trunk strip below the crown, in card
 * space (uv 0..1 over the baked view), which halves the transparent area a full card would shade.
 */
function impostorGeometry(variant: BeechVariant): BufferGeometry {
  const pos = variant.lod0.positions;
  let minY = Infinity, maxY = -Infinity, radius = 0;
  for (let i = 0; i < pos.length; i += 3) {
    minY = Math.min(minY, pos[i + 1]!); maxY = Math.max(maxY, pos[i + 1]!);
  }
  const cy = (minY + maxY) / 2;
  for (let i = 0; i < pos.length; i += 3) radius = Math.max(radius, Math.hypot(pos[i]!, pos[i + 2]!));
  const hh = ((maxY - minY) / 2) * 1.02, hw = radius * 1.02;
  const crownStart = variant.params.crownBase * variant.height * 0.92;
  const split = Math.min(0.9, Math.max(0.05, (crownStart - (cy - hh)) / (2 * hh)));
  const tw = Math.min(0.5, (1.6 + variant.height * 0.03) / (2 * hw));
  const quads: [number, number, number, number][] = [[0, 1, split, 1], [0.5 - tw, 0.5 + tw, 0, split + 0.01]];
  const uvs: number[] = [];
  for (const [x0, x1, y0, y1] of quads) uvs.push(x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1);
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(uvs.length / 2 * 3), 3));
  g.setAttribute('uv', new BufferAttribute(Float32Array.from(uvs), 2));
  g.boundingSphere = new Sphere(new Vector3(), 1e5);
  return g;
}

function placeholderTexture(): DataTexture {
  const t = new DataTexture(new Uint8Array([128, 128, 128, 0]), 1, 1, RGBAFormat, UnsignedByteType);
  t.colorSpace = SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** The composed spray atlas as a DataTexture with its coverage-preserving mip chain. */
export function sprayTexture(atlas: SprayAtlas): DataTexture {
  const { image, mips } = atlas;
  const tex = new DataTexture(image.data, image.width, image.height, RGBAFormat, UnsignedByteType);
  tex.mipmaps = mips.map((m) => ({ data: m.data, width: m.width, height: m.height })) as unknown as DataTexture['mipmaps'];
  tex.generateMipmaps = false;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.colorSpace = SRGBColorSpace;
  tex.flipY = false;
  tex.anisotropy = 4;
  tex.name = 'forest/spray-atlas';
  tex.needsUpdate = true;
  return tex;
}
