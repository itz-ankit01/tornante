#!/usr/bin/env node
/**
 * Scout A: list (and optionally extract) the images embedded in a glb, with the materials that use each one.
 *   node scripts/car-m4/scout-a/glb-images.mjs <model.glb> [--extract <dir>]
 * Read-only on the glb; nothing in it is executed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const file = process.argv[2];
const ex = process.argv.includes('--extract') ? resolve(process.argv[process.argv.indexOf('--extract') + 1]) : null;
const buf = readFileSync(file);
if (buf.subarray(0, 4).toString('latin1') !== 'glTF') throw new Error('not a glb');
const jsonLen = buf.readUInt32LE(12);
const g = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const binStart = 20 + jsonLen + 8;

function dims(b, mime) {
  if (mime === 'image/png' || b.subarray(1, 4).toString('latin1') === 'PNG') return [b.readUInt32BE(16), b.readUInt32BE(20), 'png'];
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o < b.length) {
      if (b[o] !== 0xff) break;
      const m = b[o + 1];
      const len = b.readUInt16BE(o + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(o + 7), b.readUInt16BE(o + 5), 'jpg'];
      o += 2 + len;
    }
    return [0, 0, 'jpg'];
  }
  if (b.subarray(8, 12).toString('latin1') === 'WEBP') return [0, 0, 'webp'];
  return [0, 0, 'bin'];
}

const uses = new Map();
const note = (tex, what) => {
  if (!tex) return;
  const img = g.textures?.[tex.index]?.source ?? g.textures?.[tex.index]?.extensions?.EXT_texture_webp?.source;
  if (img == null) return;
  if (!uses.has(img)) uses.set(img, []);
  uses.get(img).push(what);
};
for (const m of g.materials ?? []) {
  const p = m.pbrMetallicRoughness ?? {};
  note(p.baseColorTexture, `${m.name}:base`);
  note(p.metallicRoughnessTexture, `${m.name}:mr`);
  note(m.normalTexture, `${m.name}:normal`);
  note(m.occlusionTexture, `${m.name}:ao`);
  note(m.emissiveTexture, `${m.name}:emissive`);
}
if (ex) mkdirSync(ex, { recursive: true });
(g.images ?? []).forEach((im, i) => {
  if (im.bufferView == null) {
    console.log(i, 'external', im.uri);
    return;
  }
  const bv = g.bufferViews[im.bufferView];
  const b = buf.subarray(binStart + (bv.byteOffset ?? 0), binStart + (bv.byteOffset ?? 0) + bv.byteLength);
  const [w, h, ext] = dims(b, im.mimeType);
  console.log(String(i).padStart(3), `${w}x${h}`.padEnd(10), ext, String(bv.byteLength).padStart(9), (im.name ?? '').slice(0, 40).padEnd(40), (uses.get(i) ?? []).join(', ').slice(0, 150));
  if (ex) writeFileSync(resolve(ex, `img${String(i).padStart(2, '0')}.${ext}`), b);
});
