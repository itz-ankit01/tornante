/**
 * Pause menu: resume, restart drive, the game mode (tour or time trial), a summary of the drive so
 * far, the time of day (the scene's moods, when it has them), picture quality, units, sound and volume, the steering settings (sensitivity, return speed,
 * assist), and the full controls list with the camera views. A modal dialog over a dimmed, blurred view of the paused
 * scene; keyboard focus stays inside it while it is open.
 *
 * It can be worked three ways: with the pointer; with the keyboard (Up/Down or W/S between rows,
 * Left/Right or A/D to change a row's value, Tab through every control, Enter or Space to press);
 * and with a gamepad (D-pad or stick, A to press, B to resume). The keys arrive through
 * `navigate`, `tab` and `activate` — the HUD's one key handler routes them here.
 */
import { QUALITY_TIER_ORDER, type QualityTierName } from '../app/types';
import { GAME_TITLE } from '../config/brand';
import { HUD_CONTROLS, keyGroups, keycap, type ControlHint } from './controls';
import { dataSetter, el, textSetter } from './dom';
import { clamp01, tierLabel } from './format';
import { icon } from './icons';
import { STEERING_STEPS, type HudMode, type HudSteering, type HudUnits } from './types';

export interface PauseHandlers {
  resume(): void;
  restart(): void;
  garage(): void;
  photo(): void;
  tier(tier: QualityTierName): void;
  units(units: HudUnits): void;
  mute(): void;
  volume(volume01: number): void;
  mode(mode: HudMode): void;
  steering(settings: HudSteering): void;
  /** the player picked a time of day (one of the values given to `setMoods`) */
  mood(mood: string): void;
}

export type PauseDirection = 'up' | 'down' | 'left' | 'right';

export interface PauseMenu {
  readonly el: HTMLElement;
  readonly visible: boolean;
  /** `byKeys`: opened from the keyboard or a gamepad, so the focus ring shows from the start. */
  show(byKeys?: boolean): void;
  hide(): void;
  setTier(tier: QualityTierName): void;
  setUnits(units: HudUnits): void;
  setMuted(muted: boolean): void;
  setVolume(volume01: number): void;
  /** The game mode in force (the Mode row, and the Restart button's wording). */
  setMode(mode: HudMode): void;
  /** The steering settings in force (sliders and the assist switch). */
  setSteering(settings: HudSteering): void;
  /**
   * The times of day the scene offers, as [value, label] in menu order, and the one in force. The
   * row stays hidden until this is called with at least two options (a scene without moods).
   */
  setMoods(options: readonly (readonly [value: string, label: string])[], current: string): void;
  /** The drive so far: distance with its unit, time, and top speed with its unit. */
  setTrip(distance: string, distanceUnit: string, time: string, topSpeed: string, speedUnit: string): void;
  /** Up / down move between rows; left / right change the value of the row in focus. */
  navigate(direction: PauseDirection, repeat?: boolean): void;
  /** Tab (1) or Shift+Tab (-1) through every control, wrapping inside the dialog. */
  tab(step: 1 | -1): void;
  /** Presses the control in focus (the gamepad's accept button). */
  activate(): void;
  on(handlers: PauseHandlers): void;
}

/** volume change of one Left / Right press, in percent */
const VOLUME_STEP = 5;

interface Segmented<T extends string> {
  readonly el: HTMLElement;
  readonly buttons: readonly HTMLButtonElement[];
  set(value: T): void;
  /** the option in force (or the first one before any is set) */
  current(): HTMLButtonElement;
  /** picks the neighbouring option; returns false at either end */
  step(by: 1 | -1): boolean;
}

function segmented<T extends string>(
  doc: Document,
  label: string,
  options: readonly (readonly [value: T, text: string])[],
  onPick: (value: T) => void,
): Segmented<T> {
  const group = el(doc, 'div', 'hud2-seg');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', label);
  const values: T[] = [];
  const buttons: HTMLButtonElement[] = [];
  let current = -1;
  for (const [value, text] of options) {
    const button = el(doc, 'button', 'hud2-seg__item', text);
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', 'false');
    button.tabIndex = -1;
    // pressing the option already in force does nothing, as with any radio button
    button.addEventListener('click', () => {
      if (values[current] !== value) onPick(value);
    });
    values.push(value);
    buttons.push(button);
    group.appendChild(button);
  }
  return {
    el: group,
    buttons,
    set(value: T): void {
      const index = values.indexOf(value);
      if (index === current) return;
      current = index;
      buttons.forEach((button, i) => {
        button.setAttribute('aria-checked', i === index ? 'true' : 'false');
        // one tab stop per group: the option in force
        button.tabIndex = i === index ? 0 : -1;
      });
    },
    current(): HTMLButtonElement {
      return buttons[Math.max(0, current)]!;
    },
    step(by: 1 | -1): boolean {
      const next = Math.max(0, current) + by;
      const value = values[next];
      if (value === undefined) return false;
      onPick(value);
      return true;
    },
  };
}

/** The camera views as the number keys select them, for the legend under the controls. */
const VIEW_LEGEND = '1 Chase \u00b7 2 Cockpit \u00b7 3 Bonnet \u00b7 4 Left \u00b7 5 Right \u00b7 6 Front \u00b7 7 Top \u00b7 8 Roadside \u00b7 hold B to look back';

interface StepSlider {
  readonly el: HTMLElement;
  readonly input: HTMLInputElement;
  set(value: number): void;
  /** moves by `by` steps; false at either end */
  nudge(by: number): boolean;
}

/** A whole-number slider with its value beside it (1..10 for the steering settings). */
function stepSlider(doc: Document, label: string, onPick: (value: number) => void): StepSlider {
  const row = el(doc, 'div', 'hud2-steer__row');
  const input = el(doc, 'input', 'hud2-slider hud2-steer__slider');
  input.type = 'range';
  input.min = String(STEERING_STEPS.min);
  input.max = String(STEERING_STEPS.max);
  input.step = '1';
  input.setAttribute('aria-label', label);
  const value = el(doc, 'span', 'hud2-steer__value', '');
  const writeValue = textSetter(value, '');
  row.append(el(doc, 'span', 'hud2-steer__label', label), input, value);
  const show = (n: number): void => {
    const span = STEERING_STEPS.max - STEERING_STEPS.min;
    input.style.setProperty('--v', `${(((n - STEERING_STEPS.min) / span) * 100).toFixed(1)}%`);
    writeValue(String(n));
  };
  const clampStep = (n: number): number => Math.min(STEERING_STEPS.max, Math.max(STEERING_STEPS.min, Math.round(n)));
  input.addEventListener('input', () => {
    const n = clampStep(Number(input.value));
    show(n);
    onPick(n);
  });
  return {
    el: row,
    input,
    set(n: number): void {
      const v = clampStep(Number.isFinite(n) ? n : STEERING_STEPS.min);
      input.value = String(v);
      show(v);
    },
    nudge(by: number): boolean {
      const now = clampStep(Number(input.value));
      const next = clampStep(now + by);
      if (next === now) return false;
      input.value = String(next);
      show(next);
      onPick(next);
      return true;
    },
  };
}

function field(doc: Document, label: string, control: HTMLElement): HTMLElement {
  const row = el(doc, 'div', 'hud2-field');
  row.append(el(doc, 'span', 'hud2-field__label', label), control);
  return row;
}

function stat(doc: Document, label: string): { el: HTMLElement; value: (text: string) => void; unit: (text: string) => void } {
  const root = el(doc, 'div', 'hud2-trip__stat');
  const figure = el(doc, 'div', 'hud2-trip__figure');
  const value = el(doc, 'span', 'hud2-trip__value', '');
  const unit = el(doc, 'span', 'hud2-trip__unit', '');
  figure.append(value, unit);
  root.append(el(doc, 'div', 'hud2-trip__label', label), figure);
  return { el: root, value: textSetter(value, ''), unit: textSetter(unit, '') };
}

export function createPauseMenu(doc: Document, controls: readonly ControlHint[] = HUD_CONTROLS): PauseMenu {
  const root = el(doc, 'div', 'hud2-pause');
  root.dataset.visible = 'false';
  root.dataset.nav = 'pointer';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Paused');
  root.setAttribute('aria-hidden', 'true');

  let handlers: PauseHandlers | null = null;

  const panel = el(doc, 'div', 'hud2-pause__panel hud2-glass');

  // --- header --------------------------------------------------------------------------------
  const head = el(doc, 'div', 'hud2-pause__head');
  const brand = el(doc, 'div', 'hud2-pause__brand');
  brand.append(el(doc, 'i', 'hud2-pause__brand-mark'), el(doc, 'span', '', GAME_TITLE));
  head.append(el(doc, 'h2', 'hud2-pause__title', 'Paused'), brand);

  // --- left: actions, the drive so far, settings -------------------------------------------
  const main = el(doc, 'div', 'hud2-pause__main');
  const resume = el(doc, 'button', 'hud2-button hud2-button--primary');
  resume.type = 'button';
  resume.append(icon(doc, 'resume', 'hud2-button__icon'), el(doc, 'span', 'hud2-button__text', 'Resume'), keycap(doc, 'Esc'));
  resume.addEventListener('click', () => handlers?.resume());
  const restart = el(doc, 'button', 'hud2-button');
  restart.type = 'button';
  const restartText = el(doc, 'span', 'hud2-button__text', 'Restart drive');
  restart.append(icon(doc, 'restart', 'hud2-button__icon'), restartText);
  restart.addEventListener('click', () => handlers?.restart());
  const actions = el(doc, 'div', 'hud2-pause__actions');
  const extra = (label: string, key: string, onPick: () => void): HTMLButtonElement => {
    const button = el(doc, 'button', 'hud2-button');
    button.type = 'button';
    button.append(el(doc, 'span', 'hud2-button__text', label), keycap(doc, key));
    button.addEventListener('click', onPick);
    return button;
  };
  const garage = extra('Garage', 'J', () => handlers?.garage());
  const photo = extra('Photo', 'F', () => handlers?.photo());
  const pair = el(doc, 'div', 'hud2-pause__pair');
  pair.append(garage, photo);
  actions.append(resume, restart, pair);

  let modeNow: HudMode = 'tour';
  const mode = segmented<HudMode>(doc, 'Mode', [['tour', 'Tour'], ['trial', 'Time trial']], (value) => handlers?.mode(value));
  const modeRow = field(doc, 'Mode', mode.el);
  modeRow.className = 'hud2-field hud2-pause__mode';

  const trip = el(doc, 'div', 'hud2-trip');
  trip.setAttribute('role', 'group');
  trip.setAttribute('aria-label', 'This drive');
  const tripDistance = stat(doc, 'Distance');
  const tripTime = stat(doc, 'Time');
  const tripTop = stat(doc, 'Top speed');
  trip.append(tripDistance.el, tripTime.el, tripTop.el);

  const tier = segmented<QualityTierName>(
    doc,
    'Quality',
    QUALITY_TIER_ORDER.map((name) => [name, tierLabel(name)] as const),
    (value) => handlers?.tier(value),
  );
  const units = segmented<HudUnits>(doc, 'Units', [['kmh', 'km/h'], ['mph', 'mph']], (value) => handlers?.units(value));

  const sound = el(doc, 'div', 'hud2-sound');
  const mute = el(doc, 'button', 'hud2-sound__mute');
  mute.type = 'button';
  mute.setAttribute('aria-label', 'Sound');
  mute.setAttribute('aria-pressed', 'false');
  const muteOn = icon(doc, 'sound');
  const muteOff = icon(doc, 'muted');
  muteOn.setAttribute('data-when', 'on');
  muteOff.setAttribute('data-when', 'off');
  mute.append(muteOn, muteOff);
  mute.dataset.muted = 'false';
  mute.addEventListener('click', () => handlers?.mute());
  const slider = el(doc, 'input', 'hud2-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.step = '1';
  slider.value = '80';
  slider.setAttribute('aria-label', 'Volume');
  slider.style.setProperty('--v', '80%');
  const volumeText = el(doc, 'span', 'hud2-sound__value', '80');
  sound.append(mute, slider, volumeText);
  const writeVolumeText = textSetter(volumeText, '80');

  const showVolume = (percent: number): void => {
    slider.style.setProperty('--v', `${percent}%`);
    writeVolumeText(String(percent));
  };
  slider.addEventListener('input', () => {
    const value = clamp01(Number(slider.value) / 100);
    showVolume(Math.round(value * 100));
    handlers?.volume(value);
  });

  // the time of day: built when the scene says which moods it has (setMoods)
  const timeHolder = el(doc, 'div', 'hud2-pause__time');
  const timeRow = field(doc, 'Time of day', timeHolder);
  // hidden until the scene names its moods (a `hidden` attribute would lose to the row's display rule)
  timeRow.style.display = 'none';
  let time: Segmented<string> | null = null;

  const settings = el(doc, 'div', 'hud2-pause__settings');
  settings.append(timeRow, field(doc, 'Quality', tier.el), field(doc, 'Units', units.el), field(doc, 'Sound', sound));

  // --- steering: how far a key turns the wheels, how fast they come back, and the assist --------
  let steer: HudSteering = { sensitivity: 5, returnSpeed: 5, assist: false };
  const pickSteer = (change: Partial<HudSteering>): void => {
    steer = { ...steer, ...change };
    handlers?.steering(steer);
  };
  const sensitivity = stepSlider(doc, 'Sensitivity', (value) => pickSteer({ sensitivity: value }));
  const centring = stepSlider(doc, 'Return speed', (value) => pickSteer({ returnSpeed: value }));
  const assist = segmented<'off' | 'on'>(doc, 'Steering assist', [['off', 'Off'], ['on', 'On']], (value) => {
    assist.set(value);
    pickSteer({ assist: value === 'on' });
  });
  const assistRow = el(doc, 'div', 'hud2-steer__row hud2-steer__row--switch');
  assistRow.append(el(doc, 'span', 'hud2-steer__label', 'Steering assist'), assist.el);
  const steering = el(doc, 'div', 'hud2-steer');
  steering.setAttribute('role', 'group');
  steering.setAttribute('aria-label', 'Steering');
  steering.append(el(doc, 'h3', 'hud2-pause__heading hud2-steer__heading', 'Steering'), sensitivity.el, centring.el, assistRow);
  sensitivity.set(steer.sensitivity);
  centring.set(steer.returnSpeed);
  assist.set('off');
  mode.set('tour');

  main.append(actions, modeRow, trip, settings, steering);

  // --- right: controls -----------------------------------------------------------------------
  const side = el(doc, 'div', 'hud2-pause__side');
  side.appendChild(el(doc, 'h3', 'hud2-pause__heading', 'Controls'));
  const list = el(doc, 'ul', 'hud2-pause__controls');
  for (const control of controls) {
    const item = el(doc, 'li', 'hud2-pause__control');
    item.append(el(doc, 'span', 'hud2-pause__control-label', control.detail), keyGroups(doc, control, 'row'));
    list.appendChild(item);
  }
  side.appendChild(list);
  side.appendChild(el(doc, 'p', 'hud2-pause__legend', VIEW_LEGEND));

  const cols = el(doc, 'div', 'hud2-pause__cols');
  cols.append(main, side);
  // a footnote across the panel: how to work the menu without the pointer
  const note = el(doc, 'p', 'hud2-pause__note', 'This menu also works with the arrow keys, or a gamepad: D-pad to move, A to select, B to resume.');
  panel.append(head, cols, note);
  root.appendChild(panel);

  // --- behaviour -----------------------------------------------------------------------------
  const writeVisible = dataSetter(root, 'visible', 'false');
  const writeMuted = dataSetter(mute, 'muted', 'false');
  // "keys" draws the focus ring on whatever has focus; any pointer movement goes back to "pointer"
  const writeNav = dataSetter(root, 'nav', 'pointer');
  let visible = false;

  // clicking the dimmed scene resumes; clicks inside the panel do not
  root.addEventListener('click', (event) => {
    if (event.target === root) handlers?.resume();
  });
  root.addEventListener('pointermove', () => writeNav('pointer'));
  root.addEventListener('pointerdown', () => writeNav('pointer'));

  /** Rows for Up / Down, top to bottom; each resolves to the element that takes focus. */
  const rows: readonly (() => HTMLElement)[] = [
    () => resume,
    () => restart,
    () => garage,
    () => photo,
    mode.current,
    () => (time ?? tier).current(),
    tier.current,
    units.current,
    () => slider,
    () => sensitivity.input,
    () => centring.input,
    assist.current,
  ];
  const ROW = { resume: 0, restart: 1, garage: 2, photo: 3, mode: 4, time: 5, tier: 6, units: 7, volume: 8, sensitivity: 9, centring: 10, assist: 11 } as const;
  /** a row the scene does not have is skipped (the time of day without moods) */
  const rowShown = (row: number): boolean => row !== ROW.time || time !== null;
  /** Which row holds an element, or -1. */
  const rowOf = (node: Element | null): number => {
    if (node === null) return -1;
    if (node === resume) return ROW.resume;
    if (node === restart) return ROW.restart;
    if (node === garage) return ROW.garage;
    if (node === photo) return ROW.photo;
    if (mode.el.contains(node)) return ROW.mode;
    if (time !== null && time.el.contains(node)) return ROW.time;
    if (tier.el.contains(node)) return ROW.tier;
    if (units.el.contains(node)) return ROW.units;
    if (sound.contains(node)) return ROW.volume;
    if (node === sensitivity.input) return ROW.sensitivity;
    if (node === centring.input) return ROW.centring;
    if (assist.el.contains(node)) return ROW.assist;
    return -1;
  };
  /** Every tab stop, in order (one per radio group). */
  const stops = (): HTMLElement[] => [
    resume,
    restart,
    garage,
    photo,
    mode.current(),
    ...(rowShown(ROW.time) && time !== null ? [time.current()] : []),
    tier.current(),
    units.current(),
    mute,
    slider,
    sensitivity.input,
    centring.input,
    assist.current(),
  ];

  const focus = (node: HTMLElement): void => {
    writeNav('keys');
    node.focus({ preventScroll: true });
  };

  const nudgeVolume = (by: number): void => {
    const now = Math.round(Number(slider.value));
    const next = Math.min(100, Math.max(0, (Number.isFinite(now) ? now : 0) + by));
    if (next === now) return;
    slider.value = String(next);
    showVolume(next);
    handlers?.volume(next / 100);
  };

  return {
    el: root,
    get visible(): boolean {
      return visible;
    },
    show(byKeys = false): void {
      if (visible) return;
      visible = true;
      writeVisible('true');
      writeNav(byKeys ? 'keys' : 'pointer');
      root.setAttribute('aria-hidden', 'false');
      resume.focus({ preventScroll: true });
    },
    hide(): void {
      if (!visible) return;
      visible = false;
      writeVisible('false');
      writeNav('pointer');
      root.setAttribute('aria-hidden', 'true');
      // hand the keyboard back to the game
      const active = doc.activeElement as (Element & { blur?: () => void }) | null;
      if (active !== null && typeof active.blur === 'function' && root.contains(active)) active.blur();
    },
    setTier: tier.set,
    setUnits: units.set,
    setMuted(muted: boolean): void {
      writeMuted(muted ? 'true' : 'false');
      mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
    },
    setVolume(volume01: number): void {
      const percent = Math.round(clamp01(volume01) * 100);
      slider.value = String(percent);
      showVolume(percent);
    },
    setMode(next: HudMode): void {
      modeNow = next === 'trial' ? 'trial' : 'tour';
      mode.set(modeNow);
      restartText.textContent = modeNow === 'trial' ? 'Restart time trial' : 'Restart drive';
    },
    setSteering(next: HudSteering): void {
      steer = { sensitivity: next.sensitivity, returnSpeed: next.returnSpeed, assist: next.assist === true };
      sensitivity.set(steer.sensitivity);
      centring.set(steer.returnSpeed);
      assist.set(steer.assist ? 'on' : 'off');
    },
    setMoods(options: readonly (readonly [value: string, label: string])[], current: string): void {
      time?.el.remove();
      time = null;
      timeRow.style.display = options.length < 2 ? 'none' : '';
      if (options.length < 2) return;
      const group = segmented<string>(doc, 'Time of day', options, (value) => {
        group.set(value);
        handlers?.mood(value);
      });
      group.set(current);
      time = group;
      timeHolder.appendChild(group.el);
    },
    setTrip(distance: string, distanceUnit: string, time: string, topSpeed: string, speedUnit: string): void {
      tripDistance.value(distance);
      tripDistance.unit(distanceUnit);
      tripTime.value(time);
      tripTop.value(topSpeed);
      tripTop.unit(speedUnit);
    },

    navigate(direction: PauseDirection, repeat = false): void {
      if (!visible) return;
      const at = rowOf(doc.activeElement);
      if (direction === 'up' || direction === 'down') {
        // from outside the list, Down lands on the first row and Up on the last
        const step = direction === 'down' ? 1 : rows.length - 1;
        let next = at < 0 ? (direction === 'down' ? 0 : rows.length - 1) : (at + step) % rows.length;
        if (!rowShown(next)) next = (next + step) % rows.length;
        focus(rows[next]!());
        return;
      }
      const by = direction === 'right' ? 1 : -1;
      if (at === ROW.tier || at === ROW.units || at === ROW.mode) {
        // a held key does not run through the options: each one may be costly to apply
        if (repeat) return;
        const group = at === ROW.tier ? tier : at === ROW.units ? units : mode;
        group.step(by);
        focus(group.current());
      } else if (at === ROW.time && time !== null) {
        // a new time of day reloads the drive where it is: one step per press
        if (repeat) return;
        time.step(by);
        focus(time.current());
      } else if (at === ROW.assist) {
        if (repeat) return;
        assist.step(by);
        focus(assist.current());
      } else if (at === ROW.volume) {
        focus(slider);
        nudgeVolume(by * VOLUME_STEP);
      } else if (at === ROW.sensitivity || at === ROW.centring) {
        const target = at === ROW.sensitivity ? sensitivity : centring;
        focus(target.input);
        target.nudge(by);
      } else {
        writeNav('keys');
      }
    },

    tab(step: 1 | -1): void {
      if (!visible) return;
      const order = stops();
      const at = order.indexOf(doc.activeElement as HTMLElement);
      const next = at < 0 ? (step === 1 ? 0 : order.length - 1) : (at + step + order.length) % order.length;
      focus(order[next]!);
    },

    activate(): void {
      if (!visible) return;
      const active = doc.activeElement as HTMLElement | null;
      if (active === null || !panel.contains(active)) {
        focus(resume);
        return;
      }
      writeNav('keys');
      if (active !== slider && active !== sensitivity.input && active !== centring.input) active.click();
    },

    on(next: PauseHandlers): void {
      handlers = next;
    },
  };
}
