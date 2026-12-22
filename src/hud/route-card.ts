/**
 * Route card: a heading-up view of the road ahead, drawn on a Canvas-2D at device pixel ratio,
 * over a footer that reads "distance driven / length of the route".
 *
 * - The road comes from a cached polyline (`sampleRoute`), never from the RoadPath per frame.
 * - The map heading and the zoom are low-passed, so the view turns smoothly and never jitters.
 * - A faint graticule is fixed to the ground, so the map visibly slides and turns under the car
 *   even on a straight road.
 * - Tight bends on the road ahead are picked out in gold: a hairpin shows before it arrives.
 * - Names and distances are placed where the road is not, and keep their side from frame to frame.
 * - It redraws at most 30 times a second and not at all while the pose is unchanged. A redraw
 *   builds no strings, arrays or objects: colours, fonts, label texts and every size that depends
 *   on the card's width are made ahead of time, and helpers are handed scratch objects, not loose
 *   numbers (a number passed to a call that is not inlined is boxed on the heap).
 */
import { watchCanvasSize } from './canvas';
import { RateGate, damp } from './change';
import { el, textSetter } from './dom';
import {
  BoxList,
  LABEL_SIDES,
  PointCloud,
  TICK_COUNT,
  angleDelta,
  dampAngle,
  edgePoint,
  labelSpotFree,
  makeLabelRequest,
  makeLabelSpot,
  makeView,
  mapRangeMetres,
  northOnScreen,
  onCard,
  placeLabel,
  projectX,
  projectY,
  routePoint,
  tickPlan,
  tightBends,
  type BendRuns,
  type RoutePoint,
  type RoutePolyline,
  type ScreenPoint,
  type TickPlan,
} from './minimap-math';
import type { HudDriveState, HudLandmark, HudUnits } from './types';

/** What the card needs of the car each frame (the driving state the HUD is given). */
export type RoutePose = Pick<HudDriveState, 'position' | 'headingRad' | 'speedMps' | 'routeDistance'>;

export interface RouteCard {
  readonly el: HTMLElement;
  setRoute(poly: RoutePolyline | null, landmarks: readonly HudLandmark[]): void;
  setUnits(units: HudUnits): void;
  /** Footer caption: distance driven and the length of the route, for example "1.3" and " / 3.3 km". */
  setCaption(driven: string, total: string): void;
  /** Per-frame pose. `nextIndex` is the index of the next landmark (or -1). */
  update(nowMs: number, pose: RoutePose, nextIndex: number): void;
  /** Number of canvas redraws so far (for measurements and tests). */
  readonly draws: number;
  dispose(): void;
}

/** Design width of the card; every pixel constant below is in these units. */
const DESIGN_WIDTH = 232;
const REDRAW_HZ = 30;
const HEADING_TAU = 0.14;
const RANGE_TAU = 1.3;
/** vertical position of the car on the map, as a fraction of its height */
const ANCHOR_Y = 0.74;
/** changes smaller than these cannot be seen, so they do not trigger a redraw */
const MOVE_PX = 0.2;
const TURN_RAD = 0.0012;
const ZOOM_FRACTION = 0.0015;
/** spacing of the ground graticule's fine lines, metres; every other line is a 100 m line */
const GRID_METRES = 50;
/** at most this many landmark pins are drawn at once */
const MAX_PINS = 6;
/** a label returns to its natural side after that side has been clear for this many redraws */
const CALM_REDRAWS = 24;

const INK = '245, 241, 232';
const GOLD = '#f2b755';
const CASING = '4, 5, 6';
const BEND = '242, 183, 85';
const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
// every colour used by a redraw, built once
const ROAD_CASING = `rgba(${CASING}, 0.46)`;
const ROAD_DIM = `rgba(${INK}, 0.3)`;
const AHEAD_CASING = `rgba(${CASING}, 0.5)`;
const AHEAD_CORE = `rgba(${INK}, 0.96)`;
const BEND_SOLID = `rgba(${BEND}, 0.96)`;
const GRID_INK = `rgba(${INK}, 0.06)`;
const TICK_INK = `rgba(${INK}, 0.78)`;
const LABEL_OUTLINE = 'rgba(6, 7, 8, 0.78)';
const TICK_LABEL_INK = `rgba(${INK}, 0.72)`;
const NAME_INK = `rgba(${INK}, 0.74)`;
const NAME_INK_NEXT = `rgba(${INK}, 0.97)`;
const NAME_PLATE = 'rgba(8, 9, 11, 0.8)';
const NAME_PLATE_EDGE = 'rgba(255, 255, 255, 0.12)';
const NAME_PLATE_EDGE_NEXT = 'rgba(242, 183, 85, 0.5)';
const PIN_DARK = 'rgba(10, 11, 13, 0.92)';
const PIN_EDGE = 'rgba(10, 11, 13, 0.85)';
const CAR_OUTLINE = 'rgba(6, 7, 8, 0.7)';
const NORTH_INK = `rgba(${INK}, 0.62)`;
const ALIGN = ['left', 'right', 'center'] as const;

// Pose and smoothing state live in one typed array (doubles in closure variables would be boxed).
const CAR_X = 0;
const CAR_Z = 1;
const HEADING = 2;
const DISTANCE = 3;
const MAP_HEADING = 4;
const RANGE = 5;
const LAST_MS = 6;
const DRAWN_X = 7;
const DRAWN_Z = 8;
const DRAWN_HEADING = 9;
const DRAWN_RANGE = 10;

/** Sizes and gaps for one card width: made when the card is sized, read by every redraw. */
interface Metrics {
  /** card pixels per design unit */
  k: number;
  tickHalf: number;
  pin: number;
  pinNext: number;
  labelHeight: number;
  nameHeight: number;
  namePadX: number;
  namePadY: number;
  plateRadius: number;
  tickGap: number;
  nameGap: number;
  /** the road ahead is drawn bright out to this distance from the car, squared */
  reach2: number;
}

function makeMetrics(): Metrics {
  return {
    k: 1, tickHalf: 5.5, pin: 4.4, pinNext: 5.4, labelHeight: 12, nameHeight: 13, namePadX: 5.5, namePadY: 2.6, plateRadius: 4.5, tickGap: 12,
    nameGap: 9, reach2: 1,
  };
}

export function createRouteCard(doc: Document): RouteCard {
  const root = el(doc, 'div', 'hud2-route hud2-glass');
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', 'Route ahead');
  const canvas = el(doc, 'canvas', 'hud2-route__canvas');
  const foot = el(doc, 'div', 'hud2-route__foot');
  const footValue = el(doc, 'span', 'hud2-route__value');
  const footDriven = el(doc, 'b', 'hud2-route__driven');
  const footTotal = el(doc, 'span', 'hud2-route__total');
  footValue.append(footDriven, footTotal);
  foot.append(el(doc, 'span', 'hud2-route__label', 'Route'), footValue);
  root.append(canvas, foot);
  const writeDriven = textSetter(footDriven, '');
  const writeTotal = textSetter(footTotal, '');
  root.dataset.ready = 'false';
  const ctx = canvas.getContext('2d');

  let poly: RoutePolyline | null = null;
  let landmarks: readonly HudLandmark[] = [];
  let plan: TickPlan = tickPlan('kmh');
  let bends: BendRuns = { start: new Int32Array(0), end: new Int32Array(0), count: 0 };

  let gradCore: CanvasGradient | null = null;
  let gradDim: CanvasGradient | null = null;
  let gradCasing: CanvasGradient | null = null;
  let gradAheadCasing: CanvasGradient | null = null;
  let gradGlow: CanvasGradient | null = null;
  let gradBend: CanvasGradient | null = null;
  let labelFont = `600 10.5px ${FONT_STACK}`;
  let nameFont = `600 11px ${FONT_STACK}`;
  const m = makeMetrics();
  // The line widths handed to the canvas's setters are kept in variables of their own: a number
  // held in a variable is boxed once, when it is made, whereas one read out of an object's field
  // is boxed again every time it is passed to the canvas.
  let wCasing = 5.2, wRoad = 1.9, wAheadCasing = 6.4, wAhead = 2.7, wBend = 2.9, wTick = 1.3, wPin = 1.4, wCar = 2.6, wOutline = 2.6;
  let scaleX = 1, scaleY = 1;

  const s = new Float64Array(11);
  s.fill(Number.NaN);
  s[CAR_X] = 0;
  s[CAR_Z] = 0;
  s[HEADING] = 0;
  s[DISTANCE] = 0;
  let nextIndex = -1;
  let drawnNext = -2;
  let force = true;
  let draws = 0;
  const gate = new RateGate(1000 / REDRAW_HZ);
  const view = makeView(0, 0, 0, 1, 0, 0);
  const pt: RoutePoint = { x: 0, z: 0, dx: 1, dz: 0 };
  const pt2: RoutePoint = { x: 0, z: 0, dx: 1, dz: 0 };
  const north: ScreenPoint = { x: 0, y: 0 };
  const edge: ScreenPoint = { x: 0, y: 0 };

  // label placement: the road as drawn, what is already taken, and where each label last sat
  const cloud = new PointCloud(1024);
  const taken = new BoxList(24);
  const spot = makeLabelSpot();
  const request = makeLabelRequest();
  const area = { width: 0, height: 0, margin: 0, clearance: 0 };
  const tickX = new Float32Array(TICK_COUNT + 1);
  const tickY = new Float32Array(TICK_COUNT + 1);
  const tickNatural = new Int8Array(TICK_COUNT + 1);
  const tickSide = new Int8Array(TICK_COUNT + 1).fill(-1);
  const tickCalm = new Uint8Array(TICK_COUNT + 1);
  const tickWidth = new Float32Array(TICK_COUNT + 1).fill(Number.NaN);
  const tickUnitWidth = new Float32Array(TICK_COUNT + 1).fill(Number.NaN);
  const pinX = new Float32Array(MAX_PINS);
  const pinY = new Float32Array(MAX_PINS);
  const pinAt = new Int32Array(MAX_PINS);
  let pinSide = new Int8Array(0);
  let pinCalm = new Uint8Array(0);
  let pinWidth = new Float32Array(0);

  // a size change (first layout, window resize, new display) forces a redraw at the new resolution
  const sizer = watchCanvasSize(canvas, () => {
    force = true;
  });

  const rebuild = (w: number, h: number): void => {
    if (ctx === null || w < 2 || h < 2) return;
    const k = w / DESIGN_WIDTH;
    const cx = w / 2, cy = h * ANCHOR_Y;
    // the rest of the road fades out at the top edge of the card
    const vertical = (alpha: number, rgb: string): CanvasGradient => {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, `rgba(${rgb}, 0)`);
      g.addColorStop(0.14, `rgba(${rgb}, ${alpha})`);
      g.addColorStop(0.9, `rgba(${rgb}, ${alpha})`);
      g.addColorStop(1, `rgba(${rgb}, ${alpha * 0.55})`);
      return g;
    };
    // the road ahead is bright near the car and dissolves with distance from it
    const radial = (alpha: number, rgb: string): CanvasGradient => {
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, cy - 2 * k);
      g.addColorStop(0, `rgba(${rgb}, ${alpha})`);
      g.addColorStop(0.66, `rgba(${rgb}, ${alpha})`);
      g.addColorStop(1, `rgba(${rgb}, 0)`);
      return g;
    };
    gradDim = vertical(0.3, INK);
    gradCasing = vertical(0.46, CASING);
    gradCore = radial(0.97, INK);
    gradAheadCasing = radial(0.5, CASING);
    gradBend = radial(0.96, BEND);
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, 22 * k);
    glow.addColorStop(0, 'rgba(242, 183, 85, 0.34)');
    glow.addColorStop(0.5, 'rgba(242, 183, 85, 0.1)');
    glow.addColorStop(1, 'rgba(242, 183, 85, 0)');
    gradGlow = glow;
    // type: never below 10.5 px, whatever the size of the card
    const labelPx = Math.max(10.5, 10 * k);
    const namePx = Math.max(10.5, 11 * k);
    labelFont = `600 ${labelPx}px ${FONT_STACK}`;
    nameFont = `600 ${namePx}px ${FONT_STACK}`;
    m.k = k;
    scaleX = sizer.box.pxW / w;
    scaleY = sizer.box.pxH / h;
    wCasing = 5.2 * k;
    wRoad = 1.9 * k;
    wAheadCasing = 6.4 * k;
    wAhead = 2.7 * k;
    wBend = 2.9 * k;
    wTick = 1.3 * k;
    wPin = 1.4 * k;
    wCar = 2.6 * k;
    wOutline = 2.6 * k;
    m.tickHalf = 5.5 * k;
    m.pin = 4.4 * k;
    m.pinNext = 5.4 * k;
    m.labelHeight = labelPx * 1.15;
    m.nameHeight = namePx * 1.15;
    m.namePadX = 5.5 * k;
    m.namePadY = 2.6 * k;
    m.plateRadius = 4.5 * k;
    m.tickGap = 12 * k;
    m.nameGap = 9 * k;
    m.reach2 = (cy - 2 * k) * (cy - 2 * k);
    area.width = w;
    area.height = h;
    area.margin = 7 * k;
    area.clearance = 2.5 * k;
    tickWidth.fill(Number.NaN);
    tickUnitWidth.fill(Number.NaN);
    pinWidth.fill(Number.NaN);
  };

  /**
   * Settles which side of its anchor the requested label sits on: where it was last time if that
   * still works, otherwise the first free place — and back to its natural side only once that has
   * been clear for a while, so labels never flicker between two places. Returns -1 when it is
   * left out; otherwise `spot` holds its place.
   */
  const settle = (sides: Int8Array, calm: Uint8Array, key: number, natural: number, mustPlace: boolean): number => {
    const held = sides[key] ?? -1;
    let first = held >= 0 ? held : natural;
    if (held >= 0 && held !== natural) {
      if (labelSpotFree(spot, natural, request, area, cloud, taken)) {
        const count = (calm[key] ?? 0) + 1;
        if (count >= CALM_REDRAWS) {
          first = natural;
          calm[key] = 0;
        } else {
          calm[key] = count;
        }
      } else {
        calm[key] = 0;
      }
    }
    const side = placeLabel(spot, request, area, cloud, taken, first, mustPlace);
    sides[key] = side;
    return side;
  };

  // ---------------------------------------------------------------------------------------------
  // Drawing. One redraw is a handful of small steps rather than one long function: each stays
  // well inside what the JavaScript engine will compile to its fastest tier (a function grown
  // too large falls back to a tier that boxes every number it touches — thousands a redraw).
  // The steps share the frame's numbers through `view`, `f` and a few integers.
  // ---------------------------------------------------------------------------------------------

  /** numbers shared by the steps of one redraw */
  const f = new Float64Array(8);
  const F_W = 0;
  const F_H = 1;
  const F_RANGE = 2;
  const F_D0 = 3;
  const F_AHEAD = 4;
  const F_NORTH_X = 5;
  const F_NORTH_Y = 6;
  let aheadFirst = 0;
  let aheadLast = -1;
  let pins = 0;
  let ticks = 0;

  /** Fade for things near the top edge of the card (they are about to slide out of view). */
  const fade = (c: CanvasRenderingContext2D, y: number, from: number, over: number): void => {
    const a = (y - from) / over;
    c.globalAlpha = a >= 1 ? 1 : a > 0 ? a : 0;
  };

  /**
   * The ground: a faint graticule fixed to the world (a line every 100 m, and every 50 m close
   * up), so the map visibly slides and turns under the car even on a straight road.
   */
  const drawGround = (c: CanvasRenderingContext2D): void => {
    const w = f[F_W]!, h = f[F_H]!;
    const cy = view.cy, scale = view.scale, carX = view.carX, carZ = view.carZ;
    const halfW = (w * 0.5) / scale, up = cy / scale, down = (h - cy) / scale;
    // the card's corners in the world: forward = (cos, sin), right = (-sin, cos)
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let corner = 0; corner < 4; corner++) {
      const rx = corner % 2 === 0 ? -halfW : halfW;
      const fy = corner < 2 ? up : -down;
      const wx = carX + view.cos * fy - view.sin * rx;
      const wz = carZ + view.sin * fy + view.cos * rx;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
    }
    const i0 = Math.ceil(minX / GRID_METRES), i1 = Math.floor(maxX / GRID_METRES);
    const j0 = Math.ceil(minZ / GRID_METRES), j1 = Math.floor(maxZ / GRID_METRES);
    // a runaway zoom could ask for a huge graticule: it is decoration, so just leave it out
    if (i1 - i0 + j1 - j0 > 120) return;
    // the half-way lines fade in as the view closes up
    const minor = Math.min(1, Math.max(0, (scale * GRID_METRES - 26) / 14));
    c.lineWidth = 1;
    c.strokeStyle = GRID_INK;
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1 && minor < 0.04) break;
      c.beginPath();
      for (let i = i0; i <= i1; i++) {
        if (((i & 1) === 0) !== (pass === 0)) continue;
        const gx = i * GRID_METRES;
        c.moveTo(projectX(view, gx, minZ), projectY(view, gx, minZ));
        c.lineTo(projectX(view, gx, maxZ), projectY(view, gx, maxZ));
      }
      for (let j = j0; j <= j1; j++) {
        if (((j & 1) === 0) !== (pass === 0)) continue;
        const gz = j * GRID_METRES;
        c.moveTo(projectX(view, minX, gz), projectY(view, minX, gz));
        c.lineTo(projectX(view, maxX, gz), projectY(view, maxX, gz));
      }
      if (pass === 1) c.globalAlpha = minor * 0.55;
      c.stroke();
    }
    c.globalAlpha = 1;
  };

  /** The whole road where it crosses the card, quiet. Also notes where it runs, for the labels. */
  const drawRoad = (c: CanvasRenderingContext2D, route: RoutePolyline): void => {
    const w = f[F_W]!, h = f[F_H]!;
    const xs = route.x, zs = route.z, n = route.count;
    const margin = 30 * m.k;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    c.beginPath();
    let pen = false, prevOn = false, prevX = 0, prevY = 0;
    const total = route.closed ? n + 1 : n;
    for (let j = 0; j < total; j++) {
      const i = j === n ? 0 : j;
      const sx = projectX(view, xs[i] ?? 0, zs[i] ?? 0);
      const sy = projectY(view, xs[i] ?? 0, zs[i] ?? 0);
      const on = onCard(sx, sy, w, h, margin);
      if (j > 0 && (on || prevOn)) {
        if (!pen) c.moveTo(prevX, prevY);
        c.lineTo(sx, sy);
        pen = true;
      } else {
        if (pen) cloud.gap();
        pen = false;
      }
      // labels are kept off the road: remember where it runs
      if (on) cloud.add(sx, sy, 2.5);
      prevOn = on;
      prevX = sx;
      prevY = sy;
    }
    c.lineWidth = wCasing;
    c.strokeStyle = gradCasing ?? ROAD_CASING;
    c.stroke();
    c.lineWidth = wRoad;
    c.strokeStyle = gradDim ?? ROAD_DIM;
    c.stroke();
  };

  /**
   * The road ahead of the car, bright, as far as the edge of the lit circle around the car (the
   * stroke has faded to nothing there, so it never ends in a step) — and on that stretch the
   * tight bends in gold: a hairpin announces itself before it arrives.
   */
  const drawAhead = (c: CanvasRenderingContext2D, route: RoutePolyline): void => {
    const xs = route.x, zs = route.z, n = route.count;
    const cx = view.cx, cy = view.cy;
    const d0 = f[F_D0]!;
    const reach2 = m.reach2;
    routePoint(route, d0, pt);
    c.beginPath();
    c.moveTo(projectX(view, pt.x, pt.z), projectY(view, pt.x, pt.z));
    const first = Math.floor(d0 / route.step) + 1;
    const steps = Math.floor((route.closed ? route.length * 0.92 : route.length - d0) / route.step);
    let last = first - 1;
    for (let step = 0; step < steps; step++) {
      let i = first + step;
      if (route.closed) i %= n;
      else if (i >= n) break;
      const sx = projectX(view, xs[i] ?? 0, zs[i] ?? 0);
      const sy = projectY(view, xs[i] ?? 0, zs[i] ?? 0);
      c.lineTo(sx, sy);
      last = first + step;
      if ((sx - cx) * (sx - cx) + (sy - cy) * (sy - cy) > reach2) break;
    }
    aheadFirst = first;
    aheadLast = last;
    f[F_AHEAD] = last >= first ? last * route.step - d0 : 0;
    c.lineWidth = wAheadCasing;
    c.strokeStyle = gradAheadCasing ?? AHEAD_CASING;
    c.stroke();
    c.lineWidth = wAhead;
    c.strokeStyle = gradCore ?? AHEAD_CORE;
    c.stroke();

    if (bends.count === 0 || last < first) return;
    c.beginPath();
    let any = false;
    for (let b = 0; b < bends.count; b++) {
      const from = bends.start[b]!;
      let to = bends.end[b]!;
      if (to < from) to += n;
      // the stretch ahead is [first, last] in unwrapped point numbers; a loop may meet the bend one lap on
      for (let lap = 0; lap <= (route.closed ? n : 0); lap += n) {
        const lo = Math.max(from + lap, first - 1), hi = Math.min(to + lap, last);
        if (lo >= hi) continue;
        for (let j = lo; j <= hi; j++) {
          const i = j % n;
          const sx = projectX(view, xs[i] ?? 0, zs[i] ?? 0);
          const sy = projectY(view, xs[i] ?? 0, zs[i] ?? 0);
          if (j === lo) c.moveTo(sx, sy);
          else c.lineTo(sx, sy);
        }
        any = true;
      }
    }
    if (!any) return;
    c.lineWidth = wBend;
    c.strokeStyle = gradBend ?? BEND_SOLID;
    c.stroke();
  };

  /** Upcoming landmarks: where their pins go. */
  const findPins = (route: RoutePolyline): void => {
    pins = 0;
    const count = landmarks.length;
    if (nextIndex < 0 || count === 0) return;
    const w = f[F_W]!, h = f[F_H]!, d0 = f[F_D0]!;
    const limit = Math.min(f[F_AHEAD]! + 40, f[F_RANGE]! * 1.7);
    const inset = -8 * m.k;
    let before = -1;
    for (let step = 0; step < count && pins < MAX_PINS; step++) {
      let index = nextIndex + step;
      if (index >= count) {
        if (!route.closed) break;
        index -= count;
      }
      const at = landmarks[index]!.distance;
      // metres from the car to the landmark, forwards (round the loop if need be)
      let along = at - d0;
      if (route.closed && along < 0) along += route.length;
      if (along < 0 || along > limit || along < before) break;
      before = along;
      routePoint(route, at, pt);
      const sx = projectX(view, pt.x, pt.z);
      const sy = projectY(view, pt.x, pt.z);
      if (!onCard(sx, sy, w, h, inset)) continue;
      pinX[pins] = sx;
      pinY[pins] = sy;
      pinAt[pins] = index;
      pins++;
    }
  };

  /** Distance ticks along the road ahead (every tick close up, every other one when zoomed out). */
  const drawTicks = (c: CanvasRenderingContext2D, route: RoutePolyline): void => {
    const w = f[F_W]!, h = f[F_H]!, d0 = f[F_D0]!, range = f[F_RANGE]!, aheadMetres = f[F_AHEAD]!;
    const k = m.k, half = m.tickHalf;
    const labelEvery = range > 270 ? 2 : 1;
    const fadeTop = h * 0.05, fadeOver = h * 0.2, inset = -6 * k, near = 20 * k;
    ticks = 0;
    c.lineWidth = wTick;
    c.strokeStyle = TICK_INK;
    for (let t = 1; t <= TICK_COUNT; t++) {
      tickNatural[t] = -1;
      const along = t * plan.spacing;
      if (along > range * 1.25 || along > aheadMetres) break;
      ticks = t;
      // which way the road bends just here decides the natural side of the label: the outside
      routePoint(route, d0 + along + 16, pt2);
      routePoint(route, d0 + along, pt);
      const bend = pt.dx * pt2.dz - pt.dz * pt2.dx;
      const sx = projectX(view, pt.x, pt.z);
      const sy = projectY(view, pt.x, pt.z);
      if (!onCard(sx, sy, w, h, inset)) continue;
      // direction of travel on screen, and its right-hand normal
      const ux = pt.dz * view.cos - pt.dx * view.sin;
      const uy = -(pt.dx * view.cos + pt.dz * view.sin);
      const nx = -uy, ny = ux;
      fade(c, sy, fadeTop, fadeOver);
      c.beginPath();
      c.moveTo(sx - nx * half, sy - ny * half);
      c.lineTo(sx + nx * half, sy + ny * half);
      c.stroke();
      if (t % labelEvery !== 0) continue;
      // a tick right beside a landmark gives its place to the name
      let crowded = false;
      for (let p = 0; p < pins; p++) {
        if (Math.abs(pinX[p]! - sx) + Math.abs(pinY[p]! - sy) < near) crowded = true;
      }
      if (crowded) continue;
      const out = bend > 0.02 ? -1 : 1;
      tickNatural[t] = Math.abs(nx) >= Math.abs(ny) ? (nx * out >= 0 ? LABEL_SIDES.RIGHT : LABEL_SIDES.LEFT) : ny * out >= 0 ? LABEL_SIDES.BELOW : LABEL_SIDES.ABOVE;
      tickX[t] = sx;
      tickY[t] = sy;
    }
    c.globalAlpha = 1;
  };

  /** The pins themselves: a diamond on the road. */
  const drawPins = (c: CanvasRenderingContext2D): void => {
    const h = f[F_H]!;
    const pinTop = h * 0.03, pinOver = h * 0.12;
    c.lineWidth = wPin;
    for (let p = 0; p < pins; p++) {
      const sx = pinX[p]!, sy = pinY[p]!;
      const isNext = pinAt[p] === nextIndex;
      const size = isNext ? m.pinNext : m.pin;
      fade(c, sy, pinTop, pinOver);
      c.beginPath();
      c.moveTo(sx, sy - size);
      c.lineTo(sx + size, sy);
      c.lineTo(sx, sy + size);
      c.lineTo(sx - size, sy);
      c.closePath();
      c.fillStyle = isNext ? GOLD : PIN_DARK;
      c.fill();
      c.strokeStyle = isNext ? PIN_EDGE : GOLD;
      c.stroke();
    }
    c.globalAlpha = 1;
  };

  /** Where the north mark goes, and what the labels must keep clear of: the car, that mark, the pins. */
  const reserve = (): void => {
    const w = f[F_W]!, h = f[F_H]!, k = m.k, cx = view.cx, cy = view.cy;
    northOnScreen(s[MAP_HEADING]!, north);
    edgePoint(w, h, north.x, north.y, 10 * k, edge);
    const ex = edge.x, ey = edge.y;
    const northX = ex - north.x * 11 * k, northY = ey - north.y * 11 * k + 0.5 * k;
    f[F_NORTH_X] = northX;
    f[F_NORTH_Y] = northY;
    const pad = 8 * k, pin = 6 * k;
    taken.add(cx - 13 * k, cy - 15 * k, cx + 13 * k, cy + 13 * k);
    taken.add(Math.min(ex, northX) - pad, Math.min(ey, northY) - pad, Math.max(ex, northX) + pad, Math.max(ey, northY) + pad);
    for (let p = 0; p < pins; p++) taken.add(pinX[p]! - pin, pinY[p]! - pin, pinX[p]! + pin, pinY[p]! + pin);
  };

  /**
   * Place names, each on a small dark plate so that it reads even where it has to cross the road.
   * The plate is a rounded rectangle whose corners are three short straight cuts each
   * (indistinguishable from an arc at this size).
   */
  const drawNames = (c: CanvasRenderingContext2D): void => {
    if (pins === 0) return;
    const h = f[F_H]!, k = m.k;
    const pinTop = h * 0.03, pinOver = h * 0.12;
    const r = m.plateRadius, a = r * 0.134, b = r * 0.5;
    c.font = nameFont;
    c.textAlign = 'center';
    c.lineWidth = 1;
    for (let p = 0; p < pins; p++) {
      const index = pinAt[p]!;
      const text = landmarks[index]!.name;
      let width = pinWidth[index] ?? Number.NaN;
      if (width !== width) {
        width = c.measureText(text).width;
        if (index < pinWidth.length) pinWidth[index] = width;
      }
      request.ax = pinX[p]!;
      request.ay = pinY[p]!;
      request.width = width + m.namePadX * 2;
      request.height = m.nameHeight + m.namePadY * 2;
      request.gap = m.nameGap;
      if (settle(pinSide, pinCalm, index, LABEL_SIDES.RIGHT, true) < 0) continue;
      fade(c, request.ay, pinTop, pinOver);
      const isNext = index === nextIndex;
      const x0 = spot.x0, y0 = spot.y0, x1 = spot.x1, y1 = spot.y1;
      c.beginPath();
      c.moveTo(x0 + r, y0);
      c.lineTo(x1 - r, y0);
      c.lineTo(x1 - b, y0 + a);
      c.lineTo(x1 - a, y0 + b);
      c.lineTo(x1, y0 + r);
      c.lineTo(x1, y1 - r);
      c.lineTo(x1 - a, y1 - b);
      c.lineTo(x1 - b, y1 - a);
      c.lineTo(x1 - r, y1);
      c.lineTo(x0 + r, y1);
      c.lineTo(x0 + b, y1 - a);
      c.lineTo(x0 + a, y1 - b);
      c.lineTo(x0, y1 - r);
      c.lineTo(x0, y0 + r);
      c.lineTo(x0 + a, y0 + b);
      c.lineTo(x0 + b, y0 + a);
      c.closePath();
      c.fillStyle = NAME_PLATE;
      c.fill();
      c.strokeStyle = isNext ? NAME_PLATE_EDGE_NEXT : NAME_PLATE_EDGE;
      c.stroke();
      c.fillStyle = isNext ? NAME_INK_NEXT : NAME_INK;
      c.fillText(text, (x0 + x1) / 2, (y0 + y1) / 2 + 0.5 * k);
    }
    c.globalAlpha = 1;
  };

  /** The distances that still fit beside their ticks; the first one shown carries the unit. */
  const drawDistances = (c: CanvasRenderingContext2D): void => {
    const h = f[F_H]!;
    const fadeTop = h * 0.05, fadeOver = h * 0.2;
    c.font = labelFont;
    c.lineWidth = wOutline;
    c.strokeStyle = LABEL_OUTLINE;
    c.fillStyle = TICK_LABEL_INK;
    let unitShown = false;
    for (let t = 1; t <= TICK_COUNT; t++) {
      const natural = tickNatural[t]!;
      if (t > ticks || natural < 0) {
        tickSide[t] = -1;
        tickCalm[t] = 0;
        continue;
      }
      const withUnit = !unitShown;
      const text = (withUnit ? plan.labelsWithUnit[t - 1] : plan.labels[t - 1]) ?? '';
      const widths = withUnit ? tickUnitWidth : tickWidth;
      let width = widths[t]!;
      if (width !== width) {
        width = c.measureText(text).width;
        widths[t] = width;
      }
      request.ax = tickX[t]!;
      request.ay = tickY[t]!;
      request.width = width;
      request.height = m.labelHeight;
      request.gap = m.tickGap;
      if (settle(tickSide, tickCalm, t, natural, false) < 0) continue;
      unitShown = true;
      fade(c, request.ay, fadeTop, fadeOver);
      c.textAlign = ALIGN[spot.align];
      c.strokeText(text, spot.x, spot.y);
      c.fillText(text, spot.x, spot.y);
    }
    c.globalAlpha = 1;
  };

  /** The car — a gold dart on a soft glow, turned by whatever the smoothed map has yet to catch up — and the north mark. */
  const drawCarAndNorth = (c: CanvasRenderingContext2D): void => {
    const k = m.k, cx = view.cx, cy = view.cy;
    if (gradGlow !== null) {
      c.fillStyle = gradGlow;
      c.fillRect(cx - 24 * k, cy - 24 * k, 48 * k, 48 * k);
    }
    c.save();
    c.translate(cx, cy);
    c.rotate(angleDelta(s[MAP_HEADING]!, s[HEADING]!));
    c.beginPath();
    c.moveTo(0, -9.6 * k);
    c.lineTo(6.3 * k, 7 * k);
    c.lineTo(0, 3.5 * k);
    c.lineTo(-6.3 * k, 7 * k);
    c.closePath();
    c.lineJoin = 'round';
    c.lineWidth = wCar;
    c.strokeStyle = CAR_OUTLINE;
    c.stroke();
    c.fillStyle = GOLD;
    c.fill();
    c.restore();

    // north: a small gold pointer on the card's edge with an N just inside it
    const ex = edge.x, ey = edge.y;
    c.beginPath();
    c.moveTo(ex + north.x * 3.6 * k, ey + north.y * 3.6 * k);
    c.lineTo(ex - north.x * 2.4 * k - north.y * 3.2 * k, ey - north.y * 2.4 * k + north.x * 3.2 * k);
    c.lineTo(ex - north.x * 2.4 * k + north.y * 3.2 * k, ey - north.y * 2.4 * k - north.x * 3.2 * k);
    c.closePath();
    c.fillStyle = GOLD;
    c.fill();
    c.textAlign = 'center';
    c.fillStyle = NORTH_INK;
    c.fillText('N', f[F_NORTH_X]!, f[F_NORTH_Y]!);
  };

  const draw = (): void => {
    const route = poly;
    if (ctx === null || route === null) return;
    if (sizer.apply()) rebuild(sizer.box.cssW, sizer.box.cssH);
    const w = sizer.box.cssW, h = sizer.box.cssH;
    if (w < 8 || h < 8 || sizer.box.pxW < 2 || sizer.box.pxH < 2) return;
    draws++;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // heading-up transform: the car sits at the anchor, forward is up
    const mapHeading = s[MAP_HEADING]!, range = s[RANGE]!;
    view.carX = s[CAR_X]!;
    view.carZ = s[CAR_Z]!;
    view.cos = Math.cos(mapHeading);
    view.sin = Math.sin(mapHeading);
    view.cx = w * 0.5;
    view.cy = h * ANCHOR_Y;
    view.scale = (view.cy - 24 * m.k) / range;
    let d0 = s[DISTANCE]!;
    if (route.closed) {
      d0 %= route.length;
      if (d0 < 0) d0 += route.length;
    } else {
      d0 = d0 < 0 ? 0 : d0 > route.length ? route.length : d0;
    }
    f[F_W] = w;
    f[F_H] = h;
    f[F_RANGE] = range;
    f[F_D0] = d0;
    cloud.clear();
    taken.clear();

    drawGround(ctx);
    drawRoad(ctx, route);
    drawAhead(ctx, route);
    findPins(route);
    drawTicks(ctx, route);
    drawPins(ctx);
    reserve();
    // labels: place names first (they must appear), then the distances that still fit
    ctx.textBaseline = 'middle';
    drawNames(ctx);
    drawDistances(ctx);
    drawCarAndNorth(ctx);

    s[DRAWN_X] = view.carX;
    s[DRAWN_Z] = view.carZ;
    s[DRAWN_HEADING] = mapHeading;
    s[DRAWN_RANGE] = range;
    drawnNext = nextIndex;
    force = false;
  };

  return {
    el: root,
    get draws(): number {
      return draws;
    },

    setRoute(next: RoutePolyline | null, marks: readonly HudLandmark[]): void {
      poly = next !== null && next.count >= 2 && next.length > 0 ? next : null;
      landmarks = marks;
      pinSide = new Int8Array(marks.length).fill(-1);
      pinCalm = new Uint8Array(marks.length);
      pinWidth = new Float32Array(marks.length).fill(Number.NaN);
      bends = poly !== null ? tightBends(poly, 62, 16, 30, 24) : { start: new Int32Array(0), end: new Int32Array(0), count: 0 };
      tickSide.fill(-1);
      tickCalm.fill(0);
      root.dataset.ready = poly !== null ? 'true' : 'false';
      s[MAP_HEADING] = Number.NaN;
      s[RANGE] = Number.NaN;
      s[LAST_MS] = Number.NaN;
      force = true;
      if (poly === null && ctx !== null && sizer.box.pxW > 0) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, sizer.box.pxW, sizer.box.pxH);
      }
    },

    setUnits(units: HudUnits): void {
      plan = tickPlan(units);
      tickWidth.fill(Number.NaN);
      tickUnitWidth.fill(Number.NaN);
      force = true;
    },

    setCaption(driven: string, total: string): void {
      writeDriven(driven);
      writeTotal(total);
    },

    update(nowMs: number, pose: RoutePose, next: number): void {
      if (poly === null) return;
      const x = pose.position.x, z = pose.position.z, headingRad = pose.headingRad;
      // (x - x is NaN for NaN and for ±Infinity: one test for "not a usable number")
      if (x - x !== 0 || z - z !== 0 || headingRad - headingRad !== 0) return;
      const last = s[LAST_MS]!;
      const dt = last === last ? Math.min(0.1, Math.max(0, (nowMs - last) / 1000)) : 0;
      s[LAST_MS] = nowMs;
      s[CAR_X] = x;
      s[CAR_Z] = z;
      s[HEADING] = headingRad;
      nextIndex = next;
      const routeDistance = pose.routeDistance;
      s[DISTANCE] = routeDistance - routeDistance === 0 ? routeDistance : 0;
      const targetRange = mapRangeMetres(pose.speedMps);
      const mapHeading = s[MAP_HEADING]!, range = s[RANGE]!;
      if (mapHeading === mapHeading && range === range) {
        s[MAP_HEADING] = dampAngle(mapHeading, headingRad, dt, HEADING_TAU);
        s[RANGE] = damp(range, targetRange, dt, RANGE_TAU);
      } else {
        s[MAP_HEADING] = headingRad;
        s[RANGE] = targetRange;
      }
      // redraw only when the picture would change by a visible fraction of a pixel
      const nowRange = s[RANGE]!;
      const pxPerMetre = sizer.box.cssH > 0 ? (sizer.box.cssH * ANCHOR_Y) / nowRange : 1;
      const dx = (x - s[DRAWN_X]!) * pxPerMetre, dz = (z - s[DRAWN_Z]!) * pxPerMetre;
      const moved =
        force ||
        nextIndex !== drawnNext ||
        !(dx * dx + dz * dz <= MOVE_PX * MOVE_PX) ||
        !(Math.abs(angleDelta(s[DRAWN_HEADING]!, s[MAP_HEADING]!)) <= TURN_RAD) ||
        !(Math.abs(nowRange - s[DRAWN_RANGE]!) <= nowRange * ZOOM_FRACTION);
      if (!moved) return;
      if (!gate.ready(nowMs)) return;
      draw();
    },

    dispose(): void {
      sizer.dispose();
    },
  };
}
