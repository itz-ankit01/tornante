// Renders the offline previews and audits them, headlessly, in Chrome.
//
//   node dev/audio/render.mjs                 previews -> docs/audio-preview-*.wav, plots and numbers -> dev/audio/analysis/
//   node dev/audio/render.mjs --smoke         also start live audio with a real click, run the drive cycle, pause, suspend, hide the tab
//   node dev/audio/render.mjs --score         how engine-like both engines are at steady states -> analysis/timbre.json
//   node dev/audio/render.mjs --doppler       frame-rate flutter of the roadside delay -> analysis/doppler.json (fails above -40 dB)
//   node dev/audio/render.mjs --pause         setPaused() measured -> analysis/pause.json
//   node dev/audio/render.mjs --alloc [3]     what update() allocates on a live context -> analysis/allocation.json
//   node dev/audio/render.mjs --selftest      the browser self-test in Chrome -> analysis/selftest-chrome.json
//   node dev/audio/render.mjs --safari        run the self-test in Safari, one background tab per item -> analysis/selftest-safari.json
//                                             (--parts 0: one tab for the whole test, for when Safari is in front of you)
//   node dev/audio/render.mjs --calibrate-fallback [--write]   measure the oscillator engine's loudness tables
//   node dev/audio/render.mjs --soak 60       a minute of randomised abuse through both engines -> analysis/soak.json
//   node dev/audio/render.mjs --levels        each layer soloed, before the master chain -> analysis/layer-levels.json
//   node dev/audio/render.mjs --mix           the finished mix at steady driving states -> analysis/mix-levels.json
//   node dev/audio/render.mjs --master        static transfer curve of the master chain -> analysis/master-transfer.json
//   node dev/audio/render.mjs --inspect tyres --frame '{"speedMps":25,"slip01":0.8}'   one layer alone, spectrogram
//   node dev/audio/render.mjs --only drive-exterior,events     render a subset
//   node dev/audio/render.mjs --url http://localhost:5179      use a server that is already running
//   node dev/audio/render.mjs --built ...     run any of the above against the production build of the bench
//
// --voice i6-turbo | v12-na picks the engine for --calibrate-fallback, --levels, --mix, --soak and --score.
// Starts the bench's own Vite server on port 5179 (strict) unless --url is given, and stops it again.
import { chromium } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build, createServer, preview } from 'vite';
import { parseArgs, repoRoot, round } from './node-tools.mjs';

const args = parseArgs(process.argv.slice(2));
const docsDir = path.resolve(repoRoot, args.out ?? 'docs');
const analysisDir = path.resolve(repoRoot, args.analysis ?? 'dev/audio/analysis');
mkdirSync(docsDir, { recursive: true });
mkdirSync(analysisDir, { recursive: true });

const PREVIEWS = [
  { name: 'cruise-exterior', cycle: 'cruise', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
  { name: 'drive-exterior', cycle: 'drive', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
  { name: 'drive-cockpit', cycle: 'drive', camera: 'fpv', engine: 'worklet', voice: 'i6-turbo' },
  { name: 'drive-oscillator', cycle: 'drive', camera: 'tpv', engine: 'fallback', voice: 'i6-turbo' },
  { name: 'passby-roadside', cycle: 'passby', camera: 'roadside', engine: 'worklet', voice: 'i6-turbo' },
  { name: 'events', cycle: 'events', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
  { name: 'drive-exterior-v12', cycle: 'drive', camera: 'tpv', engine: 'worklet', voice: 'v12-na' },
];
const only = typeof args.only === 'string' ? args.only.split(',') : null;
const sampleRate = Number(args.rate ?? 44100);
const voice = typeof args.voice === 'string' ? args.voice : 'i6-turbo';

/**
 * What update() allocates, measured by Chrome's sampling heap profiler with collected objects
 * included (so short-lived garbage is counted too). Bytes per frame, by function.
 */
async function allocationProfile(page, frames = 20000) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.enable');
  const sample = async (call) => {
    // Warm up until the optimising compiler has settled: it works on other threads, so it needs
    // time as well as iterations (code still running in a lower tier boxes every number it makes).
    for (let round = 0; round < 3; round++) {
      await page.evaluate(([n, c]) => window.__audioDev.driveFrames(n, c), [40000, call]);
      await page.waitForTimeout(700);
    }
    await cdp.send('HeapProfiler.startSampling', { samplingInterval: 256, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    const info = await page.evaluate(([n, c]) => window.__audioDev.driveFrames(n, c), [frames, call]);
    const { profile } = await cdp.send('HeapProfiler.stopSampling');
    const byFunction = new Map();
    let total = 0;
    const walk = (node) => {
      if (node.selfSize > 0) {
        const where = `${node.callFrame.functionName || '(anonymous)'} ${node.callFrame.url.split('/').pop().split('?')[0]}:${node.callFrame.lineNumber + 1}`;
        byFunction.set(where, (byFunction.get(where) ?? 0) + node.selfSize);
        total += node.selfSize;
      }
      for (const child of node.children ?? []) walk(child);
    };
    walk(profile.head);
    const top = [...byFunction.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([where, bytes]) => ({ where, bytesPerFrame: round(bytes / frames, 1) }));
    return { ...info, bytesPerFrame: round(total / frames, 1), top };
  };
  const loopOnly = await sample(false);
  const withUpdate = await sample(true);
  // and what a call costs in time (the same worst case: every input moves on every frame)
  const time = (call) =>
    page.evaluate(([n, c]) => {
      const t0 = performance.now();
      window.__audioDev.driveFrames(n, c);
      return ((performance.now() - t0) * 1000) / n;
    }, [60000, call]);
  const microsecondsPerUpdate = round((await time(true)) - (await time(false)), 2);
  return { frames, loopOnly, withUpdate, microsecondsPerUpdate };
}

let server = null;
let baseUrl = typeof args.url === 'string' ? args.url : null;
const configFile = path.join(repoRoot, 'dev/audio/vite.config.ts');
if (!baseUrl) {
  if (args.built) {
    // --built: the production bundle (one worklet file, as the game ships it) instead of the development server
    await build({ configFile, logLevel: 'warn' });
    server = await preview({ configFile, logLevel: 'warn' });
    server.close = () => new Promise((resolve) => server.httpServer.close(() => resolve()));
  } else {
    // No file watching and no hot reload: a measurement must not be restarted because somebody
    // saved a file elsewhere in the project (Vite reloads every page when the root index.html changes).
    server = await createServer({ configFile, logLevel: 'warn', server: { watch: null, hmr: false } });
    await server.listen();
  }
  baseUrl = 'http://localhost:5179';
}

const problems = [];

if (args.safari) {
  // Safari cannot be driven by a script here (remote automation is a user setting), so the bench
  // runs its own self-test when opened with ?selftest= and posts the result back to this server.
  //
  // --parts 0   one tab runs the whole test (use this with Safari in front of you)
  // default     one tab per item, each closing itself: a tab in the background (or behind a locked
  //             screen) is put to sleep by macOS after some ten seconds, and one item fits in that
  const name = typeof args.safari === 'string' ? args.safari : 'safari';
  const file = path.join(analysisDir, `selftest-${name}.json`);
  const openInSafari = (url) => new Promise((resolve, reject) => execFile('open', ['-g', '-a', 'Safari', url], (error) => (error ? reject(error) : resolve())));
  // -g: in the background, without taking the keyboard away from whoever is at the machine
  const waitFor = async (reportFile, since, seconds, progressFile) => {
    const t0 = Date.now();
    let lastStep = '';
    while (Date.now() - t0 < seconds * 1000) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (existsSync(reportFile) && statSync(reportFile).mtimeMs > since) return true;
      // the page posts its progress too: a tab that never loaded can be told from one that stalled
      if (progressFile && existsSync(progressFile) && statSync(progressFile).mtimeMs > since) {
        try {
          const progress = JSON.parse(readFileSync(progressFile, 'utf8'));
          if (progress.step !== lastStep) {
            lastStep = progress.step;
            console.log(`  ${round((Date.now() - t0) / 1000, 0)} s: ${progress.step} (page ${progress.visibility})`);
          }
        } catch {
          // half-written: read it on the next round
        }
      }
    }
    return false;
  };
  const show = (report) => {
    console.log(JSON.stringify({ userAgent: report.userAgent, features: report.features, live: report.live, doppler: report.doppler, pause: report.pause, problems: report.problems, missingParts: report.missingParts }, null, 1));
    console.table(report.renders);
  };
  const partCount = args.parts === undefined ? 10 : Number(args.parts);
  try {
    if (partCount <= 0) {
      const since = Date.now();
      const url = `${baseUrl}/dev/audio/index.html?selftest=${name}`;
      await openInSafari(url);
      const waitS = Number(args.wait ?? 240);
      if (!(await waitFor(file, since, waitS, path.join(analysisDir, `selftest-${name}-progress.json`)))) {
        console.log(`no report from Safari after ${waitS} s (is the tab asleep in the background? ${url})`);
        process.exitCode = 1;
      } else {
        show(JSON.parse(readFileSync(file, 'utf8')));
        console.log('saved', path.relative(repoRoot, file), '- the Safari tab can be closed');
      }
    } else {
      const merged = { renders: [], problems: [], missingParts: [], parts: partCount, mode: 'one tab per part' };
      const waitS = Number(args.wait ?? 60);
      for (let part = 1; part <= partCount; part++) {
        const partFile = path.join(analysisDir, `selftest-${name}-part${part}.json`);
        let got = false;
        // a part that the tab did not finish before it was put to sleep gets one more tab
        for (let attempt = 0; attempt < 2 && !got; attempt++) {
          const since = Date.now();
          await openInSafari(`${baseUrl}/dev/audio/index.html?selftest=${name}&part=${part}&close=1`);
          got = await waitFor(partFile, since, waitS, path.join(analysisDir, `selftest-${name}-progress.json`));
          console.log(`part ${part}/${partCount}: ${got ? `reported after ${round((Date.now() - since) / 1000, 1)} s` : `no report after ${waitS} s`}`);
        }
        if (!got) {
          merged.missingParts.push(part);
          continue;
        }
        const report = JSON.parse(readFileSync(partFile, 'utf8'));
        merged.userAgent = report.userAgent;
        merged.features = report.features;
        merged.renders.push(...(report.renders ?? []));
        for (const key of ['doppler', 'pause', 'live', 'fatal']) if (report[key] !== undefined) merged[key] = report[key];
        for (const problem of report.problems ?? []) if (!merged.problems.includes(problem)) merged.problems.push(problem);
        merged.finished = report.finished;
        rmSync(partFile);
      }
      const progressFile = path.join(analysisDir, `selftest-${name}-progress.json`);
      if (existsSync(progressFile)) rmSync(progressFile);
      writeFileSync(file, JSON.stringify(merged, null, 1));
      show(merged);
      console.log('saved', path.relative(repoRoot, file));
      if (merged.missingParts.length > 0) process.exitCode = 1;
    }
  } finally {
    if (server) await server.close();
  }
} else {
  // precise heap numbers and a callable gc() for the allocation probe; harmless otherwise
  const browser = await chromium.launch({ channel: 'chrome', headless: !args.headed, args: ['--enable-precise-memory-info', '--js-flags=--expose-gc', '--mute-audio'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1080 } });
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${String(e)}`));
    await page.goto(`${baseUrl}/dev/audio/index.html?voice=${voice}`);
    await page.waitForFunction(() => window.__audioDev?.ready === true, null, { timeout: 60000 });

    if (args.soak) {
      // --soak [seconds]: a long randomised drive, both engines
      const seconds = args.soak === true ? 60 : Number(args.soak);
      const results = [];
      for (const v of ['i6-turbo', 'v12-na']) {
        for (const engine of ['worklet', 'fallback']) results.push(await page.evaluate(([s, e, id]) => window.__audioDev.soak(s, e, id), [seconds, engine, v]));
      }
      console.table(results);
      writeFileSync(path.join(analysisDir, 'soak.json'), JSON.stringify(results, null, 1));
      if (results.some((r) => r.nonFinite > 0 || r.clipped > 0)) process.exitCode = 1;
    } else if (args.inspect) {
      // --inspect tyres --frame '{"speedMps":25,"slip01":0.8}' [--camera fpv] [--seconds 5] [--wav]
      const request = { layer: String(args.inspect), camera: args.camera, seconds: args.seconds ? Number(args.seconds) : undefined, frame: JSON.parse(args.frame ?? '{}'), wav: Boolean(args.wav) };
      const result = await page.evaluate((q) => window.__audioDev.inspectLayer(q), request);
      const file = path.join(analysisDir, `inspect-${request.layer}.jpg`);
      writeFileSync(file, Buffer.from(result.imageBase64, 'base64'));
      if (result.wavBase64) writeFileSync(path.join(analysisDir, `inspect-${request.layer}.wav`), Buffer.from(result.wavBase64, 'base64'));
      console.log(JSON.stringify({ ...result, imageBase64: undefined, wavBase64: undefined, file }));
    } else if (args.score) {
      // steady states through the real graph, engine alone and in the finished mix, both engines
      const points = { 'i6-turbo': [[800, 0, 0], [1500, 0.1, 55], [2000, 0.12, 70], [2500, 0.15, 85], [4000, 1, 110], [5900, 1, 150]], 'v12-na': [[950, 0, 0], [3000, 0.12, 70], [4400, 0.15, 70], [6000, 1, 110], [9000, 1, 150]] };
      const rows = [];
      for (const v of Object.keys(points)) {
        for (const engine of ['worklet', 'fallback']) {
          for (const [rpm, throttle, speedKmh] of points[v]) {
            for (const solo of ['engine', undefined]) {
              const r = await page.evaluate((q) => window.__audioDev.engineScore(q), { voice: v, engine, rpm, throttle, speedKmh, solo });
              const s = r.score;
              rows.push({
                voice: v, engine: r.engine, heard: solo ? 'engine alone' : 'whole mix', rpm, throttle,
                'strongest %': round(s.strongestLineShare * 100, 0), order: s.strongestOrder, 'firing series %': round(s.firingSeriesShare * 100, 0), 'other orders %': round(s.otherOrdersShare * 100, 0),
                'noise %': round(s.noiseShare * 100, 0), 'HNR dB': s.harmonicToNoiseDb, 'lines<20dB': s.linesWithin20Db, 'env fluct': s.envelopeFluctuation, 'cycle mod': s.cycleModulation, centroid: s.centroidHz,
              });
            }
          }
        }
      }
      console.table(rows);
      writeFileSync(path.join(analysisDir, 'timbre.json'), JSON.stringify(rows, null, 1));
    } else if (args.doppler) {
      const rows = await page.evaluate(() => window.__audioDev.dopplerTest([30, 60, 120]));
      console.table(rows);
      // and on a live context driven by real frames (a click first: browsers need a gesture)
      await page.click('#start');
      await page.waitForFunction(() => window.__audioDev.live().state === 'running', null, { timeout: 20000 });
      const live = await page.evaluate(() => window.__audioDev.liveDopplerTest());
      console.log('live:', JSON.stringify(live));
      writeFileSync(path.join(analysisDir, 'doppler.json'), JSON.stringify({ offline: rows, live }, null, 1));
      const at60 = rows.find((r) => r.frameRate === 60);
      const liveWorst = Math.max(...live.readings.map((r) => r.sidebandDb));
      if (!at60 || at60.sidebandDb > -40 || !(liveWorst <= -40)) {
        console.log('FAIL: frame-rate sidebands above -40 dB');
        process.exitCode = 1;
      }
    } else if (args.alloc) {
      // --alloc [runs]: what update() allocates on a live context, measured a few times
      await page.click('#start');
      await page.waitForFunction(() => window.__audioDev.live().state === 'running', null, { timeout: 20000 });
      const runs = [];
      for (let k = 0; k < (args.alloc === true ? 3 : Number(args.alloc)); k++) {
        const profile = await allocationProfile(page);
        runs.push(profile);
        console.log(JSON.stringify({ loopOnly: profile.loopOnly.bytesPerFrame, withUpdate: profile.withUpdate.bytesPerFrame, microsecondsPerUpdate: profile.microsecondsPerUpdate, top: profile.withUpdate.top.slice(0, 5) }));
      }
      writeFileSync(path.join(analysisDir, 'allocation.json'), JSON.stringify(runs, null, 1));
    } else if (args.pause) {
      const result = await page.evaluate((v) => window.__audioDev.pauseTest(v), voice);
      console.log(JSON.stringify(result));
      writeFileSync(path.join(analysisDir, 'pause.json'), JSON.stringify(result, null, 1));
    } else if (args.selftest) {
      const result = await page.evaluate(() => window.__audioDev.selfTest());
      console.log(JSON.stringify({ userAgent: result.userAgent, features: result.features, live: result.live, doppler: result.doppler, pause: result.pause, problems: result.problems }, null, 1));
      console.table(result.renders);
      writeFileSync(path.join(analysisDir, 'selftest-chrome.json'), JSON.stringify(result, null, 1));
    } else if (args.mix) {
      const rows = await page.evaluate((v) => window.__audioDev.mixLevels(v), voice);
      console.table(rows);
      writeFileSync(path.join(analysisDir, `mix-levels${voice === 'i6-turbo' ? '' : `-${voice}`}.json`), JSON.stringify(rows, null, 1));
    } else if (args.master) {
      const rows = await page.evaluate(() => window.__audioDev.masterTransfer());
      console.table(rows);
      writeFileSync(path.join(analysisDir, 'master-transfer.json'), JSON.stringify(rows, null, 1));
    } else if (args.levels) {
      const rows = await page.evaluate((v) => window.__audioDev.layerLevels(v), voice);
      const table = {};
      for (const row of rows) {
        const key = `${row.scenario} [${row.camera}]`;
        table[key] ??= {};
        table[key][row.layer] = `${row.rmsDb} (pk ${row.peakDb})`;
      }
      console.table(table);
      writeFileSync(path.join(analysisDir, `layer-levels${voice === 'i6-turbo' ? '' : `-${voice}`}.json`), JSON.stringify(rows, null, 1));
    } else if (args['calibrate-fallback']) {
      const tables = await page.evaluate((v) => window.__audioDev.calibrateFallback(v), voice);
      const cols = 6;
      const prefix = voice.toUpperCase().replace(/-/g, '_');
      const rows = [];
      for (let i = 0; i < tables.exhaust.length; i += cols) rows.push('  ' + tables.exhaust.slice(i, i + cols).join(', ') + ',');
      const exhaustText = `export const ${prefix}_FALLBACK_EXHAUST_DB: readonly number[] = [\n${rows.join('\n')}\n];`;
      const intakeText = `export const ${prefix}_FALLBACK_INTAKE_DB: readonly number[] = [${tables.intake.join(', ')}];`;
      console.log(exhaustText);
      console.log(intakeText);
      if (args.write) {
        const file = path.join(repoRoot, 'src/audio/engine/calibration.ts');
        let text = readFileSync(file, 'utf8');
        const before = text;
        text = text.replace(new RegExp(`export const ${prefix}_FALLBACK_EXHAUST_DB: readonly number\\[\\] = \\[[\\s\\S]*?\\n\\];`), exhaustText);
        text = text.replace(new RegExp(`export const ${prefix}_FALLBACK_INTAKE_DB: readonly number\\[\\] = \\[[^\\]]*\\];`), intakeText);
        if (text === before) throw new Error(`could not find the fallback tables of ${voice} in ${file}`);
        writeFileSync(file, text);
        console.log('wrote', file);
      }
    } else {
      const summary = { generated: new Date().toISOString(), sampleRate, previews: [], problems };
      for (const spec of PREVIEWS) {
        if (only && !only.includes(spec.name)) continue;
        const result = await page.evaluate((request) => window.__audioDev.renderPreview(request), { ...spec, sampleRate });
        const wavFile = path.join(docsDir, `audio-preview-${spec.name}.wav`);
        writeFileSync(wavFile, Buffer.from(result.wavBase64, 'base64'));
        writeFileSync(path.join(analysisDir, `${spec.name}.jpg`), Buffer.from(result.imageBase64, 'base64'));
        writeFileSync(path.join(analysisDir, `${spec.name}.json`), JSON.stringify(result.report));
        const r = result.report;
        const row = {
          name: spec.name,
          file: path.relative(repoRoot, wavFile),
          bytes: result.wavBytes,
          engine: result.engine,
          voice: result.voice,
          seconds: r.seconds,
          renderMs: round(result.renderMs, 0),
          peakDb: round(r.levels.samplePeakDb),
          truePeakDb: round(r.levels.truePeakDb),
          clipped: r.levels.clippedSamples,
          wavClamped: result.wavClampedSamples,
          rmsDb: round(r.levels.rmsDb, 1),
          lufs: round(r.levels.lufs, 1),
          crestDb: round(r.levels.crestDb, 1),
          shortTermMinDb: round(r.shortTermDb.min, 1),
          shortTermMaxDb: round(r.shortTermDb.max, 1),
          dc: Number(r.levels.dcOffset.toExponential(1)),
          correlation: round(r.levels.correlation),
          sideToMidDb: round(r.levels.sideToMidDb, 1),
          bandsDb: `${r.bandsDb.low}/${r.bandsDb.mid}/${r.bandsDb.high}`,
          centroidVsRpm: round(r.centroidVsRpm),
          levelVsThrottle: round(r.levelVsThrottle),
          tracked: `${r.tracking.tracked}/${r.tracking.frames}`,
          trackErrPct: round(r.tracking.medianErrorPercent),
          trackErrP90Pct: round(r.tracking.p90ErrorPercent),
          doppler: r.doppler ? `${round(r.doppler.measuredRatio, 3)} (expected ${round(r.doppler.expectedRatio, 3)})` : '',
          birds: result.birdsHealthy,
        };
        summary.previews.push(row);
        console.log(JSON.stringify(row));
      }
      // the engine alone over the drive cycle: this is where "the timbre follows the revs" is read
      summary.engineOnly = [];
      for (const [v, e] of [['i6-turbo', 'worklet'], ['i6-turbo', 'fallback'], ['v12-na', 'worklet'], ['v12-na', 'fallback']]) summary.engineOnly.push(await page.evaluate(([id, kind]) => window.__audioDev.engineTimbreOverDrive(id, kind), [v, e]));
      for (const row of summary.engineOnly) console.log('engine alone', JSON.stringify(row));
      summary.benchmark = [await page.evaluate(() => window.__audioDev.benchmark(10, 48000, 'i6-turbo')), await page.evaluate(() => window.__audioDev.benchmark(10, 48000, 'v12-na'))];
      console.log('benchmark', JSON.stringify(summary.benchmark));
      summary.soundBank = await page.evaluate(() => window.__audioDev.soundBankMs());
      console.log('sound bank synthesis', JSON.stringify(summary.soundBank));

      if (args.smoke) {
        // a real click is a user gesture: the context may start
        await page.click('#start');
        await page.waitForFunction(() => window.__audioDev.live().state === 'running', null, { timeout: 20000 });
        // two drive cycles in real time: long enough for the worklet to report its own load a few times
        await page.click('#cycle-drive');
        await page.waitForTimeout(11500);
        await page.click('#cycle-drive');
        await page.waitForTimeout(5000);
        // pause in the middle of the pull: the car goes, the menu click stays
        const driving = await page.evaluate(() => window.__audioDev.listen(400));
        await page.check('#paused');
        await page.waitForTimeout(250);
        // (a long window: on a busy machine the click below can take a few hundred milliseconds to land)
        const pausedLevel = page.evaluate(() => window.__audioDev.listen(1600));
        await page.waitForTimeout(100);
        await page.click('#ui-confirm');
        const paused = await pausedLevel;
        await page.uncheck('#paused');
        await page.waitForTimeout(300);
        const resumed = await page.evaluate(() => window.__audioDev.listen(400));
        summary.livePause = { drivingDb: driving.rmsDb, pausedDb: paused.rmsDb, pausedPeakDb: paused.peakDb, resumedDb: resumed.rmsDb };
        await page.waitForTimeout(5500);
        // another car, live
        await page.selectOption('#voice', 'v12-na');
        await page.waitForTimeout(600);
        summary.liveOtherCar = await page.evaluate(() => ({ voice: window.__audioDev.live().voice, engine: window.__audioDev.live().engine }));
        await page.selectOption('#voice', 'i6-turbo');
        await page.waitForTimeout(600);
        summary.live = await page.evaluate(() => window.__audioDev.live());
        await page.click('#suspend');
        await page.waitForTimeout(400);
        summary.liveAfterSuspend = await page.evaluate(() => window.__audioDev.live().state);
        await page.click('#start');
        await page.waitForTimeout(400);
        summary.liveAfterResume = await page.evaluate(() => window.__audioDev.live().state);
        // a hidden tab must go quiet by itself and come back by itself
        const setHidden = (hidden) =>
          page.evaluate((h) => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
            document.dispatchEvent(new Event('visibilitychange'));
          }, hidden);
        await setHidden(true);
        await page.waitForTimeout(400);
        summary.liveWhenHidden = await page.evaluate(() => window.__audioDev.live().state);
        await setHidden(false);
        await page.waitForTimeout(400);
        summary.liveWhenVisibleAgain = await page.evaluate(() => window.__audioDev.live().state);
        console.log('live', JSON.stringify(summary.live), 'pause:', JSON.stringify(summary.livePause), 'other car:', JSON.stringify(summary.liveOtherCar), 'after suspend:', summary.liveAfterSuspend, 'after resume:', summary.liveAfterResume, 'tab hidden:', summary.liveWhenHidden, 'tab visible again:', summary.liveWhenVisibleAgain);
        await page.click('#cycle-stop');
        summary.allocation = await allocationProfile(page);
        console.log('allocation', JSON.stringify(summary.allocation));
        await page.screenshot({ path: path.join(analysisDir, 'bench.png'), fullPage: true });
      }
      if (!only) writeFileSync(path.join(analysisDir, 'summary.json'), JSON.stringify(summary, null, 1));
    }
    if (problems.length) {
      console.log('PROBLEMS:\n' + problems.join('\n'));
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    if (server) await server.close();
  }
}
