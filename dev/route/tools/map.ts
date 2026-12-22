/** Draws the landform and the road as a shaded map (route tools; Node only). */
import type { CatmullRomRoadPath } from '../../../src/world/road-path';
import { Canvas } from './png-write';

export interface MapBounds { minX: number; maxX: number; minZ: number; maxZ: number }

export interface MapOptions {
  bounds: MapBounds;
  /** metres per pixel */
  scale: number;
  level: number;
  height(x: number, z: number): number;
  road?: CatmullRomRoadPath;
  /** spans along the road to draw in another colour */
  spans?: { from: number; to: number; color: [number, number, number] }[];
  /** points to mark */
  marks?: { x: number; z: number; color: [number, number, number]; radius?: number }[];
  /** contour interval, metres (0 = none) */
  contours?: number;
  snowLine?: number;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

function tint(h: number, level: number, snow: number): [number, number, number] {
  const e = h - level;
  if (e < 0) {
    const d = Math.min(1, -e / 25);
    return [lerp(86, 24, d), lerp(150, 62, d), lerp(170, 96, d)];
  }
  const stops: [number, [number, number, number]][] = [[0, [120, 140, 92]], [40, [104, 132, 84]], [160, [96, 118, 78]], [420, [124, 122, 96]], [800, [140, 132, 120]], [snow, [176, 172, 168]], [snow + 250, [240, 240, 244]]];
  for (let i = 1; i < stops.length; i++) {
    if (e <= stops[i]![0]) {
      const t = (e - stops[i - 1]![0]) / (stops[i]![0] - stops[i - 1]![0]);
      const a = stops[i - 1]![1], b = stops[i]![1];
      return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
    }
  }
  return stops[stops.length - 1]![1];
}

export function drawMap(file: string, o: MapOptions): { width: number; height: number } {
  const { bounds: b, scale } = o;
  const width = Math.round((b.maxX - b.minX) / scale), height = Math.round((b.maxZ - b.minZ) / scale);
  const c = new Canvas(width, height);
  const hs = new Float32Array((width + 1) * (height + 1));
  for (let j = 0; j <= height; j++) for (let i = 0; i <= width; i++) hs[j * (width + 1) + i] = o.height(b.minX + i * scale, b.minZ + j * scale);
  const snow = o.snowLine ?? 900;
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const h = hs[j * (width + 1) + i]!;
      const hx = hs[j * (width + 1) + i + 1]!, hz = hs[(j + 1) * (width + 1) + i]!;
      // light from the north-west, as on a printed map
      const nx = -(hx - h) / scale, nz = -(hz - h) / scale;
      const l = Math.hypot(nx, 1, nz);
      const shade = h < o.level ? 1 : Math.min(1.35, Math.max(0.35, 0.55 + 0.9 * ((nx * -0.55 + 0.62 + nz * -0.55) / l)));
      const [r, g, bl] = tint(h, o.level, snow);
      let k = shade;
      if (o.contours && h > o.level) {
        const step = o.contours;
        if (Math.floor(h / step) !== Math.floor(hx / step) || Math.floor(h / step) !== Math.floor(hz / step)) k *= 0.72;
      }
      c.set(i, j, Math.min(255, r * k), Math.min(255, g * k), Math.min(255, bl * k));
    }
  }
  const px = (x: number): number => (x - b.minX) / scale, pz = (z: number): number => (z - b.minZ) / scale;
  if (o.road) {
    const road = o.road;
    const w = Math.max(1.6, (road.halfWidth * 2) / scale);
    let prev = road.sample(0).position;
    for (let d = 2; d <= road.length + 1; d += 2) {
      const p = road.sample(d).position;
      let color: [number, number, number] = [250, 246, 230];
      for (const s of o.spans ?? []) if (d >= s.from && d <= s.to) color = s.color;
      c.line(px(prev.x), pz(prev.z), px(p.x), pz(p.z), w, color[0], color[1], color[2]);
      prev = p;
    }
    // a tick every 500 m, a longer one at the start
    for (let d = 0; d < road.length; d += 500) {
      const s = road.sample(d);
      const len = d === 0 ? 26 : 14;
      c.line(px(s.position.x - s.right.x * len), pz(s.position.z - s.right.z * len), px(s.position.x + s.right.x * len), pz(s.position.z + s.right.z * len), 1.6, 20, 20, 20);
    }
  }
  for (const m of o.marks ?? []) c.disc(px(m.x), pz(m.z), m.radius ?? 4, m.color[0], m.color[1], m.color[2]);
  c.save(file);
  return { width, height };
}
