/**
 * The game's own lettering: a monoline alphabet of wide geometric capitals, drawn as stroked
 * centre lines. The title is set in it so that the wordmark is the same artwork on every machine —
 * a typeset system font is a different face on macOS, Windows and Linux.
 *
 * Original letterforms, built from straight lines and circular arcs on a 100-unit cap height:
 * round letters share one circle, bowls are true half circles, and every stroke ends square.
 * Pure data and layout (no DOM), unit-tested in Node.
 */

export interface Glyph {
  /** advance box width, in units of a 100-unit cap height */
  readonly width: number;
  /** stroke centre lines as SVG path data in the glyph's own box (baseline at y = 100) */
  readonly d: string;
  /** optical side bearings: a negative value tucks the neighbour in (round and diagonal sides) */
  readonly left: number;
  readonly right: number;
}

export const CAP_HEIGHT = 100;
/** stroke width the letterforms were drawn for, in the same units */
export const STROKE_WIDTH = 5;
/** the lettering overshoots the cap height and the baseline a little (round letters, the Q's tail) */
export const OVERSHOOT = 6;

const g = (width: number, d: string, left = 0, right = 0): Glyph => Object.freeze({ width, d, left, right });

/** One shared circle for O, C, G and Q; bowls of B, P and R are half circles on the stem. */
const ROUND = 'M50 1.5A48.5 48.5 0 1 0 50 98.5A48.5 48.5 0 1 0 50 1.5Z';

const GLYPHS: Readonly<Record<string, Glyph>> = Object.freeze({
  A: g(90, 'M2 100L45 1.5L88 100M16.2 68H73.8', -9, -9),
  B: g(66, 'M36 47.5A22.5 22.5 0 0 0 36 2.5H2.5V97.5H38.5A25 25 0 0 0 38.5 47.5H2.5', 0, -3),
  C: g(88, 'M86.04 17.55A48.5 48.5 0 1 0 86.04 82.45', -4, -7),
  D: g(79, 'M2.5 2.5H36A40 47.5 0 0 1 36 97.5H2.5Z', 0, -4),
  E: g(60, 'M60 2.5H2.5V97.5H60M2.5 50H52', 0, -4),
  F: g(58, 'M58 2.5H2.5V100M2.5 50H50', 0, -7),
  G: g(100, 'M86.04 17.55A48.5 48.5 0 1 0 98.5 50H56', -4, -2),
  H: g(78, 'M2.5 0V100M75.5 0V100M2.5 50H75.5'),
  I: g(5, 'M2.5 0V100', 3, 3),
  J: g(50, 'M47.5 0V75A22.5 22.5 0 0 1 2.5 75', -5, 0),
  K: g(72, 'M2.5 0V100M70 0L2.5 58M24.4 39.2L72 100', 0, -8),
  L: g(54, 'M2.5 0V97.5H54', 0, -9),
  M: g(106, 'M2.5 100V2L53 80L103.5 2V100'),
  N: g(82, 'M2.5 100V1L79.5 99V0'),
  O: g(100, ROUND, -4, -4),
  P: g(64, 'M2.5 100V2.5H35A25.5 25.5 0 0 1 35 53.5H2.5', 0, -6),
  Q: g(100, `${ROUND}M62 66L92 103`, -4, -4),
  R: g(68, 'M2.5 100V2.5H35A24.5 24.5 0 0 1 35 51.5H2.5M33 51.5L66 100', 0, -5),
  S: g(55, 'M45.23 11.15A22.5 22.5 0 1 0 27.5 47.5A25 25 0 1 1 7.8 87.89', -3, -3),
  T: g(76, 'M0 2.5H76M38 2.5V100', -7, -7),
  U: g(76, 'M2.5 0V62A35.5 35.5 0 0 0 73.5 62V0'),
  V: g(88, 'M2 0L44 98.5L86 0', -9, -9),
  W: g(130, 'M2 0L34 98.5L65 4L96 98.5L128 0', -9, -9),
  X: g(78, 'M3 0L75 100M75 0L3 100', -6, -6),
  Y: g(82, 'M2 0L41 54L80 0M41 54V100', -9, -9),
  Z: g(72, 'M3 2.5H69L3 97.5H70', -3, -3),
  '-': g(40, 'M4 54H36', -2, -2),
  ' ': g(34, ''),
});

/** The glyph for a character (letters are case-insensitive), or undefined when the alphabet has none. */
export function glyphFor(char: string): Glyph | undefined {
  return GLYPHS[char.toUpperCase()];
}

export interface PlacedGlyph {
  readonly char: string;
  /** x of the glyph box's left edge in the word */
  readonly x: number;
  readonly width: number;
  readonly d: string;
}

export interface WordmarkLayout {
  /** total width of the word, in cap-height units */
  readonly width: number;
  readonly glyphs: readonly PlacedGlyph[];
}

/** default space between glyph boxes: wide-set, as the title is */
export const DEFAULT_TRACKING = 46;

/**
 * Sets a word in the alphabet: glyph boxes left to right, `tracking` units apart, adjusted by the
 * optical side bearings of each pair. Returns null when the text is empty or uses a character the
 * alphabet does not have — the caller then falls back to ordinary text.
 */
export function layoutWordmark(text: string, tracking = DEFAULT_TRACKING): WordmarkLayout | null {
  const chars = Array.from(text.trim());
  if (chars.length === 0) return null;
  const glyphs: PlacedGlyph[] = [];
  let x = 0;
  let previous: Glyph | null = null;
  for (const char of chars) {
    const glyph = glyphFor(char);
    if (glyph === undefined) return null;
    if (previous !== null) x += Math.max(8, tracking + previous.right + glyph.left);
    glyphs.push({ char, x, width: glyph.width, d: glyph.d });
    x += glyph.width;
    previous = glyph;
  }
  return { width: x, glyphs };
}
