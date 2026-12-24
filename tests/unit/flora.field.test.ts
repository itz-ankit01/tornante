import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAR_RULES, FIELD_RULES, fieldGrid, moveGrid } from '../../src/flora/cover-field';
import { FLORA_TIERS } from '../../src/flora/tiers';

const index = JSON.parse(readFileSync('public/assets/flora/index.json', 'utf8')) as { species: { id: string; kind: string; colliderRadius: number }[] };

describe('the ground-cover field', () => {
  it('has a rule for ground cover species only, and every rule names a species in the catalogue', () => {
    const byId = new Map(index.species.map((s) => [s.id, s]));
    for (const [id, rule] of Object.entries(FIELD_RULES)) {
      const s = byId.get(id);
      expect(s, id).toBeDefined();
      expect(['plant', 'grass']).toContain(s!.kind);
      // nothing in the field may be solid: it is grown by the GPU and has no colliders
      expect(s!.colliderRadius).toBe(0);
      expect(rule.spacing).toBeGreaterThanOrEqual(0.5);
      for (const c of [rule.open, rule.broadleaf, rule.conifer, rule.verge]) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThanOrEqual(1); }
      expect(rule.scale[0]).toBeLessThan(rule.scale[1]);
    }
    // grass carries the open ground, ferns the wood floor
    expect(FIELD_RULES['grass-low']!.open).toBeGreaterThan(FIELD_RULES['grass-low']!.conifer);
    expect(FIELD_RULES['fern-a']!.broadleaf).toBeGreaterThan(FIELD_RULES['fern-a']!.open);
  });

  it('keeps its grids within a budget at every tier (instances the vertex stage runs every frame)', () => {
    for (const [name, tier] of Object.entries(FLORA_TIERS)) {
      let slots = 0;
      for (const rule of Object.values(FIELD_RULES)) slots += (Math.ceil((2 * tier.cover) / rule.spacing) + 1) ** 2;
      expect(slots, name).toBeLessThan(name === 'ultra' ? 160_000 : name === 'high' ? 90_000 : 50_000);
    }
  });

  it('carries the slopes on past the field with a small, sparse ring', () => {
    for (const id of Object.keys(FAR_RULES)) expect(FIELD_RULES[id], id).toBeDefined();
    for (const [name, tier] of Object.entries(FLORA_TIERS)) {
      if (tier.coverFar === 0) continue;
      expect(tier.coverFar, name).toBeGreaterThan(tier.cover);
      let slots = 0;
      for (const rule of Object.values(FAR_RULES)) slots += (Math.ceil((2 * tier.coverFar) / rule.spacing) + 1) ** 2;
      expect(slots, name).toBeLessThan(name === 'ultra' ? 50_000 : name === 'high' ? 30_000 : 16_000);
    }
  });

  it('snaps a grid to whole cells round the camera, so a cell is always the same piece of ground', () => {
    const g = fieldGrid(21);
    moveGrid(g, 0.8, 100.3, -40.1);
    const o = g.origin.value as { x: number; y: number; z: number };
    expect(o.x).toBe(Math.floor(100.3 / 0.8) - 10);
    expect(o.y).toBe(Math.floor(-40.1 / 0.8) - 10);
    expect(o.z).toBe(21);
    // the camera stays inside the grid
    expect(o.x * 0.8).toBeLessThan(100.3);
    expect((o.x + 21) * 0.8).toBeGreaterThan(100.3);
    moveGrid(g, 0.8, 100.5, -40.1);
    expect((g.origin.value as { x: number }).x).toBe(Math.floor(100.5 / 0.8) - 10);
  });
});
