/**
 * The ground-cover field: grass, ferns, herbs and flowers grown all round the camera, placed on
 * the GPU.
 *
 * Each species with a field rule gets a square grid of cells that moves with the camera, snapped
 * to its cell size, so a cell is always the same piece of ground: one draw of `n × n` instances
 * whose vertex stage turns the instance index into a world cell, hashes it into a spot, a size and
 * a turn, reads the ground under it (height, where cover may grow, how wooded, the verge) from the
 * world's raster, and decides from the species' rule and a clump noise whether a plant grows
 * there. Cells that grow nothing collapse to a point. Plants shrink into the ground over the last
 * third of the field's radius, so nothing pops at its edge; close to the camera a second, smaller
 * grid of the same cells draws the plant's full mesh instead of its cards.
 *
 * No CPU work per frame beyond two uniforms per grid, no chunks, and the same plant always grows
 * in the same place.
 */
import {
  ClampToEdgeWrapping, DataTexture, FloatType, InstancedBufferGeometry, LinearFilter, Mesh, NearestFilter, NoColorSpace, RGBAFormat, RedFormat,
  Sphere, UnsignedByteType, Vector2, Vector3, Vector4, type BufferGeometry, type Material, type Texture,
} from 'three/webgpu';
import * as TSL from 'three/tsl';
import type { InstanceSource } from './materials';
import type { FloraGround } from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;
const { Fn, If, dot, float, floor, hash, instanceIndex, ivec2, max, min, mix, select, smoothstep, texture, textureLoad, uint, uniform, vec2, vec4 } = TSL as unknown as Record<string, N>;

/** Where a species grows in the field and how thickly. */
export interface FieldRule {
  /** metres between the cells of its grid: at most one plant per cell */
  readonly spacing: number;
  /** chance of a plant in a cell on open ground, in broadleaf wood, under conifers, and added on the verge */
  readonly open: number;
  readonly broadleaf: number;
  readonly conifer: number;
  readonly verge: number;
  /** clumps: noise cell (m), threshold and softness; plants grow where the noise is above the threshold */
  readonly clump: readonly [number, number, number];
  /** size range (1 = the model's own) */
  readonly scale: readonly [number, number];
}

/**
 * Rules by species id. Grass carries the open ground and the verge; ferns the wood floor; herbs
 * the edges; flowers grow in tight drifts in the open and along the verge.
 */
// (clover, weeds and the orange flower, 0.1 to 0.2 m tall, were left out after measuring: about a
// fifth of the field's cost for plants that do not read at driving speed; the CPU planting still
// has them where a world plants its own verge)
export const FIELD_RULES: Readonly<Record<string, FieldRule>> = {
  'grass-low': { spacing: 0.8, open: 0.9, broadleaf: 0.38, conifer: 0.08, verge: 0.55, clump: [16, 0.26, 0.3], scale: [0.75, 1.3] },
  'grass-tuft-b': { spacing: 0.95, open: 0.5, broadleaf: 0.42, conifer: 0.14, verge: 0.25, clump: [7, 0.4, 0.22], scale: [0.7, 1.2] },
  'grass-tuft-a': { spacing: 1.1, open: 0.4, broadleaf: 0.06, conifer: 0.02, verge: 0.7, clump: [9, 0.45, 0.2], scale: [0.7, 1.15] },
  'fern-a': { spacing: 1.45, open: 0.02, broadleaf: 0.62, conifer: 0.55, verge: 0.08, clump: [11, 0.44, 0.14], scale: [0.65, 1.2] },
  'fern-b': { spacing: 1.9, open: 0.01, broadleaf: 0.45, conifer: 0.5, verge: 0.05, clump: [13, 0.52, 0.14], scale: [0.6, 1.1] },
  'fern-c': { spacing: 1.6, open: 0.02, broadleaf: 0.58, conifer: 0.45, verge: 0.06, clump: [9, 0.45, 0.14], scale: [0.65, 1.15] },
  'fern-d': { spacing: 1.3, open: 0.03, broadleaf: 0.45, conifer: 0.45, verge: 0.1, clump: [8, 0.48, 0.15], scale: [0.7, 1.25] },
  sprigs: { spacing: 1.7, open: 0.05, broadleaf: 0.35, conifer: 0.15, verge: 0.2, clump: [7, 0.52, 0.15], scale: [0.55, 1.05] },
  nettle: { spacing: 1.7, open: 0.04, broadleaf: 0.25, conifer: 0.04, verge: 0.28, clump: [6, 0.6, 0.12], scale: [0.7, 1.1] },
  'herb-white': { spacing: 1.9, open: 0.1, broadleaf: 0.16, conifer: 0.02, verge: 0.32, clump: [6, 0.6, 0.12], scale: [0.6, 1.0] },
  'flower-yellow': { spacing: 1.3, open: 0.32, broadleaf: 0.1, conifer: 0, verge: 0.4, clump: [5, 0.63, 0.1], scale: [0.7, 1.1] },
  'flower-pink': { spacing: 1.5, open: 0.22, broadleaf: 0.06, conifer: 0, verge: 0.35, clump: [6, 0.66, 0.1], scale: [0.6, 1.0] },
  dandelion: { spacing: 1.2, open: 0.35, broadleaf: 0.04, conifer: 0, verge: 0.45, clump: [4, 0.6, 0.12], scale: [0.7, 1.15] },
};

/**
 * The far ring: past the field a slope was bare painted ground, one smooth sheet of colour. A few
 * grasses go on out there as larger, sparser tussocks (cards only).
 */
export const FAR_RULES: Readonly<Record<string, FieldRule>> = {
  'grass-low': { spacing: 2.1, open: 0.95, broadleaf: 0.3, conifer: 0.05, verge: 0.3, clump: [19, 0.3, 0.3], scale: [1.2, 1.9] },
  'grass-tuft-a': { spacing: 2.6, open: 0.75, broadleaf: 0.12, conifer: 0.02, verge: 0.3, clump: [11, 0.44, 0.2], scale: [1.1, 1.7] },
  'grass-tuft-b': { spacing: 2.4, open: 0.75, broadleaf: 0.3, conifer: 0.1, verge: 0.2, clump: [9, 0.42, 0.22], scale: [1.1, 1.7] },
};

/** How far the field reaches and how thickly it grows, per quality tier. */
export interface FieldTier {
  /** plants have shrunk into the ground by this distance from the camera, metres */
  readonly radius: number;
  /** multiplies every rule's chance */
  readonly density: number;
  /** nothing grows nearer than this (the far ring begins where the field ends), metres */
  readonly inner?: number;
}

/** The world's raster as GPU textures (shared by every species' grids). */
export class FieldGround {
  readonly heights: DataTexture;
  readonly mask: DataTexture;
  /** minX, minZ, cell, unused */
  readonly rect: N;
  /** nx, nz */
  readonly size: N;

  constructor(readonly source: FloraGround) {
    this.heights = new DataTexture(source.heights, source.nx, source.nz, RedFormat, FloatType);
    this.heights.name = 'flora/ground-heights';
    this.heights.colorSpace = NoColorSpace;
    this.heights.minFilter = this.heights.magFilter = NearestFilter;
    this.heights.wrapS = this.heights.wrapT = ClampToEdgeWrapping;
    this.heights.generateMipmaps = false;
    this.heights.needsUpdate = true;
    this.mask = new DataTexture(source.mask, source.nx, source.nz, RGBAFormat, UnsignedByteType);
    this.mask.name = 'flora/ground-mask';
    this.mask.colorSpace = NoColorSpace;
    this.mask.minFilter = this.mask.magFilter = LinearFilter;
    this.mask.wrapS = this.mask.wrapT = ClampToEdgeWrapping;
    this.mask.generateMipmaps = false;
    this.mask.needsUpdate = true;
    this.rect = uniform(new Vector4(source.minX, source.minZ, source.cell, 0));
    this.size = uniform(new Vector2(source.nx, source.nz));
  }

  dispose(): void {
    this.heights.dispose();
    this.mask.dispose();
  }
}

/** The per-species uniforms of a field: its rule, and one grid origin per level. */
export class FieldUniforms {
  /** spacing, salt (as a float), radius, density */
  readonly cell: N;
  readonly habitat: N;
  /** clump cell, threshold, softness, inner radius */
  readonly clump: N;
  readonly scale: N;

  constructor(readonly rule: FieldRule, salt: number, tier: FieldTier) {
    this.cell = uniform(new Vector4(rule.spacing, salt, tier.radius, tier.density));
    this.habitat = uniform(new Vector4(rule.open, rule.broadleaf, rule.conifer, rule.verge));
    this.clump = uniform(new Vector4(rule.clump[0], rule.clump[1], rule.clump[2], Math.max(tier.inner ?? 0, 1e-3)));
    this.scale = uniform(new Vector2(rule.scale[0], rule.scale[1]));
  }
}

/** A grid of `n × n` cells: its origin cell moves with the camera. */
export interface FieldGrid {
  readonly n: number;
  /** origin cell x, z, n, unused */
  readonly origin: N;
}

export function fieldGrid(n: number): FieldGrid {
  return { n, origin: uniform(new Vector4(0, 0, n, 0)) };
}

/** Puts a grid's origin round the camera. */
export function moveGrid(grid: FieldGrid, spacing: number, x: number, z: number): void {
  const half = Math.floor(grid.n / 2);
  grid.origin.value.set(Math.floor(x / spacing) - half, Math.floor(z / spacing) - half, grid.n, 0);
}

/**
 * The instance streams of one grid, computed in the vertex stage (see the file comment).
 * `view` is the view camera's position (levels and the fade are measured from it in every pass);
 * `cone` its horizontal forward and the cosine bounding what it sees across the ground.
 *
 * Cost: every vertex of every cell runs this, about a million a frame on Medium, so the cheap
 * tests come first: a cell beyond the radius or outside the camera's view across the ground
 * returns at once (a real branch, not a select), and only the cells in view read the ground,
 * the noise and the rule. Plants grow upright, as real ones do on a slope.
 */
export function fieldSource(ground: FieldGround, f: FieldUniforms, grid: FieldGrid, view: N, cone: N, noise: Texture): InstanceSource {
  const o = grid.origin;
  const i: N = float(instanceIndex);
  const iz: N = floor(i.add(0.5).div(o.z));
  const ix: N = i.sub(iz.mul(o.z));
  const cx: N = o.x.add(ix), cz: N = o.y.add(iz);
  const seed: N = uint(cx.add(40000)).mul(uint(65599)).add(uint(cz.add(40000))).add(uint(f.cell.y));
  const r = (k: number): N => hash(seed.add(uint((k * 2654435761) >>> 0)));
  const s: N = f.cell.x;

  const a: N = Fn(() => {
    const px: N = cx.add(r(1)).mul(s).toVar(), pz: N = cz.add(r(2)).mul(s).toVar();
    const out: N = vec4(px, view.y.sub(500), pz, 0).toVar();
    const dxz: N = vec2(px.sub(view.x), pz.sub(view.z)).toVar();
    const dist: N = dxz.length().toVar();
    // in reach, and in front of the camera (or right beside it)
    const ahead: N = dot(dxz, cone.xy).div(max(dist, 1e-3));
    If(dist.lessThan(f.cell.z).and(ahead.greaterThan(cone.z).or(dist.lessThan(4))), () => {
      // the ground under it: heights at the texel corners, bilinear
      const rect = ground.rect, size = ground.size;
      const u: N = px.sub(rect.x).div(rect.z), v: N = pz.sub(rect.y).div(rect.z);
      const i0: N = min(max(floor(u), 0), size.x.sub(2)), k0: N = min(max(floor(v), 0), size.y.sub(2));
      const fu: N = u.sub(i0).clamp(0, 1), fv: N = v.sub(k0).clamp(0, 1);
      const at = (di: number, dk: number): N => textureLoad(ground.heights, ivec2(i0.add(di), k0.add(dk))).x;
      const y: N = mix(mix(at(0, 0), at(1, 0), fu), mix(at(0, 1), at(1, 1), fu), fv);
      const m: N = texture(ground.mask, vec2(u.add(0.5).div(size.x), v.add(0.5).div(size.y))).level(0);
      // the rule: open ground, broadleaf or conifer wood, plus the verge; thinned into clumps
      const hab: N = f.habitat;
      const habitat: N = mix(hab.x, mix(hab.y, hab.z, m.b), m.g).add(hab.w.mul(m.a)).clamp(0, 1);
      const cuv: N = vec2(px, pz).div(f.clump.x.mul(8)).add(vec2(f.cell.y.mul(0.137), f.cell.y.mul(0.291)));
      const n1: N = texture(noise, cuv).level(0).y;
      const n2: N = texture(noise, cuv.mul(2.7).add(0.5)).level(0).x;
      const clump: N = smoothstep(f.clump.y.sub(f.clump.z), f.clump.y.add(f.clump.z), n1.mul(0.75).add(n2.mul(0.25)));
      const chance: N = m.r.mul(habitat).mul(clump).mul(f.cell.w);
      // shrinks into the ground over the outer third of the radius
      // (the far ring grows out of it over the same stretch the field sinks in)
      const fade: N = float(1).sub(smoothstep(f.cell.z.mul(0.62), f.cell.z, dist)).mul(smoothstep(f.clump.w.mul(0.62), f.clump.w, dist));
      const size01: N = mix(f.scale.x, f.scale.y, r(4).mul(r(4)));
      const scale: N = select(r(3).lessThan(chance), size01.mul(fade), float(0));
      out.assign(vec4(px, y.sub(0.04), pz, scale));
    });
    return out;
    // (a variable: emitted once per vertex; as a plain call its whole body was emitted again at
    // each of the eight or so places the placement code reads it)
  })().toVar('floraFieldA');
  const b: N = vec4(r(5).mul(Math.PI * 2), r(6), 0, 0).toVar('floraFieldB');
  return { a, b };
}

/** An instanced draw of a grid: every cell is one instance of `geometry`. */
export function fieldMesh(name: string, geometry: BufferGeometry, material: Material, grid: FieldGrid, renderOrder: number, receiveShadow: boolean): { mesh: Mesh; geometry: InstancedBufferGeometry } {
  const g = new InstancedBufferGeometry();
  for (const [key, attr] of Object.entries(geometry.attributes)) g.setAttribute(key, attr);
  g.setIndex(geometry.index);
  g.instanceCount = grid.n * grid.n;
  g.boundingSphere = new Sphere(new Vector3(), 1e6);
  const mesh = new Mesh(g, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = receiveShadow;
  mesh.renderOrder = renderOrder;
  mesh.matrixAutoUpdate = false;
  return { mesh, geometry: g };
}

