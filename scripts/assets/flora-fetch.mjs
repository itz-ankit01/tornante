#!/usr/bin/env node
/**
 * Downloads the flora library's source models into work/flora/raw (ignored by git, never served).
 *
 *   node scripts/assets/flora-fetch.mjs [--only id,id] [--all] [--skip-blend] [--jobs 4]
 *
 * By default only the sources that flora-species.mjs uses are fetched; --all also fetches the
 * spare candidates listed in flora-sources.mjs (about 3 GB in total).
 *
 * Poly Haven: the file list from the public API, the 1k .blend (it holds the ready levels of
 * detail) with the textures it references, and the JPG/PNG texture maps at the wanted resolution.
 * Objaverse: one .glb per model from the Hugging Face mirror.
 * Each asset gets its own folder; files are checked against the published md5 where there is one.
 * Writes work/flora/raw/provenance.json (asset, url, bytes, md5).
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { OBJAVERSE, POLYHAVEN, USER_AGENT } from './flora-sources.mjs';
import { SPECIES } from './flora-species.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RAW = resolve(ROOT, 'work/flora/raw');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const only = val('--only', null)?.split(',') ?? null;
const skipBlend = args.includes('--skip-blend');
const JOBS = +val('--jobs', 4);
const HEADERS = { 'User-Agent': USER_AGENT };
const provFile = resolve(RAW, 'provenance.json');
mkdirSync(RAW, { recursive: true });
const provenance = existsSync(provFile) ? JSON.parse(readFileSync(provFile, 'utf8')) : {};
const saveProv = () => writeFileSync(provFile, JSON.stringify(provenance, null, 1));

const md5File = (file) => new Promise((res, rej) => {
  const h = createHash('md5');
  Readable.from(readFileSync(file)).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
});

/** Downloads url → file once (resumable by size check); verifies md5 when given. */
async function download(asset, url, file, { md5, size } = {}) {
  const key = file.slice(RAW.length + 1);
  if (existsSync(file) && (!size || statSync(file).size === size) && provenance[key]) return 'cached';
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const tmp = file + '.part';
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
      const bytes = statSync(tmp).size;
      if (size && bytes !== size) throw new Error(`size ${bytes} != ${size}`);
      const sum = await md5File(tmp);
      if (md5 && sum !== md5) throw new Error(`md5 ${sum} != ${md5}`);
      renameSync(tmp, file);
      provenance[key] = { asset, url, bytes, md5: sum };
      saveProv();
      return `${(bytes / 1e6).toFixed(1)} MB`;
    } catch (e) {
      if (attempt >= 3) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function pool(tasks, n) {
  let i = 0, failed = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < tasks.length) {
      const t = tasks[i++];
      try { const r = await t.run(); if (r !== 'cached') console.log('  got', t.label, r); } catch (e) { failed++; console.error('  FAILED', t.label, e.message); }
    }
  }));
  return failed;
}

const MAP_RE = /(^|_)(diff|diffuse|nor_gl|rough|arm|alpha|mask|ao)$/i;

async function polyhaven({ asset, tex }) {
  const dir = resolve(RAW, 'ph', asset);
  mkdirSync(dir, { recursive: true });
  const filesJson = resolve(dir, 'files.json');
  if (!existsSync(filesJson)) {
    const res = await fetch(`https://api.polyhaven.com/files/${asset}`, { headers: HEADERS });
    if (!res.ok) throw new Error(`files api ${asset}: ${res.status}`);
    writeFileSync(filesJson, JSON.stringify(await res.json()));
    const info = await fetch(`https://api.polyhaven.com/info/${asset}`, { headers: HEADERS });
    if (info.ok) writeFileSync(resolve(dir, 'info.json'), JSON.stringify(await info.json(), null, 1));
  }
  const f = JSON.parse(readFileSync(filesJson, 'utf8'));
  const tasks = [];
  const blend = f.blend?.['1k']?.blend ?? Object.values(f.blend ?? {})[0]?.blend;
  if (blend && !skipBlend) {
    const name = blend.url.split('/').pop();
    tasks.push({ label: `${asset}/${name}`, run: () => download(asset, blend.url, resolve(dir, name), blend) });
    for (const [rel, e] of Object.entries(blend.include ?? {})) tasks.push({ label: `${asset}/${rel}`, run: () => download(asset, e.url, resolve(dir, rel), e) });
  }
  // texture maps for the served variants: JPG (PNG for alpha and masks, which must stay exact)
  for (const [key, byRes] of Object.entries(f)) {
    if (['blend', 'gltf', 'fbx', 'usd'].includes(key) || !MAP_RE.test(key)) continue;
    const r = byRes[tex] ?? byRes['2k'] ?? byRes['1k'];
    if (!r) continue;
    const lossless = /alpha|mask/i.test(key);
    const e = lossless ? (r.png ?? r.jpg) : (r.jpg ?? r.png);
    if (!e) continue;
    const name = e.url.split('/').pop();
    tasks.push({ label: `${asset}/maps/${name}`, run: () => download(asset, e.url, resolve(dir, 'maps', name), e) });
  }
  return tasks;
}

function objaverse(m) {
  const dir = resolve(RAW, 'objaverse', m.key);
  const url = `https://huggingface.co/datasets/allenai/objaverse/resolve/main/glbs/${m.shard}/${m.uid}.glb`;
  return [{ label: `${m.key}.glb`, run: async () => {
    const r = await download(m.key, url, resolve(dir, `${m.key}.glb`));
    writeFileSync(resolve(dir, 'source.json'), JSON.stringify({ ...m, url, page: `https://sketchfab.com/3d-models/${m.uid}` }, null, 1));
    return r;
  } }];
}

const used = new Set(SPECIES.map((s) => s.src.split(':')[1]));
const wanted = (key) => (only ? only.includes(key) : args.includes('--all') || used.has(key));
const tasks = [];
for (const p of POLYHAVEN) if (wanted(p.asset)) tasks.push(...await polyhaven(p));
for (const m of OBJAVERSE) if (wanted(m.key)) tasks.push(...objaverse(m));
console.log(`${tasks.length} files to check`);
const failed = await pool(tasks, JOBS);
saveProv();
console.log(failed ? `${failed} FAILED` : 'all present');
process.exit(failed ? 1 : 0);
