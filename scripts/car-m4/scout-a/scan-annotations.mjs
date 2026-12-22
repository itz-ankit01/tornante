#!/usr/bin/env node
/**
 * Scout A: scan the Objaverse 1.0 annotations (allenai/objaverse on Hugging Face, metadata/000-000 .. 000-159)
 * for every record whose name, tags or description mention BMW / M4 / G82 / F82, independent of what the
 * Sketchfab search returns today (a model deleted from Sketchfab since the crawl is still mirrored).
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/scout-a/scan-annotations.mjs
 *
 * No login, no key. Nothing downloaded is executed: the files are gunzipped and JSON.parsed in memory.
 * Writes work/car-m4/scout-a/data/objaverse-annotation-hits.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA = resolve(ROOT, 'work/car-m4/scout-a/data');
const UA = { 'User-Agent': 'asset-fetch/1.0' };
const BASE = 'https://huggingface.co/datasets/allenai/objaverse/resolve/main/';
const CONCURRENCY = 6;

// underscores count as separators: re-uploads are often named after a file ("bmw_m4_competition")
const RE_BMW = /bmw|bimmer/i;
const RE_M4 = /(?<![a-z0-9])m[\s_-]?4(?![a-z0-9])|(?<![a-z0-9])[gf]8[23](?![a-z0-9])|m4(?:competition|comp|csl|gts|coupe)/i;
const RE_CAR = /car|coupe|competition|csl|gts|vehicle|auto|sport|drift|racing|wheel/i;

function flat(rec) {
  return {
    uid: rec.uid,
    name: rec.name,
    user: rec.user?.username ?? null,
    userDisplay: rec.user?.displayName ?? null,
    profileUrl: rec.user?.profileUrl ?? null,
    viewerUrl: rec.viewerUrl ?? null,
    licence: rec.license ?? null,
    isDownloadable: rec.isDownloadable ?? null,
    publishedAt: rec.publishedAt ?? null,
    faceCount: rec.faceCount ?? null,
    vertexCount: rec.vertexCount ?? null,
    viewCount: rec.viewCount ?? null,
    likeCount: rec.likeCount ?? null,
    animationCount: rec.animationCount ?? null,
    glbBytes: rec.archives?.glb?.size ?? null,
    glbFaces: rec.archives?.glb?.faceCount ?? null,
    glbTextures: rec.archives?.glb?.textureCount ?? null,
    glbTexMax: rec.archives?.glb?.textureMaxResolution ?? null,
    tags: (rec.tags ?? []).map((t) => t.name),
    categories: (rec.categories ?? []).map((c) => c.name),
    description: rec.description ?? '',
    thumb: (rec.thumbnails?.images ?? []).slice().sort((a, b) => b.width - a.width)[0]?.url ?? null,
  };
}

async function fetchBuf(url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch(url, { headers: UA, redirect: 'follow' });
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (attempt === 4) throw e;
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
    }
  }
  throw new Error(`gave up: ${url}`);
}

const files = [];
for (let i = 0; i < 160; i++) files.push(`metadata/000-${String(i).padStart(3, '0')}.json.gz`);

const hits = [];
let scanned = 0;
let done = 0;
const failed = [];

async function worker() {
  for (;;) {
    const f = files.shift();
    if (!f) return;
    try {
      const gz = await fetchBuf(BASE + f);
      const json = JSON.parse(gunzipSync(gz).toString('utf8'));
      for (const uid of Object.keys(json)) {
        const rec = json[uid];
        scanned++;
        const tags = (rec.tags ?? []).map((t) => t.name).join(' ');
        const head = `${rec.name ?? ''} ${tags}`;
        const all = `${head} ${rec.description ?? ''}`;
        const bmw = RE_BMW.test(all);
        const m4 = RE_M4.test(head);
        const cats = (rec.categories ?? []).map((c) => c.name).join(' ');
        if (bmw || (m4 && (/car|vehicle/i.test(cats) || RE_CAR.test(all)))) {
          const o = flat(rec);
          o.shard = f;
          o.matchBmw = bmw;
          o.matchM4 = RE_M4.test(all);
          hits.push(o);
        }
      }
    } catch (e) {
      failed.push({ f, error: String(e.message ?? e) });
    }
    done++;
    if (done % 10 === 0) console.log(`${done}/160 shards, ${scanned} records, ${hits.length} hits`);
  }
}

mkdirSync(DATA, { recursive: true });
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
hits.sort((a, b) => (b.faceCount ?? 0) - (a.faceCount ?? 0));
writeFileSync(
  resolve(DATA, 'objaverse-annotation-hits.json'),
  JSON.stringify({ fetchedAt: new Date().toISOString(), scanned, failed, hits }, null, 1) + '\n',
);
console.log('scanned', scanned, 'records;', hits.length, 'hits;', failed.length, 'failed shards');
