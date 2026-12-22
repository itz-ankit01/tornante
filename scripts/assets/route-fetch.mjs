#!/usr/bin/env node
// Fetches and prepares the scanned ground and road materials of the lake route (src/route).
//
//   node scripts/assets/route-fetch.mjs [--cache work/route/assets] [--skip-fetch]
//
// Each source file is downloaded once into the cache (one folder per asset), re-encoded with
// ffmpeg and cwebp into public/assets/textures/<id>/, and listed in public/assets/manifest.json
// (entries marked owner "route") with one provenance line in public/assets/LICENSES.md.
// Other lanes' entries in both files are left exactly as they are.
//
// Packing (as scripts/assets/fetch-assets.mjs):
//   diff  sRGB albedo, WebP
//   nao   linear JPEG, R/G = OpenGL normal X/Y, B = ambient occlusion
//   nr    linear JPEG, R/G = OpenGL normal X/Y, B = roughness
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'public', 'assets');
const USER_AGENT = 'Mozilla/5.0 (asset fetch)';

/** Poly Haven materials: what each is for, and which packs are served. */
export const ROUTE_TEXTURES = [
  { id: 'rocky_terrain_02', use: 'meadow and grassy slopes', packs: ['diff', 'nao'] },
  { id: 'forrest_ground_01', use: 'verges and the floor of the broadleaf wood', packs: ['diff', 'nao'] },
  { id: 'forrest_ground_03', use: 'needle litter under the conifers', packs: ['diff'] },
  { id: 'aerial_rocks_02', use: 'rock, scree and steep ground', packs: ['diff', 'nao'] },
  { id: 'asphalt_02', use: 'the road', packs: ['diff', 'nr'] },
];

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const CACHE = join(ROOT, argValue('--cache', 'work/route/assets'));
const SKIP_FETCH = args.includes('--skip-fetch');
const log = (...m) => console.log('[route-assets]', ...m);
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

async function download(url, file, expectedMd5) {
  if (existsSync(file) && (!expectedMd5 || createHash('md5').update(readFileSync(file)).digest('hex') === expectedMd5)) return;
  ensureDir(dirname(file));
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const md5 = createHash('md5').update(buf).digest('hex');
      if (expectedMd5 && md5 !== expectedMd5) throw new Error(`md5 mismatch for ${url}`);
      writeFileSync(file, buf);
      log('downloaded', relative(ROOT, file), `${(buf.length / 1024 / 1024).toFixed(2)} MB`);
      return;
    } catch (err) {
      if (attempt >= 3) throw err;
      log('retry', url, String(err));
    }
  }
}

function toWebp(input, output, quality) {
  ensureDir(dirname(output));
  const tmp = `${output}.tmp.png`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-pix_fmt', 'rgb24', tmp]);
  run('cwebp', ['-quiet', '-q', String(quality), '-m', '6', '-sharp_yuv', '-mt', tmp, '-o', output]);
  rmSync(tmp);
}

/** normal.RG + one plane of the ARM map → one 4:4:4 JPEG of linear data. */
function packNormalPlus(normalFile, armFile, plane, output, q) {
  ensureDir(dirname(output));
  const filter = `[0:v]setsar=1,format=gbrp,extractplanes=r+g[r][g];[1:v]setsar=1,format=gbrp,extractplanes=${plane}[b];[g][b][r]mergeplanes=0x001020:gbrp,format=yuvj444p[out]`;
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', normalFile, '-i', armFile, '-filter_complex', filter, '-map', '[out]', '-q:v', String(q), output]);
}

function imageSize(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [width, height] = out.split(',').map(Number);
  return { width, height };
}

const variant = (file) => ({ url: relative(OUT, file).split('\\').join('/'), bytes: statSync(file).size, ...imageSize(file) });

async function main() {
  const provenance = [];
  const entries = {};
  for (const { id, use, packs } of ROUTE_TEXTURES) {
    const src = join(CACHE, 'polyhaven', id);
    const infoFile = join(src, 'info.json');
    if (!SKIP_FETCH) {
      const files = await getJson(`https://api.polyhaven.com/files/${id}`);
      for (const map of ['Diffuse', 'nor_gl', 'arm']) {
        for (const res of ['1k', '2k']) {
          const f = files[map]?.[res]?.jpg;
          if (!f) throw new Error(`${id}: no ${map} ${res} jpg`);
          await download(f.url, join(src, basename(new URL(f.url).pathname)), f.md5);
        }
      }
      ensureDir(src);
      writeFileSync(infoFile, JSON.stringify(await getJson(`https://api.polyhaven.com/info/${id}`), null, 2));
    }
    const info = existsSync(infoFile) ? JSON.parse(readFileSync(infoFile, 'utf8')) : {};
    const outDir = join(OUT, 'textures', id);
    const built = {};
    for (const res of ['1k', '2k']) {
      const diff = join(src, `${id}_diff_${res}.jpg`), nor = join(src, `${id}_nor_gl_${res}.jpg`), arm = join(src, `${id}_arm_${res}.jpg`);
      built[res] = {};
      if (packs.includes('diff')) {
        built[res].diff = join(outDir, `${id}_diff_${res}.webp`);
        toWebp(diff, built[res].diff, res === '1k' ? 84 : 86);
      }
      if (packs.includes('nao')) {
        built[res].nao = join(outDir, `${id}_nao_${res}.jpg`);
        packNormalPlus(nor, arm, 'r', built[res].nao, res === '1k' ? 4 : 3);
      }
      if (packs.includes('nr')) {
        built[res].nr = join(outDir, `${id}_nr_${res}.jpg`);
        packNormalPlus(nor, arm, 'g', built[res].nr, res === '1k' ? 4 : 3);
      }
    }
    for (const pack of packs) {
      // not in the forest scene's first load: the lake world reports its own (src/route/world.ts)
      entries[`${id}/${pack}`] = { colorSpace: pack === 'diff' ? 'srgb' : 'linear', firstLoad: false, owner: 'route', small: variant(built['1k'][pack]), large: variant(built['2k'][pack]) };
    }
    const authors = Object.keys(info.authors ?? {}).join(', ') || 'Poly Haven';
    provenance.push(`| ${id} | ${use} | ${authors} | https://polyhaven.com/a/${id} | CC0 |`);
    log('built', id, packs.join('+'));
  }

  // ---- the shared manifest: replace this lane's entries only
  const manifestFile = join(OUT, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  for (const [key, entry] of Object.entries(manifest.textures)) if (entry.owner === 'route') delete manifest.textures[key];
  Object.assign(manifest.textures, entries);
  let streamed = 0;
  for (const kind of ['textures', 'hdr', 'gltf']) for (const e of Object.values(manifest[kind])) if (e.large) streamed += e.large.bytes;
  manifest.streamedBytes = streamed;
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const small = Object.values(entries).reduce((n, e) => n + e.small.bytes, 0), large = Object.values(entries).reduce((n, e) => n + e.large.bytes, 0);
  log(`manifest: ${Object.keys(entries).length} route textures, ${(small / 1024 / 1024).toFixed(2)} MB at 1k, ${(large / 1024 / 1024).toFixed(2)} MB at 2k`);

  // ---- provenance: one block of this lane's own, replaced as a whole
  const licFile = join(OUT, 'LICENSES.md');
  const BEGIN = '<!-- route:begin -->', END = '<!-- route:end -->';
  const block = [BEGIN, '## Lake route (src/route)', '', '| Asset | Used for | Author | Source | Licence tag |', '|---|---|---|---|---|', ...provenance, END].join('\n');
  let lic = readFileSync(licFile, 'utf8');
  const a = lic.indexOf(BEGIN), b = lic.indexOf(END);
  lic = a >= 0 && b > a ? lic.slice(0, a) + block + lic.slice(b + END.length) : `${lic.replace(/\s*$/, '')}\n\n${block}\n`;
  writeFileSync(licFile, lic);
}

main().catch((err) => {
  console.error('[route-assets]', err);
  process.exit(1);
});
