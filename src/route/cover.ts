/**
 * What grows where round the lake (pure maths): a map of broadleaf wood, conifer wood and bare
 * ground over the country the road runs through. The terrain material lays its floor by it and
 * the placement rules plant by it, so the trees stand on the floor of their own wood.
 *
 * The woods follow the sections of the route: birch and broadleaf on the flat ground at the
 * south end and along the lower slopes, conifers on the north-east descent and higher up
 * everywhere, thin scrub on the western cliffs, and the strip between the road and the water
 * kept open so the lake shows.
 */
import type { Landform } from './landform';
import { fbm, clamp, smoothstep } from './noise';
import type { GridLevel, Rect } from './terrain-grid';

/** How wooded a bearing round the lake is, by kind; interpolated between these knots. */
const SECTORS: readonly { deg: number; broadleaf: number; conifer: number }[] = [
  { deg: 0, broadleaf: 0.55, conifer: 0.3 },
  { deg: 40, broadleaf: 0.7, conifer: 0.2 },
  { deg: 62, broadleaf: 1, conifer: 0.08 },
  { deg: 95, broadleaf: 1, conifer: 0.05 },
  { deg: 126, broadleaf: 0.9, conifer: 0.15 },
  { deg: 142, broadleaf: 0.35, conifer: 0.35 },
  { deg: 175, broadleaf: 0.3, conifer: 0.4 },
  { deg: 210, broadleaf: 0.4, conifer: 0.45 },
  { deg: 240, broadleaf: 0.5, conifer: 0.55 },
  { deg: 268, broadleaf: 0.3, conifer: 0.75 },
  { deg: 290, broadleaf: 0.08, conifer: 1 },
  { deg: 330, broadleaf: 0.15, conifer: 0.95 },
  { deg: 350, broadleaf: 0.4, conifer: 0.5 },
];

function sector(deg: number): { broadleaf: number; conifer: number } {
  const d = ((deg % 360) + 360) % 360;
  const n = SECTORS.length;
  let i1 = 0;
  while (i1 < n && SECTORS[i1]!.deg <= d) i1++;
  const a = SECTORS[(i1 - 1 + n) % n]!, b = SECTORS[i1 % n]!;
  let span = b.deg - a.deg;
  if (span <= 0) span += 360;
  let off = d - a.deg;
  if (off < 0) off += 360;
  const t = smoothstep(0, 1, off / span);
  return { broadleaf: a.broadleaf + (b.broadleaf - a.broadleaf) * t, conifer: a.conifer + (b.conifer - a.conifer) * t };
}

export interface CoverSample {
  broadleaf: number;
  conifer: number;
  bare: number;
  /** 1 where real trees are planted, 0 where the wood is only painted on the ground */
  planted: number;
}

export interface CoverInput {
  land: Landform;
  /** the fine terrain grid: heights and slopes are read from it */
  grid: GridLevel;
  /** distance from the road's centre line at a point, metres (Infinity when far) */
  roadGap(x: number, z: number): number;
  /** distance outside the shore of the road nearest a bearing, metres: the strip inside it is the lakeside */
  roadShore(thetaDeg: number): number;
  seed: number;
  /** woods stop at this height above the water, metres */
  treeLine: number;
  /** metres per texel */
  texel: number;
  /** ledges kept clear (the overlook): centre and radius */
  clearings: readonly { x: number; z: number; radius: number }[];
  /** other ground kept clear, 0 … 1 at a point (under the village's houses) */
  masks?: readonly ((x: number, z: number) => number)[];
  /** real trees are planted out to this distance from the road, metres; beyond it the woods are only painted */
  treeReach: number;
}

export class CoverMap {
  readonly rect: Rect;
  readonly nx: number;
  readonly nz: number;
  readonly texel: number;
  /** RGBA bytes, row 0 at min z: R broadleaf, G conifer, B bare, A = real trees are planted here (255) or the wood is only painted (0) */
  readonly data: Uint8Array;

  constructor(input: CoverInput) {
    const { grid, land, seed } = input;
    this.rect = grid.rect;
    this.texel = input.texel;
    this.nx = Math.max(2, Math.round((this.rect.maxX - this.rect.minX) / input.texel) + 1);
    this.nz = Math.max(2, Math.round((this.rect.maxZ - this.rect.minZ) / input.texel) + 1);
    this.data = new Uint8Array(this.nx * this.nz * 4);
    const level = land.level;
    const n = new Float32Array(3);
    const q = { rho: 0, theta: 0, s: 0, metric: 1 };
    for (let k = 0; k < this.nz; k++) {
      const z = this.rect.minZ + ((this.rect.maxZ - this.rect.minZ) * k) / (this.nz - 1);
      for (let i = 0; i < this.nx; i++) {
        const x = this.rect.minX + ((this.rect.maxX - this.rect.minX) * i) / (this.nx - 1);
        const o = (k * this.nx + i) * 4;
        const h = grid.interp(x, z) - level;
        if (h < 0.5) continue;
        const gi = Math.min(grid.nx - 1, Math.max(0, Math.round((x - grid.minX) / grid.cell))), gk = Math.min(grid.nz - 1, Math.max(0, Math.round((z - grid.minZ) / grid.cell)));
        grid.normal(gi, gk, n, 0);
        const slope = 1 - n[1]!;
        land.polar(x, z, q);
        const deg = (q.theta * 180) / Math.PI;
        const sec = sector(deg);
        const gap = input.roadGap(x, z);
        this.data[o + 3] = Math.round(smoothstep(input.treeReach, input.treeReach * 0.75, gap) * 255);
        // woods come in stands with glades between them
        const stand = fbm(x / 130, z / 130, seed + 91, 3) * 0.5 + 0.5;
        // (the Betulleto is one wood from end to end)
        const patch = Math.max(smoothstep(0.22, 0.5, stand), sec.broadleaf > 0.85 ? 0.88 : 0);
        const gentle = smoothstep(0.66, 0.42, slope);
        // the lakeside strip stays open: a view of the water, with the odd tree
        const lakeside = q.s < input.roadShore(deg) - 4 ? 1 : 0;
        const open = lakeside === 1 ? (sec.broadleaf > 0.85 ? 0.75 : 0.12) : 1;
        // broadleaf low down, conifer higher and wherever the section says
        const low = smoothstep(150, 85, h + (stand - 0.5) * 60);
        let broadleaf = sec.broadleaf * low * gentle * patch * open;
        let conifer = Math.max(sec.conifer, 1 - low) * smoothstep(input.treeLine, input.treeLine - 160, h + (stand - 0.5) * 120) * smoothstep(0.72, 0.5, slope) * smoothstep(0.15, 0.45, stand + sec.conifer * 0.4) * open;
        // one kind gives way to the other
        const sum = broadleaf + conifer;
        if (sum > 1) { broadleaf /= sum; conifer /= sum; }
        let bare = smoothstep(7, 2.5, q.s) * 0.8; // the bank at the water's edge
        for (const c of input.clearings) {
          const w = smoothstep(c.radius, c.radius * 0.6, Math.hypot(x - c.x, z - c.z));
          broadleaf *= 1 - w;
          conifer *= 1 - w;
          bare = Math.max(bare, w * 0.7);
        }
        for (const mask of input.masks ?? []) {
          const w = clamp(mask(x, z), 0, 1);
          if (w <= 0) continue;
          broadleaf *= 1 - w;
          conifer *= 1 - w;
          bare = Math.max(bare, w * 0.7);
        }
        // nothing grows on the road
        const clear = smoothstep(3.5, 6.5, gap);
        this.data[o] = Math.round(clamp(broadleaf * clear, 0, 1) * 255);
        this.data[o + 1] = Math.round(clamp(conifer * clear, 0, 1) * 255);
        this.data[o + 2] = Math.round(clamp(bare, 0, 1) * 255);
      }
    }
  }

  /** Bilinear sample at a world point (zeros outside the map). */
  sample(x: number, z: number, out: CoverSample = { broadleaf: 0, conifer: 0, bare: 0, planted: 0 }): CoverSample {
    const u = ((x - this.rect.minX) / (this.rect.maxX - this.rect.minX)) * (this.nx - 1);
    const v = ((z - this.rect.minZ) / (this.rect.maxZ - this.rect.minZ)) * (this.nz - 1);
    if (u < 0 || v < 0 || u > this.nx - 1 || v > this.nz - 1) {
      out.broadleaf = out.conifer = out.bare = out.planted = 0;
      return out;
    }
    const i = Math.min(this.nx - 2, Math.floor(u)), k = Math.min(this.nz - 2, Math.floor(v));
    const fu = u - i, fv = v - k;
    const d = this.data;
    const at = (c: number): number => {
      const a = d[(k * this.nx + i) * 4 + c]!, b = d[(k * this.nx + i + 1) * 4 + c]!, e = d[((k + 1) * this.nx + i) * 4 + c]!, f = d[((k + 1) * this.nx + i + 1) * 4 + c]!;
      return ((a + (b - a) * fu) * (1 - fv) + (e + (f - e) * fu) * fv) / 255;
    };
    out.broadleaf = at(0);
    out.conifer = at(1);
    out.bare = at(2);
    out.planted = at(3);
    return out;
  }
}
