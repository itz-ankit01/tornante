#!/usr/bin/env node
/**
 * Scout B: download one model file from a public GitHub repository (or any direct URL) into its own
 * new folder under work/car-m4/, pinned to the commit the tree listing saw, and record where it came from.
 * Generic User-Agent, no credentials, nothing executed.
 *
 *   node scripts/car-m4/scout-b/fetch.mjs <folder-slug> <owner/repo:path | https://url> [more paths from the same repo ...]
 *
 * Writes work/car-m4/<folder-slug>/<basename> and work/car-m4/<folder-slug>/SOURCE.json.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WORK = resolve(ROOT, 'work/car-m4');
const BARE = resolve(WORK, 'scout-b/_leads/bare');
const UA = { 'User-Agent': 'asset-fetch/1.0' };
const [slug, ...specs] = process.argv.slice(2);
if (!slug || !specs.length || /[^a-z0-9._-]/.test(slug)) throw new Error('usage: fetch.mjs <folder-slug> <owner/repo:path | url> ...');
const dir = resolve(WORK, slug);
mkdirSync(dir, { recursive: true });
const srcPath = resolve(dir, 'SOURCE.json');
const record = existsSync(srcPath) ? JSON.parse(readFileSync(srcPath, 'utf8')) : { files: [] };

async function download(url, out) {
  const r = await fetch(url, { headers: UA, redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(out));
  return r.url;
}
function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

for (const spec of specs) {
  let urls;
  let meta;
  if (/^https?:\/\//.test(spec)) {
    urls = [spec];
    meta = { url: spec };
  } else {
    const m = /^([^:]+):(.+)$/.exec(spec);
    if (!m) throw new Error(`bad spec ${spec}`);
    const [, repo, path] = m;
    const bare = resolve(BARE, repo.replace('/', '__') + '.git');
    let sha = 'HEAD';
    if (existsSync(bare)) sha = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const p = path.split('/').map(encodeURIComponent).join('/');
    urls = [`https://raw.githubusercontent.com/${repo}/${sha}/${p}`, `https://media.githubusercontent.com/media/${repo}/${sha}/${p}`];
    meta = { repo, path, commit: sha, page: `https://github.com/${repo}/blob/${sha}/${p}` };
  }
  const out = resolve(dir, basename(decodeURIComponent(new URL(urls[0]).pathname)));
  let used = urls[0];
  await download(urls[0], out);
  if (urls[1] && statSync(out).size < 400 && readFileSync(out, 'utf8').startsWith('version https://git-lfs')) {
    used = urls[1];
    await download(urls[1], out);
  }
  const bytes = statSync(out).size;
  const entry = { ...meta, download_url: used, file: basename(out), bytes, sha256: sha256(out), fetched: new Date().toISOString() };
  record.files = record.files.filter((f) => f.file !== entry.file).concat(entry);
  writeFileSync(srcPath, JSON.stringify(record, null, 2) + '\n');
  console.log(`${slug}/${entry.file}  ${(bytes / 1e6).toFixed(1)} MB  ${used}`);
}
