#!/usr/bin/env node
// Downloads Strada's CC0 world assets once, processes them and writes public/assets/.
//
//   node scripts/assets/fetch-assets.mjs --cache <dir> [--skip-fetch]
//   node scripts/assets/fetch-assets.mjs --refresh-car    (after the car lane re-exports its GLB)
//
// Phases:
//   1. fetch: each source file is downloaded once into <cache> (one directory per asset),
//      verified against Poly Haven's md5 where published, and recorded in <cache>/provenance.json.
//   2. build: textures are packed/re-encoded (ffmpeg, cwebp), models re-pointed at the processed
//      textures, then public/assets/manifest.json and public/assets/LICENSES.md are written.
//
// Needs ffmpeg, cwebp and unzip on PATH. Uses a generic User-Agent.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, relative, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import {
  AMBIENTCG_TEXTURES,
  BLENDER,
  EXTERNAL_FIRST_LOAD_ESTIMATES,
  FIRST_LOAD_BUDGET_BYTES,
  MODEL_TEXTURE_SIZES,
  POLYHAVEN_HDRIS,
  POLYHAVEN_MODELS,
  POLYHAVEN_TEXTURES,
  USER_AGENT,
} from './asset-list.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'public', 'assets');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const CACHE = argValue('--cache', process.env.STRADA_ASSET_CACHE ?? join(os.tmpdir(), 'strada-asset-cache'));
const SKIP_FETCH = args.includes('--skip-fetch');

const PROVENANCE_FILE = join(CACHE, 'provenance.json');
/** @type {Record<string, {asset: string, source: string, url: string, md5: string, bytes: number, file: string}>} */
const provenance = existsSync(PROVENANCE_FILE) ? JSON.parse(readFileSync(PROVENANCE_FILE, 'utf8')) : {};

const log = (...m) => console.log('[assets]', ...m);
const md5File = (file) => createHash('md5').update(readFileSync(file)).digest('hex');
const ensureDir = (d) => mkdirSync(d, { recursive: true });
const run = (cmd, argv) => {
  try {
    execFileSync(cmd, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    throw new Error(`${cmd} ${argv.join(' ')}\n${err.stderr?.toString() ?? err}`);
  }
};

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return res.json();
}

/** Downloads `url` to `file` once. Verifies `expectedMd5` when given. Records provenance. */
async function download(asset, source, url, file, expectedMd5) {
  const key = relative(CACHE, file);
  if (existsSync(file) && provenance[key] && (!expectedMd5 || provenance[key].md5 === expectedMd5)) return file;
  ensureDir(dirname(file));
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const md5 = createHash('md5').update(buf).digest('hex');
      if (expectedMd5 && md5 !== expectedMd5) throw new Error(`md5 mismatch for ${url}: ${md5} != ${expectedMd5}`);
      writeFileSync(file, buf);
      provenance[key] = { asset, source, url, md5, bytes: buf.length, file: key };
      writeFileSync(PROVENANCE_FILE, JSON.stringify(provenance, null, 2));
      log('downloaded', key, (buf.length / 1024 / 1024).toFixed(2), 'MB');
      return file;
    } catch (err) {
      if (attempt >= 3) throw err;
      log('retry', url, String(err));
    }
  }
}

// ---------------------------------------------------------------- fetch

async function fetchAll() {
  ensureDir(CACHE);
  const jobs = [];

  for (const { id } of POLYHAVEN_TEXTURES) {
    const files = await getJson(`https://api.polyhaven.com/files/${id}`);
    for (const map of ['Diffuse', 'nor_gl', 'arm']) {
      for (const res of ['1k', '2k']) {
        const f = files[map]?.[res]?.jpg;
        if (!f) throw new Error(`${id}: no ${map} ${res} jpg`);
        jobs.push(download(id, 'Poly Haven', f.url, join(CACHE, 'polyhaven', id, basename(new URL(f.url).pathname)), f.md5));
      }
    }
  }

  for (const { id } of POLYHAVEN_HDRIS) {
    const files = await getJson(`https://api.polyhaven.com/files/${id}`);
    for (const res of ['1k', '2k']) {
      const f = files.hdri?.[res]?.hdr;
      if (!f) throw new Error(`${id}: no ${res} hdr`);
      jobs.push(download(id, 'Poly Haven', f.url, join(CACHE, 'polyhaven', id, basename(new URL(f.url).pathname)), f.md5));
    }
  }

  for (const { id, alpha } of POLYHAVEN_MODELS) {
    const files = await getJson(`https://api.polyhaven.com/files/${id}`);
    const gltf = files.gltf?.['1k']?.gltf;
    if (!gltf) throw new Error(`${id}: no 1k gltf`);
    const dir = join(CACHE, 'polyhaven', id);
    jobs.push(download(id, 'Poly Haven', gltf.url, join(dir, basename(new URL(gltf.url).pathname)), gltf.md5));
    for (const [rel, f] of Object.entries(gltf.include)) jobs.push(download(id, 'Poly Haven', f.url, join(dir, rel), f.md5));
    if (alpha) {
      const a = files.Alpha?.['1k'];
      const f = a?.png ?? a?.jpg;
      if (!f) throw new Error(`${id}: no 1k alpha`);
      jobs.push(download(id, 'Poly Haven', f.url, join(dir, 'textures', basename(new URL(f.url).pathname)), f.md5));
    }
  }

  for (const { id } of AMBIENTCG_TEXTURES) {
    for (const res of ['1K', '2K']) {
      const url = `https://ambientcg.com/get?file=${id}_${res}-JPG.zip`;
      jobs.push(download(id, 'ambientCG', url, join(CACHE, 'ambientcg', id, `${id}_${res}-JPG.zip`)));
    }
  }

  await Promise.all(jobs);
  log('fetch complete:', Object.keys(provenance).length, 'files in', CACHE);
}

// ---------------------------------------------------------------- image helpers

/** RGB(A) image → WebP, optionally resized. Keeps RGB under transparent texels (-exact). */
function toWebp(input, output, { size, quality = 85 } = {}) {
  ensureDir(dirname(output));
  const tmp = output + '.tmp.png';
  // cwebp's JPEG reader is optional; go through PNG for a predictable decoder.
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, ...(size ? ['-vf', `scale=${size}:${size}:flags=lanczos`] : []), '-pix_fmt', 'rgb24', tmp]);
  run('cwebp', ['-quiet', '-q', String(quality), '-m', '6', '-sharp_yuv', '-mt', tmp, '-o', output]);
  rmSync(tmp);
}

/** Packs normal.RG + a grey map into one 4:4:4 JPEG (linear data). `grey` is [file, plane] with plane r|g|b|gray. */
function packNormalPlus(normalFile, [greyFile, greyPlane], output, { size, q = 3 } = {}) {
  ensureDir(dirname(output));
  const scale = size ? `,scale=${size}:${size}:flags=lanczos` : '';
  const grey = greyPlane === 'gray' ? `[1:v]setsar=1,format=gray${scale}[b]` : `[1:v]setsar=1,format=gbrp${scale},extractplanes=${greyPlane}[b]`;
  const filter = `[0:v]setsar=1,format=gbrp${scale},extractplanes=r+g[r][g];${grey};[g][b][r]mergeplanes=0x001020:gbrp,format=yuvj444p[out]`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', normalFile, '-i', greyFile, '-filter_complex', filter, '-map', '[out]', '-q:v', String(q), output]);
}

/** Re-encodes a JPEG (optionally resized). `chroma444` for data maps (normals, ARM). */
function toJpeg(input, output, { size, q = 3, chroma444 = false, gray = false } = {}) {
  ensureDir(dirname(output));
  const vf = [size ? `scale=${size}:${size}:flags=lanczos` : null, gray ? 'format=gray' : chroma444 ? 'format=yuvj444p' : 'format=yuvj420p'].filter(Boolean).join(',');
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-vf', vf, '-q:v', String(q), output]);
}

/** Greyscale PNG (non-indexed, colour type 0) from any image. */
function toGrayPng(input, output, { size } = {}) {
  ensureDir(dirname(output));
  const vf = [size ? `scale=${size}:${size}:flags=lanczos` : null, 'format=gray'].filter(Boolean).join(',');
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-vf', vf, '-pix_fmt', 'gray', output]);
}

/** PNG colour type from the IHDR chunk: 3 = indexed (palette), which Safari mishandles (WebKit 326048). */
function pngColorType(file) {
  const b = readFileSync(file);
  return b.subarray(1, 4).toString('ascii') === 'PNG' ? b[25] : -1;
}

/** Converts any indexed PNG under `dir` to RGBA in place. Returns the converted files. */
function fixIndexedPngs(dir) {
  const fixed = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.png') && pngColorType(p) === 3) {
        const tmp = p + '.rgba.png';
        run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-pix_fmt', 'rgba', tmp]);
        copyFileSync(tmp, p);
        rmSync(tmp);
        fixed.push(relative(OUT, p));
      }
    }
  };
  walk(dir);
  return fixed;
}

function imageSize(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = out.split(',').map(Number);
  return { width: w, height: h };
}

function unzipMembers(zip, members, dest) {
  ensureDir(dest);
  run('unzip', ['-o', '-q', '-j', zip, ...members, '-d', dest]);
}

// ---------------------------------------------------------------- build

const manifest = {
  version: 1,
  generated: new Date().toISOString(),
  budget: { firstLoadMaxBytes: FIRST_LOAD_BUDGET_BYTES, external: { ...EXTERNAL_FIRST_LOAD_ESTIMATES } },
  textures: {},
  hdr: {},
  gltf: {},
  firstLoadBytes: 0,
  streamedBytes: 0,
};

const servedRel = (file) => relative(OUT, file).split('\\').join('/');
const variant = (file, extra = {}) => ({ url: servedRel(file), bytes: statSync(file).size, ...imageSize(file), ...extra });

function addTexture(key, colorSpace, small, large, firstLoad = true) {
  manifest.textures[key] = { colorSpace, firstLoad, small: variant(small), ...(large ? { large: variant(large) } : {}) };
}

function buildPolyHavenTextures() {
  for (const { id, packs } of POLYHAVEN_TEXTURES) {
    const src = join(CACHE, 'polyhaven', id);
    const outDir = join(OUT, 'textures', id);
    const files = {};
    for (const res of ['1k', '2k']) {
      const diff = join(src, `${id}_diff_${res}.jpg`);
      const nor = join(src, `${id}_nor_gl_${res}.jpg`);
      const arm = join(src, `${id}_arm_${res}.jpg`);
      const out = {};
      if (packs.includes('diff')) {
        out.diff = join(outDir, `${id}_diff_${res}.webp`);
        toWebp(diff, out.diff, { quality: res === '1k' ? 84 : 86 });
      }
      if (packs.includes('nao')) {
        out.nao = join(outDir, `${id}_nao_${res}.jpg`);
        packNormalPlus(nor, [arm, 'r'], out.nao, { q: res === '1k' ? 4 : 3 });
      }
      if (packs.includes('nr')) {
        out.nr = join(outDir, `${id}_nr_${res}.jpg`);
        packNormalPlus(nor, [arm, 'g'], out.nr, { q: res === '1k' ? 4 : 3 });
      }
      files[res] = out;
    }
    for (const pack of packs) addTexture(`${id}/${pack}`, pack === 'diff' ? 'srgb' : 'linear', files['1k'][pack], files['2k'][pack]);
  }
}

function buildAmbientCgTextures() {
  for (const { id, packs } of AMBIENTCG_TEXTURES) {
    const outDir = join(OUT, 'textures', id);
    const files = {};
    for (const res of ['1K', '2K']) {
      const zip = join(CACHE, 'ambientcg', id, `${id}_${res}-JPG.zip`);
      const ex = join(CACHE, 'ambientcg', id, `x_${res}`);
      const base = `${id}_${res}-JPG`;
      const wanted = packs.includes('opacity') ? [`${base}_Color.jpg`, `${base}_Opacity.jpg`] : [`${base}_Color.jpg`, `${base}_NormalGL.jpg`, `${base}_AmbientOcclusion.jpg`];
      unzipMembers(zip, wanted, ex);
      const r = res.toLowerCase();
      const out = {};
      if (packs.includes('diff')) {
        out.diff = join(outDir, `${id}_diff_${r}.webp`);
        toWebp(join(ex, `${base}_Color.jpg`), out.diff, { quality: r === '1k' ? 84 : 86 });
      }
      if (packs.includes('nao')) {
        out.nao = join(outDir, `${id}_nao_${r}.jpg`);
        packNormalPlus(join(ex, `${base}_NormalGL.jpg`), [join(ex, `${base}_AmbientOcclusion.jpg`), 'gray'], out.nao, { q: r === '1k' ? 4 : 3 });
      }
      if (packs.includes('color')) {
        out.color = join(outDir, `${id}_color_${r}.jpg`);
        toJpeg(join(ex, `${base}_Color.jpg`), out.color, { q: 3, chroma444: true });
      }
      if (packs.includes('opacity')) {
        out.opacity = join(outDir, `${id}_opacity_${r}.png`);
        toGrayPng(join(ex, `${base}_Opacity.jpg`), out.opacity);
      }
      files[r] = out;
    }
    for (const pack of packs) addTexture(`${id}/${pack}`, pack === 'diff' || pack === 'color' ? 'srgb' : 'linear', files['1k'][pack], files['2k'][pack]);
  }
}

function buildHdris() {
  for (const { id } of POLYHAVEN_HDRIS) {
    const outDir = join(OUT, 'hdri');
    ensureDir(outDir);
    const v = {};
    for (const res of ['1k', '2k']) {
      const src = join(CACHE, 'polyhaven', id, `${id}_${res}.hdr`);
      const dst = join(outDir, `${id}_${res}.hdr`);
      copyFileSync(src, dst);
      v[res] = { url: servedRel(dst), bytes: statSync(dst).size };
    }
    manifest.hdr[id] = { firstLoad: true, small: v['1k'], large: v['2k'] };
  }
}

/** Runs Blender headless to collapse each mesh of a glTF to ~`target` triangles. Returns {json, bin}. */
function decimate(id, srcGltf, target) {
  const dir = join(CACHE, 'decimated', id);
  rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
  run(join(ROOT, BLENDER), ['-b', '--factory-startup', '-P', join(ROOT, 'scripts', 'assets', 'decimate-props.py'), '--', srcGltf, dir, String(target)]);
  const json = JSON.parse(readFileSync(join(dir, 'decimated.gltf'), 'utf8'));
  return { json, bin: join(dir, json.buffers[0].uri) };
}

function buildModels() {
  for (const { id, alpha, decimate: target } of POLYHAVEN_MODELS) {
    const src = join(CACHE, 'polyhaven', id);
    const outDir = join(OUT, 'models', id);
    rmSync(outDir, { recursive: true, force: true });
    ensureDir(join(outDir, 'textures'));
    const original = JSON.parse(readFileSync(join(src, `${id}_1k.gltf`), 'utf8'));
    // geometry: decimated by Blender when a target is set, else Poly Haven's own bin
    let gltfSrc = original;
    let binFile = join(src, original.buffers[0].uri);
    if (target) {
      const d = decimate(id, join(src, `${id}_1k.gltf`), target);
      gltfSrc = d.json;
      binFile = d.bin;
      // Blender renames images after their files: restore Poly Haven's image names and uris
      const stem = (u) => basename(u).replace(/\.[a-z]+$/i, '');
      const byFile = new Map(original.images.map((im) => [stem(im.uri), im]));
      for (const im of gltfSrc.images ?? []) {
        const o = byFile.get(stem(im.uri));
        if (!o) throw new Error(`${id}: decimated image ${im.uri} has no source`);
        im.name = o.name;
        im.uri = o.uri;
        im.mimeType = o.mimeType;
      }
    }
    const binName = `${id}.bin`;
    gltfSrc.buffers[0].uri = binName;
    copyFileSync(binFile, join(outDir, binName));
    const smallSize = MODEL_TEXTURE_SIZES.small;

    // textures: small = 512 re-encoded, large = Poly Haven's 1k as downloaded
    const large = {};
    const small = {};
    for (const image of gltfSrc.images) {
      const srcFile = join(src, image.uri);
      const name = basename(image.uri);
      const isColor = /_diff_/.test(name);
      const smallName = name.replace('_1k.', `_${smallSize}.`);
      toJpeg(srcFile, join(outDir, 'textures', smallName), { size: smallSize, q: isColor ? 4 : 3, chroma444: !isColor });
      copyFileSync(srcFile, join(outDir, 'textures', name));
      small[image.name] = `textures/${smallName}`;
      large[image.name] = `textures/${name}`;
    }

    const writeGltf = (tag, uris) => {
      const g = structuredClone(gltfSrc);
      for (const image of g.images) image.uri = uris[image.name];
      const file = join(outDir, `${id}_${tag}.gltf`);
      writeFileSync(file, JSON.stringify(g));
      return file;
    };
    const smallGltf = writeGltf(String(smallSize), small);
    const largeGltf = writeGltf('1k', large);

    const bytesOf = (gltfFile, uris) => statSync(gltfFile).size + statSync(join(outDir, binName)).size + Object.values(uris).reduce((sum, u) => sum + statSync(join(outDir, u)).size, 0);
    const triangles = gltfSrc.meshes.reduce((sum, m) => sum + m.primitives.reduce((t, p) => t + gltfSrc.accessors[p.indices].count / 3, 0), 0);

    const entry = {
      firstLoad: true,
      triangles,
      small: { url: servedRel(smallGltf), bytes: bytesOf(smallGltf, small) },
      large: { url: servedRel(largeGltf), bytes: bytesOf(largeGltf, large) - statSync(join(outDir, binName)).size, images: Object.fromEntries(Object.entries(large).map(([k, u]) => [k, servedRel(join(outDir, u))])) },
    };

    if (alpha) {
      const alphaSrc = readdirSync(join(src, 'textures')).find((n) => /_alpha_1k\.(png|jpg)$/.test(n));
      if (!alphaSrc) throw new Error(`${id}: alpha map missing in cache`);
      const aSmall = join(outDir, 'textures', `${id}_alpha_${smallSize}.png`);
      const aLarge = join(outDir, 'textures', `${id}_alpha_1k.png`);
      toGrayPng(join(src, 'textures', alphaSrc), aSmall, { size: smallSize });
      toGrayPng(join(src, 'textures', alphaSrc), aLarge);
      addTexture(`${id}/alpha`, 'linear', aSmall, aLarge);
    }
    manifest.gltf[id] = entry;
  }
}

function addCarEntry() {
  // The car lane owns public/assets/car/. Listed here so the loader and the budget see it.
  const car = join(OUT, 'car', 'strada-car.glb');
  const exists = existsSync(car);
  manifest.gltf['strada-car'] = {
    firstLoad: true,
    owner: 'car',
    small: { url: 'car/strada-car.glb', bytes: exists ? statSync(car).size : EXTERNAL_FIRST_LOAD_ESTIMATES.car, ...(exists ? {} : { estimated: true }) },
  };
  // the car is now counted as an entry, not as an external estimate
  delete manifest.budget.external.car;
}

function totals() {
  let first = 0;
  let streamed = 0;
  const all = [...Object.values(manifest.textures), ...Object.values(manifest.hdr), ...Object.values(manifest.gltf)];
  for (const e of all) {
    if (e.firstLoad) first += e.small.bytes;
    if (e.large) streamed += e.large.bytes;
  }
  manifest.firstLoadBytes = first;
  manifest.streamedBytes = streamed;
  const external = Object.values(manifest.budget.external).reduce((a, b) => a + b, 0);
  manifest.budget.firstLoadTotalWithExternal = first + external;
}

function writeLicenses(indexedFixed) {
  const rows = Object.values(provenance)
    .sort((a, b) => a.asset.localeCompare(b.asset) || a.url.localeCompare(b.url))
    .map((p) => `| ${p.asset} | ${p.source} | ${p.url} | \`${p.md5}\` | ${p.bytes} | CC0 1.0 |`);
  const page = (asset, source) => (source === 'Poly Haven' ? `https://polyhaven.com/a/${asset}` : `https://ambientcg.com/view?id=${asset}`);
  const assets = [...new Map(Object.values(provenance).map((p) => [p.asset, p.source])).entries()].sort();
  const md = `# Asset licences

Every file under \`public/assets/\` except \`car/\` comes from the CC0 sources below and was downloaded once by
\`scripts/assets/fetch-assets.mjs\` (generic User-Agent), then packed and re-encoded for serving. CC0 1.0 Universal
(public domain dedication): no attribution is required; it is recorded here for provenance.

- Poly Haven licence: https://polyhaven.com/license (CC0 1.0)
- ambientCG licence: https://docs.ambientcg.com/license/ (CC0 1.0)

## Assets

| Asset | Source | Page | Licence |
|---|---|---|---|
${assets.map(([a, s]) => `| ${a} | ${s} | ${page(a, s)} | CC0 1.0 |`).join('\n')}

## Source files (as downloaded)

md5 is of the downloaded file. Poly Haven files were verified against the md5 published by its API.

| Asset | Source | URL | md5 | Bytes | Licence |
|---|---|---|---|---|---|
${rows.join('\n')}

## Processing

- Albedo maps: WebP (cwebp -q 84/86 -m 6 -sharp_yuv).
- \`nao\` maps: OpenGL normal X/Y in R/G, ambient occlusion in B (4:4:4 JPEG). \`nr\`: roughness in B instead.
- LeafSet007: colour as 4:4:4 JPEG, opacity as greyscale PNG (read on the CPU to build leaf sprays).
- Props: Poly Haven glTF decimated in Blender (collapse, UVs kept: scripts/assets/decimate-props.py); textures 512 px (first load) and Poly Haven's 1k (streamed); separate
  alpha maps as greyscale PNG.
- Indexed (palette) PNGs converted to RGBA (WebKit bug 326048): ${indexedFixed.length ? indexedFixed.join(', ') : 'none were present'}.
`;
  writeFileSync(join(OUT, 'LICENSES.md'), md);
}

/** `--refresh-car`: re-measure the car GLB and recompute totals in the existing manifest (no downloads). */
function refreshCar() {
  const file = join(OUT, 'manifest.json');
  const m = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(manifest, m);
  delete manifest.budget.external.car;
  addCarEntry();
  totals();
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  log('car', manifest.gltf['strada-car'].small.bytes, 'bytes; first load with JS/WASM estimates:', (manifest.budget.firstLoadTotalWithExternal / 1048576).toFixed(2), 'MB');
}

async function main() {
  if (args.includes('--refresh-car')) return refreshCar();
  if (!SKIP_FETCH) await fetchAll();
  log('building into', OUT);
  for (const sub of ['textures', 'hdri', 'models']) rmSync(join(OUT, sub), { recursive: true, force: true });
  buildPolyHavenTextures();
  buildAmbientCgTextures();
  buildHdris();
  buildModels();
  const fixed = fixIndexedPngs(OUT);
  addCarEntry();
  totals();
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeLicenses(fixed);
  const mb = (b) => (b / 1024 / 1024).toFixed(2) + ' MB';
  log('first load (world + car):', mb(manifest.firstLoadBytes), '| with JS/WASM estimates:', mb(manifest.budget.firstLoadTotalWithExternal), '| streamed:', mb(manifest.streamedBytes));
  if (manifest.budget.firstLoadTotalWithExternal > FIRST_LOAD_BUDGET_BYTES) {
    console.error('[assets] FIRST LOAD OVER BUDGET');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
