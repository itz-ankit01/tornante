/**
 * Packs the lake's boats (scripts/route/prep_boats.py) for the game:
 *
 *   node scripts/route/pack-boats.mjs [work/route/boats/prep]
 *
 *   public/assets/route/boats.glb                      the sloop and the rowing boat (meshopt)
 *   public/assets/route/boats/boats_diff_{512,1k}.webp their shared colour atlas (manifest id
 *                                                      `route/boats/diff`)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRaw, writeGlb } from './meshopt-glb.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const IN = resolve(ROOT, process.argv[2] ?? 'work/route/boats/prep');
const OUT_GLB = resolve(ROOT, 'public/assets/route/boats.glb');
const OUT_TEX = resolve(ROOT, 'public/assets/route/boats');

const result = writeGlb(OUT_GLB, ['sloop', 'rowboat'].map((n) => readRaw(IN, n)), { generator: 'strada scripts/route/pack-boats.mjs' });
console.log(`[pack] ${OUT_GLB}: ${result.bytes} bytes; ${result.meshes.map((m) => `${m.name} ${m.triangles} triangles / ${m.vertices} vertices`).join(', ')}`);

// the atlas, through Python/PIL in isolated mode (the user's site-packages added back by name)
mkdirSync(OUT_TEX, { recursive: true });
const site = execFileSync('python3', ['-c', 'import site; print(site.getusersitepackages())'], { cwd: '/' }).toString().trim();
const py = `
import sys
sys.path.append(${JSON.stringify(site)})
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert('RGB')
im.save(out + '/boats_diff_1k.webp', 'WEBP', quality=88, method=6)
im.resize((im.width // 2, im.height // 2), Image.LANCZOS).save(out + '/boats_diff_512.webp', 'WEBP', quality=88, method=6)
`;
execFileSync('python3', ['-I', '-c', py, resolve(IN, 'atlas.png'), OUT_TEX], { stdio: 'inherit' });
for (const s of ['512', '1k']) console.log(`[pack] boats_diff_${s}.webp: ${statSync(resolve(OUT_TEX, `boats_diff_${s}.webp`)).size} bytes`);
