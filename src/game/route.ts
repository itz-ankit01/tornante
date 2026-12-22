/**
 * The route as the game modes see it: a loop with a start/finish line and named places along it.
 *
 * Distances are RoadPath distances (metres from the road's own origin). "Offset" always means
 * metres past the start line in the direction of travel, 0 <= offset < length.
 *
 * Pure data and arithmetic: no DOM, no three.js.
 */
import { LAKE_GENERATED, LAKE_ROUTE_NAME } from '../config/scene-lake';

export interface GameLandmark {
  readonly name: string;
  /** RoadPath distance, metres */
  readonly distance: number;
}

export interface GameRoute {
  readonly id: string;
  /** the name shown on the route map and the lap summary */
  readonly name: string;
  readonly length: number;
  readonly closed: boolean;
  /** RoadPath distance of the start/finish line */
  readonly startDistance: number;
  /** RoadPath distance where the car stands for a standing start, just behind the line */
  readonly gridDistance: number;
  /** in driving order from the start line; the first one stands on the line itself */
  readonly landmarks: readonly GameLandmark[];
}

/** A point of the lap where the time trial takes a split time. */
export interface SplitPoint {
  readonly name: string;
  /** metres past the start line */
  readonly offset: number;
}

/**
 * The start/finish line lies this far beyond the scene's spawn point, so the car as it spawns
 * stands just behind the line with its nose short of it. (The route lane paints the line there.)
 */
export const START_LINE_AHEAD_OF_SPAWN = 4;
/** A landmark closer than this to the line, or to the previous split, gives no split time. */
export const MIN_SPLIT_GAP = 150;

export function wrapDistance(distance: number, length: number): number {
  if (!(length > 0) || !Number.isFinite(distance)) return 0;
  const d = distance % length;
  return d < 0 ? d + length : d;
}

/** Metres from the start line to a road distance, in the direction of travel: [0, length). */
export function offsetFromStart(route: Pick<GameRoute, 'length' | 'startDistance'>, distance: number): number {
  return wrapDistance(distance - route.startDistance, route.length);
}

/** RoadPath distance of a point `offset` metres past the start line. */
export function distanceAtOffset(route: Pick<GameRoute, 'length' | 'startDistance'>, offset: number): number {
  return wrapDistance(route.startDistance + offset, route.length);
}

function makeRoute(id: string, name: string, length: number, spawnDistance: number, landmarks: readonly GameLandmark[]): GameRoute {
  const startDistance = wrapDistance(spawnDistance + START_LINE_AHEAD_OF_SPAWN, length);
  const base = { length, startDistance };
  const sorted = landmarks
    .filter((mark) => Number.isFinite(mark.distance) && mark.name !== '')
    .map((mark) => ({ name: mark.name, distance: wrapDistance(mark.distance, length) }))
    .sort((a, b) => offsetFromStart(base, a.distance) - offsetFromStart(base, b.distance));
  return Object.freeze({
    id,
    name,
    length,
    closed: true,
    startDistance,
    gridDistance: wrapDistance(spawnDistance, length),
    landmarks: Object.freeze(sorted),
  });
}

/**
 * The lake loop. Its places are the sections of config/scene-lake.ts: each at the distance where
 * it begins, except the first (pinned to the start line), the viaduct (at the deck itself) and
 * the overlook (at its lay-by). `roadLength` is the built road's length: the generated distances
 * are scaled onto it, so a road re-sampled a little longer or shorter keeps its places.
 */
export function lakeRoute(roadLength: number, spawnDistance: number): GameRoute {
  const scale = LAKE_GENERATED.length > 0 ? roadLength / LAKE_GENERATED.length : 1;
  const startDistance = wrapDistance(spawnDistance + START_LINE_AHEAD_OF_SPAWN, roadLength);
  const landmarks = LAKE_GENERATED.sections.map((section, index): GameLandmark => {
    if (index === 0) return { name: section.name, distance: startDistance };
    if (section.id === 'valmora') return { name: section.name, distance: LAKE_GENERATED.viaduct.from * scale };
    if (section.id === 'belvedere') return { name: section.name, distance: LAKE_GENERATED.overlook * scale };
    return { name: section.name, distance: section.from * scale };
  });
  return makeRoute('lake-mirolo', LAKE_ROUTE_NAME, roadLength, spawnDistance, landmarks);
}

/** The beech-forest loop (config/scene-autumn.ts). Our own names, at fixed shares of the lap. */
export function forestRoute(roadLength: number, spawnDistance: number): GameRoute {
  const startDistance = wrapDistance(spawnDistance + START_LINE_AHEAD_OF_SPAWN, roadLength);
  const at = (share: number): number => startDistance + roadLength * share;
  return makeRoute('beech-forest', 'Anello della Faggeta', roadLength, spawnDistance, [
    { name: 'La Faggeta', distance: startDistance },
    { name: 'Il Crinale', distance: at(0.24) },
    { name: 'Curva del Tasso', distance: at(0.47) },
    { name: 'Fosso Scuro', distance: at(0.72) },
  ]);
}

/**
 * Where the time trial takes split times: every landmark that is far enough from the line and
 * from the split before it. The finish line is not in the list; it is the lap time.
 */
export function splitPoints(route: GameRoute, minGap: number = MIN_SPLIT_GAP): SplitPoint[] {
  const out: SplitPoint[] = [];
  let last = 0;
  for (const mark of route.landmarks) {
    const offset = offsetFromStart(route, mark.distance);
    if (offset < minGap || offset > route.length - minGap) continue;
    if (out.length > 0 && offset - last < minGap) continue;
    out.push({ name: mark.name, offset });
    last = offset;
  }
  return out;
}
