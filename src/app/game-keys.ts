/**
 * The game's own keys, beside the input domain's driving keys (src/input/keyboard.ts) and the
 * HUD's keys (M, Esc, H):
 *
 *   1 … 8   camera views (1 chase, 2 cockpit, 3 bonnet, 4 left, 5 right, 6 front, 7 top, 8 roadside),
 *           on the number row and on the keypad
 *   B       look back, for as long as it is held
 *   T       time trial (start, or start again)
 *   N       route map of the whole loop, on and off
 *   F       photo mode
 *   J       garage: challenges and paint
 *   Enter   the lap summary's default action
 *
 * One listener on the window in the bubble phase: the HUD's capture-phase listener runs first and
 * stops every key-down while the title, the pause menu or the graphics-reset overlay is up, so none
 * of these keys acts behind those screens. Key-ups are always seen, so a held B is let go however
 * the screen changed in between; losing focus or hiding the tab lets it go as well.
 */
import { type CameraView } from '../camera';

export type GameKey =
  | { readonly kind: 'view'; readonly view: CameraView }
  | { readonly kind: 'lookBack' }
  | { readonly kind: 'trial' }
  | { readonly kind: 'map' }
  | { readonly kind: 'photo' }
  | { readonly kind: 'garage' }
  | { readonly kind: 'confirm' };

const VIEW_BY_DIGIT: readonly CameraView[] = ['chase', 'cockpit', 'bonnet', 'left', 'right', 'front', 'top', 'roadside'];

/** Physical key → what it does in the game (`KeyboardEvent.code`). */
export const GAME_KEYS: Readonly<Record<string, GameKey>> = Object.freeze({
  ...Object.fromEntries(
    VIEW_BY_DIGIT.flatMap((view, i) => [
      [`Digit${i + 1}`, Object.freeze({ kind: 'view', view })],
      [`Numpad${i + 1}`, Object.freeze({ kind: 'view', view })],
    ]),
  ),
  KeyB: Object.freeze({ kind: 'lookBack' }),
  KeyT: Object.freeze({ kind: 'trial' }),
  KeyN: Object.freeze({ kind: 'map' }),
  KeyF: Object.freeze({ kind: 'photo' }),
  KeyJ: Object.freeze({ kind: 'garage' }),
  Enter: Object.freeze({ kind: 'confirm' }),
  NumpadEnter: Object.freeze({ kind: 'confirm' }),
}) as Readonly<Record<string, GameKey>>;

/** `KeyboardEvent.key` fallbacks for keyboards that leave `code` empty. */
const KEY_TO_CODE: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(VIEW_BY_DIGIT.map((_, i) => [String(i + 1), `Digit${i + 1}`])),
  b: 'KeyB',
  t: 'KeyT',
  n: 'KeyN',
  f: 'KeyF',
  j: 'KeyJ',
  enter: 'Enter',
});

export interface GameKeyEvent {
  readonly code: string;
  readonly key: string;
  readonly repeat: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing?: boolean;
}

/** What a key-down means to the game, or null (chords, IME composition and other keys). */
export function gameKeyFor(event: GameKeyEvent): GameKey | null {
  if (event.isComposing === true || event.ctrlKey || event.altKey || event.metaKey) return null;
  const code = event.code && event.code !== 'Unidentified' ? event.code : (KEY_TO_CODE[(event.key ?? '').toLowerCase()] ?? '');
  return GAME_KEYS[code] ?? null;
}

export interface GameKeyHandlers {
  view(view: CameraView): void;
  lookBack(held: boolean): void;
  trial(): void;
  map(): void;
  photo(): void;
  garage(): void;
  /** Enter; return true when it was used (the browser's own Enter action is then cancelled) */
  confirm(): boolean;
}

function editable(target: EventTarget | null): boolean {
  const node = target as { tagName?: unknown; isContentEditable?: unknown; type?: unknown } | null;
  if (node === null || typeof node !== 'object') return false;
  if (node.isContentEditable === true) return true;
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  return tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && node.type !== 'range' && node.type !== 'button');
}

/** Listens on `win` until the returned function is called. */
export function bindGameKeys(win: Window, handlers: GameKeyHandlers): () => void {
  let held = false;
  const release = (): void => {
    if (!held) return;
    held = false;
    handlers.lookBack(false);
  };
  const onDown = (event: KeyboardEvent): void => {
    if (editable(event.target)) return;
    const key = gameKeyFor(event);
    if (key === null) return;
    if (key.kind === 'lookBack') {
      if (!held) {
        held = true;
        handlers.lookBack(true);
      }
      return;
    }
    if (event.repeat) return;
    switch (key.kind) {
      case 'view':
        handlers.view(key.view);
        break;
      case 'trial':
        handlers.trial();
        break;
      case 'map':
        handlers.map();
        break;
      case 'photo':
        handlers.photo();
        break;
      case 'garage':
        handlers.garage();
        break;
      case 'confirm':
        if (handlers.confirm()) event.preventDefault();
        break;
    }
  };
  const onUp = (event: KeyboardEvent): void => {
    const key = gameKeyFor({ ...event, code: event.code, key: event.key, repeat: false, altKey: false, ctrlKey: false, metaKey: false });
    if (key?.kind === 'lookBack') release();
  };
  const onHidden = (): void => {
    if (win.document.visibilityState === 'hidden') release();
  };
  win.addEventListener('keydown', onDown);
  win.addEventListener('keyup', onUp);
  win.addEventListener('blur', release);
  win.document.addEventListener('visibilitychange', onHidden);
  return () => {
    release();
    win.removeEventListener('keydown', onDown);
    win.removeEventListener('keyup', onUp);
    win.removeEventListener('blur', release);
    win.document.removeEventListener('visibilitychange', onHidden);
  };
}
