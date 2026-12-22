/**
 * The HUD: a DOM overlay above the canvas.
 *
 * - Drive HUD (toggled by setVisible / the H key): speed, camera, autopilot, fps · frame ms ·
 *   GPU ms, backend, tier and render scale. DOM writes are throttled and skipped when unchanged.
 * - Flash messages (always visible, even with the drive HUD hidden: they confirm key presses).
 * - Loading screen with progress, label, error and Retry.
 * - Device-lost overlay (review decision R4): "Graphics were reset — click to continue".
 * - First-run controls hint, remembered in localStorage once dismissed.
 *
 * Text is only ever set through textContent. The game's name comes from config/brand.ts.
 */
import type { FrameStats, Hud } from '../app/types';
import {
  backendLabel,
  cameraLabel,
  CONTROL_HINTS,
  flashDurationMs,
  formatFps,
  formatMs,
  formatScale,
  formatSpeed,
  frameTimeGrade,
  progressPercent,
  tierLabel,
} from './format';
import { HUD_CSS, HUD_STYLE_ID } from './styles';
import { GAME_TAGLINE, GAME_TITLE } from '../config/brand';

const SPEED_INTERVAL_MS = 50;
const PERF_INTERVAL_MS = 250;
const HINT_DURATION_MS = 9000;
const HINT_STORAGE_KEY = 'strada.controlsHintSeen';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function injectStyles(doc: Document): void {
  if (doc.getElementById(HUD_STYLE_ID) !== null) return;
  const style = doc.createElement('style');
  style.id = HUD_STYLE_ID;
  style.textContent = HUD_CSS;
  doc.head.appendChild(style);
}

function readFlag(key: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, '1');
  } catch {
    // storage blocked: the hint will simply show again next time
  }
}

export function createHud(root: HTMLElement): Hud {
  injectStyles(root.ownerDocument);

  const hud = el('div', 'strada-hud');
  hud.setAttribute('data-strada-hud', '');

  // --- drive HUD ---------------------------------------------------------------------------
  const drive = el('div', 'strada-hud__drive');
  drive.dataset.hidden = 'false';

  const topLeft = el('div', 'strada-hud__top-left');
  topLeft.appendChild(el('div', 'strada-hud__brand', GAME_TITLE.toUpperCase()));
  const chips = el('div', 'strada-hud__chips');
  const cameraChip = el('div', 'strada-hud__chip strada-hud__glass');
  const cameraText = el('span', '', 'Chase');
  cameraChip.append(el('span', 'strada-hud__dot'), cameraText);
  const autopilotChip = el('div', 'strada-hud__chip strada-hud__glass');
  const autopilotText = el('span', '', 'Autopilot off');
  autopilotChip.append(el('span', 'strada-hud__dot'), autopilotText);
  autopilotChip.dataset.on = 'false';
  chips.append(cameraChip, autopilotChip);
  topLeft.appendChild(chips);

  const perf = el('div', 'strada-hud__perf strada-hud__glass');
  const perfMain = el('div', 'strada-hud__perf-main');
  const fpsText = el('span', '', '–');
  const msText = el('span', '', 'n/a');
  perfMain.append(fpsText, document.createTextNode(' fps · '), msText, document.createTextNode(' ms'));
  const perfGpu = el('div', 'strada-hud__perf-sub', 'GPU n/a');
  const perfBackend = el('div', 'strada-hud__perf-sub', '');
  perf.append(perfMain, perfGpu, perfBackend);

  const speed = el('div', 'strada-hud__speed strada-hud__glass');
  const speedValue = el('span', 'strada-hud__speed-value', '0');
  speed.append(speedValue, el('span', 'strada-hud__speed-unit', 'km/h'));

  const hint = el('div', 'strada-hud__hint strada-hud__glass');
  hint.dataset.visible = 'false';
  hint.appendChild(el('div', 'strada-hud__hint-title', 'Controls'));
  const hintGrid = el('div', 'strada-hud__hint-grid');
  for (const [keys, action] of CONTROL_HINTS) {
    const item = el('div', 'strada-hud__hint-item');
    item.append(el('span', 'strada-hud__key', keys), el('span', 'strada-hud__hint-action', action));
    hintGrid.appendChild(item);
  }
  hint.appendChild(hintGrid);

  drive.append(topLeft, perf, speed, hint);

  // --- flash -------------------------------------------------------------------------------
  const flashNode = el('div', 'strada-hud__flash strada-hud__glass');
  flashNode.setAttribute('role', 'status');
  flashNode.setAttribute('aria-live', 'polite');
  flashNode.dataset.visible = 'false';

  // --- loading -----------------------------------------------------------------------------
  const loading = el('div', 'strada-hud__overlay strada-hud__loading');
  loading.dataset.hidden = 'true';
  const loadingInner = el('div', 'strada-hud__loading-inner');
  const bar = el('div', 'strada-hud__bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', '0');
  const barFill = el('div', 'strada-hud__bar-fill');
  bar.appendChild(barFill);
  const meta = el('div', 'strada-hud__loading-meta');
  const loadingLabel = el('span', '', 'Preparing the forest');
  const loadingPercent = el('span', '', '0%');
  meta.append(loadingLabel, loadingPercent);
  const errorBox = el('div', 'strada-hud__error');
  errorBox.dataset.visible = 'false';
  const errorText = el('div', 'strada-hud__error-text', '');
  const retryButton = el('button', 'strada-hud__button', 'Retry');
  retryButton.type = 'button';
  errorBox.append(errorText, retryButton);
  loadingInner.append(
    el('div', 'strada-hud__wordmark', GAME_TITLE.toUpperCase()),
    el('div', 'strada-hud__tagline', GAME_TAGLINE),
    bar,
    meta,
    errorBox,
  );
  loading.appendChild(loadingInner);

  // --- device lost -------------------------------------------------------------------------
  const lost = el('div', 'strada-hud__overlay strada-hud__lost');
  lost.dataset.hidden = 'true';
  lost.setAttribute('role', 'alertdialog');
  lost.setAttribute('aria-label', 'Graphics were reset');
  const lostCard = el('div', 'strada-hud__lost-card strada-hud__glass');
  const lostButton = el('button', 'strada-hud__button', 'Continue');
  lostButton.type = 'button';
  lostCard.append(
    el('div', 'strada-hud__lost-title', 'Graphics were reset — click to continue'),
    el('div', 'strada-hud__lost-sub', 'Your drive resumes where you left it.'),
    lostButton,
  );
  lost.appendChild(lostCard);

  hud.append(drive, flashNode, loading, lost);
  root.appendChild(hud);

  // --- state -------------------------------------------------------------------------------
  let lastSpeedWrite = Number.NEGATIVE_INFINITY;
  let lastPerfWrite = Number.NEGATIVE_INFINITY;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  let retryHandler: (() => void) | null = null;
  let continueHandler: (() => void) | null = null;

  retryButton.addEventListener('click', () => {
    const handler = retryHandler;
    retryHandler = null;
    errorBox.dataset.visible = 'false';
    handler?.();
  });

  const triggerContinue = (): void => {
    const handler = continueHandler;
    if (handler === null) return;
    continueHandler = null;
    handler();
  };
  lost.addEventListener('click', triggerContinue);
  lostButton.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      triggerContinue();
    }
  });

  const hideHint = (): void => {
    if (hint.dataset.visible !== 'true') return;
    hint.dataset.visible = 'false';
    writeFlag(HINT_STORAGE_KEY);
    if (hintTimer !== null) clearTimeout(hintTimer);
    hintTimer = null;
    window.removeEventListener('keydown', onFirstKey);
  };
  const onFirstKey = (event: KeyboardEvent): void => {
    // the hint explains the keys: dismiss it once the player has started driving
    if (['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) {
      if (hintTimer !== null) clearTimeout(hintTimer);
      hintTimer = setTimeout(hideHint, 2500);
    }
  };

  return {
    update(stats: FrameStats): void {
      const now = performance.now();
      if (now - lastSpeedWrite >= SPEED_INTERVAL_MS) {
        lastSpeedWrite = now;
        setText(speedValue, formatSpeed(stats.speedKmh));
        setText(cameraText, cameraLabel(stats.camera));
        const on = stats.autopilot ? 'true' : 'false';
        if (autopilotChip.dataset.on !== on) autopilotChip.dataset.on = on;
        setText(autopilotText, stats.autopilot ? 'Autopilot' : 'Autopilot off');
      }
      if (now - lastPerfWrite >= PERF_INTERVAL_MS) {
        lastPerfWrite = now;
        setText(fpsText, formatFps(stats.fps));
        setText(msText, formatMs(stats.frameMs));
        const grade = frameTimeGrade(stats.frameMs);
        if (fpsText.dataset.grade !== grade) fpsText.dataset.grade = grade;
        setText(perfGpu, `GPU ${formatMs(stats.gpuMs)}${stats.gpuMs !== null ? ' ms' : ''}`);
        setText(perfBackend, `${backendLabel(stats.backend)} · ${tierLabel(stats.tier)} · ${formatScale(stats.renderScale)}`);
      }
    },

    flash(message: string): void {
      setText(flashNode, message);
      flashNode.dataset.visible = 'true';
      if (flashTimer !== null) clearTimeout(flashTimer);
      flashTimer = setTimeout(() => {
        flashNode.dataset.visible = 'false';
        flashTimer = null;
      }, flashDurationMs(message));
    },

    setVisible(visible: boolean): void {
      drive.dataset.hidden = visible ? 'false' : 'true';
    },

    loadingProgress(fraction: number, label: string): void {
      const percent = progressPercent(fraction);
      loading.dataset.hidden = 'false';
      errorBox.dataset.visible = 'false';
      barFill.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
      setText(loadingPercent, `${percent}%`);
      setText(loadingLabel, label);
    },

    loadingDone(): void {
      barFill.style.width = '100%';
      setText(loadingPercent, '100%');
      loading.dataset.hidden = 'true';
    },

    loadingError(message: string, retry: () => void): void {
      loading.dataset.hidden = 'false';
      setText(errorText, message);
      errorBox.dataset.visible = 'true';
      retryHandler = retry;
      retryButton.focus({ preventScroll: true });
    },

    deviceLost(onContinue: () => void): void {
      continueHandler = onContinue;
      lost.dataset.hidden = 'false';
      lostButton.focus({ preventScroll: true });
    },

    showControlsHint(): void {
      if (readFlag(HINT_STORAGE_KEY) || hint.dataset.visible === 'true') return;
      hint.dataset.visible = 'true';
      window.addEventListener('keydown', onFirstKey);
      hintTimer = setTimeout(hideHint, HINT_DURATION_MS);
    },
  };
}
