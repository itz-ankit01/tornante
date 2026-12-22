/**
 * The sign-face atlas: every plate the plan needs, drawn once on a canvas in our own artwork
 * following generic international conventions (red-bordered warning triangles, black-and-white
 * chevron boards, plain advisory plates, kilometre markers) plus the faces of the delineator
 * posts and their reflectors. No third-party artwork or fonts: symbols and numerals are stroked
 * paths defined here.
 *
 * Layout (which cell goes where) is pure and unit-tested; drawing needs a 2D canvas (browser).
 * The texture is RGBA: RGB = colour (sRGB), A = retroreflection (0 plain … ~0.35 sign sheeting …
 * 1 prismatic reflector), merged from two canvases so colour is never premultiplied away.
 */
import type { SignPlate } from './types';

export interface AtlasRect { x: number; y: number; w: number; h: number }
export interface UvRect { u0: number; v0: number; u1: number; v1: number }

export interface SignAtlasLayout {
  size: number;
  /** pixel rectangles, y down from the top of the image */
  cells: Map<string, AtlasRect>;
}

/** Pixel size of a cell by the first part of its key. */
const CELL_SIZE: Record<string, readonly [number, number]> = {
  curve: [384, 336],
  doubleBend: [384, 336],
  chevron: [256, 256],
  advisory: [320, 160],
  marker: [160, 224],
  delinNear: [72, 576],
  delinFar: [72, 576],
  delinBack: [72, 576],
  reflRed: [96, 96],
  reflWhite: [96, 96],
};

/** Cells every atlas carries, whatever the plan. */
export const FIXED_CELLS = ['delinNear', 'delinFar', 'delinBack', 'reflRed', 'reflWhite'] as const;

/** Atlas key of a plate. Directional plates differ by turn, valued plates by value. */
export function plateKey(plate: Pick<SignPlate, 'kind' | 'turn' | 'value'>): string {
  switch (plate.kind) {
    case 'curve':
    case 'doubleBend':
    case 'chevron':
      return `${plate.kind}:${plate.turn >= 0 ? 'L' : 'R'}`;
    case 'advisory':
    case 'marker':
      return `${plate.kind}:${plate.value}`;
  }
}

/** Shelf-packs the cells for `keys` (plus the fixed ones) into a square atlas, growing it if needed. */
export function layoutSignAtlas(keys: Iterable<string>, pad = 6): SignAtlasLayout {
  const unique = [...new Set<string>([...FIXED_CELLS, ...keys])];
  const items = unique.map((key) => {
    const size = CELL_SIZE[key.split(':')[0]!];
    if (!size) throw new Error(`sign atlas: unknown cell "${key}"`);
    return { key, w: size[0], h: size[1] };
  });
  // tallest first, stable for equal heights so the layout is deterministic
  items.sort((a, b) => b.h - a.h || a.key.localeCompare(b.key));
  for (let size = 1024; size <= 8192; size *= 2) {
    const cells = new Map<string, AtlasRect>();
    let x = pad, y = pad, shelf = 0, ok = true;
    for (const it of items) {
      if (x + it.w + pad > size) { x = pad; y += shelf + pad; shelf = 0; }
      if (y + it.h + pad > size) { ok = false; break; }
      cells.set(it.key, { x, y, w: it.w, h: it.h });
      x += it.w + pad;
      shelf = Math.max(shelf, it.h);
    }
    if (ok) return { size, cells };
  }
  throw new Error('sign atlas: too many cells');
}

/** UV rectangle of a cell (v = 0 at the bottom), inset half a texel. */
export function cellUv(layout: SignAtlasLayout, key: string): UvRect {
  const r = layout.cells.get(key);
  if (!r) throw new Error(`sign atlas: no cell "${key}"`);
  const t = 0.5 / layout.size;
  return { u0: r.x / layout.size + t, u1: (r.x + r.w) / layout.size - t, v0: 1 - (r.y + r.h) / layout.size + t, v1: 1 - r.y / layout.size - t };
}

// ---------------------------------------------------------------- artwork

const INK = '#16171a';
const WHITE = '#f2f1ea';
const RED = '#c21f24';
const SHEET = 0.34; // retroreflection of sign sheeting
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Both canvases at once: `c` takes colour, `m` the retro mask (grey = strength). */
interface Pen { c: Ctx; m: Ctx }

const grey = (v: number): string => {
  const g = Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgb(${g},${g},${g})`;
};

function roundedPolygon(ctx: Ctx, pts: readonly (readonly [number, number])[], radius: number): void {
  ctx.beginPath();
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]!, p1 = pts[i]!, p2 = pts[(i + 1) % n]!;
    const d0 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), d2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const r = Math.min(radius, d0 / 2, d2 / 2);
    const a: [number, number] = [p1[0] + ((p0[0] - p1[0]) / d0) * r, p1[1] + ((p0[1] - p1[1]) / d0) * r];
    if (i === 0) ctx.moveTo(a[0], a[1]); else ctx.lineTo(a[0], a[1]);
    ctx.arcTo(p1[0], p1[1], p2[0], p2[1], r);
  }
  ctx.closePath();
}

function fillBoth(pen: Pen, color: string, retro: number, path: (ctx: Ctx) => void): void {
  pen.c.fillStyle = color;
  path(pen.c);
  pen.c.fill();
  pen.m.fillStyle = grey(retro);
  path(pen.m);
  pen.m.fill();
}

function strokeBoth(pen: Pen, color: string, retro: number, width: number, path: (ctx: Ctx) => void): void {
  for (const [ctx, style] of [[pen.c, color], [pen.m, grey(retro)]] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    path(ctx);
    ctx.stroke();
  }
}

/** Numerals 0–9 as stroked paths in a box 1 wide × 1.5 high (origin top-left), our own shapes. */
function digitPath(ctx: Ctx, digit: number, x: number, y: number, s: number): void {
  const X = (u: number): number => x + u * s, Y = (v: number): number => y + v * s;
  ctx.beginPath();
  switch (digit) {
    case 0:
      ctx.ellipse(X(0.5), Y(0.75), 0.36 * s, 0.63 * s, 0, 0, Math.PI * 2);
      break;
    case 1:
      ctx.moveTo(X(0.2), Y(0.42)); ctx.lineTo(X(0.56), Y(0.12)); ctx.lineTo(X(0.56), Y(1.38));
      break;
    case 2:
      ctx.moveTo(X(0.14), Y(0.46));
      ctx.bezierCurveTo(X(0.14), Y(0.02), X(0.86), Y(0.02), X(0.86), Y(0.46));
      ctx.bezierCurveTo(X(0.86), Y(0.78), X(0.3), Y(1.0), X(0.14), Y(1.38));
      ctx.lineTo(X(0.88), Y(1.38));
      break;
    case 3:
      ctx.moveTo(X(0.16), Y(0.34));
      ctx.bezierCurveTo(X(0.24), Y(0.02), X(0.84), Y(0.04), X(0.84), Y(0.42));
      ctx.bezierCurveTo(X(0.84), Y(0.64), X(0.62), Y(0.72), X(0.42), Y(0.72));
      ctx.bezierCurveTo(X(0.66), Y(0.72), X(0.88), Y(0.82), X(0.88), Y(1.04));
      ctx.bezierCurveTo(X(0.88), Y(1.46), X(0.22), Y(1.48), X(0.13), Y(1.12));
      break;
    case 4:
      ctx.moveTo(X(0.7), Y(1.38)); ctx.lineTo(X(0.7), Y(0.12)); ctx.lineTo(X(0.1), Y(1.0)); ctx.lineTo(X(0.92), Y(1.0));
      break;
    case 5:
      ctx.moveTo(X(0.82), Y(0.12)); ctx.lineTo(X(0.24), Y(0.12)); ctx.lineTo(X(0.18), Y(0.68));
      ctx.bezierCurveTo(X(0.4), Y(0.5), X(0.88), Y(0.56), X(0.88), Y(0.96));
      ctx.bezierCurveTo(X(0.88), Y(1.46), X(0.24), Y(1.48), X(0.13), Y(1.14));
      break;
    case 6:
      ctx.moveTo(X(0.8), Y(0.3));
      ctx.bezierCurveTo(X(0.66), Y(0.02), X(0.14), Y(0.06), X(0.14), Y(0.84));
      ctx.bezierCurveTo(X(0.14), Y(1.5), X(0.88), Y(1.5), X(0.88), Y(0.98));
      ctx.bezierCurveTo(X(0.88), Y(0.52), X(0.22), Y(0.52), X(0.15), Y(0.94));
      break;
    case 7:
      ctx.moveTo(X(0.12), Y(0.12)); ctx.lineTo(X(0.88), Y(0.12)); ctx.lineTo(X(0.4), Y(1.38));
      break;
    case 8:
      ctx.ellipse(X(0.5), Y(0.41), 0.31 * s, 0.3 * s, 0, 0, Math.PI * 2);
      ctx.moveTo(X(0.87), Y(1.03));
      ctx.ellipse(X(0.5), Y(1.03), 0.37 * s, 0.35 * s, 0, 0, Math.PI * 2);
      break;
    default:
      ctx.moveTo(X(0.2), Y(1.2));
      ctx.bezierCurveTo(X(0.34), Y(1.48), X(0.86), Y(1.44), X(0.86), Y(0.66));
      ctx.bezierCurveTo(X(0.86), Y(0.0), X(0.12), Y(0.0), X(0.12), Y(0.52));
      ctx.bezierCurveTo(X(0.12), Y(0.98), X(0.78), Y(0.98), X(0.85), Y(0.56));
  }
}

/** Draws `text` (digits only) centred on (cx, cy) with digit height `h`. */
function drawNumber(pen: Pen, text: string, cx: number, cy: number, h: number, weight = 0.16): void {
  const s = h / 1.5;
  const adv = s * 1.04;
  const x0 = cx - (text.length * adv) / 2 + (adv - s) / 2;
  for (let i = 0; i < text.length; i++) {
    const dgt = text.charCodeAt(i) - 48;
    if (dgt < 0 || dgt > 9) continue;
    strokeBoth(pen, INK, 0.04, s * weight, (ctx) => digitPath(ctx, dgt, x0 + i * adv, cy - h / 2, s));
  }
}

/** "km/h" as stroked paths, baseline-left at (x, y), cap height `h`. */
function drawKmh(pen: Pen, x: number, y: number, h: number): void {
  const w = h * 0.13;
  strokeBoth(pen, INK, 0.04, w, (ctx) => {
    ctx.beginPath();
    let u = x;
    // k
    ctx.moveTo(u, y - h); ctx.lineTo(u, y);
    ctx.moveTo(u + h * 0.42, y - h * 0.62); ctx.lineTo(u, y - h * 0.28); ctx.lineTo(u + h * 0.46, y);
    u += h * 0.72;
    // m
    ctx.moveTo(u, y); ctx.lineTo(u, y - h * 0.62);
    ctx.bezierCurveTo(u + h * 0.1, y - h * 0.74, u + h * 0.34, y - h * 0.74, u + h * 0.34, y - h * 0.44); ctx.lineTo(u + h * 0.34, y);
    ctx.moveTo(u + h * 0.34, y - h * 0.44);
    ctx.bezierCurveTo(u + h * 0.38, y - h * 0.74, u + h * 0.68, y - h * 0.74, u + h * 0.68, y - h * 0.44); ctx.lineTo(u + h * 0.68, y);
    u += h * 0.94;
    // slash
    ctx.moveTo(u, y + h * 0.1); ctx.lineTo(u + h * 0.36, y - h * 1.05);
    u += h * 0.56;
    // h
    ctx.moveTo(u, y - h); ctx.lineTo(u, y);
    ctx.moveTo(u, y - h * 0.44);
    ctx.bezierCurveTo(u + h * 0.06, y - h * 0.74, u + h * 0.42, y - h * 0.74, u + h * 0.42, y - h * 0.42); ctx.lineTo(u + h * 0.42, y);
  });
}

function drawTriangle(pen: Pen, r: AtlasRect): { cx: number; cy: number; s: number } {
  // equilateral, point up, filling the cell (the plate mesh maps its bounding box to the cell)
  const pts: [number, number][] = [[r.x + r.w / 2, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
  const rad = r.w * 0.055;
  fillBoth(pen, RED, SHEET, (ctx) => roundedPolygon(ctx, pts, rad));
  // white field inset by the border
  const b = r.w * 0.085;
  const cx = r.x + r.w / 2, cy = r.y + (r.h * 2) / 3;
  const inset = (p: [number, number]): [number, number] => {
    const dx = p[0] - cx, dy = p[1] - cy, len = Math.hypot(dx, dy);
    // the centroid is 2/3 of the height from the apex; moving a vertex inward by 2·b shrinks every side's inradius by b
    return [p[0] - (dx / len) * b * 2, p[1] - (dy / len) * b * 2];
  };
  fillBoth(pen, WHITE, SHEET, (ctx) => roundedPolygon(ctx, pts.map(inset), rad * 0.5));
  return { cx, cy, s: r.w };
}

function arrowHead(pen: Pen, x: number, y: number, angle: number, size: number): void {
  fillBoth(pen, INK, 0.04, (ctx) => {
    ctx.beginPath();
    const p = (a: number, d: number): [number, number] => [x + Math.cos(angle + a) * d, y + Math.sin(angle + a) * d];
    const tip = p(0, size), l = p(2.45, size * 0.92), rr = p(-2.45, size * 0.92);
    ctx.moveTo(tip[0], tip[1]); ctx.lineTo(l[0], l[1]); ctx.lineTo(rr[0], rr[1]);
    ctx.closePath();
  });
}

function drawCurve(pen: Pen, r: AtlasRect, left: boolean): void {
  const { cx, s } = drawTriangle(pen, r);
  const m = left ? -1 : 1;
  const X = (u: number): number => cx + u * s * m, Y = (v: number): number => r.y + v * r.h;
  // a road going up and bending to one side
  strokeBoth(pen, INK, 0.04, s * 0.088, (ctx) => {
    ctx.beginPath();
    ctx.moveTo(X(-0.11), Y(0.87));
    ctx.lineTo(X(-0.11), Y(0.71));
    ctx.bezierCurveTo(X(-0.11), Y(0.57), X(-0.04), Y(0.52), X(0.07), Y(0.5));
  });
  arrowHead(pen, X(0.075), Y(0.499), left ? Math.PI + 0.2 : -0.2, s * 0.125);
}

function drawDoubleBend(pen: Pen, r: AtlasRect, leftFirst: boolean): void {
  const { cx, s } = drawTriangle(pen, r);
  const m = leftFirst ? -1 : 1;
  const X = (u: number): number => cx + u * s * m, Y = (v: number): number => r.y + v * r.h;
  strokeBoth(pen, INK, 0.04, s * 0.08, (ctx) => {
    ctx.beginPath();
    ctx.moveTo(X(-0.06), Y(0.88));
    ctx.lineTo(X(-0.06), Y(0.81));
    ctx.bezierCurveTo(X(-0.06), Y(0.71), X(0.1), Y(0.72), X(0.1), Y(0.64));
    ctx.bezierCurveTo(X(0.1), Y(0.56), X(-0.03), Y(0.57), X(-0.03), Y(0.5));
    ctx.lineTo(X(-0.03), Y(0.49));
  });
  arrowHead(pen, X(-0.03), Y(0.495), -Math.PI / 2, s * 0.11);
}

function drawChevron(pen: Pen, r: AtlasRect, left: boolean): void {
  const rad = r.w * 0.05;
  const box = (g: number): [number, number][] => [[r.x + g, r.y + g], [r.x + r.w - g, r.y + g], [r.x + r.w - g, r.y + r.h - g], [r.x + g, r.y + r.h - g]];
  fillBoth(pen, WHITE, SHEET, (ctx) => roundedPolygon(ctx, box(0), rad));
  fillBoth(pen, INK, 0.05, (ctx) => roundedPolygon(ctx, box(r.w * 0.035), rad * 0.7));
  const m = left ? -1 : 1;
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2, s = r.w;
  // one bold arrowhead band pointing the way the road goes
  fillBoth(pen, WHITE, SHEET, (ctx) => {
    ctx.beginPath();
    const P = (u: number, v: number): [number, number] => [cx + u * s * m, cy + v * s];
    const pts = [P(-0.28, -0.36), P(-0.02, -0.36), P(0.3, 0), P(-0.02, 0.36), P(-0.28, 0.36), P(0.04, 0)];
    ctx.moveTo(pts[0]![0], pts[0]![1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]![0], pts[i]![1]);
    ctx.closePath();
  });
}

function drawAdvisory(pen: Pen, r: AtlasRect, value: number): void {
  const rad = r.h * 0.11;
  const box = (g: number): [number, number][] => [[r.x + g, r.y + g], [r.x + r.w - g, r.y + g], [r.x + r.w - g, r.y + r.h - g], [r.x + g, r.y + r.h - g]];
  fillBoth(pen, INK, 0.05, (ctx) => roundedPolygon(ctx, box(0), rad));
  fillBoth(pen, WHITE, SHEET, (ctx) => roundedPolygon(ctx, box(r.h * 0.05), rad * 0.7));
  const text = String(Math.round(value));
  drawNumber(pen, text, r.x + r.w * 0.36, r.y + r.h * 0.5, r.h * 0.62);
  drawKmh(pen, r.x + r.w * 0.6, r.y + r.h * 0.74, r.h * 0.26);
}

function drawMarker(pen: Pen, r: AtlasRect, value: number): void {
  const km = Math.floor(value / 10), hm = Math.round(value) % 10;
  // a plate with a rounded top
  const shape = (g: number) => (ctx: Ctx): void => {
    const x0 = r.x + g, x1 = r.x + r.w - g, y0 = r.y + g, y1 = r.y + r.h - g;
    const rr = (x1 - x0) * 0.42;
    ctx.beginPath();
    ctx.moveTo(x0, y1);
    ctx.lineTo(x0, y0 + rr);
    ctx.arcTo(x0, y0, x0 + rr, y0, rr);
    ctx.lineTo(x1 - rr, y0);
    ctx.arcTo(x1, y0, x1, y0 + rr, rr);
    ctx.lineTo(x1, y1);
    ctx.closePath();
  };
  fillBoth(pen, INK, 0.05, shape(0));
  fillBoth(pen, WHITE, SHEET, shape(r.w * 0.05));
  drawNumber(pen, String(km), r.x + r.w / 2, r.y + r.h * 0.4, r.h * 0.36, 0.17);
  strokeBoth(pen, INK, 0.05, r.w * 0.03, (ctx) => { ctx.beginPath(); ctx.moveTo(r.x + r.w * 0.22, r.y + r.h * 0.66); ctx.lineTo(r.x + r.w * 0.78, r.y + r.h * 0.66); });
  drawNumber(pen, String(hm), r.x + r.w / 2, r.y + r.h * 0.82, r.h * 0.2, 0.17);
}

/** Honeycomb facets of a moulded reflector lens, over an already filled shape. */
function prismFacets(pen: Pen, r: AtlasRect, cell: number): void {
  pen.c.save();
  pen.c.globalAlpha = 0.22;
  pen.c.strokeStyle = '#000';
  pen.c.lineWidth = Math.max(1, cell * 0.12);
  pen.c.beginPath();
  for (let row = 0, y = r.y; y < r.y + r.h + cell; y += cell * 0.866, row++) {
    for (let x = r.x + (row % 2 ? cell / 2 : 0); x < r.x + r.w + cell; x += cell) {
      pen.c.moveTo(x + cell * 0.5, y);
      for (let k = 1; k <= 6; k++) pen.c.lineTo(x + Math.cos((k / 6) * Math.PI * 2) * cell * 0.5, y + Math.sin((k / 6) * Math.PI * 2) * cell * 0.5);
    }
  }
  pen.c.stroke();
  pen.c.restore();
}

function drawDelineator(pen: Pen, r: AtlasRect, face: 'near' | 'far' | 'back'): void {
  // white moulded body
  fillBoth(pen, '#ecebe4', 0, (ctx) => { ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); });
  if (face === 'back') return;
  // a black band near the top, slanted down toward the road
  const top = r.y + r.h * 0.13, bottom = r.y + r.h * 0.4, slant = r.h * 0.035;
  fillBoth(pen, '#141414', 0, (ctx) => {
    ctx.beginPath();
    ctx.moveTo(r.x, top + slant); ctx.lineTo(r.x + r.w, top - slant); ctx.lineTo(r.x + r.w, bottom - slant); ctx.lineTo(r.x, bottom + slant);
    ctx.closePath();
  });
  const cx = r.x + r.w / 2, cy = (top + bottom) / 2;
  if (face === 'near') {
    // near side: one tall amber-red lens
    const w = r.w * 0.52, h = (bottom - top) * 0.7;
    const lens: AtlasRect = { x: cx - w / 2, y: cy - h / 2, w, h };
    fillBoth(pen, '#d8401c', 1, (ctx) => roundedPolygon(ctx, [[lens.x, lens.y], [lens.x + w, lens.y], [lens.x + w, lens.y + h], [lens.x, lens.y + h]], w * 0.16));
    pen.c.save();
    roundedPolygon(pen.c, [[lens.x, lens.y], [lens.x + w, lens.y], [lens.x + w, lens.y + h], [lens.x, lens.y + h]], w * 0.16);
    pen.c.clip();
    prismFacets(pen, lens, w * 0.2);
    pen.c.restore();
  } else {
    // far side: two round white lenses
    const rad = r.w * 0.2;
    for (const dy of [-(bottom - top) * 0.2, (bottom - top) * 0.2]) {
      fillBoth(pen, '#e9eef2', 1, (ctx) => { ctx.beginPath(); ctx.arc(cx, cy + dy, rad, 0, Math.PI * 2); });
      pen.c.save();
      pen.c.beginPath(); pen.c.arc(cx, cy + dy, rad, 0, Math.PI * 2); pen.c.clip();
      prismFacets(pen, { x: cx - rad, y: cy + dy - rad, w: rad * 2, h: rad * 2 }, rad * 0.5);
      pen.c.restore();
    }
  }
}

function drawReflector(pen: Pen, r: AtlasRect, red: boolean): void {
  fillBoth(pen, '#1a1a1a', 0, (ctx) => { ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); });
  const g = r.w * 0.12;
  const lens: [number, number][] = [[r.x + g * 1.6, r.y + g], [r.x + r.w - g * 1.6, r.y + g], [r.x + r.w - g, r.y + r.h - g], [r.x + g, r.y + r.h - g]];
  fillBoth(pen, red ? '#d8401c' : '#e9eef2', 1, (ctx) => roundedPolygon(ctx, lens, r.w * 0.08));
  pen.c.save();
  roundedPolygon(pen.c, lens, r.w * 0.08);
  pen.c.clip();
  prismFacets(pen, r, r.w * 0.16);
  pen.c.restore();
}

function drawCell(pen: Pen, key: string, r: AtlasRect): void {
  const [kind, arg] = key.split(':');
  switch (kind) {
    case 'curve': drawCurve(pen, r, arg === 'L'); break;
    case 'doubleBend': drawDoubleBend(pen, r, arg === 'L'); break;
    case 'chevron': drawChevron(pen, r, arg === 'L'); break;
    case 'advisory': drawAdvisory(pen, r, Number(arg)); break;
    case 'marker': drawMarker(pen, r, Number(arg)); break;
    case 'delinNear': drawDelineator(pen, r, 'near'); break;
    case 'delinFar': drawDelineator(pen, r, 'far'); break;
    case 'delinBack': drawDelineator(pen, r, 'back'); break;
    case 'reflRed': drawReflector(pen, r, true); break;
    case 'reflWhite': drawReflector(pen, r, false); break;
    default: throw new Error(`sign atlas: cannot draw "${key}"`);
  }
}

function makeCanvas(size: number): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: Ctx } {
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(size, size) : Object.assign(document.createElement('canvas'), { width: size, height: size });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Ctx | null;
  if (!ctx) throw new Error('sign atlas: no 2D canvas');
  return { canvas, ctx };
}

/**
 * Draws the atlas and returns straight RGBA8 pixels with row 0 at the bottom (as a DataTexture
 * expects): RGB colour, A retroreflection. Needs a 2D canvas (browser or worker).
 */
export function drawSignAtlas(layout: SignAtlasLayout): Uint8Array {
  const size = layout.size;
  const colour = makeCanvas(size), mask = makeCanvas(size);
  // unused texels take the sheet white, so mip levels never pull in a dark fringe
  colour.ctx.fillStyle = WHITE;
  colour.ctx.fillRect(0, 0, size, size);
  mask.ctx.fillStyle = '#000';
  mask.ctx.fillRect(0, 0, size, size);
  const pen: Pen = { c: colour.ctx, m: mask.ctx };
  for (const [key, rect] of layout.cells) {
    // bleed each cell's own background a few pixels past its edge
    for (const ctx of [pen.c, pen.m]) { ctx.save(); ctx.beginPath(); ctx.rect(rect.x - 3, rect.y - 3, rect.w + 6, rect.h + 6); ctx.clip(); }
    if (key.startsWith('chevron') || key.startsWith('refl')) { pen.c.fillStyle = INK; pen.c.fillRect(rect.x - 3, rect.y - 3, rect.w + 6, rect.h + 6); }
    if (key.startsWith('delin')) { pen.c.fillStyle = '#ecebe4'; pen.c.fillRect(rect.x - 3, rect.y - 3, rect.w + 6, rect.h + 6); }
    drawCell(pen, key, rect);
    pen.c.restore();
    pen.m.restore();
  }
  const c = colour.ctx.getImageData(0, 0, size, size).data;
  const m = mask.ctx.getImageData(0, 0, size, size).data;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const src = (size - 1 - y) * size * 4, dst = y * size * 4;
    for (let x = 0; x < size; x++) {
      out[dst + x * 4] = c[src + x * 4]!;
      out[dst + x * 4 + 1] = c[src + x * 4 + 1]!;
      out[dst + x * 4 + 2] = c[src + x * 4 + 2]!;
      out[dst + x * 4 + 3] = m[src + x * 4]!;
    }
  }
  return out;
}
