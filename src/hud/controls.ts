/**
 * The control reference shown on the title screen, in the pause menu and in the first-run hint,
 * plus the keycap builders they share.
 */
import { el } from './dom';
import { icon, type IconName } from './icons';

/**
 * A key as printed on its cap: a single character ('W', 'G', ','), or one of the named keys
 * 'up', 'left', 'down', 'right' (arrow keys, drawn as chevrons), 'Space' and 'Esc' (wide caps).
 */
export type KeyToken = string;

export interface ControlHint {
  readonly id: string;
  /** one or two words, for the title strip and the first-run hint */
  readonly label: string;
  /** a fuller description, for the pause menu */
  readonly detail: string;
  /**
   * Key groups. A group of four is drawn as an inverted-T cluster in the order
   * [top, left, middle, right]; any other group is drawn as a row.
   */
  readonly keys: readonly (readonly KeyToken[])[];
  /** shown on the title screen (the pause menu shows every entry) */
  readonly title: boolean;
  /** shown in the compact first-run hint */
  readonly hint: boolean;
}

/**
 * The game's controls as the HUD presents them. The keys mirror the input domain's bindings
 * (`src/input/keyboard.ts`) and the game's own keys (`src/app/game-keys.ts`: 1 to 8, B, T, N, F, J);
 * if those change, pass the new list as `HudOptions.controls`.
 */
export const HUD_CONTROLS: readonly ControlHint[] = Object.freeze([
  { id: 'drive', label: 'Drive', detail: 'Drive', keys: [['W', 'A', 'S', 'D'], ['up', 'left', 'down', 'right']], title: true, hint: true },
  { id: 'handbrake', label: 'Brake', detail: 'Brake with ABS', keys: [['Space']], title: true, hint: true },
  { id: 'gears', label: 'Gears', detail: 'Shift down, shift up', keys: [['Z', 'X']], title: false, hint: false },
  { id: 'mode', label: 'Drive mode', detail: 'Next drive mode', keys: [['G']], title: false, hint: false },
  { id: 'camera', label: 'Camera', detail: 'Next camera view', keys: [['C']], title: true, hint: true },
  { id: 'views', label: 'Views', detail: 'Camera views', keys: [['1\u20138']], title: true, hint: true },
  { id: 'lookBack', label: 'Look back', detail: 'Look back (hold)', keys: [['B']], title: false, hint: false },
  { id: 'autopilot', label: 'Autopilot', detail: 'Autopilot on or off', keys: [['P']], title: true, hint: true },
  { id: 'lights', label: 'Headlights', detail: 'Headlights on or off', keys: [['L']], title: false, hint: false },
  { id: 'repair', label: 'Repair', detail: 'Repair and reset the car', keys: [['R']], title: true, hint: false },
  { id: 'sound', label: 'Sound', detail: 'Sound on or off', keys: [['M']], title: true, hint: false },
  { id: 'trial', label: 'Time trial', detail: 'Start a time trial', keys: [['T']], title: false, hint: false },
  { id: 'map', label: 'Route map', detail: 'Route map', keys: [['N']], title: false, hint: false },
  { id: 'photo', label: 'Photo', detail: 'Photo mode', keys: [['F']], title: false, hint: false },
  { id: 'garage', label: 'Garage', detail: 'Garage and challenges', keys: [['J']], title: true, hint: false },
  { id: 'pause', label: 'Pause', detail: 'Pause menu', keys: [['Esc']], title: true, hint: true },
  { id: 'quality', label: 'Quality', detail: 'Cycle picture quality', keys: [['Q']], title: false, hint: false },
  { id: 'display', label: 'Display', detail: 'Readout, then hide display', keys: [['H']], title: false, hint: false },
] satisfies ControlHint[]);

const ARROWS: Readonly<Record<string, IconName | undefined>> = { up: 'up', down: 'down', left: 'left', right: 'right' };
const SPOKEN: Readonly<Record<string, string | undefined>> = {
  up: 'Up arrow', down: 'Down arrow', left: 'Left arrow', right: 'Right arrow', Space: 'Space bar', Esc: 'Escape',
};

/** One keycap. Arrow keys get a chevron icon; Space and Esc are wide. */
export function keycap(doc: Document, token: KeyToken): HTMLElement {
  const cap = el(doc, 'span', 'hud2-key');
  const arrow = ARROWS[token];
  if (arrow !== undefined) {
    cap.appendChild(icon(doc, arrow, 'hud2-key__icon'));
  } else {
    cap.textContent = token === 'Space' ? 'Space' : token;
  }
  if (token === 'Space') cap.dataset.wide = 'space';
  else if (token === 'Esc') cap.dataset.wide = 'esc';
  cap.setAttribute('aria-label', SPOKEN[token] ?? token);
  return cap;
}

export type KeyLayout = 'tee' | 'row';

/** A key group: with the 'tee' layout four keys form an inverted T; otherwise a simple row. */
export function keyGroup(doc: Document, tokens: readonly KeyToken[], layout: KeyLayout = 'row'): HTMLElement {
  if (layout === 'tee' && tokens.length === 4) {
    const cluster = el(doc, 'span', 'hud2-keys hud2-keys--tee');
    tokens.forEach((token, i) => {
      const cap = keycap(doc, token);
      cap.dataset.slot = i === 0 ? 'top' : i === 1 ? 'left' : i === 2 ? 'mid' : 'right';
      cluster.appendChild(cap);
    });
    return cluster;
  }
  const row = el(doc, 'span', 'hud2-keys');
  for (const token of tokens) row.appendChild(keycap(doc, token));
  return row;
}

/**
 * The key groups of a control side by side (the WASD group and the arrow group, for example).
 * `first` keeps only the first group, for compact hints.
 */
export function keyGroups(doc: Document, control: ControlHint, layout: KeyLayout = 'row', first = false): HTMLElement {
  const wrap = el(doc, 'span', 'hud2-keyset');
  const groups = first ? control.keys.slice(0, 1) : control.keys;
  groups.forEach((group, i) => {
    if (i > 0) wrap.appendChild(el(doc, 'span', 'hud2-keyset__or', 'or'));
    wrap.appendChild(keyGroup(doc, group, layout));
  });
  return wrap;
}
