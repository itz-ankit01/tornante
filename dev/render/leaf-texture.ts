/**
 * Procedural leaf-cluster texture for the sandbox canopy cards: ~170 small beech-like leaves
 * on a transparent 512² canvas (alpha in the map's alpha channel, for alphaTest). Seeded, so
 * screenshots are reproducible. The world lane uses the real LeafSet atlas; this only has to let
 * light through the canopy the way foliage does.
 */
import { CanvasTexture, SRGBColorSpace } from 'three/webgpu';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawLeaf(ctx: CanvasRenderingContext2D, x: number, y: number, length: number, angle: number, shade: number): void {
  const width = length * 0.58;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, -length * 0.5);
  ctx.bezierCurveTo(width * 0.62, -length * 0.3, width * 0.55, length * 0.32, 0, length * 0.5);
  ctx.bezierCurveTo(-width * 0.55, length * 0.32, -width * 0.62, -length * 0.3, 0, -length * 0.5);
  ctx.closePath();
  const v = Math.round(185 + shade * 70);
  ctx.fillStyle = `rgb(${v}, ${Math.round(v * 0.98)}, ${Math.round(v * 0.86)})`;
  ctx.fill();
  // midrib
  ctx.strokeStyle = `rgba(255, 255, 230, 0.35)`;
  ctx.lineWidth = Math.max(1, length * 0.03);
  ctx.beginPath();
  ctx.moveTo(0, -length * 0.45);
  ctx.lineTo(0, length * 0.45);
  ctx.stroke();
  ctx.restore();
}

export function createLeafClusterTexture(seed = 11, size = 512): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2D canvas unavailable');
  const rand = mulberry32(seed);
  ctx.clearRect(0, 0, size, size);
  // twigs
  ctx.strokeStyle = 'rgba(120, 104, 80, 1)';
  ctx.lineCap = 'round';
  for (let i = 0; i < 7; i++) {
    ctx.lineWidth = 2 + rand() * 2;
    ctx.beginPath();
    const x0 = size * (0.2 + rand() * 0.6);
    const y0 = size * (0.2 + rand() * 0.6);
    ctx.moveTo(x0, y0);
    ctx.lineTo(x0 + (rand() - 0.5) * size * 0.6, y0 + (rand() - 0.5) * size * 0.6);
    ctx.stroke();
  }
  // leaves: denser in the middle so the card edges dissolve
  const count = 170;
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt(rand()) * size * 0.46;
    const a = rand() * Math.PI * 2;
    const x = size / 2 + Math.cos(a) * r;
    const y = size / 2 + Math.sin(a) * r;
    const length = size * (0.07 + rand() * 0.05);
    drawLeaf(ctx, x, y, length, rand() * Math.PI * 2, rand());
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}
