/**
 * Pure logic of the look harness (dev/look/lib.ts, dev/look/png.ts): argument parsing, statistics,
 * pass aggregation, camera poses on the road, image statistics and the PNG reader. No browser is
 * needed; the tests run once (WebGPU project) with the rest of the e2e suite, which the harness
 * lane owns.
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import {
  aggregatePasses,
  captureFileName,
  captureProblems,
  CHROME_ARGS,
  directionFromYawPitch,
  headingDeg,
  imageStats,
  metricsFileName,
  parseArgs,
  parseInteger,
  parseList,
  parseNumber,
  parseViewport,
  pickRoadsideAnchor,
  roadCameraPose,
  type RoadPoint,
  sanitizeTag,
  summarise,
  summaryFileName,
  TIER_NAMES,
  VIEW_NAMES,
  viewSize,
  wrapDistance,
} from '../../dev/look/lib';
import { decodePng, pngSize, subsample } from '../../dev/look/png';
import { fixed, millions, renderSummary } from '../../dev/look/summary';

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== 'webgpu', 'pure logic: one project is enough');
});

// ---------------------------------------------------------------------------------------------
// names and arguments
// ---------------------------------------------------------------------------------------------

test('views, sizes and file names', () => {
  expect(VIEW_NAMES).toEqual(['photo', 'chase', 'chase-drive', 'cockpit', 'roadside', 'up', 'surface', 'verge', 'aerial']);
  expect(viewSize('photo')).toEqual({ width: 900, height: 1350 });
  for (const view of VIEW_NAMES) if (view !== 'photo') expect(viewSize(view)).toEqual({ width: 1600, height: 900 });
  expect(captureFileName('high', 'photo', 'webgpu')).toBe('high-photo.png');
  expect(captureFileName('medium', 'chase-drive', 'webgl2')).toBe('medium-chase-drive-webgl2.png');
  expect(metricsFileName('webgpu')).toBe('metrics.json');
  expect(metricsFileName('webgl2')).toBe('metrics-webgl2.json');
  expect(summaryFileName('webgpu')).toBe('summary.md');
  expect(summaryFileName('webgl2')).toBe('summary-webgl2.md');
});

test('parseList accepts all, none and lists, and rejects unknown names', () => {
  expect(parseList('all', TIER_NAMES, 'tier')).toEqual(['low', 'medium', 'high', 'ultra']);
  expect(parseList('none', VIEW_NAMES, 'view')).toEqual([]);
  expect(parseList(' High , medium,high ', TIER_NAMES, 'tier')).toEqual(['high', 'medium']);
  expect(() => parseList('high,epic', TIER_NAMES, 'tier')).toThrow(/unknown tier "epic"/);
});

test('sanitizeTag keeps a tag safe for a folder name', () => {
  expect(sanitizeTag('round-0')).toBe('round-0');
  expect(sanitizeTag(' forest lane/try 2 ')).toBe('forest-lane-try-2');
  expect(sanitizeTag('../..')).toBe('..-..');
  expect(sanitizeTag('///')).toBe('run');
});

test('parseArgs is strict about unknown options and missing values', () => {
  const spec = { values: ['port', 'out'], flags: ['no-metrics'] };
  expect(parseArgs(['--port', '5183', '--out=docs/look/r1', '--no-metrics', 'extra'], spec)).toEqual({
    values: { port: '5183', out: 'docs/look/r1' },
    flags: { 'no-metrics': true },
    positional: ['extra'],
  });
  expect(() => parseArgs(['--prot', '5183'], spec)).toThrow(/unknown option --prot/);
  expect(() => parseArgs(['--port'], spec)).toThrow(/--port needs a value/);
  expect(() => parseArgs(['--port', '--no-metrics'], spec)).toThrow(/--port needs a value/);
  expect(() => parseArgs(['--no-metrics=1'], spec)).toThrow(/takes no value/);
});

test('numbers and viewports', () => {
  expect(parseInteger('5183', '--port', 1024, 65535)).toBe(5183);
  expect(() => parseInteger('80', '--port', 1024, 65535)).toThrow(/--port/);
  expect(() => parseInteger('51.5', '--port', 1024, 65535)).toThrow(/whole number/);
  expect(parseNumber('0.8', '--scale', 0.25, 1)).toBe(0.8);
  expect(() => parseNumber('', '--scale', 0.25, 1)).toThrow(/--scale/);
  expect(() => parseNumber('2', '--scale', 0.25, 1)).toThrow(/--scale/);
  expect(parseViewport('1440x900@2')).toEqual({ width: 1440, height: 900, dpr: 2 });
  expect(parseViewport('1600x900')).toEqual({ width: 1600, height: 900, dpr: 1 });
  expect(parseViewport('1280x720@1.5')).toEqual({ width: 1280, height: 720, dpr: 1.5 });
  expect(() => parseViewport('1440*900')).toThrow(/viewport/);
  expect(() => parseViewport('10x10')).toThrow(/out of range/);
});

test('the Chrome flags match playwright.config.ts', () => {
  const config = readFileSync('playwright.config.ts', 'utf8');
  const match = /CHROME_ARGS\s*=\s*\[([^\]]*)\]/.exec(config);
  expect(match, 'CHROME_ARGS in playwright.config.ts').not.toBeNull();
  const flags = [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
  expect([...CHROME_ARGS]).toEqual(flags);
});

// ---------------------------------------------------------------------------------------------
// statistics and passes
// ---------------------------------------------------------------------------------------------

test('summarise gives nearest-rank percentiles and ignores non-finite values', () => {
  expect(summarise([])).toBeNull();
  expect(summarise([Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  expect(summarise(hundred)).toEqual({ n: 100, mean: 50.5, min: 1, p50: 51, p95: 95, max: 100 });
  // vsync-quantised frame times: the percentiles land on the steps
  const frames = [...Array<number>(90).fill(16.7), ...Array<number>(10).fill(33.3), Number.NaN];
  const s = summarise(frames);
  expect(s?.n).toBe(100);
  expect(s?.p50).toBe(16.7);
  expect(s?.p95).toBe(33.3);
  expect(s?.mean).toBeCloseTo(18.36, 2);
});

test('aggregatePasses merges render calls by label in order of first appearance', () => {
  const rows = aggregatePasses([
    { label: 'scene:output+velocity', kind: 'scene', drawCalls: 150, triangles: 3_000_000, width: 1600, height: 900 },
    { label: 'shadow:cascade0', kind: 'shadow', drawCalls: 70, triangles: 2_200_000, width: 2048, height: 2048 },
    { label: 'post', kind: 'post', drawCalls: 1, triangles: 1, width: 800, height: 450 },
    { label: 'scene:output', kind: 'scene', drawCalls: 152, triangles: 3_100_000, width: 1600, height: 900 },
    { label: 'post', kind: 'post', drawCalls: 1, triangles: 1, width: 1600, height: 900 },
  ]);
  expect(rows.map((r) => r.label)).toEqual(['scene:output+velocity', 'shadow:cascade0', 'post', 'scene:output']);
  expect(rows[2]).toEqual({ label: 'post', kind: 'post', calls: 2, drawCalls: 2, triangles: 2, width: 1600, height: 900 });
  expect(rows.reduce((sum, r) => sum + r.drawCalls, 0)).toBe(374);
  expect(aggregatePasses([])).toEqual([]);
});

// ---------------------------------------------------------------------------------------------
// camera poses
// ---------------------------------------------------------------------------------------------

/** a road point heading along +X (east), on a road 2 m above the terrain datum */
const EAST: RoadPoint = {
  distance: 100,
  lateral: 3,
  position: { x: 50, y: 2, z: 13 },
  tangent: { x: 1, y: 0, z: 0 },
  right: { x: 0, y: 0, z: 1 },
  up: { x: 0, y: 1, z: 0 },
  groundY: 1.4,
  halfWidth: 3.2,
};

test('headings use the sun-azimuth convention: 0 = +Z, 90 = +X', () => {
  expect(headingDeg({ x: 0, y: 0, z: 1 })).toBeCloseTo(0, 9);
  expect(headingDeg({ x: 1, y: 0, z: 0 })).toBeCloseTo(90, 9);
  expect(headingDeg({ x: -1, y: 0, z: 0 })).toBeCloseTo(-90, 9);
  const east = directionFromYawPitch(90, 0);
  expect(east.x).toBeCloseTo(1, 9);
  expect(east.y).toBeCloseTo(0, 9);
  expect(east.z).toBeCloseTo(0, 9);
  const up = directionFromYawPitch(90, 60);
  expect(up.y).toBeCloseTo(Math.sin(Math.PI / 3), 9);
  expect(Math.hypot(up.x, up.y, up.z)).toBeCloseTo(1, 9);
});

test('roadCameraPose stands on the ground or the road and aims relative to the tangent', () => {
  const onGround = roadCameraPose(EAST, { height: 1.6, yawOffsetDeg: 12, pitchDeg: 13, fovDeg: 62 });
  expect(onGround.position.x).toBe(50);
  expect(onGround.position.y).toBeCloseTo(3, 9);
  expect(onGround.position.z).toBe(13);
  expect(onGround.yawDeg).toBeCloseTo(102, 9);
  expect(onGround.pitchDeg).toBe(13);
  expect(onGround.fovDeg).toBe(62);

  const onRoad = roadCameraPose(EAST, { height: 0.35, above: 'road', fovDeg: 55 });
  expect(onRoad.position.y).toBeCloseTo(2.35, 9);
  expect(onRoad.yawDeg).toBeCloseTo(90, 9);
  expect(onRoad.pitchDeg).toBe(0);

  // a positive yaw offset turns the view to the LEFT of travel: travelling east, left is north (−Z)
  const left = directionFromYawPitch(roadCameraPose(EAST, { height: 1.6, yawOffsetDeg: 45, fovDeg: 60 }).yawDeg ?? 0, 0);
  expect(left.z).toBeLessThan(-0.5);
  expect(left.x * EAST.right.x + left.z * EAST.right.z).toBeLessThan(0);

  // an absolute heading wins over the offset
  expect(roadCameraPose(EAST, { height: 1.6, yawDeg: 112, yawOffsetDeg: 45, fovDeg: 70 }).yawDeg).toBe(112);
});

test('wrapDistance wraps a closed road and clamps an open one', () => {
  expect(wrapDistance(-13, 2000, true)).toBe(1987);
  expect(wrapDistance(2013, 2000, true)).toBe(13);
  expect(wrapDistance(2000, 2000, true)).toBe(0);
  expect(wrapDistance(-13, 2000, false)).toBe(0);
  expect(wrapDistance(2013, 2000, false)).toBe(2000);
  expect(wrapDistance(5, 0, true)).toBe(0);
});

test('pickRoadsideAnchor takes the first tripod ahead that sees the approach', () => {
  const anchors = [
    { index: 0, kind: 'tripod', station: 100, visibleBefore: 60 },
    { index: 1, kind: 'tripod', station: 440, visibleBefore: 5 }, // cannot see the car 13 m away
    { index: 2, kind: 'drone', station: 450, visibleBefore: 200 },
    { index: 3, kind: 'tripod', station: 507, visibleBefore: 40 },
    { index: 4, kind: 'tripod', station: 580, visibleBefore: 90 },
  ];
  expect(pickRoadsideAnchor(anchors, 438, 13, 2000, true)?.index).toBe(3);
  // past the last tripod the search wraps round a closed loop…
  expect(pickRoadsideAnchor(anchors, 600, 13, 2000, true)?.index).toBe(0);
  // …but not on an open road
  expect(pickRoadsideAnchor(anchors, 600, 13, 2000, false)).toBeNull();
  expect(pickRoadsideAnchor([], 438, 13, 2000, true)).toBeNull();
});

// ---------------------------------------------------------------------------------------------
// image statistics and the PNG reader
// ---------------------------------------------------------------------------------------------

function solid(width: number, height: number, rgb: (x: number, y: number) => [number, number, number]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgb(x, y);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return data;
}

test('imageStats measures key, thirds, clipping and saturation', () => {
  // top third white, middle third mid-green, bottom third black
  const data = solid(6, 9, (_x, y) => (y < 3 ? [255, 255, 255] : y < 6 ? [0, 128, 0] : [0, 0, 0]));
  const s = imageStats(data, 6, 9);
  expect(s.thirds[0]).toBe(255);
  expect(s.thirds[1]).toBeCloseTo(0.7152 * 128, 1);
  expect(s.thirds[2]).toBe(0);
  expect(s.clipped).toBeCloseTo(1 / 3, 3);
  expect(s.dark).toBeCloseTo(1 / 3, 3);
  expect(s.nonBlack).toBeCloseTo(2 / 3, 3);
  expect(s.saturation).toBeCloseTo(1 / 3, 2); // only the green band is saturated
  expect(s.rgb).toEqual([85, 127.67, 85]);
  expect(captureProblems(s)).toEqual([]);
  expect(imageStats(new Uint8Array(0), 0, 0).mean).toBe(0);
});

test('captureProblems flags black, white and flat frames', () => {
  expect(captureProblems(imageStats(solid(8, 8, () => [0, 0, 0]), 8, 8))).toContain('black frame');
  expect(captureProblems(imageStats(solid(8, 8, () => [255, 255, 255]), 8, 8))).toContain('white frame');
  expect(captureProblems(imageStats(solid(8, 8, () => [90, 100, 60]), 8, 8))).toEqual(['flat image (no detail)']);
  // a single lit corner on black
  expect(captureProblems(imageStats(solid(8, 8, (x, y) => (x < 3 && y < 3 ? [200, 200, 200] : [0, 0, 0])), 8, 8))).toContain('mostly black');
});

/** A PNG file with every row filtered by `filter` (CRCs left zero: the reader does not check them). */
function encodePng(width: number, height: number, channels: 3 | 4, pixels: Uint8Array, filter: (y: number) => number): Uint8Array {
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  const at = (x: number, y: number): number => (x < 0 || y < 0 ? 0 : (pixels[y * stride + x] ?? 0));
  for (let y = 0; y < height; y++) {
    const type = filter(y);
    raw[y * (stride + 1)] = type;
    for (let x = 0; x < stride; x++) {
      const a = at(x - channels, y);
      const b = at(x, y - 1);
      const c = at(x - channels, y - 1);
      let predicted = 0;
      if (type === 1) predicted = a;
      else if (type === 2) predicted = b;
      else if (type === 3) predicted = (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[y * (stride + 1) + 1 + x] = (at(x, y) - predicted) & 0xff;
    }
  }
  const chunk = (type: string, body: Uint8Array): number[] => {
    const n = body.length;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...[...type].map((ch) => ch.charCodeAt(0)), ...body, 0, 0, 0, 0];
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const packed: Uint8Array = deflateSync(raw);
  const half = Math.ceil(packed.length / 2);
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', header),
    ...chunk('IDAT', packed.subarray(0, half)), // two IDAT chunks, as real encoders write
    ...chunk('IDAT', packed.subarray(half)),
    ...chunk('IEND', new Uint8Array(0)),
  ]);
}

test('decodePng reads RGBA and RGB with every row filter', () => {
  const width = 7;
  const height = 6;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + (i >> 3) * 11) & 0xff;
  for (const filter of [0, 1, 2, 3, 4]) {
    const decoded = decodePng(encodePng(width, height, 4, rgba, () => filter));
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect([...decoded.data], `filter ${filter}`).toEqual([...rgba]);
  }
  // a different filter on every row, as adaptive encoders choose
  expect([...decodePng(encodePng(width, height, 4, rgba, (y) => y % 5)).data]).toEqual([...rgba]);

  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 53 + 7) & 0xff;
  const fromRgb = decodePng(encodePng(width, height, 3, rgb, (y) => 4 - (y % 5)));
  for (let p = 0; p < width * height; p++) {
    expect([...fromRgb.data.subarray(p * 4, p * 4 + 4)]).toEqual([rgb[p * 3], rgb[p * 3 + 1], rgb[p * 3 + 2], 255]);
  }
});

test('pngSize, subsample and unsupported files', () => {
  const pixels = solid(8, 4, (x, y) => [x * 10, y * 20, 5]);
  const file = encodePng(8, 4, 4, pixels, () => 1);
  expect(pngSize(file)).toEqual({ width: 8, height: 4 });
  const small = subsample(decodePng(file), 4);
  expect(small.width).toBe(2);
  expect(small.height).toBe(1);
  expect([...small.data]).toEqual([0, 0, 5, 255, 40, 0, 5, 255]);
  expect(() => pngSize(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow(/not a PNG/);
  const sixteenBit = Uint8Array.from(file);
  sixteenBit[24] = 16;
  expect(() => decodePng(sixteenBit)).toThrow(/unsupported format/);
});

// ---------------------------------------------------------------------------------------------
// summary.md
// ---------------------------------------------------------------------------------------------

test('renderSummary turns metrics into tables and tolerates missing parts', () => {
  expect(fixed(12.345)).toBe('12.3');
  expect(fixed(undefined)).toBe('–');
  expect(millions(15_418_193)).toBe('15.42 M');

  const doc = {
    schema: 1,
    tag: 'round-9',
    backend: 'webgpu',
    updated: '2026-12-22T00:00:00.000Z',
    runs: [{ browser: 'Chrome 159 (new headless)', source: 'the working tree', metricsViewport: '1440x900 CSS px at device pixel ratio 2', machine: { cpu: 'Apple M4', cores: 10, memoryGB: 16 }, captures: { devicePixelRatio: 1, renderScale: 1, settleFrames: 45 }, failures: ['captures ultra: the game failed to start'] }],
    auto: { tier: 'medium', worldTier: 'high', fps: 58.2, renderScale: { p50: 0.85 }, loadAverage: [2.1, 2, 2], boot: { wallMs: 9000, stages: { total: 8700, compile: 5000 }, pageLoad: 3 } },
    tiers: {
      high: {
        live: { fps: 46.5, frameMs: { p50: 16.7, p95: 33.3 }, gpuMs: { p50: 19.86, p95: 24.1 }, renderScale: { p50: 0.9 }, loadAverage: [1.5, 2, 2] },
        counters: {
          view: 'chase camera, car at rest at 425 m',
          drawCalls: 340,
          triangles: 3_900_000,
          renderCalls: 12,
          memory: { textures: 60, texturesSize: 300 * 2 ** 20, geometries: 200, attributesSize: 10 * 2 ** 20, indexAttributesSize: 2 * 2 ** 20, programs: 120 },
          passes: [
            { label: 'scene:output', kind: 'scene', calls: 1, drawCalls: 180, triangles: 2_100_000, width: 2304, height: 1440 },
            { label: 'post', kind: 'post', calls: 9, drawCalls: 9, triangles: 9, width: 2304, height: 1440 },
          ],
        },
        burst: { floorScale: 0.6, scale1: { msPerFrame: 21.4, buffer: '2880x1800' }, floor: { msPerFrame: 11.9, buffer: '1728x1080' }, loadAverage: [1.6, 2, 2] },
        boot: { wallMs: 7000, stages: { total: 6500, renderer: 300, world: 2400, car: 8, compile: 3600 }, pageLoad: 1 },
        views: { photo: { file: 'high-photo.png', drawCalls: 330, triangles: 3_800_000, image: { mean: 131.4, thirds: [201.2, 120, 70] }, problems: ['the car is outside the frame'] } },
        console: { errors: ['uncaught: boom'], warnings: [] },
      },
      low: { views: { photo: { file: 'low-photo.png', drawCalls: 200, triangles: 1_500_000, problems: [] } } },
    },
  };
  const md = renderSummary(doc);
  expect(md).toContain('# Look round `round-9` (WebGPU)');
  expect(md).toContain('| **high** | 46.5 | 16.7 / 33.3 | 19.9 / 24.1 | 0.90 | 21.4 (2880x1800) | 11.9 at 0.60 (1728x1080) | 1.5 / 1.6 |');
  expect(md).toContain('Automatic choice on a first visit: **medium** (world built at high)');
  expect(md).toContain('| **high** | 340 | 3.90 M | 12 | 60 (300 MB) | 200 (12 MB) | 120 |');
  expect(md).toContain('| `post` × 9 | 9 | 0.00 M | 2304x1440 |');
  expect(md).toContain('| **high** | 7000 | 6500 | 300 | 2400 | 8 | 3600 | 1 |');
  // tiers are listed low to ultra; a tier without a capture or a number shows a dash
  expect(md).toContain('| View | low | high |');
  expect(md).toContain('| photo | `low-photo.png` · 200 · 1.50 M | `high-photo.png` · 330 · 3.80 M · luma 131 (201) |');
  expect(md).toContain('- `high-photo`: the car is outside the frame');
  expect(md).toContain('- high (metrics): 1 console error(s), first: uncaught: boom');
  expect(md).toContain('- failed: captures ultra: the game failed to start');
  expect(md.endsWith('\n')).toBe(true);
  expect(md).not.toMatch(/undefined|NaN|\[object/);

  // nothing measured: still a valid document
  const empty = renderSummary({});
  expect(empty).toContain('# Look round `untagged` (WebGPU)');
  expect(empty).toContain('No measurements in this folder');
  expect(renderSummary(null)).toContain('untagged');
  expect(renderSummary({ backend: 'webgl2', tiers: { high: {} } })).toContain('(WebGL2)');
});
