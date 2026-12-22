#!/usr/bin/env node
/**
 * Scout A: fetch candidate glbs from the public TexVerse mirror on Hugging Face (no login, no key, not gated).
 * 2K / 4K / 8K texture variants live in YiboZhang2001/TexVerse, the 1K variants in YiboZhang2001/TexVerse-1K.
 *
 *   node scripts/car-m4/scout-a/fetch-texverse.mjs --sizes <uid> [...]     # HEAD only: list every variant and its size
 *   node scripts/car-m4/scout-a/fetch-texverse.mjs [--res 1k|2k|4k|8k] <uid> [...]   # download (best variant by default)
 *
 * Each model lands in its own folder work/car-m4/scout-a/dl-tv/<uid>/<uid>_<res>.glb; nothing downloaded is
 * executed. Appends to work/car-m4/scout-a/data/downloads-texverse.json (url, bytes, sha256, glb header check).
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const A = resolve(ROOT, 'work/car-m4/scout-a');
const UA = { 'User-Agent': 'asset-fetch/1.0' };
const REPO = { '1k': 'YiboZhang2001/TexVerse-1K', '2k': 'YiboZhang2001/TexVerse', '4k': 'YiboZhang2001/TexVerse', '8k': 'YiboZhang2001/TexVerse' };
const ORDER = ['8k', '4k', '2k', '1k'];

const args = process.argv.slice(2);
const sizesOnly = args.includes('--sizes');
const wantRes = args.includes('--res') ? args[args.indexOf('--res') + 1] : null;
const uids = args.filter((a) => /^[0-9a-f]{32}$/.test(a));
const meta = new Map(JSON.parse(readFileSync(resolve(A, 'data/texverse-hits.json'), 'utf8')).hits.map((h) => [h.uid, h]));
const logPath = resolve(A, 'data/downloads-texverse.json');
const log = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : {};

const resOf = (p) => /glbs_(\dk)\//.exec(p)?.[1];
const urlOf = (p) => `https://huggingface.co/datasets/${REPO[resOf(p)]}/resolve/main/${p}`;

for (const uid of uids) {
  const m = meta.get(uid);
  if (!m) {
    console.error('not in texverse-hits.json:', uid);
    continue;
  }
  const variants = (m.glb_paths ?? []).slice().sort((a, b) => ORDER.indexOf(resOf(a)) - ORDER.indexOf(resOf(b)));
  if (sizesOnly) {
    const out = [];
    for (const p of variants) {
      const r = await fetch(urlOf(p), { method: 'HEAD', headers: UA, redirect: 'follow' });
      out.push(`${resOf(p)} ${r.ok ? (Number(r.headers.get('content-length')) / 1e6).toFixed(1) + ' MB' : 'HTTP ' + r.status}`);
    }
    console.log(uid, `"${m.name}"`, m.user, '|', out.join(', '));
    continue;
  }
  const p = wantRes ? variants.find((v) => resOf(v) === wantRes) : variants[0];
  if (!p) {
    console.error('no such variant for', uid, variants.map(resOf));
    continue;
  }
  const url = urlOf(p);
  const dir = resolve(A, 'dl-tv', uid);
  const file = resolve(dir, p.split('/').pop());
  if (!existsSync(file)) {
    const r = await fetch(url, { headers: UA, redirect: 'follow' });
    if (!r.ok) {
      console.error('HTTP', r.status, url);
      log[`${uid}:${resOf(p)}`] = { url, error: `HTTP ${r.status}` };
      continue;
    }
    mkdirSync(dir, { recursive: true });
    await pipeline(Readable.fromWeb(r.body), createWriteStream(file + '.part'));
    const fs = await import('node:fs');
    fs.renameSync(file + '.part', file);
  }
  const buf = readFileSync(file);
  const okGlb = buf.subarray(0, 4).toString('latin1') === 'glTF' && buf.readUInt32LE(8) === buf.length;
  let asset = null;
  if (okGlb) {
    try {
      asset = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8')).asset ?? null;
    } catch {
      asset = null;
    }
  }
  log[`${uid}:${resOf(p)}`] = {
    uid,
    res: resOf(p),
    url,
    file: file.slice(ROOT.length + 1),
    bytes: statSync(file).size,
    sha256: createHash('sha256').update(buf).digest('hex'),
    okGlb,
    asset,
    texverse: { name: m.name, user: m.user, user_display: m.user_display, license: m.license, faceCount: m.faceCount, max_texture: m.max_texture, pbrType: m.pbrType },
    fetchedAt: new Date().toISOString(),
  };
  console.log(uid, resOf(p), (buf.length / 1e6).toFixed(1), 'MB', okGlb ? 'glb ok' : 'NOT a whole glb', JSON.stringify(asset?.extras ?? {}).slice(0, 260));
  writeFileSync(logPath, JSON.stringify(log, null, 1) + '\n');
}
if (!sizesOnly) writeFileSync(logPath, JSON.stringify(log, null, 1) + '\n');
