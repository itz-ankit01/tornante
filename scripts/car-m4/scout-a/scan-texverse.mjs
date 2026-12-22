#!/usr/bin/env node
/**
 * Scout A: scan the TexVerse metadata (YiboZhang2001/TexVerse on Hugging Face, public, not gated; 858,669
 * Sketchfab models with their glb paths) for BMW / M4 records. The 837 MB metadata.json is streamed from
 * stdin and never stored:
 *
 *   curl -sS -L -A 'asset-fetch/1.0' https://huggingface.co/datasets/YiboZhang2001/TexVerse/resolve/main/metadata.json \
 *     | PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/scout-a/scan-texverse.mjs
 *
 * Keeps every record whose name / tags / description mention BMW, M4, G82 or F82 and every record whose uid is
 * among the Sketchfab search hits. Writes work/car-m4/scout-a/data/texverse-hits.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA = resolve(ROOT, 'work/car-m4/scout-a/data');
const want = new Set();
for (const f of ['search-hits.json', 'search-hits-all.json']) {
  const p = resolve(DATA, f);
  if (existsSync(p)) for (const h of JSON.parse(readFileSync(p, 'utf8')).hits) want.add(h.uid);
}
// underscores count as separators: re-uploads are often named after a file ("bmw_m4_competition")
const RE = /bmw|bimmer|(?<![a-z0-9])m[\s_-]?4(?![a-z0-9])|(?<![a-z0-9])[gf]8[23](?![a-z0-9])|m4(?:competition|comp|csl|gts|coupe)/i;
const RE_M4 = /(?<![a-z0-9])m[\s_-]?4(?![a-z0-9])|(?<![a-z0-9])[gf]8[23](?![a-z0-9])|m4(?:competition|comp|csl|gts|coupe)|m4bmw|bmwm4/i;
const START = /^ {2}"([0-9a-f]{32})": \{\s*$/;
const END = /^ {2}\},?\s*$/;

const hits = [];
let scanned = 0;
let uid = null;
let buf = [];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (uid === null) {
    const m = START.exec(line);
    if (m) {
      uid = m[1];
      buf = ['{'];
    }
    continue;
  }
  if (END.test(line)) {
    scanned++;
    const text = buf.join('\n');
    if (want.has(uid) || RE.test(text)) {
      try {
        const rec = JSON.parse(text + '\n}');
        const head = `${rec.name ?? ''} ${(rec.tags ?? []).join(' ')}`;
        const all = `${head} ${rec.description ?? ''}`;
        if (want.has(uid) || RE.test(all)) {
          hits.push({ uid, ...rec, inSearch: want.has(uid), matchBmw: /bmw|bimmer/i.test(all), matchM4: RE_M4.test(all) });
        }
      } catch (e) {
        console.warn('parse failed', uid, e.message);
      }
    }
    uid = null;
    if (scanned % 100000 === 0) console.log(scanned, 'records,', hits.length, 'kept');
    continue;
  }
  buf.push(line);
}
mkdirSync(DATA, { recursive: true });
hits.sort((a, b) => (b.faceCount ?? 0) - (a.faceCount ?? 0));
writeFileSync(resolve(DATA, 'texverse-hits.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), scanned, hits }, null, 1) + '\n');
console.log('scanned', scanned, 'records;', hits.length, 'kept');
