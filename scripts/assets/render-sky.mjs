#!/usr/bin/env node
// Photographed skies for the render lane: fetch, prepare and measure.
//
//   node scripts/assets/render-sky.mjs fetch [id]          download and prepare a sky from the table below
//   node scripts/assets/render-sky.mjs suggest [id]        rewrite only the library's suggestions (sun, dome exposure, grade, look)
//                                                          from the table below, without preparing the images again
//   node scripts/assets/render-sky.mjs sun <file.hdr> [--rotation <deg>] [--azimuth <deg>]
//                                                          where the sun is in any HDR, and the SceneData values that agree with it
//
// `fetch` writes, for a sky <id>:
//   public/assets/sky/<id>_dome_4k.webp, _8k.webp   the visible dome: the part of the panorama above −6°, with whatever
//                                                   stood on the photographer's horizon painted out, 8-bit sRGB of radiance / range
//   public/assets/hdri/<id>_1k.hdr                  the same sky for image-based lighting
//   src/render/sky-library.json                     what the renderer needs to know about the two (crop, range, sun)
// and its entries in public/assets/manifest.json and public/assets/LICENSES.md.
//
// Raw downloads stay in work/render/sky/raw/<id>/ (one new folder per sky; a copy already on disk
// with the right md5 is used instead, see `local`). Needs ffmpeg and cwebp on PATH. Generic User-Agent.
//
// The suggestions of a sky (`suggest` in the table) are the render lane's answer to "how is this
// sky lit and graded": a scene that picks the sky reads them from the library instead of repeating
// numbers (src/config/scene-lake.ts). suggestedSun's measured values (azimuth, elevation) come from
// the image; illuminance, colour and haze colour may be set by hand where the measurement is not
// what the eye wants (a clear low sun measures 8 times the sky, which no camera shows).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downsample, readHdr, writeHdr } from './render-hdr.mjs';
import { analyseSky, recommendSun, rotationForAzimuth } from '../../src/render/sky-analysis.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = join(ROOT, 'work/render/sky');
const RAW = join(WORK, 'raw');
/** cwebp quality of the dome images: a sky is all smooth gradients, which lower settings turn into blocks */
const DOME_QUALITY = Number(process.env.SKY_DOME_QUALITY ?? 96);
const PUBLIC = join(ROOT, 'public/assets');
const LIBRARY = join(ROOT, 'src/render/sky-library.json');
const USER_AGENT = 'Mozilla/5.0 (asset-fetch)';

/**
 * `skyline` lists what stands above the horizon in the photograph: [uFrom, uTo, elevationDeg].
 * Everything below that elevation in that span is replaced by a smooth continuation of the sky.
 * u is the panorama's horizontal coordinate, 0..1.
 */
const SKIES = {
  the_sky_is_on_fire: {
    name: 'The Sky Is On Fire',
    author: 'Greg Zaal',
    // the dusk mood's sky, the mood the game opens with again (lead, 2026-12-23 04:00): first load
    firstLoad: true,
    source: 'Poly Haven',
    page: 'https://polyhaven.com/a/the_sky_is_on_fire',
    licence: 'CC0 1.0',
    files: {
      '1k': { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/the_sky_is_on_fire_1k.hdr', md5: '61a167446d21d16fc68328475e889419' },
      '8k': { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/8k/the_sky_is_on_fire_8k.hdr', md5: '54f608a00a3ecbff4025fd96ef71f266' },
    },
    /** radiance that maps to 1.0 in the dome image (the few brighter texels come back from the HDR) */
    range: 8,
    cropBelowDeg: 6,
    skyline: [
      [0.0, 0.033, 10.5],
      [0.03, 0.107, 17.5],
      [0.105, 0.132, 6.5],
      [0.13, 0.193, 14.5],
      [0.19, 0.246, 18],
      [0.222, 0.24, 32.5],
      [0.243, 0.347, 15.5],
      [0.345, 0.373, 11],
      [0.371, 0.402, 12.5],
      [0.4, 0.427, 7.5],
      [0.425, 0.482, 4.5],
      [0.85, 0.935, 6.5],
      [0.932, 0.947, 13],
      [0.945, 1.0, 11.5],
    ],
    suggest: {
      // the round-1 evening: the values the lake's dusk was tuned with (scene-lake.ts UNSUGGESTED)
      sun: { elevationDeg: 5, illuminance: 5500, color: '#ffb46f', fogColor: '#ffc5bb' },
      domeExposure: 0,
      grade: { exposure: 0.7, contrast: 1.06, saturation: 1.04, warmth: 0.08 },
    },
  },
  // Pure skies: Poly Haven's versions of these with the ground replaced, so nothing stands on the
  // horizon and the skyline is empty.
  kloofendal_48d_partly_cloudy_puresky: {
    name: 'Kloofendal 48d Partly Cloudy (Pure Sky)',
    author: 'Greg Zaal, Jarod Guest',
    // the day mood's sky: loaded only when that mood is chosen (the game opens at dusk)
    firstLoad: false,
    source: 'Poly Haven',
    page: 'https://polyhaven.com/a/kloofendal_48d_partly_cloudy_puresky',
    licence: 'CC0 1.0',
    files: {
      '1k': {
        url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/kloofendal_48d_partly_cloudy_puresky_1k.hdr',
        md5: 'c69498687e876bf68d2a8b8a62234eb9',
        local: 'work/scout/polyhaven/downloads/hdr-1k/kloofendal_48d_partly_cloudy_puresky/kloofendal_48d_partly_cloudy_puresky_1k.hdr',
      },
      '8k': { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/8k/kloofendal_48d_partly_cloudy_puresky_8k.hdr', md5: '28091ec4839b564f57f780c316d6e9fd' },
    },
    // sky p99 2.0: the brightest cloud edges fit, the sun comes back from the HDR
    range: 6,
    cropBelowDeg: 6,
    skyline: [],
    suggest: {
      // judged on the lake beside the owner's game-01, game-06, game-07 and menu-01 (2026-12-23)
      sun: { illuminance: 30000, color: '#fff6e8', fogColor: '#bccbdb' },
      // the sky as bright as the scene's mid-tones suggest (net 0 with DOME_LOOK's -1)
      domeExposure: 1.0,
      // the evening's look made the day lime and yellow (chroma 2-3x the owner's frames): neutral
      // white balance (no automatic part under a blue sky, which warmed everything), less colour
      grade: { exposure: -0.35, contrast: 1.0, saturation: 0.82, warmth: 0 },
      look: { autoBalance: 0, vibrance: 1.0 },
    },
  },
  overcast_soil_puresky: {
    name: 'Overcast Soil (Pure Sky)',
    author: 'Sergej Majboroda, Jarod Guest',
    firstLoad: false,
    source: 'Poly Haven',
    page: 'https://polyhaven.com/a/overcast_soil_puresky',
    licence: 'CC0 1.0',
    files: {
      '1k': {
        url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/overcast_soil_puresky_1k.hdr',
        md5: '7fbca6264f4618a787092b9e1679a578',
        local: 'work/scout/polyhaven/downloads/hdr-1k/overcast_soil_puresky/overcast_soil_puresky_1k.hdr',
      },
      '8k': {
        url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/8k/overcast_soil_puresky_8k.hdr',
        md5: '26570377f6ce8eec5ee6d0d789527b6d',
        local: 'work/assets-src/sky-overcast/overcast_soil_puresky_8k.hdr',
      },
    },
    // no sun disc: the whole sky is within 5.1
    range: 6,
    cropBelowDeg: 6,
    skyline: [],
    suggest: {
      // The rain mood's sky (2026-12-23): heavy cloud, no sun. A bright patch in the cloud, not a
      // sun: a weak, cool key so that things still have a lit side and hardly a shadow. Darker,
      // cooler and greyer than the day: the light of a wet afternoon, the cloud a shade under white.
      sun: { illuminance: 2200, color: '#eef2f6', fogColor: '#a3abb3' },
      domeExposure: 0.1,
      // beside the owner's wet-road frame (game-01) the first rain was flat and grey: wet leaves are
      // dark and deep green, so a touch more contrast and colour
      grade: { exposure: 0.55, contrast: 1.09, saturation: 0.9, warmth: -0.08 },
      look: { autoBalance: 0.25, vibrance: 1.0, interiorStops: 0.5 },
    },
  },
  syferfontein_6d_clear_puresky: {
    name: 'Syferfontein 6d Clear (Pure Sky)',
    author: 'Greg Zaal, Jarod Guest',
    firstLoad: false,
    source: 'Poly Haven',
    page: 'https://polyhaven.com/a/syferfontein_6d_clear_puresky',
    licence: 'CC0 1.0',
    files: {
      '1k': {
        url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/syferfontein_6d_clear_puresky_1k.hdr',
        md5: '908b7b028f5db44f47960fd4a3f0138e',
        local: 'work/scout/polyhaven/downloads/hdr-1k/syferfontein_6d_clear_puresky/syferfontein_6d_clear_puresky_1k.hdr',
      },
      '8k': {
        url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/8k/syferfontein_6d_clear_puresky_8k.hdr',
        md5: 'f20867ec0e7702e310f91e52a1d7bdb2',
        local: 'work/assets-src/sky-golden/syferfontein_6d_clear_puresky_8k.hdr',
      },
    },
    // p99 4.1 is the glow round the low sun
    range: 12,
    cropBelowDeg: 6,
    skyline: [],
    suggest: {
      // measured, the sun is 8 times the sky (80 000 lux): the backlit leaves went lime and the haze
      // toward the sun burnt out. Judged on the lake (2026-12-23): golden, not yellow
      sun: { elevationDeg: 7, illuminance: 34000, color: '#ffd29a', fogColor: '#d8cfc4' },
      domeExposure: 0.3,
      grade: { exposure: 0, contrast: 1.04, saturation: 0.9, warmth: 0.1 },
      // the low sun stands in the windscreen: a smaller lift in the cabin keeps it from burning out
      look: { autoBalance: 0.2, vibrance: 1.0, interiorStops: 0.3 },
    },
  },
  // The night mood's sky: a clear night with the moon just risen over the horizon and the stars out.
  qwantani_moonrise_puresky: {
    name: 'Qwantani Moonrise (Pure Sky)',
    author: 'Greg Zaal, Jarod Guest',
    firstLoad: false,
    source: 'Poly Haven',
    page: 'https://polyhaven.com/a/qwantani_moonrise_puresky',
    licence: 'CC0 1.0',
    files: {
      '1k': { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/qwantani_moonrise_puresky_1k.hdr', md5: '8d4bec4de92078db61192f9caa7c2a72' },
      '8k': { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/8k/qwantani_moonrise_puresky_8k.hdr', md5: '8cc99b041b8e1a804143338799882d9b' },
    },
    // sky p99 4.0 is the glow round the moon (the photograph is exposed up: its numbers are not
    // night levels); the moon's disc comes back from the HDR
    range: 8,
    cropBelowDeg: 6,
    skyline: [],
    suggest: {
      // Night: the sky lights the land at a fortieth of an evening sky's light, so the car's
      // headlights, the lamps and the windows (all in the renderer's absolute units) carry the
      // picture; the exposure opens 3.4 stops to meet them (judged on the lake, 2026-12-23,
      // test-results/moods/tune-night1: at a twelfth the beams did not show on the road). The moon
      // is the key, 2.5 times the sky, cool, for shadows you can see on a clear night; measured it is
      // 6 times and warm.
      sun: { illuminance: 630, color: '#c6d3ef', fogColor: '#8aa0bd' },
      environment: 0.0255,
      // log2(0.0255) = -5.3 keeps the visible sky where its light is; +1.25 lifts it as a camera
      // that exposes for the road shows the stars and the glow over the horizon (net -5.05 with the
      // dome look's -1, against the +3.4 of the grade)
      domeExposure: -4.05,
      grade: { exposure: 3.4, contrast: 1.04, saturation: 0.72, warmth: -0.22 },
      // no automatic white balance: the blue of the night stays; a smaller lift in the cabin (the
      // instruments glow, the cabin is not daylit)
      look: { autoBalance: 0, vibrance: 1.0, interiorStops: 0.35 },
    },
  },
};

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function run(cmd, argv) {
  try {
    execFileSync(cmd, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(`${cmd} failed: ${error.stderr?.toString() ?? error.message}`);
  }
}

const md5 = (file) => createHash('md5').update(readFileSync(file)).digest('hex');

/**
 * The raw HDR of a sky at a resolution: a copy already on disk with the right md5 (the table's
 * `local`, or round 1's flat raw folder), else a download into the sky's own folder.
 */
async function rawFile(id, resolution) {
  const file = SKIES[id].files[resolution];
  const name = `${id}_${resolution}.hdr`;
  const candidates = [file.local ? join(ROOT, file.local) : null, join(RAW, name), join(RAW, id, name)].filter((p) => p !== null);
  for (const candidate of candidates) if (existsSync(candidate) && md5(candidate) === file.md5) return candidate;
  const dest = join(RAW, id, name);
  await download(file.url, dest, file.md5);
  return dest;
}

async function download(url, dest, expectedMd5) {
  if (existsSync(dest) && md5(dest) === expectedMd5) return;
  mkdirSync(dirname(dest), { recursive: true });
  console.log(`  downloading ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  const got = md5(dest);
  if (got !== expectedMd5) throw new Error(`${dest}: md5 ${got}, expected ${expectedMd5}`);
}

// ---------------------------------------------------------------------------------------------
// Painting out the photographer's horizon
// ---------------------------------------------------------------------------------------------

const SKYLINE_SAMPLES = 4096;
/** the mask fades out over this many degrees above an obstacle, and this many above the bare horizon */
const FEATHER_OBSTACLE = 2.6;
const FEATHER_HORIZON = 0.4;
const HORIZON_FLOOR = 0.1;

/** Per-column elevation (degrees) below which the photograph is replaced, and the feather above it. */
function buildSkyline(spans) {
  const raw = new Float32Array(SKYLINE_SAMPLES).fill(HORIZON_FLOOR);
  for (const [u0, u1, elevation] of spans) {
    const a = Math.max(0, Math.floor(u0 * SKYLINE_SAMPLES));
    const b = Math.min(SKYLINE_SAMPLES - 1, Math.ceil(u1 * SKYLINE_SAMPLES));
    for (let i = a; i <= b; i++) raw[i] = Math.max(raw[i], elevation);
  }
  // widen by 0.002 of the panorama, then soften the steps between spans
  const widen = Math.round(0.002 * SKYLINE_SAMPLES);
  const soften = Math.round(0.004 * SKYLINE_SAMPLES);
  const wide = new Float32Array(SKYLINE_SAMPLES);
  for (let i = 0; i < SKYLINE_SAMPLES; i++) {
    let m = 0;
    for (let k = -widen; k <= widen; k++) m = Math.max(m, raw[(i + k + SKYLINE_SAMPLES) % SKYLINE_SAMPLES]);
    wide[i] = m;
  }
  const soft = new Float32Array(SKYLINE_SAMPLES);
  for (let i = 0; i < SKYLINE_SAMPLES; i++) {
    let sum = 0;
    let weight = 0;
    for (let k = -soften; k <= soften; k++) {
      const w = soften + 1 - Math.abs(k);
      sum += wide[(i + k + SKYLINE_SAMPLES) % SKYLINE_SAMPLES] * w;
      weight += w;
    }
    // never lower than the widened obstacle itself where it is flat
    soft[i] = Math.max(sum / weight, Math.min(wide[i], raw[i]));
  }
  return soft;
}

/** 1 where the photograph is replaced, 0 where it is kept. */
function maskAt(skyline, u, elevationDeg) {
  const f = ((u % 1) + 1) % 1 * SKYLINE_SAMPLES;
  const i0 = Math.floor(f) % SKYLINE_SAMPLES;
  const i1 = (i0 + 1) % SKYLINE_SAMPLES;
  const line = skyline[i0] + (skyline[i1] - skyline[i0]) * (f - Math.floor(f));
  const feather = line > HORIZON_FLOOR + 0.5 ? FEATHER_OBSTACLE : FEATHER_HORIZON;
  return 1 - smoothstep(line, line + feather, elevationDeg);
}

/**
 * A smooth continuation of the sky into the masked region: Laplace's equation on a small copy of
 * the panorama, with the kept sky as the boundary. Returns the small image (sample it bilinearly).
 */
function solveFill(small, skyline, bottomElevationDeg) {
  const { width, height } = small;
  const rows = Math.min(height, Math.ceil(((90 - bottomElevationDeg) / 180) * height));
  const fill = Float32Array.from(small.data);
  const hole = new Uint8Array(width * rows);
  for (let y = 0; y < rows; y++) {
    const elevation = 90 - ((y + 0.5) / height) * 180;
    for (let x = 0; x < width; x++) hole[y * width + x] = maskAt(skyline, (x + 0.5) / width, elevation) > 0.004 ? 1 : 0;
  }
  // start from the nearest kept sky above, which is already close to the answer
  for (let x = 0; x < width; x++) {
    let last = [0, 0, 0];
    for (let y = 0; y < rows; y++) {
      const o = (y * width + x) * 4;
      if (hole[y * width + x] === 0) last = [fill[o], fill[o + 1], fill[o + 2]];
      else fill.set(last, o);
    }
  }
  const omega = 1.9;
  for (let iteration = 0; iteration < 1400; iteration++) {
    for (let y = 1; y < rows; y++) {
      const up = (y - 1) * width;
      const here = y * width;
      // zero gradient across the bottom edge
      const down = (y + 1 < rows ? y + 1 : y - 1) * width;
      for (let x = 0; x < width; x++) {
        if (hole[here + x] === 0) continue;
        const left = here + ((x - 1 + width) % width);
        const right = here + ((x + 1) % width);
        const o = (here + x) * 4;
        for (let c = 0; c < 3; c++) {
          const average = (fill[(up + x) * 4 + c] + fill[(down + x) * 4 + c] + fill[left * 4 + c] + fill[right * 4 + c]) / 4;
          fill[o + c] += (average - fill[o + c]) * omega;
        }
      }
    }
  }
  return { width, height: rows, fullHeight: height, data: fill };
}

function sampleFill(fill, u, v, out) {
  const { width, height } = fill;
  const fx = u * width - 0.5;
  const fy = Math.min(height - 1, Math.max(0, v * fill.fullHeight - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.min(height - 1, Math.floor(fy));
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const xa = ((x0 % width) + width) % width;
  const xb = (xa + 1) % width;
  for (let c = 0; c < 3; c++) {
    const top = fill.data[(y0 * width + xa) * 4 + c] * (1 - tx) + fill.data[(y0 * width + xb) * 4 + c] * tx;
    const bottom = fill.data[(y1 * width + xa) * 4 + c] * (1 - tx) + fill.data[(y1 * width + xb) * 4 + c] * tx;
    out[c] = top + (bottom - top) * ty;
  }
}

/** Replaces the masked part of `image` (rows 0..image.height of a panorama `fullHeight` tall) in place. */
function paintOut(image, fullHeight, skyline, fill) {
  const { width, height, data } = image;
  const colour = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / fullHeight;
    const elevation = 90 - v * 180;
    if (elevation > 36) continue;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const m = maskAt(skyline, u, elevation);
      if (m <= 0) continue;
      sampleFill(fill, u, v, colour);
      const o = (y * width + x) * 4;
      data[o] += (colour[0] - data[o]) * m;
      data[o + 1] += (colour[1] - data[o + 1]) * m;
      data[o + 2] += (colour[2] - data[o + 2]) * m;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------------------------

const srgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** 8-bit sRGB of radiance / range with a triangular dither, as WebP. */
function writeDome(image, range, output) {
  const { width, height, data } = image;
  const bytes = Buffer.alloc(width * height * 3);
  let seed = 0x9e3779b9;
  const noise = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  for (let i = 0, o = 0; i < width * height; i++) {
    const dither = noise() - noise();
    for (let c = 0; c < 3; c++) {
      const v = srgb(Math.min(1, Math.max(0, data[i * 4 + c] / range))) * 255 + dither * 0.5;
      bytes[o++] = Math.min(255, Math.max(0, Math.round(v)));
    }
  }
  // the lossless intermediate stays in work/ so the encoder settings can be compared by hand
  const tmpRaw = join(WORK, `${basename(output)}.rgb`);
  const png = join(WORK, `${basename(output, '.webp')}.png`);
  mkdirSync(WORK, { recursive: true });
  writeFileSync(tmpRaw, bytes);
  run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', tmpRaw, '-frames:v', '1', '-update', '1', png]);
  rmSync(tmpRaw);
  run('cwebp', ['-quiet', '-q', String(DOME_QUALITY), '-m', '6', '-sharp_yuv', '-sns', '30', '-mt', png, '-o', output]);
  return statSync(output).size;
}

// ---------------------------------------------------------------------------------------------
// Bookkeeping (shared files: read immediately before writing, touch only this lane's entries)
// ---------------------------------------------------------------------------------------------

function updateManifest(entries) {
  const file = join(PUBLIC, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  for (const [kind, table] of Object.entries(entries)) Object.assign(manifest[kind], table);
  let first = 0;
  let streamed = 0;
  for (const kind of ['textures', 'hdr', 'gltf']) {
    for (const e of Object.values(manifest[kind])) {
      if (e.firstLoad) first += e.small.bytes;
      if (e.large) streamed += e.large.bytes;
    }
  }
  manifest.firstLoadBytes = first;
  manifest.streamedBytes = streamed;
  manifest.budget.firstLoadTotalWithExternal = first + Object.values(manifest.budget.external).reduce((a, b) => a + b, 0);
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return { first, streamed, total: manifest.budget.firstLoadTotalWithExternal };
}

function updateLicences(id, sky) {
  const file = join(PUBLIC, 'LICENSES.md');
  const text = readFileSync(file, 'utf8');
  const line = `| ${id} (sky dome and lighting, by ${sky.author}) | ${sky.source} | ${sky.page} | ${sky.licence} |`;
  if (text.includes(`| ${id} (sky dome`)) return;
  // the provenance table is the first table of the file: append to it
  const lines = text.split('\n');
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('## Source files')) break;
    if (lines[i].startsWith('|')) last = i;
  }
  if (last < 0) lines.push('', line);
  else lines.splice(last + 1, 0, line);
  writeFileSync(file, lines.join('\n'));
}

function updateLibrary(id, entry) {
  const library = existsSync(LIBRARY) ? JSON.parse(readFileSync(LIBRARY, 'utf8')) : {};
  library[id] = entry;
  writeFileSync(LIBRARY, `${JSON.stringify(library, null, 2)}\n`);
}

/**
 * The library's suggestion fields for a sky: the measured sun (azimuth and elevation from the
 * image, illuminance, colour and haze colour from the measurement) with the table's hand-set
 * values on top.
 */
function suggestionsFor(id, measured) {
  const suggest = SKIES[id].suggest ?? {};
  const out = { suggestedSun: { ...measured, ...(suggest.sun ?? {}) } };
  if (suggest.environment !== undefined) out.suggestedEnvironment = suggest.environment;
  if (suggest.domeExposure !== undefined) out.suggestedDomeExposure = suggest.domeExposure;
  if (suggest.grade !== undefined) out.suggestedGrade = { ...suggest.grade };
  if (suggest.look !== undefined) out.suggestedLook = { ...suggest.look };
  return out;
}

/** Puts the table's first-load choice of a prepared sky into the manifest (and its totals). */
function syncFirstLoad(id) {
  const flag = SKIES[id].firstLoad === true;
  const manifest = JSON.parse(readFileSync(join(PUBLIC, 'manifest.json'), 'utf8'));
  const texture = manifest.textures[`${id}/dome`];
  const hdr = manifest.hdr[id];
  if (texture === undefined || hdr === undefined || (texture.firstLoad === flag && hdr.firstLoad === flag)) return;
  const totals = updateManifest({ textures: { [`${id}/dome`]: { ...texture, firstLoad: flag } }, hdr: { [id]: { ...hdr, firstLoad: flag } } });
  console.log(`  manifest: ${id} first load ${flag}; first load ${(totals.total / 1048576).toFixed(2)} MB with JS and WASM`);
}

/** `suggest [id]`: rewrites the suggestion fields of prepared skies (and their first-load flag), nothing else. */
function suggestCommand(ids) {
  const library = JSON.parse(readFileSync(LIBRARY, 'utf8'));
  for (const id of ids.length > 0 ? ids : Object.keys(SKIES)) {
    const entry = library[id];
    if (entry === undefined) {
      console.log(`${id}: not in the library yet (run fetch first)`);
      continue;
    }
    const measured = { ...(entry.suggestedSun ?? {}), azimuthDeg: entry.sunAzimuthDeg, elevationDeg: entry.sunElevationDeg };
    delete entry.suggestedEnvironment;
    delete entry.suggestedDomeExposure;
    delete entry.suggestedGrade;
    delete entry.suggestedLook;
    Object.assign(entry, suggestionsFor(id, measured));
    syncFirstLoad(id);
    console.log(`${id}: ${JSON.stringify({ sun: entry.suggestedSun, dome: entry.suggestedDomeExposure, grade: entry.suggestedGrade, look: entry.suggestedLook })}`);
  }
  writeFileSync(LIBRARY, `${JSON.stringify(library, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

async function fetchSky(id) {
  const sky = SKIES[id];
  if (!sky) throw new Error(`unknown sky "${id}" (known: ${Object.keys(SKIES).join(', ')})`);
  console.log(`sky ${id}`);
  const raw1k = await rawFile(id, '1k');
  const raw8k = await rawFile(id, '8k');

  const skyline = buildSkyline(sky.skyline);
  const env = readHdr(readFileSync(raw1k));
  const fill = solveFill(downsample(env, 2), skyline, -sky.cropBelowDeg);

  // lighting: the 1k panorama with the same horizon painted out
  paintOut(env, env.height, skyline, fill);
  const hdrOut = join(PUBLIC, 'hdri', `${id}_1k.hdr`);
  mkdirSync(dirname(hdrOut), { recursive: true });
  writeFileSync(hdrOut, writeHdr(env));
  const hdrBytes = statSync(hdrOut).size;
  console.log(`  ${hdrOut} ${hdrBytes} bytes`);

  // dome: the part above the crop line, at 8k and 4k
  const fullHeight = 4096;
  const rows = Math.floor((((90 + sky.cropBelowDeg) / 180) * fullHeight) / 8) * 8;
  const big = readHdr(readFileSync(raw8k), { rows });
  if (big.fullHeight !== fullHeight || big.width !== 8192) throw new Error(`unexpected 8k size ${big.width}x${big.fullHeight}`);
  paintOut(big, fullHeight, skyline, fill);
  mkdirSync(join(PUBLIC, 'sky'), { recursive: true });
  const dome8k = join(PUBLIC, 'sky', `${id}_dome_8k.webp`);
  const dome4k = join(PUBLIC, 'sky', `${id}_dome_4k.webp`);
  const bytes8k = writeDome(big, sky.range, dome8k);
  const half = downsample(big, 2);
  const bytes4k = writeDome(half, sky.range, dome4k);
  console.log(`  ${dome8k} ${big.width}x${big.height} ${bytes8k} bytes`);
  console.log(`  ${dome4k} ${half.width}x${half.height} ${bytes4k} bytes`);

  const analysis = analyseSky(env);
  const suggestion = recommendSun(analysis);
  updateLibrary(id, {
    name: sky.name,
    dome: `${id}/dome`,
    hdr: id,
    /** equirect v (0 = nadir, 1 = zenith) of the bottom edge of the dome image */
    vMin: 1 - rows / fullHeight,
    range: sky.range,
    sunAzimuthDeg: Math.round(analysis.sunAzimuthDeg * 100) / 100,
    sunElevationDeg: Math.round(analysis.sunElevationDeg * 100) / 100,
    hasSunDisc: analysis.hasSunDisc,
    ...suggestionsFor(id, suggestion),
  });
  const totals = updateManifest({
    textures: {
      [`${id}/dome`]: {
        colorSpace: 'srgb',
        // only the sky of the mood the game opens with counts towards the 25 MB first load: a
        // session loads one sky (src/config/scene-lake.ts)
        firstLoad: sky.firstLoad === true,
        owner: 'render',
        small: { url: `sky/${id}_dome_4k.webp`, bytes: bytes4k, width: half.width, height: half.height },
        large: { url: `sky/${id}_dome_8k.webp`, bytes: bytes8k, width: big.width, height: big.height },
      },
    },
    hdr: { [id]: { firstLoad: sky.firstLoad === true, owner: 'render', small: { url: `hdri/${id}_1k.hdr`, bytes: hdrBytes } } },
  });
  updateLicences(id, sky);
  console.log(`  manifest: first load ${(totals.total / 1048576).toFixed(2)} MB with JS and WASM, streamed ${(totals.streamed / 1048576).toFixed(2)} MB`);
  printAnalysis(analysis, {});
}

function printAnalysis(analysis, options) {
  const rotation = options.azimuth !== undefined ? rotationForAzimuth(analysis.sunAzimuthDeg, options.azimuth) : (options.rotation ?? 0);
  const s = recommendSun(analysis, { rotationDeg: rotation });
  console.log(`  sun in the image: azimuth ${analysis.sunAzimuthDeg.toFixed(1)}°, elevation ${analysis.sunElevationDeg.toFixed(1)}° (${analysis.hasSunDisc ? 'sun disc' : 'no disc: the brightest glow'})`);
  console.log(`  sun / sky light: ${(analysis.sunIlluminance / Math.max(1e-9, analysis.skyIrradiance)).toFixed(3)}; sky luminance p50 ${analysis.luminance.p50.toFixed(3)}, p99 ${analysis.luminance.p99.toFixed(2)}, max ${analysis.luminance.max.toFixed(1)}`);
  console.log(`  with skyDome.rotationDeg = ${Math.round(rotation * 10) / 10}:`);
  console.log(`    sun: { azimuthDeg: ${s.azimuthDeg}, elevationDeg: ${s.elevationDeg}, illuminance: ${s.illuminance}, color: '${s.color}' }`);
  console.log(`    fog colour from the horizon: '${s.fogColor}'`);
}

function sunCommand(argv) {
  const file = argv.find((a) => !a.startsWith('--'));
  if (!file) throw new Error('usage: render-sky.mjs sun <file.hdr> [--rotation <deg>] [--azimuth <deg>]');
  const value = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? Number(argv[i + 1]) : undefined;
  };
  let image = readHdr(readFileSync(file));
  while (image.width > 2048) image = downsample(image, 2);
  console.log(`${file} (${image.width}x${image.height})`);
  printAnalysis(analyseSky(image), { rotation: value('rotation'), azimuth: value('azimuth') });
}

const [command = 'fetch', ...rest] = process.argv.slice(2);
if (command === 'fetch') {
  for (const id of rest.length > 0 ? rest : Object.keys(SKIES)) await fetchSky(id);
} else if (command === 'suggest') {
  suggestCommand(rest);
} else if (command === 'sun') {
  sunCommand(rest);
} else {
  console.error('usage: render-sky.mjs fetch [id] | suggest [id] | sun <file.hdr> [--rotation <deg>] [--azimuth <deg>]');
  process.exit(1);
}

