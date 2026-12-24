/**
 * createHud end to end against a small stand-in DOM (Node has none): the `Hud` contract of
 * src/app/types.ts, the commands raised by the HUD's own keys and controls, and — the point of
 * the HUD's design — that a frame in which nothing displayed has changed writes nothing to the DOM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameStats, RoadPath, RoadSample } from '../../src/app/types';
import { createHud, type HudCommand, type HudDriveState, type HudV2 } from '../../src/hud';

// ---------------------------------------------------------------------------------------------
// A stand-in DOM: just enough of Document, Element and Window for the HUD, counting every write.
// ---------------------------------------------------------------------------------------------

let writes = 0;
/** canvas 2D calls made through the recording context below */
let canvasCalls = 0;

type CanvasCall = readonly [method: string, args: readonly unknown[]];

/** A 2D context that accepts any call or property and records the calls. */
function recordingContext(log: CanvasCall[]): unknown {
  const gradient = { addColorStop(): void {} };
  return new Proxy({} as Record<string, unknown>, {
    get(target, key) {
      if (typeof key !== 'string') return undefined;
      if (key in target) return target[key];
      return (...args: unknown[]): unknown => {
        canvasCalls++;
        log.push([key, args]);
        if (key.startsWith('create')) return gradient;
        if (key === 'measureText') return { width: 7 * String(args[0]).length };
        return undefined;
      };
    },
    set(target, key, value) {
      target[String(key)] = value;
      return true;
    },
  });
}

interface FakeEvent {
  type: string;
  target: FakeElement | FakeWindow;
  key: string;
  code: string;
  repeat: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  stopped: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (event: FakeEvent) => void;
type ListenerOptions = boolean | { capture?: boolean; once?: boolean; passive?: boolean } | undefined;

const isCapture = (options: ListenerOptions): boolean => (typeof options === 'boolean' ? options : options?.capture === true);

class Emitter {
  private readonly listeners = new Map<string, { listener: Listener; capture: boolean }[]>();
  addEventListener(type: string, listener: Listener, options?: ListenerOptions): void {
    let list = this.listeners.get(type);
    if (list === undefined) this.listeners.set(type, (list = []));
    const capture = isCapture(options);
    if (!list.some((entry) => entry.listener === listener && entry.capture === capture)) list.push({ listener, capture });
  }
  removeEventListener(type: string, listener: Listener, options?: ListenerOptions): void {
    const list = this.listeners.get(type);
    if (list === undefined) return;
    const capture = isCapture(options);
    const index = list.findIndex((entry) => entry.listener === listener && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  }
  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }
  /** Runs this node's listeners of one phase. A stopped event still finishes the node it is on. */
  fire(event: FakeEvent, capture = false): void {
    for (const entry of Array.from(this.listeners.get(event.type) ?? [])) if (entry.capture === capture) entry.listener(event);
  }
}

/** Dispatches as a browser does: capture from the window down, the target, then bubble back up. */
function dispatchThroughTree(win: FakeWindow, target: FakeElement, event: FakeEvent): FakeEvent {
  const ancestors: Emitter[] = [];
  for (let at = target.parent; at !== null; at = at.parent) ancestors.unshift(at);
  ancestors.unshift(win);
  for (const node of ancestors) {
    if (event.stopped) return event;
    node.fire(event, true);
  }
  if (event.stopped) return event;
  target.fire(event, true);
  target.fire(event, false);
  for (const node of ancestors.reverse()) {
    if (event.stopped) return event;
    node.fire(event, false);
  }
  return event;
}

function makeEvent(type: string, target: FakeElement | FakeWindow, init: Partial<FakeEvent> = {}): FakeEvent {
  const event: FakeEvent = {
    type, target, key: '', code: '', repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    stopped: false, defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.stopped = true; },
    ...init,
  };
  return event;
}

class FakeElement extends Emitter {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  private readonly attributes = new Map<string, string>();
  private text = '';
  readonly dataset: Record<string, string>;
  readonly style: Record<string, string> & { setProperty(name: string, value: string): void };
  // loose fields the HUD assigns on buttons, inputs and canvases
  type = '';
  title = '';
  tabIndex = 0;
  value = '';
  min = '';
  max = '';
  step = '';
  width = 0;
  height = 0;
  clientWidth = 0;
  clientHeight = 0;
  offsetWidth = 0;
  /** every call made on this canvas's 2D context */
  readonly canvasLog: CanvasCall[] = [];
  private context: unknown = null;

  constructor(doc: FakeDocument, tagName: string) {
    super();
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
    if (this.tagName === 'CANVAS') {
      // laid out from the start (Node has no ResizeObserver, so the HUD measures once)
      this.clientWidth = 240;
      this.clientHeight = 240;
    }
    const attributes = this.attributes;
    this.dataset = new Proxy({} as Record<string, string>, {
      get: (_, key) => attributes.get(`data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
      set: (_, key, value) => {
        writes++;
        attributes.set(`data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(value));
        return true;
      },
    });
    const styles = new Map<string, string>();
    const setProperty = (name: string, value: string): void => {
      writes++;
      styles.set(name, value);
    };
    this.style = new Proxy({} as Record<string, string> & { setProperty(name: string, value: string): void }, {
      get: (_, key) => (key === 'setProperty' ? setProperty : styles.get(String(key))),
      set: (_, key, value) => {
        setProperty(String(key), String(value));
        return true;
      },
    });
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(value: string) {
    writes++;
    this.attributes.set('class', value);
  }
  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(value: string) {
    this.attributes.set('id', value);
  }
  /** text nodes only: the HUD updates text in place through `data` */
  get data(): string {
    return this.text;
  }
  set data(value: string) {
    writes++;
    this.text = value;
  }
  get textContent(): string {
    return this.children.length > 0 ? this.children.map((child) => child.textContent).join('') : this.text;
  }
  set textContent(value: string) {
    writes++;
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.text = value;
  }
  setAttribute(name: string, value: string): void {
    writes++;
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  appendChild(child: FakeElement): FakeElement {
    writes++;
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  remove(): void {
    if (this.parent === null) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }
  contains(node: FakeElement | null): boolean {
    for (let at = node; at !== null; at = at.parent) if (at === this) return true;
    return false;
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  getContext(): unknown {
    if (!this.ownerDocument.canvasSupport) return null;
    this.context ??= recordingContext(this.canvasLog);
    return this.context;
  }
  /** Arguments of the most recent call of a canvas method. */
  lastCanvasCall(method: string): readonly unknown[] | undefined {
    for (let i = this.canvasLog.length - 1; i >= 0; i--) if (this.canvasLog[i]![0] === method) return this.canvasLog[i]![1];
    return undefined;
  }
  countCanvasCalls(method: string): number {
    return this.canvasLog.filter((call) => call[0] === method).length;
  }
  /** Dispatches an event here and lets it bubble to the ancestors. */
  dispatch(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const event = makeEvent(type, this, init);
    for (let at: FakeElement | null = this; at !== null && !event.stopped; at = at.parent) at.fire(event);
    return event;
  }
  click(): void {
    this.dispatch('click');
  }
  hasClass(name: string): boolean {
    return this.className.split(/\s+/).includes(name);
  }
}

class FakeWindow extends Emitter {
  devicePixelRatio = 2;
  document!: FakeDocument;
  navigator: { getGamepads: () => unknown[] } = { getGamepads: () => [] };
  matchMedia = (): { matches: boolean } => ({ matches: false });
  /** A key-down (or `type`) aimed at the element in focus, or at the body, travelling the whole tree. */
  key(code: string, init: Partial<FakeEvent> = {}, type = 'keydown'): FakeEvent {
    const target = (init.target as FakeElement | undefined) ?? this.document.activeElement ?? this.document.body;
    return dispatchThroughTree(this, target, makeEvent(type, target, { code, key: code, ...init, target }));
  }
}

class FakeDocument {
  /** false makes getContext('2d') return null, as a browser may under memory pressure */
  canvasSupport = true;
  readonly defaultView = new FakeWindow();
  readonly head = new FakeElement(this, 'head');
  readonly body = new FakeElement(this, 'body');
  activeElement: FakeElement | null = null;
  constructor() {
    this.defaultView.document = this;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createElementNS(_namespace: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(data: string): FakeElement {
    const node = new FakeElement(this, '#text');
    node.data = data;
    return node;
  }
  getElementById(id: string): FakeElement | null {
    return find(this.head, (node) => node.id === id) ?? find(this.body, (node) => node.id === id);
  }
}

function find(root: FakeElement, test: (node: FakeElement) => boolean): FakeElement | null {
  if (test(root)) return root;
  for (const child of root.children) {
    const hit = find(child, test);
    if (hit !== null) return hit;
  }
  return null;
}

function collect(root: FakeElement, test: (node: FakeElement) => boolean, into: FakeElement[] = []): FakeElement[] {
  if (test(root)) into.push(root);
  for (const child of root.children) collect(child, test, into);
  return into;
}

function byClass(root: FakeElement, name: string): FakeElement {
  const hit = find(root, (node) => node.hasClass(name));
  if (hit === null) throw new Error(`no element with class ${name}`);
  return hit;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const STATS: FrameStats = {
  fps: 60, frameMs: 16.6, gpuMs: 4.2, backend: 'WebGPU', tier: 'high', renderScale: 1, camera: 'tpv',
  speedKmh: 72, autopilot: false, drawCalls: 300, triangles: 2_000_000,
};

function drive(overrides: Partial<HudDriveState> = {}): HudDriveState {
  return {
    position: { x: 0, y: 0, z: 0 }, headingRad: 0, speedMps: 20, gear: 3, rpm01: 0.5, mode: 'Sport',
    abs: false, autopilot: false, damage01: 0, routeDistance: 100, ...overrides,
  };
}

/** A straight open road along +X. */
function straightRoad(length: number): RoadPath {
  return {
    length,
    closed: false,
    sample(distance: number): RoadSample {
      const d = Math.min(length, Math.max(0, distance));
      return {
        position: { x: d, y: 0, z: 0 }, tangent: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 },
        right: { x: 0, y: 0, z: 1 }, distance: d, curvature: 0, halfWidth: 3.2,
      };
    },
    closest: () => ({ distance: 0, lateral: 0 }),
  };
}

let doc: FakeDocument;
let hud: HudV2;
let root: FakeElement;
let commands: HudCommand[];
/** the HUD's clock, milliseconds; tests advance it by hand */
let clock = 0;
const FRAME = 1000 / 60;

beforeEach(() => {
  doc = new FakeDocument();
  clock = 10_000;
  hud = createHud(doc.body as unknown as HTMLElement, { persist: false, now: () => clock });
  root = byClass(doc.body, 'hud2');
  commands = [];
  hud.onCommand((command) => commands.push(command));
});

afterEach(() => {
  hud.dispose();
});

/** Lets time pass on the HUD's clock. */
const tick = (ms = 100): void => {
  clock += ms;
};
const text = (name: string): string => byClass(root, name).textContent;
const data = (name: string, key: string): string | null => byClass(root, name).getAttribute(`data-${key}`);

// ---------------------------------------------------------------------------------------------

describe('createHud — mounting', () => {
  it('mounts one overlay, injects its stylesheet once and never uses the folder name on screen', () => {
    expect(doc.body.children).toHaveLength(1);
    expect(doc.head.children).toHaveLength(1);
    const second = createHud(doc.body as unknown as HTMLElement, { persist: false });
    expect(doc.head.children).toHaveLength(1);
    second.dispose();
    expect(doc.body.children).toHaveLength(1);
    expect(root.textContent).not.toMatch(/strada/i);
    expect(doc.head.textContent).not.toMatch(/strada/i);
  });

  it('removes itself and its listeners on dispose', () => {
    expect(doc.defaultView.listenerCount('keydown')).toBe(1);
    expect(doc.defaultView.listenerCount('gamepadconnected')).toBe(1);
    hud.dispose();
    expect(doc.body.children).toHaveLength(0);
    expect(doc.defaultView.listenerCount('keydown')).toBe(0);
    expect(doc.defaultView.listenerCount('gamepadconnected')).toBe(0);
  });

  it('marks how its glass is to be drawn: by the quality tier unless the app forces a look', () => {
    expect(root.getAttribute('data-glass')).toBe('auto');
    for (const glass of ['blur', 'solid'] as const) {
      const other = createHud(doc.body as unknown as HTMLElement, { persist: false, glass });
      expect(doc.body.children[1]!.getAttribute('data-glass')).toBe(glass);
      other.dispose();
    }
    // the stylesheet turns the blur off for the tiers and the backend with the least headroom
    const css = doc.head.textContent;
    expect(css).toMatch(/\[data-glass="auto"\]:is\(\[data-tier="low"\], \[data-tier="medium"\], \[data-backend="WebGL2"\]\) \.hud2-glass/);
    expect(css).toMatch(/\[data-glass="solid"\] \.hud2-glass/);
  });

  it('reports which screen is up, for the app to gate its own input on', () => {
    expect(hud.screen).toBe('drive');
    hud.loadingProgress(0.5, 'Loading');
    expect(hud.screen).toBe('title');
    hud.loadingDone();
    expect(hud.screen).toBe('title');
    hud.hideTitle();
    expect(hud.screen).toBe('drive');
    hud.showPause();
    expect(hud.screen).toBe('paused');
    expect(root.getAttribute('data-screen')).toBe('paused');
    hud.hidePause();
    hud.deviceLost(() => undefined);
    expect(hud.screen).toBe('lost');
  });

  it('starts on the drive screen with the title hidden, like the first HUD', () => {
    expect(root.getAttribute('data-screen')).toBe('drive');
    expect(root.getAttribute('data-drive')).toBe('on');
    expect(data('hud2-title', 'state')).toBe('hidden');
    expect(data('hud2-pause', 'visible')).toBe('false');
    expect(data('hud2-perf', 'visible')).toBe('false');
  });
});

describe('createHud — change detection', () => {
  it('writes nothing to the DOM on a frame where nothing displayed has changed', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    for (let i = 0; i < 30; i++) {
      clock += FRAME;
      hud.update(STATS);
      hud.updateDrive(drive());
    }
    const before = writes;
    const drawn = canvasCalls;
    for (let i = 0; i < 500; i++) {
      clock += FRAME;
      hud.update(STATS);
      hud.updateDrive(drive());
      hud.setRecovery(null);
    }
    expect(writes - before).toBe(0);
    expect(canvasCalls - drawn).toBe(0); // neither the rev arc nor the route card redraws
  });

  it('writes nothing for changes too small to show', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    for (let i = 0; i < 30; i++) {
      clock += FRAME;
      hud.updateDrive(drive());
    }
    const before = writes;
    for (let i = 0; i < 200; i++) {
      // ±0.02 m/s of noise, a hair of rev flutter and a millimetre along the road
      clock += FRAME;
      hud.updateDrive(drive({ speedMps: 20 + (i % 2 === 0 ? 0.02 : -0.02), rpm01: 0.5 + (i % 2) * 0.00005, routeDistance: 100 + i * 0.001 }));
    }
    expect(writes - before).toBe(0);
  });

  it('touches only what changed', () => {
    for (let i = 0; i < 30; i++) hud.updateDrive(drive());
    const before = writes;
    hud.updateDrive(drive({ gear: 4 }));
    expect(writes - before).toBe(2); // the gear text, and the flag that pulses the gear well
    expect(text('hud2-gear__text')).toBe('4');
    const pulse = data('hud2-gear', 'shift');
    hud.updateDrive(drive({ gear: 5 }));
    hud.updateDrive(drive({ gear: 4 }));
    expect(data('hud2-gear', 'shift')).toBe(pulse); // two more shifts: the flag has flipped twice
    expect(writes - before).toBe(6);
    const mid = writes;
    hud.updateDrive(drive({ gear: 4, abs: true }));
    expect(writes - mid).toBe(1);
    expect(data('hud2-tell', 'on')).toBe('true');
  });

  it('skips the performance line while it is hidden and refreshes it four times a second while shown', () => {
    hud.update(STATS);
    const before = writes;
    for (let i = 0; i < 100; i++) {
      clock += FRAME;
      hud.update({ ...STATS, fps: 30 + i, frameMs: 10 + i });
    }
    expect(writes - before).toBe(0);

    hud.setPerfVisible(true);
    let refreshes = 0;
    let last = text('hud2-perf');
    for (let i = 0; i < 120; i++) {
      // two seconds of frames, every one with different numbers
      clock += FRAME;
      hud.update({ ...STATS, fps: 30 + i, frameMs: 10 + i, gpuMs: 1 + i });
      const now = text('hud2-perf');
      if (now !== last) refreshes++;
      last = now;
    }
    expect(refreshes).toBeGreaterThanOrEqual(7);
    expect(refreshes).toBeLessThanOrEqual(9);
  });

  it('redraws nothing and writes nothing while paused frames repeat the same state', () => {
    hud.setRoute(straightRoad(2000), []);
    hud.showPause();
    for (let i = 0; i < 10; i++) {
      clock += FRAME;
      hud.update(STATS);
      hud.updateDrive(drive());
    }
    const before = writes;
    for (let i = 0; i < 100; i++) {
      clock += FRAME;
      hud.update(STATS);
      hud.updateDrive(drive());
    }
    expect(writes - before).toBe(0);
  });
});

describe('createHud — the first HUD\'s contract (Hud)', () => {
  it('drives the cluster from FrameStats until updateDrive is used', () => {
    hud.update({ ...STATS, speedKmh: 72.2, autopilot: true });
    expect(text('hud2-speed')).toBe('72');
    expect(text('hud2-gear__text')).toBe('D');
    tick();
    hud.update({ ...STATS, speedKmh: -12 });
    expect(text('hud2-speed')).toBe('12');
    expect(text('hud2-gear__text')).toBe('R');
    tick();
    hud.update({ ...STATS, speedKmh: 0 });
    expect(text('hud2-gear__text')).toBe('N');
    // once updateDrive is in use, FrameStats no longer touches the cluster
    tick();
    hud.updateDrive(drive({ speedMps: 10, gear: 2 }));
    tick();
    hud.update({ ...STATS, speedKmh: 200 });
    expect(text('hud2-speed')).toBe('36');
    expect(text('hud2-gear__text')).toBe('2');
  });

  it('exposes the backend and tier for tests and tooling', () => {
    hud.update({ ...STATS, backend: 'WebGL2', tier: 'low' });
    expect(root.getAttribute('data-backend')).toBe('WebGL2');
    expect(root.getAttribute('data-tier')).toBe('low');
  });

  it('shows the loading screen with progress, then asks for a key', () => {
    hud.loadingProgress(0.42, 'Growing the forest');
    expect(data('hud2-title', 'state')).toBe('loading');
    expect(data('hud2-title', 'veil')).toBe('on');
    expect(root.getAttribute('data-screen')).toBe('title');
    expect(root.getAttribute('data-drive')).toBe('off');
    expect(text('hud2-load__pct')).toBe('42%');
    expect(text('hud2-load__label')).toBe('Growing the forest');
    expect(byClass(root, 'hud2-load').getAttribute('aria-valuenow')).toBe('42');

    hud.loadingDone();
    expect(data('hud2-title', 'state')).toBe('ready');
    expect(data('hud2-title', 'veil')).toBe('off');
    expect(text('hud2-prompt__text')).toBe('Press any key to drive');
    expect(commands).toEqual([]);
  });

  it('draws the wordmark from the brand config in the game\'s own letters', async () => {
    const { GAME_TITLE, GAME_TAGLINE } = await import('../../src/config/brand');
    const word = byClass(root, 'hud2-mark__word');
    expect(word.getAttribute('aria-label')).toBe(GAME_TITLE);
    expect(text('hud2-mark__tagline')).toBe(GAME_TAGLINE);
    // one stroked path per letter, laid out left to right — artwork, not a typeset system font
    expect(word.getAttribute('data-face')).toBe('drawn');
    const letters = collect(word, (node) => node.hasClass('hud2-mark__glyph'));
    expect(letters).toHaveLength(Array.from(GAME_TITLE.replace(/\s/g, '')).length);
    const xs = letters.map((node) => Number(/translate\(([\d.]+)/.exec(node.getAttribute('transform') ?? '')?.[1]));
    for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
    for (const node of letters) expect(node.getAttribute('d')).toMatch(/^M[\d. ]/);
    expect(word.textContent).toBe(''); // no text to fall back on a system font
  });

  it('offers a retry after a loading error', () => {
    let retried = 0;
    hud.loadingProgress(0.3, 'Laying the road');
    hud.loadingError('The road could not be loaded.', () => retried++);
    expect(data('hud2-title', 'state')).toBe('error');
    expect(text('hud2-error__text')).toBe('The road could not be loaded.');
    // keys do not start the drive from an error
    doc.defaultView.key('KeyW');
    expect(commands).toEqual([]);
    expect(retried).toBe(0);
    const retry = find(byClass(root, 'hud2-error'), (node) => node.tagName === 'BUTTON')!;
    retry.dispatch('click');
    expect(retried).toBe(1);
    expect(data('hud2-title', 'state')).toBe('loading');
    retry.dispatch('click');
    expect(retried).toBe(1); // one retry per error
  });

  it('retries with Enter, wherever the focus is', () => {
    let retried = 0;
    hud.loadingError('The road could not be loaded.', () => retried++);
    doc.activeElement = null;
    const enter = doc.defaultView.key('Enter');
    expect(retried).toBe(1);
    expect(enter.defaultPrevented).toBe(true); // or the focused button would be pressed a second time
    expect(data('hud2-title', 'state')).toBe('loading');
    doc.defaultView.key('Enter');
    expect(retried).toBe(1);
    expect(commands).toEqual([]);
  });

  it('flashes messages', () => {
    hud.flash('Autopilot off');
    expect(text('hud2-flash__text')).toBe('Autopilot off');
    expect(data('hud2-flash', 'visible')).toBe('true');
  });

  it('takes a flash message down again by itself, and restarts the clock for a new one', () => {
    vi.useFakeTimers();
    try {
      hud.flash('Autopilot off');
      vi.advanceTimersByTime(1500);
      expect(data('hud2-flash', 'visible')).toBe('true');
      hud.flash('Chase camera');
      vi.advanceTimersByTime(1500);
      expect(text('hud2-flash__text')).toBe('Chase camera');
      expect(data('hud2-flash', 'visible')).toBe('true');
      vi.advanceTimersByTime(1000);
      expect(data('hud2-flash', 'visible')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires the controls hint shortly after the player starts driving', () => {
    vi.useFakeTimers();
    try {
      hud.showControlsHint();
      expect(data('hud2-hint', 'visible')).toBe('true');
      doc.defaultView.key('KeyC'); // not a driving key: the hint stays
      vi.advanceTimersByTime(3000);
      expect(data('hud2-hint', 'visible')).toBe('true');
      doc.defaultView.key('KeyW');
      vi.advanceTimersByTime(2000);
      expect(data('hud2-hint', 'visible')).toBe('true');
      vi.advanceTimersByTime(1000);
      expect(data('hud2-hint', 'visible')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires the controls hint by itself if the player just watches', () => {
    vi.useFakeTimers();
    try {
      hud.showControlsHint();
      vi.advanceTimersByTime(9000);
      expect(data('hud2-hint', 'visible')).toBe('true');
      vi.advanceTimersByTime(2000);
      expect(data('hud2-hint', 'visible')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides and shows the driving widgets', () => {
    hud.setVisible(false);
    expect(root.getAttribute('data-drive')).toBe('off');
    hud.setVisible(true);
    expect(root.getAttribute('data-drive')).toBe('on');
  });

  it('lists the game\'s controls, or the list it is given', () => {
    const labels = (overlay: FakeElement, name: string): string[] => collect(overlay, (node) => node.hasClass(name)).map((node) => node.textContent);
    // the title strip keeps to the essentials; the pause menu has everything
    expect(labels(root, 'hud2-ctl__label')).toEqual(['Drive', 'Brake', 'Camera', 'Views', 'Autopilot', 'Repair', 'Sound', 'Garage', 'Pause']);
    const all = labels(root, 'hud2-pause__control-label');
    expect(all).toEqual(
      expect.arrayContaining(['Drive', 'Shift down, shift up', 'Next drive mode', 'Headlights on or off', 'Pause menu', 'Readout, then hide display', 'Camera views', 'Look back (hold)', 'Start a time trial', 'Route map']),
    );
    // the camera views by number, under the list
    expect(text('hud2-pause__legend')).toContain('1 Chase');
    expect(text('hud2-pause__legend')).toContain('8 Roadside');
    expect(labels(root, 'hud2-hint__label')).toEqual(['Drive', 'Brake', 'Camera', 'Views', 'Autopilot', 'Pause']);
    const own = createHud(doc.body as unknown as HTMLElement, {
      persist: false,
      controls: [
        { id: 'go', label: 'Go', detail: 'Accelerate', keys: [['I']], title: true, hint: true },
        { id: 'horn', label: 'Horn', detail: 'Sound the horn', keys: [['B']], title: false, hint: false },
      ],
    });
    const overlay = doc.body.children[1]!;
    expect(labels(overlay, 'hud2-ctl__label')).toEqual(['Go']);
    expect(labels(overlay, 'hud2-pause__control-label')).toEqual(['Accelerate', 'Sound the horn']);
    expect(labels(overlay, 'hud2-hint__label')).toEqual(['Go']);
    expect(collect(byClass(overlay, 'hud2-pause__controls'), (node) => node.hasClass('hud2-key')).map((node) => node.textContent)).toEqual(['I', 'B']);
    own.dispose();
  });

  it('shows key art behind the loading screen when given a still', () => {
    expect(find(root, (node) => node.hasClass('hud2-title__art'))).toBeNull();
    const withArt = createHud(doc.body as unknown as HTMLElement, { persist: false, titleArt: '/assets/title.jpg' });
    const overlay = doc.body.children[1]!;
    const still = byClass(overlay, 'hud2-title__art') as FakeElement & { src?: string; alt?: string };
    expect(still.tagName).toBe('IMG');
    expect(still.src).toBe('/assets/title.jpg');
    expect(still.alt).toBe('');
    // it fades in once loaded, and a still that cannot be loaded is simply left out
    expect(still.getAttribute('data-loaded')).toBe('false');
    still.dispatch('load');
    expect(still.getAttribute('data-loaded')).toBe('true');
    still.dispatch('error');
    expect(find(overlay, (node) => node.hasClass('hud2-title__art'))).toBeNull();
    withArt.dispose();
  });

  it('raises the graphics-reset overlay and continues once on a click (R4)', () => {
    let continued = 0;
    hud.deviceLost(() => continued++);
    expect(data('hud2-lost', 'visible')).toBe('true');
    expect(root.getAttribute('data-screen')).toBe('lost');
    expect(text('hud2-lost__title')).toBe('Graphics were reset \u2014 click to continue');
    // the HUD's keys are inert under the overlay
    doc.defaultView.key('Escape');
    doc.defaultView.key('KeyM');
    expect(commands).toEqual([]);
    byClass(root, 'hud2-lost').dispatch('click');
    byClass(root, 'hud2-lost').dispatch('click');
    expect(continued).toBe(1);
  });

  it('continues from the graphics-reset overlay with Enter or Space', () => {
    for (const code of ['Enter', 'Space']) {
      const other = createHud(doc.body as unknown as HTMLElement, { persist: false });
      let continued = 0;
      other.deviceLost(() => continued++);
      doc.defaultView.key(code);
      doc.defaultView.key(code);
      expect(continued).toBe(1);
      other.dispose();
    }
  });

  it('shows the first-run controls hint', () => {
    hud.showControlsHint();
    expect(data('hud2-hint', 'visible')).toBe('true');
  });

  it('skips the prompt when the app runs with the HUD switched off', () => {
    hud.setVisible(false);
    hud.loadingProgress(0.5, 'Loading');
    expect(data('hud2-title', 'state')).toBe('loading'); // loading is still shown
    hud.loadingDone();
    expect(data('hud2-title', 'state')).toBe('hidden');
    expect(root.getAttribute('data-drive')).toBe('off');
    expect(commands).toEqual([]);
    // asking for the title explicitly still works
    hud.showTitle();
    expect(data('hud2-title', 'state')).toBe('ready');
  });

  it('holds the controls hint back until the title screen is dismissed', () => {
    // the first HUD's boot order: loadingDone() and showControlsHint() back to back
    hud.loadingProgress(1, 'Ready');
    hud.loadingDone();
    hud.showControlsHint();
    expect(data('hud2-hint', 'visible')).toBe('false');
    doc.defaultView.key('KeyW');
    expect(data('hud2-hint', 'visible')).toBe('true');
  });
});

describe('createHud — commands', () => {
  const ready = (): void => {
    hud.loadingProgress(1, 'Ready');
    hud.loadingDone();
  };

  it('starts the drive on any key, once', () => {
    ready();
    doc.defaultView.key('ShiftLeft');
    expect(commands).toEqual([]);
    doc.defaultView.key('KeyW');
    expect(commands).toEqual([{ type: 'startDrive' }]);
    expect(data('hud2-title', 'state')).toBe('hidden');
    expect(root.getAttribute('data-screen')).toBe('drive');
    expect(root.getAttribute('data-drive')).toBe('on');
    doc.defaultView.key('KeyW');
    expect(commands).toHaveLength(1);
  });

  it('starts the drive on a click', () => {
    ready();
    byClass(root, 'hud2-title').dispatch('click');
    expect(commands).toEqual([{ type: 'startDrive' }]);
  });

  it('starts when a gamepad button is pressed and let go, not on one that was already held', () => {
    vi.useFakeTimers();
    try {
      const pad = { connected: true, mapping: 'standard', buttons: [{ pressed: true }, { pressed: false }], axes: [0, 0] };
      doc.defaultView.navigator.getGamepads = () => [null, pad];
      ready();
      vi.advanceTimersByTime(600);
      expect(commands).toEqual([]); // the trigger was down before the prompt appeared
      pad.buttons[0]!.pressed = false;
      vi.advanceTimersByTime(200);
      pad.buttons[1]!.pressed = true;
      vi.advanceTimersByTime(200);
      // still held: the drive starts on the release, so the game never sees this press as its own
      expect(commands).toEqual([]);
      pad.buttons[1]!.pressed = false;
      vi.advanceTimersByTime(200);
      expect(commands).toEqual([{ type: 'startDrive' }]);
      expect(data('hud2-title', 'state')).toBe('hidden');
      // while driving the pad is left to the game: nothing is polled
      expect(vi.getTimerCount()).toBe(0);
      pad.buttons[1]!.pressed = true;
      vi.advanceTimersByTime(300);
      pad.buttons[1]!.pressed = false;
      vi.advanceTimersByTime(300);
      expect(commands).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('works the pause menu from a gamepad: D-pad, accept on release, back to resume', () => {
    vi.useFakeTimers();
    try {
      const buttons = Array.from({ length: 17 }, () => ({ pressed: false }));
      const pad = { connected: true, mapping: 'standard', buttons, axes: [0, 0, 0, 0] };
      doc.defaultView.navigator.getGamepads = () => [pad];
      const tap = (index: number): void => {
        buttons[index]!.pressed = true;
        clock += 60;
        vi.advanceTimersByTime(60);
        buttons[index]!.pressed = false;
        clock += 60;
        vi.advanceTimersByTime(60);
      };
      hud.updateDrive(drive());
      hud.showPause();
      vi.advanceTimersByTime(120); // the pad is at rest: armed
      const resume = find(byClass(root, 'hud2-pause'), (node) => node.hasClass('hud2-button--primary'))!;
      expect(doc.activeElement).toBe(resume);
      tap(13); // D-pad down
      expect(doc.activeElement!.textContent).toBe('Restart drive');
      expect(data('hud2-pause', 'nav')).toBe('keys'); // the focus ring shows for a pad too
      tap(13);
      tap(13);
      tap(13);
      tap(13); // garage, photo, mode, quality, then units
      tap(13);
      expect(doc.activeElement!.textContent).toBe('km/h');
      tap(15); // D-pad right: mph
      expect(commands).toEqual([{ type: 'setUnits', units: 'mph' }]);
      expect(doc.activeElement!.textContent).toBe('mph');
      tap(12);
      tap(12);
      tap(12);
      tap(12);
      tap(12);
      tap(12); // back up to Resume
      expect(doc.activeElement).toBe(resume);
      // accept acts on the release
      buttons[0]!.pressed = true;
      vi.advanceTimersByTime(120);
      expect(commands).toHaveLength(1);
      buttons[0]!.pressed = false;
      vi.advanceTimersByTime(120);
      expect(commands[1]).toEqual({ type: 'resume' });
      expect(hud.screen).toBe('drive');
      // B / Circle resumes as well
      hud.showPause();
      vi.advanceTimersByTime(120);
      tap(1);
      expect(commands[2]).toEqual({ type: 'resume' });
      // the Menu button does not pause unless the app asked for that
      vi.advanceTimersByTime(120);
      tap(9);
      expect(commands).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses and resumes from the gamepad\'s Menu button once the app allows it', () => {
    vi.useFakeTimers();
    try {
      const withPad = createHud(doc.body as unknown as HTMLElement, { persist: false, gamepadPause: true, now: () => clock });
      const seen: HudCommand[] = [];
      withPad.onCommand((command) => seen.push(command));
      const buttons = Array.from({ length: 17 }, () => ({ pressed: false }));
      const pad = { connected: true, mapping: 'standard', buttons, axes: [0, 0, 0, 0] };
      doc.defaultView.navigator.getGamepads = () => [pad];
      const tap = (index: number): void => {
        buttons[index]!.pressed = true;
        vi.advanceTimersByTime(60);
        buttons[index]!.pressed = false;
        vi.advanceTimersByTime(60);
      };
      // nothing is polled until a pad announces itself
      expect(vi.getTimerCount()).toBe(0);
      doc.defaultView.fire(makeEvent('gamepadconnected', doc.defaultView));
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(120);
      tap(9);
      expect(seen).toEqual([{ type: 'pause' }]);
      expect(withPad.screen).toBe('paused');
      vi.advanceTimersByTime(120);
      tap(9);
      expect(seen).toEqual([{ type: 'pause' }, { type: 'resume' }]);
      // the first HUD in this document never asked for it: it stayed on the drive screen
      expect(hud.screen).toBe('drive');
      expect(commands).toEqual([]);
      // unplugged: the polling stops again
      doc.defaultView.navigator.getGamepads = () => [null];
      vi.advanceTimersByTime(120);
      expect(vi.getTimerCount()).toBe(0);
      withPad.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the gamepad alone when told to', () => {
    vi.useFakeTimers();
    try {
      const quiet = createHud(doc.body as unknown as HTMLElement, { persist: false, gamepad: false });
      const seen: HudCommand[] = [];
      quiet.onCommand((command) => seen.push(command));
      const pad = { connected: true, mapping: 'standard', buttons: [{ pressed: false }], axes: [0, 0] };
      doc.defaultView.navigator.getGamepads = () => [pad];
      quiet.loadingProgress(1, 'Ready');
      quiet.loadingDone();
      expect(vi.getTimerCount()).toBe(0);
      pad.buttons[0]!.pressed = true;
      vi.advanceTimersByTime(200);
      pad.buttons[0]!.pressed = false;
      vi.advanceTimersByTime(200);
      expect(seen).toEqual([]);
      quiet.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start while still loading', () => {
    hud.loadingProgress(0.5, 'Loading');
    doc.defaultView.key('KeyW');
    byClass(root, 'hud2-title').dispatch('click');
    expect(commands).toEqual([]);
    expect(data('hud2-title', 'state')).toBe('loading');
  });

  it('hideTitle skips the prompt without raising a command', () => {
    ready();
    hud.hideTitle();
    expect(data('hud2-title', 'state')).toBe('hidden');
    expect(commands).toEqual([]);
    hud.showTitle();
    expect(data('hud2-title', 'state')).toBe('ready');
  });

  it('pauses and resumes with Esc and with the buttons', () => {
    const esc = doc.defaultView.key('Escape');
    expect(esc.defaultPrevented).toBe(true);
    expect(commands).toEqual([{ type: 'pause' }]);
    expect(data('hud2-pause', 'visible')).toBe('true');
    expect(root.getAttribute('data-screen')).toBe('paused');
    doc.defaultView.key('Escape');
    expect(commands).toEqual([{ type: 'pause' }, { type: 'resume' }]);
    expect(data('hud2-pause', 'visible')).toBe('false');

    const pauseButton = find(root, (node) => node.getAttribute('aria-label') === 'Pause')!;
    pauseButton.dispatch('click');
    expect(commands[2]).toEqual({ type: 'pause' });
    const resume = find(byClass(root, 'hud2-pause'), (node) => node.hasClass('hud2-button--primary'))!;
    resume.dispatch('click');
    expect(commands[3]).toEqual({ type: 'resume' });
    expect(data('hud2-pause', 'visible')).toBe('false');
  });

  it('showPause and hidePause are silent: the app decided, not the player', () => {
    hud.showPause();
    expect(data('hud2-pause', 'visible')).toBe('true');
    hud.hidePause();
    expect(data('hud2-pause', 'visible')).toBe('false');
    expect(commands).toEqual([]);
  });

  it('cannot pause under the title screen', () => {
    hud.loadingProgress(1, 'Ready');
    hud.loadingDone();
    hud.showPause();
    expect(data('hud2-pause', 'visible')).toBe('false');
  });

  it('restarts the drive from the pause menu', () => {
    hud.showPause();
    const restart = find(byClass(root, 'hud2-pause__actions'), (node) => node.tagName === 'BUTTON' && !node.hasClass('hud2-button--primary'))!;
    restart.dispatch('click');
    expect(commands).toEqual([{ type: 'restart' }]);
    expect(data('hud2-pause', 'visible')).toBe('false');
  });

  it('toggles sound with M and with the button, reporting the new state', () => {
    doc.defaultView.key('KeyM');
    expect(commands).toEqual([{ type: 'toggleSound', muted: true }]);
    const sound = find(root, (node) => node.getAttribute('aria-label') === 'Sound' && node.hasClass('hud2-btn'))!;
    expect(sound.getAttribute('data-muted')).toBe('true');
    expect(sound.getAttribute('aria-pressed')).toBe('true');
    sound.dispatch('click');
    expect(commands[1]).toEqual({ type: 'toggleSound', muted: false });
    expect(sound.getAttribute('data-muted')).toBe('false');
    // setMuted reflects the app's state silently
    hud.setMuted(true);
    expect(sound.getAttribute('data-muted')).toBe('true');
    expect(commands).toHaveLength(2);
  });

  it('cycles the display with H: performance line, hidden, back', () => {
    hud.update(STATS);
    doc.defaultView.key('KeyH');
    expect(data('hud2-perf', 'visible')).toBe('true');
    expect(text('hud2-perf')).toBe('60 fps16.6 msGPU 4.2 msWebGPUHigh100%');
    expect(root.getAttribute('data-drive')).toBe('on');
    doc.defaultView.key('KeyH');
    expect(data('hud2-perf', 'visible')).toBe('false');
    expect(root.getAttribute('data-drive')).toBe('off'); // everything hidden
    expect(text('hud2-flash__text')).toMatch(/hidden.*press H/i); // and the way back is announced
    doc.defaultView.key('KeyH');
    expect(root.getAttribute('data-drive')).toBe('on');
    expect(data('hud2-perf', 'visible')).toBe('false');
    // the same steps from the API, for other inputs
    hud.cycleDisplay();
    expect(data('hud2-perf', 'visible')).toBe('true');
    hud.cycleDisplay();
    expect(root.getAttribute('data-drive')).toBe('off');
    hud.setVisible(true);
    expect(root.getAttribute('data-drive')).toBe('on');
    hud.setPerfVisible(true);
    expect(data('hud2-perf', 'visible')).toBe('true');
    expect(commands).toEqual([]);
  });

  it('switches units from the pause menu and from the API', () => {
    hud.updateDrive(drive({ speedMps: 30 }));
    expect(text('hud2-speed')).toBe('108');
    expect(text('hud2-unit')).toBe('km/h');
    hud.showPause();
    const mph = find(byClass(root, 'hud2-pause'), (node) => node.hasClass('hud2-seg__item') && node.textContent === 'mph')!;
    mph.dispatch('click');
    expect(commands).toEqual([{ type: 'setUnits', units: 'mph' }]);
    expect(mph.getAttribute('aria-checked')).toBe('true');
    expect(text('hud2-unit')).toBe('mph');
    expect(root.getAttribute('data-units')).toBe('mph');
    hud.updateDrive(drive({ speedMps: 30 }));
    expect(text('hud2-speed')).toBe('67');
    mph.dispatch('click'); // already selected: nothing to report
    expect(commands).toHaveLength(1);
    hud.setUnits('kmh');
    hud.updateDrive(drive({ speedMps: 30 }));
    expect(text('hud2-speed')).toBe('108');
    expect(commands).toHaveLength(1);
  });

  it('offers the scene’s times of day once it names them, and asks for the one picked', () => {
    hud.showPause();
    const row = (): FakeElement | null => find(byClass(root, 'hud2-pause'), (node) => node.getAttribute('aria-label') === 'Time of day' && node.getAttribute('role') === 'radiogroup');
    // a scene without moods (the forest): no row
    expect(row()).toBeNull();
    const timeField = find(byClass(root, 'hud2-pause'), (node) => node.hasClass('hud2-field') && node.textContent.startsWith('Time of day'))!;
    expect(timeField.style['display']).toBe('none');
    hud.setMoods([['dusk', 'Evening'], ['day', 'Day'], ['golden', 'Golden hour'], ['rain', 'Rain'], ['night', 'Night']], 'dusk');
    expect(timeField.style['display']).toBe('');
    const options = collect(row()!, (node) => node.hasClass('hud2-seg__item'));
    expect(options.map((node) => node.textContent)).toEqual(['Evening', 'Day', 'Golden hour', 'Rain', 'Night']);
    expect(options[0]!.getAttribute('aria-checked')).toBe('true');
    options[0]!.dispatch('click'); // the time of day in force: nothing to ask
    expect(commands).toEqual([]);
    options[4]!.dispatch('click');
    expect(commands).toEqual([{ type: 'setMood', mood: 'night' }]);
    expect(options[4]!.getAttribute('aria-checked')).toBe('true');
  });

  it('asks for a quality tier and shows the one the renderer reports', () => {
    hud.update(STATS);
    hud.showPause();
    const pick = (label: string): FakeElement => find(byClass(root, 'hud2-pause'), (node) => node.hasClass('hud2-seg__item') && node.textContent === label)!;
    expect(pick('High').getAttribute('aria-checked')).toBe('true');
    pick('High').dispatch('click'); // the tier already in force: nothing to ask the renderer for
    expect(commands).toEqual([]);
    pick('Ultra').dispatch('click');
    expect(commands).toEqual([{ type: 'setTier', tier: 'ultra' }]);
    expect(pick('Ultra').getAttribute('aria-checked')).toBe('true');
    // the renderer could not honour it: the menu follows the truth
    hud.update({ ...STATS, tier: 'medium' });
    expect(pick('Medium').getAttribute('aria-checked')).toBe('true');
    expect(pick('Ultra').getAttribute('aria-checked')).toBe('false');
  });

  it('reports the volume, and un-mutes when the slider is raised', () => {
    hud.setMuted(true);
    hud.showPause();
    const slider = byClass(root, 'hud2-slider');
    slider.value = '35';
    slider.dispatch('input');
    expect(commands).toEqual([
      { type: 'setVolume', volume: 0.35 },
      { type: 'toggleSound', muted: false },
    ]);
    expect(text('hud2-sound__value')).toBe('35');
    hud.setVolume(0.9);
    expect(slider.value).toBe('90');
    expect(commands).toHaveLength(2);
  });

  it('stops delivering commands after unsubscribing', () => {
    const seen: HudCommand[] = [];
    const off = hud.onCommand((command) => seen.push(command));
    doc.defaultView.key('KeyM');
    off();
    doc.defaultView.key('KeyM');
    expect(seen).toHaveLength(1);
    expect(commands).toHaveLength(2);
  });

  it('ignores keys typed into a text field', () => {
    const input = doc.createElement('input');
    input.type = 'text';
    doc.defaultView.key('KeyM', { target: input });
    doc.defaultView.key('Escape', { target: input });
    expect(commands).toEqual([]);
  });
});

describe('createHud — driving widgets', () => {
  it('shows speed, gear, mode, tell-tales and damage', () => {
    hud.updateDrive(drive({ speedMps: 29.44, gear: -1, mode: 'Comfort', abs: true, autopilot: true, damage01: 0.64 }));
    expect(text('hud2-speed')).toBe('106');
    expect(text('hud2-gear__text')).toBe('R');
    expect(text('hud2-mode__text')).toBe('Comfort');
    expect(data('hud2-ledge', 'mode')).toBe('on');
    const tells = byClass(root, 'hud2-ledge').children.filter((node) => node.hasClass('hud2-tell'));
    expect(tells.map((node) => node.textContent)).toEqual(['ABS', 'AUTOPILOT']);
    expect(tells.map((node) => node.getAttribute('data-on'))).toEqual(['true', 'true']);
    expect(data('hud2-cluster', 'damage')).toBe('2');
    expect(text('hud2-damage__value')).toBe('64%');
  });

  it('keeps the damage indicator away until there is damage', () => {
    hud.updateDrive(drive());
    expect(data('hud2-cluster', 'damage')).toBe('0');
    hud.updateDrive(drive({ damage01: 0.9 }));
    expect(data('hud2-cluster', 'damage')).toBe('3');
    hud.updateDrive(drive({ damage01: 0 }));
    expect(data('hud2-cluster', 'damage')).toBe('0');
  });

  it('draws the rev arc and the needle, smoothed, and flags the redline', () => {
    const dialCanvas = byClass(root, 'hud2-dial__live');
    const rad = (deg: number): number => (deg * Math.PI) / 180;
    hud.updateDrive(drive({ rpm01: 0.5 }));
    // half revs: the fill runs from the start of the arc (135°) to straight up (270°)
    const arc = dialCanvas.lastCanvasCall('arc')!;
    expect(arc.slice(0, 3)).toEqual([124, 124, 104]);
    expect(arc[3]).toBeCloseTo(rad(135), 9);
    expect(arc[4]).toBeCloseTo(rad(270), 9);
    expect(dialCanvas.lastCanvasCall('rotate')![0]).toBeCloseTo(rad(270), 9);
    expect(data('hud2-dial', 'redline')).toBe('false');

    // the needle is smoothed: one frame later it is on its way, half a second later it has arrived
    clock += FRAME;
    hud.updateDrive(drive({ rpm01: 0.97 }));
    const onTheWay = dialCanvas.lastCanvasCall('rotate')![0] as number;
    expect(onTheWay).toBeGreaterThan(rad(270));
    expect(onTheWay).toBeLessThan(rad(135 + 0.97 * 270));
    expect(data('hud2-dial', 'redline')).toBe('false');
    for (let i = 0; i < 30; i++) {
      clock += FRAME;
      hud.updateDrive(drive({ rpm01: 0.97 }));
    }
    expect(dialCanvas.lastCanvasCall('rotate')![0]).toBeCloseTo(rad(135 + 262), 9); // 0.97 × 270°, to the quarter degree
    expect(dialCanvas.lastCanvasCall('arc')![4]).toBeCloseTo(rad(135 + 262), 9);
    expect(data('hud2-dial', 'redline')).toBe('true');

    // once it has arrived the arc stops redrawing
    const settled = dialCanvas.countCanvasCalls('clearRect');
    for (let i = 0; i < 60; i++) {
      clock += FRAME;
      hud.updateDrive(drive({ rpm01: 0.97 }));
    }
    expect(dialCanvas.countCanvasCalls('clearRect')).toBe(settled);
  });

  it('sizes its canvases at the device pixel ratio', () => {
    hud.setRoute(straightRoad(2000), []);
    hud.updateDrive(drive());
    // the stand-in window reports a pixel ratio of 2 and lays canvases out at 240 × 240
    for (const name of ['hud2-dial__live', 'hud2-route__canvas']) {
      const canvas = byClass(root, name);
      expect(canvas.width).toBe(480);
      expect(canvas.height).toBe(480);
      expect(canvas.lastCanvasCall('setTransform')).toBeDefined();
    }
  });

  it('keeps its canvases at full resolution whatever the browser reports about device pixels', () => {
    type Entry = { contentRect: { width: number; height: number }; devicePixelContentBoxSize?: { inlineSize: number; blockSize: number }[] };
    const observers: { callback: (entries: Entry[]) => void; target: FakeElement }[] = [];
    class FakeResizeObserver {
      private readonly callback: (entries: Entry[]) => void;
      constructor(callback: (entries: Entry[]) => void) {
        this.callback = callback;
      }
      observe(target: FakeElement): void {
        observers.push({ callback: this.callback, target });
      }
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    try {
      const other = createHud(doc.body as unknown as HTMLElement, { persist: false, now: () => clock });
      other.setRoute(straightRoad(2000), []);
      const map = byClass(doc.body.children[1]!, 'hud2-route__canvas');
      const report = (entry: Entry): void => {
        for (const observer of observers) if (observer.target === map) observer.callback([entry]);
        clock += 100;
        other.updateDrive(drive({ routeDistance: clock / 100, position: { x: clock / 100, y: 0, z: 0 } }));
      };
      // an emulated 2x display (device mode, automated captures): the device-pixel box comes back
      // in the real display's pixels, which would leave the canvas at half resolution
      report({ contentRect: { width: 230, height: 270 }, devicePixelContentBoxSize: [{ inlineSize: 230, blockSize: 270 }] });
      expect([map.width, map.height]).toEqual([460, 540]);
      // a true 2x display: exact device pixels, used as they are (they need not be css × 2 exactly)
      report({ contentRect: { width: 230.4, height: 270 }, devicePixelContentBoxSize: [{ inlineSize: 461, blockSize: 540 }] });
      expect([map.width, map.height]).toEqual([461, 540]);
      // a browser without the device-pixel box (Safari): the content box times the pixel ratio
      report({ contentRect: { width: 200, height: 250 } });
      expect([map.width, map.height]).toEqual([400, 500]);
      other.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('redraws the route card at most 30 times a second, and not at all while the car is parked', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    const map = byClass(root, 'hud2-route__canvas');
    hud.updateDrive(drive({ routeDistance: 100, position: { x: 100, y: 0, z: 0 } }));
    const first = map.countCanvasCalls('clearRect');
    expect(first).toBe(1);
    // one second of driving at 60 Hz
    for (let i = 1; i <= 60; i++) {
      clock += FRAME;
      hud.updateDrive(drive({ routeDistance: 100 + i * 0.5, position: { x: 100 + i * 0.5, y: 0, z: 0 } }));
    }
    const moving = map.countCanvasCalls('clearRect') - first;
    expect(moving).toBeGreaterThanOrEqual(29);
    expect(moving).toBeLessThanOrEqual(30);
    // parked: the same pose for another second
    const parked = map.countCanvasCalls('clearRect');
    for (let i = 0; i < 60; i++) {
      clock += FRAME;
      hud.updateDrive(drive({ routeDistance: 130, position: { x: 130, y: 0, z: 0 } }));
    }
    expect(map.countCanvasCalls('clearRect') - parked).toBeLessThanOrEqual(1); // the last move, then nothing
    const still = map.countCanvasCalls('clearRect');
    for (let i = 0; i < 60; i++) {
      clock += FRAME;
      hud.updateDrive(drive({ routeDistance: 130, position: { x: 130, y: 0, z: 0 } }));
    }
    expect(map.countCanvasCalls('clearRect')).toBe(still);
  });

  it('draws the route heading-up with the car, the landmark and its label', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 250 }]);
    const map = byClass(root, 'hud2-route__canvas');
    // at town speed the card shows about 240 m ahead and labels every 100 m tick
    hud.updateDrive(drive({ speedMps: 10, routeDistance: 100, position: { x: 100, y: 0, z: 1.6 }, headingRad: 0 }));
    const labels = map.canvasLog.filter((call) => call[0] === 'fillText').map((call) => call[1][0]);
    expect(labels).toEqual(expect.arrayContaining(['Stone Viaduct', 'N', '100 m', '200']));
    // distances have a dark outline under them, so they read over the road lines
    const outlined = map.canvasLog.filter((call) => call[0] === 'strokeText').map((call) => call[1][0]);
    expect(outlined).toEqual(expect.arrayContaining(['100 m', '200']));
    // the place name sits on its own plate instead
    expect(outlined).not.toContain('Stone Viaduct');
    // the landmark is straight ahead: its label is drawn above the car's anchor (74% down the card)
    const viaduct = map.canvasLog.find((call) => call[0] === 'fillText' && call[1][0] === 'Stone Viaduct')!;
    expect(viaduct[1][2] as number).toBeLessThan(240 * 0.74 - 20);
    // and beside the road, which runs straight up the middle of the card (x = 120): the plate
    // is the closed outline drawn just before the name, and none of it reaches the road
    const at = map.canvasLog.indexOf(viaduct);
    const from = map.canvasLog.slice(0, at).map((call) => call[0]).lastIndexOf('beginPath');
    const outline = map.canvasLog.slice(from, at).filter((call) => call[0] === 'moveTo' || call[0] === 'lineTo');
    expect(outline.length).toBeGreaterThanOrEqual(8);
    const plateLeft = Math.min(...outline.map((call) => call[1][0] as number));
    const plateRight = Math.max(...outline.map((call) => call[1][0] as number));
    expect(plateLeft).toBeGreaterThan(122);
    expect(plateRight).toBeLessThan(240);
    expect(viaduct[1][1] as number).toBeCloseTo((plateLeft + plateRight) / 2, 6); // the name is centred on it
    for (const call of map.canvasLog) {
      for (const arg of call[1]) if (typeof arg === 'number') expect(Number.isFinite(arg)).toBe(true);
    }
  });

  it('keeps working without a 2D context', () => {
    doc.canvasSupport = false;
    const plain = createHud(doc.body as unknown as HTMLElement, { persist: false, now: () => clock });
    plain.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    expect(() => {
      for (let i = 0; i < 10; i++) {
        clock += FRAME;
        plain.update(STATS);
        plain.updateDrive(drive({ rpm01: i / 10, routeDistance: 100 + i }));
      }
    }).not.toThrow();
    plain.dispose();
  });

  it('hides the mode chip when there is no mode', () => {
    hud.updateDrive(drive({ mode: '' }));
    expect(data('hud2-ledge', 'mode')).toBe('off');
  });

  it('shows the next landmark, its distance and the progress along the route', () => {
    expect(data('hud2-journey', 'ready')).toBe('false');
    hud.setRoute(straightRoad(2000), [
      { name: 'Lake Overlook', distance: 1500 },
      { name: 'Stone Viaduct', distance: 900 },
    ]);
    expect(data('hud2-journey', 'ready')).toBe('true');
    hud.updateDrive(drive({ routeDistance: 500 }));
    expect(text('hud2-journey__label')).toBe('Next');
    expect(text('hud2-journey__name')).toBe('Stone Viaduct');
    expect(text('hud2-journey__value')).toBe('400');
    expect(text('hud2-journey__unit')).toBe('m');
    expect(byClass(root, 'hud2-journey__fill').style['transform']).toBe('scaleX(0.25)');
    expect(text('hud2-route__driven')).toBe('0.5');
    expect(text('hud2-route__total')).toBe(' / 2.0 km');

    hud.setUnits('mph');
    hud.updateDrive(drive({ routeDistance: 500 }));
    expect(text('hud2-journey__value')).toBe('0.2');
    expect(text('hud2-journey__unit')).toBe('mi');
    expect(text('hud2-route__total')).toBe(' / 1.2 mi');

    hud.setUnits('kmh');
    hud.updateDrive(drive({ routeDistance: 1000 }));
    expect(text('hud2-journey__name')).toBe('Lake Overlook');
    expect(text('hud2-journey__value')).toBe('500');
    hud.updateDrive(drive({ routeDistance: 1600 }));
    expect(text('hud2-journey__name')).toBe('End of the road');
    expect(text('hud2-journey__value')).toBe('400');
  });

  it('marks the landmarks on the progress line', () => {
    hud.setRoute(straightRoad(2000), [
      { name: 'A', distance: 500 },
      { name: 'B', distance: 1000 },
      { name: 'C', distance: 1500 },
    ]);
    hud.updateDrive(drive({ routeDistance: 700 }));
    const marks = byClass(root, 'hud2-journey__marks').children;
    expect(marks.map((mark) => mark.style['left'])).toEqual(['25.00%', '50.00%', '75.00%']);
    expect(marks.map((mark) => mark.getAttribute('data-state'))).toEqual(['passed', 'next', 'ahead']);
  });

  it('announces a landmark the first time it is passed, and only then', () => {
    hud.setRoute(straightRoad(2000), [
      { name: 'Beech Hollow', distance: 500 },
      { name: 'Stone Viaduct', distance: 900 },
    ]);
    hud.updateDrive(drive({ routeDistance: 490 }));
    expect(data('hud2-reveal', 'visible')).toBe('false');
    hud.updateDrive(drive({ routeDistance: 502 }));
    expect(data('hud2-reveal', 'visible')).toBe('true');
    expect(text('hud2-reveal__name')).toBe('Beech Hollow');
    // a jump (reset or teleport) past a landmark is not a drive past it
    hud.updateDrive(drive({ routeDistance: 890 }));
    expect(text('hud2-reveal__name')).toBe('Beech Hollow');
    hud.updateDrive(drive({ routeDistance: 902 }));
    expect(text('hud2-reveal__name')).toBe('Stone Viaduct');
    // back at the first landmark and past it again: it is not announced a second time
    hud.updateDrive(drive({ routeDistance: 490 }));
    hud.updateDrive(drive({ routeDistance: 502 }));
    expect(text('hud2-reveal__name')).toBe('Stone Viaduct');
  });

  it('does not announce landmarks behind the title screen or the pause menu', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Beech Hollow', distance: 500 }]);
    hud.showPause();
    hud.updateDrive(drive({ routeDistance: 490 }));
    hud.updateDrive(drive({ routeDistance: 502 }));
    expect(data('hud2-reveal', 'visible')).toBe('false');
  });

  it('can be told not to announce landmarks', () => {
    const quiet = createHud(doc.body as unknown as HTMLElement, { persist: false, landmarkReveal: false });
    quiet.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    quiet.updateDrive(drive({ routeDistance: 890 }));
    quiet.updateDrive(drive({ routeDistance: 902 }));
    const overlay = doc.body.children[1]!;
    expect(byClass(overlay, 'hud2-reveal').getAttribute('data-visible')).toBe('false');
    quiet.dispose();
  });

  it('counts down a recovery and clears it', () => {
    hud.setRecovery(4.2);
    expect(data('hud2-recover', 'visible')).toBe('true');
    expect(text('hud2-recover__count')).toBe('5');
    expect(text('hud2-recover__row')).toBe('Recovering in5spressRto repair');
    hud.setRecovery(2.9);
    expect(text('hud2-recover__count')).toBe('3');
    hud.setRecovery(null);
    expect(data('hud2-recover', 'visible')).toBe('false');
    hud.setRecovery(0);
    expect(data('hud2-recover', 'visible')).toBe('false');
  });

  it('tolerates bad numbers from the simulation', () => {
    hud.setRoute(straightRoad(2000), [{ name: 'Stone Viaduct', distance: 900 }]);
    expect(() => {
      hud.updateDrive(drive({ speedMps: Number.NaN, rpm01: Number.NaN, damage01: Number.NaN, routeDistance: Number.NaN, headingRad: Number.NaN }));
      hud.updateDrive(drive({ position: { x: Number.NaN, y: 0, z: Number.POSITIVE_INFINITY }, gear: Number.NaN, speedMps: Number.NEGATIVE_INFINITY }));
      hud.update({ ...STATS, fps: Number.NaN, frameMs: Number.NaN, speedKmh: Number.NaN });
      hud.setRecovery(Number.NaN);
      hud.loadingProgress(Number.NaN, '');
    }).not.toThrow();
    expect(text('hud2-speed')).toBe('0');
    expect(text('hud2-gear__text')).toBe('–');
  });
});

describe('createHud — keys never reach the game from the HUD\'s own screens', () => {
  /** The game's key handling as the input domain registers it: a plain window listener, added after the HUD. */
  let gameKeys: string[];
  let gameKeyUps: string[];
  const onGameKey = (event: FakeEvent): void => {
    gameKeys.push(event.code);
  };
  const onGameKeyUp = (event: FakeEvent): void => {
    gameKeyUps.push(event.code);
  };

  beforeEach(() => {
    gameKeys = [];
    gameKeyUps = [];
    doc.defaultView.addEventListener('keydown', onGameKey);
    doc.defaultView.addEventListener('keyup', onGameKeyUp);
  });

  it('keeps the key that dismisses the title to itself', () => {
    hud.loadingProgress(1, 'Ready');
    hud.loadingDone();
    // P is "autopilot" to the game: here it only starts the drive
    const press = doc.defaultView.key('KeyP');
    expect(commands).toEqual([{ type: 'startDrive' }]);
    expect(press.stopped).toBe(true);
    expect(gameKeys).toEqual([]);
    // from now on the same key is the game's
    doc.defaultView.key('KeyP');
    expect(gameKeys).toEqual(['KeyP']);
    expect(commands).toHaveLength(1);
  });

  it('holds back every key while the title, loading or error screen is up', () => {
    hud.loadingProgress(0.4, 'Loading');
    for (const code of ['KeyC', 'KeyP', 'KeyR', 'KeyQ', 'KeyW', 'Space', 'ShiftLeft']) doc.defaultView.key(code);
    hud.loadingDone();
    for (const code of ['Escape', 'ShiftLeft', 'F5']) doc.defaultView.key(code); // none of these starts the drive
    expect(commands).toEqual([]);
    hud.loadingError('No road.', () => undefined);
    for (const code of ['KeyC', 'KeyQ']) doc.defaultView.key(code);
    expect(gameKeys).toEqual([]);
  });

  it('holds back every key while the pause menu is open, and gives them back on resume', () => {
    doc.defaultView.key('KeyW');
    expect(gameKeys).toEqual(['KeyW']);
    doc.defaultView.key('Escape'); // the HUD acts on it, so the game does not see it either
    expect(hud.screen).toBe('paused');
    for (const code of ['KeyC', 'KeyP', 'KeyR', 'KeyQ', 'KeyW', 'Space', 'ArrowLeft', 'KeyH', 'Enter']) doc.defaultView.key(code);
    doc.defaultView.key('KeyW', { repeat: true });
    expect(gameKeys).toEqual(['KeyW']);
    doc.defaultView.key('Escape');
    expect(hud.screen).toBe('drive');
    doc.defaultView.key('KeyC');
    expect(gameKeys).toEqual(['KeyW', 'KeyC']);
  });

  it('holds back every key under the graphics-reset overlay', () => {
    hud.deviceLost(() => undefined);
    for (const code of ['KeyC', 'KeyR', 'KeyQ', 'Escape']) doc.defaultView.key(code);
    expect(gameKeys).toEqual([]);
  });

  it('never touches key-ups, so a key held across a change of screen still releases', () => {
    doc.defaultView.key('KeyW');
    doc.defaultView.key('Escape');
    doc.defaultView.key('KeyW', {}, 'keyup');
    doc.defaultView.key('Escape', {}, 'keyup');
    expect(gameKeyUps).toEqual(['KeyW', 'Escape']);
  });

  it('while driving keeps only its own keys: M, Esc and H', () => {
    for (const code of ['KeyW', 'KeyA', 'Space', 'KeyC', 'KeyP', 'KeyR', 'KeyQ', 'ArrowUp']) doc.defaultView.key(code);
    expect(gameKeys).toEqual(['KeyW', 'KeyA', 'Space', 'KeyC', 'KeyP', 'KeyR', 'KeyQ', 'ArrowUp']);
    gameKeys.length = 0;
    doc.defaultView.key('KeyM');
    doc.defaultView.key('KeyH');
    doc.defaultView.key('KeyH', { repeat: true });
    expect(gameKeys).toEqual([]); // so the input domain's own H action cannot fire as well
    // browser and system chords are nobody's business
    doc.defaultView.key('KeyR', { metaKey: true });
    expect(gameKeys).toEqual(['KeyR']);
  });

  it('leaves H to the app when asked to', () => {
    const plain = createHud(doc.body as unknown as HTMLElement, { persist: false, displayKey: false });
    hud.dispose(); // only the HUD under test listens
    plain.update(STATS);
    doc.defaultView.key('KeyH');
    expect(gameKeys).toEqual(['KeyH']);
    const overlay = doc.body.children[0]!;
    expect(byClass(overlay, 'hud2-perf').getAttribute('data-visible')).toBe('false');
    // the app does the cycling instead
    plain.cycleDisplay();
    expect(byClass(overlay, 'hud2-perf').getAttribute('data-visible')).toBe('true');
    plain.cycleDisplay();
    expect(byClass(overlay, 'hud2-flash__text').textContent).toBe('Display hidden');
    plain.dispose();
  });

  it('does not stop other capture-phase listeners on the window (audio unlocks on the same key)', () => {
    let gestures = 0;
    doc.defaultView.addEventListener('keydown', () => gestures++, { capture: true });
    hud.loadingProgress(1, 'Ready');
    hud.loadingDone();
    doc.defaultView.key('KeyP');
    expect(gestures).toBe(1);
    expect(gameKeys).toEqual([]);
  });
});

describe('createHud — pause menu by keyboard', () => {
  const pauseRoot = (): FakeElement => byClass(root, 'hud2-pause');
  const focusText = (): string => doc.activeElement?.textContent ?? '';
  const focusLabel = (): string | null => doc.activeElement?.getAttribute('aria-label') ?? null;

  beforeEach(() => {
    hud.update(STATS);
    doc.defaultView.key('Escape');
  });

  it('opens with Resume in focus and the focus ring showing', () => {
    expect(focusText()).toBe('ResumeEsc');
    expect(data('hud2-pause', 'nav')).toBe('keys');
  });

  it('opens without the ring when the pointer opened it', () => {
    doc.defaultView.key('Escape');
    find(root, (node) => node.getAttribute('aria-label') === 'Pause')!.dispatch('click');
    expect(data('hud2-pause', 'visible')).toBe('true');
    expect(data('hud2-pause', 'nav')).toBe('pointer');
    doc.defaultView.key('ArrowDown');
    expect(data('hud2-pause', 'nav')).toBe('keys');
    pauseRoot().dispatch('pointermove');
    expect(data('hud2-pause', 'nav')).toBe('pointer');
  });

  it('moves between rows with Up and Down, and with W and S, wrapping at the ends', () => {
    const down = doc.defaultView.key('ArrowDown');
    expect(down.defaultPrevented).toBe(true);
    expect(focusText()).toBe('Restart drive');
    doc.defaultView.key('KeyS');
    expect(focusText()).toBe('GarageJ');
    doc.defaultView.key('KeyS');
    expect(focusText()).toBe('PhotoF');
    doc.defaultView.key('KeyS');
    expect(focusText()).toBe('Tour'); // the mode row lands on the mode in force
    doc.defaultView.key('KeyS');
    expect(focusText()).toBe('High'); // the quality row lands on the tier in force
    doc.defaultView.key('ArrowDown');
    expect(focusText()).toBe('km/h');
    doc.defaultView.key('ArrowDown');
    expect(focusLabel()).toBe('Volume');
    doc.defaultView.key('ArrowDown');
    expect(focusLabel()).toBe('Sensitivity');
    doc.defaultView.key('ArrowDown');
    expect(focusLabel()).toBe('Return speed');
    doc.defaultView.key('ArrowDown');
    expect(focusText()).toBe('Off'); // the steering assist, off
    doc.defaultView.key('ArrowDown');
    expect(focusText()).toBe('ResumeEsc');
    doc.defaultView.key('ArrowUp');
    expect(focusText()).toBe('Off');
    doc.defaultView.key('KeyW');
    expect(focusLabel()).toBe('Return speed');
  });

  it('changes a row\'s value with Left and Right, and with A and D', () => {
    for (let i = 0; i < 5; i++) doc.defaultView.key('ArrowDown'); // quality
    doc.defaultView.key('ArrowRight');
    expect(commands).toEqual([{ type: 'pause' }, { type: 'setTier', tier: 'ultra' }]);
    expect(focusText()).toBe('Ultra');
    doc.defaultView.key('ArrowRight'); // already at the end
    expect(commands).toHaveLength(2);
    doc.defaultView.key('KeyA');
    expect(commands[2]).toEqual({ type: 'setTier', tier: 'high' });
    // a held key does not run through the tiers
    doc.defaultView.key('ArrowLeft', { repeat: true });
    expect(commands).toHaveLength(3);
    doc.defaultView.key('ArrowDown'); // units
    doc.defaultView.key('KeyD');
    expect(commands[3]).toEqual({ type: 'setUnits', units: 'mph' });
    expect(focusText()).toBe('mph');
  });

  it('turns the volume with Left and Right in steps of five, also while held', () => {
    for (let i = 0; i < 4; i++) doc.defaultView.key('ArrowUp'); // wraps round to the volume row
    expect(focusLabel()).toBe('Volume');
    doc.defaultView.key('ArrowLeft');
    expect(commands[1]).toEqual({ type: 'setVolume', volume: 0.75 });
    expect(text('hud2-sound__value')).toBe('75');
    doc.defaultView.key('ArrowRight', { repeat: true });
    doc.defaultView.key('ArrowRight', { repeat: true });
    expect(commands[3]).toEqual({ type: 'setVolume', volume: 0.85 });
    for (let i = 0; i < 10; i++) doc.defaultView.key('ArrowRight');
    expect(text('hud2-sound__value')).toBe('100');
    expect(byClass(root, 'hud2-slider').value).toBe('100');
    const before = commands.length;
    doc.defaultView.key('ArrowRight'); // nowhere further to go
    expect(commands).toHaveLength(before);
  });

  it('keeps Tab inside the menu, one stop per control group', () => {
    const order: string[] = [];
    for (let i = 0; i < 13; i++) {
      const tab = doc.defaultView.key('Tab');
      expect(tab.defaultPrevented).toBe(true);
      order.push(focusLabel() ?? focusText());
    }
    expect(order).toEqual(['Restart drive', 'GarageJ', 'PhotoF', 'Tour', 'High', 'km/h', 'Sound', 'Volume', 'Sensitivity', 'Return speed', 'Off', 'ResumeEsc', 'Restart drive']);
    doc.defaultView.key('Tab', { shiftKey: true });
    doc.defaultView.key('Tab', { shiftKey: true });
    expect(focusText()).toBe('Off');
  });

  it('changes the steering settings one step at a time, keeps the menu open, and shows what the app says', () => {
    for (let i = 0; i < 8; i++) doc.defaultView.key('ArrowDown');
    expect(focusLabel()).toBe('Sensitivity');
    doc.defaultView.key('ArrowRight');
    expect(commands.at(-1)).toEqual({ type: 'setSteering', steering: { sensitivity: 6, returnSpeed: 5, assist: false } });
    doc.defaultView.key('ArrowDown'); // return speed
    doc.defaultView.key('ArrowLeft');
    expect(commands.at(-1)).toEqual({ type: 'setSteering', steering: { sensitivity: 6, returnSpeed: 4, assist: false } });
    doc.defaultView.key('ArrowDown'); // assist
    doc.defaultView.key('ArrowRight');
    expect(commands.at(-1)).toEqual({ type: 'setSteering', steering: { sensitivity: 6, returnSpeed: 4, assist: true } });
    expect(focusText()).toBe('On');
    expect(data('hud2-pause', 'visible')).toBe('true');
    const before = commands.length;
    hud.setSteering({ sensitivity: 10, returnSpeed: 1, assist: false });
    expect(collect(root, (node) => node.hasClass('hud2-steer__value')).map((node) => node.textContent)).toEqual(['10', '1']);
    expect(commands).toHaveLength(before); // the app decided: no command
    // at the top of the scale a further step does nothing
    for (let i = 0; i < 2; i++) doc.defaultView.key('ArrowUp');
    expect(focusLabel()).toBe('Sensitivity');
    doc.defaultView.key('ArrowRight');
    expect(commands).toHaveLength(before);
  });

  it('starts a time trial from the Mode row, closing the menu', () => {
    for (let i = 0; i < 4; i++) doc.defaultView.key('ArrowDown');
    expect(focusText()).toBe('Tour');
    doc.defaultView.key('ArrowRight');
    expect(commands.at(-1)).toEqual({ type: 'setMode', mode: 'trial' });
    expect(hud.screen).toBe('drive');
    const labels = collect(root, (node) => node.hasClass('hud2-button__text')).map((node) => node.textContent);
    expect(labels).toContain('Restart time trial');
    hud.setMode('tour');
    expect(collect(root, (node) => node.hasClass('hud2-button__text')).map((node) => node.textContent)).toContain('Restart drive');
  });

  it('leaves Enter and Space to the button in focus', () => {
    const enter = doc.defaultView.key('Enter');
    expect(enter.defaultPrevented).toBe(false); // the browser presses the focused button
    expect(enter.stopped).toBe(true); // but the game hears nothing
  });

  it('hands the keyboard back when it closes', () => {
    doc.defaultView.key('ArrowDown');
    doc.defaultView.key('Escape');
    expect(hud.screen).toBe('drive');
    expect(doc.activeElement).toBeNull();
    expect(data('hud2-pause', 'nav')).toBe('pointer');
  });
});

describe('createHud — the drive so far', () => {
  const value = (index: number): string => collect(root, (node) => node.hasClass('hud2-trip__value'))[index]!.textContent;
  const unit = (index: number): string => collect(root, (node) => node.hasClass('hud2-trip__unit'))[index]!.textContent;

  it('sums distance, time and top speed while driving, and shows them in the pause menu', () => {
    // ten seconds at 30 m/s, then twenty at 20 m/s
    for (let i = 0; i <= 600; i++) {
      hud.updateDrive(drive({ speedMps: 30 }));
      clock += FRAME;
    }
    for (let i = 0; i < 1200; i++) {
      hud.updateDrive(drive({ speedMps: 20 }));
      clock += FRAME;
    }
    hud.showPause();
    expect(value(0)).toBe('700'); // metres, to the nearest ten
    expect(unit(0)).toBe('m');
    expect(value(1)).toBe('0:30');
    expect(value(2)).toBe('108');
    expect(unit(2)).toBe('km/h');
  });

  it('follows the units, does not count paused time, and starts again on a restart', () => {
    for (let i = 0; i <= 600; i++) {
      hud.updateDrive(drive({ speedMps: 30 }));
      clock += FRAME;
    }
    hud.showPause();
    for (let i = 0; i < 600; i++) {
      hud.updateDrive(drive({ speedMps: 30 }));
      clock += FRAME;
    }
    hud.hidePause();
    hud.setUnits('mph');
    hud.showPause();
    expect(value(1)).toBe('0:10');
    expect(value(0)).toBe('0.2');
    expect(unit(0)).toBe('mi');
    expect(value(2)).toBe('67');
    expect(unit(2)).toBe('mph');
    const restart = find(byClass(root, 'hud2-pause__actions'), (node) => node.tagName === 'BUTTON' && !node.hasClass('hud2-button--primary'))!;
    restart.dispatch('click');
    hud.showPause();
    expect(value(1)).toBe('0:00');
    expect(value(2)).toBe('0');
  });
});
