#!/usr/bin/env node
/**
 * Scout A: query the Objaverse-XL listing (allenai/objaverse-xl on Hugging Face) through the public
 * datasets-server full-text search (no login, no key) and keep every row whose file name or metadata
 * looks like a BMW M4. The listing covers GitHub, Thingiverse, Smithsonian and Sketchfab (= Objaverse 1.0).
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/scout-a/xl-search.mjs
 *
 * Writes work/car-m4/scout-a/data/xl/xl-hits.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-a/data/xl');
const UA = { 'User-Agent': 'asset-fetch/1.0', Accept: 'application/json' };
const QUERIES = ['bmw', 'm4', 'bmwm4', 'm4competition', 'g82', 'f82', 'bmw_m4_competition', 'm4_coupe', 'm4_gts', 'm4_csl', 'bimmer'];
const MAX_ROWS = { m4: 12000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function page(query, offset) {
  const u = new URL('https://datasets-server.huggingface.co/search');
  u.searchParams.set('dataset', 'allenai/objaverse-xl');
  u.searchParams.set('config', 'default');
  u.searchParams.set('split', 'train');
  u.searchParams.set('query', query);
  u.searchParams.set('offset', String(offset));
  u.searchParams.set('length', '100');
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(90000) });
      if (r.status === 429 || r.status >= 500) {
        await sleep(4000 * (attempt + 1));
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(3000 * (attempt + 1));
    }
  }
  throw new Error('gave up');
}

const RE_M4 = /(^|[^a-z0-9])m[\s_-]?4([^a-z0-9]|$)|bmw[\s_-]?m4|m4[\s_-]?(competition|coupe|gts|csl|g82|f82)|g82|f82/i;
const RE_BMW = /bmw|bimmer|g82|f82/i;
const rows = new Map();
const log = [];
mkdirSync(OUT, { recursive: true });

for (const q of QUERIES) {
  let offset = 0;
  let total = null;
  let kept = 0;
  let seen = 0;
  const cap = MAX_ROWS[q] ?? 20000;
  for (;;) {
    let j;
    try {
      j = await page(q, offset);
    } catch (e) {
      console.warn('failed', q, offset, e.message);
      break;
    }
    total = j.num_rows_total ?? total;
    const got = j.rows ?? [];
    if (!got.length) break;
    for (const r of got) {
      seen++;
      const row = r.row;
      const meta = typeof row.metadata === 'string' ? row.metadata : JSON.stringify(row.metadata ?? {});
      const text = `${decodeURIComponent(String(row.fileIdentifier ?? '').replace(/%(?![0-9a-f]{2})/gi, '%25'))} ${meta}`;
      const isM4 = RE_M4.test(text);
      const isBmw = RE_BMW.test(text);
      if (!(isM4 && (isBmw || /car|coupe|vehicle|auto|racing|drift/i.test(text)))) continue;
      const key = `${row.fileIdentifier}`;
      if (!rows.has(key)) {
        rows.set(key, {
          fileIdentifier: row.fileIdentifier,
          source: row.source,
          licence: row.license,
          fileType: row.fileType,
          sha256: row.sha256,
          metadata: meta.slice(0, 600),
          isBmw,
          queries: [q],
        });
        kept++;
      } else if (!rows.get(key).queries.includes(q)) rows.get(key).queries.push(q);
    }
    offset += got.length;
    if (offset >= (total ?? 0) || offset >= cap) break;
    await sleep(150);
  }
  log.push({ q, total, seen, kept });
  console.log(`${q}: total ${total}, seen ${seen}, new matches ${kept}; matches so far ${rows.size}`);
  writeFileSync(resolve(OUT, 'xl-hits.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), log, rows: [...rows.values()] }, null, 1) + '\n');
}
console.log('wrote xl-hits.json', rows.size);
