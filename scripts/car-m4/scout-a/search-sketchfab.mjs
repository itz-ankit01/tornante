#!/usr/bin/env node
/**
 * Scout A: search Sketchfab's public Data API (no login, no key) for BMW M4 models.
 * Every hit counts: no licence filter, no "downloadable" filter (a model that has been switched off
 * since the Objaverse crawl is still mirrored there), several sort orders to get past result caps.
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/scout-a/search-sketchfab.mjs
 *
 * Writes work/car-m4/scout-a/data/search-hits-all.json (every hit, de-duplicated by uid).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA = resolve(ROOT, 'work/car-m4/scout-a/data');
const UA = { 'User-Agent': 'asset-fetch/1.0', Accept: 'application/json' };

const QUERIES = [
  'bmw m4 competition',
  'bmw m4',
  'm4 g82',
  'bmw g82',
  'g82',
  'bmw m4 2021',
  'bmw m4 2022',
  'bmw m4 2020',
  'bmw m4 2023',
  'bmw m4 2024',
  'bmw m4 2025',
  'bmw m4 coupe',
  'm4 competition',
  'm4 coupe',
  'm4 csl',
  'bmw m4 csl',
  'bmw m4 f82',
  'bmw f82',
  'm4 f82',
  'f82',
  'bmw m4 gts',
  'bmw m4 cs',
  'bmw m4 2014',
  'bmw m4 2015',
  'bmw m4 2016',
  'bmw m4 2017',
  'bmw m4 2018',
  'bmw m4 2019',
  'bmw m4 g82 competition',
  'bmw m4 free',
  'bmw m4 car',
  'bmw m4 interior',
  'bmw m4 low poly',
  'bmwm4',
  'bmw_m4',
  'bmw-m4',
  'm4 bmw',
  'm4',
  'bmw 4 series',
  'bmw m440i',
  'bmw g22',
  'bmw m3 g80',
  'bmw coupe',
  'bmw sport car',
  'bmw',
];
/** M4-specific queries are paged to exhaustion; the broad ones are capped. */
const BROAD = new Set(['m4', 'bmw', 'bmw coupe', 'bmw sport car', 'bmw 4 series', 'bmw m3 g80', 'bmw m440i', 'bmw g22']);
const SORTS = [null, '-likeCount', '-viewCount', '-publishedAt', 'publishedAt'];
const PAGE = 24;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 0; attempt < 7; attempt++) {
    let r;
    try {
      r = await fetch(url, { headers: UA });
    } catch (e) {
      await sleep(2500 * (attempt + 1));
      continue;
    }
    if (r.status === 429) {
      const wait = Number(r.headers.get('retry-after') ?? 0) * 1000 || 5000 * (attempt + 1);
      console.warn('429, waiting', wait, 'ms');
      await sleep(wait);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    return r.json();
  }
  throw new Error(`rate limited: ${url}`);
}

const hits = new Map();
const log = [];
mkdirSync(DATA, { recursive: true });

function save() {
  const out = { fetchedAt: new Date().toISOString(), queries: log, hits: [...hits.values()] };
  writeFileSync(resolve(DATA, 'search-hits-all.json'), JSON.stringify(out, null, 1) + '\n');
}

for (const q of QUERIES) {
  for (const sort of SORTS) {
    if (BROAD.has(q) && sort !== null && sort !== 'publishedAt') continue;
    let url = `https://api.sketchfab.com/v3/search?type=models&count=${PAGE}&q=${encodeURIComponent(q)}${sort ? `&sort_by=${sort}` : ''}`;
    const maxPages = BROAD.has(q) ? 40 : 60;
    let n = 0;
    let pages = 0;
    let fresh = 0;
    while (url && pages < maxPages) {
      let j;
      try {
        j = await getJson(url);
      } catch (e) {
        console.warn('failed', url, e.message);
        break;
      }
      pages++;
      for (const r of j.results ?? []) {
        n++;
        let rec = hits.get(r.uid);
        if (!rec) {
          fresh++;
          rec = {
            uid: r.uid,
            name: r.name,
            user: r.user?.username,
            userDisplay: r.user?.displayName,
            profileUrl: r.user?.profileUrl,
            viewerUrl: r.viewerUrl,
            licenceLabel: r.license?.label ?? null,
            isDownloadable: r.isDownloadable,
            publishedAt: r.publishedAt,
            createdAt: r.createdAt,
            faceCount: r.faceCount,
            vertexCount: r.vertexCount,
            viewCount: r.viewCount,
            likeCount: r.likeCount,
            animationCount: r.animationCount,
            glbBytes: r.archives?.glb?.size ?? null,
            glbFaces: r.archives?.glb?.faceCount ?? null,
            glbTextures: r.archives?.glb?.textureCount ?? null,
            glbTexMax: r.archives?.glb?.textureMaxResolution ?? null,
            sourceBytes: r.archives?.source?.size ?? null,
            tags: (r.tags ?? []).map((t) => t.name),
            categories: (r.categories ?? []).map((c) => c.name),
            description: r.description,
            thumb: (r.thumbnails?.images ?? []).slice().sort((a, b) => b.width - a.width)[0]?.url ?? null,
            queries: [],
          };
          hits.set(r.uid, rec);
        }
        const tag = `${q}${sort ? `|${sort}` : ''}`;
        if (!rec.queries.includes(tag)) rec.queries.push(tag);
      }
      url = j.next ?? null;
      await sleep(300);
    }
    log.push({ q, sort, results: n, pages, fresh });
    console.log(`${q}${sort ? ` [${sort}]` : ''}: ${n} results / ${pages} pages, ${fresh} new; unique so far ${hits.size}`);
    save();
  }
}
save();
console.log('wrote search-hits-all.json', hits.size, 'unique models');
