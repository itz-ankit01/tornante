/**
 * Ground-cover and roadside prop placement (pure, seeded), in road chunks so whole chunks can be
 * hidden by distance. Positions sit on the terrain/corridor surface.
 */
import type { CatmullRomRoadPath } from './road-path';
import { createRoadFrame } from './road-path';
import { asphaltHeight } from './road-mesh';
import type { TerrainModel } from './terrain-model';
import { createRng, fbm2 } from './noise';

export interface ScatterItem {
  x: number; y: number; z: number;
  yaw: number;
  /** small tilts, radians */
  tiltX: number; tiltZ: number;
  scale: number;
  /** sub-type: leaf index, mesh variant… */
  kind: number;
  /** 0..1 */
  seed: number;
}

export interface ScatterBand {
  /** lateral distance range from the centre line (both sides) */
  from: number;
  to: number;
  /** items per square metre */
  density: number;
  /** optional density mask from 0..1 noise: keep where mask > threshold */
  patchiness?: number;
}

export interface ScatterSpec {
  bands: ScatterBand[];
  kinds: number;
  scale: [number, number];
  maxTilt: number;
  /** sink below the surface (m) */
  sink?: number;
  /** lay on the asphalt surface when inside the paved width */
  onAsphalt?: boolean;
  seed: number;
}

export interface ChunkedScatter {
  /** road-distance ranges of the chunks */
  chunks: { from: number; to: number; items: ScatterItem[] }[];
  total: number;
}

/** Places items in lateral bands along the road, grouped by road chunks of `chunkLength`. */
export function scatterAlongRoad(road: CatmullRomRoadPath, terrain: TerrainModel, spec: ScatterSpec, chunkLength = 100): ChunkedScatter {
  const rng = createRng(spec.seed);
  const nChunks = Math.max(1, Math.round(road.length / chunkLength));
  const len = road.length / nChunks;
  const chunks: ChunkedScatter['chunks'] = Array.from({ length: nChunks }, (_, i) => ({ from: i * len, to: (i + 1) * len, items: [] }));
  const f = createRoadFrame();
  let total = 0;
  for (const band of spec.bands) {
    const width = band.to - band.from;
    const perMetre = band.density * width * 2; // both sides
    const count = Math.round(perMetre * road.length);
    for (let n = 0; n < count; n++) {
      const s = rng() * road.length;
      const side = rng() < 0.5 ? -1 : 1;
      const d = band.from + rng() * width;
      road.frameAt(s, f);
      const lat = side * d;
      const x = f.px + f.rx * lat, z = f.pz + f.rz * lat;
      if (band.patchiness !== undefined) {
        const mask = fbm2(x / 9, z / 9, spec.seed + 77, 3) * 0.5 + 0.5;
        if (mask < band.patchiness + (rng() - 0.5) * 0.15) continue;
      }
      // keep off the far side of narrow loops: the closest road point must be this one
      if (Math.abs(terrain.df.distanceAt(x, z) - d) > 1.5 && d > road.halfWidth + 2) continue;
      const y = d < road.halfWidth && spec.onAsphalt ? asphaltHeight(f.py, lat, road.halfWidth) + 0.004 : terrain.profileHeight(x, z, d, f.py);
      const item: ScatterItem = {
        x, y: y - (spec.sink ?? 0), z,
        yaw: rng() * Math.PI * 2,
        tiltX: (rng() - 0.5) * 2 * spec.maxTilt,
        tiltZ: (rng() - 0.5) * 2 * spec.maxTilt,
        scale: spec.scale[0] + rng() * (spec.scale[1] - spec.scale[0]),
        kind: Math.floor(rng() * spec.kinds) % spec.kinds,
        seed: rng(),
      };
      chunks[Math.min(nChunks - 1, Math.floor(s / len))]!.items.push(item);
      total++;
    }
  }
  return { chunks, total };
}

export interface SignPlacement {
  x: number; y: number; z: number;
  /** direction the sign faces (toward approaching traffic), radians about +Y */
  yaw: number;
  /** +1 the road turns left after the sign, -1 right */
  turn: number;
  type: 'chevron' | 'post';
}

/**
 * Curve signs on the outside of sharper curves for both directions of travel, and white
 * delineator posts every ~45 m on curves (alternating sides elsewhere every ~90 m).
 */
export function placeRoadsideSigns(road: CatmullRomRoadPath, terrain: TerrainModel, seed: number): SignPlacement[] {
  const rng = createRng(seed ^ 0x51a9);
  const out: SignPlacement[] = [];
  const f = createRoadFrame();
  const step = 5;
  const samples: { s: number; k: number }[] = [];
  for (let s = 0; s < road.length; s += step) samples.push({ s, k: road.frameAt(s, f).curvature });
  // curve apexes: local maxima of |k| above a threshold
  const apexes: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const a = samples[(i - 1 + samples.length) % samples.length]!, b = samples[i]!, c = samples[(i + 1) % samples.length]!;
    if (Math.abs(b.k) > 1 / 170 && Math.abs(b.k) >= Math.abs(a.k) && Math.abs(b.k) >= Math.abs(c.k)) apexes.push(b.s);
  }
  const place = (s: number, lateral: number, faceForward: boolean, type: SignPlacement['type'], turn: number): void => {
    road.frameAt(s, f);
    const x = f.px + f.rx * lateral, z = f.pz + f.rz * lateral;
    const d = Math.abs(lateral);
    const y = terrain.profileHeight(x, z, d, f.py);
    // face traffic: against the travel direction for forward traffic
    const dir = faceForward ? -1 : 1;
    const yaw = Math.atan2(f.tx * dir, f.tz * dir);
    out.push({ x, y, z, yaw, turn, type });
  };
  const edge = road.halfWidth + 1.0;
  for (const apex of apexes) {
    const k = road.frameAt(apex, f).curvature;
    const turnLeft = k > 0;
    // forward traffic: sign 70 m before the apex on the right; reverse traffic: after, on its right (our left)
    place(road.wrap(apex - 70), edge + 0.4, true, 'chevron', turnLeft ? 1 : -1);
    place(road.wrap(apex + 70), -(edge + 0.4), false, 'chevron', turnLeft ? -1 : 1);
    // posts on the outside of the curve
    const outside = turnLeft ? 1 : -1;
    for (let o = -60; o <= 60; o += 30) place(road.wrap(apex + o + (rng() - 0.5) * 4), outside * (edge + 0.2), true, 'post', 0);
  }
  for (let s = 20; s < road.length; s += 90) place(s, (Math.floor(s / 90) % 2 ? 1 : -1) * (edge + 0.2), true, 'post', 0);
  return out;
}
