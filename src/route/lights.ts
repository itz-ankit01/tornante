/**
 * The lights across the water (pure data, seeded): a few hamlets on the slopes round the lake,
 * each a scatter of lit windows and the odd lamp, as warm points that show from the far shore.
 * The route only says where they are and how bright; drawing them (and making them glow) is the
 * render lane's (`createLamps`).
 */
import type { Vec3 } from '../app/types';
import type { Landform } from './landform';
import { hash01 } from './noise';

/** One light, in the shape of the render lane's LampSpec. */
export interface LakeLamp {
  position: Vec3;
  /** sRGB hex */
  color: string;
  /** radiance of the lit surface in pre-exposed units (a window across the lake: about 6) */
  radiance: number;
  /** radius of the lit surface, metres */
  radius: number;
}

export interface Hamlet {
  /** bearing round the lake, degrees */
  thetaDeg: number;
  /** distance outside the shore of its middle, metres */
  shore: number;
  /** how far it spreads, metres */
  spread: number;
  lights: number;
}

/** Where people live round the lake: above the road on the gentler slopes, and up the valley. */
export const LAKE_HAMLETS: readonly Hamlet[] = [
  { thetaDeg: 24, shore: 150, spread: 70, lights: 16 },
  { thetaDeg: 74, shore: 250, spread: 90, lights: 22 },
  { thetaDeg: 108, shore: 210, spread: 60, lights: 12 },
  { thetaDeg: 168, shore: 95, spread: 40, lights: 8 },
  { thetaDeg: 193, shore: 520, spread: 130, lights: 26 },
  { thetaDeg: 218, shore: 90, spread: 45, lights: 9 },
  { thetaDeg: 300, shore: 330, spread: 60, lights: 10 },
  { thetaDeg: 338, shore: 170, spread: 55, lights: 12 },
];

const COLORS = ['#ffc98a', '#ffb866', '#ffd9a8', '#ffe7c4', '#ffac58', '#dfe9ff'] as const;

export interface LampInput {
  land: Landform;
  /** ground height at a point */
  height(x: number, z: number): number;
  /** distance from the road's centre line, metres */
  roadGap(x: number, z: number): number;
  seed: number;
  hamlets?: readonly Hamlet[];
}

export function placeLamps(input: LampInput): LakeLamp[] {
  const out: LakeLamp[] = [];
  const hamlets = input.hamlets ?? LAKE_HAMLETS;
  hamlets.forEach((h, hi) => {
    const [cx, cz] = input.land.pointAt((h.thetaDeg * Math.PI) / 180, h.shore);
    for (let i = 0; i < h.lights; i++) {
      for (let attempt = 0; attempt < 6; attempt++) {
        // a loose cluster, denser in the middle
        const r = h.spread * Math.sqrt(hash01(hi, i, attempt * 3 + 1, input.seed)) * 0.95, a = hash01(hi, i, attempt * 3 + 2, input.seed) * Math.PI * 2;
        const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
        if (input.roadGap(x, z) < 22) continue;
        const y = input.height(x, z);
        if (y < input.land.level + 1.5) continue;
        const k = hash01(hi, i, 40, input.seed);
        // most are windows; one in six is a lamp on a wall or a pole
        const lamp = k < 0.17;
        out.push({
          position: { x, y: y + (lamp ? 4.2 : 1.6 + 3.2 * hash01(hi, i, 41, input.seed)), z },
          color: COLORS[Math.floor(hash01(hi, i, 42, input.seed) * COLORS.length)]!,
          radiance: lamp ? 26 + 30 * hash01(hi, i, 43, input.seed) : 5 + 9 * hash01(hi, i, 43, input.seed),
          radius: lamp ? 0.16 : 0.32 + 0.2 * hash01(hi, i, 44, input.seed),
        });
        break;
      }
    }
  });
  return out;
}
