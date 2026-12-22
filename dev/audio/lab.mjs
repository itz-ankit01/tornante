// Engine-voice lab: runs the engine DSP in Node (no browser) to measure and inspect it.
//
//   node dev/audio/lab.mjs steady --rpm 2500 --throttle 0.15 [--seconds 2] [--out DIR]
//   node dev/audio/lab.mjs score                                 (how engine-like: order richness, noise, modulation)
//   node dev/audio/lab.mjs sweep  [--throttle 1] [--seconds 8]  [--out DIR]
//   node dev/audio/lab.mjs cycle  [--name drive]                [--out DIR]
//   node dev/audio/lab.mjs wave   --rpm 2500 --throttle 0.15    (time-domain view of the stems)
//   node dev/audio/lab.mjs grid                                  (loudness and timbre table)
//   node dev/audio/lab.mjs scan                                  (level against the loudness law across engine speed)
//   node dev/audio/lab.mjs bench                                 (real-time factor)
//   node dev/audio/lab.mjs calibrate [--write]                   (measure the loudness tables)
//   node dev/audio/lab.mjs impacts                               (light, medium and heavy hit: bands, lengths, plot)
//
// Every command takes --voice i6-turbo | v12-na (default i6-turbo) and, optionally, the car's
// own rev range with --idle and --redline.
// WAV files and plots go to --out (default: tools/state/audio-lab inside the project, which git ignores).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTsLoader, encodePng, parseArgs, repoRoot, round } from './node-tools.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? 'steady';
const outDir = path.resolve(args.out ?? path.join(repoRoot, 'tools/state/audio-lab'));
mkdirSync(outDir, { recursive: true });
const fs = Number(args.rate ?? 44100);
const BLOCK = 128;

const loader = await createTsLoader();
try {
  const { EngineDsp } = await loader.load('/src/audio/engine/dsp.ts');
  const cal = await loader.load('/src/audio/engine/calibration.ts');
  const voices = await loader.load('/src/audio/engine/voices.ts');
  const map = await loader.load('/src/audio/mapping.ts');
  const an = await loader.load('/src/audio/tools/analysis.ts');
  const tim = await loader.load('/src/audio/tools/timbre.ts');
  const wav = await loader.load('/src/audio/tools/wav.ts');
  const spec = await loader.load('/src/audio/tools/spectrogram.ts');
  const cyc = await loader.load('/src/audio/tools/drive-cycle.ts');

  const voiceId = args.voice ?? voices.DEFAULT_VOICE_ID;
  if (!voices.isVoiceId(voiceId)) throw new Error(`unknown voice "${voiceId}" (have: ${voices.VOICE_IDS.join(', ')})`);
  // --set "exhaust.rasp.base=0.05;exhaust.bankGain=[1,0.7]" : try a change without editing voices.ts
  const voice = structuredClone(voices.VOICES[voiceId]);
  for (const assignment of String(args.set ?? '').split(';').filter(Boolean)) {
    const [key, value] = assignment.split('=');
    const parts = key.trim().split('.');
    let target = voice;
    for (const part of parts.slice(0, -1)) target = target[part];
    if (target === undefined || !(parts[parts.length - 1] in target)) throw new Error(`no such voice field: ${key}`);
    target[parts[parts.length - 1]] = JSON.parse(value);
  }
  const idleRpm = Number(args.idle ?? voice.idleRpm);
  const redlineRpm = Number(args.redline ?? voice.redlineRpm);
  const to01 = (rpm) => map.rpmTo01(rpm, idleRpm, redlineRpm);

  /** Render the four stems for `seconds`, calling `control(dsp, t)` before every block. */
  function render(seconds, control, options = {}) {
    const dsp = new EngineDsp({ sampleRate: fs, seed: options.seed ?? 7, voice, idleRpm, redlineRpm });
    if (options.setup) options.setup(dsp);
    const n = Math.round(seconds * fs);
    const stems = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    const scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK)];
    const rpm = new Float32Array(Math.ceil(n / BLOCK));
    for (let s = 0, b = 0; s < n; s += BLOCK, b++) {
      const frames = Math.min(BLOCK, n - s);
      control(dsp, s / fs);
      dsp.process(scratch[0], scratch[1], scratch[2], scratch[3], frames);
      for (let c = 0; c < 4; c++) stems[c].set(scratch[c].subarray(0, frames), s);
      rpm[b] = dsp.rpm;
    }
    return { stems, rpm, dsp };
  }

  /** The exterior balance the mixer uses (mid plus a high-passed side), for listening and plots. */
  function exteriorMix(stems, width = 0.55) {
    const n = stems[0].length;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    const k = 1 - Math.exp((-2 * Math.PI * 260) / fs);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const mid = 0.6 * stems[0][i] + 0.4 * stems[1][i];
      const side = 0.5 * (stems[0][i] - stems[1][i]);
      lp += k * (side - lp);
      const wide = width * (side - lp);
      const centre = mid + 0.5 * stems[2][i] + 0.63 * stems[3][i];
      left[i] = centre + wide;
      right[i] = centre - wide;
    }
    return [left, right];
  }

  const monoOf = (l, r) => {
    const m = new Float32Array(l.length);
    for (let i = 0; i < m.length; i++) m[i] = 0.5 * (l[i] + r[i]);
    return m;
  };

  /** Level of the exhaust as it is heard: the two tailpipes summed. */
  const exhaustDb = (stems, from = 0, to = stems[0].length) => {
    let sum = 0;
    for (let i = from; i < to; i++) {
      const mid = 0.5 * (stems[0][i] + stems[1][i]);
      sum += mid * mid;
    }
    return an.toDb(Math.sqrt(sum / Math.max(1, to - from)));
  };

  function save(name, left, right) {
    const { bytes } = wav.encodeWav16([left, right], fs);
    const file = path.join(outDir, `${name}.wav`);
    writeFileSync(file, bytes);
    return file;
  }

  function savePng(name, image) {
    const file = path.join(outDir, `${name}.png`);
    writeFileSync(file, encodePng(image));
    return file;
  }

  const steadyControl = (rpm, throttle) => (dsp) => {
    dsp.rpm01 = to01(rpm);
    dsp.throttle = throttle;
  };

  const lineSummary = (score) => score.topLines.map((l) => `${l.order}@${l.hz}:${l.db}`).join(' ');

  if (command === 'steady') {
    const rpm = Number(args.rpm ?? 2500);
    const throttle = Number(args.throttle ?? 0.15);
    const seconds = Number(args.seconds ?? 4);
    const r = render(seconds + 1.2, steadyControl(rpm, throttle), {
      setup: (dsp) => {
        if (args.raw) dsp.calibrated = false;
        if (args.clean) dsp.randomness = 0;
        if (args.still) dsp.wander = 0;
        if (args.burble !== undefined) dsp.burble = Number(args.burble);
      },
    });
    const skip = Math.round(1.2 * fs); // settle
    const stems = r.stems.map((s) => s.subarray(skip));
    const [l, rr] = exteriorMix(stems);
    const mono = monoOf(l, rr);
    const name = `steady-${voiceId}-${rpm}-${Math.round(throttle * 100)}`;
    const levels = an.summariseLevels(l, rr, fs);
    const score = tim.timbreScore(mono, fs, rpm, voice.cylinders);
    const exhaustOnly = monoOf(stems[0], stems[1]);
    const exhaustScore = tim.timbreScore(exhaustOnly, fs, rpm, voice.cylinders);
    const firing = map.firingHz(rpm, voice.cylinders);
    console.log(JSON.stringify({
      voice: voiceId, rpm, throttle, firingHz: round(firing, 1), load: round(r.dsp.load, 3), boost: round(r.dsp.boost, 3),
      stemsDb: { exhaust: round(exhaustDb(stems), 1), intake: round(an.toDb(an.rms(stems[2])), 1), mechanical: round(an.toDb(an.rms(stems[3])), 1) },
      stemPeaksDb: { exhaustL: round(an.toDb(an.peakAbs(stems[0])), 1), exhaustR: round(an.toDb(an.peakAbs(stems[1])), 1), intake: round(an.toDb(an.peakAbs(stems[2])), 1), mechanical: round(an.toDb(an.peakAbs(stems[3])), 1) },
      mix: { rmsDb: round(levels.rmsDb, 1), peakDb: round(levels.samplePeakDb, 1), crestDb: round(levels.crestDb, 1), lufs: round(levels.lufs, 1), correlation: round(levels.correlation, 2), sideToMidDb: round(levels.sideToMidDb, 1) },
      score: { ...score, topLines: undefined },
      lines: lineSummary(score),
      exhaustOnly: { strongestLineShare: exhaustScore.strongestLineShare, harmonicToNoiseDb: exhaustScore.harmonicToNoiseDb },
    }, null, 1));
    const markers = [];
    for (let k = 1; k * firing < fs / 2; k++) markers.push(k * firing);
    console.log('wav ', save(name, l, rr));
    const fftSize = 16384;
    const mag = an.averageSpectrum(mono, fftSize, fftSize / 4);
    console.log('png ', savePng(name, spec.renderSpectrumPlot(mag, fs, fftSize, { title: `${voiceId.toUpperCase()}  ${rpm} RPM  THROTTLE ${throttle}  FIRING ${Math.round(firing)} HZ`, markersHz: markers })));
  } else if (command === 'score') {
    // the scorecard: how far from a pure tone the voice is at the states a drive spends its time in
    const span = voice.redlineRpm - voice.idleRpm;
    const points = args.points
      ? String(args.points).split(',').map((p) => p.split(':').map(Number))
      : [
          [idleRpm, 0],
          [Math.round(voice.idleRpm + 0.11 * span), 0.1],
          [Math.round(voice.idleRpm + 0.19 * span), 0.12],
          [Math.round(voice.idleRpm + 0.27 * span), 0.15],
          [Math.round(voice.idleRpm + 0.36 * span), 0.25],
          [Math.round(voice.idleRpm + 0.5 * span), 0.5],
          [Math.round(voice.idleRpm + 0.5 * span), 1],
          [Math.round(voice.idleRpm + 0.8 * span), 1],
          [Math.round(voice.idleRpm + 0.6 * span), 0],
        ];
    const rows = [];
    for (const [rpm, throttle] of points) {
      const setup = (still) => (dsp) => { dsp.burble = 0; if (args.clean) dsp.randomness = 0; if (still || args.still) dsp.wander = 0; };
      const scoreOf = (r) => {
        const stems = r.stems.map((s) => s.subarray(Math.round(1.2 * fs)));
        const [l, rr] = exteriorMix(stems);
        return { stems, score: tim.timbreScore(monoOf(l, rr), fs, rpm, voice.cylinders) };
      };
      const r = render(5.4, steadyControl(rpm, throttle), { setup: setup(false) });
      const { stems, score: s } = scoreOf(r);
      // Tone against noise is measured with the slow wander off: a line that drifts over four
      // seconds would otherwise be counted as noise, which it is not to the ear.
      const still = scoreOf(render(5.4, steadyControl(rpm, throttle), { setup: setup(true) })).score;
      rows.push({
        rpm, thr: throttle, load: round(r.dsp.load, 2),
        'strongest %': round(still.strongestLineShare * 100, 0), order: still.strongestOrder,
        'firing series %': round(still.firingSeriesShare * 100, 0), 'other orders %': round(still.otherOrdersShare * 100, 0), 'noise %': round(still.noiseShare * 100, 0),
        'HNR dB': still.harmonicToNoiseDb, 'lines<20dB': still.linesWithin20Db, 'lines<30dB': still.linesWithin30Db,
        'env fluct': s.envelopeFluctuation, 'cycle mod': s.cycleModulation,
        centroid: s.centroidHz, 'sub/low/mid/high %': `${round(s.bands.sub * 100, 0)}/${round(s.bands.low * 100, 0)}/${round(s.bands.mid * 100, 0)}/${round(s.bands.high * 100, 0)}`,
        'mech dB': round(an.toDb(an.rms(stems[3])) - exhaustDb(stems), 1),
        'intake dB': round(an.toDb(an.rms(stems[2])) - exhaustDb(stems), 1),
      });
      if (args.lines) console.log(`${rpm} rpm thr ${throttle}: ${lineSummary(still)}`);
    }
    console.table(rows);
    if (args.json) writeFileSync(path.resolve(String(args.json)), JSON.stringify({ voice: voiceId, idleRpm, redlineRpm, rows }, null, 1));
  } else if (command === 'wave') {
    // time-domain view: the four stems over a few dozen milliseconds
    const rpm = Number(args.rpm ?? 2500);
    const throttle = Number(args.throttle ?? 0.15);
    const ms = Number(args.ms ?? 80);
    const r = render(1.9, steadyControl(rpm, throttle));
    const a = Math.round(1.5 * fs);
    const b = a + Math.round((ms / 1000) * fs);
    const [l, rr] = exteriorMix(r.stems);
    const traces = [monoOf(l, rr).subarray(a, b), r.stems[0].subarray(a, b), r.stems[1].subarray(a, b), r.stems[2].subarray(a, b), r.stems[3].subarray(a, b)];
    console.log('png ', savePng(`wave-${voiceId}-${rpm}-${Math.round(throttle * 100)}`, spec.renderWaveform(traces, fs, { title: `${rpm} RPM THROTTLE ${throttle}: MIX / EXHAUST L / EXHAUST R / INTAKE / MECHANICAL (MS)`, height: 120 })));
  } else if (command === 'sweep') {
    const throttle = Number(args.throttle ?? 1);
    const seconds = Number(args.seconds ?? 8);
    const r = render(seconds, (dsp, t) => {
      dsp.rpm01 = Math.min(1, Math.max(0, (t - 0.5) / (seconds - 1)));
      dsp.throttle = throttle;
    });
    const [l, rr] = exteriorMix(r.stems);
    const name = `sweep-${voiceId}-${Math.round(throttle * 100)}`;
    const time = Float32Array.from(r.rpm, (_, i) => (i * BLOCK) / fs);
    const firing = Float32Array.from(r.rpm, (v) => map.firingHz(v, voice.cylinders));
    const track = an.spectralTrack(monoOf(l, rr), fs);
    console.log('wav ', save(name, l, rr));
    console.log('png ', savePng(name, spec.renderSpectrogram(monoOf(l, rr), fs, { title: `${voiceId.toUpperCase()}  RPM SWEEP  THROTTLE ${throttle}`, overlays: [{ time, hz: firing, color: [255, 255, 255] }] })));
    const pick = (arr, k) => Array.from({ length: k }, (_, i) => round(arr[Math.floor((i + 0.5) * arr.length / k)], 1));
    console.log(JSON.stringify({ centroidHz: pick(track.centroidHz, 12), rmsDb: pick(track.rmsDb, 12), levels: an.summariseLevels(l, rr, fs) }));
  } else if (command === 'cycle') {
    const def = { ...cyc.CYCLES[args.name ?? 'drive'], voice: voiceId };
    const cycle = cyc.simulateDriveCycle(def);
    let lastGear = cycle.frames[0].gear;
    const r = render(def.duration, (dsp, t) => {
      const f = cyc.cycleFrameAt(cycle, t);
      dsp.rpm01 = f.rpm01;
      dsp.throttle = f.throttle;
      if (f.gear !== lastGear) {
        dsp.shift(f.gear > lastGear ? 1 : -1);
        lastGear = f.gear;
      }
    }, { setup: (dsp) => { if (args.burble !== undefined) dsp.burble = Number(args.burble); } });
    const [l, rr] = exteriorMix(r.stems);
    const name = `cycle-${voiceId}-${def.name}`;
    const time = Float32Array.from(r.rpm, (_, i) => (i * BLOCK) / fs);
    const firing = Float32Array.from(r.rpm, (v) => map.firingHz(v, voice.cylinders));
    console.log('wav ', save(name, l, rr));
    console.log('png ', savePng(name, spec.renderSpectrogram(monoOf(l, rr), fs, { title: `${voiceId.toUpperCase()}  ENGINE ONLY  CYCLE ${def.name}`, overlays: [{ time, hz: firing, color: [255, 255, 255] }] })));
    if (args.zoom) {
      // --zoom from,to : a short-window spectrogram of part of the cycle (transients stay sharp)
      const [from, to] = String(args.zoom).split(',').map(Number);
      const a = Math.round(from * fs);
      const b = Math.round(to * fs);
      const zt = [];
      const zh = [];
      for (let i = 0; i < time.length; i++) if (time[i] >= from && time[i] <= to) { zt.push(time[i] - from); zh.push(firing[i]); }
      console.log('png ', savePng(`${name}-zoom`, spec.renderSpectrogram(monoOf(l, rr).subarray(a, b), fs, { title: `ZOOM ${from}-${to} S`, fftSize: 1024, overlays: [{ time: zt, hz: zh, color: [255, 255, 255] }] })));
    }
    console.log(JSON.stringify({ shifts: cycle.shifts.map((s) => `${round(s.t)}s ${s.from}>${s.to}`), levels: an.summariseLevels(l, rr, fs) }));
    const at = (t) => cyc.cycleFrameAt(cycle, t);
    for (let t = 0; t <= def.duration; t += 0.5) {
      const f = at(t);
      const s = Math.round(t * fs);
      console.log(`${t.toFixed(1)}s gear ${f.gear} rpm ${Math.round(f.rpm)} thr ${f.throttle.toFixed(2)} v ${(f.speedMps * 3.6).toFixed(0)} km/h slip ${f.slip01.toFixed(2)}  rms ${round(an.toDb(an.rms(monoOf(l, rr), s, s + fs / 4)), 1)} dB`);
    }
  } else if (command === 'grid') {
    const rows = [];
    const span = redlineRpm - idleRpm;
    for (const rpm of [0, 0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1].map((x) => Math.round(idleRpm + x * span))) {
      for (const throttle of [0, 0.15, 0.5, 1]) {
        const r = render(2.6, (dsp) => {
          dsp.rpm01 = to01(rpm);
          dsp.throttle = throttle;
          dsp.burble = 0;
        });
        const stems = r.stems.map((s) => s.subarray(Math.round(1.2 * fs)));
        const [l, rr] = exteriorMix(stems);
        const lev = an.summariseLevels(l, rr, fs);
        const mag = an.averageSpectrum(monoOf(l, rr), 8192);
        rows.push({
          rpm, throttle, load: round(r.dsp.load, 2),
          targetDb: round(map.engineLoudnessDb(voice, to01(rpm), r.dsp.load), 1),
          exhaustDb: round(exhaustDb(stems), 1),
          intakeDb: round(an.toDb(an.rms(stems[2])), 1),
          mechDb: round(an.toDb(an.rms(stems[3])), 1),
          mixDb: round(lev.rmsDb, 1), crest: round(lev.crestDb, 1), peakDb: round(lev.samplePeakDb, 1),
          centroid: Math.round(an.spectralCentroidHz(mag, fs, 8192)),
          corr: round(lev.correlation, 2),
        });
      }
    }
    console.table(rows);
  } else if (command === 'scan') {
    // level against the loudness target across engine speed: shows pipe resonances and stale tables
    const throttles = String(args.throttle ?? '0,0.1,0.5,1').split(',').map(Number);
    const from = Number(args.from ?? idleRpm);
    const to = Number(args.to ?? redlineRpm);
    const step = Number(args.step ?? Math.round((redlineRpm - idleRpm) / 32 / 50) * 50);
    const rows = [];
    let worst = 0;
    for (let rpm = from; rpm <= to; rpm += step) {
      const row = { rpm };
      for (const throttle of throttles) {
        const r = render(2.2, (dsp) => {
          dsp.rpm01 = to01(rpm);
          dsp.throttle = throttle;
          dsp.burble = 0;
        });
        const settle = Math.round(1.2 * fs);
        const level = exhaustDb(r.stems, settle);
        // at the redline with the pedal down the rev limiter is cutting: that is a hole in the sound by design, not a table error
        if (to01(rpm) >= voice.limiter.rpm01 && throttle > 0.5) {
          row[`thr ${throttle}`] = `${round(level, 1)} (limiter)`;
          continue;
        }
        const error = level - map.engineLoudnessDb(voice, to01(rpm), r.dsp.load);
        worst = Math.max(worst, Math.abs(error));
        row[`thr ${throttle}`] = `${round(level, 1)} (${error >= 0 ? '+' : ''}${round(error, 1)})`;
      }
      rows.push(row);
    }
    console.table(rows);
    console.log(`worst deviation from the loudness law: ${round(worst, 1)} dB`);
  } else if (command === 'bench') {
    const seconds = 20;
    const control = (dsp, t) => {
      dsp.rpm01 = 0.5 + 0.5 * Math.sin(t * 2);
      dsp.throttle = t % 3 < 2 ? 1 : 0;
    };
    render(2, control); // warm up the JIT
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    render(seconds, control);
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    // CPU time, not wall time: the machine may be busy with other work
    console.log(JSON.stringify({ voice: voiceId, sampleRate: fs, seconds, cpuMs: round(cpuMs, 1), wallMs: round(wallMs, 1), realTimeFactor: round((seconds * 1000) / cpuMs, 1), percentOfOneCore: round((cpuMs / (seconds * 1000)) * 100, 2), note: 'runs through the Vite module runner; the bundled worklet is faster' }));
  } else if (command === 'calibrate') {
    // Each grid point is the power average over a small band of engine speeds: the table then
    // holds the smooth trend only, and the natural ripple of harmonics crossing pipe resonances
    // stays in the sound instead of being flattened at the grid points. The dsp is given a rev
    // range wide enough to reach every row.
    const table = cal.calibrationFor(voiceId);
    const lo = Math.min(table.rpm[0] * 0.9, voice.idleRpm);
    const hi = Math.max(table.rpm[table.rpm.length - 1] * 1.1, voice.redlineRpm);
    const spread = [0.94, 0.96, 0.98, 1, 1.02, 1.04, 1.06];
    const settle = Math.round(1.0 * fs);
    const measure = (rpm, load, pick) => {
      let power = 0;
      let count = 0;
      for (const factor of spread) {
        const dsp = new EngineDsp({ sampleRate: fs, seed: 11 + count, voice, idleRpm: lo, redlineRpm: hi });
        dsp.calibrated = false;
        dsp.burble = 0;
        dsp.wander = 0;
        dsp.rpm01 = map.rpmTo01(rpm * factor, lo, hi);
        dsp.throttle = load;
        dsp.loadOverride = load;
        const n = Math.round(2.0 * fs);
        const stems = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
        const scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK), new Float32Array(BLOCK)];
        for (let s = 0; s < n; s += BLOCK) {
          const frames = Math.min(BLOCK, n - s);
          dsp.process(scratch[0], scratch[1], scratch[2], scratch[3], frames);
          for (let c = 0; c < 4; c++) stems[c].set(scratch[c].subarray(0, frames), s);
        }
        power += 10 ** (pick(stems) / 10);
        count++;
      }
      return round(10 * Math.log10(power / count), 2);
    };
    const raw = [];
    for (const rpm of table.rpm) {
      for (const load of table.load) raw.push(measure(rpm, load, (stems) => exhaustDb(stems, settle, stems[0].length)));
    }
    const intake = [];
    for (const rpm of table.rpm) intake.push(measure(rpm, 1, (stems) => an.toDb(an.rms(stems[2], settle, stems[2].length))));
    const cols = table.load.length;
    const prefix = voiceId.toUpperCase().replace(/-/g, '_');
    const rowsText = [];
    for (let i = 0; i < table.rpm.length; i++) rowsText.push('  ' + raw.slice(i * cols, (i + 1) * cols).join(', ') + ',');
    const tableText = `export const ${prefix}_EXHAUST_DB: readonly number[] = [\n${rowsText.join('\n')}\n];`;
    const intakeText = `export const ${prefix}_INTAKE_DB: readonly number[] = [${intake.join(', ')}];`;
    console.log(tableText);
    console.log(intakeText);
    if (args.write) {
      const file = path.join(repoRoot, 'src/audio/engine/calibration.ts');
      let text = readFileSync(file, 'utf8');
      const before = text;
      text = text.replace(new RegExp(`export const ${prefix}_EXHAUST_DB: readonly number\\[\\] = \\[[\\s\\S]*?\\n\\];`), tableText);
      text = text.replace(new RegExp(`export const ${prefix}_INTAKE_DB: readonly number\\[\\] = \\[[^\\]]*\\];`), intakeText);
      if (text === before) throw new Error(`could not find the tables of ${voiceId} in ${file}`);
      writeFileSync(file, text);
      console.log('wrote', file);
    }
  } else if (command === 'impacts') {
    // the impact layers as oneshots.ts mixes them (no pitch variation), light, medium and heavy:
    // where the energy sits, how long each lasts, and a spectrogram to look at
    const synth = await loader.load('/src/audio/layers/synth.ts');
    const shots = await loader.load('/src/audio/layers/oneshots.ts');
    const { Prng } = await loader.load('/src/audio/prng.ts');
    const rnd = (salt) => new Prng(0x70a17e ^ Math.imul(salt, 0x9e3779b1));
    const t0 = performance.now();
    const body = synth.impactBody(fs, rnd(15));
    const crunch = synth.impactCrunch(fs, rnd(11));
    const thump = synth.impactThump(fs, rnd(9));
    const scrape = synth.impactScrape(fs, rnd(17));
    const glass = synth.impactGlass(fs, rnd(13));
    const debris = synth.impactDebris(fs, rnd(14));
    const synthMs = performance.now() - t0;
    const strengths = String(args.strengths ?? '0.18,0.5,1').split(',').map(Number);
    const gap = 2.6;
    const n = Math.round(strengths.length * gap * fs);
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    const add = (buffer, at, gain, fadeAfter = 0, fadeTau = 0.1) => {
      const l = buffer.left ?? buffer;
      const r = buffer.right ?? buffer;
      const start = Math.round(at * fs);
      for (let i = 0; i < l.length && start + i < n; i++) {
        const t = i / fs;
        const fade = fadeAfter > 0 && t > fadeAfter ? Math.exp(-(t - fadeAfter) / fadeTau) : 1;
        left[start + i] += l[i] * gain * fade;
        right[start + i] += r[i] * gain * fade;
      }
    };
    const rows = [];
    strengths.forEach((s, k) => {
      const at = 0.3 + k * gap;
      add(body, at, map.dbToGain(shots.IMPACT.bodyDb) * map.impactBody(s));
      add(thump, at, map.dbToGain(shots.IMPACT.thumpDb) * map.impactThump(s));
      if (map.impactCrunch(s) > 0.01) add(crunch, at + 0.006, map.dbToGain(shots.IMPACT.crunchDb) * map.impactCrunch(s), map.impactCrunchSeconds(s), 0.07 + 0.08 * s);
      if (map.impactScrape(s) > 0.01) add(scrape, at + 0.03, map.dbToGain(shots.IMPACT.scrapeDb) * map.impactScrape(s), map.impactScrapeSeconds(s) * 0.45, map.impactScrapeSeconds(s) * 0.2);
      if (map.impactGlass(s) > 0.01) add(glass, at + 0.012, map.dbToGain(shots.IMPACT.glassDb) * map.impactGlass(s));
      if (map.impactDebris(s) > 0.01) add(debris, at + 0.05, map.dbToGain(shots.IMPACT.debrisDb) * map.impactDebris(s));
      const a = Math.round((at - 0.02) * fs);
      const b = Math.round((at + gap - 0.3) * fs);
      const seg = monoOf(left.subarray(a, b), right.subarray(a, b));
      // band shares over the first 0.7 s
      const fftSize = 32768;
      const stft = new an.Stft(fftSize);
      const mag = stft.magnitudes(seg, 0, new Float32Array(stft.bins));
      const binHz = fs / fftSize;
      const band = (lo, hi) => { let p = 0; for (let j = Math.ceil(lo / binHz); j * binHz < hi && j < mag.length; j++) p += mag[j] * mag[j]; return p; };
      const total = band(20, fs / 2);
      // envelope in 5 ms steps
      const hop = Math.round(0.005 * fs);
      const env = [];
      for (let i = 0; i + hop <= seg.length; i += hop) env.push(an.rms(seg, i, i + hop));
      const peakEnv = Math.max(...env);
      const peakAt = env.indexOf(peakEnv);
      const lastAbove = (db) => { let last = peakAt; for (let i = peakAt; i < env.length; i++) if (env[i] > peakEnv * 10 ** (db / 20)) last = i; return (last - peakAt) * 5; };
      let peak = 0;
      for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
      rows.push({
        strength: s, 'peak dBFS': round(an.toDb(peak), 1),
        '<150 Hz %': round((100 * band(20, 150)) / total, 1), '150-1k %': round((100 * band(150, 1000)) / total, 1), '1-5k %': round((100 * band(1000, 5000)) / total, 1), '>5k %': round((100 * band(5000, fs / 2)) / total, 1),
        centroid: Math.round(an.spectralCentroidHz(mag, fs, fftSize)),
        'ms above -20 dB': lastAbove(-20), 'ms above -40 dB': lastAbove(-40),
      });
    });
    console.table(rows);
    console.log(`synthesis of the six buffers: ${round(synthMs, 1)} ms`);
    const levels = (b) => round(an.toDb(Math.max(an.peakAbs(b.left ?? b), an.peakAbs(b.right ?? b))), 2);
    console.log('buffer peaks (dB):', JSON.stringify({ body: levels(body), crunch: levels(crunch), thump: levels(thump), scrape: levels(scrape), glass: levels(glass), debris: levels(debris) }));
    console.log('wav ', save('impacts', left, right));
    console.log('png ', savePng('impacts', spec.renderSpectrogram(monoOf(left, right), fs, { title: `IMPACTS  ${strengths.join(' / ')}`, fftSize: 1024, minDb: -90, maxDb: -15 })));
  } else {
    console.error(`unknown command "${command}"`);
    process.exitCode = 1;
  }
} finally {
  await loader.close();
}
