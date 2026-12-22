#!/usr/bin/env node
// Puts flora captures beside the owner's reference screenshots, for judging only.
//   node dev/flora/board.mjs <ours.png> <reference.jpg> [name] [--crop-ref x:y:w:h] [--crop-ours x:y:w:h]
// The references are somebody else's pictures: boards are written under test-results/look/flora/
// (ignored by git) and nowhere else.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const args = process.argv.slice(2);
const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const cropRef = val('--crop-ref');
const cropOurs = val('--crop-ours');
const [ours, ref, name] = args;
if (!ours || !ref) { console.error('usage: board.mjs <ours> <reference> [name]'); process.exit(1); }
const outDir = resolve('test-results/look/flora');
mkdirSync(outDir, { recursive: true });
const out = resolve(outDir, `${name ?? basename(ours).replace(/\.[a-z]+$/, '')}-vs-reference.jpg`);
const H = 720;
// crops are given as x:y:w:h; ffmpeg wants w:h:x:y
const ff = (crop) => { const [x, y, w, h] = crop.split(':'); return `${w}:${h}:${x}:${y}`; };
const chain = (i, crop) => `[${i}:v]${crop ? `crop=${ff(crop)},` : ''}scale=-2:${H}[v${i}]`;
execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', ours, '-i', ref, '-filter_complex', `${chain(0, cropOurs)};${chain(1, cropRef)};[v0][v1]hstack=inputs=2`, '-q:v', '3', out]);
console.log(out);
