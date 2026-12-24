/**
 * Foliage cards from the kit's atlas (public/assets/dressing/atlas/foliage_*.webp and its normal
 * twin, composed by scripts/dressing/bake-foliage-atlas.mjs): grass tufts, fallen leaves singly
 * and in loose clusters, ivy, and dead grass hanging over a lip.
 *
 * Leaves on the ground are not flat stickers: each card is a 3 × 3 patch that curls and dishes a
 * centimetre or two, so its edges lift off the surface, it catches the light unevenly and no two
 * lie in one plane.
 *
 * Vertex contract of the foliage material: `uv` = atlas UV; `aData` = (tint 0 fresh … 1 dry,
 * seed 0..1, shade 0..1 (darker at the base), kind: 0 litter, 1 grass, 2 ivy).
 */
import { cross3, dot3, hash01, lerp, madd3, norm3, rotateAbout, TAU, type V3 } from '../math';
import type { MeshBuilder } from '../mesh-builder';
import { UP } from './frames';

/** Cell names, row by row from the top of the image; must match the bake script's layout. */
export const FOLIAGE_CELLS = [
  ['ivy_patch_a', 'ivy_patch_b', 'ivy_strand_a', 'ivy_strand_b'],
  ['grass_a', 'grass_b', 'grass_seed', 'grass_dry'],
  ['litter_a', 'litter_b', 'litter_few', 'litter_sparse'],
  ['leaf_a', 'leaf_b', 'leaf_c', 'twigs'],
] as const;
export type FoliageCell = (typeof FOLIAGE_CELLS)[number][number];
export const FOLIAGE_GRID = 4;
export const FOLIAGE_KIND = { litter: 0, grass: 1, ivy: 2 } as const;

export interface UvRect { u0: number; v0: number; u1: number; v1: number }

/** UV rectangle of a cell (v = 0 at the bottom of the image), inset a little against bleeding. */
export function foliageRect(name: FoliageCell, inset = 0.004): UvRect {
  for (let row = 0; row < FOLIAGE_GRID; row++) {
    const col = (FOLIAGE_CELLS[row] as readonly string[]).indexOf(name);
    if (col < 0) continue;
    const c = 1 / FOLIAGE_GRID;
    return { u0: col * c + inset, u1: (col + 1) * c - inset, v0: 1 - (row + 1) * c + inset, v1: 1 - row * c - inset };
  }
  throw new Error(`foliage atlas: no cell "${name}"`);
}

/** A card: `origin` is its bottom centre, `ex` its width axis (full width), `ey` its height axis (full height). */
function card(b: MeshBuilder, origin: Readonly<V3>, ex: Readonly<V3>, ey: Readonly<V3>, n: Readonly<V3>, r: UvRect, tint: number, seed: number, kind: number, shadeBottom: number, shadeTop: number, flip: boolean): void {
  const u0 = flip ? r.u1 : r.u0, u1 = flip ? r.u0 : r.u1;
  const p0 = madd3(origin, ex, -0.5), p1 = madd3(origin, ex, 0.5);
  const a = b.vertex(p0, n, u0, r.v0, [tint, seed, shadeBottom, kind]);
  const c = b.vertex(p1, n, u1, r.v0, [tint, seed, shadeBottom, kind]);
  const d = b.vertex(madd3(p1, ey, 1), n, u1, r.v1, [tint, seed, shadeTop, kind]);
  const e = b.vertex(madd3(p0, ey, 1), n, u0, r.v1, [tint, seed, shadeTop, kind]);
  b.quad(a, c, d, e);
}

/** A tuft of grass: three crossed cards standing on `base`. `dry` 0 = green … 1 = straw. */
export function emitGrassTuft(b: MeshBuilder, base: Readonly<V3>, size: number, dry: number, seed: number): void {
  const h = (k: number): number => hash01(Math.floor(seed * 65521), k, 17);
  const cell: FoliageCell = dry > 0.72 ? 'grass_dry' : h(1) < 0.3 ? 'grass_seed' : h(2) < 0.5 ? 'grass_a' : 'grass_b';
  const rect = foliageRect(cell);
  const a0 = h(3) * TAU;
  const count = size > 0.3 ? 3 : 2;
  for (let i = 0; i < count; i++) {
    const a = a0 + (i / count) * Math.PI + (h(4 + i) - 0.5) * 0.5;
    const ex: V3 = [Math.cos(a) * size * 1.25, 0, Math.sin(a) * size * 1.25];
    // lean each card a little out of plumb, differently
    const lean = (h(8 + i) - 0.5) * 0.36;
    const ey: V3 = [-Math.sin(a) * lean * size, size, Math.cos(a) * lean * size];
    const origin: V3 = [base[0], base[1] - size * 0.04, base[2]];
    card(b, origin, ex, ey, UP, rect, dry, seed, FOLIAGE_KIND.grass, 0.5, 1, h(12 + i) < 0.5);
  }
}

/** The most any part of a card of fallen leaves stands above its lowest point, metres. */
export const LEAF_STANDOFF = 0.034;

export type LeafCell = 'litter_a' | 'litter_b' | 'litter_few' | 'litter_sparse' | 'leaf_a' | 'leaf_b' | 'leaf_c' | 'twigs';

/**
 * Fallen leaves lying on a surface: a 3 × 3 patch `size` metres across about `center`, turned by
 * `turn` radians about `normal`, lifted `lift` metres, and curled: `curl` is how far (metres) its
 * edges and corners stand off the surface. `across` fixes the card's width axis instead of `turn`.
 * A single small leaf may be `flat`: one tipped quad (its curl would not show), a quarter of the triangles.
 * `rest`: the height of what the leaves lie on at (x, z). With it every vertex is set down on that
 * surface (a patch 40 cm across does not stay in one plane over a hollow), `normal` only orients the card.
 */
export function emitLeafCard(b: MeshBuilder, center: Readonly<V3>, normal: Readonly<V3>, size: number, cell: LeafCell, seed: number, turn: number, lift = 0.008, curl = 0.012, tint?: number, across?: Readonly<V3>, flat = false, rest?: (x: number, z: number) => number): void {
  const h = (k: number): number => hash01(Math.floor(seed * 65521), k, 29);
  const n = norm3(normal as V3);
  // any axis perpendicular to the normal, then turned about it
  const ref: V3 = Math.abs(n[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const ex = across ? norm3(across as V3) : rotateAbout(norm3(cross3(ref, n)), n, turn);
  const ey = cross3(n, ex);
  const rect = foliageRect(cell);
  const flip = h(4) < 0.5;
  // a dish or a saddle, tipped a little: z(u, v) over u, v in -1..1
  const k2 = flat ? 0 : 1;
  const a = (h(5) - 0.35) * 1.4 * k2, c = (h(6) - 0.35) * 1.4 * k2, t = (h(7) - 0.5) * 1.6 * k2, tipU = (h(8) - 0.5) * (flat ? 1.8 : 0.9), tipV = (h(9) - 0.5) * (flat ? 1.8 : 0.9);
  const shape = (u: number, v: number): number => a * u * u + c * v * v + t * u * v + tipU * u + tipV * v;
  // the lowest point of the patch rests `lift` above the surface, and no corner stands more than
  // a few centimetres over it: the unluckiest dish-and-tip otherwise leaves leaves in the air
  let lo = Infinity, hi = -Infinity;
  for (const u of [-1, 0, 1]) for (const v of [-1, 0, 1]) { const q = shape(u, v); lo = Math.min(lo, q); hi = Math.max(hi, q); }
  const reach = (hi - lo) * curl;
  const curlK = reach > LEAF_STANDOFF ? curl * (LEAF_STANDOFF / reach) : curl;
  const z = (u: number, v: number): number => curlK * shape(u, v);
  const low = lo * curlK;
  const tone = tint ?? h(3);
  const first = b.vertexCount;
  const steps = flat ? 2 : 3;
  for (let j = 0; j < steps; j++) {
    for (let i = 0; i < steps; i++) {
      const u = flat ? i * 2 - 1 : i - 1, v = flat ? j * 2 - 1 : j - 1;
      const zz = z(u, v) - low + lift;
      const qx = center[0] + (ex[0] * u + ey[0] * v) * size * 0.5, qz = center[2] + (ex[2] * u + ey[2] * v) * size * 0.5;
      const qy = rest ? rest(qx, qz) : center[1] + (ex[1] * u + ey[1] * v) * size * 0.5;
      const p: V3 = [qx + n[0] * zz, qy + n[1] * zz, qz + n[2] * zz];
      // normal from the slope of z (per unit of u, v = size / 2 metres)
      const k = 2 / size;
      const dzu = curlK * (2 * a * u + t * v + tipU) * k, dzv = curlK * (2 * c * v + t * u + tipV) * k;
      const nn = norm3([n[0] - ex[0] * dzu - ey[0] * dzv, n[1] - ex[1] * dzu - ey[1] * dzv, n[2] - ex[2] * dzu - ey[2] * dzv]);
      const fu = (flip ? 1 - (u + 1) / 2 : (u + 1) / 2), fv = (v + 1) / 2;
      b.vertex(p, nn, lerp(rect.u0, rect.u1, fu), lerp(rect.v0, rect.v1, fv), [tone, seed, 1, FOLIAGE_KIND.litter]);
    }
  }
  // (ex) × (ey) = n: rows advance along ey, columns along ex
  b.grid(first, steps, steps, false);
}

/** One fallen leaf, propped at `tilt` radians from flat (leaning against a kerb or a post), its foot on `base`. */
export function emitLeaf(b: MeshBuilder, base: Readonly<V3>, facing: Readonly<V3>, size: number, tilt: number, seed: number): void {
  const h = (k: number): number => hash01(Math.floor(seed * 65521), k, 31);
  const f = norm3([facing[0], 0, facing[2]]);
  // the leaf's plane: tipped up about the horizontal axis square to `facing`
  const up: V3 = [-f[0] * Math.sin(tilt), Math.cos(tilt), -f[2] * Math.sin(tilt)];
  const along: V3 = [f[0] * Math.cos(tilt), Math.sin(tilt), f[2] * Math.cos(tilt)];
  const cell: LeafCell = h(1) < 0.34 ? 'leaf_a' : h(1) < 0.67 ? 'leaf_b' : 'leaf_c';
  const centre = madd3(base, along, size * 0.5);
  // the leaf's stalk-to-tip axis runs up the slope it leans on, give or take
  const sideways = rotateAbout(cross3(along, up), up, (h(2) - 0.5) * 0.9);
  emitLeafCard(b, centre, up, size, cell, seed, 0, 0.003, size * 0.14, undefined, sideways, true);
}

/** the longest single ivy strand drawn from one picture, metres */
const IVY_CARD = 1.0;

/**
 * An ivy card on a surface: `anchor` is the top centre when hanging (a strand) or the centre (a
 * patch); the card lies `standoff` metres off the surface, in the plane of `normal`, with `down`
 * (projected into that plane) as its vertical.
 */
export function emitIvy(b: MeshBuilder, anchor: Readonly<V3>, normal: Readonly<V3>, down: Readonly<V3>, width: number, height: number, seed: number, strand: boolean, standoff = 0.05): void {
  const h = (k: number): number => hash01(Math.floor(seed * 65521), k, 37);
  const n = norm3(normal as V3);
  // a leaf is a few centimetres across whatever the size of the growth: a big curtain is hung from
  // several strands, longer in the middle and overlapping, not one picture blown up
  if (strand && height > IVY_CARD) {
    const cols = Math.max(2, Math.round(width / 0.45)), rows = Math.ceil(height / (IVY_CARD * 0.72));
    const side = norm3(cross3(down as V3, n)), dv0 = norm3(down as V3);
    for (let c = 0; c < cols; c++) {
      const u = (c + 0.5) / cols - 0.5;
      const drop = height * (1 - 1.4 * Math.abs(u) * h(50 + c)) * lerp(0.2, 1, h(70 + c));
      for (let r = 0; r < rows; r++) {
        const y = r * IVY_CARD * 0.72;
        if (y > drop) break;
        if (r > 0 && h(400 + c * 16 + r) < 0.12) continue;
        // each strand hangs its own way, so the light picks them out one by one
        const nk: V3 = [n[0] + side[0] * (h(500 + c * 16 + r) - 0.5) * 0.9, n[1] + (h(700 + c * 16 + r) - 0.5) * 0.6, n[2] + side[2] * (h(500 + c * 16 + r) - 0.5) * 0.9];
        const k = 100 + c * 16 + r;
        const at = madd3(madd3(anchor, side, (u + (h(k) - 0.5) * 0.9 / cols) * width), dv0, y - (h(k + 1200) - 0.5) * 0.35);
        emitIvy(b, at, nk, down, lerp(0.45, 0.75, h(k + 300)), Math.min(IVY_CARD, lerp(0.8, 1, h(k + 600)) * IVY_CARD), h(k + 900), true, standoff);
      }
    }
    return;
  }
  // vertical of the card: `down` with its normal component removed
  const dn = dot3(down, n);
  let dv = norm3([down[0] - n[0] * dn, down[1] - n[1] * dn, down[2] - n[2] * dn]);
  if (!Number.isFinite(dv[0]) || Math.hypot(dv[0], dv[1], dv[2]) < 0.5) dv = [0, -1, 0];
  dv = rotateAbout(dv, n, (h(1) - 0.5) * (strand ? 0.3 : 1.6));
  const ex = cross3(dv, n);
  const cell: FoliageCell = strand ? (h(2) < 0.5 ? 'ivy_strand_a' : 'ivy_strand_b') : h(2) < 0.5 ? 'ivy_patch_a' : 'ivy_patch_b';
  const off = standoff + h(3) * 0.04;
  // the card's "bottom" in atlas terms is the lower end of the strand
  const top = strand ? madd3(anchor, n, off) : madd3(madd3(anchor, n, off), dv, -height / 2);
  const bottom = madd3(top, dv, height);
  // shading normal: mostly the wall's, lifted a little so the leaves catch the sky
  const sn = norm3([n[0] * 0.8, n[1] * 0.8 + 0.45, n[2] * 0.8]);
  const up: V3 = [-dv[0] * height, -dv[1] * height, -dv[2] * height];
  card(b, bottom, [ex[0] * width, ex[1] * width, ex[2] * width], up, sn, foliageRect(cell), lerp(0.05, 0.4, h(4)), seed, FOLIAGE_KIND.ivy, strand ? 0.8 : 0.9, 1, h(5) < 0.5);
}

/**
 * Dead grass and roots hanging over an edge: a card whose rooted end is at `anchor` and whose
 * blades fall `height` metres, standing a little off the face whose outward normal is `normal`.
 */
export function emitHanging(b: MeshBuilder, anchor: Readonly<V3>, normal: Readonly<V3>, width: number, height: number, seed: number): void {
  const h = (k: number): number => hash01(Math.floor(seed * 65521), k, 41);
  const n = norm3([normal[0], 0, normal[2]]);
  const ex = cross3(UP as V3, n);
  // falling, and swept a little outward and sideways
  const sweep = (h(1) - 0.5) * 0.5;
  const fall = norm3([n[0] * 0.22 + ex[0] * sweep, -1, n[2] * 0.22 + ex[2] * sweep]);
  const origin = madd3(madd3(anchor, n, 0.03), UP, 0.06);
  const sn = norm3([n[0] * 0.7, 0.6, n[2] * 0.7]);
  const cell: FoliageCell = h(2) < 0.75 ? 'grass_dry' : 'grass_seed';
  card(b, origin, [ex[0] * width, 0, ex[2] * width], [fall[0] * height, fall[1] * height, fall[2] * height], sn, foliageRect(cell), lerp(0.75, 1, h(3)), seed, FOLIAGE_KIND.grass, 0.55, 0.85, h(4) < 0.5);
}
