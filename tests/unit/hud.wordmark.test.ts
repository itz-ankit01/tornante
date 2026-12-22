import { describe, expect, it } from 'vitest';
import { GAME_TITLE } from '../../src/config/brand';
import { CAP_HEIGHT, DEFAULT_TRACKING, OVERSHOOT, STROKE_WIDTH, glyphFor, layoutWordmark } from '../../src/hud/wordmark';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Points along an SVG elliptical arc (endpoint form → centre form, as in the SVG specification). */
function arcPoints(x1: number, y1: number, rx: number, ry: number, large: number, sweep: number, x2: number, y2: number, samples = 24): { x: number; y: number }[] {
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  // radii too small to span the chord are scaled up, as renderers do
  const lambda = (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const numerator = Math.max(0, rx * rx * ry * ry - rx * rx * dy * dy - ry * ry * dx * dx);
  const k = (large !== sweep ? 1 : -1) * Math.sqrt(numerator / (rx * rx * dy * dy + ry * ry * dx * dx));
  const cxp = (k * rx * dy) / ry, cyp = (-k * ry * dx) / rx;
  const cx = cxp + (x1 + x2) / 2, cy = cyp + (y1 + y2) / 2;
  const start = Math.atan2((dy - cyp) / ry, (dx - cxp) / rx);
  let delta = Math.atan2((-dy - cyp) / ry, (-dx - cxp) / rx) - start;
  if (sweep === 1 && delta < 0) delta += Math.PI * 2;
  if (sweep === 0 && delta > 0) delta -= Math.PI * 2;
  const out: { x: number; y: number }[] = [];
  for (let i = 1; i <= samples; i++) {
    const a = start + (delta * i) / samples;
    out.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return out;
}

/** Points along an SVG path made of M, L, H, V, A and Z commands (absolute), arcs sampled. */
function points(d: string): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  let x = 0, y = 0;
  for (const [, command, rest] of d.matchAll(/([MLHVAZ])([^MLHVAZ]*)/g)) {
    const n = (rest ?? '').trim().split(/[\s,]+/).filter((part) => part !== '').map(Number);
    switch (command) {
      case 'M':
      case 'L':
        for (let i = 0; i + 1 < n.length; i += 2) out.push({ x: (x = n[i]!), y: (y = n[i + 1]!) });
        break;
      case 'H':
        for (const value of n) out.push({ x: (x = value), y });
        break;
      case 'V':
        for (const value of n) out.push({ x, y: (y = value) });
        break;
      case 'A':
        for (let i = 0; i + 6 < n.length; i += 7) {
          out.push(...arcPoints(x, y, n[i]!, n[i + 1]!, n[i + 3]!, n[i + 4]!, n[i + 5]!, n[i + 6]!));
          x = n[i + 5]!;
          y = n[i + 6]!;
        }
        break;
      default:
        break;
    }
  }
  return out;
}

describe('hud/wordmark — the alphabet', () => {
  it('has every capital letter, and treats lower case as the same letter', () => {
    for (const letter of LETTERS) {
      const glyph = glyphFor(letter);
      expect(glyph, letter).toBeDefined();
      expect(glyphFor(letter.toLowerCase())).toBe(glyph);
    }
    expect(glyphFor(' ')?.d).toBe('');
    expect(glyphFor('-')).toBeDefined();
    expect(glyphFor('É')).toBeUndefined();
    expect(glyphFor('7')).toBeUndefined();
  });

  it('draws every letter with plain absolute path commands and finite numbers', () => {
    for (const letter of LETTERS) {
      const d = glyphFor(letter)!.d;
      expect(d, letter).toMatch(/^M/);
      expect(d.replace(/[MLHVAZ\d.\s-]/g, ''), letter).toBe(''); // nothing but those commands and numbers
      expect(d).not.toMatch(/NaN|Infinity/);
    }
  });

  it('keeps every letter inside its box: cap height above the baseline, its own advance width across', () => {
    const half = STROKE_WIDTH / 2;
    for (const letter of LETTERS) {
      const glyph = glyphFor(letter)!;
      const pts = points(glyph.d);
      expect(pts.length, letter).toBeGreaterThanOrEqual(2);
      // (a bowl with the wrong sweep flag would bulge out of the left of its box)
      for (const p of pts) {
        expect(p.x, letter).toBeGreaterThanOrEqual(-0.01);
        expect(p.x, letter).toBeLessThanOrEqual(glyph.width + 0.01);
        expect(p.y, letter).toBeGreaterThanOrEqual(-0.01);
        expect(p.y, letter).toBeLessThanOrEqual(CAP_HEIGHT + OVERSHOOT);
      }
      // every letter reaches (to within a stroke) the cap line and the baseline
      const ys = pts.map((p) => p.y);
      expect(Math.min(...ys), letter).toBeLessThanOrEqual(half * 2);
      expect(Math.max(...ys), letter).toBeGreaterThanOrEqual(CAP_HEIGHT - half * 2);
    }
  });

  it('gives letters sensible proportions', () => {
    const width = (letter: string): number => glyphFor(letter)!.width;
    expect(width('I')).toBeLessThan(10);
    expect(width('W')).toBeGreaterThan(width('M'));
    expect(width('M')).toBeGreaterThan(width('N'));
    expect(width('O')).toBe(CAP_HEIGHT); // a true circle
    expect(width('E')).toBeLessThan(width('H'));
    for (const letter of LETTERS) expect(width(letter), letter).toBeLessThanOrEqual(130);
  });
});

describe('hud/wordmark — setting a word', () => {
  it('sets the game\'s title', () => {
    const layout = layoutWordmark(GAME_TITLE);
    expect(layout).not.toBeNull();
    expect(layout!.glyphs).toHaveLength(Array.from(GAME_TITLE).length);
    expect(layout!.glyphs.map((glyph) => glyph.char).join('')).toBe(GAME_TITLE);
  });

  it('places glyphs left to right without overlap, starting at zero', () => {
    const layout = layoutWordmark('TORNANTE')!;
    expect(layout.glyphs[0]!.x).toBe(0);
    for (let i = 1; i < layout.glyphs.length; i++) {
      const previous = layout.glyphs[i - 1]!;
      expect(layout.glyphs[i]!.x).toBeGreaterThan(previous.x + previous.width);
    }
    const last = layout.glyphs[layout.glyphs.length - 1]!;
    expect(layout.width).toBe(last.x + last.width);
  });

  it('tucks round and diagonal letters in: optical spacing, not equal boxes', () => {
    const gap = (pair: string): number => {
      const layout = layoutWordmark(pair)!;
      return layout.glyphs[1]!.x - (layout.glyphs[0]!.x + layout.glyphs[0]!.width);
    };
    expect(gap('HH')).toBe(DEFAULT_TRACKING); // two straight stems: the full gap
    expect(gap('OO')).toBeLessThan(gap('HH'));
    expect(gap('AV')).toBeLessThan(gap('OO'));
    expect(gap('TA')).toBeLessThan(gap('HH'));
    expect(gap('AV')).toBeGreaterThan(0);
  });

  it('follows the tracking, and never lets letters touch', () => {
    const wide = layoutWordmark('AVA', 80)!;
    const tight = layoutWordmark('AVA', 0)!;
    expect(wide.width).toBeGreaterThan(tight.width);
    for (let i = 1; i < tight.glyphs.length; i++) {
      expect(tight.glyphs[i]!.x - (tight.glyphs[i - 1]!.x + tight.glyphs[i - 1]!.width)).toBeGreaterThanOrEqual(8);
    }
  });

  it('handles spaces, case and surrounding blanks', () => {
    const layout = layoutWordmark('  gran turismo ')!;
    expect(layout.glyphs.map((glyph) => glyph.char).join('')).toBe('gran turismo');
    expect(layout.glyphs.filter((glyph) => glyph.d === '')).toHaveLength(1);
    expect(layout.glyphs[0]!.d).toBe(glyphFor('G')!.d);
  });

  it('declines a title it cannot draw, so the caller can fall back to text', () => {
    expect(layoutWordmark('')).toBeNull();
    expect(layoutWordmark('   ')).toBeNull();
    expect(layoutWordmark('Route 66')).toBeNull();
    expect(layoutWordmark('Château')).toBeNull();
  });
});
