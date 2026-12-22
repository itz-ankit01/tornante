/**
 * Audio bench: audition every layer with sliders, run the scripted cycles live, and render them
 * offline with numbers and a spectrogram. Served by `npx vite --config dev/audio/vite.config.ts`
 * on http://localhost:5179/dev/audio/ ; dev/audio/render.mjs drives the same page headlessly.
 *
 *   ?voice=v12-na      start with another engine voice
 *   ?engine=fallback   force the oscillator engine
 *   ?selftest=NAME     run the browser self-test at once and post the result to the dev server
 *                      (dev/audio/analysis/selftest-NAME.json); this is how Safari is checked
 *     &part=K          only item K of the self-test (1 to 10), reported as selftest-NAME-partK
 *     &close=1         close the tab when the report is saved (works in Safari for a tab another program opened)
 */
import type { CameraMode } from '../../src/app/types';
import { type AudioBus, type AudioFrame, type AudioHandle, type AudioSurface, type EngineKind, type EngineVoiceId, VOICE_IDS, createAudio, isVoiceId, rpmTo01, unlockOnFirstGesture } from '../../src/audio';
import { type AudioDebugOptions, audioInternals } from '../../src/audio/audio';
import { calibrationFor } from '../../src/audio/engine/calibration';
import { EngineDsp } from '../../src/audio/engine/dsp';
import { createFallbackEngine } from '../../src/audio/engine/fallback';
import { VOICES } from '../../src/audio/engine/voices';
import { SoundBank } from '../../src/audio/layers/data';
import { clamp, clamp01, firingHz, rpmFrom01 } from '../../src/audio/mapping';
import { createMasterChain } from '../../src/audio/master';
import { lfoBuffer, stereoBuffer } from '../../src/audio/nodes';
import { Prng } from '../../src/audio/prng';
import { rms, summariseLevels, toDb } from '../../src/audio/tools/analysis';
import { CYCLES, type CycleDefinition, type CycleEvent, type CycleKey, DEMO_CARS, type DemoCar, type DriveCycle, cycleEventsBetween, cycleFrameAt, demoRpmFor, demoTorque, simulateDriveCycle } from '../../src/audio/tools/drive-cycle';
import { renderOffline } from '../../src/audio/tools/offline';
import { type RenderReport, analyseRender, audibleRpm, mono } from '../../src/audio/tools/report';
import { sidebands } from '../../src/audio/tools/sidebands';
import { type Image, renderSpectrogram } from '../../src/audio/tools/spectrogram';
import { type TimbreScore, timbreScore } from '../../src/audio/tools/timbre';
import { bytesToBase64, encodeWav16 } from '../../src/audio/tools/wav';
import { GAME_TITLE } from '../../src/config/brand';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const query = new URLSearchParams(location.search);
document.title = `${GAME_TITLE} · audio bench`;
$('title').textContent = `${GAME_TITLE} · audio bench`;

// everything that goes wrong on this page is kept, for the self-test report
const pageProblems: string[] = [];
addEventListener('error', (e) => pageProblems.push(`error: ${e.message}`));
addEventListener('unhandledrejection', (e) => pageProblems.push(`unhandled rejection: ${String((e as PromiseRejectionEvent).reason)}`));
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]): void => {
  pageProblems.push(`console.error: ${args.map(String).join(' ')}`);
  consoleError(...args);
};

// ---------------------------------------------------------------------------------------------
// Live audio
// ---------------------------------------------------------------------------------------------

const engineChoice = (query.get('engine') ?? 'auto') as 'auto' | 'worklet' | 'fallback';
const queryVoice = query.get('voice');
let voiceId: EngineVoiceId = isVoiceId(queryVoice) ? queryVoice : 'i6-turbo';
let car: DemoCar = DEMO_CARS[voiceId];
/** share of real time the engine DSP uses on the audio thread, as the worklet measures it */
const engineLoad = { latest: -1, sum: 0, count: 0 };
const audio: AudioHandle = createAudio({
  engine: engineChoice,
  voice: voiceId,
  idleRpm: car.idleRpm,
  redlineRpm: car.redlineRpm,
  masterVolume: 0.8,
  onEngineLoad: (load) => {
    engineLoad.latest = load;
    engineLoad.sum += load;
    engineLoad.count++;
  },
} as AudioDebugOptions);
unlockOnFirstGesture(audio, $('start'));

const frame: AudioFrame = { rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 1, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: 14, limiter: false };

interface Slider {
  input: HTMLInputElement;
  output: HTMLOutputElement;
  format: (v: number) => string;
}
const sliders: Record<string, Slider> = {};

function addSlider(parent: string, id: string, label: string, min: number, max: number, step: number, value: number, format: (v: number) => string): void {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.htmlFor = id;
  l.textContent = label;
  const input = document.createElement('input');
  input.type = 'range';
  input.id = id;
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  const output = document.createElement('output');
  output.textContent = format(value);
  input.addEventListener('input', () => {
    output.textContent = format(Number(input.value));
  });
  row.append(l, input, output);
  $(parent).append(row);
  sliders[id] = { input, output, format };
}

addSlider('sliders', 'rpm', 'engine speed', 0, 1, 0.001, 0, (v) => `${Math.round(rpmFrom01(v, car.idleRpm, car.redlineRpm))} rpm`);
addSlider('sliders', 'throttle', 'throttle', 0, 1, 0.01, 0, (v) => `${Math.round(v * 100)} %`);
addSlider('sliders', 'speed', 'speed', 0, 240, 1, 0, (v) => `${Math.round(v)} km/h`);
addSlider('sliders', 'slip', 'tyre slip', 0, 1, 0.01, 0, (v) => v.toFixed(2));
addSlider('sliders', 'distance', 'distance', 3, 200, 1, 14, (v) => `${Math.round(v)} m`);
addSlider('sliders', 'burble', 'burble', 0, 1, 0.01, 0.6, (v) => v.toFixed(2));
addSlider('mixer', 'volume', 'master', 0, 1, 0.01, 0.8, (v) => v.toFixed(2));
for (const bus of ['engine', 'effects', 'ambience', 'ui'] as const) {
  addSlider('mixer', `bus-${bus}`, bus, 0, 1, 0.01, 1, (v) => v.toFixed(2));
  sliders[`bus-${bus}`]!.input.addEventListener('input', () => audio.setVolume(bus as AudioBus, sliderValue(`bus-${bus}`)));
}

function setSlider(id: string, value: number): void {
  const s = sliders[id];
  if (!s) return;
  s.input.value = String(value);
  s.output.textContent = s.format(value);
}
function sliderValue(id: string): number {
  return Number(sliders[id]?.input.value ?? 0);
}

sliders.volume!.input.addEventListener('input', () => audio.setMasterVolume(sliderValue('volume')));
sliders.burble!.input.addEventListener('input', () => audio.setBurble(sliderValue('burble')));
$<HTMLInputElement>('mute').addEventListener('change', (e) => audio.setMuted((e.target as HTMLInputElement).checked));
$<HTMLInputElement>('paused').addEventListener('change', (e) => audio.setPaused((e.target as HTMLInputElement).checked));
$<HTMLInputElement>('forest').addEventListener('change', (e) => audio.setAmbience((e.target as HTMLInputElement).checked ? 'forest' : 'off'));

// engine voice: another car, without restarting anything else
const voiceSelect = $<HTMLSelectElement>('voice');
for (const id of VOICE_IDS) {
  const option = document.createElement('option');
  option.value = id;
  option.textContent = `${VOICES[id].label} (${id})`;
  voiceSelect.append(option);
}
voiceSelect.value = voiceId;
voiceSelect.addEventListener('change', () => {
  if (!isVoiceId(voiceSelect.value)) return;
  voiceId = voiceSelect.value;
  car = DEMO_CARS[voiceId];
  audio.setCar({ voice: voiceId, idleRpm: car.idleRpm, redlineRpm: car.redlineRpm });
  frame.gear = 1;
  virtual.gear = 1;
  virtual.speed = 0;
  setSlider('rpm', 0);
  setSlider('speed', 0);
});

let analyser: AnalyserNode | null = null;
let capacity: { load: number; peak: number; underruns: number } | null = null;

async function startAudio(): Promise<void> {
  await audio.resume();
  const graph = audioInternals(audio)?.graph();
  if (graph && !analyser) {
    analyser = graph.context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.6;
    graph.master.connect(analyser);
    // Chrome reports how much of each render quantum the audio thread uses
    const rc = (graph.context as AudioContext & { renderCapacity?: EventTarget & { start(options: { updateInterval: number }): void } }).renderCapacity;
    if (rc) {
      rc.addEventListener('update', (event) => {
        const e = event as Event & { averageLoad: number; peakLoad: number; underrunRatio: number };
        capacity = { load: e.averageLoad, peak: e.peakLoad, underruns: e.underrunRatio };
      });
      rc.start({ updateInterval: 1 });
    }
  }
}
$('start').addEventListener('click', () => void startAudio());
$('suspend').addEventListener('click', () => void audio.suspend());

$('gear-up').addEventListener('click', () => shiftGear(1));
$('gear-down').addEventListener('click', () => shiftGear(-1));
const impactPan = (): number => Number($<HTMLSelectElement>('impact-side').value);
$('impact-1').addEventListener('click', () => audio.impact(0.18, impactPan()));
$('impact-2').addEventListener('click', () => audio.impact(0.5, impactPan()));
$('impact-3').addEventListener('click', () => audio.impact(1, impactPan()));
$('ui-click').addEventListener('click', () => audio.ui('click'));
$('ui-confirm').addEventListener('click', () => audio.ui('confirm'));
$('ui-back').addEventListener('click', () => audio.ui('back'));

/** A manual gear change keeps road speed, so engine speed jumps by the ratio step. */
function shiftGear(direction: 1 | -1): void {
  const next = clamp(frame.gear + direction, 1, car.ratios.length);
  if (next === frame.gear) return;
  const rpm = rpmFrom01(sliderValue('rpm'), car.idleRpm, car.redlineRpm) * (car.ratios[next - 1]! / car.ratios[frame.gear - 1]!);
  setSlider('rpm', rpmTo01(rpm, car.idleRpm, car.redlineRpm));
  frame.gear = next;
}

// ---- scripted cycles, live ----
let liveCycle: { cycle: DriveCycle; startedAt: number; last: number } | null = null;

function playCycle(name: string): void {
  const def = CYCLES[name];
  if (!def) return;
  void startAudio();
  liveCycle = { cycle: simulateDriveCycle({ ...def, voice: voiceId }), startedAt: performance.now(), last: -1 };
}
for (const name of Object.keys(CYCLES)) {
  const button = document.getElementById(`cycle-${name}`);
  if (button) button.addEventListener('click', () => playCycle(name));
}
$('cycle-stop').addEventListener('click', () => {
  liveCycle = null;
});

// ---- virtual drive: a pedal on the keyboard and the same little car model ----
const keys = new Set<string>();
addEventListener('keydown', (e) => keys.add(e.key.toLowerCase()));
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
const virtual = { speed: 0, gear: 1, shiftTimer: 0, throttle: 0 };

function stepVirtual(dt: number): void {
  const pedal = keys.has('w') || keys.has('arrowup') ? 1 : 0;
  const brake = keys.has('s') || keys.has('arrowdown') ? 1 : 0;
  virtual.throttle += clamp(pedal - virtual.throttle, -dt * 6, dt * 4);
  if (virtual.shiftTimer > 0) virtual.shiftTimer -= dt;
  const ratio = (): number => car.ratios[virtual.gear - 1]!;
  if (virtual.shiftTimer <= 0) {
    const now = demoRpmFor(virtual.speed, ratio(), car);
    const upAt = car.upshiftRpmLight + (car.upshiftRpmFull - car.upshiftRpmLight) * clamp01((virtual.throttle - 0.15) / 0.8);
    if (now > upAt && virtual.gear < car.ratios.length && virtual.throttle > 0.05) {
      virtual.gear++;
      virtual.shiftTimer = car.shiftTime;
    } else if (virtual.gear > 1 && now < car.downshiftRpm) {
      virtual.gear--;
      virtual.shiftTimer = car.shiftTime * 0.6;
    }
  }
  const wheelRpm = demoRpmFor(virtual.speed, ratio(), car);
  const rpm = Math.min(car.redlineRpm, Math.max(car.idleRpm, wheelRpm, wheelRpm < car.launchRpm ? car.launchRpm * virtual.throttle : 0));
  let force = 0;
  if (virtual.shiftTimer <= 0) force = Math.min((demoTorque(rpm, car) * virtual.throttle * ratio() * car.efficiency) / car.wheelRadius, car.tractionForce);
  const engineBrake = virtual.throttle < 0.05 && virtual.speed > 1 ? ((40 + 0.0045 * rpm * (11000 / car.redlineRpm)) * ratio()) / car.wheelRadius : 0;
  const drag = car.dragArea * virtual.speed * virtual.speed + (virtual.speed > 0.1 ? car.rollingForce : 0);
  virtual.speed = Math.max(0, virtual.speed + ((force - engineBrake - drag - brake * car.maxBrakeForce) / car.mass) * dt);
  setSlider('rpm', rpmTo01(rpm, car.idleRpm, car.redlineRpm));
  setSlider('throttle', virtual.throttle);
  setSlider('speed', virtual.speed * 3.6);
  setSlider('slip', brake && virtual.speed > 8 ? 0.45 : 0);
  frame.gear = virtual.gear;
}

// ---- per-frame update ----
const spectrumCanvas = $<HTMLCanvasElement>('spectrum');
const metersCanvas = $<HTMLCanvasElement>('meters');
const spectrumCtx = spectrumCanvas.getContext('2d');
const metersCtx = metersCanvas.getContext('2d');
let freqData = new Float32Array(0);
let timeData = new Float32Array(0);
let peakHold = 0;
let lastFrameAt = performance.now();
let liveUpdates = 0;

function tick(): void {
  const nowMs = performance.now();
  const dt = Math.min(0.1, (nowMs - lastFrameAt) / 1000);
  lastFrameAt = nowMs;

  if (liveCycle) {
    const t = (nowMs - liveCycle.startedAt) / 1000;
    if (t >= liveCycle.cycle.definition.duration) {
      liveCycle = null;
    } else {
      for (const event of cycleEventsBetween(liveCycle.cycle, liveCycle.last, t)) {
        if (event.type === 'impact') audio.impact(event.strength);
        else if (event.type === 'ui') audio.ui(event.sound);
      }
      liveCycle.last = t;
      const f = cycleFrameAt(liveCycle.cycle, t);
      setSlider('rpm', f.rpm01);
      setSlider('throttle', f.throttle);
      setSlider('speed', f.speedMps * 3.6);
      setSlider('slip', f.slip01);
      if (f.distanceM > 0) setSlider('distance', clamp(f.distanceM, 3, 200));
      $<HTMLSelectElement>('camera').value = f.cameraMode;
      $<HTMLSelectElement>('surface').value = f.surface;
      frame.gear = f.gear;
    }
  } else if ($<HTMLInputElement>('virtual').checked) {
    stepVirtual(dt);
  }

  frame.rpm01 = sliderValue('rpm');
  frame.throttle = sliderValue('throttle');
  frame.speedMps = sliderValue('speed') / 3.6;
  frame.slip01 = sliderValue('slip');
  frame.onGround = $<HTMLInputElement>('ground').checked;
  frame.limiter = $<HTMLInputElement>('limiter').checked;
  frame.cameraMode = $<HTMLSelectElement>('camera').value as CameraMode;
  frame.surface = $<HTMLSelectElement>('surface').value as AudioSurface;
  frame.distanceM = sliderValue('distance');
  audio.update(frame);
  liveUpdates++;

  drawOutput();
  const ctx = audioInternals(audio)?.graph()?.context as AudioContext | undefined;
  const firing = firingHz(rpmFrom01(frame.rpm01, car.idleRpm, car.redlineRpm), VOICES[voiceId].cylinders);
  const lines = [
    `state <b>${audio.state}</b> · engine <b>${audio.engine}</b> · voice <b>${audio.voice}</b> · gear <b>${frame.gear}</b> · firing <b>${Math.round(firing)} Hz</b>${audio.paused ? ' · <b>paused</b>' : ''}`,
    ctx ? `${ctx.sampleRate} Hz · base latency ${((ctx.baseLatency ?? 0) * 1000).toFixed(1)} ms · output latency ${((ctx.outputLatency ?? 0) * 1000).toFixed(1)} ms` : 'no context yet: press Start audio',
    engineLoad.count > 0 ? `engine DSP uses <b>${((engineLoad.sum / engineLoad.count) * 100).toFixed(1)} %</b> of one core on the audio thread (measured in the worklet)` : audio.engine === 'fallback' ? 'oscillator engine: no script on the audio thread' : 'engine DSP load: measuring…',
    capacity ? `whole graph: ${(capacity.load * 100).toFixed(1)} % of the render budget (peak ${(capacity.peak * 100).toFixed(1)} %, underruns ${(capacity.underruns * 100).toFixed(2)} %)` : '',
    `output peak <b>${toDb(peakHold).toFixed(1)} dBFS</b>`,
  ];
  $('status').innerHTML = lines.filter((line) => line !== '').join('\n');
  requestAnimationFrame(tick);
}

function drawOutput(): void {
  if (!analyser || !spectrumCtx || !metersCtx) return;
  if (freqData.length !== analyser.frequencyBinCount) {
    freqData = new Float32Array(analyser.frequencyBinCount);
    timeData = new Float32Array(analyser.fftSize);
  }
  analyser.getFloatFrequencyData(freqData);
  analyser.getFloatTimeDomainData(timeData);
  const w = spectrumCanvas.width;
  const h = spectrumCanvas.height;
  spectrumCtx.fillStyle = '#0a0c0b';
  spectrumCtx.fillRect(0, 0, w, h);
  const minHz = 30;
  const maxHz = 16000;
  const binHz = analyser.context.sampleRate / analyser.fftSize;
  spectrumCtx.strokeStyle = '#1e2622';
  spectrumCtx.fillStyle = '#6d786f';
  spectrumCtx.font = '20px ui-monospace, Menlo, monospace';
  for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
    const x = (Math.log(hz / minHz) / Math.log(maxHz / minHz)) * w;
    spectrumCtx.beginPath();
    spectrumCtx.moveTo(x, 0);
    spectrumCtx.lineTo(x, h);
    spectrumCtx.stroke();
    spectrumCtx.fillText(hz >= 1000 ? `${hz / 1000}k` : String(hz), x + 4, h - 8);
  }
  spectrumCtx.beginPath();
  for (let x = 0; x < w; x++) {
    const hz = minHz * Math.pow(maxHz / minHz, x / w);
    const k = Math.min(freqData.length - 1, Math.max(1, Math.round(hz / binHz)));
    const y = h - ((freqData[k]! + 110) / 100) * h;
    if (x === 0) spectrumCtx.moveTo(x, y);
    else spectrumCtx.lineTo(x, y);
  }
  spectrumCtx.strokeStyle = '#d9b35a';
  spectrumCtx.lineWidth = 2;
  spectrumCtx.stroke();
  // firing frequency marker
  const fx = (Math.log(firingHz(rpmFrom01(frame.rpm01, car.idleRpm, car.redlineRpm), VOICES[voiceId].cylinders) / minHz) / Math.log(maxHz / minHz)) * w;
  spectrumCtx.fillStyle = '#7fcf8c';
  spectrumCtx.fillRect(fx - 1, 0, 2, 16);

  let peak = 0;
  for (let i = 0; i < timeData.length; i++) peak = Math.max(peak, Math.abs(timeData[i]!));
  const level = rms(timeData);
  peakHold = Math.max(peak, peakHold * 0.97);
  const mw = metersCanvas.width;
  const mh = metersCanvas.height;
  metersCtx.fillStyle = '#0a0c0b';
  metersCtx.fillRect(0, 0, mw, mh);
  const xOf = (db: number): number => clamp01((db + 60) / 60) * mw;
  metersCtx.fillStyle = '#31513a';
  metersCtx.fillRect(0, 8, xOf(toDb(level)), mh - 16);
  metersCtx.fillStyle = peakHold > 0.9 ? '#e58a5a' : '#7fcf8c';
  metersCtx.fillRect(xOf(toDb(peakHold)) - 3, 4, 6, mh - 8);
  metersCtx.fillStyle = '#6d786f';
  metersCtx.font = '20px ui-monospace, Menlo, monospace';
  for (const db of [-48, -36, -24, -12, -6, 0]) metersCtx.fillText(String(db), xOf(db) - 28, mh - 10);
}
requestAnimationFrame(tick);

// ---------------------------------------------------------------------------------------------
// Offline previews
// ---------------------------------------------------------------------------------------------

interface PreviewRequest {
  cycle: string;
  camera?: CameraMode;
  engine?: 'auto' | 'worklet' | 'fallback';
  voice?: EngineVoiceId;
  sampleRate?: number;
  seed?: number;
  burble?: number;
  masterVolume?: number;
  /** include the PCM as a base64 WAV */
  wav?: boolean;
  /** include the spectrogram as a base64 JPEG */
  image?: boolean;
  /** how far the render has got (frames done; 0 = graph and engine built) */
  onProgress?: (frames: number, engine: EngineKind) => void;
}

interface PreviewResult {
  report: RenderReport;
  engine: string;
  voice: string;
  renderMs: number;
  frames: number;
  birdsHealthy: boolean;
  wavBase64?: string;
  wavBytes?: number;
  wavClampedSamples?: number;
  imageBase64?: string;
}

function imageToCanvas(image: Image, canvas: HTMLCanvasElement): void {
  canvas.width = image.width;
  canvas.height = image.height;
  const c = canvas.getContext('2d');
  if (!c) return;
  const data = new ImageData(image.width, image.height);
  data.data.set(image.data);
  c.putImageData(data, 0, 0);
}

function jpegBase64(image: Image): string {
  const canvas = document.createElement('canvas');
  imageToCanvas(image, canvas);
  // JPEG: a spectrogram is noise-like and would be over a megabyte as PNG
  return canvas.toDataURL('image/jpeg', 0.84).split(',')[1] ?? '';
}

async function renderPreview(request: PreviewRequest): Promise<PreviewResult & { image: Image; wav: Uint8Array }> {
  const definition = CYCLES[request.cycle];
  if (!definition) throw new Error(`unknown cycle "${request.cycle}"`);
  const voice = request.voice ?? voiceId;
  const result = await renderOffline({
    cycle: definition,
    camera: request.camera,
    engine: request.engine,
    voice,
    sampleRate: request.sampleRate,
    seed: request.seed,
    burble: request.burble,
    masterVolume: request.masterVolume,
    onProgress: request.onProgress,
  });
  const name = `${request.cycle}-${request.camera ?? definition.camera}-${voice}-${result.engine}`;
  const report = analyseRender(name, result.left, result.right, result.sampleRate, result.cycle);
  const m = mono(result.left, result.right);
  // overlay: the firing frequency the engine should be producing
  const track = audibleRpm(result.cycle, result.sampleRate, m.length);
  const hz = Float32Array.from(track.rpm, (r) => firingHz(r, VOICES[voice].cylinders));
  const image = renderSpectrogram(m, result.sampleRate, {
    title: `${name}   ${result.sampleRate} HZ   PEAK ${report.levels.samplePeakDb.toFixed(1)} DBFS   ${report.levels.lufs.toFixed(1)} LUFS`,
    overlays: (request.camera ?? definition.camera) === 'roadside' ? [] : [{ time: track.time, hz, color: [255, 255, 255] }],
  });
  const encoded = encodeWav16([result.left, result.right], result.sampleRate);
  return { report, engine: result.engine, voice, renderMs: result.renderMs, frames: result.frames, birdsHealthy: result.birdsHealthy, image, wav: encoded.bytes, wavBytes: encoded.bytes.length, wavClampedSamples: encoded.clampedSamples };
}

function describe(r: PreviewResult): string {
  const l = r.report.levels;
  const lines = [
    `${r.report.name}: ${r.report.seconds} s at ${r.report.sampleRate} Hz, engine ${r.engine}, rendered in ${Math.round(r.renderMs)} ms (${r.frames} simulated frames)`,
    `peak ${l.samplePeakDb.toFixed(2)} dBFS   true peak ${l.truePeakDb.toFixed(2)} dBTP   clipped samples ${l.clippedSamples}   DC ${l.dcOffset.toExponential(1)}`,
    `RMS ${l.rmsDb.toFixed(1)} dBFS   loudness ${l.lufs.toFixed(1)} LUFS   crest ${l.crestDb.toFixed(1)} dB   short-term ${r.report.shortTermDb.min.toFixed(1)} .. ${r.report.shortTermDb.max.toFixed(1)} dBFS`,
    `stereo correlation ${l.correlation.toFixed(2)}   side/mid ${l.sideToMidDb.toFixed(1)} dB   power below 250 Hz ${r.report.bandsDb.low} dB, 250 Hz-2.5 kHz ${r.report.bandsDb.mid} dB, above ${r.report.bandsDb.high} dB`,
    `centroid vs rpm r = ${r.report.centroidVsRpm.toFixed(2)}   level vs throttle r = ${r.report.levelVsThrottle.toFixed(2)}`,
    `firing frequency tracked in ${r.report.tracking.tracked}/${r.report.tracking.frames} frames, median error ${r.report.tracking.medianErrorPercent.toFixed(2)} %`,
  ];
  if (r.report.doppler) lines.push(`Doppler: pitch ratio approaching / receding ${r.report.doppler.measuredRatio.toFixed(3)}, physics says ${r.report.doppler.expectedRatio.toFixed(3)} (${r.report.doppler.approachSpeedMps.toFixed(0)} m/s in, ${r.report.doppler.recedeSpeedMps.toFixed(0)} m/s out)`);
  return lines.join('\n');
}

for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-render]')) {
  button.addEventListener('click', async () => {
    const [cycle, camera, engine] = (button.dataset.render ?? '').split(':');
    $('report').textContent = 'rendering…';
    try {
      const r = await renderPreview({ cycle: cycle ?? 'drive', camera: camera as CameraMode, engine: engine as 'auto' | 'fallback' });
      $('report').textContent = describe(r);
      const canvas = $<HTMLCanvasElement>('spectrogram');
      imageToCanvas(r.image, canvas);
      canvas.hidden = false;
      const player = $<HTMLAudioElement>('player');
      player.src = URL.createObjectURL(new Blob([r.wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }));
      player.hidden = false;
    } catch (error) {
      $('report').textContent = `render failed: ${String(error)}`;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Automation hooks (dev/audio/render.mjs)
// ---------------------------------------------------------------------------------------------

/** A cycle that holds still: the render is kept at whatever `steady` says. */
const steadyCycle = (seconds: number, camera: CameraMode, voice: EngineVoiceId): CycleDefinition => ({ name: 'steady', duration: seconds, camera, voice, keys: [{ t: 0, throttle: 0, brake: 0, slip: 0 }] });

/** Raw level tables of the oscillator engine, measured the way lab.mjs measures the worklet DSP. */
async function calibrateFallback(voice: EngineVoiceId = voiceId, sampleRate = 44100): Promise<{ voice: string; exhaust: number[]; intake: number[] }> {
  const record = VOICES[voice];
  const table = calibrationFor(voice);
  // a rev range wide enough to reach every row of the table
  const lo = Math.min(table.rpm[0]! * 0.9, record.idleRpm);
  const hi = Math.max(table.rpm[table.rpm.length - 1]! * 1.1, record.redlineRpm);
  const bank = new SoundBank(sampleRate, 0x70a17e);
  const data = bank.finish();
  const seconds = 1.8;
  const settle = Math.round(1.0 * sampleRate);
  const measure = async (rpm: number, load: number, seed: number): Promise<[number, number]> => {
    const rpm01 = rpmTo01(rpm, lo, hi);
    const ctx = new OfflineAudioContext(4, Math.round(seconds * sampleRate), sampleRate);
    const noise = stereoBuffer(ctx, data.noise.left, data.noise.right, sampleRate);
    const lfo = lfoBuffer(ctx, data.lfoA);
    const engine = createFallbackEngine(ctx, { voice: record, seed, idleRpm: lo, redlineRpm: hi, burble: 0, rawLevels: true, loadOverride: load }, noise, lfo);
    const merger = ctx.createChannelMerger(4);
    engine.exhaustL.connect(merger, 0, 0);
    engine.exhaustR.connect(merger, 0, 1);
    engine.intake.connect(merger, 0, 2);
    engine.mechanical.connect(merger, 0, 3);
    merger.connect(ctx.destination);
    engine.set(rpm01, load, false, 0);
    const quantum = 128 / sampleRate;
    for (let q = 8; q * quantum < 0.9; q += 8) {
      void ctx.suspend(q * quantum).then(() => {
        engine.set(rpm01, load, false, ctx.currentTime);
        void ctx.resume();
      });
    }
    const buffer = await ctx.startRendering();
    const a = buffer.getChannelData(0);
    const b = buffer.getChannelData(1);
    // the exhaust as it is heard: the two tailpipes summed and halved
    const mid = new Float32Array(a.length);
    for (let i = 0; i < mid.length; i++) mid[i] = 0.5 * (a[i]! + b[i]!);
    const exhaust = rms(mid, settle) ** 2;
    const intake = rms(buffer.getChannelData(2), settle) ** 2;
    return [exhaust, intake];
  };
  const spread = [0.96, 1, 1.04];
  const exhaust: number[] = [];
  const intake: number[] = [];
  for (const rpm of table.rpm) {
    for (const load of table.load) {
      let power = 0;
      for (let k = 0; k < spread.length; k++) power += (await measure(rpm * spread[k]!, load, 11 + k))[0];
      exhaust.push(Math.round(10 * Math.log10(power / spread.length) * 100) / 100);
    }
    let power = 0;
    for (let k = 0; k < spread.length; k++) power += (await measure(rpm * spread[k]!, 1, 11 + k))[1];
    intake.push(Math.round(10 * Math.log10(power / spread.length) * 100) / 100);
  }
  return { voice, exhaust, intake };
}

/** How fast this browser runs the engine DSP (the worklet's whole workload). */
function benchmark(seconds = 20, sampleRate = 48000, voice: EngineVoiceId = voiceId): { voice: string; seconds: number; ms: number; realTimeFactor: number; percentOfOneCore: number } {
  const dsp = new EngineDsp({ sampleRate, seed: 3, voice });
  const a = new Float32Array(128);
  const b = new Float32Array(128);
  const c = new Float32Array(128);
  const d = new Float32Array(128);
  const blocks = Math.round((seconds * sampleRate) / 128);
  const run = (count: number): void => {
    for (let k = 0; k < count; k++) {
      const t = (k * 128) / sampleRate;
      dsp.rpm01 = 0.5 + 0.5 * Math.sin(t * 2);
      dsp.throttle = t % 3 < 2 ? 1 : 0;
      dsp.process(a, b, c, d, 128);
    }
  };
  run(Math.round(blocks / 10));
  const t0 = performance.now();
  run(blocks);
  const ms = performance.now() - t0;
  return { voice, seconds, ms, realTimeFactor: (seconds * 1000) / ms, percentOfOneCore: (ms / (seconds * 1000)) * 100 };
}

/** Steady driving states of a voice's stand-in car, shared by the level tables. */
function steadyStates(voice: EngineVoiceId): { name: string; frame: Partial<AudioFrame> }[] {
  const c = DEMO_CARS[voice];
  const at = (share: number): number => Math.round((c.idleRpm + share * (c.redlineRpm - c.idleRpm)) / 50) * 50;
  const state = (label: string, rpm: number, throttle: number, kmh: number): { name: string; frame: Partial<AudioFrame> } => ({
    name: `${label}, ${rpm} rpm, ${Math.round(throttle * 100)} % throttle`,
    frame: { rpm01: rpmTo01(rpm, c.idleRpm, c.redlineRpm), throttle, speedMps: kmh / 3.6 },
  });
  return [
    { name: 'standstill, idling', frame: { rpm01: 0, throttle: 0, speedMps: 0 } },
    state('70 km/h cruise', at(0.19), 0.12, 70),
    state('100 km/h', at(0.36), 0.4, 100),
    state('150 km/h', at(0.8), 1, 150),
    state('150 km/h coasting', at(0.6), 0, 150),
    state('220 km/h', at(0.95), 1, 220),
  ];
}

interface LayerLevel {
  scenario: string;
  camera: CameraMode;
  layer: string;
  rmsDb: number;
  peakDb: number;
}

/**
 * Bus levels before the master chain: each layer soloed, at a handful of steady driving states.
 * This is what the layer gains were balanced with.
 */
async function layerLevels(voice: EngineVoiceId = voiceId, sampleRate = 44100): Promise<LayerLevel[]> {
  const states = steadyStates(voice);
  const scenarios: { name: string; frame: Partial<AudioFrame>; layers: string[]; seconds?: number }[] = [
    { ...states[0]!, layers: ['engine', 'ambience'], seconds: 7 },
    { ...states[1]!, layers: ['engine', 'tyres', 'wind', 'ambience'] },
    { ...states[3]!, layers: ['engine', 'tyres', 'wind', 'ambience'] },
    { ...states[4]!, layers: ['engine', 'tyres', 'wind'] },
    { ...states[5]!, layers: ['engine', 'tyres', 'wind'] },
    { name: '90 km/h, sliding (slip 0.8)', frame: { rpm01: 0.4, throttle: 0.2, speedMps: 25, slip01: 0.8 }, layers: ['tyres'] },
    { name: '60 km/h on wet asphalt', frame: { rpm01: 0.3, throttle: 0.15, speedMps: 60 / 3.6, surface: 'wet' }, layers: ['tyres'] },
    { name: '60 km/h on leaves', frame: { rpm01: 0.3, throttle: 0.15, speedMps: 60 / 3.6, surface: 'leaves' }, layers: ['tyres'] },
    { name: '60 km/h on grass', frame: { rpm01: 0.3, throttle: 0.15, speedMps: 60 / 3.6, surface: 'grass' }, layers: ['tyres'] },
    { name: '60 km/h on gravel', frame: { rpm01: 0.3, throttle: 0.15, speedMps: 60 / 3.6, surface: 'gravel' }, layers: ['tyres'] },
  ];
  const rows: LayerLevel[] = [];
  for (const scenario of scenarios) {
    for (const camera of ['tpv', 'fpv'] as const) {
      for (const layer of scenario.layers) {
        const seconds = scenario.seconds ?? 3.5;
        const r = await renderOffline({ cycle: steadyCycle(seconds, camera, voice), camera, sampleRate, steady: scenario.frame, debug: { solo: layer as 'engine', bypassMaster: true } });
        const from = Math.round(1.6 * sampleRate);
        const power = (rms(r.left, from) ** 2 + rms(r.right, from) ** 2) / 2;
        let peak = 0;
        for (let i = from; i < r.left.length; i++) peak = Math.max(peak, Math.abs(r.left[i]!), Math.abs(r.right[i]!));
        rows.push({ scenario: scenario.name, camera, layer, rmsDb: Math.round(toDb(Math.sqrt(power)) * 10) / 10, peakDb: Math.round(toDb(peak) * 10) / 10 });
      }
    }
  }
  return rows;
}

/**
 * Static transfer of the master chain alone: a 1 kHz sine at each input level, the settled output
 * level and the output peak. Used to set the makeup trims and to document the ceiling.
 */
async function masterTransfer(inputsDb: number[] = [-50, -40, -30, -24, -20, -16, -12, -9, -6, -3, 0, 3, 6, 12], sampleRate = 44100): Promise<{ inputDb: number; outputDb: number; peakDb: number; gainDb: number }[]> {
  const rows = [];
  for (const inputDb of inputsDb) {
    const seconds = 1.6;
    const ctx = new OfflineAudioContext(2, Math.round(seconds * sampleRate), sampleRate);
    const osc = ctx.createOscillator();
    osc.frequency.value = 1000;
    const level = ctx.createGain();
    // dBFS here is the RMS level of the sine relative to a full-scale sine
    level.gain.value = Math.pow(10, inputDb / 20);
    const chainNodes = createMasterChain(ctx);
    osc.connect(level);
    level.connect(chainNodes.worldInput);
    chainNodes.output.connect(ctx.destination);
    osc.start();
    const buffer = await ctx.startRendering();
    const x = buffer.getChannelData(0);
    const from = Math.round(1.0 * sampleRate);
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]!));
    const outputDb = toDb(rms(x, from) * Math.SQRT2);
    rows.push({ inputDb, outputDb: Math.round(outputDb * 100) / 100, peakDb: Math.round(toDb(peak) * 100) / 100, gainDb: Math.round((outputDb - inputDb) * 100) / 100 });
  }
  return rows;
}

/**
 * Drive the live handle for `frames` synthetic frames in one go (no rendering in between), with
 * every input moving. dev/audio/render.mjs wraps this in Chrome's sampling heap profiler to see
 * exactly what, if anything, the per-frame path allocates. `call: false` runs the same loop
 * without update(), as the baseline.
 */
const probeFrame: AudioFrame = { rpm01: 0.4, throttle: 0.3, speedMps: 20, slip01: 0, gear: 3, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: 20, limiter: false };
let probeClock = 0;
function driveFrames(frames: number, call: boolean): { engine: string; state: string } {
  const f = probeFrame;
  for (let i = 0; i < frames; i++) {
    probeClock += 1 / 60;
    const t = probeClock;
    f.rpm01 = 0.5 + 0.45 * Math.sin(t * 1.3);
    f.throttle = 0.5 + 0.5 * Math.sin(t * 2.1);
    f.speedMps = 30 + 25 * Math.sin(t * 0.7);
    f.slip01 = 0.5 + 0.5 * Math.sin(t * 3.3);
    f.gear = 1 + (Math.floor(t / 3) % 6);
    f.cameraMode = Math.floor(t / 7) % 3 === 0 ? 'tpv' : Math.floor(t / 7) % 3 === 1 ? 'fpv' : 'roadside';
    f.surface = Math.floor(t / 5) % 2 === 0 ? 'asphalt' : 'leaves';
    f.distanceM = 40 + 30 * Math.sin(t * 0.5);
    if (call) audio.update(f);
  }
  return { engine: audio.engine, state: audio.state };
}

interface MixLevel {
  scenario: string;
  camera: CameraMode;
  rmsDb: number;
  lufs: number;
  peakDb: number;
  correlation: number;
}

/** The finished mix (all layers, master chain, full volume) at steady driving states. */
async function mixLevels(voice: EngineVoiceId = voiceId, sampleRate = 44100): Promise<MixLevel[]> {
  const rows: MixLevel[] = [];
  for (const scenario of steadyStates(voice)) {
    for (const camera of ['tpv', 'fpv'] as const) {
      const r = await renderOffline({ cycle: steadyCycle(6, camera, voice), camera, sampleRate, steady: scenario.frame, burble: 0 });
      const from = Math.round(1.8 * sampleRate);
      const levels = summariseLevels(r.left.subarray(from), r.right.subarray(from), sampleRate);
      rows.push({ scenario: scenario.name, camera, rmsDb: Math.round(levels.rmsDb * 10) / 10, lufs: Math.round(levels.lufs * 10) / 10, peakDb: Math.round(levels.samplePeakDb * 10) / 10, correlation: Math.round(levels.correlation * 100) / 100 });
    }
  }
  return rows;
}

interface EngineScoreRequest {
  voice?: EngineVoiceId;
  engine?: 'worklet' | 'fallback';
  rpm: number;
  throttle: number;
  speedKmh?: number;
  camera?: CameraMode;
  /** 'engine' scores the engine alone before the master chain; undefined scores the finished mix */
  solo?: 'engine';
  /** include the render as a base64 WAV */
  wav?: boolean;
}

/**
 * How engine-like a steady state is through the real graph (see tools/timbre.ts): the share of
 * the power in the strongest order line, how many lines carry the sound, tone against noise, and
 * how much the level moves. Works for both engines, which the Node lab cannot do for the
 * oscillator one.
 */
async function engineScore(request: EngineScoreRequest): Promise<{ engine: string; score: TimbreScore; wavBase64?: string }> {
  const voice = request.voice ?? voiceId;
  const c = DEMO_CARS[voice];
  const camera = request.camera ?? 'tpv';
  const sampleRate = 44100;
  const r = await renderOffline({
    cycle: steadyCycle(6.4, camera, voice),
    camera,
    voice,
    engine: request.engine ?? 'worklet',
    sampleRate,
    burble: 0,
    steady: { rpm01: rpmTo01(request.rpm, c.idleRpm, c.redlineRpm), throttle: request.throttle, speedMps: (request.speedKmh ?? 0) / 3.6 },
    debug: request.solo ? { solo: request.solo, bypassMaster: true } : undefined,
  });
  const from = Math.round(2 * sampleRate);
  const left = r.left.subarray(from);
  const right = r.right.subarray(from);
  const out: { engine: string; score: TimbreScore; wavBase64?: string } = { engine: r.engine, score: timbreScore(mono(left, right), sampleRate, request.rpm, VOICES[voice].cylinders) };
  if (request.wav) out.wavBase64 = bytesToBase64(encodeWav16([r.left, r.right], sampleRate).bytes);
  return out;
}

/**
 * Does the timbre follow the engine? The drive cycle with the engine alone (no tyres, wind or
 * forest, no master chain): spectral centroid against engine speed while on the throttle, and the
 * centroid in bands of engine speed. In the finished mix the same figure is diluted by road and
 * wind noise, which follow road speed, not revs.
 */
async function engineTimbreOverDrive(voice: EngineVoiceId = voiceId, engine: 'worklet' | 'fallback' = 'worklet'): Promise<{ voice: string; engine: string; centroidVsRpm: number; levelVsThrottle: number; tracked: string; medianErrorPercent: number; byRpm: { rpm: number; centroidHz: number; frames: number }[] }> {
  const definition = CYCLES.drive!;
  const r = await renderOffline({ cycle: definition, voice, engine, sampleRate: 44100, debug: { solo: 'engine', bypassMaster: true } });
  const report = analyseRender(`drive-engine-only-${voice}`, r.left, r.right, r.sampleRate, r.cycle);
  const c = DEMO_CARS[voice];
  const bands = 6;
  const sums = new Float64Array(bands);
  const counts = new Float64Array(bands);
  for (let i = 0; i < report.time.length; i++) {
    if (report.throttle[i]! < 0.25) continue;
    const b = Math.min(bands - 1, Math.floor(rpmTo01(report.rpm[i]!, c.idleRpm, c.redlineRpm) * bands));
    sums[b]! += report.centroidHz[i]!;
    counts[b]! += 1;
  }
  const byRpm = [];
  for (let b = 0; b < bands; b++) if (counts[b]! >= 3) byRpm.push({ rpm: Math.round(c.idleRpm + ((b + 0.5) / bands) * (c.redlineRpm - c.idleRpm)), centroidHz: Math.round(sums[b]! / counts[b]!), frames: counts[b]! });
  return { voice, engine: r.engine, centroidVsRpm: Math.round(report.centroidVsRpm * 100) / 100, levelVsThrottle: Math.round(report.levelVsThrottle * 100) / 100, tracked: `${report.tracking.tracked}/${report.tracking.frames}`, medianErrorPercent: Math.round(report.tracking.medianErrorPercent * 100) / 100, byRpm };
}

/**
 * The roadside camera's propagation delay, measured: a steady 800 Hz tone stands where the car
 * is while the car drives at the camera at a constant 45 m/s. A delay that moves smoothly leaves
 * one line, raised by the Doppler shift; one that ripples at the frame rate leaves sidebands at
 * the frame rate around it.
 */
async function dopplerTest(frameRates: number[] = [30, 60, 120]): Promise<{ frameRate: number; carrierHz: number; expectedHz: number; sidebandDb: number; floorDb: number; wobbleHz: number; resolutionHz: number }[]> {
  const sampleRate = 44100;
  const toneHz = 800;
  const speed = 45;
  const rows = [];
  for (const frameRate of frameRates) {
    const cycle: CycleDefinition = { name: 'approach', duration: 6, camera: 'roadside', initialSpeedMps: speed, keys: [{ t: 0, throttle: 0.2, brake: 0, slip: 0 }], passes: [{ from: 0, t: 5.2, lateralM: 6 }] };
    const r = await renderOffline({ cycle, camera: 'roadside', sampleRate, frameRate, ambience: 'off', steady: { rpm01: 0.5, throttle: 0.3 }, debug: { solo: 'tone', bypassMaster: true, testToneHz: toneHz } });
    const sim = r.cycle;
    // the stretch from 1.2 s to 4.2 s: the car is 180 to 45 m away and closing steadily
    const a = Math.round(1.2 * sampleRate);
    const b = Math.round(4.2 * sampleRate);
    const closing = cycleFrameAt(sim, 2.7).closingSpeedMps;
    const reading = sidebands(mono(r.left, r.right).subarray(a, b), sampleRate, toneHz * (1 + closing / 343), frameRate, 30);
    rows.push({ frameRate, carrierHz: Math.round(reading.carrierHz * 10) / 10, expectedHz: Math.round(toneHz * (1 + closing / 343) * 10) / 10, sidebandDb: Math.round(reading.sidebandDb * 10) / 10, floorDb: Math.round(reading.floorDb * 10) / 10, wobbleHz: Math.round(reading.wobbleHz * 100) / 100, resolutionHz: Math.round(reading.resolutionHz * 100) / 100 });
  }
  return rows;
}

/**
 * The same measurement on a live context, driven by real frames: this is where the audio clock's
 * coarse steps and uneven frame times would show. Needs a user gesture on the page beforehand
 * (the browser will not start a context otherwise).
 */
async function liveDopplerTest(seconds = 3.6): Promise<{ state: string; sampleRate: number; frames: number; frameMs: { median: number; max: number }; audioClockStepMs: { min: number; median: number; max: number }; readings: { atS: number; carrierHz: number; expectedHz: number; sidebandDb: number; floorDb: number; wobbleHz: number; resolutionHz: number }[] }> {
  const toneHz = 800;
  const speed = 46.5;
  const handle = createAudio({ seed: 5, masterVolume: 1, pauseWhenHidden: false, debug: { solo: 'tone', bypassMaster: true, testToneHz: toneHz } } as AudioDebugOptions);
  await handle.resume();
  const graph = audioInternals(handle)?.graph();
  if (!graph) {
    handle.dispose();
    return { state: handle.state, sampleRate: 0, frames: 0, frameMs: { median: 0, max: 0 }, audioClockStepMs: { min: 0, median: 0, max: 0 }, readings: [] };
  }
  const ctx = graph.context;
  const tap = ctx.createAnalyser();
  tap.fftSize = 32768;
  tap.smoothingTimeConstant = 0;
  graph.master.connect(tap);
  const f: AudioFrame = { rpm01: 0.5, throttle: 0.3, speedMps: speed, slip01: 0, gear: 4, onGround: true, cameraMode: 'roadside', surface: 'asphalt', distanceM: 260 };
  const t0 = performance.now();
  const stamps: number[] = [];
  const audioTimes: number[] = [];
  const captures: { atS: number; data: Float32Array }[] = [];
  const wanted = [2.2, 3.3];
  await new Promise<void>((resolve) => {
    const step = (): void => {
      const t = (performance.now() - t0) / 1000;
      f.distanceM = Math.hypot(6, 250 - speed * t);
      handle.update(f);
      stamps.push(t);
      audioTimes.push(ctx.currentTime);
      if (captures.length < wanted.length && t > wanted[captures.length]!) {
        const data = new Float32Array(tap.fftSize);
        tap.getFloatTimeDomainData(data);
        captures.push({ atS: t, data });
      }
      if (t < seconds) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
  const deltas = (a: number[]): number[] => a.slice(31).map((v, i) => (v - a[i + 30]!) * 1000).sort((x, y) => x - y);
  const frameDeltas = deltas(stamps);
  const clockDeltas = deltas(audioTimes);
  const frameRate = 1000 / (frameDeltas[frameDeltas.length >> 1] ?? 16.7);
  const expectedHz = toneHz * (1 + speed / 343);
  const readings = captures.map((c) => {
    const r = sidebands(c.data, ctx.sampleRate, expectedHz, frameRate, 30);
    return { atS: Math.round(c.atS * 100) / 100, carrierHz: Math.round(r.carrierHz * 10) / 10, expectedHz: Math.round(expectedHz * 10) / 10, sidebandDb: Math.round(r.sidebandDb * 10) / 10, floorDb: Math.round(r.floorDb * 10) / 10, wobbleHz: Math.round(r.wobbleHz * 100) / 100, resolutionHz: Math.round(r.resolutionHz * 100) / 100 };
  });
  const round2 = (x: number | undefined): number => Math.round((x ?? 0) * 100) / 100;
  const out = {
    state: handle.state,
    sampleRate: ctx.sampleRate,
    frames: stamps.length,
    frameMs: { median: round2(frameDeltas[frameDeltas.length >> 1]), max: round2(frameDeltas[frameDeltas.length - 1]) },
    audioClockStepMs: { min: round2(clockDeltas[0]), median: round2(clockDeltas[clockDeltas.length >> 1]), max: round2(clockDeltas[clockDeltas.length - 1]) },
    readings,
  };
  handle.dispose();
  return out;
}

/** One layer alone at a steady state, before the master chain: spectrogram and level, for inspection. */
async function inspectLayer(request: { layer: string; camera?: CameraMode; seconds?: number; frame: Partial<AudioFrame>; fftSize?: number; wav?: boolean }): Promise<{ rmsDb: number; peakDb: number; centroidHz: number; correlation: number; bands: Record<string, number>; imageBase64: string; wavBase64?: string }> {
  const camera = request.camera ?? 'tpv';
  const seconds = request.seconds ?? 5;
  const sampleRate = 44100;
  const r = await renderOffline({ cycle: steadyCycle(seconds, camera, voiceId), camera, sampleRate, steady: request.frame, debug: { solo: request.layer as 'engine', bypassMaster: true } });
  const from = Math.round(1.2 * sampleRate);
  const left = r.left.subarray(from);
  const right = r.right.subarray(from);
  const levels = summariseLevels(left, right, sampleRate);
  const m = mono(left, right);
  const image = renderSpectrogram(m, sampleRate, { title: `${request.layer} ${camera} SOLO   RMS ${levels.rmsDb.toFixed(1)} DBFS`, fftSize: request.fftSize ?? 2048, minDb: -110, maxDb: -20 });
  const track = analyseRender('layer', left, right, sampleRate, r.cycle);
  const centroid = track.centroidHz.reduce((a, b) => a + b, 0) / Math.max(1, track.centroidHz.length);
  // where the power sits (a tone has lines, a band of noise does not): shares of four bands
  const score = timbreScore(m, sampleRate, 6000, 2);
  const out: { rmsDb: number; peakDb: number; centroidHz: number; correlation: number; bands: Record<string, number>; imageBase64: string; wavBase64?: string } = {
    rmsDb: levels.rmsDb,
    peakDb: levels.samplePeakDb,
    centroidHz: Math.round(centroid),
    correlation: levels.correlation,
    bands: score.bands,
    imageBase64: jpegBase64(image),
  };
  if (request.wav) out.wavBase64 = bytesToBase64(encodeWav16([left, right], sampleRate).bytes);
  return out;
}

/**
 * A long randomised drive through the real graph: pedal stabs, hard braking, slides, every camera
 * and surface, impacts, pauses and UI sounds. Looks for anything non-finite, any clipping and any DC.
 */
async function soak(seconds = 60, engine: 'worklet' | 'fallback' = 'worklet', voice: EngineVoiceId = voiceId, seed = 4242): Promise<{ seconds: number; engine: string; voice: string; nonFinite: number; peakDb: number; truePeakDb: number; clipped: number; dcOffset: number; rmsDb: number; lufs: number; quietestSecondDb: number; loudestSecondDb: number; renderMs: number }> {
  const prng = new Prng(seed);
  const cycleKeys: CycleKey[] = [{ t: 0, throttle: 0, brake: 0, slip: 0 }];
  const events: CycleEvent[] = [];
  const cameras: CameraMode[] = ['tpv', 'fpv', 'roadside'];
  const surfaces: AudioSurface[] = ['asphalt', 'wet', 'leaves', 'grass', 'gravel'];
  for (let t = 0.5; t < seconds; t += prng.range(0.15, 1.6)) {
    const braking = prng.next() < 0.25;
    cycleKeys.push({ t, throttle: braking ? 0 : prng.next() < 0.5 ? 1 : prng.next(), brake: braking ? prng.next() : 0, slip: prng.next() < 0.3 ? prng.next() : 0 });
    if (prng.next() < 0.25) events.push({ t, type: 'impact', strength: prng.next() });
    if (prng.next() < 0.15) events.push({ t, type: 'ui', sound: prng.next() < 0.5 ? 'click' : 'confirm' });
    if (prng.next() < 0.2) events.push({ t, type: 'camera', mode: cameras[prng.int(3)]! });
    if (prng.next() < 0.2) events.push({ t, type: 'surface', surface: surfaces[prng.int(5)]! });
  }
  const r = await renderOffline({
    cycle: { name: 'soak', duration: seconds, camera: 'tpv', voice, keys: cycleKeys, events, passes: [{ from: 0, t: seconds / 3, lateralM: 5 }, { from: seconds / 2, t: (2 * seconds) / 3, lateralM: 8 }] },
    engine,
    burble: 1,
    pause: [seconds * 0.8, seconds * 0.8 + 1.5],
  });
  let nonFinite = 0;
  for (const channel of [r.left, r.right]) for (let i = 0; i < channel.length; i++) if (!Number.isFinite(channel[i]!)) nonFinite++;
  const levels = summariseLevels(r.left, r.right, r.sampleRate);
  let quietest = Infinity;
  let loudest = -Infinity;
  for (let s = r.sampleRate; s + r.sampleRate <= r.left.length; s += r.sampleRate) {
    const db = toDb(rms(r.left, s, s + r.sampleRate));
    quietest = Math.min(quietest, db);
    loudest = Math.max(loudest, db);
  }
  const round1 = (x: number): number => Math.round(x * 100) / 100;
  return { seconds, engine: r.engine, voice, nonFinite, peakDb: round1(levels.samplePeakDb), truePeakDb: round1(levels.truePeakDb), clipped: levels.clippedSamples, dcOffset: levels.dcOffset, rmsDb: round1(levels.rmsDb), lufs: round1(levels.lufs), quietestSecondDb: round1(quietest), loudestSecondDb: round1(loudest), renderMs: Math.round(r.renderMs) };
}

/**
 * `setPaused()` measured: the car at a steady 100 km/h, paused from 3 s to 5 s with a UI click in
 * the middle of the pause. Returns the level before, during (the forest and the click remain) and
 * after, and how long the car took to go.
 */
async function pauseTest(voice: EngineVoiceId = voiceId): Promise<{ beforeDb: number; pausedDb: number; afterDb: number; fadeMs: number; clickPeakDb: number }> {
  const sampleRate = 44100;
  const state = steadyStates(voice)[2]!;
  const r = await renderOffline({ cycle: { ...steadyCycle(7, 'tpv', voice), events: [{ t: 4, type: 'ui', sound: 'click' }] }, sampleRate, steady: state.frame, burble: 0, pause: [3, 5] });
  const m = mono(r.left, r.right);
  const level = (from: number, to: number): number => toDb(rms(m, Math.round(from * sampleRate), Math.round(to * sampleRate)));
  const before = level(2, 2.9);
  // time for the level to fall 20 dB after the pause is asked for (the next frame after 3 s)
  let fadeMs = -1;
  const window = Math.round(0.005 * sampleRate);
  for (let i = Math.round(3 * sampleRate); i < Math.round(3.6 * sampleRate); i += window) {
    if (toDb(rms(m, i, i + window)) < before - 20) {
      fadeMs = Math.round((i / sampleRate - 3) * 1000);
      break;
    }
  }
  let clickPeak = 0;
  for (let i = Math.round(3.99 * sampleRate); i < Math.round(4.1 * sampleRate); i++) clickPeak = Math.max(clickPeak, Math.abs(m[i]!));
  const round1 = (x: number): number => Math.round(x * 10) / 10;
  return { beforeDb: round1(before), pausedDb: round1(level(3.4, 3.95)), afterDb: round1(level(5.6, 6.8)), fadeMs, clickPeakDb: round1(toDb(clickPeak)) };
}

/** How long synthesising all the sample data takes on this machine's main thread, ms (best of a few). */
function soundBankMs(runs = 5): { bestMs: number; medianMs: number; megabytes: number; steps: number; longestStepMs: number } {
  const times: number[] = [];
  let bytes = 0;
  let steps = 0;
  let longest = Infinity;
  for (let k = 0; k < runs; k++) {
    // step by step, as the background warm-up does it: the longest step is what a frame could feel
    const stepped = new SoundBank(48000, 0x70a17e + k);
    steps = stepped.pending;
    let worst = 0;
    let more = true;
    while (more) {
      const s0 = performance.now();
      more = stepped.step();
      worst = Math.max(worst, performance.now() - s0);
    }
    longest = Math.min(longest, worst);
    const t0 = performance.now();
    const data = new SoundBank(48000, 0x70a17e + k).finish();
    times.push(performance.now() - t0);
    bytes = 0;
    const add = (x: Float32Array): void => {
      bytes += x.byteLength;
    };
    for (const s of [data.noise, data.impulseResponse, data.leaves, data.gravel, data.glass, data.debris, data.scrape, ...data.crunches, ...data.bodies]) {
      add(s.left);
      add(s.right);
    }
    for (const x of [data.lfoA, data.lfoB, ...data.thumps, data.ui.click, data.ui.confirm, data.ui.back]) add(x);
    for (const p of data.birds) {
      add(p.pitch);
      add(p.amp);
    }
  }
  times.sort((a, b) => a - b);
  return { bestMs: Math.round(times[0]! * 10) / 10, medianMs: Math.round(times[Math.floor(runs / 2)]! * 10) / 10, megabytes: Math.round((bytes / 1e6) * 100) / 100, steps, longestStepMs: Math.round(longest * 10) / 10 };
}

// ---------------------------------------------------------------------------------------------
// Browser self-test (how a browser that cannot be driven by a script, such as Safari, is checked)
// ---------------------------------------------------------------------------------------------

interface SelfTestRender {
  name: string;
  engine: string;
  renderMs: number;
  peakDb: number;
  truePeakDb: number;
  clipped: number;
  rmsDb: number;
  lufs: number;
  tracked: string;
  birdsHealthy: boolean;
  error?: string;
}

/** Resolve with `fallback` if `promise` has not settled after `ms`. */
function orTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

const SELF_TEST_PARTS = 10;

/**
 * Wait about `ms`. In a visible page this is a timer; in a hidden one, where browsers let timers
 * tick once a second at best, it is a short busy wait on a message channel instead.
 */
function pause(ms: number): Promise<void> {
  if (document.visibilityState === 'visible') return new Promise((resolve) => setTimeout(resolve, ms));
  const until = performance.now() + ms;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (): void => {
      if (performance.now() >= until) {
        channel.port1.close();
        resolve();
      } else channel.port2.postMessage(0);
    };
    channel.port2.postMessage(0);
  });
}

/**
 * Everything that can be checked without a person at the keyboard: what the browser offers, the
 * whole graph rendered offline with both engines, the roadside delay, and the life cycle of a
 * live context (which, with no click to unlock it, a browser may leave suspended: that path has
 * to be clean too).
 */
async function selfTest(progress?: (state: Record<string, unknown>) => void, part?: number): Promise<Record<string, unknown>> {
  // `part` runs one item only: renders are parts 1 to 7, then the roadside delay (8), pause (9)
  // and the live context (10). A browser that puts a background tab to sleep after a few seconds
  // can still be tested, one short part per tab.
  const want = (k: number): boolean => part === undefined || part === k;
  const scope = globalThis as unknown as { AudioContext?: unknown; webkitAudioContext?: unknown; AudioWorkletNode?: unknown; OfflineAudioContext?: unknown };
  const result: Record<string, unknown> = {
    userAgent: navigator.userAgent,
    started: new Date().toISOString(),
    features: {
      AudioContext: typeof scope.AudioContext === 'function',
      webkitAudioContext: typeof scope.webkitAudioContext === 'function',
      AudioWorkletNode: typeof scope.AudioWorkletNode === 'function',
      OfflineAudioContext: typeof scope.OfflineAudioContext === 'function',
      offlineSuspend: typeof scope.OfflineAudioContext === 'function' && typeof OfflineAudioContext.prototype.suspend === 'function',
      cancelAndHoldAtTime: typeof AudioParam !== 'undefined' && typeof AudioParam.prototype.cancelAndHoldAtTime === 'function',
    },
  };
  const renders: SelfTestRender[] = [];
  const jobs: PreviewRequest[] = [
    { cycle: 'drive', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
    { cycle: 'drive', camera: 'fpv', engine: 'worklet', voice: 'i6-turbo' },
    { cycle: 'drive', camera: 'tpv', engine: 'fallback', voice: 'i6-turbo' },
    { cycle: 'cruise', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
    { cycle: 'passby', camera: 'roadside', engine: 'worklet', voice: 'i6-turbo' },
    { cycle: 'events', camera: 'tpv', engine: 'worklet', voice: 'i6-turbo' },
    { cycle: 'drive', camera: 'tpv', engine: 'worklet', voice: 'v12-na' },
  ];
  for (const [index, job] of jobs.entries()) {
    if (!want(index + 1)) continue;
    const name = `${job.cycle}-${job.camera}-${job.voice}-${job.engine}`;
    try {
      const r = await renderPreview({ ...job, wav: false, image: false, onProgress: (frames, engine) => progress?.({ step: `render ${renders.length + 1}/${jobs.length} (${name}): ${frames === 0 ? `graph built, engine ${engine}` : `${frames} frames`}`, renders }) });
      const l = r.report.levels;
      renders.push({ name, engine: r.engine, renderMs: Math.round(r.renderMs), peakDb: Math.round(l.samplePeakDb * 100) / 100, truePeakDb: Math.round(l.truePeakDb * 100) / 100, clipped: l.clippedSamples, rmsDb: Math.round(l.rmsDb * 10) / 10, lufs: Math.round(l.lufs * 10) / 10, tracked: `${r.report.tracking.tracked}/${r.report.tracking.frames}`, birdsHealthy: r.birdsHealthy });
    } catch (error) {
      renders.push({ name, engine: 'none', renderMs: 0, peakDb: 0, truePeakDb: 0, clipped: 0, rmsDb: 0, lufs: 0, tracked: '', birdsHealthy: false, error: String(error) });
    }
    $('report').textContent = `self-test: ${renders.length}/${jobs.length} renders…`;
    progress?.({ step: `render ${renders.length}/${jobs.length}`, renders });
  }
  result.renders = renders;
  result.part = part ?? 'all';
  result.parts = SELF_TEST_PARTS;
  if (want(8)) {
    progress?.({ step: 'doppler', renders });
    try {
      result.doppler = await dopplerTest([60]);
    } catch (error) {
      result.doppler = String(error);
    }
  }
  if (want(9)) {
    progress?.({ step: 'pause', renders });
    try {
      result.pause = await pauseTest('i6-turbo');
    } catch (error) {
      result.pause = String(error);
    }
  }
  if (!want(10)) {
    result.problems = [...pageProblems];
    result.finished = new Date().toISOString();
    return result;
  }

  // a live context of its own, with no gesture behind it
  progress?.({ step: 'live', renders });
  const live: Record<string, unknown> = {};
  try {
    const handle = createAudio({ seed: 7, masterVolume: 0, pauseWhenHidden: false });
    live.beforeResume = handle.state;
    live.resumeSettled = await orTimeout(handle.resume().then(() => true), 8000, false);
    live.afterResume = handle.state;
    live.engine = handle.engine;
    const ctx = audioInternals(handle)?.graph()?.context as AudioContext | undefined;
    live.contextState = ctx?.state ?? 'none';
    live.sampleRate = ctx?.sampleRate ?? 0;
    live.baseLatencyMs = ctx ? Math.round((ctx.baseLatency ?? 0) * 10000) / 10 : 0;
    const f: AudioFrame = { rpm01: 0.3, throttle: 0.4, speedMps: 20, slip01: 0, gear: 2, onGround: true, cameraMode: 'tpv', surface: 'asphalt' };
    for (let k = 0; k < 30; k++) {
      f.rpm01 = 0.3 + 0.01 * k;
      f.cameraMode = k < 10 ? 'tpv' : k < 20 ? 'fpv' : 'roadside';
      f.distanceM = 60 - k;
      handle.update(f);
      await pause(16);
    }
    handle.impact(0.6, -1);
    handle.ui('confirm');
    handle.setPaused(true);
    handle.setVolume('engine', 0.5);
    handle.setCar({ voice: 'v12-na' });
    await pause(300);
    live.afterSetCar = `${handle.voice} / ${handle.engine}`;
    live.birdsHealthy = audioInternals(handle)?.graph()?.birdsHealthy ?? null;
    // a suspend that is overtaken by a resume must still settle
    const overtaken = handle.suspend();
    void handle.resume();
    live.overtakenSuspendSettled = await orTimeout(overtaken.then(() => true), 3000, false);
    live.suspendSettled = await orTimeout(handle.suspend().then(() => true), 3000, false);
    live.afterSuspend = handle.state;
    live.secondResumeSettled = await orTimeout(handle.resume().then(() => true), 3000, false);
    // (running if the browser lets a page start audio without a click, suspended if it does not)
    live.afterSecondResume = handle.state;
    handle.dispose();
    live.afterDispose = handle.state;
  } catch (error) {
    live.error = String(error);
  }
  result.live = live;
  result.problems = [...pageProblems];
  result.finished = new Date().toISOString();
  return result;
}

const selfTestName = query.get('selftest');
if (selfTestName) {
  void (async () => {
    $('report').textContent = 'self-test running…';
    // progress is posted as it goes, so a test that stalls (a tab the browser has put to sleep) can be told from one that never loaded
    const post = (name: string, body: unknown): Promise<Response> => fetch(`/__audio-report?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body, null, 1) });
    const progress = (state: Record<string, unknown>): void => {
      void post(`selftest-${selfTestName}-progress`, { ...state, at: new Date().toISOString(), visibility: document.visibilityState, userAgent: navigator.userAgent, problems: [...pageProblems] }).catch(() => {});
    };
    progress({ step: 'started' });
    // ?part=K runs one item and reports it as selftest-NAME-partK; ?close=1 closes the tab afterwards
    const partText = query.get('part');
    const part = partText !== null && Number.isInteger(Number(partText)) ? Number(partText) : undefined;
    const result = await selfTest(progress, part).catch((error: unknown) => ({ fatal: String(error), problems: [...pageProblems], userAgent: navigator.userAgent }));
    let posted = 'not posted';
    try {
      const response = await post(`selftest-${selfTestName}${part === undefined ? '' : `-part${part}`}`, result);
      posted = response.ok ? 'saved' : `server said ${response.status}`;
    } catch (error) {
      posted = `could not post: ${String(error)}`;
    }
    // (a tab that another program opened may close itself in Safari; elsewhere this does nothing)
    if (query.get('close') === '1' && posted === 'saved') window.close();
    $('report').textContent = `Audio self-test finished (${posted}). This tab can be closed.\n\n${JSON.stringify(result, null, 1)}`;
    document.title = 'Audio self-test finished - this tab can be closed';
  })();
}

const devApi = {
  ready: true,
  soundBankMs,
  soak,
  inspectLayer,
  mixLevels,
  driveFrames,
  masterTransfer,
  layerLevels,
  engineScore,
  engineTimbreOverDrive,
  dopplerTest,
  liveDopplerTest,
  pauseTest,
  selfTest,
  async renderPreview(request: PreviewRequest): Promise<PreviewResult> {
    const r = await renderPreview(request);
    const out: PreviewResult = { report: r.report, engine: r.engine, voice: r.voice, renderMs: r.renderMs, frames: r.frames, birdsHealthy: r.birdsHealthy, wavBytes: r.wavBytes, wavClampedSamples: r.wavClampedSamples };
    if (request.wav !== false) out.wavBase64 = bytesToBase64(r.wav);
    if (request.image !== false) out.imageBase64 = jpegBase64(r.image);
    return out;
  },
  calibrateFallback,
  benchmark,
  /** state of the live handle, for the headless smoke test */
  live(): { state: string; engine: string; voice: string; paused: boolean; updates: number; peakDb: number; sampleRate: number; engineLoadPercent: number | null; engineLoadReports: number; capacity: typeof capacity; problems: string[] } {
    const ctx = audioInternals(audio)?.graph()?.context;
    return {
      state: audio.state,
      engine: audio.engine,
      voice: audio.voice,
      paused: audio.paused,
      updates: liveUpdates,
      peakDb: toDb(peakHold),
      sampleRate: ctx?.sampleRate ?? 0,
      engineLoadPercent: engineLoad.count > 0 ? Math.round((engineLoad.sum / engineLoad.count) * 10000) / 100 : null,
      engineLoadReports: engineLoad.count,
      capacity,
      problems: [...pageProblems],
    };
  },
  /** level at the output over the next `ms` milliseconds (the analyser's view), for the live checks */
  async listen(ms = 400): Promise<{ rmsDb: number; peakDb: number }> {
    if (!analyser) return { rmsDb: -200, peakDb: -200 };
    const until = performance.now() + ms;
    const data = new Float32Array(analyser.fftSize);
    let sum = 0;
    let count = 0;
    let peak = 0;
    while (performance.now() < until) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      analyser.getFloatTimeDomainData(data);
      for (let i = 0; i < data.length; i++) {
        sum += data[i]! * data[i]!;
        peak = Math.max(peak, Math.abs(data[i]!));
      }
      count += data.length;
    }
    return { rmsDb: Math.round(toDb(Math.sqrt(sum / Math.max(1, count))) * 10) / 10, peakDb: Math.round(toDb(peak) * 10) / 10 };
  },
  playCycle,
  audio,
};
declare global {
  interface Window {
    __audioDev: typeof devApi;
  }
}
window.__audioDev = devApi;
