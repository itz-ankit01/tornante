/**
 * Top-right corner: the sound and pause buttons, and under them the compact performance line
 * (fps · frame ms · GPU ms · backend · tier), hidden until the player presses H.
 */
import type { FrameStats } from '../app/types';
import { dataSetter, el, textSetter } from './dom';
import { perfText } from './format';
import { icon } from './icons';

export interface TopBar {
  readonly el: HTMLElement;
  setMuted(muted: boolean): void;
  setPerfVisible(visible: boolean): void;
  readonly perfVisible: boolean;
  /** Writes the performance line (call at a few hertz, and only while it is visible). */
  setPerf(stats: FrameStats): void;
  onSound(cb: () => void): void;
  onPause(cb: () => void): void;
}

function roundButton(doc: Document, label: string, shortcut: string): HTMLButtonElement {
  const button = el(doc, 'button', 'hud2-btn hud2-glass');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-keyshortcuts', shortcut);
  button.title = `${label} (${shortcut === 'Escape' ? 'Esc' : shortcut})`;
  // a mouse click must not leave keyboard focus on the button: Space is the handbrake
  button.addEventListener('mousedown', (event) => event.preventDefault());
  return button;
}

export function createTopBar(doc: Document): TopBar {
  const root = el(doc, 'div', 'hud2-top');

  const buttons = el(doc, 'div', 'hud2-top__buttons');
  const sound = roundButton(doc, 'Sound', 'M');
  const soundOn = icon(doc, 'sound');
  const soundOff = icon(doc, 'muted');
  soundOn.setAttribute('data-when', 'on');
  soundOff.setAttribute('data-when', 'off');
  sound.append(soundOn, soundOff);
  sound.setAttribute('aria-pressed', 'false');
  sound.dataset.muted = 'false';
  const pause = roundButton(doc, 'Pause', 'Escape');
  pause.appendChild(icon(doc, 'pause'));
  buttons.append(sound, pause);

  const perf = el(doc, 'div', 'hud2-perf hud2-glass');
  perf.dataset.visible = 'false';
  perf.setAttribute('aria-hidden', 'true');
  const fps = el(doc, 'span', 'hud2-perf__fps', '– fps');
  const frame = el(doc, 'span', '', 'n/a');
  const gpu = el(doc, 'span', '', 'GPU n/a');
  const backend = el(doc, 'span', '', '');
  const tier = el(doc, 'span', '', '');
  const scale = el(doc, 'span', '', '');
  const parts = [fps, frame, gpu, backend, tier, scale];
  parts.forEach((part, i) => {
    if (i > 0) perf.appendChild(el(doc, 'i', 'hud2-perf__sep'));
    perf.appendChild(part);
  });

  root.append(buttons, perf);

  const writeMuted = dataSetter(sound, 'muted', 'false');
  const writePressed = (muted: boolean): void => sound.setAttribute('aria-pressed', muted ? 'true' : 'false');
  const writeVisible = dataSetter(perf, 'visible', 'false');
  const writeFps = textSetter(fps, '– fps');
  const writeGrade = dataSetter(fps, 'grade', 'good');
  const writeFrame = textSetter(frame, 'n/a');
  const writeGpu = textSetter(gpu, 'GPU n/a');
  const writeBackend = textSetter(backend, '');
  const writeTier = textSetter(tier, '');
  const writeScale = textSetter(scale, '');
  let perfVisible = false;
  let muted = false;

  return {
    el: root,
    get perfVisible(): boolean {
      return perfVisible;
    },
    setMuted(next: boolean): void {
      if (next === muted) return;
      muted = next;
      writeMuted(next ? 'true' : 'false');
      writePressed(next);
    },
    setPerfVisible(visible: boolean): void {
      perfVisible = visible;
      writeVisible(visible ? 'true' : 'false');
    },
    setPerf(stats: FrameStats): void {
      const text = perfText(stats);
      writeFps(text.fps);
      writeGrade(text.grade);
      writeFrame(text.frame);
      writeGpu(text.gpu);
      writeBackend(text.backend);
      writeTier(text.tier);
      writeScale(text.scale);
    },
    onSound(cb: () => void): void {
      sound.addEventListener('click', () => {
        cb();
        sound.blur();
      });
    },
    onPause(cb: () => void): void {
      pause.addEventListener('click', () => {
        cb();
        pause.blur();
      });
    },
  };
}
