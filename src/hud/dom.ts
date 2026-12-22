/**
 * Small DOM helpers. Every setter returned here remembers the last value it wrote and skips the
 * DOM when nothing changed — the HUD never reads the DOM back to find out.
 * Text only ever goes in through `textContent`.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className !== undefined && className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svg<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Readonly<Record<string, string | number>>,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  if (attrs !== undefined) {
    for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
  }
  return node;
}

export type Setter<T> = (value: T) => void;

/**
 * Gives `node` a single text node and returns a setter that changes its data only when the text
 * changes. Updating the data in place is cheaper than replacing the node through `textContent`:
 * the browser keeps the text's layout object and only re-shapes it.
 */
export function textSetter(node: Element, initial = ''): Setter<string> {
  const text = node.ownerDocument.createTextNode(initial);
  node.textContent = '';
  node.appendChild(text);
  let last = initial;
  return (value) => {
    if (value === last) return;
    last = value;
    text.data = value;
  };
}

/** Writes an attribute only when its value changes. */
export function attrSetter(node: Element, name: string, initial?: string): Setter<string> {
  let last: string | undefined = initial;
  if (initial !== undefined) node.setAttribute(name, initial);
  return (value) => {
    if (value === last) return;
    last = value;
    node.setAttribute(name, value);
  };
}

/** Writes a `data-*` attribute (used as the styling hook for every state) only when it changes. */
export function dataSetter(node: Element, key: string, initial?: string): Setter<string> {
  return attrSetter(node, `data-${key}`, initial);
}

/** Writes one inline style property (or CSS custom property) only when it changes. */
export function styleSetter(node: ElementCSSInlineStyle, property: string, initial?: string): Setter<string> {
  let last: string | undefined = initial;
  if (initial !== undefined) node.style.setProperty(property, initial);
  return (value) => {
    if (value === last) return;
    last = value;
    node.style.setProperty(property, value);
  };
}

export function readStored(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // storage blocked: the preference simply does not persist
  }
}

export function prefersReducedMotion(win: Window): boolean {
  try {
    return typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}
