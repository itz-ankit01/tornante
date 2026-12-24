/**
 * The game screens: what the modes of `src/game` put on screen on top of the HUD (`src/hud`).
 *
 *   mode chip      under the HUD's "Next" chip: the mode, the lap and its running clock; in a
 *                  time trial also the difference at the last split and the best lap
 *   route map      the whole loop, north up, with the start line, the numbered places and the
 *                  car on it (N shows and hides it; it also comes up as the briefing at the start)
 *   countdown      3 · 2 · 1 · Go
 *   lap summary    a card over the held game: time, average and top speed, how clean the lap was,
 *                  split times and the best lap in a time trial, and what to do next
 *
 * DOM only. The layer mounts inside the HUD's root element so that it shares the HUD's scale
 * (`--u`), colours and glass, and hides with it: it reads the HUD's documented data attributes
 * (`data-drive`, `data-screen`, `data-tier`, `data-units`) and reuses four of its classes
 * (`hud2-glass`, `hud2-button`, `hud2-button--primary`, `hud2-key`). Text is only ever set
 * through `textContent`.
 *
 * These screens stand in for parts the HUD does not have yet (work/round2/notes.md asks its owner
 * to take them over); nothing in `src/hud` is changed for them.
 */
import type { RoadPath } from './types';
import {
  countLabel,
  formatClock,
  formatDelta,
  formatLapTime,
  type GameMode,
  type GamePhase,
  type GameRoute,
  type LapSummary,
  MODE_LABEL,
  MODE_OBJECTIVE,
  offsetFromStart,
} from '../game';

export type ScreenAction = 'continue' | 'trial' | 'tour';

/** What the mode chip and the route map show each frame. */
export interface ScreenFrame {
  mode: GameMode;
  phase: GamePhase;
  lap: number;
  /** seconds on the lap's clock */
  lapTime: number;
  /** time trial: difference at the last split, or null */
  delta: number | null;
  /** time trial: the best lap, or null */
  bestTime: number | null;
  /** metres past the start line */
  offset: number;
  /** car position, world space */
  x: number;
  z: number;
}

/** copies a link with the best lap in it */
export const SHARE_LABEL = 'Challenge a friend';

/** What the challenges and the race add to a lap summary. */
export interface SummaryExtras {
  /** the race against a ghost: "You beat your friend by 1.24 s" */
  readonly versus: string;
  /** medals this lap won, else what is closest */
  readonly medals: readonly string[];
  /** copies a link to the best lap; the text to show on the button. Null when there is no lap to send. */
  readonly share: (() => Promise<string>) | null;
}

export interface GameScreens {
  /** the lap summary is up (the app holds the game while it is) */
  readonly summaryOpen: boolean;
  readonly mapVisible: boolean;
  setRoute(route: GameRoute, road: RoadPath): void;
  update(frame: ScreenFrame): void;
  /** Shows or hides the route map; `forMs` hides it again by itself (the briefing). */
  setMapVisible(visible: boolean, forMs?: number): void;
  /** A digit of the countdown, "Go" (which leaves by itself), or null to clear. */
  showCountdown(text: string | null): void;
  /** `autoContinueSeconds`: continue by itself after that long (a tour lap on autopilot). */
  showSummary(summary: LapSummary, autoContinueSeconds?: number, extras?: SummaryExtras): void;
  hideSummary(): void;
  /** Runs the summary's default action (Enter), or a named one. */
  act(action?: ScreenAction): void;
  onAction(cb: (action: ScreenAction) => void): void;
  /** Adds a "Time trial" button to the HUD's pause menu (a no-op if the menu is not there). */
  addPauseAction(onPick: () => void): void;
  dispose(): void;
}

const STYLE_ID = 'game-screens-style';
const SVG_NS = 'http://www.w3.org/2000/svg';
/** the route map's drawing box, in its own units */
const MAP_W = 200;
const MAP_H = 250;
const MAP_PAD = 16;
/** at most this many points describe the loop */
const MAP_POINTS = 640;
const GO_MS = 900;

const u = (n: number): string => `calc(var(--u) * ${n})`;
const fs = (n: number, min = 10): string => `max(${min}px, calc(var(--u) * ${n}))`;

const CSS = `
.gs-drive { position: absolute; inset: 0; pointer-events: none; }
.hud2[data-drive="off"] .gs-drive > :not(.gs-count) { opacity: 0; visibility: hidden; }
.hud2:not([data-screen="drive"]) .gs-drive { opacity: 0; visibility: hidden; }

/* ---------- mode chip ---------- */
.gs-chip {
  position: absolute;
  left: ${u(40)};
  top: ${u(132)};
  display: flex;
  align-items: center;
  gap: ${u(12)};
  height: ${u(38)};
  min-height: 30px;
  padding: 0 ${u(18)} 0 ${u(16)};
  border-radius: ${u(19)};
  white-space: nowrap;
  transition: opacity 300ms ease;
}
.gs-chip[data-phase="idle"] { opacity: 0; }
.gs-chip__mark { flex: none; width: ${u(5)}; height: ${u(5)}; min-width: 4px; min-height: 4px; background: var(--gold); transform: rotate(45deg); }
.gs-chip__mode { font-size: ${fs(10.5, 10.5)}; font-weight: 700; letter-spacing: 0.24em; text-transform: uppercase; color: var(--gold); }
.gs-chip__lap { font-size: ${fs(11.5, 10.5)}; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); }
.gs-chip__time { min-width: 5.2ch; font-size: ${fs(17, 14)}; font-weight: 500; color: var(--ink); }
.gs-chip__delta { font-size: ${fs(13, 11.5)}; font-weight: 600; }
.gs-chip__delta[data-tone="gain"] { color: #8fd694; }
.gs-chip__delta[data-tone="loss"] { color: var(--red); }
.gs-chip__best { font-size: ${fs(11.5, 10.5)}; font-weight: 500; letter-spacing: 0.04em; color: var(--ink-3); }
.gs-chip :empty { display: none; }

/* ---------- route map ---------- */
.gs-map {
  position: absolute;
  right: ${u(40)};
  top: ${u(126)};
  width: ${u(430)};
  padding: ${u(18)} ${u(22)} ${u(18)};
  border-radius: ${u(24)};
  opacity: 0;
  visibility: hidden;
  transform: translateY(${u(-8)});
  transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s linear 260ms;
}
.gs-map[data-visible="true"] { opacity: 1; visibility: visible; transform: none; transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s; }
.gs-map__head { display: flex; align-items: baseline; justify-content: space-between; gap: ${u(16)}; }
.gs-map__label { font-size: ${fs(10.5, 10.5)}; font-weight: 700; letter-spacing: 0.24em; text-transform: uppercase; color: var(--gold); }
.gs-map__length { font-size: ${fs(12, 11)}; font-weight: 500; color: var(--ink-3); }
.gs-map__name { margin-top: ${u(5)}; font-size: ${fs(19, 15)}; font-weight: 500; }
.gs-map__body { display: grid; grid-template-columns: ${u(176)} minmax(0, 1fr); gap: ${u(16)}; align-items: center; margin-top: ${u(10)}; }
.gs-loop { display: block; width: 100%; height: auto; overflow: visible; }
.gs-loop__road { fill: none; stroke: rgba(246, 242, 233, 0.34); stroke-width: 3.2; stroke-linejoin: round; }
.gs-loop__driven { fill: none; stroke: var(--gold); stroke-width: 3.2; stroke-linejoin: round; stroke-linecap: round; }
.gs-loop__line { stroke: var(--ink); stroke-width: 2.4; stroke-linecap: round; }
.gs-loop__pin { fill: #0b0c0e; stroke: var(--ink-2); stroke-width: 1.4; }
.gs-loop__pin[data-next="true"] { stroke: var(--gold); fill: var(--gold); }
.gs-loop__num { fill: var(--ink-2); font-size: 11px; font-weight: 600; }
.gs-loop__car-halo { fill: rgba(240, 180, 80, 0.26); }
.gs-loop__car { fill: var(--gold-hi); stroke: #0b0c0e; stroke-width: 1.6; }
.gs-loop__north { fill: var(--ink-3); font-size: 10px; font-weight: 700; letter-spacing: 0.08em; }
.gs-places { display: flex; flex-direction: column; gap: ${u(7)}; margin: 0; padding: 0; list-style: none; }
.gs-place { display: grid; grid-template-columns: ${u(18)} minmax(0, 1fr) auto; align-items: baseline; gap: ${u(7)}; font-size: ${fs(12.5, 11)}; color: var(--ink-2); }
.gs-place__num { font-size: ${fs(10.5, 10.5)}; font-weight: 700; color: var(--ink-3); }
.gs-place__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gs-place__dist { font-size: ${fs(11, 10.5)}; color: var(--ink-3); white-space: nowrap; }
.gs-place[data-next="true"] { color: var(--ink); }
.gs-place[data-next="true"] .gs-place__num { color: var(--gold); }
.gs-map__goal { margin: ${u(14)} 0 0; padding-top: ${u(13)}; border-top: 1px solid var(--hair); font-size: ${fs(12.5, 11.5)}; line-height: 1.45; color: var(--ink-2); }
.gs-map__goal b { font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; font-size: ${fs(10.5, 10.5)}; color: var(--gold); margin-right: ${u(8)}; }
.gs-keys { display: flex; flex-wrap: wrap; gap: ${u(8)} ${u(18)}; margin-top: ${u(12)}; font-size: ${fs(11.5, 10.5)}; color: var(--ink-3); }
.gs-keys > span { display: inline-flex; align-items: center; gap: ${u(8)}; white-space: nowrap; }

/* ---------- countdown ---------- */
.gs-count {
  position: absolute;
  left: 50%;
  top: 27%;
  transform: translate(-50%, -50%);
  font-size: ${fs(150, 84)};
  font-weight: 200;
  line-height: 1;
  letter-spacing: -0.02em;
  color: var(--ink);
  text-shadow: 0 ${u(4)} ${u(40)} rgba(0, 0, 0, 0.55);
  opacity: 0;
}
.gs-count[data-visible="true"] { opacity: 1; animation: gs-count 900ms var(--ease) both; }
.gs-count[data-go="true"] { color: var(--gold-hi); letter-spacing: 0.06em; font-weight: 300; }
@keyframes gs-count { from { opacity: 0; transform: translate(-50%, -50%) scale(1.5); } 22% { opacity: 1; } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }

/* ---------- lap summary ---------- */
.gs-summary {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgba(5, 6, 7, 0.5);
  -webkit-backdrop-filter: blur(${u(12)}) saturate(1.1);
  backdrop-filter: blur(${u(12)}) saturate(1.1);
  opacity: 0;
  visibility: hidden;
  transition: opacity 260ms ease, visibility 0s linear 260ms;
}
.hud2[data-glass="solid"] .gs-summary, .hud2[data-glass="auto"]:is([data-tier="low"], [data-tier="medium"], [data-backend="WebGL2"]) .gs-summary {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: rgba(5, 6, 7, 0.74);
}
.gs-summary[data-visible="true"] { pointer-events: auto; opacity: 1; visibility: visible; transition: opacity 260ms ease, visibility 0s; }
.gs-summary__panel {
  width: min(${u(720)}, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  overflow: auto;
  padding: ${u(38)} ${u(46)} ${u(30)};
  border-radius: ${u(28)};
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: linear-gradient(180deg, rgba(26, 27, 30, 0.86) 0%, rgba(9, 10, 12, 0.92) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 ${u(30)} ${u(90)} rgba(0, 0, 0, 0.5);
  transform: translateY(${u(12)}) scale(0.985);
  transition: transform 360ms var(--ease);
}
.gs-summary[data-visible="true"] .gs-summary__panel { transform: none; }
.gs-summary__head { display: flex; align-items: flex-start; justify-content: space-between; gap: ${u(24)}; }
.gs-summary__label { font-size: ${fs(11, 10.5)}; font-weight: 700; letter-spacing: 0.26em; text-transform: uppercase; color: var(--gold); }
.gs-summary__time { margin-top: ${u(10)}; font-size: ${fs(64, 40)}; font-weight: 200; letter-spacing: -0.02em; line-height: 1; }
.gs-summary__sub { margin-top: ${u(10)}; font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.gs-rating { flex: none; display: flex; align-items: center; gap: ${u(9)}; height: ${u(32)}; min-height: 26px; padding: 0 ${u(14)}; border-radius: ${u(16)}; border: 1px solid var(--hair-2); font-size: ${fs(11, 10.5)}; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; white-space: nowrap; color: var(--ink-2); }
.gs-rating::before { content: ""; width: ${u(6)}; height: ${u(6)}; min-width: 5px; min-height: 5px; border-radius: 50%; background: var(--ink-3); }
.gs-rating[data-rating="clean"] { color: #b9e6bc; border-color: rgba(143, 214, 148, 0.5); }
.gs-rating[data-rating="clean"]::before { background: #8fd694; }
.gs-rating[data-rating="rough"] { color: #ffc1b3; border-color: rgba(255, 92, 61, 0.5); }
.gs-rating[data-rating="rough"]::before { background: var(--red); }
.gs-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: ${u(18)} ${u(14)}; margin-top: ${u(26)}; padding: ${u(18)} ${u(2)} ${u(19)}; border-top: 1px solid var(--hair); border-bottom: 1px solid var(--hair); }
.gs-stat__label { font-size: ${fs(11, 10.5)}; font-weight: 600; letter-spacing: 0.24em; text-transform: uppercase; color: var(--ink-3); }
.gs-stat__figure { margin-top: ${u(8)}; white-space: nowrap; line-height: 1; }
.gs-stat__value { font-size: ${fs(21, 16)}; font-weight: 400; color: var(--ink); }
.gs-stat__unit { margin-left: ${u(5)}; font-size: ${fs(11.5, 10.5)}; font-weight: 600; letter-spacing: 0.06em; color: var(--ink-3); }
.gs-stat__unit:empty { display: none; }
.gs-splits { margin-top: ${u(18)}; }
.gs-splits:empty { display: none; }
.gs-split { display: grid; grid-template-columns: minmax(0, 1fr) auto ${u(84)}; align-items: baseline; gap: ${u(18)}; padding: ${u(5)} ${u(2)}; font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.gs-split__time { color: var(--ink); }
.gs-split__delta { text-align: right; font-weight: 600; color: var(--ink-3); }
.gs-split__delta[data-tone="gain"] { color: #8fd694; }
.gs-split__delta[data-tone="loss"] { color: var(--red); }
.gs-split--best { margin-top: ${u(6)}; padding-top: ${u(11)}; border-top: 1px solid var(--hair); color: var(--ink); }
.gs-split--best .gs-split__delta { color: var(--gold); font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; font-size: ${fs(10.5, 10.5)}; }
.gs-summary__note { margin: ${u(14)} 0 0; font-size: ${fs(12.5, 11.5)}; line-height: 1.45; color: var(--ink-3); }
.gs-summary__note:empty { display: none; }
.gs-won { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: ${u(18)}; margin-top: ${u(14)}; font-size: ${fs(14, 12.5)}; line-height: 1.6; color: var(--gold); }
.gs-won:empty { display: none; }
.gs-won > :first-child:last-child { grid-column: 1 / -1; }
.gs-actions[data-share="true"] { grid-template-columns: repeat(3, minmax(0, auto)); }
.gs-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: ${u(12)}; margin-top: ${u(24)}; }
`;

function injectStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID) !== null) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.appendChild(style);
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(doc: Document, tag: string, attributes: Record<string, string | number> = {}): SVGElement {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

/** Writes text only when it changed. */
function textWriter(node: Element): (text: string) => void {
  let last = node.textContent ?? '';
  return (text: string): void => {
    if (text === last) return;
    last = text;
    node.textContent = text;
  };
}

function attrWriter(node: Element, name: string, initial: string): (value: string) => void {
  let last = initial;
  node.setAttribute(name, initial);
  return (value: string): void => {
    if (value === last) return;
    last = value;
    node.setAttribute(name, value);
  };
}

function keycap(doc: Document, token: string): HTMLElement {
  const cap = el(doc, 'span', 'hud2-key', token);
  if (token.length > 1) cap.dataset.wide = 'esc';
  return cap;
}

function button(doc: Document, label: string, key: string, primary: boolean): HTMLButtonElement {
  const node = el(doc, 'button', primary ? 'hud2-button hud2-button--primary' : 'hud2-button');
  node.type = 'button';
  const text = el(doc, 'span', 'hud2-button__text', label);
  node.append(text);
  if (key !== '') node.append(keycap(doc, key));
  return node;
}

const KM = 1000;
const MILE = 1609.344;

function distanceText(metres: number, mph: boolean): string {
  const value = metres / (mph ? MILE : KM);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${mph ? 'mi' : 'km'}`;
}

function speedValue(mps: number, mph: boolean): string {
  return String(Math.round(mps * (mph ? 2.2369363 : 3.6)));
}

interface MapFit {
  readonly scale: number;
  readonly ox: number;
  readonly oz: number;
}

/** World metres to map units: north up, east right, the whole loop inside the box. */
function fitLoop(xs: readonly number[], zs: readonly number[]): MapFit {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i]!;
    const z = zs[i]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const scale = Math.min((MAP_W - 2 * MAP_PAD) / spanX, (MAP_H - 2 * MAP_PAD) / spanZ);
  return { scale, ox: MAP_W / 2 - ((minX + maxX) / 2) * scale, oz: MAP_H / 2 - ((minZ + maxZ) / 2) * scale };
}

export function createGameScreens(root: HTMLElement): GameScreens {
  const doc = root.ownerDocument;
  injectStyles(doc);
  // inside the HUD's root when there is one: its scale, colours and visibility then apply here too
  const host = root.querySelector<HTMLElement>('.hud2') ?? root;
  const isMph = (): boolean => host.dataset.units === 'mph';

  // --- drive layer -----------------------------------------------------------------------------
  const drive = el(doc, 'div', 'gs-drive');

  const chip = el(doc, 'div', 'gs-chip hud2-glass');
  const chipMode = el(doc, 'span', 'gs-chip__mode', '');
  const chipLap = el(doc, 'span', 'gs-chip__lap', '');
  const chipTime = el(doc, 'span', 'gs-chip__time', '');
  const chipDelta = el(doc, 'span', 'gs-chip__delta', '');
  const chipBest = el(doc, 'span', 'gs-chip__best', '');
  chip.append(el(doc, 'i', 'gs-chip__mark'), chipMode, chipLap, chipTime, chipDelta, chipBest);
  const writeChipPhase = attrWriter(chip, 'data-phase', 'idle');
  const writeChipKind = attrWriter(chip, 'data-mode', 'tour');
  const writeMode = textWriter(chipMode);
  const writeLap = textWriter(chipLap);
  const writeTime = textWriter(chipTime);
  const writeDelta = textWriter(chipDelta);
  const writeDeltaTone = attrWriter(chipDelta, 'data-tone', 'none');
  const writeBest = textWriter(chipBest);

  const map = el(doc, 'div', 'gs-map hud2-glass');
  map.setAttribute('role', 'region');
  map.setAttribute('aria-label', 'Route map');
  const mapHead = el(doc, 'div', 'gs-map__head');
  const mapLength = el(doc, 'span', 'gs-map__length', '');
  mapHead.append(el(doc, 'span', 'gs-map__label', 'Route'), mapLength);
  const mapName = el(doc, 'div', 'gs-map__name', '');
  const mapBody = el(doc, 'div', 'gs-map__body');
  const loop = svg(doc, 'svg', { viewBox: `0 0 ${MAP_W} ${MAP_H}`, 'aria-hidden': 'true', focusable: 'false' });
  loop.setAttribute('class', 'gs-loop');
  const places = el(doc, 'ol', 'gs-places');
  mapBody.append(loop, places);
  const goal = el(doc, 'p', 'gs-map__goal');
  const goalMode = el(doc, 'b', '', '');
  const goalText = el(doc, 'span', '', '');
  goal.append(goalMode, goalText);
  const keys = el(doc, 'div', 'gs-keys');
  const keyHint = (token: string, label: string): HTMLElement => {
    const item = el(doc, 'span', '');
    item.append(keycap(doc, token), el(doc, 'span', '', label));
    return item;
  };
  const trialHint = keyHint('T', 'Time trial');
  keys.append(trialHint, keyHint('N', 'Hide the map'), keyHint('Esc', 'Menu'));
  map.append(mapHead, mapName, mapBody, goal, keys);
  const writeMapVisible = attrWriter(map, 'data-visible', 'false');
  const writeGoalMode = textWriter(goalMode);
  const writeGoalText = textWriter(goalText);
  const writeTrialHint = textWriter(trialHint.lastElementChild!);

  const count = el(doc, 'div', 'gs-count', '');
  count.setAttribute('role', 'status');
  count.dataset.visible = 'false';
  drive.append(chip, map, count);

  // --- summary ---------------------------------------------------------------------------------
  const summary = el(doc, 'div', 'gs-summary');
  summary.dataset.visible = 'false';
  summary.setAttribute('role', 'dialog');
  summary.setAttribute('aria-modal', 'true');
  summary.setAttribute('aria-hidden', 'true');
  const panel = el(doc, 'div', 'gs-summary__panel hud2-glass');
  const sumHead = el(doc, 'div', 'gs-summary__head');
  const sumLead = el(doc, 'div', '');
  const sumLabel = el(doc, 'div', 'gs-summary__label', '');
  const sumTime = el(doc, 'div', 'gs-summary__time', '');
  const sumSub = el(doc, 'div', 'gs-summary__sub', '');
  sumLead.append(sumLabel, sumTime, sumSub);
  const rating = el(doc, 'div', 'gs-rating', '');
  sumHead.append(sumLead, rating);
  const stats = el(doc, 'div', 'gs-stats');
  const stat = (label: string): { value: HTMLElement; unit: HTMLElement } => {
    const box = el(doc, 'div', 'gs-stat');
    const figure = el(doc, 'div', 'gs-stat__figure');
    const value = el(doc, 'span', 'gs-stat__value', '');
    const unit = el(doc, 'span', 'gs-stat__unit', '');
    figure.append(value, unit);
    box.append(el(doc, 'div', 'gs-stat__label', label), figure);
    stats.appendChild(box);
    return { value, unit };
  };
  const statAverage = stat('Average');
  const statTop = stat('Top speed');
  const statDistance = stat('Distance');
  const statOffRoad = stat('Off the road');
  const statResets = stat('Resets');
  const statImpacts = stat('Contacts');
  const splitList = el(doc, 'div', 'gs-splits');
  const won = el(doc, 'div', 'gs-won');
  const note = el(doc, 'p', 'gs-summary__note', '');
  const actions = el(doc, 'div', 'gs-actions');
  panel.append(sumHead, stats, splitList, won, note, actions);
  summary.appendChild(panel);

  // under the HUD's own transient layer, title and menus; the summary under its graphics-reset overlay
  const hudDrive = host.querySelector('.hud2-drive');
  if (hudDrive !== null && hudDrive.parentElement === host) hudDrive.after(drive);
  else host.appendChild(drive);
  const lost = host.querySelector('.hud2-lost');
  if (lost !== null && lost.parentElement === host) lost.before(summary);
  else host.appendChild(summary);

  // --- state -----------------------------------------------------------------------------------
  let route: GameRoute | null = null;
  let fit: MapFit | null = null;
  let driven: SVGElement | null = null;
  let carHalo: SVGElement | null = null;
  let carDot: SVGElement | null = null;
  let pins: SVGElement[] = [];
  let placeRows: HTMLElement[] = [];
  let placeOffsets: number[] = [];
  let nextPlace = -2;
  let mapVisible = false;
  let mapTimer: ReturnType<typeof setTimeout> | null = null;
  let countTimer: ReturnType<typeof setTimeout> | null = null;
  let autoTimer: ReturnType<typeof setInterval> | null = null;
  let summaryOpen = false;
  let defaultAction: ScreenAction = 'continue';
  let handler: ((action: ScreenAction) => void) | null = null;
  let lastTenths = -1;
  let lastCarX = Number.NaN;
  let lastCarY = Number.NaN;
  let lastDash = -1;
  let lastUnits = '';

  const stopAuto = (): void => {
    if (autoTimer !== null) clearInterval(autoTimer);
    autoTimer = null;
  };

  const run = (action: ScreenAction): void => {
    handler?.(action);
  };

  const writePlaces = (): void => {
    if (route === null) return;
    const mph = isMph();
    mapLength.textContent = distanceText(route.length, mph);
    placeRows.forEach((row, i) => {
      const dist = row.lastElementChild;
      if (dist !== null) dist.textContent = placeOffsets[i]! < 1 ? 'Start' : distanceText(placeOffsets[i]!, mph);
    });
  };

  return {
    get summaryOpen() {
      return summaryOpen;
    },
    get mapVisible() {
      return mapVisible;
    },

    setRoute(next: GameRoute, road: RoadPath): void {
      route = next;
      mapName.textContent = next.name;
      while (loop.firstChild !== null) loop.removeChild(loop.firstChild);
      places.textContent = '';
      const n = Math.max(8, Math.min(MAP_POINTS, Math.round(next.length / 8)));
      const xs: number[] = [];
      const zs: number[] = [];
      for (let i = 0; i < n; i++) {
        const p = road.sample(next.startDistance + (next.length * i) / n).position;
        xs.push(p.x);
        zs.push(p.z);
      }
      const f = fitLoop(xs, zs);
      fit = f;
      let d = '';
      for (let i = 0; i < n; i++) d += `${i === 0 ? 'M' : 'L'}${(xs[i]! * f.scale + f.ox).toFixed(1)} ${(zs[i]! * f.scale + f.oz).toFixed(1)}`;
      d += 'Z';
      loop.appendChild(svg(doc, 'path', { class: 'gs-loop__road', d }));
      driven = svg(doc, 'path', { class: 'gs-loop__driven', d, pathLength: 1000, 'stroke-dasharray': '0 1000' });
      loop.appendChild(driven);
      lastDash = -1;

      // the start/finish line: a short stroke across the road
      const start = road.sample(next.startDistance);
      const sx = start.position.x * f.scale + f.ox;
      const sy = start.position.z * f.scale + f.oz;
      const rl = Math.hypot(start.right.x, start.right.z) || 1;
      const rx = (start.right.x / rl) * 6.5;
      const ry = (start.right.z / rl) * 6.5;
      loop.appendChild(svg(doc, 'line', { class: 'gs-loop__line', x1: (sx - rx).toFixed(1), y1: (sy - ry).toFixed(1), x2: (sx + rx).toFixed(1), y2: (sy + ry).toFixed(1) }));

      // the places, numbered on the loop and listed beside it
      pins = [];
      placeRows = [];
      placeOffsets = [];
      const cx = MAP_W / 2;
      const cy = MAP_H / 2;
      next.landmarks.forEach((mark, i) => {
        const p = road.sample(mark.distance).position;
        const px = p.x * f.scale + f.ox;
        const py = p.z * f.scale + f.oz;
        const pin = svg(doc, 'rect', { class: 'gs-loop__pin', x: -3, y: -3, width: 6, height: 6, transform: `translate(${px.toFixed(1)} ${py.toFixed(1)}) rotate(45)` });
        pin.setAttribute('data-next', 'false');
        loop.appendChild(pin);
        pins.push(pin);
        // the number stands outside the loop, away from its middle
        const ax = px - cx;
        const ay = py - cy;
        const al = Math.hypot(ax, ay) || 1;
        const label = svg(doc, 'text', { class: 'gs-loop__num', x: (px + (ax / al) * 11).toFixed(1), y: (py + (ay / al) * 11 + 3.8).toFixed(1), 'text-anchor': 'middle' });
        label.textContent = String(i + 1);
        loop.appendChild(label);

        const row = el(doc, 'li', 'gs-place');
        row.dataset.next = 'false';
        row.append(el(doc, 'span', 'gs-place__num', String(i + 1)), el(doc, 'span', 'gs-place__name', mark.name), el(doc, 'span', 'gs-place__dist', ''));
        places.appendChild(row);
        placeRows.push(row);
        placeOffsets.push(offsetFromStart(next, mark.distance));
      });
      const north = svg(doc, 'text', { class: 'gs-loop__north', x: MAP_W - 6, y: 12, 'text-anchor': 'end' });
      north.textContent = 'N \u25b2';
      loop.appendChild(north);

      carHalo = svg(doc, 'circle', { class: 'gs-loop__car-halo', r: 8, cx: sx.toFixed(1), cy: sy.toFixed(1) });
      carDot = svg(doc, 'circle', { class: 'gs-loop__car', r: 3.6, cx: sx.toFixed(1), cy: sy.toFixed(1) });
      loop.append(carHalo, carDot);
      lastCarX = Number.NaN;
      lastCarY = Number.NaN;
      nextPlace = -2;
      lastUnits = host.dataset.units ?? '';
      writePlaces();
    },

    update(frame: ScreenFrame): void {
      writeChipPhase(frame.phase);
      writeChipKind(frame.mode);
      writeMode(MODE_LABEL[frame.mode]);
      const trial = frame.mode === 'trial';
      writeLap(trial ? '' : `Lap ${frame.lap}`);
      if (frame.phase === 'countdown') {
        writeTime('Ready');
        lastTenths = -1;
      } else if (frame.phase === 'finished') {
        writeTime(formatLapTime(frame.lapTime));
        lastTenths = -1;
      } else {
        const tenths = Math.floor(frame.lapTime * 10);
        if (tenths !== lastTenths) {
          lastTenths = tenths;
          writeTime(formatClock(frame.lapTime));
        }
      }
      if (trial && frame.delta !== null) {
        writeDelta(formatDelta(frame.delta));
        writeDeltaTone(frame.delta < 0 ? 'gain' : 'loss');
      } else {
        writeDelta('');
        writeDeltaTone('none');
      }
      writeBest(trial && frame.bestTime !== null ? `Best ${formatLapTime(frame.bestTime)}` : '');
      writeGoalMode(MODE_LABEL[frame.mode]);
      writeGoalText(MODE_OBJECTIVE[frame.mode]);
      writeTrialHint(trial ? 'Start again' : 'Time trial');

      if (!mapVisible || route === null || fit === null) return;
      // the map is only kept up to date while it is on screen
      const units = host.dataset.units ?? '';
      if (units !== lastUnits) {
        lastUnits = units;
        writePlaces();
      }
      const x = frame.x * fit.scale + fit.ox;
      const y = frame.z * fit.scale + fit.oz;
      if (!(Math.abs(x - lastCarX) < 0.3 && Math.abs(y - lastCarY) < 0.3)) {
        lastCarX = x;
        lastCarY = y;
        const xs = x.toFixed(1);
        const ys = y.toFixed(1);
        carHalo?.setAttribute('cx', xs);
        carHalo?.setAttribute('cy', ys);
        carDot?.setAttribute('cx', xs);
        carDot?.setAttribute('cy', ys);
      }
      const dash = Math.round((Math.max(0, Math.min(route.length, frame.offset)) / route.length) * 1000);
      if (dash !== lastDash) {
        lastDash = dash;
        driven?.setAttribute('stroke-dasharray', `${dash} 1000`);
      }
      let next = placeOffsets.findIndex((offset) => offset > frame.offset + 1);
      if (next < 0) next = 0; // after the last place the next one is the line again
      if (next !== nextPlace) {
        nextPlace = next;
        pins.forEach((pin, i) => pin.setAttribute('data-next', i === next ? 'true' : 'false'));
        placeRows.forEach((row, i) => {
          row.dataset.next = i === next ? 'true' : 'false';
        });
      }
    },

    setMapVisible(visible: boolean, forMs?: number): void {
      if (mapTimer !== null) clearTimeout(mapTimer);
      mapTimer = null;
      mapVisible = visible;
      writeMapVisible(visible ? 'true' : 'false');
      if (visible) {
        // force the first update after showing to place everything
        lastCarX = Number.NaN;
        lastDash = -1;
        nextPlace = -2;
        if (forMs !== undefined && forMs > 0) {
          mapTimer = setTimeout(() => {
            mapTimer = null;
            mapVisible = false;
            writeMapVisible('false');
          }, forMs);
        }
      }
    },

    showCountdown(text: string | null): void {
      if (countTimer !== null) clearTimeout(countTimer);
      countTimer = null;
      if (text === null) {
        count.dataset.visible = 'false';
        return;
      }
      const go = !/^\d+$/.test(text);
      count.textContent = text;
      count.dataset.go = go ? 'true' : 'false';
      // restart the entrance animation for every new figure
      count.dataset.visible = 'false';
      void count.offsetWidth;
      count.dataset.visible = 'true';
      if (go) {
        countTimer = setTimeout(() => {
          countTimer = null;
          count.dataset.visible = 'false';
        }, GO_MS);
      }
    },

    showSummary(s: LapSummary, autoContinueSeconds?: number, extras?: SummaryExtras): void {
      stopAuto();
      const mph = isMph();
      const trial = s.mode === 'trial';
      const isBest = s.best?.isNew === true;
      sumLabel.textContent = trial ? (isBest ? 'Time trial \u00b7 new best lap' : 'Time trial \u00b7 result') : `Tour \u00b7 lap ${s.lap} complete`;
      sumTime.textContent = formatLapTime(s.time);
      sumSub.textContent = s.full ? s.routeName : `${s.routeName} \u00b7 joined part of the way round`;
      rating.dataset.rating = s.rating;
      rating.textContent = s.rating === 'clean' ? 'Clean lap' : s.rating === 'tidy' ? 'Tidy lap' : 'Rough lap';
      statAverage.value.textContent = speedValue(s.averageMps, mph);
      statAverage.unit.textContent = mph ? 'mph' : 'km/h';
      statTop.value.textContent = speedValue(s.topSpeedMps, mph);
      statTop.unit.textContent = mph ? 'mph' : 'km/h';
      const distance = distanceText(s.distance, mph).split(' ');
      statDistance.value.textContent = distance[0] ?? '';
      statDistance.unit.textContent = distance[1] ?? '';
      statOffRoad.value.textContent = countLabel(s.offRoad, 'time', 'times');
      statResets.value.textContent = countLabel(s.resets, 'reset', 'resets');
      statImpacts.value.textContent = countLabel(s.impacts, 'contact', 'contacts');

      splitList.textContent = '';
      if (trial) {
        const row = (name: string, time: string, delta: string, tone: string, extra = ''): void => {
          const line = el(doc, 'div', `gs-split${extra}`);
          const d = el(doc, 'span', 'gs-split__delta', delta);
          d.dataset.tone = tone;
          line.append(el(doc, 'span', 'gs-split__name', name), el(doc, 'span', 'gs-split__time', time), d);
          splitList.appendChild(line);
        };
        for (const split of s.splits) {
          row(split.name, formatLapTime(split.time), split.delta === null ? '' : formatDelta(split.delta), split.delta === null ? 'none' : split.delta < 0 ? 'gain' : 'loss');
        }
        if (s.best !== null) {
          const against = s.best.isNew ? s.best.previous : s.best.time;
          const delta = against === null ? '' : formatDelta(s.time - against);
          row('Finish', formatLapTime(s.time), delta, against === null ? 'none' : s.time - against < 0 ? 'gain' : 'loss');
          row('Best lap', formatLapTime(s.best.time), s.best.isNew ? 'New best' : '', 'none', ' gs-split--best');
        } else {
          row('Finish', formatLapTime(s.time), '', 'none');
        }
      }
      note.textContent =
        s.unrecorded === 'autopilot'
          ? 'The autopilot drove part of this lap, so it is not recorded as a best lap.'
          : !trial && s.assisted
            ? 'Driven with the autopilot.'
            : '';

      actions.textContent = '';
      defaultAction = trial ? 'trial' : 'continue';
      const primary = button(doc, trial ? 'Try again' : 'Drive on', 'Enter', true);
      primary.dataset.action = defaultAction;
      primary.addEventListener('click', () => run(defaultAction));
      // Esc opens the pause menu, so the way back to the tour has no key of its own: a click, or Tab then Enter
      const second = button(doc, trial ? 'Back to the tour' : 'Time trial', trial ? '' : 'T', false);
      const secondAction: ScreenAction = trial ? 'tour' : 'trial';
      second.dataset.action = secondAction;
      second.addEventListener('click', () => run(secondAction));
      actions.append(primary, second);
      won.replaceChildren(...[extras?.versus ?? '', ...(extras?.medals ?? [])].filter((line) => line !== '').map((line) => el(doc, 'div', '', line)));
      const share = extras?.share ?? null;
      actions.dataset.share = String(share !== null);
      if (share !== null) {
        const send = button(doc, SHARE_LABEL, '', false);
        send.dataset.action = 'share';
        send.addEventListener('click', () => {
          void share().then((text) => {
            send.firstElementChild!.textContent = text;
          });
        });
        actions.append(send);
      }

      summaryOpen = true;
      summary.dataset.visible = 'true';
      summary.setAttribute('aria-hidden', 'false');
      primary.focus({ preventScroll: true });

      if (autoContinueSeconds !== undefined && autoContinueSeconds > 0 && !trial) {
        let left = Math.ceil(autoContinueSeconds);
        const base = note.textContent ?? '';
        const say = (): void => {
          note.textContent = `${base === '' ? '' : `${base} `}Driving on in ${left} s.`;
        };
        say();
        autoTimer = setInterval(() => {
          left -= 1;
          if (left <= 0) {
            stopAuto();
            run('continue');
          } else {
            say();
          }
        }, 1000);
      }
    },

    hideSummary(): void {
      stopAuto();
      if (!summaryOpen) return;
      summaryOpen = false;
      summary.dataset.visible = 'false';
      summary.setAttribute('aria-hidden', 'true');
      const active = doc.activeElement as (Element & { blur?: () => void }) | null;
      if (active !== null && typeof active.blur === 'function' && summary.contains(active)) active.blur();
    },

    act(action?: ScreenAction): void {
      if (summaryOpen) run(action ?? defaultAction);
    },

    onAction(cb: (action: ScreenAction) => void): void {
      handler = cb;
    },

    addPauseAction(onPick: () => void): void {
      const list = host.querySelector('.hud2-pause__actions');
      if (list === null || list.querySelector('[data-game-action="trial"]') !== null) return;
      const node = button(doc, 'Time trial', 'T', false);
      node.dataset.gameAction = 'trial';
      node.addEventListener('click', onPick);
      list.appendChild(node);
    },

    dispose(): void {
      if (mapTimer !== null) clearTimeout(mapTimer);
      if (countTimer !== null) clearTimeout(countTimer);
      stopAuto();
      drive.remove();
      summary.remove();
      host.querySelector('[data-game-action="trial"]')?.remove();
    },
  };
}
