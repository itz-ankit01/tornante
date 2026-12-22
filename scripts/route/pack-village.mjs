/**
 * Packs the prepared far-shore village (scripts/route/prep_village.py) for the game:
 *
 *   node scripts/route/pack-village.mjs [work/route/village/prep]
 *
 *   public/assets/route/village.glb        both levels of detail, meshopt-compressed, normals and
 *                                          texture coordinates quantised (no material: the game
 *                                          gives it its own, with the atlas below)
 *   public/assets/route/village/village_diff_{1k,2k}.webp   the toned colour atlas (via Python/PIL)
 *   src/route/village-data.json            what the landform and the lights need: the ground the
 *                                          terrain follows under and round the village, the
 *                                          windows lit at dusk, the footprint
 *
 * Prints the bytes of each file, for the manifest.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRaw, writeGlb } from './meshopt-glb.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const IN = resolve(ROOT, process.argv[2] ?? 'work/route/village/prep');
const OUT_GLB = resolve(ROOT, 'public/assets/route/village.glb');
const OUT_TEX = resolve(ROOT, 'public/assets/route/village');
const OUT_DATA = resolve(ROOT, 'src/route/village-data.json');

// the preparation writes glTF-style (top-down) texture coordinates; the game's texture loader puts
// v = 0 at the image's bottom row (bitmaps pre-flipped, flipY false), as Blender does: flipped back
const lods = ['village-lod0', 'village-lod1'].map((n) => readRaw(IN, n));
const packed = writeGlb(OUT_GLB, lods, { flipV: true, generator: 'strada scripts/route/pack-village.mjs' });
console.log(`[pack] ${OUT_GLB}: ${packed.bytes} bytes; ${packed.meshes.map((m) => `${m.name} ${m.triangles} triangles / ${m.vertices} vertices`).join(', ')}`);

// ---- the atlas, through Python/PIL (isolated mode: no code is read from the working folders;
// the user's own site-packages, where Pillow and numpy live, is added back by name).
// The scan's maps fill the space between their texture islands with a blur that is mostly the
// sea's blue: at a distance the smaller mip levels mix it into the houses and the village turns
// blue-grey. So every texel no triangle uses is filled again from the used ones (push-pull), and
// only then is it shrunk and saved.
mkdirSync(OUT_TEX, { recursive: true });
const site = execFileSync('python3', ['-c', 'import site; print(site.getusersitepackages())'], { cwd: '/' }).toString().trim();
const uvFiles = lods.map((l) => {
  const f = resolve(IN, `${l.name}.uvtris.bin`);
  // triangle corners' texture coordinates, top-down (glTF style, as the .bin holds them)
  const lod = l;
  const tri = new Float32Array(lod.index.length * 2);
  for (let i = 0; i < lod.index.length; i++) { tri[i * 2] = lod.uv[lod.index[i] * 2]; tri[i * 2 + 1] = lod.uv[lod.index[i] * 2 + 1]; }
  writeFileSync(f, Buffer.from(tri.buffer));
  return f;
});
const py = `
import sys
sys.path.append(${JSON.stringify(site)})
import numpy as np
from PIL import Image, ImageDraw
src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert('RGB')
W, H = im.size
mask = Image.new('L', (W, H), 0)
d = ImageDraw.Draw(mask)
for f in sys.argv[3:]:
    t = np.fromfile(f, dtype='<f4').reshape(-1, 3, 2)
    for tri in t:
        d.polygon([(float(u) * W, float(v) * H) for u, v in tri], fill=255, outline=255)
m = np.asarray(mask, dtype=np.float32) / 255
# grow the used area by two texels so filtering at an island's edge reads its own colour
for _ in range(2):
    g = m.copy()
    g[1:] = np.maximum(g[1:], m[:-1]); g[:-1] = np.maximum(g[:-1], m[1:])
    g[:, 1:] = np.maximum(g[:, 1:], m[:, :-1]); g[:, :-1] = np.maximum(g[:, :-1], m[:, 1:])
    m = g
c = np.asarray(im, dtype=np.float32) / 255
lin = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
levels = [(lin * m[..., None], m)]
while levels[-1][1].shape[0] > 1:
    a, w = levels[-1]
    a2 = a.reshape(a.shape[0] // 2, 2, a.shape[1] // 2, 2, 3).sum(axis=(1, 3))
    w2 = w.reshape(w.shape[0] // 2, 2, w.shape[1] // 2, 2).sum(axis=(1, 3))
    levels.append((a2, w2))
col = levels[-1][0] / np.maximum(levels[-1][1], 1e-6)[..., None]
for a, w in reversed(levels[:-1]):
    up = np.repeat(np.repeat(col, 2, axis=0), 2, axis=1)
    own = a / np.maximum(w, 1e-6)[..., None]
    k = np.clip(w, 0, 1)[..., None]
    col = own * k + up * (1 - k)
srgb = np.where(col <= 0.0031308, col * 12.92, 1.055 * np.power(np.clip(col, 0, 1), 1 / 2.4) - 0.055)
out_im = Image.fromarray(np.clip(srgb * 255 + 0.5, 0, 255).astype(np.uint8))
print('used texels', round(float((np.asarray(mask) > 0).mean()), 3))
out_im.save(out + '/village_diff_2k.webp', 'WEBP', quality=86, method=6)
out_im.resize((1024, 1024), Image.LANCZOS).save(out + '/village_diff_1k.webp', 'WEBP', quality=86, method=6)
`;
execFileSync('python3', ['-I', '-c', py, resolve(IN, 'atlas.png'), OUT_TEX, ...uvFiles], { stdio: 'inherit' });
for (const s of ['1k', '2k']) console.log(`[pack] village_diff_${s}.webp: ${statSync(resolve(OUT_TEX, `village_diff_${s}.webp`)).size} bytes`);

// ---- the data the landform and the lights read
const v = JSON.parse(readFileSync(resolve(IN, 'village.json'), 'utf8'));
const data = {
  note: 'Generated by scripts/route/pack-village.mjs from scripts/route/prep_village.py. Village frame: metres, three.js axes, y above the scan\'s sea; the ground grid runs along x and along -z (its rows).',
  scale: v.scale,
  triangles: lods.map((l) => l.T),
  ground: v.ground,
  lamps: v.lamps,
  footprint: v.footprint,
};
writeFileSync(OUT_DATA, JSON.stringify(data) + '\n');
console.log(`[pack] ${OUT_DATA}: ${statSync(OUT_DATA).size} bytes, ${v.lamps.length} window lights`);
