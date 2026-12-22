#!/usr/bin/env node
/**
 * Scout A: fetch candidate glbs from the public Objaverse 1.0 mirror on Hugging Face (no login, no key).
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/scout-a/fetch.mjs <uid> [<uid> ...]
 *
 * Each model lands in its own folder work/car-m4/scout-a/dl/<uid>/<uid>.glb; nothing downloaded is executed.
 * Appends to work/car-m4/scout-a/data/downloads.json (url, bytes, sha256, glb header check).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const A = resolve(ROOT, 'work/car-m4/scout-a');
const UA = { 'User-Agent': 'asset-fetch/1.0' };
const BASE = 'https://huggingface.co/datasets/allenai/objaverse/resolve/main/';

const paths = JSON.parse(gunzipSync(readFileSync(resolve(A, 'index/objaverse-paths/object-paths.json.gz'))).toString('utf8'));
const logPath = resolve(A, 'data/downloads.json');
const log = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : {};

for (const uid of process.argv.slice(2)) {
  if (!/^[0-9a-f]{32}$/.test(uid)) {
    console.error('not a uid:', uid);
    continue;
  }
  const rel = paths[uid];
  if (!rel) {
    console.error('not in Objaverse:', uid);
    log[uid] = { inObjaverse: false };
    continue;
  }
  const dir = resolve(A, 'dl', uid);
  const file = resolve(dir, `${uid}.glb`);
  const url = BASE + rel;
  let buf;
  if (existsSync(file)) {
    buf = readFileSync(file);
  } else {
    const r = await fetch(url, { headers: UA, redirect: 'follow' });
    if (!r.ok) {
      console.error('HTTP', r.status, url);
      log[uid] = { inObjaverse: true, url, error: `HTTP ${r.status}` };
      continue;
    }
    buf = Buffer.from(await r.arrayBuffer());
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, buf);
  }
  const magic = buf.subarray(0, 4).toString('latin1');
  const okGlb = magic === 'glTF' && buf.readUInt32LE(8) === buf.length;
  let asset = null;
  if (okGlb) {
    const jsonLen = buf.readUInt32LE(12);
    try {
      asset = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8')).asset ?? null;
    } catch {
      asset = null;
    }
  }
  log[uid] = {
    inObjaverse: true,
    url,
    file: file.slice(ROOT.length + 1),
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
    okGlb,
    asset,
    fetchedAt: new Date().toISOString(),
  };
  console.log(uid, buf.length, 'bytes', okGlb ? 'glb ok' : `NOT a whole glb (magic ${JSON.stringify(magic)})`, JSON.stringify(asset?.extras ?? {}));
}
writeFileSync(logPath, JSON.stringify(log, null, 1) + '\n');
