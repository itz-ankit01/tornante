import { describe, expect, it } from 'vitest';
import { FLORA_TIERS, KIND_POLICY, coverage, lodRanges, lodState, sizeFactor } from '../../src/flora/tiers';
import type { FloraKind } from '../../src/flora/types';

const tree = { kind: 'tree' as FloraKind, height: 14, hasImpostor: true };

describe('flora level ranges', () => {
  it('orders the levels near < middle < far on every tier', () => {
    for (const tier of Object.values(FLORA_TIERS)) {
      for (const kind of Object.keys(KIND_POLICY) as FloraKind[]) {
        for (const hasImpostor of [true, false]) {
          const r = lodRanges({ kind, height: KIND_POLICY[kind].refHeight, hasImpostor }, tier);
          expect(r.nearEnd).toBeGreaterThan(0);
          expect(r.midEnd).toBeGreaterThanOrEqual(r.nearEnd);
          if (r.farEnd > 0) expect(r.farEnd).toBeGreaterThan(r.midEnd);
          expect(r.nearBand).toBeLessThanOrEqual(r.nearEnd);
          expect(r.shadowEnd).toBeLessThanOrEqual(tier.shadow);
        }
      }
    }
  });

  it('holds detail further on higher tiers and for bigger species', () => {
    const order = ['low', 'medium', 'high', 'ultra'] as const;
    for (let i = 1; i < order.length; i++) {
      const a = lodRanges(tree, FLORA_TIERS[order[i - 1]!]), b = lodRanges(tree, FLORA_TIERS[order[i]!]);
      expect(b.nearEnd).toBeGreaterThan(a.nearEnd);
      expect(b.midEnd).toBeGreaterThan(a.midEnd);
    }
    const small = lodRanges({ ...tree, height: 6 }, FLORA_TIERS.high), big = lodRanges({ ...tree, height: 25 }, FLORA_TIERS.high);
    expect(big.nearEnd).toBeGreaterThan(small.nearEnd);
    expect(sizeFactor('tree', 1000)).toBe(1.6);
    expect(sizeFactor('tree', 0.001)).toBe(0.6);
  });

  it('never casts flora shadows on the low tier, and never from plants or grass', () => {
    for (const kind of Object.keys(KIND_POLICY) as FloraKind[]) {
      expect(lodRanges({ kind, height: 1, hasImpostor: false }, FLORA_TIERS.low).shadowEnd).toBe(0);
    }
    for (const kind of ['plant', 'grass', 'shrub', 'rock', 'log'] as FloraKind[]) expect(lodRanges({ kind, height: 0.4, hasImpostor: false }, FLORA_TIERS.ultra).shadowEnd).toBe(0);
    expect(lodRanges(tree, FLORA_TIERS.high).shadowEnd).toBeGreaterThan(0);
  });

  it('species without an impostor keep their middle level to the end and then vanish', () => {
    const r = lodRanges({ kind: 'rock', height: 1.5, hasImpostor: false }, FLORA_TIERS.high);
    expect(r.farEnd).toBe(0);
    expect(lodState(r, 2, r.midEnd * 0.5)).toBe(-2);
    expect(lodState(r, 1, r.midEnd + 1)).toBe(-2);
    expect(coverage(lodState(r, 1, (r.nearEnd + r.midEnd) / 2))).toBe(1);
  });
});

describe('flora level state', () => {
  const r = lodRanges(tree, FLORA_TIERS.high);

  it('draws exactly one level outside the cross-fade bands', () => {
    for (const d of [0, r.nearEnd - r.nearBand - 0.01, r.nearEnd + 0.01, r.midEnd - r.midBand - 0.01, r.midEnd + 0.01, r.farEnd - r.farBand - 0.01]) {
      const cov = ([0, 1, 2] as const).map((l) => coverage(lodState(r, l, d)));
      expect(cov.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
      expect(cov.filter((c) => c === 1).length).toBe(1);
    }
  });

  it('cross-fades with complementary coverage: no holes, no double drawing', () => {
    for (const [end, band] of [[r.nearEnd, r.nearBand], [r.midEnd, r.midBand]] as const) {
      for (let i = 1; i < 20; i++) {
        const d = end - band + (band * i) / 20;
        const cov = ([0, 1, 2] as const).map((l) => coverage(lodState(r, l, d)));
        expect(cov.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
        expect(cov.filter((c) => c > 0).length).toBe(2);
      }
    }
  });

  it('uses the dither convention the shaders share: fade-in is the positive branch', () => {
    const d = r.nearEnd - r.nearBand / 2;
    expect(lodState(r, 0, d)).toBeCloseTo(-0.5, 9); // fading out: draws where noise >= 0.5
    expect(lodState(r, 1, d)).toBeCloseTo(0.5, 9); // fading in: draws where noise < 0.5
  });

  it('fades the impostor out at the far distance', () => {
    expect(lodState(r, 2, r.farEnd + 1)).toBe(-2);
    expect(coverage(lodState(r, 2, r.farEnd - r.farBand / 2))).toBeCloseTo(0.5, 9);
  });

  it('draws plants as meshes close by and as cards further out, grass as cards only', () => {
    const p = lodRanges({ kind: 'plant', height: 0.4, hasImpostor: false }, FLORA_TIERS.high);
    expect(p.scattered).toBe(true);
    expect(p.nearEnd).toBeLessThan(p.midEnd);
    expect(coverage(lodState(p, 0, 1))).toBe(1);
    expect(lodState(p, 1, 1)).toBe(-2);
    const between = (p.nearEnd + p.midEnd - p.midBand) / 2;
    expect(lodState(p, 0, between)).toBe(-2);
    expect(coverage(lodState(p, 1, between))).toBe(1);
    expect(lodState(p, 1, p.midEnd + 0.1)).toBe(-2);
    expect(lodState(p, 2, between)).toBe(-2);
    const g = lodRanges({ kind: 'grass', height: 0.3, hasImpostor: false, cardsOnly: true }, FLORA_TIERS.high);
    expect(coverage(lodState(g, 1, 0.5))).toBe(1);
    expect(lodState(g, 0, 0.5)).toBe(-2);
    expect(lodState(g, 1, g.midEnd + 0.1)).toBe(-2);
  });
});
