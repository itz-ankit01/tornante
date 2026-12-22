#!/usr/bin/env node
/**
 * Fetches the source model of the player's car, the BMW M4 Competition (G82).
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-m4/fetch-m4.mjs
 *
 * Source: the Assetto Corsa car folder "as_bmw_m4_g82_manual" (model bmw_m4_g82.kn5; ui_car.json: name
 * M4_G82_TND, author Aaron_Kingston, version 1.0.2), a plain download from the Internet Archive.
 * It goes to work/car-m4/src/ (git ignores work/; the build never serves it). A copy an earlier step already
 * downloaded is reused when its checksum matches. Nothing in the archive is run: adapt_m4.py only reads
 * bmw_m4_g82.kn5 out of it.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, 'work/car-m4/src');

export const SOURCE = {
  title: 'M4_G82_TND (Assetto Corsa car folder as_bmw_m4_g82_manual, model bmw_m4_g82.kn5)',
  author: 'Aaron_Kingston (as written in the folder\'s ui/ui_car.json, version 1.0.2)',
  page: 'https://archive.org/details/as_bmw_m4_g82_manual_20260504',
  url: 'https://archive.org/download/as_bmw_m4_g82_manual_20260504/as_bmw_m4_g82_manual.zip',
  licenceTag: 'none stated',
  file: 'as_bmw_m4_g82_manual.zip',
  model: 'as_bmw_m4_g82_manual/bmw_m4_g82.kn5',
  bytes: 89787434,
  sha256: '1511d0b98eb8686fae6a28d608188925617b8921f5ce95d15b576bfed4aa2bf8',
};

/** copies of the same archive that earlier steps of this work left behind */
const EARLIER = ['work/car-m4/b20-ac-as-bmw-m4-g82-manual/as_bmw_m4_g82_manual.zip'];

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function good(path) {
  return existsSync(path) && statSync(path).size === SOURCE.bytes && (await sha256(path)) === SOURCE.sha256;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const target = resolve(OUT, SOURCE.file);
  if (!(await good(target))) {
    let reused = false;
    for (const rel of EARLIER) {
      const earlier = resolve(ROOT, rel);
      if (await good(earlier)) {
        copyFileSync(earlier, target);
        console.log('reused', rel);
        reused = true;
        break;
      }
    }
    if (!reused) {
      console.log('downloading', SOURCE.url);
      const response = await fetch(SOURCE.url, { headers: { 'User-Agent': 'asset-fetch/1.0' }, redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
      if (!(await good(target))) throw new Error(`checksum mismatch for ${target}: expected sha256 ${SOURCE.sha256}`);
    }
  }
  writeFileSync(resolve(OUT, 'SOURCE.json'), JSON.stringify({ ...SOURCE, fetched: new Date().toISOString().slice(0, 10) }, null, 2) + '\n');
  console.log('ok', target, SOURCE.bytes, 'bytes, sha256', SOURCE.sha256);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
