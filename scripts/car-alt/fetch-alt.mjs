#!/usr/bin/env node
/**
 * Downloads the source model of the ALTERNATIVE car and the licence evidence for it.
 * No login, no API key: the model comes from the public Objaverse dataset mirror on Hugging Face,
 * the licence metadata from Sketchfab's public Data API.
 *
 *   PATH="$PWD/tools/node/bin:$PATH" node scripts/car-alt/fetch-alt.mjs
 *
 * Source: "Selva Hypercar concept by Max Hordin 2019" by Max Hordin — CC BY 4.0.
 * Writes public/assets/car/alt/src/ (the raw download; NOT meant to be served — see alt/README.md).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, 'public/assets/car/alt/src');
const UA = { 'User-Agent': 'asset-fetch/1.0' };

export const SOURCE = {
  uid: 'e426a6e57b364b3fa6c29775c72cac05',
  title: 'Selva Hypercar concept by Max Hordin 2019',
  author: 'Max Hordin',
  authorUrl: 'https://sketchfab.com/maxhordin',
  page: 'https://sketchfab.com/3d-models/selva-hypercar-concept-by-max-hordin-2019-e426a6e57b364b3fa6c29775c72cac05',
  licence: 'CC-BY-4.0',
  licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
  // Objaverse 1.0 (Allen Institute for AI) redistributes the Sketchfab glb under the model's own licence.
  glbUrl: 'https://huggingface.co/datasets/allenai/objaverse/resolve/main/glbs/000-147/e426a6e57b364b3fa6c29775c72cac05.glb',
  glbFile: 'selva-hypercar-concept.glb',
  sha256: '3ed8af35f62ede6ab99987f50b69bef867d62c732021592df813d6dba465ef2e',
  bytes: 37689904,
  metaApi: 'https://api.sketchfab.com/v3/models/e426a6e57b364b3fa6c29775c72cac05',
};

async function main() {
  mkdirSync(OUT, { recursive: true });
  const glbPath = resolve(OUT, SOURCE.glbFile);
  let buf = existsSync(glbPath) ? readFileSync(glbPath) : null;
  if (!buf || createHash('sha256').update(buf).digest('hex') !== SOURCE.sha256) {
    console.log('downloading', SOURCE.glbUrl);
    const r = await fetch(SOURCE.glbUrl, { headers: UA, redirect: 'follow' });
    if (!r.ok) throw new Error(`download failed: HTTP ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
    const sum = createHash('sha256').update(buf).digest('hex');
    if (sum !== SOURCE.sha256) throw new Error(`sha256 mismatch: got ${sum}`);
    writeFileSync(glbPath, buf);
  }
  console.log('ok', glbPath, buf.length, 'bytes, sha256', SOURCE.sha256);

  // Licence evidence 1: the glb's own embedded metadata (asset.extras written by Sketchfab's exporter).
  const jsonLen = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  // Licence evidence 2: Sketchfab's public Data API record for the model.
  let api = null;
  try {
    const r = await fetch(SOURCE.metaApi, { headers: UA });
    if (r.ok) {
      const j = await r.json();
      api = {
        fetchedAt: new Date().toISOString(),
        uid: j.uid,
        name: j.name,
        viewerUrl: j.viewerUrl,
        user: { username: j.user?.username, displayName: j.user?.displayName, profileUrl: j.user?.profileUrl },
        license: j.license,
        isDownloadable: j.isDownloadable,
        publishedAt: j.publishedAt,
        faceCount: j.faceCount,
        vertexCount: j.vertexCount,
        description: j.description,
        tags: (j.tags ?? []).map((t) => t.name),
      };
    }
  } catch (e) {
    console.warn('sketchfab api not reachable:', e.message);
  }
  const evidence = { source: SOURCE, glbAsset: gltf.asset, sketchfabApi: api };
  writeFileSync(resolve(OUT, 'licence-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log('wrote licence-evidence.json; glb asset.extras =', JSON.stringify(gltf.asset?.extras));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
