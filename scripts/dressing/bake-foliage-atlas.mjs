// Composes the roadside kit's foliage atlas (our own layout) from CC0 ambientCG leaf and grass
// scans: ivy sprays for rock faces and walls, grass tufts for post bases, and dry-leaf clusters
// for drifts against guardrails and kerbs — and its twin with the scans' normals (turned with
// each leaf) and the occlusion of leaf on leaf, so the cards shade like leaves and not like paper.
//
// Pure JS compositing on raw pixels; ffmpeg decodes/encodes and cwebp writes the served files.
// Deterministic: the same sources and seed give the same atlas.
//
// Used by fetch-textures.mjs; can also be run alone:
//   node scripts/dressing/bake-foliage-atlas.mjs --src <dir with *_Color.jpg / *_Opacity.jpg> --out public/assets/dressing/atlas
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ATLAS_SIZE = 2048;
export const ATLAS_GRID = 4;
/** Cell names, row by row from the top of the image. The same table lives in src/dressing/elements/foliage.ts. */
export const ATLAS_CELLS = [
  ['ivy_patch_a', 'ivy_patch_b', 'ivy_strand_a', 'ivy_strand_b'],
  ['grass_a', 'grass_b', 'grass_seed', 'grass_dry'],
  ['litter_a', 'litter_b', 'litter_few', 'litter_sparse'],
  ['leaf_a', 'leaf_b', 'leaf_c', 'twigs'],
];

// ---------------------------------------------------------------- pixels in and out

function probe(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = out.split(',').map(Number);
  return { w, h };
}

function decode(file, pixFmt) {
  const { w, h } = probe(file);
  const data = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', pixFmt, '-'], { maxBuffer: 1 << 30 });
  return { w, h, data };
}

function encodePng(rgba, w, h, file) {
  const raw = file + '.rgba';
  writeFileSync(raw, Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', raw, '-pix_fmt', 'rgba', file]);
  rmSync(raw);
}

function encodeRgb(rgb, w, h, file, extra = []) {
  const raw = file + '.rgb';
  writeFileSync(raw, Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength));
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', raw, ...extra, file]);
  rmSync(raw);
}

// ---------------------------------------------------------------- deterministic random

function rng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- sprites

/**
 * Cuts the connected opaque regions out of a colour + opacity pair. Returns sprites with
 * premultiplied float RGBA and a mip chain (each level half the size), largest sprites first.
 */
function extractSprites(colorFile, opacityFile, minArea, normalFile) {
  const color = decode(colorFile, 'rgb24');
  const alpha = decode(opacityFile, 'gray');
  if (color.w !== alpha.w || color.h !== alpha.h) throw new Error(`size mismatch: ${colorFile}`);
  const normal = normalFile ? decode(normalFile, 'rgb24') : null;
  if (normal && (normal.w !== color.w || normal.h !== color.h)) throw new Error(`size mismatch: ${normalFile}`);
  const { w, h } = color;
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const boxes = [];
  for (let start = 0; start < w * h; start++) {
    if (label[start] !== 0 || alpha.data[start] < 96) continue;
    const id = boxes.length + 1;
    let sp = 0;
    stack[sp++] = start;
    label[start] = id;
    let minX = w, minY = h, maxX = 0, maxY = 0, area = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w, y = (p - x) / w;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (label[q] === 0 && alpha.data[q] >= 96) { label[q] = id; stack[sp++] = q; }
        }
      }
    }
    boxes.push({ id, minX, minY, maxX, maxY, area });
  }
  const sprites = [];
  for (const b of boxes) {
    if (b.area < minArea) continue;
    const pad = 2;
    const x0 = Math.max(0, b.minX - pad), y0 = Math.max(0, b.minY - pad);
    const x1 = Math.min(w - 1, b.maxX + pad), y1 = Math.min(h - 1, b.maxY + pad);
    const sw = x1 - x0 + 1, sh = y1 - y0 + 1;
    const px = new Float32Array(sw * sh * 4);
    // tangent-space normal XY (OpenGL: +Y is up the image), premultiplied like the colour
    const nx = normal ? new Float32Array(sw * sh * 4) : null;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const src = (y0 + y) * w + (x0 + x);
        // only this component's pixels (neighbouring sprites inside the padded box stay out)
        const a = label[src] === b.id ? alpha.data[src] / 255 : 0;
        const o = (y * sw + x) * 4;
        px[o] = (color.data[src * 3] / 255) * a;
        px[o + 1] = (color.data[src * 3 + 1] / 255) * a;
        px[o + 2] = (color.data[src * 3 + 2] / 255) * a;
        px[o + 3] = a;
        if (nx) {
          nx[o] = ((normal.data[src * 3] / 255) * 2 - 1) * a;
          nx[o + 1] = ((normal.data[src * 3 + 1] / 255) * 2 - 1) * a;
          nx[o + 3] = a;
        }
      }
    }
    sprites.push({ w: sw, h: sh, mips: buildMips(px, sw, sh), nmips: nx ? buildMips(nx, sw, sh) : null, cx: x0 + sw / 2, cy: y0 + sh / 2, area: b.area });
  }
  // reading order: top to bottom, left to right
  sprites.sort((a, b) => (Math.abs(a.cy - b.cy) > 200 ? a.cy - b.cy : a.cx - b.cx));
  return sprites;
}

function buildMips(px, w, h) {
  const mips = [{ px, w, h }];
  let cur = mips[0];
  while (cur.w > 2 && cur.h > 2) {
    const nw = Math.max(1, cur.w >> 1), nh = Math.max(1, cur.h >> 1);
    const out = new Float32Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const o = (y * nw + x) * 4;
        for (let c = 0; c < 4; c++) {
          const a = cur.px[((y * 2) * cur.w + x * 2) * 4 + c];
          const b = cur.px[((y * 2) * cur.w + Math.min(cur.w - 1, x * 2 + 1)) * 4 + c];
          const d = cur.px[(Math.min(cur.h - 1, y * 2 + 1) * cur.w + x * 2) * 4 + c];
          const e = cur.px[(Math.min(cur.h - 1, y * 2 + 1) * cur.w + Math.min(cur.w - 1, x * 2 + 1)) * 4 + c];
          out[o + c] = (a + b + d + e) / 4;
        }
      }
    }
    cur = { px: out, w: nw, h: nh };
    mips.push(cur);
  }
  return mips;
}

function sampleMip(mip, x, y, out) {
  // bilinear, transparent outside
  const fx = x - 0.5, fy = y - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const sx = x0 + i, sy = y0 + j;
      if (sx < 0 || sy < 0 || sx >= mip.w || sy >= mip.h) continue;
      const wgt = (i ? tx : 1 - tx) * (j ? ty : 1 - ty);
      const o = (sy * mip.w + sx) * 4;
      out[0] += mip.px[o] * wgt;
      out[1] += mip.px[o + 1] * wgt;
      out[2] += mip.px[o + 2] * wgt;
      out[3] += mip.px[o + 3] * wgt;
    }
  }
}

// ---------------------------------------------------------------- canvas

class Canvas {
  constructor(size) {
    this.size = size;
    this.px = new Float32Array(size * size * 4); // premultiplied
    // the twin: normal XY (composited like the colour) and occlusion (1 = open sky)
    this.nrm = new Float32Array(size * size * 4);
    for (let i = 2; i < this.nrm.length; i += 4) this.nrm[i] = 1;
    this.clip = { x0: 0, y0: 0, x1: size, y1: size };
  }

  /**
   * Draws a sprite with its anchor (ax, ay in 0..1 of the sprite box) at (x, y), rotated by
   * `angle` (radians, clockwise on screen) and scaled so the sprite's height is `height` pixels.
   * `tint` multiplies colour; `shadow` (0..1) first darkens what lies under the sprite.
   */
  blit(sprite, { x, y, angle = 0, height, ax = 0.5, ay = 1, tint = [1, 1, 1], shadow = 0, flip = false, opacity = 1 }) {
    const scale = height / sprite.h;
    const level = Math.max(0, Math.min(sprite.mips.length - 1, Math.floor(Math.log2(1 / scale) + 0.25)));
    const mip = sprite.mips[level];
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const hw = sprite.w * scale, hh = sprite.h * scale;
    // dest-space corners for the bounding box
    const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => {
      const lx = (u - ax) * hw, ly = (v - ay) * hh;
      return [x + lx * cos - ly * sin, y + lx * sin + ly * cos];
    });
    const bx0 = Math.max(this.clip.x0, Math.floor(Math.min(...corners.map((c) => c[0])) - 7));
    const bx1 = Math.min(this.clip.x1 - 1, Math.ceil(Math.max(...corners.map((c) => c[0])) + 7));
    const by0 = Math.max(this.clip.y0, Math.floor(Math.min(...corners.map((c) => c[1])) - 7));
    const by1 = Math.min(this.clip.y1 - 1, Math.ceil(Math.max(...corners.map((c) => c[1])) + 7));
    const s = [0, 0, 0, 0], sn = [0, 0, 0, 0];
    const nmip = sprite.nmips ? sprite.nmips[level] : null;
    const pass = (dxs, dys, mode) => {
      for (let py = by0; py <= by1; py++) {
        for (let pxl = bx0; pxl <= bx1; pxl++) {
          const dx = pxl + 0.5 - x - dxs, dy = py + 0.5 - y - dys;
          // inverse rotate into sprite space
          const lx = dx * cos + dy * sin, ly = -dx * sin + dy * cos;
          let u = lx / hw + ax;
          const v = ly / hh + ay;
          if (u < -0.02 || u > 1.02 || v < -0.02 || v > 1.02) continue;
          if (flip) u = 1 - u;
          sampleMip(mip, u * mip.w, v * mip.h, s);
          if (s[3] <= 0.002) continue;
          const o = (py * this.size + pxl) * 4;
          if (mode === 'shadow') {
            const k = 1 - shadow * s[3];
            this.px[o] *= k; this.px[o + 1] *= k; this.px[o + 2] *= k;
            this.nrm[o + 2] *= k;
          } else {
            const a = s[3] * opacity;
            const inv = 1 - a;
            this.px[o] = s[0] * opacity * tint[0] + this.px[o] * inv;
            this.px[o + 1] = s[1] * opacity * tint[1] + this.px[o + 1] * inv;
            this.px[o + 2] = s[2] * opacity * tint[2] + this.px[o + 2] * inv;
            this.px[o + 3] = a + this.px[o + 3] * inv;
            // the leaf's own normal, mirrored and turned with it (image space has y down)
            let ix = 0, iy = 0;
            if (nmip) {
              sampleMip(nmip, u * nmip.w, v * nmip.h, sn);
              ix = (flip ? -sn[0] : sn[0]) * opacity;
              iy = -sn[1] * opacity;
            }
            this.nrm[o] = ix * cos - iy * sin + this.nrm[o] * inv;
            this.nrm[o + 1] = -(ix * sin + iy * cos) + this.nrm[o + 1] * inv;
            this.nrm[o + 2] = a + this.nrm[o + 2] * inv;
          }
        }
      }
    };
    if (shadow > 0) pass(3, 4, 'shadow');
    pass(0, 0, 'over');
  }

  /** Anti-aliased thick polyline (round joints), e.g. a vine stem or a twig. `width` may taper to `widthEnd`. */
  stroke(points, width, color, widthEnd = width) {
    const n = points.length - 1;
    for (let i = 0; i < n; i++) {
      const [x0, y0] = points[i], [x1, y1] = points[i + 1];
      const w0 = width + (widthEnd - width) * (i / n), w1 = width + (widthEnd - width) * ((i + 1) / n);
      const r = Math.max(w0, w1) / 2 + 1.5;
      const bx0 = Math.max(this.clip.x0, Math.floor(Math.min(x0, x1) - r)), bx1 = Math.min(this.clip.x1 - 1, Math.ceil(Math.max(x0, x1) + r));
      const by0 = Math.max(this.clip.y0, Math.floor(Math.min(y0, y1) - r)), by1 = Math.min(this.clip.y1 - 1, Math.ceil(Math.max(y0, y1) + r));
      const ex = x1 - x0, ey = y1 - y0, ee = ex * ex + ey * ey || 1;
      for (let py = by0; py <= by1; py++) {
        for (let pxl = bx0; pxl <= bx1; pxl++) {
          const t = Math.max(0, Math.min(1, ((pxl + 0.5 - x0) * ex + (py + 0.5 - y0) * ey) / ee));
          const d = Math.hypot(pxl + 0.5 - (x0 + ex * t), py + 0.5 - (y0 + ey * t));
          const half = (w0 + (w1 - w0) * t) / 2;
          const a = Math.max(0, Math.min(1, half - d + 0.5));
          if (a <= 0) continue;
          const o = (py * this.size + pxl) * 4;
          // max-alpha union with itself so overlapping segments do not double up
          const cur = this.px[o + 3];
          if (a <= cur && cur > 0.99) continue;
          const inv = 1 - a;
          this.px[o] = color[0] * a + this.px[o] * inv;
          this.px[o + 1] = color[1] * a + this.px[o + 1] * inv;
          this.px[o + 2] = color[2] * a + this.px[o + 2] * inv;
          this.px[o + 3] = a + cur * inv;
          this.nrm[o] *= inv; this.nrm[o + 1] *= inv;
          this.nrm[o + 2] = a + this.nrm[o + 2] * inv;
        }
      }
    }
  }

  setCell(col, row, pad) {
    const cs = this.size / ATLAS_GRID;
    this.clip = { x0: col * cs + pad, y0: row * cs + pad, x1: (col + 1) * cs - pad, y1: (row + 1) * cs - pad };
    return { x: col * cs, y: row * cs, s: cs };
  }

  /** The twin as RGB8: R, G = normal XY (flat where nothing is drawn), B = occlusion. `strength` scales the normals. */
  toNormalRGB8(strength = 1) {
    const n = this.size * this.size;
    const out = new Uint8Array(n * 3);
    const to8 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
    for (let i = 0; i < n; i++) {
      const a = this.px[i * 4 + 3];
      let x = 0, y = 0;
      if (a > 0.02) {
        x = (this.nrm[i * 4] / a) * strength;
        y = (this.nrm[i * 4 + 1] / a) * strength;
        const l = Math.hypot(x, y);
        if (l > 0.95) { x *= 0.95 / l; y *= 0.95 / l; }
      }
      out[i * 3] = to8(0.5 + 0.5 * x);
      out[i * 3 + 1] = to8(0.5 + 0.5 * y);
      out[i * 3 + 2] = to8(a > 0.02 ? this.nrm[i * 4 + 2] : 1);
    }
    return out;
  }

  /** Straight-alpha RGBA8 with colour bled into transparent texels (no dark halos in mips). */
  toRGBA8(bleedPasses) {
    const n = this.size * this.size;
    const rgb = new Float32Array(n * 3);
    const known = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const a = this.px[i * 4 + 3];
      if (a > 0.02) {
        rgb[i * 3] = this.px[i * 4] / a;
        rgb[i * 3 + 1] = this.px[i * 4 + 1] / a;
        rgb[i * 3 + 2] = this.px[i * 4 + 2] / a;
        known[i] = 1;
      }
    }
    const w = this.size;
    let frontier = known;
    for (let pass = 0; pass < bleedPasses; pass++) {
      const next = new Uint8Array(frontier);
      for (let y = 0; y < w; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (frontier[i]) continue;
          let r = 0, g = 0, b = 0, c = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= w) continue;
              const q = ny * w + nx;
              if (frontier[q]) { r += rgb[q * 3]; g += rgb[q * 3 + 1]; b += rgb[q * 3 + 2]; c++; }
            }
          }
          if (c > 0) { rgb[i * 3] = r / c; rgb[i * 3 + 1] = g / c; rgb[i * 3 + 2] = b / c; next[i] = 1; }
        }
      }
      frontier = next;
    }
    // whatever is still unknown takes the atlas' mean foliage colour
    let mr = 0, mg = 0, mb = 0, mc = 0;
    for (let i = 0; i < n; i++) if (frontier[i]) { mr += rgb[i * 3]; mg += rgb[i * 3 + 1]; mb += rgb[i * 3 + 2]; mc++; }
    mr /= mc || 1; mg /= mc || 1; mb /= mc || 1;
    const out = new Uint8Array(n * 4);
    const to8 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
    for (let i = 0; i < n; i++) {
      const k = frontier[i];
      out[i * 4] = to8(k ? rgb[i * 3] : mr);
      out[i * 4 + 1] = to8(k ? rgb[i * 3 + 1] : mg);
      out[i * 4 + 2] = to8(k ? rgb[i * 3 + 2] : mb);
      out[i * 4 + 3] = to8(this.px[i * 4 + 3]);
    }
    return out;
  }
}

// ---------------------------------------------------------------- compositions

const TAU = Math.PI * 2;
const lerp = (a, b, t) => a + (b - a) * t;
const pick = (arr, r) => arr[Math.min(arr.length - 1, Math.floor(r() * arr.length))];

/** A wandering vine: returns points and tangent angles. */
function vinePath(r, x0, y0, angle, length, wobble, steps = 26) {
  const pts = [[x0, y0]];
  let a = angle, x = x0, y = y0;
  const step = length / steps;
  for (let i = 0; i < steps; i++) {
    a += (r() - 0.5) * wobble;
    x += Math.cos(a) * step;
    y += Math.sin(a) * step;
    pts.push([x, y]);
  }
  return pts;
}

function ivyAlong(canvas, r, ivy, pts, leafHeight, density, spread) {
  const stem = [0.2, 0.13, 0.07];
  canvas.stroke(pts, 5.5, stem, 2.5);
  let side = r() < 0.5 ? 1 : -1;
  for (let i = 1; i < pts.length; i++) {
    if (r() > density) continue;
    const [x, y] = pts[i];
    const [px, py] = pts[i - 1];
    const dir = Math.atan2(y - py, x - px);
    side = -side;
    // the leaf's stalk leaves the vine sideways; leaves hang with their tip downward-ish
    const out = dir + side * (Math.PI / 2) * lerp(0.55, 1.05, r());
    const len = spread * lerp(0.35, 1, r());
    const lx = x + Math.cos(out) * len, ly = y + Math.sin(out) * len;
    canvas.stroke([[x, y], [lx, ly]], 3, stem, 1.6);
    const hgt = leafHeight * lerp(0.62, 1.12, r());
    const g = lerp(0.78, 1.08, r());
    // sprite "up" (tip) points away from the stalk: rotate so the anchor (bottom centre) sits at the stalk end
    canvas.blit(pick(ivy, r), { x: lx, y: ly, angle: out + Math.PI / 2 + (r() - 0.5) * 0.7, height: hgt, ax: 0.5, ay: 0.94, tint: [g * lerp(0.86, 1.02, r()), g, g * lerp(0.8, 1, r())], shadow: 0.42, flip: r() < 0.5 });
  }
}

function composeIvyPatch(canvas, r, ivy, col, row, dense) {
  const c = canvas.setCell(col, row, 8);
  const cx = c.x + c.s / 2, cy = c.y + c.s / 2;
  // an irregular blob: the patch never touches the cell edge, so cards show no straight cuts
  const lobes = [r() * TAU, r() * TAU, r() * TAU];
  const blob = (ang) => c.s * (0.3 + 0.045 * Math.sin(ang * 2 + lobes[0]) + 0.035 * Math.sin(ang * 3 + lobes[1]) + 0.02 * Math.sin(ang * 5 + lobes[2]));
  const inside = (x, y, shrink) => Math.hypot(x - cx, y - cy) < blob(Math.atan2(y - cy, x - cx)) * shrink;
  const vines = dense ? 5 : 3;
  for (let v = 0; v < vines; v++) {
    const a0 = r() * TAU;
    const x0 = cx + Math.cos(a0) * blob(a0) * 0.75, y0 = cy + Math.sin(a0) * blob(a0) * 0.75;
    const pts = vinePath(r, x0, y0, a0 + Math.PI + (r() - 0.5) * 0.9, c.s * lerp(0.4, 0.55, r()), 0.5).filter(([x, y]) => inside(x, y, 0.86));
    if (pts.length > 3) ivyAlong(canvas, r, ivy, pts, c.s * (dense ? 0.2 : 0.18), dense ? 0.95 : 0.8, c.s * 0.06);
  }
  // fill-in leaves so the patch reads as a mass
  const extra = dense ? 46 : 20;
  for (let i = 0; i < extra; i++) {
    const ang = r() * TAU, rad = Math.sqrt(r()) * blob(ang) * 0.9;
    const x = cx + Math.cos(ang) * rad, y = cy + Math.sin(ang) * rad;
    const g = lerp(0.74, 1.06, r());
    // leaves hang tip-down, fanning outward a little
    canvas.blit(pick(ivy, r), { x, y, angle: Math.PI + (r() - 0.5) * 1.7, height: c.s * lerp(0.13, 0.21, r()), ax: 0.5, ay: 0.5, tint: [g * 0.94, g, g * 0.88], shadow: 0.45, flip: r() < 0.5 });
  }
}

function composeIvyStrand(canvas, r, ivy, col, row, strands) {
  const c = canvas.setCell(col, row, 8);
  for (let v = 0; v < strands; v++) {
    const x0 = c.x + c.s * lerp(0.22, 0.78, (v + r() * 0.8) / strands);
    const pts = vinePath(r, x0, c.y + 10, Math.PI / 2 + (r() - 0.5) * 0.25, c.s * lerp(0.6, 0.93, r()), 0.34, 30);
    ivyAlong(canvas, r, ivy, pts, c.s * 0.17, 0.78, c.s * 0.07);
  }
}

function composeGrass(canvas, r, blades, heads, col, row, { count, seedHeads, dryness }) {
  const c = canvas.setCell(col, row, 6);
  const baseX = c.x + c.s / 2, baseY = c.y + c.s - 8;
  const items = [];
  for (let i = 0; i < count; i++) {
    const t = (i + r()) / count;
    const spreadA = (t - 0.5) * 1.5 + (r() - 0.5) * 0.3; // radians from vertical
    items.push({ kind: 'blade', a: spreadA, h: c.s * lerp(0.42, 0.9, r()) * (1 - Math.abs(spreadA) * 0.28), x: baseX + (t - 0.5) * c.s * 0.34 + (r() - 0.5) * 14 });
  }
  for (let i = 0; i < seedHeads; i++) {
    const a = (r() - 0.5) * 0.7;
    items.push({ kind: 'head', a, h: c.s * lerp(0.78, 0.96, r()), x: baseX + (r() - 0.5) * c.s * 0.26 });
  }
  // back to front: tall first so short blades overlap their bases
  items.sort((p, q) => q.h - p.h);
  for (const it of items) {
    const dry = Math.min(1, Math.max(0, dryness + (r() - 0.5) * 0.5));
    // green blade → straw: lift red, drop blue
    const tint = it.kind === 'head' ? [1.06, 1.0, 0.86] : [lerp(0.92, 1.5, dry), lerp(1.0, 1.12, dry), lerp(0.9, 0.62, dry)];
    const shade = lerp(0.72, 1.05, r());
    canvas.blit(pick(it.kind === 'head' ? heads : blades, r), { x: it.x, y: baseY, angle: it.a, height: it.h, ax: 0.5, ay: 0.985, tint: tint.map((v) => v * shade), shadow: 0.22, flip: r() < 0.5 });
  }
}

function composeLitter(canvas, r, leaves, col, row, { count, radius, spread = 0.75 }) {
  const c = canvas.setCell(col, row, 8);
  const cx = c.x + c.s / 2, cy = c.y + c.s / 2;
  for (let i = 0; i < count; i++) {
    // denser toward the middle, a few strays near the rim (`spread` 0.5 = even, lower = looser)
    const rad = Math.pow(r(), spread) * radius * c.s;
    const ang = r() * TAU;
    const x = cx + Math.cos(ang) * rad, y = cy + Math.sin(ang) * rad * 0.92;
    const v = lerp(0.62, 1.12, r());
    const warm = r();
    // russet → ochre → dull brown, as beech litter is
    const tint = [v * lerp(0.95, 1.18, warm), v * lerp(0.86, 1.08, warm), v * lerp(0.7, 0.86, warm)];
    canvas.blit(pick(leaves, r), { x, y, angle: r() * TAU, height: c.s * lerp(0.2, 0.31, r()), ax: 0.5, ay: 0.5, tint, shadow: 0.5, flip: r() < 0.5 });
  }
}

function composeTwigs(canvas, r, leaves, col, row) {
  const c = canvas.setCell(col, row, 8);
  const bark = [0.19, 0.14, 0.1];
  for (let t = 0; t < 4; t++) {
    const x0 = c.x + c.s * lerp(0.12, 0.3, r()), y0 = c.y + c.s * lerp(0.2, 0.8, r());
    const pts = vinePath(r, x0, y0, (r() - 0.5) * 0.9, c.s * lerp(0.5, 0.72, r()), 0.3, 14);
    canvas.stroke(pts, lerp(5, 8, r()), bark.map((v) => v * lerp(0.8, 1.2, r())), 2);
    for (let s = 3; s < pts.length - 1; s += 3) {
      if (r() < 0.45) continue;
      const [x, y] = pts[s];
      const a = Math.atan2(pts[s + 1][1] - y, pts[s + 1][0] - x) + (r() < 0.5 ? 1 : -1) * lerp(0.5, 1.0, r());
      const side = vinePath(r, x, y, a, c.s * lerp(0.08, 0.2, r()), 0.5, 6);
      canvas.stroke(side, 3.2, bark, 1.4);
    }
  }
  for (let i = 0; i < 5; i++) {
    const v = lerp(0.6, 1.0, r());
    canvas.blit(pick(leaves, r), { x: c.x + c.s * lerp(0.2, 0.8, r()), y: c.y + c.s * lerp(0.2, 0.8, r()), angle: r() * TAU, height: c.s * lerp(0.16, 0.22, r()), ax: 0.5, ay: 0.5, tint: [v * 1.05, v * 0.94, v * 0.76], shadow: 0.4 });
  }
}

/**
 * @param {{ ivy: {color: string, opacity: string}, leaves: {color: string, opacity: string}, blades: {color: string, opacity: string}, heads: {color: string, opacity: string} }} sources
 * @returns {{ rgba: Uint8Array, size: number, layout: object }}
 */
export function composeFoliageAtlas(sources, seed = 20261221) {
  const ivy = extractSprites(sources.ivy.color, sources.ivy.opacity, 20000, sources.ivy.normal);
  const leaves = extractSprites(sources.leaves.color, sources.leaves.opacity, 20000, sources.leaves.normal);
  const blades = extractSprites(sources.blades.color, sources.blades.opacity, 3000, sources.blades.normal);
  const heads = extractSprites(sources.heads.color, sources.heads.opacity, 6000, sources.heads.normal);
  if (ivy.length < 4 || leaves.length < 4 || blades.length < 6 || heads.length < 2) {
    throw new Error(`foliage atlas: unexpected sprite counts ivy=${ivy.length} leaves=${leaves.length} blades=${blades.length} heads=${heads.length}`);
  }
  const canvas = new Canvas(ATLAS_SIZE);
  const r = rng(seed);

  composeIvyPatch(canvas, r, ivy, 0, 0, true);
  composeIvyPatch(canvas, r, ivy, 1, 0, false);
  composeIvyStrand(canvas, r, ivy, 2, 0, 3);
  composeIvyStrand(canvas, r, ivy, 3, 0, 2);

  composeGrass(canvas, r, blades, heads, 0, 1, { count: 26, seedHeads: 0, dryness: 0.15 });
  composeGrass(canvas, r, blades, heads, 1, 1, { count: 18, seedHeads: 0, dryness: 0.4 });
  composeGrass(canvas, r, blades, heads, 2, 1, { count: 16, seedHeads: 3, dryness: 0.5 });
  composeGrass(canvas, r, blades, heads, 3, 1, { count: 20, seedHeads: 2, dryness: 0.9 });

  composeLitter(canvas, r, leaves, 0, 2, { count: 30, radius: 0.36 });
  composeLitter(canvas, r, leaves, 1, 2, { count: 16, radius: 0.36, spread: 0.55 });
  composeLitter(canvas, r, leaves, 2, 2, { count: 5, radius: 0.3, spread: 0.45 });
  composeLitter(canvas, r, leaves, 3, 2, { count: 9, radius: 0.34, spread: 0.5 });

  {
    const c = canvas.setCell(0, 3, 8);
    canvas.blit(leaves[0], { x: c.x + c.s / 2, y: c.y + c.s / 2, angle: 0.2, height: c.s * 0.84, ax: 0.5, ay: 0.5 });
  }
  {
    const c = canvas.setCell(1, 3, 8);
    canvas.blit(leaves[Math.min(3, leaves.length - 1)], { x: c.x + c.s / 2, y: c.y + c.s / 2, angle: -0.5, height: c.s * 0.8, ax: 0.5, ay: 0.5, tint: [1.08, 1.0, 0.8] });
  }
  {
    // a third single leaf: another scan, curled the other way and a shade paler
    const c = canvas.setCell(2, 3, 8);
    canvas.blit(leaves[Math.min(leaves.length - 1, 6)], { x: c.x + c.s / 2, y: c.y + c.s / 2, angle: 2.2, height: c.s * 0.8, ax: 0.5, ay: 0.5, tint: [1.0, 0.98, 0.9], flip: true });
  }
  composeTwigs(canvas, r, leaves, 3, 3);

  const layout = {
    size: ATLAS_SIZE,
    grid: ATLAS_GRID,
    /** row 0 is the top of the image */
    cells: ATLAS_CELLS,
    sprites: { ivy: ivy.length, leaves: leaves.length, blades: blades.length, heads: heads.length },
    seed,
  };
  return { rgba: canvas.toRGBA8(24), normal: canvas.toNormalRGB8(1.35), size: ATLAS_SIZE, layout };
}

/** Writes foliage_{2k,1k}.webp, foliage_nor_{2k,1k}.jpg and foliage_layout.json into `outDir`. */
export function bakeFoliageAtlas(sources, outDir, { seed, tmpDir } = {}) {
  mkdirSync(outDir, { recursive: true });
  const { rgba, normal, size, layout } = composeFoliageAtlas(sources, seed);
  const tmp = tmpDir ?? outDir;
  mkdirSync(tmp, { recursive: true });
  const png2k = join(tmp, 'foliage_2k.tmp.png');
  const png1k = join(tmp, 'foliage_1k.tmp.png');
  encodePng(rgba, size, size, png2k);
  // box-filter the straight-alpha image (colour is bled, so no dark fringes appear)
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', png2k, '-vf', 'scale=1024:1024:flags=area', '-pix_fmt', 'rgba', png1k]);
  const out = {};
  for (const [res, png, q] of [['2k', png2k, 86], ['1k', png1k, 86]]) {
    const file = join(outDir, `foliage_${res}.webp`);
    execFileSync('cwebp', ['-quiet', '-q', String(q), '-alpha_q', '92', '-m', '6', '-exact', '-mt', png, '-o', file]);
    rmSync(png);
    out[res] = file;
  }
  // the twin: linear data, 4:4:4 so the two normal channels are not smeared into each other
  const normals = { '2k': join(outDir, 'foliage_nor_2k.jpg'), '1k': join(outDir, 'foliage_nor_1k.jpg') };
  encodeRgb(normal, size, size, normals['2k'], ['-pix_fmt', 'yuvj444p', '-q:v', '4']);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', normals['2k'], '-vf', 'scale=1024:1024:flags=area', '-pix_fmt', 'yuvj444p', '-q:v', '4', normals['1k']]);
  const layoutFile = join(outDir, 'foliage_layout.json');
  writeFileSync(layoutFile, JSON.stringify(layout, null, 2) + '\n');
  return { files: out, normals, layoutFile, layout };
}

// ---------------------------------------------------------------- CLI

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const src = val('--src'), out = val('--out');
  if (!src || !out) {
    console.error('usage: bake-foliage-atlas.mjs --src <dir with <Id>/x2k/*_Color.jpg> --out <dir>');
    process.exit(2);
  }
  const pair = (id) => ({ color: join(src, id, 'x2k', `${id}_2K-JPG_Color.jpg`), opacity: join(src, id, 'x2k', `${id}_2K-JPG_Opacity.jpg`), normal: join(src, id, 'x2k', `${id}_2K-JPG_NormalGL.jpg`) });
  const res = bakeFoliageAtlas({ ivy: pair('LeafSet017'), leaves: pair('LeafSet011'), blades: pair('Foliage001'), heads: pair('Foliage002') }, out);
  console.log(JSON.stringify(res, null, 2));
}
