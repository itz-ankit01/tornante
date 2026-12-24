/**
 * createFlora(): the species library and its instanced renderer.
 *
 * Draw model. Each species has up to three levels: a near mesh, a middle mesh and an impostor
 * card. Every level of every species is ONE instanced draw per material slot, whatever the number
 * of chunks, so draw calls depend on the species in view and never on how the world is chunked.
 *
 *  - Trees, shrubs, rocks, cliffs and logs: each update picks, per instance, which of the near
 *    and middle lists it belongs to from its distance to the camera (with a margin, nearest
 *    first). The exact state, including the dithered cross-fade, is computed per instance in the
 *    vertex stage, so nothing pops and nothing depends on when the lists were rebuilt.
 *  - Impostors: every placement of a species is written once when chunks change; the vertex stage
 *    hides the ones a mesh level is drawing and the ones beyond the far distance.
 *  - Plants, flowers and grass: crossed cards with baked side views, copied in a chunk at a time
 *    when the chunk is near and in view, fading out by distance in the shader. Plants and flowers
 *    close to the camera are drawn as their full meshes instead (grass is cards only).
 *
 * Shadows: trees and cliffs cast through a very light stand-in mesh per species (one draw, a few
 * hundred triangles) that is real only in the shadow maps (`castShadowPositionNode`) and collapses
 * to nothing in every other pass. The visible meshes, impostors, shrubs, grass and flowers never
 * cast. Stand-ins are listed up to the tier's shadow distance, including close ones behind the
 * camera.
 */
import {
  BufferGeometry, ClampToEdgeWrapping, DataTexture, InstancedBufferAttribute, InstancedBufferGeometry, LinearFilter, LinearMipmapLinearFilter, Matrix4,
  Mesh, Group, RGBAFormat, RepeatWrapping, Sphere, UnsignedByteType, Vector3, Frustum,
  type Material, type PerspectiveCamera, type Texture,
} from 'three/webgpu';
import type { QualityTierName } from '../app/types';
import { isFloraIndex, toSpecies, type FloraIndex, type SpeciesRecord } from './catalog';
import { InstanceList, packBatch, packChunk, selectBatch, sphereInFrustum, type PackedBatch, type PackedChunk } from './chunks';
import { FloraColliders } from './colliders';
import { cardGeometry, levelParts, type LevelPart } from './geometry';
import { createFloraAssets, type FloraAssets } from './assets';
import { FloraUniforms, createFoliageMaterial, createImpostorMaterial, createShadowMaterial, createSolidMaterial, floraPalette, leafRepeat, setFloraPalette, setTemporalDither, speciesUniforms, type FloraMaterialHandle, type SpeciesUniforms } from './materials';
import { FAR_RULES, FIELD_RULES, FieldGround, FieldUniforms, fieldGrid, fieldMesh, fieldSource, moveGrid, type FieldGrid, type FieldRule } from './cover-field';
import { QUALITY_TIERS } from '../config/quality';
import { createNoiseImage } from './noise';
import { FLORA_TIERS, KIND_POLICY, lodRanges, type FloraTier, type LodRanges } from './tiers';
import type { Flora, FloraAtlas, FloraBatch, FloraContext, FloraGround, FloraGroundStats, FloraSpecies, FloraStats } from './types';

/** the evening's grasses against their own green: straw, tawny and olive, so a meadow is not one colour */
const AUTUMN_GRASS: Readonly<Record<string, Vector3>> = {
  'grass-low': new Vector3(1.25, 0.95, 0.6), 'grass-tuft-a': new Vector3(1.7, 1.08, 0.62), 'grass-tuft-b': new Vector3(1.05, 0.9, 0.62),
};

/** by day: three grasses, three greens (fresh, seed-head straw, deep), or a meadow is one flat lime */
const GREEN_GRASS: Readonly<Record<string, Vector3>> = {
  'grass-low': new Vector3(0.72, 0.68, 0.6), 'grass-tuft-a': new Vector3(1.12, 0.8, 0.6), 'grass-tuft-b': new Vector3(0.6, 0.66, 0.62),
};

/** Extra distance (m) the per-instance lists are valid for, so a fast camera never outruns them. */
const SELECT_MARGIN = 6;
/**
 * For this many updates every mesh stays in the scene even with no instances, so the renderer
 * compiles all flora pipelines up front instead of hitching when a species first comes into view.
 */
const WARM_UPDATES = 6;
/** Camera travel (m) after which the impostor streams are put back in nearest-first order. */
const IMPOSTOR_RESORT = 12;
/** Batches behind the camera still feed the middle (shadow-casting) list within this distance. */
const SHADOW_KEEP = 45;

interface LevelDraw {
  meshes: Mesh[];
  geometries: InstancedBufferGeometry[];
  a: InstancedBufferAttribute;
  b: InstancedBufferAttribute;
  capacity: number;
  count: number;
  readonly triangles: number;
  readonly parts: readonly { geometry: BufferGeometry; material: Material; castShadow: boolean; renderOrder: number; name: string; slot?: number }[];
}

/** One grid of the ground-cover field: a species' cards, or its full meshes close to the camera. */
interface FieldLevel {
  readonly grid: FieldGrid;
  readonly spacing: number;
  readonly meshes: Mesh[];
  readonly geometries: InstancedBufferGeometry[];
  readonly materials: Material[];
  triangles: number;
}

interface SpeciesDraw {
  readonly record: SpeciesRecord;
  readonly index: number;
  readonly uniforms: SpeciesUniforms;
  ranges: LodRanges;
  readonly scattered: boolean;
  /** null for ground cover that is cards at every distance */
  readonly near: LevelDraw | null;
  /** the middle mesh; for ground cover, its crossed cards */
  readonly mid: LevelDraw | null;
  readonly impostor: LevelDraw | null;
  /** the stand-in that exists only in the shadow maps */
  readonly shadow: LevelDraw | null;
  readonly nearList: InstanceList;
  readonly midList: InstanceList;
  readonly shadowList: InstanceList;
  /** bounding radius about the mid height at scale 1 */
  readonly cullRadius: number;
  readonly details: FloraMaterialHandle[];
  /** the loaded colour maps of its material slots (the ground-cover field builds its own materials on them) */
  readonly maps: readonly { color: Texture }[];
  /** the impostor's colour atlas, when it has one */
  readonly impostorColor: Texture | null;
  /** number of placements in all chunks */
  placed: number;
}

function instancedGeometry(base: BufferGeometry, a: InstancedBufferAttribute, b: InstancedBufferAttribute): InstancedBufferGeometry {
  const g = new InstancedBufferGeometry();
  for (const [name, attr] of Object.entries(base.attributes)) g.setAttribute(name, attr);
  g.setIndex(base.index);
  g.setAttribute('instA', a);
  g.setAttribute('instB', b);
  g.instanceCount = 0;
  g.boundingSphere = new Sphere(new Vector3(), 1e6);
  return g;
}

function makeLevel(group: Group, parts: LevelDraw['parts'], capacity: number, triangles: number, receiveShadow = true): LevelDraw {
  const level: LevelDraw = { meshes: [], geometries: [], a: new InstancedBufferAttribute(new Float32Array(4), 4), b: new InstancedBufferAttribute(new Float32Array(4), 4), capacity: 0, count: 0, triangles, parts };
  for (const part of parts) {
    const mesh = new Mesh(part.geometry, part.material);
    mesh.name = part.name;
    mesh.frustumCulled = false;
    mesh.castShadow = part.castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.renderOrder = part.renderOrder;
    // visible with no instances at first, so every pipeline is compiled behind the loading screen
    mesh.visible = true;
    mesh.matrixAutoUpdate = false;
    level.meshes.push(mesh);
    group.add(mesh);
  }
  setCapacity(level, capacity);
  return level;
}

/** (Re)allocates a level's instance streams. Contents are rewritten by the caller. */
function setCapacity(level: LevelDraw, capacity: number): void {
  for (const g of level.geometries) g.dispose();
  level.a = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  level.b = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  level.capacity = capacity;
  level.geometries = level.parts.map((p, i) => {
    const g = instancedGeometry(p.geometry, level.a, level.b);
    level.meshes[i]!.geometry = g;
    return g;
  });
}

function commit(level: LevelDraw, count: number, keepVisible: boolean): void {
  level.count = count;
  for (let i = 0; i < level.meshes.length; i++) {
    level.geometries[i]!.instanceCount = count;
    level.meshes[i]!.visible = count > 0 || keepVisible;
  }
  if (count === 0) return;
  for (const attr of [level.a, level.b]) {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, count * 4);
    attr.needsUpdate = true;
  }
}

function noiseTexture(): DataTexture {
  const img = createNoiseImage(128);
  const tex = new DataTexture(img.data, img.size, img.size, RGBAFormat, UnsignedByteType);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = true;
  tex.name = 'flora/noise';
  tex.needsUpdate = true;
  return tex;
}

function flatDetail(): DataTexture {
  const tex = new DataTexture(new Uint8Array([128, 128, 215, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.name = 'flora/flat-detail';
  tex.needsUpdate = true;
  return tex;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

class FloraRenderer implements Flora {
  readonly species: readonly FloraSpecies[];
  private readonly group = new Group();
  private readonly uniforms = new FloraUniforms();
  private readonly draws: SpeciesDraw[] = [];
  private readonly byId = new Map<string, SpeciesDraw>();
  private readonly chunks = new Map<string, PackedChunk>();
  private readonly colliders: FloraColliders | null;
  private readonly tier: FloraTier;
  private detailScale = 1;
  private impostorsDirty = false;
  private readonly frustum = new Frustum();
  private readonly projView = new Matrix4();
  private readonly planes = new Float32Array(24);
  private readonly camPos = new Vector3();
  private readonly impostorOrder: { batch: PackedBatch; d: number }[] = [];
  private readonly impostorCam = new Vector3(Infinity, 0, 0);
  private lastStats: FloraStats;
  private disposed = false;
  private updates = 0;
  private lastShadowCasters = 0;
  private field: { ground: FieldGround; levels: FieldLevel[]; stats: FloraGroundStats } | null = null;

  constructor(private readonly ctx: FloraContext, tierName: QualityTierName, loaded: readonly LoadedSpecies[], private readonly shared: { noise: DataTexture; flat: DataTexture; card: BufferGeometry; assets: FloraAssets }) {
    this.tier = FLORA_TIERS[tierName];
    this.group.name = 'flora';
    this.uniforms.wetness.value = Math.min(1, Math.max(0, ctx.wetness ?? 0.5));
    this.colliders = ctx.physics ? new FloraColliders(ctx.physics) : null;
    loaded.forEach((l, index) => this.draws.push(this.buildSpecies(l, index)));
    for (const d of this.draws) this.byId.set(d.record.id, d);
    this.species = this.draws.map((d) => toSpecies(d.record));
    ctx.scene.add(this.group);
    this.lastStats = { species: this.draws.length, chunks: 0, instances: 0, drawn: { near: 0, mid: 0, impostor: 0 }, triangles: 0, drawCalls: 0 };
  }

  private rangesOf(record: SpeciesRecord): LodRanges {
    const t = this.tier, s = this.detailScale;
    const scaled: FloraTier = s === 1 ? t : { ...t, near: t.near * s, mid: t.mid * s, far: t.far * s, plant: t.plant * Math.sqrt(s) };
    return lodRanges({ kind: record.kind, height: record.height, hasImpostor: record.impostor !== undefined, cardsOnly: record.cardsOnly === true }, scaled);
  }

  private buildSpecies(l: LoadedSpecies, index: number): SpeciesDraw {
    const record = l.record;
    const policy = KIND_POLICY[record.kind];
    const ranges = this.rangesOf(record);
    const su = speciesUniforms(record, ranges);
    const details: FloraMaterialHandle[] = [];
    const partsFor = (level: 0 | 1, src: readonly LevelPart[]): LevelDraw['parts'] => src.map((p) => {
      const slot = record.slots[p.slot]!;
      const maps = l.slots[p.slot]!;
      // bark and rock relief on the middle level too (round 4): trunks 10 to 30 m away read smooth
      // without it, and that is the band the chase camera sees most of
      const detail = (level === 0 || !slot.cutout) && this.tier.detailMaps && slot.nr ? this.shared.flat : null;
      const inputs = { uniforms: this.uniforms, species: su, kind: record.kind, level, scattered: policy.scattered, color: maps.color, nr: detail, roughness: slot.roughness, noise: this.shared.noise };
      const handle = slot.cutout ? createFoliageMaterial(inputs) : createSolidMaterial(inputs);
      if (detail && maps.nr) {
        details.push(handle);
        void maps.nr.then((tex) => { if (!this.disposed) handle.setDetail(tex); }).catch(() => undefined);
      }
      return {
        slot: p.slot,
        geometry: p.geometry, material: handle.material, name: `flora/${record.id}/${level === 0 ? 'near' : 'mid'}/${slot.name}`,
        // the mesh levels never cast: the shadow stand-in does
        castShadow: false,
        // nearest and cheapest first, so what is drawn early hides what comes later before it is
        // shaded: near wood and rock, near foliage, ground-cover cards, middle meshes (impostors last)
        renderOrder: level === 0 ? (slot.cutout ? 1 : 0) : policy.scattered ? 2 : slot.cutout ? 4 : 3,
      };
    });
    const tris = (parts: readonly LevelPart[]): number => parts.reduce((a, p) => a + p.triangles, 0);
    const near = record.cardsOnly ? null : makeLevel(this.group, partsFor(0, l.near), 128, tris(l.near));
    const midShadows = policy.scattered ? this.tier.coverShadows : this.tier.midShadows || record.kind === 'rock' || record.kind === 'cliff' || record.kind === 'log';
    const mid = l.mid.length === 0 ? null : makeLevel(this.group, partsFor(1, l.mid), policy.scattered ? 2048 : 512, tris(l.mid), midShadows);
    let impostor: LevelDraw | null = null;
    if (record.impostor && l.impostor) {
      const material = createImpostorMaterial({ uniforms: this.uniforms, species: su, record, color: l.impostor.color, normal: l.impostor.normal });
      impostor = makeLevel(this.group, [{ geometry: this.shared.card, material, name: `flora/${record.id}/impostor`, castShadow: false, renderOrder: 5 }], 256, 2);
      for (const m of impostor.meshes) m.receiveShadow = false;
    }
    // shadow stand-in: the prepared single-slot level, or the middle level for solid species
    let shadow: LevelDraw | null = null;
    if (policy.castsShadow && this.tier.shadow > 0) {
      const src = l.shadow.length > 0 ? l.shadow : l.mid;
      const parts = src.map((p) => {
        const slot = record.slots[p.slot]!;
        const material = createShadowMaterial({ uniforms: this.uniforms, species: su, kind: record.kind, color: slot.cutout ? l.slots[p.slot]!.color : null });
        return { geometry: p.geometry, material, name: `flora/${record.id}/shadow/${slot.name}`, castShadow: true, renderOrder: 6 };
      });
      if (parts.length > 0) {
        shadow = makeLevel(this.group, parts, 256, tris(src));
        for (const m of shadow.meshes) m.receiveShadow = false;
      }
    }
    const cullRadius = Math.hypot(record.radius, record.height * 0.5);
    return {
      record, index, uniforms: su, ranges, scattered: policy.scattered, near, mid, impostor, shadow,
      nearList: new InstanceList(64), midList: new InstanceList(256), shadowList: new InstanceList(64), cullRadius, details, maps: l.slots, impostorColor: l.impostor?.color ?? null, placed: 0,
    };
  }

  // ------------------------------------------------------------------------------ contract

  addChunk(id: string, batches: readonly FloraBatch[], options?: { readonly solid?: boolean }): void {
    if (this.chunks.has(id)) this.removeChunk(id);
    const packed: PackedBatch[] = [];
    for (const batch of batches) {
      const draw = this.byId.get(batch.species);
      if (!draw) {
        console.warn(`flora: unknown species "${batch.species}" in chunk ${id}`);
        continue;
      }
      const keep = draw.scattered ? this.tier.plantDensity : 1;
      const p = packBatch(batch, draw.index, { radius: draw.record.radius, height: draw.record.height, keep });
      if (!p) continue;
      packed.push(p);
      draw.placed += p.count;
    }
    const chunk = packChunk(id, packed);
    this.chunks.set(id, chunk);
    this.impostorsDirty = true;
    if (options?.solid !== false) this.colliders?.add(id, packed, this.draws.map((d) => d.record));
  }

  removeChunk(id: string): void {
    const chunk = this.chunks.get(id);
    if (!chunk) return;
    for (const b of chunk.batches) this.draws[b.species]!.placed -= b.count;
    this.chunks.delete(id);
    this.impostorsDirty = true;
    this.colliders?.remove(id);
  }

  setWind(strength: number, directionRad: number): void {
    this.uniforms.windStrength.value = Math.min(1, Math.max(0, strength));
    // direction about +Y, 0 = +Z (the same convention as a placement's yaw)
    this.uniforms.windDir.value.set(Math.sin(directionRad), Math.cos(directionRad));
  }

  setWetness(wetness: number): void {
    this.uniforms.wetness.value = Math.min(1, Math.max(0, wetness));
  }

  setDetailScale(scale: number): void {
    const s = Math.min(2, Math.max(0.3, scale));
    if (s === this.detailScale) return;
    this.detailScale = s;
    for (const d of this.draws) {
      d.ranges = this.rangesOf(d.record);
      d.uniforms.setRanges(d.ranges, d.scattered ? 0 : d.record.height * 0.5);
    }
  }

  /**
   * Viewer aid (dev/flora): draws every instance at one level (0 near, 1 middle, 2 impostor), or
   * restores the tier's ranges with null. Not part of the contract.
   */
  debugForceLevel(level: 0 | 1 | 2 | null): void {
    for (const d of this.draws) {
      const r = this.rangesOf(d.record);
      const far = 1e6, eps = 1e-3;
      if (level === null) d.ranges = r;
      else if (d.scattered) d.ranges = level === 0 && d.near ? { ...r, nearEnd: far, nearBand: eps, midEnd: far * 2, midBand: eps } : { ...r, nearEnd: eps, nearBand: eps / 2, midEnd: far, midBand: eps };
      else if (level === 0) d.ranges = { ...r, nearEnd: far, nearBand: eps, midEnd: far * 2, midBand: eps, farEnd: r.farEnd > 0 ? far * 3 : 0, farBand: eps };
      else if (level === 1 || r.farEnd <= 0) d.ranges = { ...r, nearEnd: eps, nearBand: eps / 2, midEnd: far, midBand: eps, farEnd: r.farEnd > 0 ? far * 2 : 0, farBand: eps };
      else d.ranges = { ...r, nearEnd: eps, nearBand: eps / 2, midEnd: eps * 2, midBand: eps / 2, farEnd: far, farBand: eps };
      d.uniforms.setRanges(d.ranges, d.scattered ? 0 : d.record.height * 0.5);
    }
  }

  setGround(ground: FloraGround | null): FloraGroundStats | null {
    this.disposeField();
    if (!ground || this.disposed) return null;
    // `?cover=0` leaves the field out (measurements of its cost, like `?traffic=0`)
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('cover') === '0') return null;
    const fg = new FieldGround(ground);
    const tier = { radius: this.tier.cover, density: this.tier.coverDensity };
    const levels: FieldLevel[] = [];
    let slots = 0, triangles = 0, species = 0;
    for (const d of this.draws) {
      const rule = FIELD_RULES[d.record.id];
      if (!d.scattered || !rule || !d.mid) continue;
      species++;
      const salt = 13 + d.index * 97;
      const fu = new FieldUniforms(rule, salt, tier);
      // the cards never fade out by distance: the field shrinks them into the ground instead. Full
      // meshes only for plants tall enough to show their shape (half a metre and more), and only
      // close by: every cell of a mesh grid runs the whole mesh through the vertex stage, grown or not
      // (measured: the meshes are a third of the field's vertices; ferns and nettles keep theirs,
      // the rest read as well from their cards at this distance)
      const meshes = d.near !== null && !d.record.cardsOnly && d.record.height >= 0.5 && (d.record.tags.includes('fern') || d.record.id === 'nettle');
      const nearEnd = meshes ? Math.min(d.ranges.nearEnd, this.tier.plantNear * 0.7) : 1e-3;
      const ranges = { ...d.ranges, nearEnd, nearBand: nearEnd * 0.25, midEnd: 1e5, midBand: 1 };
      const su = speciesUniforms(d.record, ranges);
      // grass grown wall to wall reads lime against the ground: a deeper, cooler green
      // (autumn: tawny grass, and half the ferns turned to bracken)
      const autumn = floraPalette() === 'autumn';
      if (d.record.kind === 'grass') su.leafTint.value.multiply(autumn ? AUTUMN_GRASS[d.record.id] ?? AUTUMN_GRASS['grass-low']! : GREEN_GRASS[d.record.id] ?? GREEN_GRASS['grass-low']!);
      else if (autumn && (d.record.id === 'fern-b' || d.record.id === 'fern-d')) su.leafTint.value.multiply(new Vector3(1.5, 0.92, 0.5));
      const build = (level: 0 | 1, parts: LevelDraw['parts'], reach: number, renderOrder: number, far?: { rule: FieldRule; uniforms: FieldUniforms }): void => {
        const spacing = far?.rule.spacing ?? rule.spacing;
        const n = Math.ceil((2 * reach) / spacing) + 1;
        const grid = fieldGrid(n);
        const source = fieldSource(fg, far?.uniforms ?? fu, grid, this.uniforms.viewPosition, this.uniforms.viewCone, this.shared.noise);
        const out: FieldLevel = { grid, spacing, meshes: [], geometries: [], materials: [], triangles: 0 };
        for (const part of parts) {
          const slotIndex = part.slot ?? 0;
          const slot = d.record.slots[slotIndex]!;
          const inputs = { uniforms: this.uniforms, species: su, kind: d.record.kind, level, scattered: true, color: d.maps[slotIndex]!.color, nr: null, roughness: slot.roughness, noise: this.shared.noise, source };
          const material = (slot.cutout ? createFoliageMaterial(inputs) : createSolidMaterial(inputs)).material;
          const { mesh, geometry } = fieldMesh(`flora/${d.record.id}/field-${far ? 'far' : level === 0 ? 'near' : 'cards'}/${slot.name}`, part.geometry, material, grid, renderOrder, this.tier.coverShadows);
          this.group.add(mesh);
          out.meshes.push(mesh); out.geometries.push(geometry); out.materials.push(material);
        }
        const tris = (level === 0 ? d.near?.triangles : d.mid?.triangles) ?? 0;
        out.triangles = tris;
        slots += n * n;
        triangles += n * n * tris;
        levels.push(out);
      };
      build(1, d.mid.parts, tier.radius, 2);
      const farRule = FAR_RULES[d.record.id];
      if (farRule && this.tier.coverFar > tier.radius) {
        const far = { rule: farRule, uniforms: new FieldUniforms(farRule, salt + 41, { radius: this.tier.coverFar, density: 1, inner: tier.radius }) };
        build(1, d.mid.parts, this.tier.coverFar, 2, far);
      }
      // (the shaders' distance jitter lets a plant keep its mesh out to 1.25 × nearEnd)
      if (meshes && d.near) build(0, d.near.parts, nearEnd * 1.25 + 0.5, 1);
    }
    const stats: FloraGroundStats = { slots, species, triangles };
    this.field = { ground: fg, levels, stats };
    for (const l of levels) moveGrid(l.grid, l.spacing, this.camPos.x, this.camPos.z);
    return stats;
  }

  /** Diagnostics aid (dev and test builds): shows or hides the ground-cover field without rebuilding it. */
  debugFieldVisible(on: boolean): boolean {
    if (!this.field) return false;
    for (const l of this.field.levels) for (const m of l.meshes) m.visible = on;
    return true;
  }

  impostorAtlas(id: string): FloraAtlas | null {
    const d = this.byId.get(id);
    const imp = d?.record.impostor;
    if (!d || !imp || !d.impostorColor) return null;
    return { color: d.impostorColor, cols: imp.cols, rows: imp.rows, views: imp.views, tileWorld: imp.tileWorld, card: imp.card, centerY: imp.centerY, height: d.record.height };
  }

  private disposeField(): void {
    if (!this.field) return;
    for (const l of this.field.levels) {
      for (const m of l.meshes) this.group.remove(m);
      for (const g of l.geometries) g.dispose();
      for (const m of l.materials) m.dispose();
    }
    this.field.ground.dispose();
    this.field = null;
  }

  update(dt: number, camera: PerspectiveCamera): void {
    if (this.disposed) return;
    const u = this.uniforms;
    u.time.value += Math.max(0, Math.min(dt, 0.1));
    camera.updateMatrixWorld();
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    u.viewPosition.value.copy(this.camPos);
    {
      // what the camera sees across the ground (the cover field skips cells outside it)
      const e = camera.matrixWorld.elements;
      const fx = -e[8]!, fy = -e[9]!, fz = -e[10]!;
      const flat = Math.hypot(fx, fz);
      const halfH = Math.atan(Math.tan(((camera.fov ?? 60) * Math.PI) / 360) * (camera.aspect ?? 1.78));
      const steep = fy < -0.75 || flat < 1e-3;
      u.viewCone.value.set(flat > 1e-3 ? fx / flat : 0, flat > 1e-3 ? fz / flat : 1, steep ? -1 : Math.cos(Math.min(Math.PI, halfH + 0.35)));
    }
    if (this.impostorsDirty || this.camPos.distanceToSquared(this.impostorCam) > IMPOSTOR_RESORT * IMPOSTOR_RESORT) this.rebuildImpostors();
    if (this.field) for (const l of this.field.levels) moveGrid(l.grid, l.spacing, this.camPos.x, this.camPos.z);

    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView, camera.coordinateSystem, (camera as unknown as { reversedDepth?: boolean }).reversedDepth === true);
    for (let i = 0; i < 6; i++) {
      const p = this.frustum.planes[i]!;
      this.planes[i * 4] = p.normal.x; this.planes[i * 4 + 1] = p.normal.y; this.planes[i * 4 + 2] = p.normal.z; this.planes[i * 4 + 3] = p.constant;
    }
    // far plane does not limit flora: the level ranges do
    this.planes[20] = 0; this.planes[21] = 0; this.planes[22] = 0; this.planes[23] = 1;

    const cx = this.camPos.x, cy = this.camPos.y, cz = this.camPos.z;
    for (const d of this.draws) { d.nearList.clear(); d.midList.clear(); d.shadowList.clear(); }
    for (const chunk of this.chunks.values()) {
      for (const batch of chunk.batches) {
        const d = this.draws[batch.species]!;
        const r = d.ranges;
        const dist = Math.hypot(batch.cx - cx, batch.cy - cy, batch.cz - cz) - batch.radius;
        if (d.scattered) {
          // the shader's per-instance jitter lets a plant live up to 1.25 × its range
          if (dist > r.midEnd * 1.25) continue;
          if (!sphereInFrustum(this.planes, batch.cx, batch.cy, batch.cz, batch.radius)) continue;
          // cards for every plant in range and in view; meshes for the ones close to the camera
          selectBatch(batch, cx, cy, cz, {
            nearReach: d.near ? r.nearEnd * 1.25 + SELECT_MARGIN : 0, midStart: 0, midReach: r.midEnd * 1.25, shadowReach: 0, centerY: 0, cullRadius: d.cullRadius,
          }, d.near ? d.nearList : null, d.midList, null, this.planes);
          continue;
        }
        const shadowReach = d.shadow ? r.shadowEnd + SELECT_MARGIN : 0;
        if (dist > Math.max(r.midEnd + SELECT_MARGIN, shadowReach)) continue;
        const inView = sphereInFrustum(this.planes, batch.cx, batch.cy, batch.cz, batch.radius);
        // a tree behind the camera still casts into the view, but only from close by
        const casts = shadowReach > 0 && (inView ? dist < shadowReach : dist < Math.min(shadowReach, SHADOW_KEEP));
        if (!inView && !casts) continue;
        selectBatch(batch, cx, cy, cz, {
          nearReach: inView ? r.nearEnd + SELECT_MARGIN : 0,
          midStart: inView ? Math.max(0, r.nearEnd - r.nearBand - SELECT_MARGIN) : 0,
          midReach: inView && d.mid ? r.midEnd + SELECT_MARGIN : 0,
          shadowReach: casts ? shadowReach : 0,
          centerY: d.record.height * 0.5,
          cullRadius: d.cullRadius,
        }, d.nearList, d.mid ? d.midList : null, casts ? d.shadowList : null, this.planes);
      }
    }

    let triangles = 0, drawCalls = 0, nNear = 0, nMid = 0, nImp = 0, nShadow = 0, instances = 0;
    const warm = this.updates < WARM_UPDATES;
    if (this.updates === WARM_UPDATES) for (const d of this.draws) if (d.impostor) commit(d.impostor, d.impostor.count, false);
    this.updates++;
    for (const d of this.draws) {
      instances += d.placed;
      const near = d.nearList, mid = d.midList;
      if (d.near) {
        if (near.count > d.near.capacity) setCapacity(d.near, Math.ceil(near.count * 1.5) + 32);
        near.writeSorted(d.near.a.array as Float32Array, d.near.b.array as Float32Array, d.ranges.nearEnd * (d.scattered ? 1.25 : 1) + SELECT_MARGIN, 24);
        commit(d.near, near.count, warm);
        nNear += near.count;
        triangles += near.count * d.near.triangles;
        if (near.count > 0) drawCalls += d.near.meshes.length;
      }
      if (d.mid) {
        if (mid.count > d.mid.capacity) setCapacity(d.mid, Math.ceil(mid.count * 1.5) + 64);
        mid.writeSorted(d.mid.a.array as Float32Array, d.mid.b.array as Float32Array, d.scattered ? d.ranges.midEnd * 1.25 : d.ranges.midEnd + SELECT_MARGIN, 32);
        commit(d.mid, mid.count, warm);
        nMid += mid.count;
        triangles += mid.count * d.mid.triangles;
        if (mid.count > 0) drawCalls += d.mid.meshes.length;
      }
      if (d.impostor && d.impostor.count > 0) {
        nImp += d.impostor.count;
        triangles += d.impostor.count * 2;
        drawCalls += 1;
      }
      if (d.shadow) {
        const list = d.shadowList;
        if (list.count > d.shadow.capacity) setCapacity(d.shadow, Math.ceil(list.count * 1.5) + 32);
        (d.shadow.a.array as Float32Array).set(list.a.subarray(0, list.count * 4));
        (d.shadow.b.array as Float32Array).set(list.b.subarray(0, list.count * 4));
        commit(d.shadow, list.count, warm);
        // submitted to the main pass too (collapsed there): count it
        triangles += list.count * d.shadow.triangles;
        if (list.count > 0) drawCalls += d.shadow.meshes.length;
        nShadow += list.count;
      }
    }
    this.lastShadowCasters = nShadow;
    const cover = this.field ? { ...this.field.stats, texels: this.field.ground.source.nx * this.field.ground.source.nz, bytes: this.field.ground.source.heights.byteLength + this.field.ground.source.mask.byteLength } : undefined;
    this.lastStats = { species: this.draws.length, chunks: this.chunks.size, instances, drawn: { near: nNear, mid: nMid, impostor: nImp }, triangles, drawCalls, shadowCasters: this.lastShadowCasters, ...(cover ? { cover } : {}) };
  }

  /**
   * Impostor streams hold every placement of their species within the far distance, a chunk at a
   * time and nearest chunks first, so near crowns hide far ones before those are shaded. The
   * shader hides what the mesh levels draw. Rebuilt when chunks change or the camera has moved on.
   */
  private rebuildImpostors(): void {
    this.impostorsDirty = false;
    this.impostorCam.copy(this.camPos);
    const cx = this.camPos.x, cy = this.camPos.y, cz = this.camPos.z;
    const order = this.impostorOrder;
    order.length = 0;
    for (const chunk of this.chunks.values()) {
      for (const batch of chunk.batches) {
        const d = this.draws[batch.species]!;
        if (!d.impostor) continue;
        const dist = Math.hypot(batch.cx - cx, batch.cy - cy, batch.cz - cz);
        if (dist - batch.radius > d.ranges.farEnd + IMPOSTOR_RESORT) continue;
        order.push({ batch, d: dist });
      }
    }
    order.sort((p, q) => p.d - q.d);
    for (const d of this.draws) if (d.impostor) d.impostor.count = 0;
    for (const { batch } of order) {
      const lvl = this.draws[batch.species]!.impostor!;
      if (lvl.count + batch.count > lvl.capacity) {
        // grow, keeping what is already written
        const a = lvl.a.array as Float32Array, b = lvl.b.array as Float32Array, n = lvl.count;
        setCapacity(lvl, Math.ceil((lvl.count + batch.count) * 1.5) + 64);
        (lvl.a.array as Float32Array).set(a.subarray(0, n * 4));
        (lvl.b.array as Float32Array).set(b.subarray(0, n * 4));
      }
      (lvl.a.array as Float32Array).set(batch.a, lvl.count * 4);
      (lvl.b.array as Float32Array).set(batch.b, lvl.count * 4);
      lvl.count += batch.count;
    }
    for (const d of this.draws) if (d.impostor) commit(d.impostor, d.impostor.count, this.updates < WARM_UPDATES);
  }

  stats(): FloraStats {
    return this.lastStats;
  }

  /** Viewer aid: what each species drew in the last update. Not part of the contract. */
  debugBreakdown(): { id: string; kind: string; near: number; mid: number; impostor: number; shadow: number; triangles: number; shadowTriangles: number }[] {
    return this.draws.map((d) => {
      const near = d.near?.count ?? 0, mid = d.mid?.count ?? 0, impostor = d.impostor?.count ?? 0;
      const shadow = d.shadow?.count ?? 0;
      return { id: d.record.id, kind: d.record.kind, near, mid, impostor, shadow, triangles: near * (d.near?.triangles ?? 0) + mid * (d.mid?.triangles ?? 0) + impostor * 2, shadowTriangles: shadow * (d.shadow?.triangles ?? 0) };
    }).filter((r) => r.triangles > 0);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposeField();
    this.disposed = true;
    this.colliders?.dispose();
    this.ctx.scene.remove(this.group);
    for (const d of this.draws) {
      for (const level of [d.near, d.mid, d.impostor, d.shadow]) {
        if (!level) continue;
        for (const g of level.geometries) g.dispose();
        for (const p of level.parts) { if (p.geometry !== this.shared.card) p.geometry.dispose(); p.material.dispose(); }
      }
    }
    this.shared.card.dispose();
    this.shared.noise.dispose();
    this.shared.flat.dispose();
    this.shared.assets.dispose();
    this.chunks.clear();
  }
}

interface LoadedSpecies {
  readonly record: SpeciesRecord;
  readonly near: LevelPart[];
  readonly mid: LevelPart[];
  readonly shadow: LevelPart[];
  readonly slots: readonly { color: Texture; nr: Promise<Texture> | null }[];
  readonly impostor: { color: Texture; normal: Texture } | null;
}

async function loadSpecies(record: SpeciesRecord, assets: FloraAssets, tier: FloraTier, tick: () => void): Promise<LoadedSpecies> {
  const scenePromise = assets.model(record.mesh);
  const slotPromises = record.slots.map(async (slot) => {
    const color = await assets.texture(slot.color, 'srgb');
    color.anisotropy = tier.anisotropy;
    // atlases whose cards stay inside the image are clamped, so mips never bleed across its edges
    const inside = [record.levels.near, record.levels.mid].every((lvl) => lvl.groups.every((g) => record.slots[g.slot] !== slot || (g.uv[0] > -0.01 && g.uv[1] > -0.01 && g.uv[0] + g.uv[2] < 1.01 && g.uv[1] + g.uv[3] < 1.01)));
    if (slot.cutout && inside) color.wrapS = color.wrapT = leafRepeat(record.id) > 1 ? RepeatWrapping : ClampToEdgeWrapping;
    // detail maps are not part of the first load: they arrive later and are swapped in
    const nr = slot.nr && !slot.cutout && tier.detailMaps ? assets.texture(slot.nr, 'linear').then((t) => { t.anisotropy = tier.anisotropy; return t; }) : null;
    nr?.catch(() => undefined);
    return { color, nr };
  });
  const impostorPromise = record.impostor
    ? Promise.all([assets.texture(record.impostor.color, 'srgb'), assets.texture(record.impostor.normal, 'linear')]).then(([color, normal]) => {
      for (const t of [color, normal]) { t.wrapS = t.wrapT = ClampToEdgeWrapping; t.anisotropy = Math.min(2, tier.anisotropy); }
      return { color, normal };
    })
    : Promise.resolve(null);
  const [scene, slots, impostor] = await Promise.all([scenePromise, Promise.all(slotPromises), impostorPromise]);
  const near = record.cardsOnly ? [] : levelParts(scene, record, 'near');
  const mid = levelParts(scene, record, 'mid');
  if (near.length === 0 && mid.length === 0) throw new Error(`flora: ${record.id} has no geometry`);
  const shadow = record.levels.shadow && tier.shadow > 0 ? levelParts(scene, record, 'shadow') : [];
  tick();
  return { record, near, mid, shadow, slots, impostor };
}

export async function createFlora(ctx: FloraContext): Promise<Flora> {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const assetsUrl = ctx.baseUrl ? ctx.baseUrl.replace(/flora\/$/, '') : `${env?.BASE_URL ?? '/'}assets/`;
  const res = await fetch(`${assetsUrl}flora/index.json`);
  if (!res.ok) throw new Error(`flora: catalogue not found (${res.status})`);
  const json: unknown = await res.json();
  if (!isFloraIndex(json)) throw new Error('flora: index.json is not a flora catalogue');
  const index: FloraIndex = json;
  const wanted = ctx.species ? new Set(ctx.species) : null;
  const records = index.species.filter((s) => !wanted || wanted.has(s.id));
  const tier = FLORA_TIERS[ctx.tier];
  // the dither moves every frame where the temporal anti-aliasing can average it
  setTemporalDither(QUALITY_TIERS[ctx.tier]?.antialias === 'traa');
  setFloraPalette(ctx.palette ?? 'green');
  const assets = createFloraAssets(assetsUrl, ctx.assets, ctx.preferLarge === true);
  let done = 0;
  const tick = (): void => { done++; ctx.onProgress?.(done / Math.max(1, records.length)); };
  const results = await mapLimit(records, 6, (r) => loadSpecies(r, assets, tier, tick).catch((err: unknown) => {
    console.warn(`flora: ${r.id} failed to load`, err);
    tick();
    return null;
  }));
  const loaded = results.filter((x): x is LoadedSpecies => x !== null);
  const flora = new FloraRenderer(ctx, ctx.tier, loaded, { noise: noiseTexture(), flat: flatDetail(), card: cardGeometry(), assets });
  // dev and test-mode builds only: measurements switch the field on and off at a still view
  if ((import.meta.env.DEV || import.meta.env.MODE === 'e2e') && typeof window !== 'undefined') (window as unknown as { __stradaFlora?: FloraRenderer }).__stradaFlora = flora;
  return flora;
}
