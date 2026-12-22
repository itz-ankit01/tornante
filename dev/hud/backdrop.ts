/**
 * Dev-page backdrop: a moving, photographic-style stand-in for the game's 3D scene, painted on a
 * Canvas-2D — a backlit autumn beech forest seen from a chase camera, in true perspective from the
 * synthetic road, so it bends exactly as the HUD's route card says it does.
 *
 * It exists only so the HUD can be judged over a busy, bright, moving picture. Everything is
 * generated here: no photographs and no game assets.
 *
 * Technique: the ground and the asphalt are procedural textures drawn scanline by scanline with a
 * per-row pattern transform (perspective-correct, so the surface streams past with speed); trees
 * are pre-painted sprites placed in the world and drawn far to near with haze between depth bands.
 */
import type { LoopRoad } from './sim';

export interface BackdropFrame {
  readonly x: number;
  readonly z: number;
  readonly headingRad: number;
  readonly routeDistance: number;
  readonly speedMps: number;
  readonly brake: number;
  readonly time: number;
}

export interface Backdrop {
  render(frame: BackdropFrame): void;
  resize(): void;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rgb = readonly [number, number, number];
const HAZE: Rgb = [214, 214, 156];
const CAMERA_BACK = 6.4;
const CAMERA_HEIGHT = 2.05;
const PITCH = 0.085;
/** world heading towards the sun, radians */
const SUN_AZIMUTH = 0.35;

function mixRgb(a: Rgb, b: Rgb, t: number): string {
  const k = Math.min(1, Math.max(0, t));
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)}, ${Math.round(a[1] + (b[1] - a[1]) * k)}, ${Math.round(a[2] + (b[2] - a[2]) * k)})`;
}

function makeCanvas(doc: Document, width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('Canvas 2D is not available');
  return [canvas, ctx];
}

/** A softened copy (cheap stand-in for lens blur and for texture mip levels). */
function soften(doc: Document, source: HTMLCanvasElement, width: number, height: number, blurPx: number): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(doc, width, height);
  if (blurPx > 0) ctx.filter = `blur(${blurPx}px)`;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

/** Draws `paint` at (x, y) and again wrapped across the tile edges, so the texture tiles seamlessly. */
function tiled(size: number, x: number, y: number, reach: number, paint: (px: number, py: number) => void): void {
  for (const ox of [0, -size, size]) {
    for (const oy of [0, -size, size]) {
      const px = x + ox, py = y + oy;
      if (px < -reach || px > size + reach || py < -reach || py > size + reach) continue;
      paint(px, py);
    }
  }
}

/** Leaf litter: damp brown soil under thousands of fallen beech leaves. 8 m tile. */
function paintLitter(doc: Document, size: number, rnd: () => number): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(doc, size, size);
  ctx.fillStyle = '#3b2a17';
  ctx.fillRect(0, 0, size, size);
  // soft dark and warm patches
  for (let i = 0; i < 90; i++) {
    const x = rnd() * size, y = rnd() * size, r = 30 + rnd() * 90;
    const warm = rnd() < 0.5;
    tiled(size, x, y, r, (px, py) => {
      const g = ctx.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0, warm ? 'rgba(120, 72, 26, 0.5)' : 'rgba(22, 16, 9, 0.55)');
      g.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(px - r, py - r, r * 2, r * 2);
    });
  }
  const colours = ['#b8571c', '#cf7a22', '#9a4717', '#dc9a2c', '#7d3f17', '#e5b63f', '#a8642a', '#c96a1e', '#8c5a26', '#efc458'];
  for (let i = 0; i < 6200; i++) {
    const x = rnd() * size, y = rnd() * size;
    const length = 3.2 + rnd() * 4.6, width = length * (0.42 + rnd() * 0.2);
    const angle = rnd() * Math.PI;
    const colour = colours[Math.floor(rnd() * colours.length)] ?? '#b8571c';
    const shade = rnd();
    tiled(size, x, y, 8, (px, py) => {
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.globalAlpha = 0.72 + shade * 0.28;
      ctx.fillStyle = colour;
      ctx.beginPath();
      ctx.ellipse(0, 0, length, width, 0, 0, Math.PI * 2);
      ctx.fill();
      // midrib and a darker edge give each leaf some form
      ctx.globalAlpha = 0.28;
      ctx.strokeStyle = shade > 0.5 ? '#3a200c' : '#f3d98a';
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      ctx.moveTo(-length, 0);
      ctx.lineTo(length, 0);
      ctx.stroke();
      ctx.restore();
    });
  }
  ctx.globalAlpha = 1;
  return canvas;
}

/** Worn dark asphalt with fine aggregate. 4 m tile. */
function paintAsphalt(doc: Document, size: number, rnd: () => number): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(doc, size, size);
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let i = 0; i < size * size; i++) {
    const grain = (rnd() - 0.5) * 26;
    const speck = rnd() < 0.035 ? 26 + rnd() * 38 : 0;
    const v = 34 + grain + speck;
    data[i * 4] = v;
    data[i * 4 + 1] = v + 1;
    data[i * 4 + 2] = v + 3;
    data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  // broad tonal variation: tyre-polished bands and darker patches
  for (let i = 0; i < 40; i++) {
    const x = rnd() * size, y = rnd() * size, r = 40 + rnd() * 120;
    const light = rnd() < 0.5;
    tiled(size, x, y, r, (px, py) => {
      const g = ctx.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0, light ? 'rgba(120, 122, 126, 0.16)' : 'rgba(0, 0, 0, 0.24)');
      g.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(px - r, py - r, r * 2, r * 2);
    });
  }
  return canvas;
}

/** One beech: a slender grey-green trunk under a high, light-filled canopy. Origin: bottom centre. */
function paintTree(doc: Document, seed: number, warm: number): HTMLCanvasElement {
  const w = 512, h = 1024;
  const [canvas, ctx] = makeCanvas(doc, w, h);
  const rnd = mulberry32(seed);
  const cx = w / 2;
  const lean = (rnd() - 0.5) * 44;
  const crownY = h * (0.2 + rnd() * 0.05);
  const topX = cx + lean;

  const bow = (rnd() - 0.5) * 34;

  // limbs and twigs first, so the trunk overlaps their roots
  ctx.lineCap = 'round';
  for (let i = 0; i < 13; i++) {
    const f = 0.28 + rnd() * 0.38;
    const y0 = h * f;
    const x0 = cx + lean * (1 - f) * 1.1 + bow * Math.sin(f * Math.PI) * 0.6;
    const dir = i % 2 === 0 ? -1 : 1;
    const reach = 70 + rnd() * 140;
    const rise = 150 + rnd() * 130;
    ctx.strokeStyle = rnd() < 0.5 ? '#24221c' : '#34322a';
    ctx.lineWidth = 2 + rnd() * 4;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.bezierCurveTo(x0 + dir * reach * 0.3, y0 - 50, x0 + dir * reach * 0.8, y0 - 110, x0 + dir * reach, y0 - rise);
    ctx.stroke();
    // a couple of twigs off each limb
    for (let t = 0; t < 2; t++) {
      const k = 0.5 + rnd() * 0.4;
      const tx = x0 + dir * reach * k, ty = y0 - rise * k * 0.9;
      ctx.lineWidth = 1 + rnd() * 1.4;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.quadraticCurveTo(tx + dir * 26, ty - 34, tx + dir * (30 + rnd() * 40) * (rnd() < 0.3 ? -1 : 1), ty - 70 - rnd() * 50);
      ctx.stroke();
    }
  }
  // trunk: a gentle bow, a flare at the roots, lit from one side
  const trunk = ctx.createLinearGradient(cx - 13, 0, cx + 13, 0);
  trunk.addColorStop(0, '#77715f');
  trunk.addColorStop(0.2, '#4b473b');
  trunk.addColorStop(0.68, '#27241e');
  trunk.addColorStop(1, '#151410');
  ctx.fillStyle = trunk;
  ctx.beginPath();
  ctx.moveTo(cx - 17, h);
  ctx.quadraticCurveTo(cx - 10, h * 0.975, cx - 9.5, h * 0.93);
  ctx.bezierCurveTo(cx - 8 + bow, h * 0.7, cx - 6 + lean * 0.35 + bow, h * 0.46, topX - 3, crownY);
  ctx.lineTo(topX + 3, crownY);
  ctx.bezierCurveTo(cx + 6 + lean * 0.35 + bow, h * 0.46, cx + 8.5 + bow, h * 0.7, cx + 10, h * 0.93);
  ctx.quadraticCurveTo(cx + 11, h * 0.975, cx + 18, h);
  ctx.closePath();
  ctx.fill();
  // bark: fine vertical streaks, a few pale lenticels and moss towards the foot — on the trunk only
  ctx.globalCompositeOperation = 'source-atop';
  for (let i = 0; i < 70; i++) {
    const y = h * (0.22 + rnd() * 0.78);
    const x = cx - 13 + rnd() * 26 + bow * Math.sin((y / h) * Math.PI) * 0.5;
    ctx.strokeStyle = rnd() < 0.5 ? 'rgba(0, 0, 0, 0.2)' : 'rgba(190, 184, 160, 0.13)';
    ctx.lineWidth = 0.8 + rnd() * 1.4;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + (rnd() - 0.5) * 3, y + 18 + rnd() * 60);
    ctx.stroke();
  }
  const moss = ctx.createLinearGradient(0, h, 0, h * 0.7);
  moss.addColorStop(0, 'rgba(84, 98, 42, 0.5)');
  moss.addColorStop(1, 'rgba(84, 98, 42, 0)');
  ctx.fillStyle = moss;
  ctx.fillRect(cx - 20, h * 0.7, 40, h * 0.3);
  ctx.globalCompositeOperation = 'source-over';
  // undergrowth around the foot: fern blades and a drift of leaves soften the join with the ground
  for (let i = 0; i < 16; i++) {
    const dir = rnd() < 0.5 ? -1 : 1;
    const x0 = cx + dir * (4 + rnd() * 34);
    const len = 16 + rnd() * 30;
    ctx.strokeStyle = ['#3f5a22', '#55702a', '#6a5a22', '#2f4a1c'][Math.floor(rnd() * 4)] ?? '#3f5a22';
    ctx.lineWidth = 2 + rnd() * 2.5;
    ctx.beginPath();
    ctx.moveTo(x0, h);
    ctx.quadraticCurveTo(x0 + dir * len * 0.2, h - len, x0 + dir * len * (0.5 + rnd() * 0.6), h - len * (0.5 + rnd() * 0.4));
    ctx.stroke();
  }
  for (let i = 0; i < 26; i++) {
    ctx.fillStyle = ['#c8641e', '#d98a26', '#a8521a', '#e3a932'][Math.floor(rnd() * 4)] ?? '#c8641e';
    ctx.globalAlpha = 0.8;
    ctx.beginPath();
    ctx.ellipse(cx + (rnd() - 0.5) * 90, h - 1 - rnd() * 7, 3 + rnd() * 4, 1.6 + rnd() * 1.6, rnd() * 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // canopy: a few thousand small leaf masses — darker inside and below, luminous at the top and edges
  const dark = warm > 0.5 ? ['#6f7424', '#8a8a2a', '#9c8a2c'] : ['#4f7626', '#5f892c', '#6f9630'];
  const mid = warm > 0.5 ? ['#a9a436', '#bfb03c', '#c9a63a'] : ['#7fa634', '#93b63a', '#a3c040'];
  const bright = warm > 0.5 ? ['#dccb52', '#ecd964', '#e9c14e'] : ['#bcd04c', '#d2dc5a', '#e4e56e'];
  const dabs: { x: number; y: number; r: number; tone: number; pick: number }[] = [];
  for (let i = 0; i < 2300; i++) {
    const a = rnd() * Math.PI * 2;
    const d = Math.pow(rnd(), 0.62);
    const x = topX + Math.cos(a) * d * 232;
    const y = crownY + h * 0.02 + Math.sin(a) * d * h * 0.21;
    if (y > h * 0.5 || y < 6) continue;
    // light comes from above and behind: the upper and outer leaves glow
    const height01 = 1 - (y - 6) / (h * 0.5);
    const tone = Math.min(1, Math.max(0, height01 * 0.62 + d * 0.3 + (rnd() - 0.5) * 0.5));
    dabs.push({ x, y, r: 6 + rnd() * 11, tone, pick: rnd() });
  }
  dabs.sort((p, q) => p.tone - q.tone);
  for (const dab of dabs) {
    const set = dab.tone < 0.38 ? dark : dab.tone < 0.7 ? mid : bright;
    ctx.globalAlpha = dab.tone < 0.38 ? 0.86 : 0.62 + dab.pick * 0.3;
    ctx.fillStyle = set[Math.floor(dab.pick * set.length)] ?? '#93b63a';
    ctx.beginPath();
    ctx.ellipse(dab.x, dab.y, dab.r, dab.r * (0.62 + dab.pick * 0.3), dab.pick * 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return soften(doc, canvas, w, h, 1.1);
}

/** The distant canopy: a wide, horizontally tiling band of sunlit foliage with gaps of bright sky. */
function paintCanopy(doc: Document, rnd: () => number): HTMLCanvasElement {
  const w = 2048, h = 640;
  const [canvas, ctx] = makeCanvas(doc, w, h);
  const base = ctx.createLinearGradient(0, 0, 0, h);
  base.addColorStop(0, '#f8f5cc');
  base.addColorStop(0.3, '#e3e69a');
  base.addColorStop(0.7, '#c2cc78');
  base.addColorStop(1, '#bcc47c');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);
  const tones = ['#6f932e', '#86a936', '#9fbd40', '#b9cb4c', '#cdd558', '#a9a83a', '#d7c94e', '#5f8428'];
  for (let i = 0; i < 5200; i++) {
    const x = rnd() * w;
    const y = Math.pow(rnd(), 1.25) * h * 0.86;
    const r = 9 + rnd() * 26;
    const depth = y / h;
    ctx.globalAlpha = 0.16 + rnd() * 0.34 * (0.5 + depth * 0.6);
    ctx.fillStyle = tones[Math.floor(rnd() * tones.length)] ?? '#86a936';
    for (const ox of [0, -w, w]) {
      if (x + ox < -r || x + ox > w + r) continue;
      ctx.beginPath();
      ctx.ellipse(x + ox, y, r, r * (0.6 + rnd() * 0.35), rnd() * 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  // far trunks dissolving into the haze
  for (let i = 0; i < 150; i++) {
    const x = rnd() * w;
    const top = h * (0.3 + rnd() * 0.3);
    ctx.globalAlpha = 0.1 + rnd() * 0.16;
    ctx.fillStyle = '#4f5a3a';
    ctx.fillRect(x, top, 2 + rnd() * 5, h - top);
  }
  ctx.globalAlpha = 1;
  return soften(doc, canvas, w, h, 5);
}

interface Tree {
  readonly x: number;
  readonly z: number;
  readonly height: number;
  /** width of the drawn sprite relative to its height: slender to stout */
  readonly girth: number;
  readonly sprite: number;
  readonly s: number;
}

interface Leaf {
  readonly x: number;
  readonly z: number;
  readonly size: number;
  readonly colour: string;
}

interface Floor {
  readonly patterns: readonly CanvasPattern[];
  /** texture pixels per metre of each mip level */
  readonly ppm: readonly number[];
}

export function createBackdrop(canvas: HTMLCanvasElement, road: LoopRoad): Backdrop {
  const doc = canvas.ownerDocument;
  const maybe = canvas.getContext('2d', { alpha: false });
  if (maybe === null) return { render: () => undefined, resize: () => undefined };
  const ctx: CanvasRenderingContext2D = maybe;
  const rnd = mulberry32(20261221);

  const sprites = [paintTree(doc, 11, 0), paintTree(doc, 23, 1), paintTree(doc, 37, 0), paintTree(doc, 51, 1), paintTree(doc, 73, 0), paintTree(doc, 97, 0)];
  const canopy = paintCanopy(doc, mulberry32(5));

  const floor = (source: HTMLCanvasElement, metres: number): Floor => {
    const size = source.width;
    const levels = [source, soften(doc, source, size / 4, size / 4, 0), soften(doc, source, size / 16, size / 16, 0)];
    const patterns: CanvasPattern[] = [];
    for (const level of levels) {
      const pattern = ctx.createPattern(level, 'repeat');
      if (pattern !== null) patterns.push(pattern);
    }
    return { patterns, ppm: levels.map((level) => level.width / metres) };
  };
  const litter = floor(paintLitter(doc, 512, mulberry32(77)), 7);
  const asphalt = floor(paintAsphalt(doc, 512, mulberry32(131)), 4);

  // --- the forest: three ragged rows of beeches on each side of the road ----------------------
  const trees: Tree[] = [];
  for (let s = 0; s < road.length; s += 4.6) {
    for (const side of [-1, 1] as const) {
      const rows: number[] = [];
      if (rnd() < 0.8) rows.push(5.6 + rnd() * 3.2);
      if (rnd() < 0.7) rows.push(11 + rnd() * 9);
      if (rnd() < 0.55) rows.push(22 + rnd() * 22);
      for (const lateral of rows) {
        const at = road.sample(s + (rnd() - 0.5) * 4);
        trees.push({
          x: at.position.x + at.right.x * lateral * side,
          z: at.position.z + at.right.z * lateral * side,
          height: 23 + rnd() * 11,
          girth: 0.42 + rnd() * 0.2,
          sprite: Math.floor(rnd() * sprites.length),
          s,
        });
      }
    }
  }

  // --- loose leaves blown onto the asphalt ---------------------------------------------------
  const leafColours = ['#c8641e', '#d98a26', '#b4511a', '#e3a932', '#8f4a1c', '#e9c14a', '#a66a22'];
  const leaves: Leaf[][] = [];
  const buckets = Math.ceil(road.length / 4);
  for (let b = 0; b < buckets; b++) {
    const bucket: Leaf[] = [];
    for (let i = 0; i < 20; i++) {
      const at = road.sample(b * 4 + rnd() * 4);
      const side = rnd() < 0.5 ? -1 : 1;
      // most gather along the edges; a few lie out on the lanes
      const lateral = side * (rnd() < 0.8 ? 3.75 - Math.pow(rnd(), 2) * 1.5 : rnd() * 2.2);
      bucket.push({
        x: at.position.x + at.right.x * lateral,
        z: at.position.z + at.right.z * lateral,
        size: 0.05 + rnd() * 0.07,
        colour: leafColours[Math.floor(rnd() * leafColours.length)] ?? '#c8641e',
      });
    }
    leaves.push(bucket);
  }

  let width = 0, height = 0;
  let vignette: CanvasGradient | null = null;

  const resize = (): void => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    width = Math.max(2, Math.round(canvas.clientWidth * dpr));
    height = Math.max(2, Math.round(canvas.clientHeight * dpr));
    canvas.width = width;
    canvas.height = height;
    const g = ctx.createRadialGradient(width / 2, height * 0.5, height * 0.34, width / 2, height * 0.5, Math.hypot(width, height) * 0.62);
    g.addColorStop(0, 'rgba(0, 0, 0, 0)');
    g.addColorStop(0.72, 'rgba(8, 12, 4, 0.22)');
    g.addColorStop(1, 'rgba(4, 7, 2, 0.66)');
    vignette = g;
  };
  resize();

  const drawCar = (cx: number, baseY: number, m: number, brake: number): void => {
    const X = (x: number): number => cx + x * m;
    const Y = (y: number): number => baseY - y * m;
    const poly = (points: readonly (readonly [number, number])[]): void => {
      ctx.beginPath();
      points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(X(x), Y(y)) : ctx.lineTo(X(x), Y(y))));
      ctx.closePath();
    };
    // contact shadow
    const shadow = ctx.createRadialGradient(cx, Y(0.02), 0, cx, Y(0.02), 1.55 * m);
    shadow.addColorStop(0, 'rgba(0, 0, 0, 0.78)');
    shadow.addColorStop(0.62, 'rgba(0, 0, 0, 0.44)');
    shadow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.save();
    ctx.translate(0, Y(0.02));
    ctx.scale(1, 0.2);
    ctx.translate(0, -Y(0.02));
    ctx.fillStyle = shadow;
    ctx.fillRect(cx - 1.7 * m, Y(0.02) - 1.7 * m, 3.4 * m, 3.4 * m);
    ctx.restore();

    // tyres
    ctx.fillStyle = '#09090a';
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.roundRect(X(side * 0.86) - 0.15 * m, Y(0.36), 0.3 * m, 0.36 * m, 0.07 * m);
      ctx.fill();
    }
    // diffuser
    ctx.fillStyle = '#0b0c0d';
    poly([[-0.9, 0.08], [0.9, 0.08], [0.99, 0.36], [-0.99, 0.36]]);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = Math.max(1, 0.012 * m);
    for (const fx of [-0.45, -0.15, 0.15, 0.45]) {
      ctx.beginPath();
      ctx.moveTo(X(fx), Y(0.1));
      ctx.lineTo(X(fx * 1.06), Y(0.33));
      ctx.stroke();
    }
    // rear body, deep green lacquer
    const paint = ctx.createLinearGradient(0, Y(0.95), 0, Y(0.3));
    paint.addColorStop(0, '#3a7a52');
    paint.addColorStop(0.28, '#1b4a31');
    paint.addColorStop(1, '#07170f');
    ctx.fillStyle = paint;
    ctx.beginPath();
    ctx.moveTo(X(-1.01), Y(0.33));
    ctx.lineTo(X(1.01), Y(0.33));
    ctx.lineTo(X(1.0), Y(0.6));
    ctx.quadraticCurveTo(X(0.97), Y(0.8), X(0.74), Y(0.85));
    ctx.lineTo(X(-0.74), Y(0.85));
    ctx.quadraticCurveTo(X(-0.97), Y(0.8), X(-1.0), Y(0.6));
    ctx.closePath();
    ctx.fill();
    // a soft band of sky reflected along the shoulder line
    const sheen = ctx.createLinearGradient(0, Y(0.86), 0, Y(0.74));
    sheen.addColorStop(0, 'rgba(214, 232, 190, 0.5)');
    sheen.addColorStop(1, 'rgba(214, 232, 190, 0)');
    ctx.fillStyle = sheen;
    ctx.beginPath();
    ctx.moveTo(X(-0.9), Y(0.76));
    ctx.quadraticCurveTo(X(-0.86), Y(0.84), X(-0.72), Y(0.85));
    ctx.lineTo(X(0.72), Y(0.85));
    ctx.quadraticCurveTo(X(0.86), Y(0.84), X(0.9), Y(0.76));
    ctx.closePath();
    ctx.fill();
    // dark mesh panel between the lamps
    ctx.fillStyle = '#050707';
    ctx.beginPath();
    ctx.roundRect(X(-0.66), Y(0.57), 1.32 * m, 0.19 * m, 0.05 * m);
    ctx.fill();
    // engine deck, receding from the camera
    const deck = ctx.createLinearGradient(0, Y(1.06), 0, Y(0.85));
    deck.addColorStop(0, '#2f6a45');
    deck.addColorStop(0.45, '#7fb48a');
    deck.addColorStop(1, '#1f5034');
    ctx.fillStyle = deck;
    poly([[-0.74, 0.85], [0.74, 0.85], [0.6, 1.04], [-0.6, 1.04]]);
    ctx.fill();
    // glass canopy
    const glass = ctx.createLinearGradient(X(-0.4), Y(1.24), X(0.4), Y(1.0));
    glass.addColorStop(0, '#0e1317');
    glass.addColorStop(0.42, '#2c3c40');
    glass.addColorStop(0.54, '#c4d2b4');
    glass.addColorStop(0.62, '#182024');
    glass.addColorStop(1, '#080b0d');
    ctx.fillStyle = glass;
    ctx.beginPath();
    ctx.moveTo(X(-0.46), Y(1.0));
    ctx.lineTo(X(0.46), Y(1.0));
    ctx.quadraticCurveTo(X(0.42), Y(1.22), X(0.22), Y(1.25));
    ctx.lineTo(X(-0.22), Y(1.25));
    ctx.quadraticCurveTo(X(-0.42), Y(1.22), X(-0.46), Y(1.0));
    ctx.closePath();
    ctx.fill();
    // wing blade on two pylons, with a gold edge
    ctx.fillStyle = '#090a0b';
    for (const side of [-1, 1]) ctx.fillRect(X(side * 0.42) - 0.02 * m, Y(0.99), 0.04 * m, 0.15 * m);
    ctx.beginPath();
    ctx.roundRect(X(-0.9), Y(1.0), 1.8 * m, 0.045 * m, 0.02 * m);
    ctx.fill();
    ctx.fillStyle = '#c99a3c';
    ctx.fillRect(X(-0.9), Y(1.0), 1.8 * m, Math.max(1, 0.008 * m));
    // exhausts
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(X(side * 0.17), Y(0.24), 0.06 * m, 0, Math.PI * 2);
      ctx.fillStyle = '#040404';
      ctx.fill();
      ctx.lineWidth = Math.max(1, 0.014 * m);
      ctx.strokeStyle = '#8d7440';
      ctx.stroke();
    }
    // light bar
    ctx.save();
    ctx.shadowColor = `rgba(255, 40, 20, ${0.6 + 0.4 * brake})`;
    ctx.shadowBlur = (0.1 + 0.2 * brake) * m;
    ctx.fillStyle = `rgba(255, ${Math.round(52 + 70 * brake)}, ${Math.round(34 + 50 * brake)}, ${0.62 + 0.38 * brake})`;
    ctx.beginPath();
    ctx.roundRect(X(-0.9), Y(0.69), 1.8 * m, 0.035 * m, 0.017 * m);
    ctx.fill();
    ctx.restore();
  };

  const render = (frame: BackdropFrame): void => {
    const w = width, h = height;
    const f = h * 0.98;
    const cx = w / 2, cy = h * 0.47;
    const fwdX = Math.cos(frame.headingRad), fwdZ = Math.sin(frame.headingRad);
    const rightX = -fwdZ, rightZ = fwdX;
    const camX = frame.x - fwdX * CAMERA_BACK;
    const camZ = frame.z - fwdZ * CAMERA_BACK;
    const cosP = Math.cos(PITCH), sinP = Math.sin(PITCH);
    // world (x, y, z) → screen; returns depth (≤ 0 means behind the camera)
    let sx = 0, sy = 0;
    const project = (px: number, py: number, pz: number): number => {
      const rx = px - camX, rz = pz - camZ;
      const xr = rx * rightX + rz * rightZ;
      const zr = rx * fwdX + rz * fwdZ;
      const yr = py - CAMERA_HEIGHT;
      const depth = zr * cosP - yr * sinP;
      if (depth < 0.4) return -1;
      const yc = zr * sinP + yr * cosP;
      sx = cx + (f * xr) / depth;
      sy = cy - (f * yc) / depth;
      return depth;
    };
    const horizonY = cy - f * Math.tan(PITCH);

    let sunDelta = SUN_AZIMUTH - frame.headingRad;
    sunDelta = Math.atan2(Math.sin(sunDelta), Math.cos(sunDelta));
    const sunFacing = Math.max(0, Math.cos(sunDelta));
    const sunX = cx + f * Math.tan(Math.max(-1.2, Math.min(1.2, sunDelta)));
    const sunY = h * 0.04;

    // --- the far canopy, panning with the heading ---------------------------------------------
    const bandHeight = horizonY + h * 0.04;
    const bandWidth = (canopy.width / canopy.height) * bandHeight;
    let pan = (-frame.headingRad * f * 0.9) % bandWidth;
    if (pan > 0) pan -= bandWidth;
    for (let x = pan; x < w; x += bandWidth) ctx.drawImage(canopy, x, 0, bandWidth + 1, bandHeight);

    // --- ground: perspective-correct texture, one transform per row -------------------------------
    const drawFloor = (surface: Floor, top: number, fogScale: number): void => {
      const matrix = new DOMMatrix();
      for (let y = Math.max(0, Math.floor(top)); y < h; ) {
        const rows = y - horizonY < h * 0.1 ? 1 : y - horizonY < h * 0.3 ? 2 : 3;
        const t = (cy - (y + rows / 2)) / f;
        const denom = sinP - t * cosP;
        if (denom > 1e-4) {
          const zr = (CAMERA_HEIGHT * (cosP + t * sinP)) / denom;
          const depth = zr * cosP + CAMERA_HEIGHT * sinP;
          const metresPerPixel = depth / f;
          let level = 0;
          while (level < surface.patterns.length - 1 && metresPerPixel * (surface.ppm[level] ?? 1) > 1.6) level++;
          const pattern = surface.patterns[level];
          const k = metresPerPixel * (surface.ppm[level] ?? 1);
          if (pattern !== undefined) {
            const ppm = surface.ppm[level] ?? 1;
            // canvas → texture: u = (W.x) ppm, v = (W.z) ppm with W = cam + fwd zr + right (x - cx) mpp
            matrix.a = rightX * k; matrix.b = rightZ * k;
            matrix.c = -fwdX * k * 3; matrix.d = -fwdZ * k * 3;
            matrix.e = (camX + fwdX * zr) * ppm - matrix.a * cx - matrix.c * (y + rows / 2);
            matrix.f = (camZ + fwdZ * zr) * ppm - matrix.b * cx - matrix.d * (y + rows / 2);
            pattern.setTransform(matrix.inverse());
            ctx.fillStyle = pattern;
            ctx.fillRect(0, y, w, rows);
            const fog = 1 - Math.exp(-zr / fogScale);
            if (fog > 0.02) {
              ctx.fillStyle = `rgba(${HAZE[0]}, ${HAZE[1]}, ${HAZE[2]}, ${(fog * 0.92).toFixed(3)})`;
              ctx.fillRect(0, y, w, rows);
            }
          }
        }
        y += rows;
      }
    };
    drawFloor(litter, horizonY + 1, 120);

    // --- road -----------------------------------------------------------------------------------
    // cross-sections at growing spacing; each projects the two edges and the four edges of the
    // double centre line
    const LATERALS = [-1, -0.21, -0.1, 0.1, 0.21, 1];
    const sections: { px: number[]; py: number[]; d: number; ok: boolean }[] = [];
    const s0 = frame.routeDistance - CAMERA_BACK + 2.2;
    for (let k = 0, along = 0; along < 340; k++, along = (1.6 * (Math.pow(1.05, k) - 1)) / 0.05) {
      const at = road.sample(s0 + along);
      const hw = at.halfWidth + 0.45;
      const px: number[] = [], py: number[] = [];
      let ok = true;
      for (const lateral of LATERALS) {
        const off = Math.abs(lateral) === 1 ? lateral * hw : lateral;
        if (project(at.position.x + at.right.x * off, 0, at.position.z + at.right.z * off) <= 0) ok = false;
        px.push(sx);
        py.push(sy);
      }
      sections.push({ px, py, d: along, ok });
    }
    const usable = sections.filter((section) => section.ok);
    if (usable.length > 1) {
      ctx.save();
      ctx.beginPath();
      usable.forEach((section, i) => (i === 0 ? ctx.moveTo(section.px[0]!, section.py[0]! + 1) : ctx.lineTo(section.px[0]!, section.py[0]!)));
      for (let i = usable.length - 1; i >= 0; i--) ctx.lineTo(usable[i]!.px[5]!, usable[i]!.py[5]! + (i === 0 ? 1 : 0));
      ctx.closePath();
      ctx.clip();
      drawFloor(asphalt, horizonY + 1, 150);
      // the low sun skims the surface: a pale sheen towards the horizon
      const sheen = ctx.createLinearGradient(0, horizonY, 0, horizonY + h * 0.3);
      sheen.addColorStop(0, `rgba(236, 234, 190, ${0.34 + 0.3 * sunFacing})`);
      sheen.addColorStop(1, 'rgba(236, 234, 190, 0)');
      ctx.fillStyle = sheen;
      ctx.fillRect(0, horizonY, w, h * 0.3);
      ctx.restore();
    }
    const quad = (a: { px: number[]; py: number[] }, b: { px: number[]; py: number[] }, i: number, j: number): void => {
      ctx.beginPath();
      ctx.moveTo(a.px[i]!, a.py[i]! + 0.6);
      ctx.lineTo(a.px[j]!, a.py[j]! + 0.6);
      ctx.lineTo(b.px[j]!, b.py[j]!);
      ctx.lineTo(b.px[i]!, b.py[i]!);
      ctx.closePath();
      ctx.fill();
    };
    for (let i = sections.length - 2; i >= 0; i--) {
      const a = sections[i]!, b = sections[i + 1]!;
      if (!a.ok || !b.ok) continue;
      const fog = 1 - Math.exp(-a.d / 170);
      ctx.fillStyle = mixRgb([214, 158, 30], [222, 214, 150], fog);
      ctx.globalAlpha = 0.9;
      quad(a, b, 1, 2);
      quad(a, b, 3, 4);
    }
    ctx.globalAlpha = 1;

    // --- loose leaves on the asphalt -----------------------------------------------------------
    const bucket0 = Math.floor((frame.routeDistance - 10) / 4);
    for (let b = bucket0 + 22; b >= bucket0; b--) {
      const bucket = leaves[((b % buckets) + buckets) % buckets];
      if (bucket === undefined) continue;
      for (const leaf of bucket) {
        const depth = project(leaf.x, 0, leaf.z);
        if (depth <= 0 || depth > 80) continue;
        const size = Math.max(1, (leaf.size * f) / depth / 2);
        ctx.fillStyle = leaf.colour;
        ctx.beginPath();
        ctx.ellipse(sx, sy, size, Math.max(0.7, size * 0.36), (leaf.x * 7) % 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // --- trees, far to near, with haze between depth bands -----------------------------------------
    const visible: { depth: number; x: number; y: number; size: number; girth: number; sprite: number }[] = [];
    for (const tree of trees) {
      let ahead = tree.s - frame.routeDistance;
      if (ahead < -road.length / 2) ahead += road.length;
      if (ahead > road.length / 2) ahead -= road.length;
      if (ahead < -40 || ahead > 320) continue;
      const depth = project(tree.x, 0, tree.z);
      if (depth <= 1.5 || depth > 330) continue;
      const size = (tree.height * f) / depth;
      if (sx < -size * 0.5 || sx > w + size * 0.5) continue;
      visible.push({ depth, x: sx, y: sy, size, girth: tree.girth, sprite: tree.sprite });
    }
    visible.sort((a, b) => b.depth - a.depth);
    const hazeBand = (alpha: number): void => {
      const g = ctx.createLinearGradient(0, horizonY - h * 0.55, 0, horizonY + h * 0.09);
      g.addColorStop(0, `rgba(${HAZE[0]}, ${HAZE[1]}, ${HAZE[2]}, ${alpha * 0.5})`);
      g.addColorStop(0.86, `rgba(${HAZE[0]}, ${HAZE[1]}, ${HAZE[2]}, ${alpha})`);
      g.addColorStop(1, `rgba(${HAZE[0]}, ${HAZE[1]}, ${HAZE[2]}, 0)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, horizonY + h * 0.09);
    };
    let band = 0;
    const bandEdges = [160, 90, 45];
    const bandAlpha = [0.36, 0.2, 0.08];
    for (const item of visible) {
      while (band < bandEdges.length && item.depth < (bandEdges[band] ?? 0)) {
        hazeBand(bandAlpha[band] ?? 0.1);
        band++;
      }
      const sprite = sprites[item.sprite];
      if (sprite === undefined) continue;
      const sw = item.size * item.girth;
      ctx.drawImage(sprite, item.x - sw / 2, item.y - item.size * 0.992, sw, item.size);
    }

    // --- light through the canopy -----------------------------------------------------------------
    ctx.globalCompositeOperation = 'screen';
    const ambient = ctx.createLinearGradient(0, 0, 0, h * 0.6);
    ambient.addColorStop(0, 'rgba(255, 250, 200, 0.14)');
    ambient.addColorStop(1, 'rgba(255, 250, 200, 0)');
    ctx.fillStyle = ambient;
    ctx.fillRect(0, 0, w, h * 0.6);
    if (sunFacing > 0.05) {
      const bloom = ctx.createRadialGradient(sunX, sunY, 0, sunX, sunY, h * 1.05);
      bloom.addColorStop(0, `rgba(255, 253, 224, ${0.98 * sunFacing})`);
      bloom.addColorStop(0.22, `rgba(255, 247, 190, ${0.6 * sunFacing})`);
      bloom.addColorStop(0.55, `rgba(250, 236, 150, ${0.2 * sunFacing})`);
      bloom.addColorStop(1, 'rgba(250, 236, 150, 0)');
      ctx.fillStyle = bloom;
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 9; i++) {
        const spread = (i - 4) * 0.13 + 0.04 * Math.sin(frame.time * 0.25 + i * 1.7);
        const reach = h * (0.8 + 0.3 * Math.abs(Math.sin(i * 2.3)));
        const bx = sunX + Math.sin(spread) * reach, by = sunY + Math.cos(spread) * reach;
        const half = h * (0.012 + 0.016 * Math.abs(Math.sin(i * 1.1)));
        const shaft = ctx.createLinearGradient(sunX, sunY, bx, by);
        shaft.addColorStop(0, `rgba(255, 250, 205, ${0.16 * sunFacing})`);
        shaft.addColorStop(0.7, `rgba(255, 250, 205, ${0.06 * sunFacing})`);
        shaft.addColorStop(1, 'rgba(255, 250, 205, 0)');
        ctx.fillStyle = shaft;
        ctx.beginPath();
        ctx.moveTo(sunX, sunY);
        ctx.lineTo(bx - half, by);
        ctx.lineTo(bx + half, by);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.globalCompositeOperation = 'source-over';

    // --- the car ------------------------------------------------------------------------------------
    const carDepth = project(frame.x, 0, frame.z);
    if (carDepth > 0) drawCar(sx, sy, f / carDepth, frame.brake);

    // --- lens ---------------------------------------------------------------------------------------
    if (vignette !== null) {
      ctx.fillStyle = vignette;
      ctx.fillRect(0, 0, w, h);
    }
  };

  return { render, resize };
}
