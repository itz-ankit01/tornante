/**
 * The transient layer: short-lived messages that sit above the driving widgets.
 *
 * - flash messages (confirm a key press: "Autopilot off", "Camera: cockpit");
 * - the recovery countdown banner ("Recovering in N s — press R to repair");
 * - the first-run controls hint, shown once and remembered;
 * - the landmark card, a place name announced the first time a landmark is passed;
 * - the device-lost overlay (review decision R4): "Graphics were reset — click to continue".
 */
import { quantizeSteps } from './change';
import { HUD_CONTROLS, keyGroups, keycap, type ControlHint } from './controls';
import { dataSetter, el, readStored, styleSetter, textSetter, writeStored } from './dom';
import { countdownSeconds, flashDurationMs } from './format';
import { DRIVING_KEY_CODES } from './keys';

export interface TransientLayer {
  /** flash, recovery banner, hint and landmark card */
  readonly el: HTMLElement;
  /** the device-lost overlay; mounted above everything else */
  readonly lostEl: HTMLElement;
  readonly lost: boolean;
  flash(message: string): void;
  setRecovery(secondsRemaining: number | null): void;
  /** Shows the first-run hint unless it has been seen before. */
  showHint(): void;
  /** Tells the layer a key went down, so the hint can retire once the player is driving. */
  noteKey(code: string): void;
  reveal(name: string): void;
  deviceLost(onContinue: () => void): void;
  /** Continues from the device-lost overlay, as a click on it does (Enter, Space, the gamepad). */
  continueNow(): void;
  dispose(): void;
}

export const HINT_STORAGE_KEY = 'hud.controlsHintSeen';
const HINT_DURATION_MS = 10000;
const HINT_AFTER_DRIVING_MS = 2600;
const REVEAL_DURATION_MS = 3400;

export function createTransientLayer(doc: Document, persist: boolean, controls: readonly ControlHint[] = HUD_CONTROLS): TransientLayer {
  const root = el(doc, 'div', 'hud2-transient');

  // --- flash ---------------------------------------------------------------------------------
  const flash = el(doc, 'div', 'hud2-flash hud2-glass');
  flash.setAttribute('role', 'status');
  flash.setAttribute('aria-live', 'polite');
  flash.dataset.visible = 'false';
  const flashText = el(doc, 'span', 'hud2-flash__text', '');
  flash.appendChild(flashText);
  const writeFlash = textSetter(flashText, '');
  const writeFlashVisible = dataSetter(flash, 'visible', 'false');
  let flashTimer: ReturnType<typeof setTimeout> | null = null;

  // --- landmark card -------------------------------------------------------------------------
  const reveal = el(doc, 'div', 'hud2-reveal');
  reveal.setAttribute('role', 'status');
  reveal.dataset.visible = 'false';
  const revealName = el(doc, 'div', 'hud2-reveal__name', '');
  reveal.append(revealName, el(doc, 'i', 'hud2-reveal__rule'));
  const writeRevealName = textSetter(revealName, '');
  const writeRevealVisible = dataSetter(reveal, 'visible', 'false');
  let revealTimer: ReturnType<typeof setTimeout> | null = null;

  // --- recovery banner -----------------------------------------------------------------------
  const recover = el(doc, 'div', 'hud2-recover hud2-glass');
  recover.setAttribute('role', 'status');
  recover.dataset.visible = 'false';
  const recoverRow = el(doc, 'div', 'hud2-recover__row');
  const recoverCount = el(doc, 'span', 'hud2-recover__count', '0');
  const lead = el(doc, 'span', 'hud2-recover__lead');
  lead.append(el(doc, 'span', '', 'Recovering in'), recoverCount, el(doc, 'span', 'hud2-recover__unit', 's'));
  const tail = el(doc, 'span', 'hud2-recover__tail');
  tail.append(el(doc, 'span', '', 'press'), keycap(doc, 'R'), el(doc, 'span', '', 'to repair'));
  recoverRow.append(lead, el(doc, 'i', 'hud2-recover__rule'), tail);
  const recoverBar = el(doc, 'div', 'hud2-recover__bar');
  const recoverFill = el(doc, 'i', 'hud2-recover__fill');
  recoverBar.appendChild(recoverFill);
  recover.append(recoverRow, recoverBar);
  const writeRecoverVisible = dataSetter(recover, 'visible', 'false');
  const writeRecoverCount = textSetter(recoverCount, '0');
  const writeRecoverFill = styleSetter(recoverFill, 'transform', 'scaleX(1)');
  let recoverTotal = 0;
  let recoverShown = false;
  let recoverStep = -1;
  let recoverWhole = -1;

  // --- first-run controls hint ---------------------------------------------------------------
  const hint = el(doc, 'div', 'hud2-hint hud2-glass');
  hint.dataset.visible = 'false';
  for (const control of controls) {
    if (!control.hint) continue;
    const item = el(doc, 'div', 'hud2-hint__item');
    item.append(keyGroups(doc, control, 'row', true), el(doc, 'span', 'hud2-hint__label', control.label));
    hint.appendChild(item);
  }
  const writeHintVisible = dataSetter(hint, 'visible', 'false');
  let hintVisible = false;
  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  let hintRetiring = false;

  const hideHint = (): void => {
    if (!hintVisible) return;
    hintVisible = false;
    hintRetiring = false;
    writeHintVisible('false');
    if (hintTimer !== null) clearTimeout(hintTimer);
    hintTimer = null;
    if (persist) writeStored(HINT_STORAGE_KEY, '1');
  };

  root.append(flash, reveal, recover, hint);

  // --- device lost ---------------------------------------------------------------------------
  const lost = el(doc, 'div', 'hud2-lost');
  lost.dataset.visible = 'false';
  lost.setAttribute('role', 'alertdialog');
  lost.setAttribute('aria-modal', 'true');
  lost.setAttribute('aria-label', 'Graphics were reset');
  const lostCard = el(doc, 'div', 'hud2-lost__card hud2-glass');
  const lostButton = el(doc, 'button', 'hud2-button hud2-button--primary', 'Continue');
  lostButton.type = 'button';
  lostCard.append(
    el(doc, 'i', 'hud2-lost__mark'),
    el(doc, 'div', 'hud2-lost__title', 'Graphics were reset \u2014 click to continue'),
    el(doc, 'div', 'hud2-lost__sub', 'Your drive resumes where you left it.'),
    lostButton,
  );
  lost.appendChild(lostCard);
  const writeLostVisible = dataSetter(lost, 'visible', 'false');
  let continueHandler: (() => void) | null = null;
  let isLost = false;

  const triggerContinue = (): void => {
    const handler = continueHandler;
    if (handler === null) return;
    continueHandler = null;
    handler();
  };
  lost.addEventListener('click', triggerContinue);

  return {
    el: root,
    lostEl: lost,
    get lost(): boolean {
      return isLost;
    },

    flash(message: string): void {
      writeFlash(message);
      writeFlashVisible('true');
      if (flashTimer !== null) clearTimeout(flashTimer);
      flashTimer = setTimeout(() => {
        writeFlashVisible('false');
        flashTimer = null;
      }, flashDurationMs(message));
    },

    setRecovery(secondsRemaining: number | null): void {
      if (secondsRemaining === null || !Number.isFinite(secondsRemaining) || secondsRemaining <= 0) {
        if (recoverShown) {
          recoverShown = false;
          recoverTotal = 0;
          recoverStep = -1;
          recoverWhole = -1;
          writeRecoverVisible('false');
        }
        return;
      }
      if (!recoverShown) {
        recoverShown = true;
        recoverTotal = secondsRemaining;
        writeRecoverVisible('true');
      }
      if (secondsRemaining > recoverTotal) recoverTotal = secondsRemaining;
      const whole = countdownSeconds(secondsRemaining);
      if (whole !== recoverWhole) {
        recoverWhole = whole;
        writeRecoverCount(String(whole));
      }
      const step = quantizeSteps(secondsRemaining / recoverTotal, 240);
      if (step !== recoverStep) {
        recoverStep = step;
        writeRecoverFill(`scaleX(${(step / 240).toFixed(4)})`);
      }
    },

    showHint(): void {
      if (hintVisible) return;
      if (persist && readStored(HINT_STORAGE_KEY) === '1') return;
      hintVisible = true;
      hintRetiring = false;
      writeHintVisible('true');
      hintTimer = setTimeout(hideHint, HINT_DURATION_MS);
    },

    noteKey(code: string): void {
      // the hint explains the keys: retire it shortly after the player starts driving
      if (!hintVisible || hintRetiring || !DRIVING_KEY_CODES.has(code)) return;
      hintRetiring = true;
      if (hintTimer !== null) clearTimeout(hintTimer);
      hintTimer = setTimeout(hideHint, HINT_AFTER_DRIVING_MS);
    },

    reveal(name: string): void {
      writeRevealName(name);
      writeRevealVisible('true');
      if (revealTimer !== null) clearTimeout(revealTimer);
      revealTimer = setTimeout(() => {
        writeRevealVisible('false');
        revealTimer = null;
      }, REVEAL_DURATION_MS);
    },

    deviceLost(onContinue: () => void): void {
      continueHandler = onContinue;
      isLost = true;
      writeLostVisible('true');
      lostButton.focus({ preventScroll: true });
    },

    continueNow: triggerContinue,

    dispose(): void {
      if (flashTimer !== null) clearTimeout(flashTimer);
      if (revealTimer !== null) clearTimeout(revealTimer);
      if (hintTimer !== null) clearTimeout(hintTimer);
    },
  };
}
