#!/usr/bin/env node
// Downloads the roadside kit's CC0 textures once, packs them and writes public/assets/dressing/.
//
//   node scripts/dressing/fetch-textures.mjs [--cache <dir>] [--skip-fetch] [--reuse]
//
// Phases:
//   1. fetch: every source file is downloaded once into <cache> (one directory per asset),
//      verified against Poly Haven's published md5, and recorded in <cache>/provenance.json.
//   2. pack: albedo → WebP; normal.RG + roughness → one 4:4:4 JPEG; AO + height → one JPEG at
//      half size; the foliage atlas and its normal twin are composed by bake-foliage-atlas.mjs;
//      the scanned branches are decimated in Blender and written to
//      src/dressing/elements/branch-data.ts by bake-branches.mjs (skipped when that module exists
//      and --reuse is given).
//   3. manifest.json (sizes and byte counts; same shape as public/assets/manifest.json, so the
//      world's AssetLoader can read it) and LICENSES.md are written next to the textures.
//
// Needs ffmpeg, ffprobe, cwebp and unzip on PATH, and Blender (tools/blender or $BLENDER) for the
// branches. Uses a generic User-Agent.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AMBIENTCG_ATLAS_SOURCES, DRESSING_FIRST_LOAD_BUDGET, LOCAL_SETS, POLYHAVEN_MODELS, POLYHAVEN_SETS, USER_AGENT } from './texture-list.mjs';
import { bakeFoliageAtlas } from './bake-foliage-atlas.mjs';
import { bakeBranches } from './bake-branches.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'public', 'assets', 'dressing');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const CACHE = argValue('--cache', process.env.DRESSING_CACHE ?? join(ROOT, 'tools', 'cache', 'dressing-assets'));
const SKIP_FETCH = args.includes('--skip-fetch');
/** keep packed PBR files that already exist (re-bakes only the foliage atlas, manifest and licences) */
const REUSE = args.includes('--reuse');

const PROVENANCE_FILE = join(CACHE, 'provenance.json');
/** @type {Record<string, {asset: string, source: string, url: string, md5: string, bytes: number, file: string}>} */
const provenance = existsSync(PROVENANCE_FILE) ? JSON.parse(readFileSync(PROVENANCE_FILE, 'utf8')) : {};

const log = (...m) => console.log('[dressing-assets]', ...m);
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

const PH_MAPS = ['Diffuse', 'nor_gl', 'arm', 'Displacement'];

async function fetchAll() {
  ensureDir(CACHE);
  const jobs = [];
  for (const { id } of POLYHAVEN_SETS) {
    const files = await getJson(`https://api.polyhaven.com/files/${id}`);
    for (const map of PH_MAPS) {
      for (const res of ['1k', '2k']) {
        const f = files[map]?.[res]?.jpg;
        if (!f) throw new Error(`${id}: no ${map} ${res} jpg`);
        jobs.push(download(id, 'Poly Haven', f.url, join(CACHE, 'polyhaven', id, basename(new URL(f.url).pathname)), f.md5));
      }
    }
  }
  for (const { id } of POLYHAVEN_MODELS) {
    const files = await getJson(`https://api.polyhaven.com/files/${id}`);
    const gltf = files.gltf?.['1k']?.gltf;
    if (!gltf) throw new Error(`${id}: no 1k glTF`);
    const dir = join(CACHE, 'polyhaven-models', id);
    jobs.push(download(id, 'Poly Haven', gltf.url, join(dir, basename(new URL(gltf.url).pathname)), gltf.md5));
    for (const [rel, f] of Object.entries(gltf.include ?? {})) jobs.push(download(id, 'Poly Haven', f.url, join(dir, rel), f.md5));
  }
  for (const { id } of AMBIENTCG_ATLAS_SOURCES) {
    const url = `https://ambientcg.com/get?file=${id}_2K-JPG.zip`;
    jobs.push(download(id, 'ambientCG', url, join(CACHE, 'ambientcg', id, `${id}_2K-JPG.zip`)));
  }
  await Promise.all(jobs);
  log('fetch complete:', Object.keys(provenance).length, 'files in', CACHE);
}

// ---------------------------------------------------------------- image helpers

function imageSize(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = out.split(',').map(Number);
  return { width: w, height: h };
}

/** RGB image → WebP. */
function toWebp(input, output, { quality = 85 } = {}) {
  ensureDir(dirname(output));
  const tmp = output + '.tmp.png';
  // cwebp's JPEG reader is optional; go through PNG for a predictable decoder
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-pix_fmt', 'rgb24', tmp]);
  run('cwebp', ['-quiet', '-q', String(quality), '-m', '6', '-sharp_yuv', '-mt', tmp, '-o', output]);
  rmSync(tmp);
}

/** normal.RG + roughness (the ARM map's green plane) → one 4:4:4 JPEG (linear data). */
function packNormalRoughness(normalFile, armFile, output, { q = 3 } = {}) {
  ensureDir(dirname(output));
  const filter = '[0:v]setsar=1,format=gbrp,extractplanes=r+g[r][g];[1:v]setsar=1,format=gbrp,extractplanes=g[b];[g][b][r]mergeplanes=0x001020:gbrp,format=yuvj444p[out]';
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', normalFile, '-i', armFile, '-filter_complex', filter, '-map', '[out]', '-q:v', String(q), output]);
}

/** R = ambient occlusion (the ARM map's red plane), G = height, B = AO again → 4:4:4 JPEG at `size`. */
function packAoHeight(armFile, dispFile, output, { size, q = 4 } = {}) {
  ensureDir(dirname(output));
  const s = `scale=${size}:${size}:flags=lanczos`;
  const filter = `[0:v]setsar=1,${s},format=gbrp,extractplanes=r,split[ao1][ao2];[1:v]setsar=1,${s},format=gray[h];[h][ao2][ao1]mergeplanes=0x001020:gbrp,format=yuvj444p[out]`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', armFile, '-i', dispFile, '-filter_complex', filter, '-map', '[out]', '-q:v', String(q), output]);
}

/** Albedo with the scan's ambient occlusion (the ARM map's red plane) multiplied in at `strength`, scaled to `size` → WebP. */
function packAlbedoWithAo(diffFile, armFile, output, { size, strength = 0.6, quality = 84 }) {
  ensureDir(dirname(output));
  const tmp = output + '.tmp.png';
  const s = `scale=${size}:${size}:flags=lanczos`;
  const lut = `lut=y='255-${strength}*(255-val)'`;
  const filter = `[1:v]setsar=1,${s},format=gbrp,extractplanes=r,${lut},format=gbrp[ao];[0:v]setsar=1,${s},format=gbrp[d];[d][ao]blend=all_mode=multiply,format=rgb24[out]`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', diffFile, '-i', armFile, '-filter_complex', filter, '-map', '[out]', '-frames:v', '1', tmp]);
  run('cwebp', ['-quiet', '-q', String(quality), '-m', '6', '-sharp_yuv', '-mt', tmp, '-o', output]);
  rmSync(tmp);
}

/** As packNormalRoughness, scaled to `size`. */
function packNormalRoughnessAt(normalFile, armFile, output, { size, q = 4 }) {
  ensureDir(dirname(output));
  const s = `scale=${size}:${size}:flags=lanczos`;
  const filter = `[0:v]setsar=1,${s},format=gbrp,extractplanes=r+g[r][g];[1:v]setsar=1,${s},format=gbrp,extractplanes=g[b];[g][b][r]mergeplanes=0x001020:gbrp,format=yuvj444p[out]`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', normalFile, '-i', armFile, '-filter_complex', filter, '-map', '[out]', '-frames:v', '1', '-q:v', String(q), output]);
}

// ---------------------------------------------------------------- build

const manifest = {
  version: 1,
  generated: new Date().toISOString(),
  owner: 'dressing',
  budget: { firstLoadMaxBytes: DRESSING_FIRST_LOAD_BUDGET, external: {} },
  textures: {},
  hdr: {},
  gltf: {},
  /** scanned props whose geometry is baked into source modules */
  models: {},
  /** real-world size of one repeat, metres, per PBR set */
  tiles: {},
  atlas: {},
  firstLoadBytes: 0,
  streamedBytes: 0,
};

const servedRel = (file) => relative(OUT, file).split('\\').join('/');
const variant = (file) => ({ url: servedRel(file), bytes: statSync(file).size, ...imageSize(file) });

function addTexture(key, colorSpace, small, large) {
  manifest.textures[key] = { colorSpace, firstLoad: true, owner: 'dressing', small: variant(small), large: variant(large) };
}

function buildPolyHavenSets() {
  for (const { id, packs, tile } of POLYHAVEN_SETS) {
    const src = join(CACHE, 'polyhaven', id);
    const outDir = join(OUT, 'textures', id);
    const files = {};
    for (const res of ['1k', '2k']) {
      const px = res === '1k' ? 1024 : 2048;
      const diff = join(src, `${id}_diff_${res}.jpg`);
      const nor = join(src, `${id}_nor_gl_${res}.jpg`);
      const arm = join(src, `${id}_arm_${res}.jpg`);
      const disp = join(src, `${id}_disp_${res}.jpg`);
      const out = {};
      if (packs.includes('diff')) {
        out.diff = join(outDir, `${id}_diff_${res}.webp`);
        if (!(REUSE && existsSync(out.diff))) toWebp(diff, out.diff, { quality: res === '1k' ? 82 : 84 });
      }
      if (packs.includes('nor')) {
        out.nor = join(outDir, `${id}_nor_${res}.jpg`);
        if (!(REUSE && existsSync(out.nor))) packNormalRoughness(nor, arm, out.nor, { q: res === '1k' ? 5 : 4 });
      }
      if (packs.includes('aoh')) {
        out.aoh = join(outDir, `${id}_aoh_${res}.jpg`);
        if (!(REUSE && existsSync(out.aoh))) packAoHeight(arm, disp, out.aoh, { size: px / 2, q: 5 });
      }
      files[res] = out;
    }
    for (const pack of packs) addTexture(`${id}/${pack}`, pack === 'diff' ? 'srgb' : 'linear', files['1k'][pack], files['2k'][pack]);
    manifest.tiles[id] = tile;
    log('packed', id);
  }
}

const BRANCH_MODULE = join(ROOT, 'src', 'dressing', 'elements', 'branch-data.ts');

function buildModels() {
  for (const { id } of POLYHAVEN_MODELS) {
    const src = join(CACHE, 'polyhaven-models', id);
    const outDir = join(OUT, 'textures', id);
    const diff = join(src, 'textures', `${id}_diff_1k.jpg`), nor = join(src, 'textures', `${id}_nor_gl_1k.jpg`), arm = join(src, 'textures', `${id}_arm_1k.jpg`);
    const files = {};
    // a branch is a few centimetres thick: 512 px is the first-load size, 1k streams in
    for (const [res, size] of [['512', 512], ['1k', 1024]]) {
      const out = { diff: join(outDir, `${id}_diff_${res}.webp`), nor: join(outDir, `${id}_nor_${res}.jpg`) };
      if (!(REUSE && existsSync(out.diff))) packAlbedoWithAo(diff, arm, out.diff, { size });
      if (!(REUSE && existsSync(out.nor))) packNormalRoughnessAt(nor, arm, out.nor, { size, q: 4 });
      files[res] = out;
    }
    addTexture(`${id}/diff`, 'srgb', files['512'].diff, files['1k'].diff);
    addTexture(`${id}/nor`, 'linear', files['512'].nor, files['1k'].nor);
    if (!(REUSE && existsSync(BRANCH_MODULE))) {
      const res = bakeBranches({ gltf: join(src, `${id}_1k.gltf`), outModule: BRANCH_MODULE, tmpDir: join(CACHE, 'branch-tmp') });
      log('baked branches', JSON.stringify(res));
    }
    manifest.models[id] = { module: relative(ROOT, BRANCH_MODULE).split('\\').join('/'), textures: [`${id}/diff`, `${id}/nor`] };
    log('packed', id);
  }
}

function buildFoliageAtlas() {
  const pair = (id) => {
    const zip = join(CACHE, 'ambientcg', id, `${id}_2K-JPG.zip`);
    const ex = join(CACHE, 'ambientcg', id, 'x2k');
    ensureDir(ex);
    const base = `${id}_2K-JPG`;
    run('unzip', ['-o', '-q', '-j', zip, `${base}_Color.jpg`, `${base}_Opacity.jpg`, `${base}_NormalGL.jpg`, '-d', ex]);
    return { color: join(ex, `${base}_Color.jpg`), opacity: join(ex, `${base}_Opacity.jpg`), normal: join(ex, `${base}_NormalGL.jpg`) };
  };
  const res = bakeFoliageAtlas(
    { ivy: pair('LeafSet017'), leaves: pair('LeafSet011'), blades: pair('Foliage001'), heads: pair('Foliage002') },
    join(OUT, 'atlas'),
    { tmpDir: join(CACHE, 'atlas-tmp') },
  );
  addTexture('atlas/foliage', 'srgb', res.files['1k'], res.files['2k']);
  addTexture('atlas/foliage_nor', 'linear', res.normals['1k'], res.normals['2k']);
  manifest.atlas.foliage = { layout: servedRel(res.layoutFile), grid: res.layout.grid, cells: res.layout.cells };
  log('baked foliage atlas', res.layout.sprites);
}

function writeLicenses() {
  // only what this build serves (the cache may hold sets tried and dropped)
  const served = new Set([...POLYHAVEN_SETS, ...POLYHAVEN_MODELS, ...AMBIENTCG_ATLAS_SOURCES].map((s) => s.id));
  const rows = Object.values(provenance).filter((r) => served.has(r.asset)).sort((a, b) => a.asset.localeCompare(b.asset) || a.url.localeCompare(b.url));
  const assets = [
    ...POLYHAVEN_SETS.map((s) => ({ id: s.id, source: 'Poly Haven', page: `https://polyhaven.com/a/${s.id}`, use: s.use })),
    ...POLYHAVEN_MODELS.map((s) => ({ id: s.id, source: 'Poly Haven', page: `https://polyhaven.com/a/${s.id}`, use: `${s.use} (geometry decimated and baked into src/dressing/elements/branch-data.ts)` })),
    ...AMBIENTCG_ATLAS_SOURCES.map((s) => ({ id: s.id, source: 'ambientCG', page: `https://ambientcg.com/view?id=${s.id}`, use: `${s.use} (composed into atlas/foliage_*.webp)` })),
    ...LOCAL_SETS.map((s) => ({ id: s.asset, source: s.source, page: s.page, use: `${s.use} (packed by ${s.packedBy})` })),
  ].sort((a, b) => a.id.localeCompare(b.id));
  const lines = [
    '# Roadside kit asset licences',
    '',
    'Every texture under `public/assets/dressing/` comes from the CC0 sources below. Each source file was downloaded',
    'once by `scripts/dressing/fetch-textures.mjs` (generic User-Agent), then packed and re-encoded for serving. The',
    'foliage atlas and its normal twin are our own composition of the ambientCG leaf and grass scans',
    '(`scripts/dressing/bake-foliage-atlas.mjs`). The fallen branches are the Poly Haven scan, decimated in Blender and',
    'baked into `src/dressing/elements/branch-data.ts` (`scripts/dressing/bake-branches.mjs`).',
    'CC0 1.0 Universal (public domain dedication): no attribution is required; it is recorded here for provenance.',
    '',
    '- Poly Haven licence: https://polyhaven.com/license (CC0 1.0)',
    '- ambientCG licence: https://docs.ambientcg.com/license/ (CC0 1.0)',
    '',
    'Sign faces, reflectors, galvanised steel, grime and wear are procedural (drawn or computed by `src/dressing`), with',
    'no third-party artwork.',
    '',
    '## Assets',
    '',
    '| Asset | Source | Page | Used for | Licence |',
    '|---|---|---|---|---|',
    ...assets.map((a) => `| ${a.id} | ${a.source} | ${a.page} | ${a.use} | CC0 1.0 |`),
    '',
    '## Source files (as downloaded)',
    '',
    'md5 is of the downloaded file. Poly Haven files were verified against the md5 published by its API.',
    '',
    '| Asset | Source | URL | md5 | Bytes | Licence |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.asset} | ${r.source} | ${r.url} | \`${r.md5}\` | ${r.bytes} | CC0 1.0 |`),
    '',
  ];
  writeFileSync(join(OUT, 'LICENSES.md'), lines.join('\n'));
}

function writeManifest() {
  let first = 0, streamed = 0;
  for (const e of Object.values(manifest.textures)) {
    first += e.small.bytes;
    streamed += e.large.bytes;
  }
  manifest.firstLoadBytes = first;
  manifest.streamedBytes = streamed;
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  log(`1k set: ${(first / 1048576).toFixed(2)} MB (budget ${(DRESSING_FIRST_LOAD_BUDGET / 1048576).toFixed(0)} MB), 2k set: ${(streamed / 1048576).toFixed(2)} MB`);
  if (first > DRESSING_FIRST_LOAD_BUDGET) throw new Error('dressing 1k textures exceed the budget');
}

if (!SKIP_FETCH) await fetchAll();
ensureDir(OUT);
buildPolyHavenSets();
// sets packed by another script: carried over as they are
for (const { id, tile, packs, packedBy } of LOCAL_SETS) {
  for (const p of packs) {
    const ext = p === 'diff' ? 'webp' : 'jpg';
    const small = join(OUT, 'textures', id, `${id}_${p}_1k.${ext}`), large = join(OUT, 'textures', id, `${id}_${p}_2k.${ext}`);
    if (!existsSync(small) || !existsSync(large)) throw new Error(`dressing: ${id} is packed by ${packedBy}; run it first`);
    addTexture(`${id}/${p}`, p === 'diff' ? 'srgb' : 'linear', small, large);
  }
  manifest.tiles[id] = tile;
}
buildModels();
buildFoliageAtlas();
writeLicenses();
writeManifest();
