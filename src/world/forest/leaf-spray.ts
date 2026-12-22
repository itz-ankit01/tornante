/**
 * Beech leaf-spray atlas (pure pixel maths): composes flat twig sprays of small leaves from the
 * LeafSet007 leaf photos, fills the colour under transparent texels (no dark fringes), and builds
 * an alpha-coverage-preserving mip chain so alpha-tested canopy cards keep their density at a
 * distance instead of thinning out.
 *
 * All buffers are RGBA8 rows bottom-up (row 0 = v 0), ready for a DataTexture with flipY = false.
 */
import { createRng } from '../noise';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA8, straight (not premultiplied) alpha, row 0 = bottom (v = 0) */
  data: Uint8Array;
}

/** A leaf in the source atlas, normalised [0, 1] image coordinates with y down (as the photo). */
export interface LeafRect {
  /** petiole end (where the leaf attaches) */
  stem: readonly [number, number];
  /** leaf tip */
  tip: readonly [number, number];
  /** half the leaf's width relative to its stem→tip length */
  halfWidth: number;
}

/** The six leaves of ambientCG LeafSet007 (all lie stem-left, tip-right). */
export const LEAFSET007_LEAVES: readonly LeafRect[] = [
  { stem: [30 / 1024, 230 / 1024], tip: [505 / 1024, 205 / 1024], halfWidth: 0.24 },
  { stem: [518 / 1024, 191 / 1024], tip: [988 / 1024, 198 / 1024], halfWidth: 0.24 },
  { stem: [30 / 1024, 562 / 1024], tip: [493 / 1024, 541 / 1024], halfWidth: 0.25 },
  { stem: [537 / 1024, 574 / 1024], tip: [956 / 1024, 528 / 1024], halfWidth: 0.27 },
  { stem: [74 / 1024, 862 / 1024], tip: [519 / 1024, 845 / 1024], halfWidth: 0.23 },
  { stem: [542 / 1024, 852 / 1024], tip: [975 / 1024, 822 / 1024], halfWidth: 0.24 },
];

/** Source leaf photos as straight-alpha RGBA rows. `topDown` = row 0 is the top of the photo. */
export interface LeafSource {
  width: number;
  height: number;
  color: Uint8ClampedArray | Uint8Array; // RGBA
  alpha: Uint8ClampedArray | Uint8Array; // RGBA, opacity in R
  topDown: boolean;
}

export interface SprayAtlasOptions {
  /** atlas size in texels (square, power of two) */
  size: number;
  /** sprays per side (2 → 4 sprays) */
  grid: number;
  seed: number;
  leaves?: readonly LeafRect[];
}

export interface SprayAtlas {
  /** sprays per side */
  grid: number;
  image: RgbaImage;
  /** mip chain including level 0 */
  mips: RgbaImage[];
  /** mean linear-ish colour of the leaves (sRGB 0..1), for recolouring */
  meanColor: [number, number, number];
  /** fraction of texels covered (alpha ≥ 0.5) at level 0 */
  coverage: number;
}

/** Bilinear sample of the source at normalised (u, v) with y down. */
function sampleSource(src: LeafSource, u: number, v: number, out: Float32Array): void {
  const x = u * src.width - 0.5;
  const yDown = v * src.height - 0.5;
  const y = src.topDown ? yDown : src.height - 1 - yDown;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const xi = x0 + i, yi = y0 + j;
      if (xi < 0 || yi < 0 || xi >= src.width || yi >= src.height) continue;
      const w = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
      const o = (yi * src.width + xi) * 4;
      // erode the photo's soft edge slightly: its rim carries the white studio background
      const a = Math.min(1, Math.max(0, (src.alpha[o]! / 255 - 0.3) / 0.6));
      out[0] += src.color[o]! * a * w;
      out[1] += src.color[o + 1]! * a * w;
      out[2] += src.color[o + 2]! * a * w;
      out[3] += a * w;
    }
  }
}

interface Placement { x: number; y: number; angle: number; length: number; leaf: number; tone: number }

/**
 * Lays out one beech spray in a unit cell (x right, y up, origin bottom centre): a gently curved
 * main twig with alternating side shoots fanning out (beech sprays are flat and broad), leaves
 * alternating along every twig (distichous), filling roughly half the cell.
 */
function sprayLayout(rng: () => number, density: number): { leaves: Placement[]; twigs: [number, number, number, number, number][] } {
  const leaves: Placement[] = [];
  const twigs: [number, number, number, number, number][] = [];
  const bend = (rng() - 0.5) * 0.5;
  const mainLen = 0.84 + rng() * 0.08;
  const mainAt = (t: number): [number, number, number] => {
    const ang = Math.PI / 2 + bend * (t - 0.3);
    return [0.5 + Math.sin(t * Math.PI * 0.9) * bend * 0.16, 0.03 + t * mainLen, ang];
  };
  for (let i = 0; i < 12; i++) {
    const a = mainAt(i / 12), b = mainAt((i + 1) / 12);
    twigs.push([a[0], a[1], b[0], b[1], 0.0045 - i * 0.00022]);
  }
  const addLeavesAlong = (x0: number, y0: number, ang: number, len: number, n: number, scale: number): void => {
    for (let k = 0; k < n; k++) {
      const t = (k + 0.55) / (n + 0.2);
      const side = k % 2 === 0 ? 1 : -1;
      const px = x0 + Math.cos(ang) * len * t, py = y0 + Math.sin(ang) * len * t;
      const leafAng = ang + side * (0.55 + rng() * 0.55);
      const size = scale * (0.8 + 0.3 * Math.sin(Math.PI * Math.min(1, t * 1.05))) * (0.85 + rng() * 0.3);
      leaves.push({ x: px, y: py, angle: leafAng, length: size, leaf: Math.floor(rng() * 6), tone: 0.8 + rng() * 0.32 });
    }
  };
  const shoots = 7 + Math.floor(rng() * 3);
  for (let s = 0; s < shoots; s++) {
    const t = 0.1 + (s / shoots) * 0.8;
    const [x, y, ang] = mainAt(t);
    const side = s % 2 === 0 ? 1 : -1;
    const sAng = ang + side * (0.75 + rng() * 0.4);
    // the fan widens toward the middle of the spray
    const sLen = (0.3 + rng() * 0.14) * (0.75 + 0.5 * Math.sin(Math.PI * Math.min(1, t * 1.2)));
    twigs.push([x, y, x + Math.cos(sAng) * sLen, y + Math.sin(sAng) * sLen, 0.0028]);
    addLeavesAlong(x, y, sAng, sLen, Math.round((5 + rng() * 3) * density), 0.15);
  }
  addLeavesAlong(0.5, 0.05, Math.PI / 2 + bend * 0.2, mainLen, Math.round(10 * density), 0.155);
  return { leaves, twigs };
}

/** Composes the spray atlas and its coverage-preserving mips. */
export function composeSprayAtlas(src: LeafSource, opts: SprayAtlasOptions): SprayAtlas {
  const { size, grid } = opts;
  const rects = opts.leaves ?? LEAFSET007_LEAVES;
  const cell = size / grid;
  const acc = new Float32Array(size * size * 4); // premultiplied rgb + alpha
  const rng = createRng(opts.seed);
  const s = new Float32Array(4);
  let meanR = 0, meanG = 0, meanB = 0, meanW = 0;

  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const { leaves, twigs } = sprayLayout(rng, 1.55);
      const ox = gx * cell, oy = gy * cell;
      // twigs: thin brown capsules
      for (const [x0, y0, x1, y1, w] of twigs) {
        const ax = ox + x0 * cell, ay = oy + y0 * cell, bx = ox + x1 * cell, by = oy + y1 * cell;
        const r = Math.max(0.9, w * cell);
        const minX = Math.max(ox, Math.floor(Math.min(ax, bx) - r - 1)), maxX = Math.min(ox + cell - 1, Math.ceil(Math.max(ax, bx) + r + 1));
        const minY = Math.max(oy, Math.floor(Math.min(ay, by) - r - 1)), maxY = Math.min(oy + cell - 1, Math.ceil(Math.max(ay, by) + r + 1));
        const ex = bx - ax, ey = by - ay, ee = ex * ex + ey * ey || 1;
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            const px = x + 0.5, py = y + 0.5;
            const t = Math.min(1, Math.max(0, ((px - ax) * ex + (py - ay) * ey) / ee));
            const d = Math.hypot(px - (ax + ex * t), py - (ay + ey * t));
            const a = Math.min(1, Math.max(0, r - d + 0.5));
            if (a <= 0) continue;
            const o = (y * size + x) * 4;
            const inv = 1 - a;
            acc[o] = acc[o]! * inv + 92 * a; acc[o + 1] = acc[o + 1]! * inv + 70 * a; acc[o + 2] = acc[o + 2]! * inv + 48 * a; acc[o + 3] = acc[o + 3]! * inv + a;
          }
        }
      }
      // leaves: affine-mapped from the photo, composited "over" in order
      for (const p of leaves) {
        const rect = rects[p.leaf % rects.length]!;
        const sdx = rect.tip[0] - rect.stem[0], sdy = rect.tip[1] - rect.stem[1];
        const srcLen = Math.hypot(sdx * src.width, sdy * src.height);
        const srcAng = Math.atan2(sdy * src.height, sdx * src.width); // y down
        const len = p.length * cell; // target pixels from stem to tip
        const scale = srcLen / len;
        const halfW = rect.halfWidth * len * 1.15;
        const cx = ox + p.x * cell, cy = oy + p.y * cell;
        const ca = Math.cos(p.angle), sa = Math.sin(p.angle);
        // bounding box of the leaf quad in target pixels
        const corners = [[0, -halfW], [0, halfW], [len, -halfW], [len, halfW]].map(([u, w]) => [cx + ca * u! - sa * w!, cy + sa * u! + ca * w!]);
        const minX = Math.max(ox, Math.floor(Math.min(...corners.map((c) => c[0]!)))), maxX = Math.min(ox + cell - 1, Math.ceil(Math.max(...corners.map((c) => c[0]!))));
        const minY = Math.max(oy, Math.floor(Math.min(...corners.map((c) => c[1]!)))), maxY = Math.min(oy + cell - 1, Math.ceil(Math.max(...corners.map((c) => c[1]!))));
        const cs = Math.cos(srcAng), sn = Math.sin(srcAng);
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            // target → leaf frame (u along stem→tip, w across)
            const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
            const u = dx * ca + dy * sa, w = -dx * sa + dy * ca;
            if (u < -2 || u > len + 2 || Math.abs(w) > halfW + 2) continue;
            // leaf frame → source pixels (source y is down, target y is up: mirror w)
            const su = u * scale, sw = -w * scale;
            const spx = rect.stem[0] * src.width + su * cs - sw * sn;
            const spy = rect.stem[1] * src.height + su * sn + sw * cs;
            sampleSource(src, spx / src.width, spy / src.height, s);
            const a = s[3]!;
            if (a <= 0.002) continue;
            const o = (y * size + x) * 4;
            const inv = 1 - a;
            acc[o] = acc[o]! * inv + s[0]! * p.tone;
            acc[o + 1] = acc[o + 1]! * inv + s[1]! * p.tone;
            acc[o + 2] = acc[o + 2]! * inv + s[2]! * p.tone;
            acc[o + 3] = acc[o + 3]! * inv + a;
            meanR += s[0]!; meanG += s[1]!; meanB += s[2]!; meanW += a;
          }
        }
      }
    }
  }

  // un-premultiply into RGBA8
  const data = new Uint8Array(size * size * 4);
  let covered = 0;
  for (let i = 0; i < size * size; i++) {
    const a = acc[i * 4 + 3]!;
    if (a > 0.004) {
      data[i * 4] = Math.min(255, Math.round(acc[i * 4]! / a));
      data[i * 4 + 1] = Math.min(255, Math.round(acc[i * 4 + 1]! / a));
      data[i * 4 + 2] = Math.min(255, Math.round(acc[i * 4 + 2]! / a));
    }
    data[i * 4 + 3] = Math.round(Math.min(1, a) * 255);
    if (a >= 0.5) covered++;
  }
  const mean: [number, number, number] = meanW > 0 ? [meanR / meanW / 255, meanG / meanW / 255, meanB / meanW / 255] : [0.8, 0.7, 0.2];
  const image: RgbaImage = { width: size, height: size, data };
  fillTransparentColor(image, mean);
  return { grid, image, mips: buildCoverageMips(image, 0.5), meanColor: mean, coverage: covered / (size * size) };
}

/**
 * Gives transparent texels a plausible colour: the mean leaf colour, then two dilation passes
 * from covered neighbours, so bilinear filtering and mips never pull black into the edges.
 */
export function fillTransparentColor(img: RgbaImage, mean: readonly [number, number, number]): void {
  const { width: w, height: h, data } = img;
  const valid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (data[i * 4 + 3]! >= 8) valid[i] = 1;
    else { data[i * 4] = Math.round(mean[0] * 255); data[i * 4 + 1] = Math.round(mean[1] * 255); data[i * 4 + 2] = Math.round(mean[2] * 255); }
  }
  for (let pass = 0; pass < 2; pass++) {
    const next = valid.slice();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (valid[i]) continue;
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const j = yy * w + xx;
            if (!valid[j]) continue;
            r += data[j * 4]!; g += data[j * 4 + 1]!; b += data[j * 4 + 2]!; n++;
          }
        }
        if (n) { data[i * 4] = Math.round(r / n); data[i * 4 + 1] = Math.round(g / n); data[i * 4 + 2] = Math.round(b / n); next[i] = 1; }
      }
    }
    valid.set(next);
  }
}

/** Fraction of texels with alpha ≥ `ref`. */
export function alphaCoverage(img: RgbaImage, ref: number): number {
  const t = ref * 255;
  let n = 0;
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i]! >= t) n++;
  return n / (img.width * img.height);
}

/**
 * Mip chain (level 0 included) with alpha-weighted colour averaging and per-level alpha scaling
 * that keeps the alpha-test coverage of level 0 (Castaño's coverage-preserving mipmaps).
 */
export function buildCoverageMips(base: RgbaImage, ref: number): RgbaImage[] {
  const mips: RgbaImage[] = [base];
  const target = alphaCoverage(base, ref);
  let prev = base;
  while (prev.width > 1 || prev.height > 1) {
    const w = Math.max(1, prev.width >> 1), h = Math.max(1, prev.height >> 1);
    const data = new Uint8Array(w * h * 4);
    const alphaF = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, a = 0, cr = 0, cg = 0, cb = 0, n = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = Math.min(prev.width - 1, x * 2 + dx), sy = Math.min(prev.height - 1, y * 2 + dy);
            const o = (sy * prev.width + sx) * 4;
            const pa = prev.data[o + 3]! / 255;
            r += prev.data[o]! * pa; g += prev.data[o + 1]! * pa; b += prev.data[o + 2]! * pa; a += pa;
            cr += prev.data[o]!; cg += prev.data[o + 1]!; cb += prev.data[o + 2]!; n++;
          }
        }
        const o = (y * w + x) * 4;
        if (a > 1e-4) { data[o] = Math.round(r / a); data[o + 1] = Math.round(g / a); data[o + 2] = Math.round(b / a); }
        else { data[o] = Math.round(cr / n); data[o + 1] = Math.round(cg / n); data[o + 2] = Math.round(cb / n); }
        alphaF[y * w + x] = a / n;
      }
    }
    // scale alpha so the fraction ≥ ref matches the base coverage
    let scale = 1;
    if (target > 0 && w * h >= 4) {
      const sorted = Float32Array.from(alphaF).sort();
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((1 - target) * sorted.length)));
      const thr = sorted[idx]!;
      if (thr > 1e-3) scale = Math.min(4, Math.max(0.25, ref / thr));
    }
    for (let i = 0; i < w * h; i++) data[i * 4 + 3] = Math.round(Math.min(1, alphaF[i]! * scale) * 255);
    const img = { width: w, height: h, data };
    mips.push(img);
    prev = img;
  }
  return mips;
}
