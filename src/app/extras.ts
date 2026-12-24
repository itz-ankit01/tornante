/**
 * The garage and photo mode on screen, and the medal notices.
 *
 *   garage   J, or the pause menu: the eight challenges with their medals, and the paints they
 *            unlock, beside the car itself
 *   photo    F, or the pause menu: the game stands still, everything else leaves the screen, and the
 *            player moves round the car and takes a picture
 *
 * DOM only, mounted inside the HUD's root like ./screens.ts (same scale, colours and buttons). While
 * one is open the root carries `data-extra`, which hides everything else; the keys it uses are taken
 * before the game sees them. The HUD's own Esc arrives as its pause command (main.ts closes the
 * screen instead of pausing).
 */
import { type Career, type ChallengeStatus, MEDAL_LABEL, type MedalEvent, MEDALS, type Paint, PAINTS } from '../game';

export type ExtraName = 'garage' | 'photo';

export interface ExtrasHandlers {
  pickPaint(paint: Paint): void;
  /** degrees */
  turn(yaw: number, pitch: number): void;
  dolly(factor: number): void;
  zoom(factor: number): void;
  shoot(): void;
  close(): void;
}

export interface Extras {
  readonly open: ExtraName | null;
  show(name: ExtraName): void;
  hide(): void;
  /** a line in photo mode ("Saved to your downloads") */
  say(text: string): void;
  /** a medal won while driving: one card at a time */
  toast(event: MedalEvent): void;
  dispose(): void;
}

const u = (n: number): string => `calc(var(--u) * ${n})`;
const fs = (n: number, min = 10): string => `max(${min}px, calc(var(--u) * ${n}))`;
const STYLE_ID = 'game-extras-style';
const TOAST_MS = 5200;
/** degrees per pixel dragged, and per key press */
const DRAG = 0.28;
const KEY_TURN = 4;

const CSS = `
.hud2[data-extra] > :not(.gx) { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
.gx { position: absolute; inset: 0; pointer-events: auto; }
.gx[hidden] { display: none; }
.gx-photo { cursor: grab; touch-action: none; }
.gx-photo:active { cursor: grabbing; }
.gx-bar { position: absolute; left: 50%; bottom: ${u(34)}; transform: translateX(-50%); display: flex; align-items: center; gap: ${u(20)}; max-width: calc(100vw - 32px); padding: ${u(12)} ${u(14)} ${u(12)} ${u(24)}; border-radius: ${u(20)}; cursor: default; }
.gx-bar .hud2-button { width: auto; white-space: nowrap; }
.gx-bar__hint { white-space: nowrap; font-size: ${fs(13, 12)}; color: var(--ink-2); }
.gx-garage__panel { position: absolute; right: ${u(32)}; top: ${u(32)}; bottom: ${u(32)}; width: min(${u(560)}, calc(100vw - 32px)); overflow: auto; padding: ${u(30)} ${u(34)}; border-radius: ${u(26)}; display: flex; flex-direction: column; }
.gx-head { display: flex; align-items: baseline; justify-content: space-between; gap: ${u(16)}; }
.gx-head__title { font-size: ${fs(32, 22)}; font-weight: 300; line-height: 1; }
.gx-head__count { font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.gx-heading { margin: ${u(22)} 0 ${u(10)}; font-size: ${fs(11, 10.5)}; font-weight: 600; letter-spacing: 0.24em; text-transform: uppercase; color: var(--ink-3); }
.gx-list { list-style: none; margin: 0; padding: 0; }
.gx-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: ${u(2)} ${u(16)}; padding: ${u(9)} 0; border-top: 1px solid var(--hair); }
.gx-row__name { font-size: ${fs(15, 13)}; color: var(--ink); }
.gx-row__goal, .gx-row__next { font-size: ${fs(12, 11)}; line-height: 1.35; color: var(--ink-3); }
.gx-row__next { text-align: right; white-space: nowrap; }
.gx-row__medals { display: flex; justify-content: flex-end; align-items: center; gap: ${u(6)}; }
.gx-medal { display: block; width: ${u(15)}; height: ${u(15)}; min-width: 12px; min-height: 12px; border-radius: 50%; border: 1px solid rgba(255, 255, 255, 0.24); }
.gx-medal[data-won="bronze"] { border-color: #e0a071; background: linear-gradient(145deg, #d99461, #8a4e28); }
.gx-medal[data-won="silver"] { border-color: #eef1f4; background: linear-gradient(145deg, #e8ecef, #8b949c); }
.gx-medal[data-won="gold"] { border-color: #ffe7a8; background: linear-gradient(145deg, #fbd573, #b87f1c); }
.gx-paints { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: ${u(12)} ${u(8)}; }
.gx-paint { pointer-events: auto; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: ${u(6)}; padding: ${u(4)} 0; border: 0; background: none; border-radius: ${u(10)}; font-size: ${fs(11.5, 10.5)}; color: var(--ink-2); }
.gx-paint__dot { width: ${u(38)}; height: ${u(38)}; min-width: 28px; min-height: 28px; border-radius: 50%; border: 2px solid rgba(255, 255, 255, 0.2); box-shadow: inset 0 ${u(5)} ${u(9)} rgba(255, 255, 255, 0.24), inset 0 ${u(-6)} ${u(10)} rgba(0, 0, 0, 0.4); }
.gx-paint[aria-pressed="true"] { color: var(--ink); }
.gx-paint[aria-pressed="true"] .gx-paint__dot { border-color: var(--gold); outline: 2px solid var(--gold); outline-offset: 2px; }
.gx-paint[aria-disabled="true"] { cursor: default; color: var(--ink-3); }
.gx-paint[aria-disabled="true"] .gx-paint__dot { opacity: 0.32; }
.gx-paint:focus-visible { outline: 2px solid var(--gold-hi); outline-offset: 2px; }
.gx-garage .hud2-button { position: sticky; bottom: 0; margin-top: auto; flex: none; }
.gx-garage__gap { flex: none; height: ${u(22)}; }
.gx-toast { position: absolute; left: 50%; top: ${u(96)}; transform: translate(-50%, ${u(-14)}); display: flex; align-items: center; gap: ${u(16)}; padding: ${u(13)} ${u(24)} ${u(13)} ${u(16)}; border-radius: ${u(18)}; white-space: nowrap; opacity: 0; visibility: hidden; transition: opacity 260ms ease, transform 320ms var(--ease), visibility 0s linear 260ms; }
.gx-toast[data-visible="true"] { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 260ms ease, transform 320ms var(--ease), visibility 0s; }
.hud2:not([data-screen="drive"]) .gx-toast { visibility: hidden; }
.gx-toast .gx-medal { width: ${u(32)}; height: ${u(32)}; }
.gx-toast__title { font-size: ${fs(15, 13)}; color: var(--ink); }
.gx-toast__sub { margin-top: ${u(3)}; font-size: ${fs(12.5, 11.5)}; color: var(--ink-2); }
@media (max-height: 820px) {
  .gx-garage__panel { top: ${u(16)}; bottom: ${u(16)}; padding: ${u(20)} ${u(34)}; }
  .gx-heading { margin: ${u(14)} 0 ${u(6)}; }
  .gx-row { padding: ${u(5)} 0; }
  .gx-paints { row-gap: ${u(6)}; }
  .gx-garage__gap { height: ${u(10)}; }
}
@media (max-width: 1250px) { .gx-toast { top: ${u(196)}; } }
`;

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(doc: Document, label: string, key: string, primary: boolean, onPick: () => void): HTMLButtonElement {
  const node = el(doc, 'button', primary ? 'hud2-button hud2-button--primary' : 'hud2-button');
  node.type = 'button';
  const cap = el(doc, 'span', 'hud2-key', key);
  if (key.length > 1) cap.dataset.wide = 'esc';
  node.append(el(doc, 'span', 'hud2-button__text', label), cap);
  node.addEventListener('click', onPick);
  return node;
}

const medalCount = (n: number): string => `${n} ${n === 1 ? 'medal' : 'medals'}`;

/** "Gold: Against the clock" and what it unlocked, for the notice and the lap summary. */
export function medalText(event: MedalEvent): { title: string; sub: string } {
  return {
    title: `${MEDAL_LABEL[event.medal]} medal \u00b7 ${event.challenge.name}`,
    sub: event.unlocked.length > 0 ? `New paint in the garage: ${event.unlocked.map((p) => p.name).join(', ')}` : event.challenge.goal,
  };
}

/** "3 of 5 for silver", for a challenge's row and the "what next" line. */
export function nextText(s: ChallengeStatus): string {
  if (s.next === null) return s.value;
  const medal = MEDAL_LABEL[s.next].toLowerCase();
  if (s.value === '') return `${s.target} for ${medal}`;
  return s.challenge.unit === 'count' ? `${s.value} of ${s.target} for ${medal}` : `${s.value} \u00b7 ${s.target} for ${medal}`;
}

export function createExtras(root: HTMLElement, career: Career, paintColor: (paint: Paint) => string, on: ExtrasHandlers): Extras {
  const doc = root.ownerDocument;
  const win = doc.defaultView!;
  if (doc.getElementById(STYLE_ID) === null) {
    const style = el(doc, 'style', '', CSS);
    style.id = STYLE_ID;
    doc.head.appendChild(style);
  }
  const host = root.querySelector<HTMLElement>('.hud2') ?? root;
  let open: ExtraName | null = null;

  // --- garage ----------------------------------------------------------------------------------
  const garage = el(doc, 'div', 'gx gx-garage');
  garage.setAttribute('role', 'dialog');
  garage.setAttribute('aria-label', 'Garage');
  garage.hidden = true;
  const panel = el(doc, 'div', 'gx-garage__panel hud2-glass');
  const count = el(doc, 'span', 'gx-head__count');
  const head = el(doc, 'div', 'gx-head');
  head.append(el(doc, 'h2', 'gx-head__title', 'Garage'), count);
  const list = el(doc, 'ul', 'gx-list');
  const paints = el(doc, 'div', 'gx-paints');
  const done = button(doc, 'Drive', 'Esc', true, () => on.close());
  panel.append(head, el(doc, 'h3', 'gx-heading', 'Paint'), paints, el(doc, 'h3', 'gx-heading', 'Challenges'), list, el(doc, 'div', 'gx-garage__gap'), done);
  garage.appendChild(panel);

  const fill = (): void => {
    const total = career.medals;
    count.textContent = `${total} of ${career.maxMedals} medals`;
    list.replaceChildren(
      ...career.status().map((s) => {
        const row = el(doc, 'li', 'gx-row');
        const medals = el(doc, 'span', 'gx-row__medals');
        MEDALS.forEach((medal, i) => {
          const dot = el(doc, 'i', 'gx-medal');
          if (i < s.won) dot.dataset.won = medal;
          medals.appendChild(dot);
        });
        medals.setAttribute('aria-label', `${s.won} of 3 medals`);
        row.append(el(doc, 'span', 'gx-row__name', s.challenge.name), medals, el(doc, 'span', 'gx-row__goal', s.challenge.goal), el(doc, 'span', 'gx-row__next', nextText(s)));
        return row;
      }),
    );
    const focused = [...paints.children].indexOf(doc.activeElement as Element);
    paints.replaceChildren(
      ...PAINTS.map((paint) => {
        const free = career.unlocked(paint);
        const item = el(doc, 'button', 'gx-paint');
        item.type = 'button';
        item.dataset.paint = paint.id;
        item.setAttribute('aria-pressed', String(career.paint.id === paint.id));
        item.setAttribute('aria-disabled', String(!free));
        const dot = el(doc, 'i', 'gx-paint__dot');
        dot.style.backgroundColor = paintColor(paint);
        item.append(dot, el(doc, 'span', '', free ? paint.name : medalCount(paint.medals)));
        if (!free) item.setAttribute('aria-label', `${paint.name}, needs ${medalCount(paint.medals)}`);
        item.addEventListener('click', () => {
          if (!career.setPaint(paint.id)) return;
          on.pickPaint(paint);
          fill();
        });
        return item;
      }),
    );
    if (focused >= 0) (paints.children[focused] as HTMLElement).focus({ preventScroll: true });
  };

  // --- photo mode ------------------------------------------------------------------------------
  const photo = el(doc, 'div', 'gx gx-photo');
  photo.setAttribute('role', 'dialog');
  photo.setAttribute('aria-label', 'Photo mode');
  photo.hidden = true;
  const hint = el(doc, 'span', 'gx-bar__hint');
  hint.setAttribute('role', 'status');
  const HINT = 'Drag to turn \u00b7 scroll to zoom \u00b7 W S nearer, further';
  const bar = el(doc, 'div', 'gx-bar hud2-glass');
  bar.append(hint, button(doc, 'Take photo', 'Enter', true, () => on.shoot()), button(doc, 'Back', 'Esc', false, () => on.close()));
  photo.appendChild(bar);
  bar.addEventListener('pointerdown', (event) => event.stopPropagation());
  photo.addEventListener('pointerdown', (event) => photo.setPointerCapture(event.pointerId));
  photo.addEventListener('pointermove', (event) => {
    if (photo.hasPointerCapture(event.pointerId)) on.turn(event.movementX * DRAG, event.movementY * DRAG);
  });
  photo.addEventListener('wheel', (event) => {
    event.preventDefault();
    on.zoom(Math.exp(Math.max(-60, Math.min(60, event.deltaY)) * 0.002));
  }, { passive: false });

  const PHOTO_KEYS: Readonly<Record<string, () => void>> = {
    ArrowLeft: () => on.turn(-KEY_TURN, 0),
    KeyA: () => on.turn(-KEY_TURN, 0),
    ArrowRight: () => on.turn(KEY_TURN, 0),
    KeyD: () => on.turn(KEY_TURN, 0),
    ArrowUp: () => on.turn(0, KEY_TURN / 2),
    ArrowDown: () => on.turn(0, -KEY_TURN / 2),
    KeyW: () => on.dolly(0.94),
    KeyS: () => on.dolly(1.06),
  };
  const onKey = (event: KeyboardEvent): void => {
    if (open === null || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === 'Escape' || event.code === 'KeyM') return; // the HUD has these
    if (event.code === 'Tab') {
      // stays among this screen's own buttons
      const stops = [...(open === 'garage' ? garage : photo).querySelectorAll<HTMLElement>('button:not([aria-disabled="true"])')];
      const at = stops.indexOf(doc.activeElement as HTMLElement);
      stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus({ preventScroll: true });
      event.preventDefault();
    } else if (!event.repeat && event.code === (open === 'garage' ? 'KeyJ' : 'KeyF')) on.close();
    else if (open === 'photo') {
      const button = doc.activeElement !== null && bar.contains(doc.activeElement);
      const act = event.code === 'Enter' && !button && !event.repeat ? on.shoot : PHOTO_KEYS[event.code];
      if (act !== undefined) {
        act();
        event.preventDefault();
      }
    }
    // nothing pressed here drives the game; Enter and Space still press the button in focus
    event.stopPropagation();
  };
  win.addEventListener('keydown', onKey, true);

  // --- medal notice ----------------------------------------------------------------------------
  const toast = el(doc, 'div', 'gx-toast hud2-glass');
  toast.setAttribute('role', 'status');
  toast.dataset.visible = 'false';
  const toastMedal = el(doc, 'i', 'gx-medal');
  const toastTitle = el(doc, 'div', 'gx-toast__title');
  const toastSub = el(doc, 'div', 'gx-toast__sub');
  const toastText = el(doc, 'div', '');
  toastText.append(toastTitle, toastSub);
  toast.append(toastMedal, toastText);
  const queue: MedalEvent[] = [];
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const nextToast = (): void => {
    toastTimer = null;
    const event = queue.shift();
    toast.dataset.visible = String(event !== undefined);
    if (event === undefined) return;
    const text = medalText(event);
    toastMedal.dataset.won = event.medal;
    toastTitle.textContent = text.title;
    toastSub.textContent = text.sub;
    toastTimer = setTimeout(nextToast, TOAST_MS);
  };

  host.append(toast, garage, photo);

  return {
    get open() {
      return open;
    },
    show(name: ExtraName): void {
      open = name;
      if (name === 'garage') fill();
      hint.textContent = HINT;
      garage.hidden = name !== 'garage';
      photo.hidden = name !== 'photo';
      host.dataset.extra = name;
      (name === 'garage' ? done : bar.querySelector('button'))?.focus({ preventScroll: true });
    },
    hide(): void {
      open = null;
      garage.hidden = true;
      photo.hidden = true;
      delete host.dataset.extra;
    },
    say(text: string): void {
      hint.textContent = text;
    },
    toast(event: MedalEvent): void {
      queue.push(event);
      if (toastTimer === null) nextToast();
    },
    dispose(): void {
      if (toastTimer !== null) clearTimeout(toastTimer);
      win.removeEventListener('keydown', onKey, true);
      delete host.dataset.extra;
      toast.remove();
      garage.remove();
      photo.remove();
    },
  };
}

/** The picture on `canvas` with the game's name in the corner, as a PNG. Call it in the frame that drew it. */
export function takePicture(canvas: HTMLCanvasElement, title: string): Promise<Blob | null> {
  const copy = canvas.ownerDocument.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const ctx = copy.getContext('2d');
  if (ctx === null) return Promise.resolve(null);
  ctx.drawImage(canvas, 0, 0);
  const size = Math.max(14, Math.round(copy.height * 0.022));
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  ctx.letterSpacing = `${Math.round(size * 0.34)}px`;
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
  ctx.shadowBlur = size * 0.5;
  ctx.fillText(title.toUpperCase(), copy.width - size * 1.4, copy.height - size * 1.5);
  return new Promise((resolve) => copy.toBlob(resolve, 'image/png'));
}
