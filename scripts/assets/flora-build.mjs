#!/usr/bin/env node
/**
 * Prepares the flora library from the downloaded sources (run flora-fetch.mjs first).
 *
 *   node scripts/assets/flora-build.mjs [--only id,id] [--force | --remesh | --retex] [--skip-blender] [--no-manifest]
 *
 * 1. Blender (scripts/flora/prepare.py), one job per source file: near and middle levels as a
 *    quantised GLB, impostor passes, a JSON record. Results are cached in work/flora/prep by a
 *    hash of the species entry; --force rebuilds.
 * 2. Textures: colour (+ alpha for foliage, + baked ambient occlusion for wood and rock) as WebP,
 *    normal + roughness as 4:4:4 JPEG, each in a first-load and a streamed size.
 * 3. Impostor atlases: colour dilated under the cut-out, normal + depth packed, two sizes.
 * 4. public/assets/flora/index.json, and this lane's entries in public/assets/manifest.json and
 *    public/assets/LICENSES.md.
 *
 * Needs ffmpeg and cwebp on PATH (as scripts/assets/fetch-assets.mjs does).
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLENDER, OBJAVERSE, POLYHAVEN } from './flora-sources.mjs';
import { SPECIES } from './flora-species.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RAW = resolve(ROOT, 'work/flora/raw');
const PREP = resolve(ROOT, 'work/flora/prep');
const ASSETS = resolve(ROOT, 'public/assets');
const OUT = resolve(ASSETS, 'flora');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const only = val('--only', null)?.split(',') ?? null;
const FORCE = args.includes('--force');
/** rebuild served textures and atlases without re-running Blender */
const RETEX = FORCE || args.includes('--retex');
/** re-run Blender (meshes and impostor bakes) but keep the served textures */
const REMESH = FORCE || args.includes('--remesh');
const SKIP_BLENDER = args.includes('--skip-blender');
const NO_MANIFEST = args.includes('--no-manifest');
const log = (...m) => console.log('[flora]', ...m);
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30, ...opts });
const hashOf = (o) => createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 12);
mkdirSync(PREP, { recursive: true });

// ----------------------------------------------------------------------------------------- 1. Blender

function sourceFile(src) {
  const [type, key] = src.split(':');
  if (type === 'ph') {
    const dir = resolve(RAW, 'ph', key);
    const blend = readdirSync(dir).find((f) => f.endsWith('.blend'));
    if (!blend) throw new Error(`no .blend for ${key}`);
    return resolve(dir, blend);
  }
  return resolve(RAW, 'objaverse', key, `${key}.glb`);
}

const wanted = SPECIES.filter((s) => !only || only.includes(s.id));
const recordPath = (id) => resolve(PREP, `${id}.json`);
const readRecord = (id) => (existsSync(recordPath(id)) ? JSON.parse(readFileSync(recordPath(id), 'utf8')) : null);

if (!SKIP_BLENDER) {
  const bySource = new Map();
  for (const sp of wanted) {
    // tags and shading notes do not change what Blender produces
    const { look: _look, tags: _tags, ...geometrySpec } = sp;
    const h = hashOf(geometrySpec);
    const rec = readRecord(sp.id);
    if (!REMESH && rec && rec.specHash === h && existsSync(resolve(PREP, rec.glb))) continue;
    const list = bySource.get(sp.src) ?? [];
    list.push({ ...sp, specHash: h });
    bySource.set(sp.src, list);
  }
  let n = 0;
  for (const [src, species] of bySource) {
    n++;
    const job = { name: src.replace(/[^a-z0-9_-]/gi, '_'), source: sourceFile(src), out: PREP, species };
    const jobFile = resolve(PREP, `_job_${job.name}.in.json`);
    writeFileSync(jobFile, JSON.stringify(job, null, 1));
    log(`blender ${n}/${bySource.size}: ${src} → ${species.map((s) => s.id).join(', ')}`);
    const r = spawnSync(resolve(ROOT, BLENDER), ['-b', '--factory-startup', '--disable-autoexec', '-P', resolve(ROOT, 'scripts/flora/prepare.py'), '--', jobFile], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const lines = (r.stdout ?? '').split('\n').filter((l) => l.startsWith('[prep]'));
    for (const l of lines) console.log('   ', l);
    if (r.status !== 0 || !lines.some((l) => l.includes('done'))) console.error('    blender failed for', src, (r.stderr ?? '').split('\n').slice(-12).join('\n'));
    // stamp the hash so unchanged species are skipped next time
    for (const sp of species) {
      const rec = readRecord(sp.id);
      if (rec) writeFileSync(recordPath(sp.id), JSON.stringify({ ...rec, specHash: sp.specHash }, null, 1));
    }
  }
}

// ----------------------------------------------------------------------------------------- image helpers

function probe(file) {
  const out = sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = out.split(',').map(Number);
  return { w, h };
}
/** True when `out` is missing, older than any of its sources, or a rebuild was asked for. */
function stale(out, ...sources) {
  if (RETEX || !existsSync(out)) return true;
  const t = statSync(out).mtimeMs;
  return sources.some((f) => f && existsSync(f) && statSync(f).mtimeMs > t);
}
/** Decodes an image to raw pixels at w×h. fmt: 'rgba' | 'rgb24' | 'gray'. */
function decode(file, w, h, fmt) {
  return sh('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${w}:${h}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', fmt, '-']);
}
function writeWebp(rgba, w, h, file, { alpha, q = 86 }) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp.png';
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', alpha ? 'rgba' : 'rgb24', '-s', `${w}x${h}`, '-i', '-', tmp], { input: rgba, stdio: ['pipe', 'pipe', 'pipe'] });
  sh('cwebp', ['-quiet', '-q', String(q), '-m', '4', '-sharp_yuv', '-mt', ...(alpha ? ['-alpha_q', '92', '-exact'] : []), tmp, '-o', file]);
  rmSync(tmp);
}
function writeJpeg444(rgb, w, h, file, q = 5) {
  mkdirSync(dirname(file), { recursive: true });
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', '-', '-pix_fmt', 'yuvj444p', '-q:v', String(q), file], { input: rgb, stdio: ['pipe', 'pipe', 'pipe'] });
}

/**
 * Fills the colour of transparent texels from their opaque neighbourhood (push–pull), so
 * filtering and mip-mapping never pull a dark or wrong fringe into the cut-out's edge.
 */
function dilate(rgba, w, h, threshold = 8) {
  const levels = [{ w, h, c: new Float32Array(w * h * 3), a: new Uint8Array(w * h) }];
  const l0 = levels[0];
  for (let i = 0; i < w * h; i++) {
    const on = rgba[i * 4 + 3] > threshold;
    l0.a[i] = on ? 1 : 0;
    if (on) { l0.c[i * 3] = rgba[i * 4]; l0.c[i * 3 + 1] = rgba[i * 4 + 1]; l0.c[i * 3 + 2] = rgba[i * 4 + 2]; }
  }
  while (levels.at(-1).w > 1 || levels.at(-1).h > 1) {
    const p = levels.at(-1);
    const nw = Math.max(1, p.w >> 1), nh = Math.max(1, p.h >> 1);
    const n = { w: nw, h: nh, c: new Float32Array(nw * nh * 3), a: new Uint8Array(nw * nh) };
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, k = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const sx = Math.min(p.w - 1, x * 2 + dx), sy = Math.min(p.h - 1, y * 2 + dy), si = sy * p.w + sx;
        if (p.a[si]) { r += p.c[si * 3]; g += p.c[si * 3 + 1]; b += p.c[si * 3 + 2]; k++; }
      }
      const i = y * nw + x;
      if (k) { n.c[i * 3] = r / k; n.c[i * 3 + 1] = g / k; n.c[i * 3 + 2] = b / k; n.a[i] = 1; }
    }
    levels.push(n);
  }
  for (let li = levels.length - 2; li >= 0; li--) {
    const c = levels[li], p = levels[li + 1];
    for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
      const i = y * c.w + x;
      if (c.a[i]) continue;
      const pi = Math.min(p.h - 1, y >> 1) * p.w + Math.min(p.w - 1, x >> 1);
      c.c[i * 3] = p.c[pi * 3]; c.c[i * 3 + 1] = p.c[pi * 3 + 1]; c.c[i * 3 + 2] = p.c[pi * 3 + 2];
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (rgba[i * 4 + 3] > threshold) continue;
    rgba[i * 4] = l0.c[i * 3]; rgba[i * 4 + 1] = l0.c[i * 3 + 1]; rgba[i * 4 + 2] = l0.c[i * 3 + 2];
  }
  return rgba;
}

// ----------------------------------------------------------------------------------------- 2. textures

const phTex = Object.fromEntries(POLYHAVEN.map((p) => [p.asset, p.tex]));
const ovInfo = Object.fromEntries(OBJAVERSE.map((m) => [m.key, m]));

/** The best source file for an image the Blender record names: the fetched map at the wanted size if there is one. */
function resolveImage(ref, src) {
  if (!ref?.file) return null;
  const [type, key] = src.split(':');
  if (type !== 'ph') return existsSync(ref.file) ? ref.file : null;
  const stem = basename(ref.file).replace(/_\dk\.[a-z]+$/i, '');
  const maps = resolve(RAW, 'ph', key, 'maps');
  if (existsSync(maps)) {
    const hit = readdirSync(maps).find((f) => f.replace(/_\dk\.[a-z]+$/i, '') === stem);
    if (hit) return resolve(maps, hit);
  }
  return /\.(png|jpe?g)$/i.test(ref.file) && existsSync(ref.file) ? ref.file : null;
}
/** Ambient-occlusion map that goes with a Poly Haven colour map, if it was fetched. */
function aoFor(colorFile) {
  const m = basename(colorFile).match(/^(.*)_(diff|diffuse)_(\dk)\.[a-z]+$/i);
  if (!m) return null;
  for (const name of [`${m[1]}_ao_${m[3]}.jpg`, `${m[1]}_arm_${m[3]}.jpg`]) {
    const f = resolve(dirname(colorFile), name);
    if (existsSync(f)) return f;
  }
  return null;
}

const texCache = new Map();
const manifestTextures = {};
const manifestGltf = {};
const variant = (file, w, h) => ({ url: file.slice(ASSETS.length + 1), bytes: statSync(file).size, width: w, height: h });

function sizesFor(srcW, kind, cutout) {
  const cap = kind === 'tree' ? (cutout ? 2048 : 1024) : kind === 'cliff' ? 2048 : 1024;
  const pow = 2 ** Math.round(Math.log2(srcW));
  const large = Math.max(256, Math.min(cap, pow));
  // rock faces are big on screen but few: 512 px first, the full map streamed
  return { large, small: kind === 'cliff' ? Math.min(512, large / 2) : large / 2 };
}

/** A material with no colour image: a small flat texture of its base colour. */
function solidColorTexture(rec, slot) {
  const [, key] = rec.src.split(':');
  const texKey = `${key}-flat_${slot.source}`.replace(/[^A-Za-z0-9_-]/g, '_').toLowerCase();
  if (texCache.has(texKey)) return texCache.get(texKey);
  const toSrgb = (c) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
  const [r, g, b] = (slot.baseColor ?? [0.2, 0.15, 0.1]).map(toSrgb);
  // two sizes like every other texture, so the shared loader's streaming finds a large variant
  const files = [4, 8].map((n) => {
    const rgb = Buffer.alloc(n * n * 3);
    for (let i = 0; i < n * n; i++) { rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b; }
    const file = resolve(OUT, 'tex', `${texKey}_c_${n}.webp`);
    writeWebp(rgb, n, n, file, { alpha: false, q: 95 });
    return file;
  });
  const out = { color: { id: `flora/tex/${texKey}/c`, small: files[0].slice(ASSETS.length + 1), large: files[1].slice(ASSETS.length + 1) }, nr: null };
  manifestTextures[out.color.id] = { colorSpace: 'srgb', firstLoad: true, owner: 'flora', small: variant(files[0], 4, 4), large: variant(files[1], 8, 8) };
  texCache.set(texKey, out);
  return out;
}

function buildSlotTextures(rec, slot) {
  const src = rec.src;
  const colorFile = resolveImage(slot.images.color, src);
  if (!colorFile) return slot.cutout ? null : solidColorTexture(rec, slot);
  const alphaFile = resolveImage(slot.images.alpha, src);
  const normalFile = slot.cutout ? null : resolveImage(slot.images.normal, src);
  const roughFile = slot.cutout ? null : resolveImage(slot.images.rough, src);
  const [type, key] = src.split(':');
  const texKey = `${key}-${basename(colorFile).replace(/\.[a-z]+$/i, '').replace(/_(diff|diffuse)?_?\dk$/i, '').replace(new RegExp(`^${rec.id}\\.src\\.`), '').replace(new RegExp(`^${key}_?`), '') || 'main'}`.replace(/[^A-Za-z0-9_-]/g, '_').toLowerCase();
  const cacheKey = `${texKey}|${slot.cutout}`;
  if (texCache.has(cacheKey)) return texCache.get(cacheKey);
  const srcSize = probe(colorFile);
  const { large, small } = sizesFor(srcSize.w, rec.kind, slot.cutout);
  const aspect = srcSize.h / srcSize.w;
  const out = { color: { id: `flora/tex/${texKey}/c` }, nr: null };
  const colorVariants = {};
  const aoFile = !slot.cutout && type === 'ph' ? aoFor(colorFile) : null;
  for (const [name, w] of [['small', small], ['large', large]]) {
    if (name === 'large' && large === small) continue;
    const h = Math.max(4, Math.round(w * aspect));
    const file = resolve(OUT, 'tex', `${texKey}_c_${w}.webp`);
    if (stale(file, colorFile, alphaFile, aoFile)) {
      if (slot.cutout) {
        const rgba = Buffer.from(decode(colorFile, w, h, 'rgba'));
        if (alphaFile) {
          const a = decode(alphaFile, w, h, 'gray');
          for (let i = 0; i < w * h; i++) rgba[i * 4 + 3] = a[i];
        }
        dilate(rgba, w, h, 24);
        writeWebp(rgba, w, h, file, { alpha: true, q: 84 });
      } else {
        const rgb = Buffer.from(decode(colorFile, w, h, 'rgb24'));
        if (aoFile) {
          const ao = decode(aoFile, w, h, 'rgb24'); // AO map (grey) or ARM (AO in red)
          for (let i = 0; i < w * h; i++) {
            const k = 0.45 + 0.55 * (ao[i * 3] / 255);
            rgb[i * 3] *= k; rgb[i * 3 + 1] *= k; rgb[i * 3 + 2] *= k;
          }
        }
        writeWebp(rgb, w, h, file, { alpha: false, q: 84 });
      }
    }
    colorVariants[name] = variant(file, w, h);
  }
  out.color.small = colorVariants.small.url;
  if (colorVariants.large) out.color.large = colorVariants.large.url;
  manifestTextures[out.color.id] = { colorSpace: 'srgb', firstLoad: true, owner: 'flora', ...colorVariants };

  if (normalFile || roughFile) {
    out.nr = { id: `flora/tex/${texKey}/nr` };
    const nrVariants = {};
    for (const [name, w] of [['small', small], ['large', large]]) {
      if (name === 'large' && large === small) continue;
      const h = Math.max(4, Math.round(w * aspect));
      const file = resolve(OUT, 'tex', `${texKey}_nr_${w}.jpg`);
      if (stale(file, normalFile, roughFile)) {
        const n = normalFile ? decode(normalFile, w, h, 'rgb24') : null;
        // glTF packs roughness in green; grey roughness maps have it in every channel
        const r = roughFile ? decode(roughFile, w, h, 'rgb24') : null;
        const rgb = Buffer.alloc(w * h * 3);
        const constRough = Math.round(Math.min(1, Math.max(0, slot.roughness ?? 0.8)) * 255);
        for (let i = 0; i < w * h; i++) {
          rgb[i * 3] = n ? n[i * 3] : 128;
          rgb[i * 3 + 1] = n ? n[i * 3 + 1] : 128;
          rgb[i * 3 + 2] = r ? r[i * 3 + 1] : constRough;
        }
        writeJpeg444(rgb, w, h, file);
      }
      nrVariants[name] = variant(file, w, h);
    }
    out.nr.small = nrVariants.small.url;
    if (nrVariants.large) out.nr.large = nrVariants.large.url;
    manifestTextures[out.nr.id] = { colorSpace: 'linear', firstLoad: false, owner: 'flora', ...nrVariants };
  }
  texCache.set(cacheKey, out);
  return out;
}

// ----------------------------------------------------------------------------------------- 3. impostors

function buildImpostor(rec) {
  const imp = rec.impostor;
  if (!imp?.files) return null;
  const big = imp.size;
  const out = { color: { id: `flora/imp/${rec.id}/c` }, normal: { id: `flora/imp/${rec.id}/n` } };
  const cv = {}, nv = {};
  // a far crown covers at most a few hundred pixels: 512 px first, 1024 px streamed (the 2048 px bake is filtered down)
  const sizes = big >= 2048 ? [['small', 512], ['large', 1024]] : [['small', 256], ['large', 512]];
  for (const [name, w] of sizes) {
    const cFile = resolve(OUT, 'imp', `${rec.id}_c_${w}.webp`);
    const nFile = resolve(OUT, 'imp', `${rec.id}_n_${w}.webp`);
    if (stale(cFile, imp.files.color) || stale(nFile, imp.files.normal, imp.files.depth)) {
      const color = Buffer.from(decode(imp.files.color, w, w, 'rgba'));
      const normal = Buffer.from(decode(imp.files.normal, w, w, 'rgba'));
      const depth = decode(imp.files.depth, w, w, 'rgba');
      // the normal pass shares the colour pass's coverage; keep its RGB valid under the cut-out too
      for (let i = 0; i < w * w; i++) normal[i * 4 + 3] = color[i * 4 + 3];
      dilate(normal, w, w, 24);
      const d = Buffer.from(depth);
      for (let i = 0; i < w * w; i++) d[i * 4 + 3] = color[i * 4 + 3];
      dilate(d, w, w, 24);
      for (let i = 0; i < w * w; i++) normal[i * 4 + 3] = d[i * 4];
      dilate(color, w, w, 24);
      // thin needles and twigs average to faint alpha in the bake: lift it so far crowns stay full
      for (let i = 0; i < w * w; i++) color[i * 4 + 3] = Math.min(255, Math.round(255 * Math.pow(color[i * 4 + 3] / 255, 0.6) * 1.12));
      writeWebp(color, w, w, cFile, { alpha: true, q: 80 });
      writeWebp(normal, w, w, nFile, { alpha: true, q: 84 });
    }
    cv[name] = variant(cFile, w, w);
    nv[name] = variant(nFile, w, w);
  }
  out.color.small = cv.small.url; out.normal.small = nv.small.url;
  if (cv.large) { out.color.large = cv.large.url; out.normal.large = nv.large.url; }
  manifestTextures[out.color.id] = { colorSpace: 'srgb', firstLoad: true, owner: 'flora', ...cv };
  manifestTextures[out.normal.id] = { colorSpace: 'linear', firstLoad: true, owner: 'flora', ...nv };
  return { ...out, views: imp.views, cols: imp.cols, rows: imp.rows, tileWorld: imp.tileWorld.map((x) => +x.toFixed(4)), card: imp.card.map((x) => +x.toFixed(4)), centerY: +imp.centerY.toFixed(4), depthHalf: +imp.depthHalf.toFixed(4) };
}

// ----------------------------------------------------------------------------------------- meshes

const { MeshoptEncoder } = await import('meshoptimizer/encoder');
await MeshoptEncoder.ready;

/**
 * Re-packs a prepared GLB with EXT_meshopt_compression: vertices in order of first use, every
 * buffer view encoded. Positions, normals and texture coordinates are already quantised integers,
 * so this is lossless and typically a third of the size.
 */
function compressGlb(input) {
  const jsonLen = input.readUInt32LE(12);
  const json = JSON.parse(input.subarray(20, 20 + jsonLen).toString('utf8'));
  const bin = input.subarray(20 + jsonLen + 8);
  const viewBytes = json.bufferViews.map((v) => Buffer.from(bin.subarray(v.byteOffset, v.byteOffset + v.byteLength)));
  const viewInfo = json.bufferViews.map(() => null);
  for (const mesh of json.meshes) {
    for (const prim of mesh.primitives) {
      const ia = json.accessors[prim.indices];
      const iSize = ia.componentType === 5125 ? 4 : 2;
      const ib = viewBytes[ia.bufferView];
      const src = iSize === 4 ? new Uint32Array(ib.buffer, ib.byteOffset, ia.count) : new Uint16Array(ib.buffer, ib.byteOffset, ia.count);
      const indices = Uint32Array.from(src);
      let remap, unique;
      if (json.materials?.[prim.material]?.alphaMode === 'MASK') {
        // foliage: the triangle order is kept, because prepare.py wrote it front-most first;
        // vertices go in order of first use (good for the codec and the vertex cache)
        remap = new Uint32Array(json.accessors[prim.attributes.POSITION].count).fill(0xffffffff);
        unique = 0;
        for (let i = 0; i < indices.length; i++) {
          if (remap[indices[i]] === 0xffffffff) remap[indices[i]] = unique++;
          indices[i] = remap[indices[i]];
        }
      } else {
        // wood and rock: reordered for the codec
        [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, true);
      }
      for (const acc of Object.values(prim.attributes)) {
        const a = json.accessors[acc];
        const view = json.bufferViews[a.bufferView];
        const stride = view.byteStride;
        const old = viewBytes[a.bufferView];
        const next = Buffer.alloc(unique * stride);
        for (let i = 0; i < a.count; i++) if (remap[i] !== 0xffffffff) old.copy(next, remap[i] * stride, i * stride, (i + 1) * stride);
        viewBytes[a.bufferView] = next;
        a.count = unique;
        viewInfo[a.bufferView] = { mode: 'ATTRIBUTES', stride, count: unique };
      }
      const outIdx = iSize === 4 ? indices : Uint16Array.from(indices);
      viewBytes[ia.bufferView] = Buffer.from(outIdx.buffer, outIdx.byteOffset, outIdx.byteLength);
      viewInfo[ia.bufferView] = { mode: 'TRIANGLES', stride: iSize, count: ia.count };
    }
  }
  const parts = [];
  let offset = 0, virtual = 0;
  json.bufferViews = json.bufferViews.map((v, i) => {
    const info = viewInfo[i];
    const enc = Buffer.from(MeshoptEncoder.encodeGltfBuffer(new Uint8Array(viewBytes[i]), info.count, info.stride, info.mode));
    const pad = (-enc.length) & 3;
    parts.push(enc, Buffer.alloc(pad));
    const out = {
      buffer: 1, byteOffset: virtual, byteLength: info.count * info.stride, ...(info.mode === 'ATTRIBUTES' ? { byteStride: info.stride } : {}), ...(v.target ? { target: v.target } : {}),
      extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: offset, byteLength: enc.length, byteStride: info.stride, count: info.count, mode: info.mode } },
    };
    offset += enc.length + pad;
    virtual += (info.count * info.stride + 3) & ~3;
    return out;
  });
  const body = Buffer.concat(parts);
  json.buffers = [{ byteLength: body.length }, { byteLength: virtual, extensions: { EXT_meshopt_compression: { fallback: true } } }];
  json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), 'EXT_meshopt_compression'])];
  json.extensionsRequired = [...new Set([...(json.extensionsRequired ?? []), 'EXT_meshopt_compression'])];
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((-js.length) & 3, 0x20)]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + js.length + 8 + body.length, 8);
  const jh = Buffer.alloc(8), bh = Buffer.alloc(8);
  jh.writeUInt32LE(js.length, 0); jh.write('JSON', 4);
  bh.writeUInt32LE(body.length, 0); bh.write('BIN\0', 4);
  return Buffer.concat([header, jh, js, bh, body]);
}

// ----------------------------------------------------------------------------------------- 4. index, manifest, licences

function sourceOf(src) {
  const [type, key] = src.split(':');
  if (type === 'ph') {
    const infoFile = resolve(RAW, 'ph', key, 'info.json');
    const info = existsSync(infoFile) ? JSON.parse(readFileSync(infoFile, 'utf8')) : {};
    return { title: info.name ?? key, author: Object.keys(info.authors ?? {}).join(', ') || 'Poly Haven', url: `https://polyhaven.com/a/${key}`, licence: 'CC0-1.0' };
  }
  const m = ovInfo[key];
  return { title: m.title, author: m.author, url: `https://sketchfab.com/3d-models/${m.uid}`, licence: m.licence };
}

const index = { version: 1, generated: new Date().toISOString(), species: [] };
const missing = [];
for (const sp of SPECIES) {
  const rec = readRecord(sp.id);
  if (!rec || !existsSync(resolve(PREP, rec.glb))) { missing.push(sp.id); continue; }
  rec.src = sp.src;
  const slots = [];
  let ok = true;
  for (const slot of rec.slots) {
    const tex = buildSlotTextures(rec, slot);
    if (!tex) { ok = false; console.error(`  ${sp.id}: no colour image for slot ${slot.name} (${slot.source})`); break; }
    slots.push({ name: slot.name, cutout: slot.cutout, color: tex.color, ...(tex.nr ? { nr: tex.nr } : {}), roughness: +(slot.roughness ?? 0.8).toFixed(3) });
  }
  if (!ok) { missing.push(sp.id); continue; }
  const glb = resolve(OUT, 'mesh', `${sp.id}.glb`);
  mkdirSync(dirname(glb), { recursive: true });
  writeFileSync(glb, compressGlb(readFileSync(resolve(PREP, rec.glb))));
  const meshId = `flora/mesh/${sp.id}`;
  // meshopt-compressed: the flora library loads these itself (GLTFLoader with the meshopt decoder),
  // so they are listed for the record but are not part of the shared loader's first-load progress
  manifestGltf[meshId] = { firstLoad: false, owner: 'flora', small: { url: glb.slice(ASSETS.length + 1), bytes: statSync(glb).size } };
  const impostor = buildImpostor(rec);
  index.species.push({
    id: sp.id, kind: sp.kind, tags: sp.tags, height: rec.height, radius: rec.radius, colliderRadius: rec.colliderRadius, triangles: rec.triangles,
    mesh: { id: meshId, url: glb.slice(ASSETS.length + 1), bytes: statSync(glb).size },
    levels: rec.levels, bounds: rec.bounds, crown: rec.crown, slots,
    ...(impostor ? { impostor } : {}), ...(rec.cards?.only ? { cardsOnly: true } : {}), ...(sp.look ? { look: sp.look } : {}), source: sourceOf(sp.src),
  });
}
mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, 'index.json'), JSON.stringify(index));
log(`index.json: ${index.species.length} species${missing.length ? `, missing: ${missing.join(', ')}` : ''}`);

const sum = (o, pick) => Object.values(o).reduce((a, e) => a + pick(e), 0);
const meshBytes = sum(manifestGltf, (e) => e.small.bytes);
const firstTex = sum(manifestTextures, (e) => (e.firstLoad ? e.small.bytes : 0));
const first = firstTex + meshBytes;
const later = sum(manifestTextures, (e) => (e.firstLoad ? 0 : e.small.bytes) + (e.large?.bytes ?? 0));
const totals = { firstLoadBytes: first, meshBytes, firstLoadTextureBytes: firstTex, streamedBytes: later, species: index.species.length };
writeFileSync(resolve(PREP, '_totals.json'), JSON.stringify(totals, null, 1));
log(`first load ${(first / 1e6).toFixed(2)} MB (meshes ${(meshBytes / 1e6).toFixed(2)} MB, textures ${(firstTex / 1e6).toFixed(2)} MB), streamed ${(later / 1e6).toFixed(2)} MB`);

// files no species refers to any more
if (!only) {
  const keep = new Set([resolve(OUT, 'index.json')]);
  for (const e of Object.values(manifestTextures)) for (const v of [e.small, e.large]) if (v) keep.add(resolve(ASSETS, v.url));
  for (const e of Object.values(manifestGltf)) keep.add(resolve(ASSETS, e.small.url));
  let removed = 0;
  for (const dir of ['tex', 'imp', 'mesh']) {
    const d = resolve(OUT, dir);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (!keep.has(resolve(d, f))) { rmSync(resolve(d, f)); removed++; }
  }
  if (removed) log(`removed ${removed} stale files`);
}

if (!NO_MANIFEST) {
  // shared file: re-read immediately before the edit and touch only this lane's entries
  const mf = resolve(ASSETS, 'manifest.json');
  const m = JSON.parse(readFileSync(mf, 'utf8'));
  for (const kind of ['textures', 'gltf']) for (const id of Object.keys(m[kind])) if (id.startsWith('flora/')) delete m[kind][id];
  Object.assign(m.textures, manifestTextures);
  Object.assign(m.gltf, manifestGltf);
  let fl = 0, st = 0;
  for (const kind of ['textures', 'hdr', 'gltf']) for (const e of Object.values(m[kind])) { if (e.firstLoad) fl += e.small.bytes; else st += 0; if (e.large) st += e.large.bytes; }
  m.firstLoadBytes = fl;
  m.streamedBytes = st;
  // what the flora library loads before the first frame, including the meshes it fetches itself
  m.flora = totals;
  if (m.budget) m.budget.firstLoadTotalWithExternal = fl + Object.values(m.budget.external ?? {}).reduce((a, b) => a + b, 0);
  writeFileSync(mf, JSON.stringify(m, null, 2) + '\n');
  log(`manifest.json: ${Object.keys(manifestTextures).length} textures, ${Object.keys(manifestGltf).length} meshes; whole-manifest first load ${(fl / 1e6).toFixed(2)} MB`);

  const lf = resolve(ASSETS, 'LICENSES.md');
  const text = readFileSync(lf, 'utf8');
  const BEGIN = '<!-- flora:begin -->', END = '<!-- flora:end -->';
  const used = new Map();
  for (const s of index.species) {
    const k = s.source.url;
    const e = used.get(k) ?? { ...s.source, species: [] };
    e.species.push(s.id);
    used.set(k, e);
  }
  const rows = [...used.values()].sort((a, b) => a.title.localeCompare(b.title)).map((e) => `| ${e.title} | ${e.author} | ${e.url} | ${e.licence} | ${e.species.join(', ')} |`);
  const block = `${BEGIN}\n## Flora library (public/assets/flora)\n\nPrepared by \`scripts/assets/flora-build.mjs\` from the sources below (fetched by \`scripts/assets/flora-fetch.mjs\`).\n\n| Asset | Author | Source | Licence tag | Species |\n|---|---|---|---|---|\n${rows.join('\n')}\n${END}`;
  const next = text.includes(BEGIN) ? text.replace(new RegExp(`${BEGIN}[\\s\\S]*?${END}`), block) : `${text.replace(/\s*$/, '')}\n\n${block}\n`;
  writeFileSync(lf, next);
  log(`LICENSES.md: ${rows.length} source lines`);
}
