import { describe, expect, it } from 'vitest';
import manifestJson from '../../public/assets/manifest.json';
import { firstLoadTotal, isAssetManifest, manifestFirstLoadBytes, manifestStreamedBytes, resolveAssetUrl, type AssetManifest } from '../../src/world/asset-manifest';

const MB = 1024 * 1024;
const manifest = manifestJson as unknown as AssetManifest;

describe('asset manifest (public/assets/manifest.json)', () => {
  it('is a valid manifest', () => {
    expect(isAssetManifest(manifestJson)).toBe(true);
    expect(isAssetManifest({ version: 2 })).toBe(false);
    expect(isAssetManifest(null)).toBe(false);
  });

  it('keeps the first load within the 25 MB budget (R3), JS and WASM estimates included', () => {
    const total = firstLoadTotal(manifest);
    console.info(`[assets] first load ${(manifestFirstLoadBytes(manifest) / MB).toFixed(2)} MB + external ${(Object.values(manifest.budget.external).reduce((a, b) => a + b, 0) / MB).toFixed(2)} MB = ${(total / MB).toFixed(2)} MB; streamed ${(manifestStreamedBytes(manifest) / MB).toFixed(2)} MB`);
    expect(manifest.budget.firstLoadMaxBytes).toBe(25 * MB);
    expect(total).toBeLessThanOrEqual(manifest.budget.firstLoadMaxBytes);
    expect(manifestFirstLoadBytes(manifest)).toBe(manifest.firstLoadBytes);
  });

  it('streams 2k variants for every first-load texture except the leaf atlas sources', () => {
    for (const [id, e] of Object.entries(manifest.textures)) {
      expect(e.large, id).toBeDefined();
      expect(e.large!.bytes).toBeGreaterThan(0);
      if (e.small.width && e.large!.width && !id.includes('/alpha')) expect(e.large!.width).toBeGreaterThan(e.small.width);
    }
    expect(manifest.hdr['autumn_forest_04']?.large?.bytes).toBeGreaterThan(manifest.hdr['autumn_forest_04']!.small.bytes);
  });

  it('lists every asset the world loads', () => {
    for (const id of ['clean_asphalt/diff', 'clean_asphalt/nr', 'dry_decay_leaves/diff', 'dry_decay_leaves/nao', 'leaves_forest_ground/diff', 'leafy_grass/nao', 'ScatteredLeaves008/diff', 'Bark005/nao', 'LeafSet007/color', 'LeafSet007/opacity', 'fern_02/alpha', 'grass_medium_01/alpha']) {
      expect(manifest.textures[id], id).toBeDefined();
    }
    for (const id of ['fern_02', 'grass_medium_01', 'dry_branches_medium_01', 'tree_stump_01', 'dead_tree_trunk_02', 'strada-car']) expect(manifest.gltf[id], id).toBeDefined();
    // streamed glTF upgrades swap textures by image name
    expect(Object.keys(manifest.gltf['fern_02']!.large!.images!).length).toBeGreaterThan(0);
  });

  it('serves no indexed PNGs (WebKit 326048) — only greyscale opacity/alpha maps', () => {
    const pngs = Object.values(manifest.textures).flatMap((e) => [e.small.url, e.large?.url]).filter((u): u is string => !!u && u.endsWith('.png'));
    for (const u of pngs) expect(u).toMatch(/(opacity|alpha)_/);
  });
});

describe('resolveAssetUrl', () => {
  it('resolves relative urls against the manifest and keeps absolute ones', () => {
    expect(resolveAssetUrl('/assets/manifest.json', 'textures/a.webp')).toBe('/assets/textures/a.webp');
    expect(resolveAssetUrl('https://cdn.example/x/manifest.json', 'h.hdr')).toBe('https://cdn.example/x/h.hdr');
    expect(resolveAssetUrl('/assets/manifest.json', '/other/b.jpg')).toBe('/other/b.jpg');
    expect(resolveAssetUrl('/assets/manifest.json', 'https://a/b')).toBe('https://a/b');
  });
});
