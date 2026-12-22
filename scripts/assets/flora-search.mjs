#!/usr/bin/env node
/**
 * Flora asset search over a local Objaverse index (one JSON record per line: uid, name, tags,
 * faces, likes, thumbnail urls, glb size, shard) and contact sheets of the hits, so a species is
 * chosen by looking at it.
 *
 *   node scripts/assets/flora-search.mjs <name> --any "birch|betula" [--not "re"] [--all "re"]
 *        [--minFaces N] [--maxFaces N] [--top N] [--nameOnly] [--maxMb N] [--cols 6]
 *
 * Reads every *.ndjson under work/scout/models/data (override with FLORA_INDEX="a.ndjson,b.ndjson").
 * Writes work/flora/search/<name>.json and work/flora/sheets/<name>-NN.png.
 */
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = resolve(ROOT, 'work/flora');
const UA = { 'User-Agent': 'asset-fetch/1.0' };
const args = process.argv.slice(2);
const name = args.shift();
if (!name) { console.error('usage: flora-search.mjs <name> --any "regex" ...'); process.exit(1); }
const opt = {};
for (let i = 0; i < args.length; i++) {
  const k = args[i].replace(/^--/, '');
  if (k === 'nameOnly' || k === 'noSheet') opt[k] = true; else opt[k] = args[++i];
}
const re = (s) => (s ? new RegExp(s, 'i') : null);
const any = re(opt.any), all = re(opt.all), not = re(opt.not);
const minFaces = +(opt.minFaces ?? 0), maxFaces = +(opt.maxFaces ?? Infinity), top = +(opt.top ?? 48), maxMb = +(opt.maxMb ?? 400);
const indexDir = resolve(ROOT, 'work/scout/models/data');
const indexes = process.env.FLORA_INDEX ? process.env.FLORA_INDEX.split(',') : readdirSync(indexDir).filter((f) => f.endsWith('.ndjson')).map((f) => resolve(indexDir, f));

const hits = new Map();
for (const idx of indexes) {
  const rl = createInterface({ input: createReadStream(idx), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || (any && !any.test(line))) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const faces = r.faces ?? 0;
    if (faces < minFaces || faces > maxFaces) continue;
    if ((r.glb?.size ?? 0) > maxMb * 1e6) continue;
    const tags = (r.tags || []).join(' ');
    const hay = opt.nameOnly ? `${r.name} ${tags}` : `${r.name} ${tags} ${r.desc}`;
    if (any && !any.test(hay)) continue;
    if (all && !all.test(hay)) continue;
    if (not && not.test(`${r.name} ${tags} ${r.desc}`)) continue;
    hits.set(r.uid, r);
  }
}
const sel = [...hits.values()].sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0)).slice(0, top);
mkdirSync(resolve(WORK, 'search'), { recursive: true });
writeFileSync(resolve(WORK, `search/${name}.json`), JSON.stringify(sel, null, 1));
console.log(`${name}: ${hits.size} matches, kept ${sel.length}`);
sel.forEach((r, i) => console.log(`${String(i + 1).padStart(2)} ${r.uid} L${String(r.likes).padStart(5)} F${String(r.faces).padStart(8)} ${((r.glb?.size ?? 0) / 1e6).toFixed(1).padStart(6)}MB tex${r.glb?.tex ?? '?'}@${r.glb?.texMax ?? '?'} | ${r.name} | ${r.user}`));
if (opt.noSheet || sel.length === 0) process.exit(0);

// thumbnails (cached), then contact sheets
const thumbs = resolve(WORK, 'thumbs');
mkdirSync(thumbs, { recursive: true });
await Promise.all(sel.map(async (r) => {
  const f = resolve(thumbs, `${r.uid}.jpg`);
  if (existsSync(f)) return;
  for (const u of [r.t720, r.t1024].filter(Boolean)) {
    try { const res = await fetch(u, { headers: UA }); if (res.ok) { writeFileSync(f, Buffer.from(await res.arrayBuffer())); return; } } catch { /* next */ }
  }
}));
const { chromium } = await import('playwright');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const cols = +(opt.cols ?? 6), rows = +(opt.rows ?? 4), cell = +(opt.cell ?? 300), per = cols * rows;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
mkdirSync(resolve(WORK, 'sheets'), { recursive: true });
for (let p = 0; p * per < sel.length; p++) {
  const chunk = sel.slice(p * per, (p + 1) * per);
  const cells = chunk.map((r, i) => {
    const tf = resolve(thumbs, `${r.uid}.jpg`);
    const img = existsSync(tf) ? `<img src="data:image/jpeg;base64,${readFileSync(tf).toString('base64')}">` : '<div class="x">no preview</div>';
    const kf = r.faces >= 1000 ? Math.round(r.faces / 1000) + 'k' : r.faces;
    return `<div class="c">${img}<div class="l"><b>${p * per + i + 1}</b> ${esc((r.name || '').slice(0, 24))} · ${kf} · ${((r.glb?.size ?? 0) / 1e6).toFixed(0)}MB</div></div>`;
  }).join('');
  const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#111;color:#eee;font:12px -apple-system,Helvetica,Arial}
  .g{display:grid;grid-template-columns:repeat(${cols},${cell}px)}.c{position:relative;width:${cell}px;height:${Math.round(cell * 0.75)}px;overflow:hidden;border:1px solid #000;box-sizing:border-box}
  img{width:100%;height:100%;object-fit:cover}.x{padding:80px 0;text-align:center;color:#888}.l{position:absolute;left:0;bottom:0;right:0;background:rgba(0,0,0,.72);padding:2px 4px;white-space:nowrap;overflow:hidden}
  b{color:#ffd24a;font-size:14px}</style><div class="g">${cells}</div>`;
  const page = await browser.newPage({ viewport: { width: cols * cell, height: Math.ceil(chunk.length / cols) * Math.round(cell * 0.75) } });
  await page.setContent(html, { waitUntil: 'load' });
  const out = resolve(WORK, `sheets/${name}-${String(p + 1).padStart(2, '0')}.png`);
  await page.screenshot({ path: out });
  await page.close();
  console.log('sheet', out);
}
await browser.close();
