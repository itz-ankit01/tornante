/**
 * Title and loading screen. Full-bleed: the 3D scene renders behind it once it exists.
 *
 * - Wordmark: GAME_TITLE set in the game's own monoline capitals (`wordmark.ts`) over its
 *   signature — a double centre line that runs out under the word, turns through a hairpin and
 *   comes back to the tagline. The outbound run is the loading bar; the hairpin completes when
 *   loading does.
 * - Status line under it: the loader's label and percentage, then "Press any key to drive".
 * - Control hints as keycaps along the bottom.
 * - While loading, an opaque veil hides the empty canvas: line art of a climbing road that draws
 *   itself with the progress, over an optional still of the game (`HudOptions.titleArt`).
 *
 * States: hidden → loading → ready (→ hidden), or error with a Retry button.
 */
import { GAME_TAGLINE, GAME_TITLE } from '../config/brand';
import { HUD_CONTROLS, keyGroups, type ControlHint } from './controls';
import { dataSetter, el, svg, textSetter } from './dom';
import { clamp01, progressPercent } from './format';
import { hairpinPaths } from './gauge-math';
import { createSwitchbackArt } from './title-art';
import { CAP_HEIGHT, OVERSHOOT, layoutWordmark } from './wordmark';

export type TitleState = 'hidden' | 'loading' | 'ready' | 'error';

export interface TitleOptions {
  /** URL of a still shown behind the loading screen */
  readonly art?: string;
  /** the controls to show along the bottom (those marked for the title) */
  readonly controls?: readonly ControlHint[];
}

export interface TitleScreen {
  readonly el: HTMLElement;
  readonly state: TitleState;
  show(state: 'loading' | 'ready'): void;
  hide(): void;
  setProgress(fraction: number, label: string): void;
  setError(message: string, retry: () => void): void;
  /** Runs the pending retry, as the Retry button does. Returns false when there is none. */
  retry(): boolean;
  /** The player clicked or tapped the title while it was ready. */
  onStart(cb: () => void): void;
  dispose(): void;
}

let serial = 0;

/**
 * The title as artwork: one stroked path per letter in the game's own alphabet. A title with a
 * character the alphabet lacks is set as ordinary text instead.
 */
function buildWordmark(doc: Document, title: string): HTMLElement {
  const word = el(doc, 'h1', 'hud2-mark__word');
  word.setAttribute('aria-label', title);
  const layout = layoutWordmark(title);
  if (layout === null) {
    word.dataset.face = 'text';
    const letters = Array.from(title);
    // the stylesheet sizes the word from its length, so a longer title still fits a narrow window
    word.style.setProperty('--n', String(Math.max(4, letters.length)));
    letters.forEach((letter, i) => {
      const span = el(doc, 'span', 'hud2-mark__letter', letter === ' ' ? '\u00a0' : letter);
      span.setAttribute('aria-hidden', 'true');
      span.style.setProperty('--i', String(i));
      word.appendChild(span);
    });
    return word;
  }
  word.dataset.face = 'drawn';
  const width = Math.round(layout.width * 100) / 100;
  const art = svg(doc, 'svg', {
    viewBox: `0 ${-OVERSHOOT} ${width} ${CAP_HEIGHT + OVERSHOOT * 2}`,
    'aria-hidden': 'true',
    focusable: 'false',
  });
  art.setAttribute('class', 'hud2-mark__art');
  // the stylesheet turns the word's width in cap-height units into pixels
  art.style.setProperty('--w', String(width));
  layout.glyphs.forEach((glyph, i) => {
    if (glyph.d === '') return;
    const letter = svg(doc, 'g', { class: 'hud2-mark__letter' });
    letter.style.setProperty('--i', String(i));
    letter.appendChild(svg(doc, 'path', { d: glyph.d, class: 'hud2-mark__glyph', transform: `translate(${Math.round(glyph.x * 100) / 100} 0)` }));
    art.appendChild(letter);
  });
  word.appendChild(art);
  return word;
}

export function createTitleScreen(doc: Document, options: TitleOptions = {}): TitleScreen {
  const root = el(doc, 'div', 'hud2-title');
  root.dataset.state = 'hidden';
  root.dataset.veil = 'on';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', GAME_TITLE);

  // the veil hides the empty canvas while loading; its line art draws itself with the progress
  const veil = el(doc, 'div', 'hud2-title__veil');
  if (typeof options.art === 'string' && options.art !== '') {
    // key art: fades in once it has loaded, and is simply left out if it cannot be
    const still = el(doc, 'img', 'hud2-title__art');
    still.alt = '';
    still.decoding = 'async';
    still.draggable = false;
    still.dataset.loaded = 'false';
    still.addEventListener('load', () => {
      still.dataset.loaded = 'true';
    });
    still.addEventListener('error', () => still.remove());
    still.src = options.art;
    veil.appendChild(still);
    veil.dataset.art = 'true';
  }
  const sketch = createSwitchbackArt(doc);
  veil.appendChild(sketch.el);
  const scrim = el(doc, 'div', 'hud2-title__scrim');

  // --- wordmark ----------------------------------------------------------------------------
  const body = el(doc, 'div', 'hud2-title__body');
  const mark = el(doc, 'div', 'hud2-mark');
  const word = buildWordmark(doc, GAME_TITLE);

  const turn = el(doc, 'div', 'hud2-turn');
  turn.dataset.done = 'false';
  const art = svg(doc, 'svg', { 'aria-hidden': 'true', focusable: 'false' });
  art.setAttribute('class', 'hud2-turn__art');
  const gradId = `hud2-turn-${++serial}`;
  const defs = svg(doc, 'defs');
  const grad = svg(doc, 'linearGradient', { id: gradId, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: 100, y2: 0 });
  grad.append(
    svg(doc, 'stop', { offset: 0, 'stop-color': '#f0b450', 'stop-opacity': 0 }),
    svg(doc, 'stop', { offset: 0.5, 'stop-color': '#f0b450', 'stop-opacity': 0.9 }),
    svg(doc, 'stop', { offset: 1, 'stop-color': '#f0b450', 'stop-opacity': 1 }),
  );
  defs.appendChild(grad);
  const trackOuter = svg(doc, 'path', { class: 'hud2-turn__track' });
  const trackInner = svg(doc, 'path', { class: 'hud2-turn__track' });
  const fillOuter = svg(doc, 'path', { class: 'hud2-turn__fill', pathLength: 1 });
  const fillInner = svg(doc, 'path', { class: 'hud2-turn__fill', pathLength: 1 });
  const backOuter = svg(doc, 'path', { class: 'hud2-turn__back', pathLength: 1, stroke: `url(#${gradId})` });
  const backInner = svg(doc, 'path', { class: 'hud2-turn__back', pathLength: 1, stroke: `url(#${gradId})` });
  art.append(defs, trackOuter, trackInner, fillOuter, fillInner, backOuter, backInner);
  const tagline = el(doc, 'div', 'hud2-mark__tagline', GAME_TAGLINE);
  turn.append(art, tagline);
  mark.append(word, turn);

  // --- status: loader, prompt, error ---------------------------------------------------------
  const status = el(doc, 'div', 'hud2-title__status');
  const load = el(doc, 'div', 'hud2-load');
  load.setAttribute('role', 'progressbar');
  load.setAttribute('aria-valuemin', '0');
  load.setAttribute('aria-valuemax', '100');
  load.setAttribute('aria-valuenow', '0');
  const loadLabel = el(doc, 'span', 'hud2-load__label', 'Getting ready');
  const loadPct = el(doc, 'span', 'hud2-load__pct', '0%');
  load.append(loadPct, loadLabel);

  const prompt = el(doc, 'div', 'hud2-prompt');
  prompt.append(el(doc, 'i', 'hud2-prompt__mark'), el(doc, 'span', 'hud2-prompt__text', 'Press any key to drive'));

  const error = el(doc, 'div', 'hud2-error');
  error.setAttribute('role', 'alert');
  const errorText = el(doc, 'div', 'hud2-error__text', '');
  const retryButton = el(doc, 'button', 'hud2-button hud2-button--primary', 'Retry');
  retryButton.type = 'button';
  error.append(errorText, retryButton);
  status.append(load, prompt, error);

  body.append(mark, status);

  // --- controls ----------------------------------------------------------------------------
  const controls = el(doc, 'div', 'hud2-title__controls');
  for (const control of options.controls ?? HUD_CONTROLS) {
    if (!control.title) continue;
    const item = el(doc, 'div', 'hud2-ctl');
    item.append(keyGroups(doc, control, 'tee'), el(doc, 'span', 'hud2-ctl__label', control.label));
    controls.appendChild(item);
  }

  root.append(veil, scrim, body, controls);

  // --- hairpin geometry follows the wordmark's measured size ---------------------------------
  let straightOuter = 1;
  let straightInner = 1;
  let progress = 0;
  let done = false;

  const applyProgress = (): void => {
    const p = done ? 1 : progress;
    fillOuter.style.strokeDasharray = `${(done ? 1 : p * straightOuter).toFixed(4)} 2`;
    fillInner.style.strokeDasharray = `${(done ? 1 : p * straightInner).toFixed(4)} 2`;
    sketch.setProgress(p);
  };

  const layout = (): void => {
    const width = turn.clientWidth;
    const height = turn.clientHeight;
    if (width < 16 || height < 8) return;
    const unit = height / 46;
    // the return leg comes back about two fifths of the way, and never runs into the tagline
    const backEnd = Math.max(tagline.offsetWidth + 28 * unit, width * 0.58);
    const paths = hairpinPaths(width, height, 5 * unit, backEnd);
    trackOuter.setAttribute('d', paths.outerRun);
    trackInner.setAttribute('d', paths.innerRun);
    fillOuter.setAttribute('d', paths.outerRun);
    fillInner.setAttribute('d', paths.innerRun);
    backOuter.setAttribute('d', paths.outerBack);
    backInner.setAttribute('d', paths.innerBack);
    grad.setAttribute('x1', String(paths.backEndX));
    grad.setAttribute('x2', String(Math.min(paths.bendX, paths.backEndX + Math.max(60, (paths.bendX - paths.backEndX) * 0.55))));
    straightOuter = paths.outerStraight;
    straightInner = paths.innerStraight;
    applyProgress();
  };

  let observer: ResizeObserver | null = null;
  const win = doc.defaultView;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(layout);
    observer.observe(turn);
  } else {
    win?.addEventListener('resize', layout);
  }

  // --- state ---------------------------------------------------------------------------------
  let state: TitleState = 'hidden';
  let retryHandler: (() => void) | null = null;
  let startHandler: (() => void) | null = null;
  const writeState = dataSetter(root, 'state', 'hidden');
  const writeVeil = dataSetter(root, 'veil', 'on');
  const writeDone = dataSetter(turn, 'done', 'false');
  const writeLabel = textSetter(loadLabel, 'Getting ready');
  const writePct = textSetter(loadPct, '0%');
  const writeError = textSetter(errorText, '');
  let lastPercent = -1;

  const setState = (next: TitleState): void => {
    state = next;
    writeState(next);
    done = next === 'ready';
    writeDone(done ? 'true' : 'false');
    // the opaque veil hides an empty canvas while loading; it lifts when the scene is ready
    if (next === 'ready') writeVeil('off');
    else if (next === 'loading' || next === 'error') writeVeil('on');
    applyProgress();
    if (observer === null) layout();
  };

  const retry = (): boolean => {
    const handler = retryHandler;
    retryHandler = null;
    if (handler === null) return false;
    setState('loading');
    handler();
    return true;
  };

  retryButton.addEventListener('click', (event) => {
    event.stopPropagation();
    retry();
  });

  root.addEventListener('click', () => {
    if (state === 'ready') startHandler?.();
  });

  return {
    el: root,
    get state(): TitleState {
      return state;
    },

    show(next: 'loading' | 'ready'): void {
      if (state === next) return;
      setState(next);
    },

    hide(): void {
      if (state === 'hidden') return;
      setState('hidden');
    },

    setProgress(fraction: number, label: string): void {
      progress = clamp01(fraction);
      const percent = progressPercent(fraction);
      if (percent !== lastPercent) {
        lastPercent = percent;
        writePct(`${percent}%`);
        load.setAttribute('aria-valuenow', String(percent));
        applyProgress();
      }
      writeLabel(label);
    },

    setError(message: string, onRetry: () => void): void {
      writeError(message);
      retryHandler = onRetry;
      setState('error');
      retryButton.focus({ preventScroll: true });
    },

    retry,

    onStart(cb: () => void): void {
      startHandler = cb;
    },

    dispose(): void {
      observer?.disconnect();
      win?.removeEventListener('resize', layout);
    },
  };
}
