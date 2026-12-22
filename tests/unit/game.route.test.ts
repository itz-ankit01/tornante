import { describe, expect, it } from 'vitest';
import { LAKE_GENERATED, LAKE_SCENES } from '../../src/config/scene-lake';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { GAME_TITLE } from '../../src/config/brand';
import {
  distanceAtOffset,
  forestRoute,
  lakeRoute,
  MIN_SPLIT_GAP,
  offsetFromStart,
  splitPoints,
  START_LINE_AHEAD_OF_SPAWN,
  wrapDistance,
} from '../../src/game';

const LAKE_SPAWN = LAKE_SCENES.day.road.spawnDistance;

describe('route arithmetic', () => {
  it('wraps distances onto the loop', () => {
    expect(wrapDistance(-10, 1000)).toBe(990);
    expect(wrapDistance(1000, 1000)).toBe(0);
    expect(wrapDistance(2345, 1000)).toBe(345);
    expect(wrapDistance(Number.NaN, 1000)).toBe(0);
    expect(wrapDistance(5, 0)).toBe(0);
  });

  it('measures offsets from the start line in the direction of travel', () => {
    const route = { length: 1000, startDistance: 64 };
    expect(offsetFromStart(route, 64)).toBe(0);
    expect(offsetFromStart(route, 164)).toBe(100);
    expect(offsetFromStart(route, 60)).toBe(996);
    expect(distanceAtOffset(route, 996)).toBe(60);
    expect(distanceAtOffset(route, 0)).toBe(64);
  });
});

describe('the lake route', () => {
  const route = lakeRoute(LAKE_GENERATED.length, LAKE_SPAWN);

  it('puts the start line just beyond the spawn point and the grid on the spawn point', () => {
    expect(route.startDistance).toBe(LAKE_SPAWN + START_LINE_AHEAD_OF_SPAWN);
    expect(route.gridDistance).toBe(LAKE_SPAWN);
    expect(route.closed).toBe(true);
    expect(route.length).toBe(LAKE_GENERATED.length);
  });

  it('has one landmark per section, in driving order from the line, the first on the line', () => {
    expect(route.landmarks.map((mark) => mark.name)).toEqual(LAKE_GENERATED.sections.map((section) => section.name));
    expect(route.landmarks[0]!.distance).toBe(route.startDistance);
    const offsets = route.landmarks.map((mark) => offsetFromStart(route, mark.distance));
    expect(offsets[0]).toBe(0);
    for (let i = 1; i < offsets.length; i++) expect(offsets[i]!).toBeGreaterThan(offsets[i - 1]!);
  });

  it('pins the viaduct and the overlook to the structures themselves', () => {
    const byName = new Map(route.landmarks.map((mark) => [mark.name, mark.distance]));
    expect(byName.get('Viadotto di Valmora')).toBeCloseTo(LAKE_GENERATED.viaduct.from, 6);
    expect(byName.get('Belvedere Mirolo')).toBeCloseTo(LAKE_GENERATED.overlook, 6);
  });

  it('scales the places onto a road that was built a little longer', () => {
    const longer = lakeRoute(LAKE_GENERATED.length * 1.01, LAKE_SPAWN);
    const betulleto = longer.landmarks.find((mark) => mark.name === 'Betulleto')!;
    expect(betulleto.distance).toBeCloseTo(LAKE_GENERATED.sections[1]!.from * 1.01, 6);
  });

  it('takes split times at places that are apart from the line and from each other', () => {
    const splits = splitPoints(route);
    expect(splits.length).toBeGreaterThanOrEqual(4);
    expect(splits.map((split) => split.name)).not.toContain(route.landmarks[0]!.name);
    let last = 0;
    for (const split of splits) {
      expect(split.offset - last).toBeGreaterThanOrEqual(MIN_SPLIT_GAP);
      expect(route.length - split.offset).toBeGreaterThanOrEqual(MIN_SPLIT_GAP);
      last = split.offset;
    }
  });
});

describe('the forest route', () => {
  const length = 2100;
  const route = forestRoute(length, SCENE_AUTUMN.road.spawnDistance);

  it('has its own places round the loop and a start line beyond the spawn point', () => {
    expect(route.startDistance).toBe(SCENE_AUTUMN.road.spawnDistance + START_LINE_AHEAD_OF_SPAWN);
    expect(route.landmarks.length).toBe(4);
    expect(offsetFromStart(route, route.landmarks[0]!.distance)).toBe(0);
    for (const mark of route.landmarks) {
      expect(mark.distance).toBeGreaterThanOrEqual(0);
      expect(mark.distance).toBeLessThan(length);
    }
    expect(splitPoints(route).length).toBe(3);
  });
});

describe('names on screen', () => {
  it('never use the name of the folder', () => {
    const names = [
      ...lakeRoute(LAKE_GENERATED.length, LAKE_SPAWN).landmarks.map((mark) => mark.name),
      ...forestRoute(2000, 150).landmarks.map((mark) => mark.name),
      lakeRoute(LAKE_GENERATED.length, LAKE_SPAWN).name,
      forestRoute(2000, 150).name,
      GAME_TITLE,
    ];
    for (const name of names) expect(name.toLowerCase()).not.toContain('strada');
  });
});
