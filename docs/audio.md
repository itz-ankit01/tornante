# Audio

All of the game's sound is synthesised in code with the Web Audio API. There are no audio files and no samples: the engine, turbocharger, tyres, wind, impacts, forest, birdsong and UI sounds are our own designs, generated at run time. Nothing is copied from another game or recorded from a real car.

- Code: `src/audio/` (public surface: `src/audio/index.ts`)
- Bench: `dev/audio/` (sliders, scripted drive cycles, offline renders, self-test)
- Tests: `tests/unit/audio.*.test.ts` (171 tests in 7 files)
- Previews to listen to: `docs/audio-preview-*.wav` (seven files, 11 s each, rendered offline)

Nobody has listened to this yet. It was built and tuned from spectra, waveforms and level measurements. See [Known limits](#known-limits-and-hooks).

## Using it

```ts
import { audioCarFromSpec, createAudio, rpmTo01, unlockOnFirstGesture, type AudioFrame } from './audio';

const car = audioCarFromSpec(spec);                    // { voice, idleRpm, redlineRpm } from the car's spec.json
const audio = createAudio({ ...car, masterVolume: 0.9 });   // at boot: creates no AudioContext yet
unlockOnFirstGesture(audio);                            // first key, click or tap starts the sound

// one reusable object; overwrite its fields every frame
const frame: AudioFrame = {
  rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 1,
  onGround: true, cameraMode: 'tpv', surface: 'asphalt',
};

function onFrame(): void {
  frame.rpm01 = rpmTo01(rpm, car.idleRpm, car.redlineRpm);   // always pass the car's own range
  frame.throttle = pedal;                 // 0..1 (the brake pedal while reversing)
  frame.speedMps = speedMps;              // signed; the sign is ignored
  frame.slip01 = tyreSlip01;              // 0 gripping .. 1 sliding (0 until the car reports it)
  frame.gear = gear;                      // a change between forward gears plays the shift
  frame.onGround = wheelsInContact > 0;
  frame.cameraMode = cameras.mode;        // 'tpv' | 'fpv' | 'roadside'
  frame.surface = offRoad ? 'leaves' : 'asphalt';
  frame.distanceM = cameraToCarDistance;  // only read for 'roadside'
  frame.limiter = limiterCutting;         // optional: true while the rev limiter cuts fuel
  audio.update(frame);
}

audio.impact(0.6, -1);            // a collision: 0 = touch, 1 = wreck; -1 = left side, +1 = right
audio.ui('click');                // 'click' | 'confirm' | 'back'
audio.setPaused(true);            // pause menu: the car goes quiet, forest and menu clicks stay
audio.setVolume('engine', 0.8);   // 'engine' | 'effects' | 'ambience' | 'ui'
audio.setMasterVolume(0.7);
audio.setMuted(true);
audio.setBurble(0.9);             // exhaust crackle of a drive mode
audio.setCar(audioCarFromSpec(otherSpec));   // another car, without a gap in the rest of the mix
audio.suspend();                  // app in the background: everything stops; audio.resume() to continue
audio.dispose();                  // teardown (hot reload, leaving the game)
```

What the integrator needs to know:

| Topic | Behaviour |
|---|---|
| Autoplay | Browsers refuse to make sound before a user gesture. `createAudio()` therefore creates nothing audible; the `AudioContext` is created inside the first `resume()`, which must be called from a key, click or tap handler. `unlockOnFirstGesture(audio)` installs those listeners for you (and keeps them, so a Safari interruption recovers on the next gesture). Calling `resume()` on every key press is safe and cheap. |
| Before the first gesture | `update()`, `impact()` and `ui()` are silent no-ops. Mute, volumes, pause, burble, ambience and the car set before the start are remembered. |
| `resume()` | Resolves when the engine is sounding. If the browser will not start the context (no gesture yet), it resolves after 0.4 s with `state === 'suspended'`. It never rejects. |
| Pause menu | `setPaused(true)` fades the engine, tyres, wind and their echo out in about 80 ms and keeps them out whatever `update()` is fed. The forest, impacts already ringing and the UI sounds carry on. `setPaused(false)` brings the car back. |
| `suspend()` | Stops all processing, menus included (50 ms fade first). Use it for a backgrounded app, not for a pause menu. Its promise always settles, also when a `resume()`, a second `suspend()` or `dispose()` arrives during the fade. |
| `update()` stops being called | The car's sounds fade out by themselves after 0.5 s. This is a fade scheduled on the audio clock and re-armed by each `update()`, so a hidden tab or a crashed game loop can never leave the engine droning. |
| Hidden tab | The context is suspended while the tab is hidden and resumed when it returns (`pauseWhenHidden: false` turns this off). |
| Engine speed | Feed the raw value. The audible rpm follows `rpm01` through a slew-limited smoother, so the instant jump a gearbox reports at a shift becomes a short glide. Always give `rpmTo01()` the car's own idle and redline; its defaults are the default voice's 800 and 7200 rpm. |
| Gear changes | A different forward gear from the last forward one plays the shift: a short ignition cut on a hard upshift, nothing on a gentle one, a rev-match blip on a downshift. It also plays when the gearbox reports neutral (0) between the two gears, for up to 0.6 s. Selecting reverse, or a forward gear after reverse, is silent. `gearShift()` is optional and de-duplicated against it. |
| Rev limiter | Pass `limiter: true` while the car's limiter cuts fuel and the ignition cut is held for exactly that long. Without the flag the limiter is inferred from `rpm01` at 0.99 or above with the pedal more than half down, and chops at the voice's own rate. |
| Roadside camera | Pass `distanceM` and the car gets quieter and duller with distance, and its pitch drops as it passes (Doppler). Without it a fixed 14 m is assumed. A jump of more than 9 m between two frames is treated as a camera cut. |
| Impacts | `impact(strength01, pan)`. Strength 0.18 is a brush, 0.5 a solid hit, 1 a wreck. `pan` says which side took it. A burst of contacts within 90 ms counts once unless a later one is clearly harder. |
| Volumes | Master and the four buses use a square law (0.5 is -12 dB). `effects` is tyres, wind and impacts. |
| Burble | 0 is no overrun crackle, 1 a lot; the default is 0.6. Suggested drive modes: comfort 0.15, sport 0.6, track 0.9. |
| Failure | Nothing in the audio domain throws into the game loop. If Web Audio is missing or breaks, the handle goes inert (`state === 'unsupported'`). If the engine's worklet script cannot load within 6 s, the oscillator engine takes over (`engine === 'fallback'`). |
| Disposal | One `AudioContext` per `createAudio()`. Call `dispose()` before creating another (browsers allow only a handful). |

## API

```ts
function createAudio(options?: AudioOptions): AudioHandle;
function unlockOnFirstGesture(handle: AudioHandle, target?: EventTarget): () => void;   // returns a remover
function audioCarFromSpec(spec: CarEngineSpec | null | undefined): Required<AudioCar>;
function rpmTo01(rpm: number, idleRpm?: number, redlineRpm?: number): number;
const DEFAULT_VOICE_ID: EngineVoiceId;        // 'i6-turbo'
const VOICE_IDS: EngineVoiceId[];             // ['i6-turbo', 'v12-na']
function isVoiceId(value: unknown): value is EngineVoiceId;

interface AudioCar {
  voice?: EngineVoiceId;                     // default: the voice in use
  idleRpm?: number; redlineRpm?: number;     // what rpm01 0 and 1 mean; default: the voice's own range
}

interface AudioOptions extends AudioCar {
  masterVolume?: number;                     // 0..1, default 0.9
  volumes?: Partial<Record<AudioBus, number>>;   // default 1 each
  muted?: boolean;                           // default false
  engine?: 'auto' | 'worklet' | 'fallback';  // default 'auto': AudioWorklet, else oscillators
  burble?: number;                           // lift-off burble and crackle, 0..1, default 0.6
  seed?: number;                             // fix for reproducible renders
  pauseWhenHidden?: boolean;                 // default true
  context?: BaseAudioContext;                // advanced: build on this (Offline)AudioContext
}

type AudioBus = 'engine' | 'effects' | 'ambience' | 'ui';

interface AudioHandle {
  readonly state: 'idle' | 'starting' | 'running' | 'suspended' | 'closed' | 'unsupported';
  readonly engine: 'worklet' | 'fallback' | 'none';
  readonly voice: EngineVoiceId;
  readonly muted: boolean;
  readonly paused: boolean;
  readonly masterVolume: number;
  resume(): Promise<void>;                   // call from a user gesture; never rejects
  suspend(): Promise<void>;                  // everything stops; always settles
  setPaused(paused: boolean): void;          // the car out, forest and UI in
  setMuted(muted: boolean): void;
  setMasterVolume(volume01: number): void;   // clamped; square law
  setVolume(bus: AudioBus, volume01: number): void;
  volume(bus: AudioBus): number;
  setBurble(amount01: number): void;
  setCar(car: AudioCar): void;               // another voice and / or rev range, at once
  update(frame: AudioFrame): void;           // every frame
  impact(strength01: number, pan?: number): void;
  gearShift(direction?: 1 | -1): void;
  ui(sound: 'click' | 'confirm' | 'back'): void;
  setAmbience(id: 'forest' | 'off'): void;
  dispose(): void;
}

interface AudioFrame {
  rpm01: number;        // 0 at the car's idle .. 1 at its redline
  throttle: number;     // pedal 0..1
  speedMps: number;     // signed; the sign is ignored
  slip01: number;       // 0 gripping .. 1 sliding
  gear: number;         // 1..n forward, -1 reverse, 0 neutral
  onGround: boolean;    // false: tyre sounds stop
  cameraMode: 'tpv' | 'fpv' | 'roadside';
  surface: 'asphalt' | 'wet' | 'leaves' | 'grass' | 'gravel';
  distanceM?: number;   // roadside only: camera-to-car distance
  limiter?: boolean;    // true while the rev limiter cuts fuel
}
```

Every input is sanitised (NaN, infinities and out-of-range values are clamped; unknown camera or surface names fall back to `'tpv'` and `'asphalt'`), because an `AudioParam` throws on a non-finite value.

`update()` creates no objects, arrays, strings or closures. All per-frame parameters are written into a `Float64Array` and one loop schedules only those that moved by more than 1 % (see `ParamBank` in `src/audio/nodes.ts`). With steady inputs a frame makes no Web Audio calls at all. See [Cost](#cost) for what was measured.

## Engine voices

What an engine sounds like is data, not code. An `EngineVoice` record (`src/audio/engine/voice.ts`) holds the cylinder count, firing order, which exhaust branch each cylinder feeds, pipe lengths, resonances, the laws for pulse shape and saturation, the turbocharger, the mechanical layer, the overrun and shift behaviour, and the loudness law. Both engine implementations read the same record.

| Voice | Layout | Own range | Firing order | Character |
|---|---|---|---|---|
| `i6-turbo` (default) | Turbocharged straight six. The front three and the rear three cylinders feed separate turbine scrolls. | 800 to 7200 rpm | 3rd crank order (40 Hz at idle, 360 Hz at the redline); each scroll fires at the 1.5th | Deep and dense. The two scrolls' paths are unequal, which puts a growl between the firing harmonics. Whistle and rush of air on boost, a flutter of released air on lift. |
| `v12-na` | Naturally aspirated, even-firing twelve: two banks of six meeting in a crossover. | 950 to 11 000 rpm | 6th crank order (95 Hz at idle, 1100 Hz at the redline); each bank fires at the 3rd | Smooth and high-pitched. |

A car picks its voice through `audioCarFromSpec(spec)`:

1. `spec.engine.voice`, if it names a voice: `"engine": { "voice": "i6-turbo" }`.
2. Otherwise the closest match to `spec.engine.cylinders` and `spec.engine.aspiration`: `"engine": { "cylinders": 12, "aspiration": "natural" }`.
3. Otherwise, for a spec with no `engine` block, `v12-na` when `redlineRpm` is 9000 or more and `i6-turbo` below that.

The coupe's spec (800 to 7200 rpm, no `engine` block yet) therefore gets `i6-turbo`, and a spec with an 11 000 rpm redline gets `v12-na`. `idleRpm` and `redlineRpm` come from the spec too. A voice can run over a car's narrower or wider range: timbre follows the engine's real speed, loudness follows the car's `rpm01`.

To add a voice: add a record to `src/audio/engine/voices.ts`, add zeroed tables for it to `src/audio/engine/calibration.ts`, run the two calibration commands in [Tools](#tools), and audition it in the bench. `validateVoice()` and a unit test check that a record is well formed.

## How it is built

```
engine stems ──► exterior mix ─┐
tyres (outside) ───────────────┼─► two propagation delays ─► air low-pass ─► distance ─► [exterior]─┐
car's own air noise ───────────┘   (roadside camera only: Doppler)                                  │
engine stems ──► cockpit mix (bulkhead low-pass, boom) ─┐                                            ├─► vehicle gate ─┐
tyres (cabin), wind (cabin) ────────────────────────────┴─► cabin high shelf ──────► [cockpit] ─────┤                 │
wind (camera travelling with the car) ─────────────────────────────────────────────► [wind] ───────┘                 │
forest bed, birds ─► cabin low-pass ─► [ambience] ─────────────────────────────────────────────────────────────────────┤
impacts ─► cabin low-pass ─────────────────────────────────────────────────────────────────────────────────────────────┤
exterior, impacts, birds ─► forest reverb ─────────────────────────────────────────────────────────────────────────────┤
                                                                                                                       ▼
                        UI ──────────────────────────────────────────────────► (+) ◄── bus compressor ◄────────── world
                                                                                ▼
                                                     limiter ─► soft clipper ─► master volume ─► output
```

The vehicle gate is what `setPaused()` and the dead-man switch close. The car's send to the reverb is gated with it, so no echo of the engine hangs on in a pause.

### Engine

There are two implementations with the same controls, the same loudness law and the same four output stems (exhaust left, exhaust right, intake, mechanical).

**AudioWorklet model** (`src/audio/engine/dsp.ts`, wrapped by `worklet.ts`). Per sample:

1. **Crank and firing events.** A phase accumulator runs at the cycle frequency (rpm / 120). Each cylinder fires once per cycle at its place in the firing order and feeds one of two exhaust branches. Each event is written as a band-limited impulse at its true sub-sample position (16-tap windowed sinc, 64 phases), so high firing rates do not alias or jitter.
2. **Every cylinder is a little different, and never the same twice.** Fixed per-cylinder strength and runner delay put energy on the orders between the firing harmonics. Each cylinder's strength also drifts slowly, every event gets cycle-to-cycle strength scatter and combustion phasing jitter, and both are larger at light load and largest at idle. The jitter smears each harmonic in proportion to its frequency, so the low harmonics stay tonal and the top of the stack dissolves into noise, as in a recording.
3. **Pulse shape.** A 6 dB/octave tilt whose corner rises with rpm (a pulse lasts a fixed crank angle, so it shortens in time) and a 12 dB/octave low-pass that opens with load and revs.
4. **Flow noise.** Coloured noise carried by each pulse (rasp), and turbulence in the pipe that grows with mass flow. At a cruise the noise between the engine's spectral lines is 7 to 10 dB under the lines themselves.
5. **Where the branches meet.** Each tailpipe carries most of its own branch and some of the other, with unequal gains and a short delay between them. On the six this is the scroll growl at the 1.5th order and its multiples; on the twelve the odd harmonics of the two banks partly cancel, which is why it sounds smooth.
6. **Pipe.** One waveguide loop per side: closed at the valve, open at the tail, so it resonates at odd quarter waves. The speed of sound follows exhaust heat (400 to 540 m/s), so the resonances drift up as the engine works.
7. **Silencer.** Three all-pass stages per pipe spread each pulse in time without changing its spectrum, which turns a train of clicks into a note with body. The stages are identical on both sides, so the two tailpipes add up in mono instead of combing each other.
8. **Formants.** Three fixed resonances per side. Because they are fixed in Hz, the harmonics move through them as revs change and the timbre changes with them, instead of just transposing.
9. **Saturation** driven by load (near-linear when coasting), **jet noise** from mass flow, radiation high-pass.

The **intake** is a separate pulse train half a firing interval later: a low-pass that tracks the firing frequency, light saturation, three airbox resonances and throttle hiss. A closed throttle plate shuts it almost completely. The **mechanical** layer is noise ticks at the valve-event rate, each cylinder its own, and gear whine locked to the crank.

The **turbocharger** (voices that have one) keeps a boost state that lags the load: it spools in 0.55 s at low revs and 0.16 s at high revs, and runs down in 0.6 s. While it is still coming up the engine is short of its settled level, so the note swells as it comes on boost. Boost drives a compressor whistle (a narrow band of noise and a little tone, 1.5 to 6.2 kHz, 33 dB under full scale at full boost) and a rush of air. Shutting the throttle with boost in hand releases it: a 0.22 s burst of air fluttering at 31 Hz.

Behaviour over time:

- **Load.** `combustionLoad(voice, throttle, rpm, idleRpm)`: the pedal maps almost linearly; with the pedal closed the idle controller fuels just above idle and the injectors cut further up (overrun), leaving only pumping pulses.
- **Loudness.** The physical model spans more than 30 dB between idle and full load. A measured table of its raw level (`engine/calibration.ts`, indexed by engine speed in rpm and load, one per voice and per engine implementation) is divided out and `engineLoudnessDb(voice, rpm01, load)` applied instead: -30.5 dBFS plus up to 7 dB with revs and up to 9 dB with load. The tables are indexed by absolute rpm, so they hold for any car's rev range ([measured](#loudness-law)).
- **Upshift.** On a hard upshift the ignition cuts for about 60 ms (the intake ducks with it), the revs glide to the new gear, and the first cylinders to relight bark. Depth scales with throttle: below 20 % throttle a shift is seamless. The loudness target is read before the cut, so a cut is a hole in the sound and never a rise.
- **Downshift.** A rev-match blip: a nudge when cruising, a real blip after hard running.
- **Overrun.** A heat state charges under load and discharges on the overrun. Lifting off well above idle with heat in the exhaust gives sparse sharp pops over a soft irregular burble. After gentle driving there are none. `burble` scales both; 0 turns them off.
- **Idle.** Lumpy on purpose: scatter and cylinder spread are largest here, the revs hunt slowly, valve ticks stand out. On the six the 5 ms level envelope moves by 48 % of its mean, against 11 to 15 % at full throttle.
- **Never quite still.** Engine speed wanders by a fraction of a percent and the resonances by a few percent, on slow random walks, so a held throttle does not freeze into a chord.
- **Rev limiter.** The ignition cut is held while the car says its limiter is cutting, or chopped at the voice's rate (13 Hz for the six, 21 Hz for the twelve) when it is inferred.

**Oscillator fallback** (`src/audio/engine/fallback.ts`). No script runs on the audio thread. One `ConstantSourceNode` carries the cycle frequency and every oscillator is a fixed multiple of it, so the stack stays phase-locked while the revs move. Each exhaust branch is one `PeriodicWave`, one engine cycle long, computed from the voice's firing order with each cylinder's own strength and runner delay, so the orders between the firing harmonics are in the wave itself for any layout. Low-passed noise on the pitch and the level of the oscillators stands in for cycle-to-cycle scatter; noise gated by the pulse wave is the flow noise. Peaking filters stand in for the pipe and formants, all-pass filters for the silencer, a `WaveShaperNode` for the saturation, a pre-rendered loop for the crackle. The turbocharger is there too. The rev limiter multiplies the exhaust by a gain between 0.1 and 1, so it can only cut. It is less alive than the model: [darker and more tonal at full throttle](#is-it-an-engine-or-a-tone).

### Cockpit, exterior, roadside

The mixer builds two balances from the same stems and crossfades between them when the camera changes (35 ms time constant; the two are largely correlated, so the weights simply sum to one).

- **Exhaust image.** The two exhaust stems are mixed as mid (their sum) and side (their difference). The side is high-passed at 260 Hz so bass stays mono, and its gain is the stereo width: 0.55 outside, 0.35 from the roadside, 0.25 in the cockpit. The two tailpipes are summed 60 : 40 (the nearer one is 3.5 dB louder).
- **Exterior (chase camera).** Exhaust at full level, intake -6 dB, mechanical -4 dB, wind around the camera, tyres, the full forest, 10 % of the car into the forest reverb.
- **Cockpit.** Exhaust behind a bulkhead: a low-pass that opens with load and revs, +4 dB of boom at 135 Hz. Intake +2 dB and close, low-passed at 3 kHz. A -7 dB shelf above 2.6 kHz over everything heard inside. Road noise arrives through the structure. Wind is the duller rush around the cabin. The forest is 7 dB down behind glass.
- **Roadside.** Distance attenuates (reference 7 m, exponent 0.85) and darkens (air absorption). The camera stands still, so the wind-by-speed layer is replaced by the car's own air noise heard as it passes, and 22 % of the car goes to the reverb. Impacts are attenuated and dulled by the same distance.

**Doppler** (`src/audio/doppler.ts`). The exterior bus runs through a delay line set to distance / 343 m/s. As the car closes, the delay shrinks and everything it carries is heard raised in pitch; as it leaves, lowered. The pitch shift is the slope of the delay, so the delay has to move as smoothly as the car does:

- Each frame's delay is scheduled 45 ms ahead on the audio clock as the next point of a straight-line path (`linearRampToValueAtTime` on a `ConstantSourceNode`). Between two frames the delay moves at exactly the speed the car closed at, whatever the frame rate.
- The path passes a critically damped 11 Hz low-pass, which rounds its corners, and then drives `delayTime` at audio rate.
- Frame times come from `FrameClock`, which moves the page clock onto the audio timeline. A browser's `currentTime` advances in steps of 10 to 21 ms, and an error in when a distance was true is an error in the slope.
- A camera cut cannot be a slope at all. There are two delay lines: the new distance is set on the idle one and the two are crossfaded over 30 ms. The cut does not duck anything else.

The flutter this removes is [measured below](#doppler-flutter).

### Tyres and wind

- **Rolling** is three noise bands (a roar whose centre rises with speed, a rumble below 150 Hz, a hiss above 2.4 kHz) plus granular loops for leaves and gravel, weighted per surface: asphalt roars, a wet road hisses, leaves and gravel crunch, grass rumbles and swishes. It grows with speed to the power 0.55, so it is already there at town speeds.
- **Squeal** is stick-slip: the tread grabs the road and lets go several hundred times a second. Two voices, the two axles 5 % apart in pitch, each sing a bright tone close to a sawtooth (24 harmonics) whose pitch is never steady (some 30 cents of random movement plus a shared slow wobble) and whose level breathes and flutters. A narrow band of noise around the same pitch is the breath of the slide underneath. It needs both slip and speed, rises in pitch with speed and drops as the slide deepens. Loose surfaces scrub instead of squealing.
- **Wind** is a low-passed rush that brightens with speed, a hiss that needs real speed, and slow gusts. It grows with speed to the power 1.1, flatter than real wind noise, so 70 km/h already has air around it and 220 km/h does not swallow the mix.

### Impacts

`impact(strength01, pan)` layers six pre-synthesised sounds (`src/audio/layers/synth.ts`):

| Layer | What it is | Plays from | Peak for a wreck |
|---|---|---|---|
| Bodywork | Two or three blows a few milliseconds apart ringing a bank of a few dozen closely spaced inharmonic modes, pushed into soft clipping so it crashes instead of chiming. Its weight sits between 200 Hz and 4 kHz. | every hit | -7 dB |
| Crumple | Panels and plastic giving way: 150 small breaks a second at first, a dozen a second by the end, each ringing short bright modes. Faded after 0.04 to 0.64 s depending on strength. | 0.22 | -10 dB |
| Scrape | Noise that sticks and slips through a few wandering resonances, 420 Hz to 5.2 kHz. Swells in and grinds down over 0.25 to 1.2 s. | 0.12 | -15 dB |
| Glass | 340 shards in a bright crash a fifth of a second long, then a trickle. | 0.5 | -12 dB |
| Debris | Skittering fragments. | 0.3 | -16 dB |
| Thud | A short pitch-dropping thump for weight. | every hit | -18 dB, 11 dB under the bodywork |

Harder hits are pitched lower. The side that took the hit is steered between two fixed stereo positions, so a trigger needs no panner of its own. What this measures as is in [Impacts, measured](#impacts-measured).

### Forest

A bed of air through an autumn canopy (a broad wash, a gust that drifts across the stereo field, low air, dry leaves rattling with the gusts), near -38 dBFS: there when you stop, gone under a working engine. Over it, sparse distant birdsong: three voices sing pre-computed phrases (a two-note caller, a descending trill, fluting notes, a rattle, a low coo, a woodpecker's roll), each placed in the stereo field with a distance, and mostly heard through the forest reverb.

A bird is not a whistle. Each voice has a little breath (noise in a band that follows the pitch) and a fast unsteadiness in its level, and never sings a phrase twice the same way: every repeat is up to 75 cents off in pitch, 4.5 % in pace and 20 % in loudness. A singer repeats itself after 2 to 4 s and then the wood is quiet for 9 to 22 s. Phrases are played with `setValueCurveAtTime`, so a phrase costs no nodes. If a browser refuses a phrase the chorus goes quiet and the rest of the forest plays on (`birdsHealthy` in the reports below).

The reverb is a 0.9 s synthesised impulse response: early reflections off nearby trunks, then a thin tail that darkens as it decays.

### UI

A soft tick, a rising two-note chime and a falling one, peaking between -17 and -15 dBFS. They join the mix after the bus compressor, so a loud engine does not duck them, and they are not gated by a pause.

### Master chain

A gentle bus compressor (threshold -14 dB, ratio 2, knee 10 dB), a limiter (threshold -3 dB, ratio 20) and a soft clipper that is linear below 0.62 and whose curve tops out at 0.84 (-1.5 dBFS). Nothing after the clipper adds gain, so clipping is impossible by construction. The Web Audio compressor adds makeup gain of its own; two trims (-2.68 and -1.71 dB, measured) take it back out, so quiet signals pass at exactly unity:

| Input (1 kHz sine, dBFS) | -50 | -30 | -20 | -16 | -12 | -9 | -6 | -3 | 0 | +3 | +6 | +12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Output (dBFS) | -50.0 | -30.0 | -20.0 | -16.0 | -12.1 | -9.6 | -7.5 | -5.9 | -4.35 | -3.0 | -2.9 | -2.7 |

## Mapping functions

Pure functions in `src/audio/mapping.ts`, shared by both engines and the mixer and covered by `tests/unit/audio.mapping.test.ts`. The engine functions take the voice record.

| Function | Maps |
|---|---|
| `rpmFrom01`, `rpmTo01` | normalised engine speed to rpm and back, over the car's own range |
| `voiceSpeed` | rpm to the position in the voice's own range (drives timbre) |
| `cycleHz`, `crankHz`, `orderHz`, `firingHz`, `firingOrder` | rpm and cylinder count to the frequencies of the stack |
| `slewRpm`, `slewVoiceRpm` | game rpm to audible rpm (slew-limited one-pole) |
| `combustionLoad` | pedal and rpm to load (idle fuelling, overrun cut) |
| `volumetricEfficiency`, `airFlow`, `intakeLevel` | breathing and induction level |
| `tiltCornerHz`, `blowdownCutoffHz`, `shaperDrive` | load and revs to pulse filters and saturation |
| `exhaustReflection`, `exhaustSoundSpeed`, `pipeDelaySeconds`, `pipeResonanceHz` | pipe acoustics |
| `cycleJitter`, `phasingJitterSeconds`, `cylinderSpreadScale` | scatter per firing event |
| `boostTarget`, `spoolSeconds`, `boostStrength` | turbocharger |
| `engineLoudnessDb` | the loudness law |
| `cabinCutoffHz` | cockpit bulkhead low-pass |
| `windLevel`, `windCutoffHz`, `tyreRollLevel`, `tyreRollCentreHz`, `squealLevel`, `squealHz` | speed and slip to tyre and wind layers |
| `distanceGain`, `airAbsorptionHz`, `propagationDelayS` | roadside distance cues |
| `volumeToGain`, `softClip`, `makeSoftClipCurve` | volumes and the clipper |
| `impactBody`, `impactThump`, `impactCrunch`, `impactScrape`, `impactDebris`, `impactGlass`, `impactCrunchSeconds`, `impactScrapeSeconds` | impact strength to layer weights and lengths |

## Cost

Measured on this MacBook in Chrome 159 while other heavy jobs were running (load average 30 to 110), so the absolute numbers are pessimistic.

| What | Result |
|---|---|
| Engine DSP on the audio thread, measured inside the worklet during two live drive cycles | 2.4, 2.8, 2.9, 3.4 and 5.0 % of one core in five runs |
| Engine DSP alone, 10 s at 48 kHz on the main thread | 34 times faster than real time for the six (3.0 % of a core) and 38 times for the twelve (2.7 %) in four runs; 15 and 18 times in a fifth, with the machine at its busiest |
| Offline render of an 11 s cycle through the whole graph | 1.4 to 4.4 s |
| JavaScript added to the game | 64.8 kB + 30.7 kB worklet, minified (24.7 + 11.3 kB gzip). Built from `src/audio/index.ts` alone; no three.js or Rapier pulled in. |
| Assets | none |
| Sample data synthesised at boot | 84 to 104 ms in total for 5.2 MB (best of a few, in five runs), in 33 steps spread over timer ticks behind the loading screen; the longest single step is 6 to 8.5 ms. The data is dropped once the graph holds its own copies. |
| Time per `update()`, worst case (every input moves on every frame) | 10 to 17 microseconds. About 80 % of it is inside the browser's own `setTargetAtTime` and `setValueAtTime`. |
| What `update()` allocates in Chrome, live context, worklet engine (sampling heap profiler, collected objects included, 20 000 frames with every input moving) | 190 to 520 bytes a frame, against 13 for the same loop without the call: 16 to 43 boxed numbers of 12 bytes |
| What `update()` allocates in the unit test (Node, oscillator engine, every single allocation recorded with its size) | No objects. 63 to 73 boxed numbers a frame when every input moves on every frame, 34 to 38 with steady inputs. |

`update()` creates no objects, arrays, strings or closures, and a unit test proves it: V8's heap profiler is set to record every allocation with its exact size, and everything allocated inside `src/audio` over 3000 frames is a boxed number, the smallest thing a JavaScript heap holds (16 bytes in Node, 12 in Chrome). The test fails when a single object per frame is added.

The numbers themselves cannot be avoided from JavaScript. A number passed to a browser API such as an `AudioParam` method is boxed, and so is a number returned by a helper function that the optimiser chose not to inline. That choice is the engine's, which is why the Chrome figure has a spread: three runs measured 196, 200 and 218 bytes a frame, eight others of the same per-frame code 487 to 521. At 60 frames a second the worst figure is 31 kB of short-lived garbage a second, and a CPU profile attributes 0.3 % of the call's time to the collector. The oscillator engine computes its forty parameters on the main thread and so boxes more than the worklet engine, which does that work on the audio thread behind two parameters (engine speed and pedal).

An earlier version of the unit test compared heap sizes before and after a run. That measure cannot see garbage that a collection has already removed, and it passed for the wrong reason; it has been replaced.

## Tools

```bash
export PATH="$PWD/tools/node/bin:$PATH"

# audition: sliders, scripted cycles, virtual drive (hold W / S), offline renders with a spectrogram
npx vite --config dev/audio/vite.config.ts          # http://localhost:5179/dev/audio/index.html
#   ?voice=v12-na starts with the other engine, ?engine=fallback forces the oscillator engine

# render the previews and audit them, headless (starts and stops its own server on 5179)
node dev/audio/render.mjs --smoke                   # docs/audio-preview-*.wav, dev/audio/analysis/*, live checks
node dev/audio/render.mjs --score                   # is it an engine or a tone: both voices, both engines
node dev/audio/render.mjs --levels [--voice v12-na] # each layer soloed, before the master chain
node dev/audio/render.mjs --mix [--voice v12-na]    # the finished mix at steady driving states
node dev/audio/render.mjs --master                  # transfer curve of the master chain
node dev/audio/render.mjs --doppler                 # frame-rate flutter of the roadside delay (fails above -40 dB)
node dev/audio/render.mjs --pause                   # setPaused() measured
node dev/audio/render.mjs --soak 60                 # a minute of randomised abuse, both voices, both engines
node dev/audio/render.mjs --alloc 3                 # what update() allocates and costs on a live context
node dev/audio/render.mjs --selftest                # the browser self-test in Chrome
node dev/audio/render.mjs --safari                  # the same self-test in the real Safari
node dev/audio/render.mjs --inspect tyres --frame '{"speedMps":25,"slip01":0.8}'   # one layer, spectrogram
node dev/audio/render.mjs --selftest --built        # any of the above against the production build

# engine DSP in Node, no browser
node dev/audio/lab.mjs steady --voice i6-turbo --rpm 2000 --throttle 0.12   # spectrum, harmonic levels, scorecard, WAV
node dev/audio/lab.mjs score | sweep | cycle | wave | scan | grid | bench | impacts
node dev/audio/lab.mjs steady --rpm 5900 --throttle 1 --set "exhaust.rasp.base=0.05;exhaust.bankGain=[1,0.7]"
#   --set tries a change to the voice without editing voices.ts; --idle and --redline give the car's own range

# after changing a voice: re-measure its loudness tables (a unit test fails if they are stale)
node dev/audio/lab.mjs calibrate --voice i6-turbo --write
node dev/audio/render.mjs --calibrate-fallback --voice i6-turbo --write
```

The lab writes its WAV files and plots to `tools/state/audio-lab` inside the project (git ignores it). The capture runs start Vite without file watching, so a file saved elsewhere in the project cannot restart a measurement. The bench page is a development tool; it is not linked from the game. `src/audio/tools/` (analysis, WAV, spectrogram, drive cycles, the fake Web Audio used by the tests) is not imported by the game and does not reach its bundle.

![the bench](../dev/audio/analysis/bench.png)

## Measurements

All of this is from the final code, Chrome 159 headless unless it says Safari.

### Offline previews

Each preview is the real graph on an `OfflineAudioContext` at 44.1 kHz, driven by `update()` at 60 simulated frames a second, at full master volume, 16-bit stereo, 1.94 MB.

| File | What happens |
|---|---|
| `audio-preview-cruise-exterior.wav` | Chase camera, turbo six. A calm drive at 60 to 90 km/h: 14 % throttle, a gentle pull to an upshift, a lift, light braking. |
| `audio-preview-drive-exterior.wav` | Chase camera, turbo six. Idle, launch, full throttle through two upshifts, lift (blow-off, overrun), hard braking with tyre squeal, 30 % throttle cruise, kick-down and a last pull. |
| `audio-preview-drive-cockpit.wav` | The same drive from the cockpit. |
| `audio-preview-drive-oscillator.wav` | The same drive with the oscillator fallback engine. |
| `audio-preview-passby-roadside.wav` | Roadside camera: a full-throttle pass 6 m away, a camera cut, then a coasting pass 9 m away. |
| `audio-preview-events.wav` | Forest and idle, the three UI sounds, a drive onto leaves and back, a light, a medium and a heavy impact. |
| `audio-preview-drive-exterior-v12.wav` | The drive with the twelve-cylinder voice. |

| Preview | Engine | Peak dBFS | True peak dBTP | Clipped samples | RMS dBFS | Loudness LUFS | Stereo correlation | Power below 250 Hz / 250 Hz to 2.5 kHz / above, dB | Firing frequency tracked | Median error |
|---|---|---|---|---|---|---|---|---|---|---|
| cruise-exterior | worklet | -7.03 | -6.92 | 0 | -21.4 | -18.2 | 0.69 | -6.3 / -1.5 / -11.7 | 39 of 39 frames | 0.21 % |
| drive-exterior | worklet | -4.22 | -4.08 | 0 | -18.3 | -14.7 | 0.83 | -9.5 / -0.9 / -11.1 | 100 of 100 | 0.78 % |
| drive-cockpit | worklet | -4.55 | -4.54 | 0 | -18.4 | -15.3 | 0.84 | -8.2 / -0.8 / -20.9 | 100 of 100 | 0.60 % |
| drive-oscillator | fallback | -5.66 | -5.55 | 0 | -18.1 | -14.8 | 0.85 | -8.6 / -0.9 / -13.2 | 100 of 100 | 0.66 % |
| passby-roadside | worklet | -5.01 | -4.98 | 0 | -25.5 | -21.4 | 0.66 | -14.2 / -0.7 / -9.4 | n/a | n/a |
| events | worklet | -5.05 | -5.03 | 0 | -23.4 | -20.2 | 0.78 | -3.9 / -2.8 / -11.7 | 7 of 7 | 0.10 % |
| drive-exterior-v12 | worklet | -3.56 | -3.49 | 0 | -18.0 | -13.3 | 0.68 | -15.1 / -1.1 / -7.1 | 107 of 111 | 0.65 % |

How to read it:

- **No clipping.** No sample reaches full scale in any preview; the highest true (inter-sample) peak is -3.49 dBTP. The ceiling is the clipper's -1.5 dBFS.
- **Pitch follows rpm.** A clear line is found at the expected firing frequency, or one of its first three harmonics where the fundamental is too low to stand clear, in every analysis frame on the throttle for the six and in 107 of 111 for the twelve, with a median error under 0.8 %. The expected frequency is the game's rpm run through the same slew as the audio.
- **Cockpit against exterior.** The cockpit has 9.8 dB less of its power above 2.5 kHz and 1.3 dB more below 250 Hz.
- **Doppler.** In the first pass of the pass-by, the pitch heard while the car approaches divided by the pitch heard while it leaves measures 1.244 (medians over 31 and 20 frames, each compared with the engine speed the car had when the sound left it). The closing speeds, 31.6 m/s in and 42.0 m/s out, predict 1.245.

Spectrograms (log frequency, white line = expected firing frequency):

![cruise, chase camera](../dev/audio/analysis/cruise-exterior.jpg)
![drive, chase camera](../dev/audio/analysis/drive-exterior.jpg)
![drive, cockpit](../dev/audio/analysis/drive-cockpit.jpg)
![drive, oscillator engine](../dev/audio/analysis/drive-oscillator.jpg)
![pass-by, roadside camera](../dev/audio/analysis/passby-roadside.jpg)
![events](../dev/audio/analysis/events.jpg)
![drive, twelve-cylinder voice](../dev/audio/analysis/drive-exterior-v12.jpg)

### Is it an engine or a tone

An engine at part throttle is a stack of orders with noise under it, not one sinusoid. `timbreScore()` (`src/audio/tools/timbre.ts`) measures how the power of two seconds of sound divides between single spectral lines at multiples of the cycle frequency and the noise between them. The table gives the share of the power carried by the strongest single line, heard in the finished mix (tyres, wind and forest included, before the master chain) and for the engine alone, at steady states through the real graph.

Turbo six:

| State | Worklet, whole mix | Worklet, engine alone | Worklet, lines within 20 dB of the strongest (engine alone) | Worklet, noise share of the mix | Fallback, whole mix | Fallback, engine alone |
|---|---|---|---|---|---|---|
| Idle, 800 rpm | 18 % | 19 % | 12 | 48 % | 15 % | 17 % |
| 1500 rpm, 10 % throttle, 55 km/h | 22 % | 29 % | 14 | 38 % | 16 % | 23 % |
| 2000 rpm, 12 % throttle, 70 km/h | 24 % | 36 % | 19 | 37 % | 19 % | 32 % |
| 2500 rpm, 15 % throttle, 85 km/h | 24 % | 35 % | 17 | 39 % | 19 % | 34 % |
| 4000 rpm, full throttle | 27 % | 28 % | 40 | 21 % | 45 % | 48 % |
| 5900 rpm, full throttle | 25 % | 30 % | 29 | 23 % | 47 % | 56 % |

Twelve:

| State | Worklet, whole mix | Worklet, engine alone | Worklet, lines within 20 dB of the strongest (engine alone) | Worklet, noise share of the mix | Fallback, whole mix | Fallback, engine alone |
|---|---|---|---|---|---|---|
| Idle, 950 rpm | 35 % | 37 % | 7 | 41 % | 35 % | 38 % |
| 3000 rpm, 12 % throttle, 70 km/h | 20 % | 29 % | 17 | 41 % | 17 % | 25 % |
| 4400 rpm, 15 % throttle, 70 km/h | 33 % | 39 % | 16 | 32 % | 40 % | 50 % |
| 6000 rpm, full throttle | 35 % | 43 % | 30 | 24 % | 48 % | 53 % |
| 9000 rpm, full throttle | 21 % | 33 % | 37 | 35 % | 27 % | 38 % |

The review of the previous build measured 67 to 68 % of the whole mix in one sinusoid at a cruise and 66 % at idle. The worklet engine is now at 18 to 35 % everywhere. The oscillator fallback is as good at idle and at a cruise but still puts about half of the mix into the firing line at full throttle: it is the plainer of the two, and only heard when the worklet cannot load. Full figures: `dev/audio/analysis/timbre.json`.

### Timbre follows revs

The engine rendered alone over the drive cycle (tyres, wind and forest off, master chain bypassed). The spectral centroid of each 93 ms frame on the throttle is correlated with engine speed.

| Voice, engine | Centroid against rpm (r) | Centroid by engine speed |
|---|---|---|
| Six, worklet | 0.89 | 640 Hz at 2400 rpm, 682 at 3470, 1005 at 4530, 1196 at 5600, 1164 at 6670 |
| Six, fallback | 0.82 | 448, 418, 701, 694, 702 Hz at the same speeds |
| Twelve, worklet | 0.95 | 953 Hz at 3460 rpm, 1230 at 5140, 1560 at 6810, 2090 at 8490, 2313 at 10 160 |
| Twelve, fallback | 0.95 | 889, 1054, 1446, 1596, 2103 Hz at the same speeds |

The fallback's centroid is 0.6 to 0.75 of the worklet's on the six: it is the darker engine. In the finished mix the same correlation is lower, because tyres and wind follow road speed and not engine speed: 0.82 for the exterior drive, 0.60 in the cockpit, 0.61 for the cruise, 0.94 for the twelve, and 0.26 for the oscillator preview, whose darker engine does not lead the centroid over the road noise.

### The finished mix at steady states

Full master volume (the default 0.9 is 1.8 dB lower). Turbo six; the twelve is within 1 LU of it everywhere (`mix-levels-v12-na.json`).

| State | Camera | RMS dBFS | LUFS | Peak dBFS |
|---|---|---|---|---|
| Standstill, idling | chase | -26.2 | -23.4 | -11.5 |
| Standstill, idling | cockpit | -26.7 | -25.0 | -12.0 |
| 70 km/h cruise, 2000 rpm, 12 % throttle | chase | -22.7 | -19.6 | -10.3 |
| 70 km/h cruise, 2000 rpm, 12 % throttle | cockpit | -21.7 | -19.4 | -9.0 |
| 100 km/h, 3100 rpm, 40 % throttle | chase | -19.6 | -16.4 | -7.5 |
| 100 km/h, 3100 rpm, 40 % throttle | cockpit | -19.6 | -16.9 | -6.4 |
| 150 km/h, 5900 rpm, full throttle | chase | -15.2 | -11.8 | -3.7 |
| 150 km/h, 5900 rpm, full throttle | cockpit | -14.7 | -12.0 | -3.8 |
| 150 km/h, 4650 rpm, coasting | chase | -19.3 | -15.4 | -6.6 |
| 150 km/h, 4650 rpm, coasting | cockpit | -18.6 | -15.8 | -6.2 |
| 220 km/h, 6900 rpm, full throttle | chase | -14.7 | -10.8 | -2.9 |
| 220 km/h, 6900 rpm, full throttle | cockpit | -14.7 | -11.7 | -3.3 |

A calm cruise sits near -19.5 LUFS and a flat-out run near -11 LUFS: about 8 LU of headroom for excitement, with peaks 2.9 dB under full scale at worst (2.8 dB for the twelve).

### Layers before the master chain

RMS dBFS of each layer on its own. Turbo six.

| State | Camera | Engine | Tyres | Wind | Forest |
|---|---|---|---|---|---|
| Standstill, idling | chase | -26.8 |  |  | -37.8 |
| Standstill, idling | cockpit | -27.0 |  |  | -46.0 |
| 70 km/h cruise, 2000 rpm, 12 % throttle | chase | -24.8 | -29.5 | -32.2 | -38.6 |
| 70 km/h cruise, 2000 rpm, 12 % throttle | cockpit | -25.1 | -27.7 | -27.8 | -46.8 |
| 150 km/h, full throttle | chase | -14.3 | -24.3 | -22.7 | -40.5 |
| 150 km/h, full throttle | cockpit | -13.9 | -24.8 | -20.6 | -48.6 |
| 150 km/h, coasting | chase | -25.4 | -24.3 | -22.7 |  |
| 150 km/h, coasting | cockpit | -26.9 | -24.8 | -20.6 |  |
| 220 km/h, full throttle | chase | -14.6 | -21.4 | -17.5 |  |
| 220 km/h, full throttle | cockpit | -15.2 | -23.6 | -16.9 |  |
| 90 km/h, sliding (slip 0.8) | chase |  | -17.7 |  |  |
| 60 km/h on wet asphalt | chase |  | -24.0 |  |  |
| 60 km/h on leaves | chase |  | -26.3 |  |  |
| 60 km/h on grass | chase |  | -29.4 |  |  |
| 60 km/h on gravel | chase |  | -25.7 |  |  |

At the 70 km/h cruise the tyres are 4.7 dB under the engine and the wind 7.4 dB under it from the chase camera (2.6 and 2.7 dB in the cockpit). The previous build had them 15 to 19 dB under. The engine's own peaks stay under full scale before the master chain: -2.9 dBFS for the six and -1.2 dBFS for the twelve at 220 km/h.

### Doppler flutter

An 800 Hz test tone stands in for the car, which drives past the roadside camera at 46.5 m/s. The tone is heard through the propagation delay alone, and the spectrum around the shifted carrier is searched for sidebands at the frame rate: flutter put there by a delay that moves in frame-sized steps.

| Case | Carrier (expected) | Sidebands at the frame rate |
|---|---|---|
| Offline, 30 frames a second | 903.7 Hz (903.6) | -73.2 dB |
| Offline, 60 frames a second | 903.7 Hz (903.6) | -85.2 dB |
| Offline, 120 frames a second | 903.7 Hz (903.6) | -98.5 dB |
| Live context, real `requestAnimationFrame` (frames 16.7 ms median, 17.9 ms worst; audio clock stepping 13.3 to 21.3 ms) | 908.2 Hz (908.5) | -89.4 and -86.6 dB in two readings |
| Safari 27.2, offline, 60 frames a second | 903.7 Hz (903.6) | -67.5 dB (noise floor around the carrier -59.9 dB) |

The review measured -9 to -14 dB on the previous build. `render.mjs --doppler` fails above -40 dB, and `tests/unit/audio.doppler.test.ts` holds the tracker to the same limit at 60 frames a second, with uneven frames and a coarse audio clock, and proves that the test would catch the old design. Safari's floor is higher than Chrome's, probably from the precision of its low-frequency filter, and still 20 dB inside the limit.

### Pause

A drive at 40 % throttle and 100 km/h, paused for two seconds with a UI click during the pause (offline, chase camera).

| | Level |
|---|---|
| Before | -20.9 dBFS |
| Paused | -36.3 dBFS (the forest) |
| After | -20.1 dBFS |
| Time to fall 20 dB | 80 ms |
| The UI click during the pause | peaks at -17.4 dBFS |

On a live context in Chrome, in the middle of a full-throttle pull: -21.5 dBFS driving, -36.4 dBFS paused with a click peaking at -18.9 dBFS, -24.0 dBFS after.

### Impacts, measured

The six layers mixed as the game mixes them, before the master chain (`lab.mjs impacts`).

| Strength | Peak dBFS | Power below 150 Hz | 150 Hz to 1 kHz | 1 to 5 kHz | Above 5 kHz | Centroid | Above -20 dB of its peak for | Above -40 dB for |
|---|---|---|---|---|---|---|---|---|
| 0.18 (a brush) | -12.5 | 6.4 % | 80.7 % | 12.7 % | 0.2 % | 664 Hz | 95 ms | 275 ms |
| 0.5 (a solid hit) | -8.1 | 2.3 % | 57.1 % | 36.3 % | 4.3 % | 1412 Hz | 330 ms | 705 ms |
| 1.0 (a wreck) | -2.4 | 2.2 % | 54.1 % | 31.3 % | 12.5 % | 2129 Hz | 635 ms | 1085 ms |

The review measured 99.9 % of a light hit below 150 Hz on the previous build.

### Loudness law

The engine alone, swept across engine speed at four loads, against `engineLoudnessDb` (`lab.mjs scan`; the last point, where the rev limiter cuts, is excluded).

| Voice | Rev range of the car | Worst deviation |
|---|---|---|
| Six | 800 to 7200 rpm (its own) | 0.9 dB |
| Six | 700 to 6500 rpm | 0.9 dB |
| Twelve | 950 to 11 000 rpm (its own) | 1.6 dB |
| Twelve | 800 to 7200 rpm | 2.1 dB |

The review measured a 7.6 dB spread on the previous build when it ran over 800 to 7200 rpm. Two unit tests hold both voices within 4 dB over their own range and over a narrower one.

### Safari

Safari cannot be driven by a script on this machine (remote automation is a setting only the owner can switch on), so the bench runs its own self-test when opened with `?selftest=NAME` and posts the result to the dev server. `render.mjs --safari` opens it in the real Safari and collects the report. The screen was locked during this run, so every page was hidden, and macOS puts a hidden tab to sleep after some ten seconds on a busy machine; the test therefore ran as ten short parts, one background tab each, each closing itself.

Safari 27.2 (`Version/27.2 Safari/605.1.15`), `dev/audio/analysis/selftest-safari.json`:

| Check | Safari 27.2 | Chrome 159 |
|---|---|---|
| `AudioContext`, `AudioWorkletNode`, `OfflineAudioContext.suspend`, `cancelAndHoldAtTime` | all present (no prefixed constructor any more) | all present |
| drive, chase, six, worklet: peak / LUFS / tracked | -4.21 / -14.7 / 100 of 100 | -4.22 / -14.7 / 100 of 100 |
| drive, cockpit | -4.55 / -15.3 / 100 of 100 | -4.55 / -15.3 / 100 of 100 |
| drive, oscillator fallback | -5.71 / -14.8 / 100 of 100 | -5.66 / -14.8 / 100 of 100 |
| cruise | -7.04 / -18.2 / 39 of 39 | -7.03 / -18.2 / 39 of 39 |
| pass-by, roadside | -5.13 / -21.4 | -5.01 / -21.4 |
| events | -5.05 / -20.2 / 7 of 7 | -5.05 / -20.2 / 7 of 7 |
| drive, twelve | -3.56 / -13.3 / 107 of 111 | -3.56 / -13.3 / 107 of 111 |
| Clipped samples, any render | 0 | 0 |
| Engine in every worklet render | worklet | worklet |
| Birdsong scheduled without a refusal | yes | yes |
| Doppler sidebands at 60 frames a second | -67.5 dB | -85.2 dB |
| Pause: before / paused / after, fall time, click | -20.9 / -36.3 / -20.1 dBFS, 80 ms, -17.4 dBFS | the same |
| Live context without a gesture: `resume()` settles | yes, state `suspended`, engine `worklet` attached, 48 kHz | yes, state `running` |
| `setCar` on the live handle | `v12-na / worklet` | `v12-na / worklet` |
| A `suspend()` overtaken by a `resume()` settles; `suspend()` and a second `resume()` settle | yes | yes |
| `dispose()` | `closed` | `closed` |
| Console or page errors | none | none |

So the whole graph, both engines, both voices, the roadside delay and the pause render in Safari to within 0.12 dB of Chrome, and the life cycle is clean when Safari refuses to start audio without a gesture.

Not covered in Safari: a context that is actually running and audible. That needs a person to click in a visible Safari window. With Safari in front, `node dev/audio/render.mjs --safari --parts 0` runs the whole test in one tab, and the bench's Start button then shows state, engine and the worklet's load live.

### How it was verified

- `npx vitest run tests/unit/audio.*.test.ts`: 171 tests in seven files, all passing. They cover the mapping functions and the voice records; the engine DSP rendered in Node for both voices (strongest low tone on the firing series, power spread over many orders with noise under them at idle and at a cruise, a lumpy idle, loudness within 4 dB of the law over two rev ranges, louder and brighter with load and with revs, shift cut and recovery, blip, overrun crackle only after hard running, rev limiter inferred and held, turbo lag, whistle and blow-off, wander, the same result at 44.1, 48 and 96 kHz, finite under garbage input); the oscillator engine's branch waves; the worklet processor with its globals stubbed; every synthesised buffer (impacts in their registers, crumple and scrape lengths, glass shard count, thud 10 dB under the bodywork); the Doppler tracker and frame clock; the analysis tools against known signals; and the handle's life cycle on a fake Web Audio (no context before `resume()`, old WebKit forms, worklet and fallback paths, garbage input, gear changes however reported, pause, bus volumes, another car, suspend promises, dispose, and that all `update()` allocates is boxed numbers).
- `npx tsc --noEmit -p tsconfig.json` reports nothing for `src/audio` or `tests/unit/audio*`; `npx tsc --noEmit -p dev/audio/tsconfig.json` is clean.
- `node dev/audio/render.mjs --smoke` in headless Chrome 159: the seven offline renders above, then live audio started with a real click. State `running`, engine `worklet`, two drive cycles in real time, a pause in the middle of a pull, the other voice live (`v12-na / worklet`), `suspend()` to `suspended`, `resume()` to `running`, tab hidden to `suspended`, visible again to `running`, no console errors or page errors.
- `node dev/audio/render.mjs --soak 60`: a minute of randomised pedal stabs, braking, slides, impacts, UI sounds, pauses and changes of camera and surface, with `burble` at 1, for each voice through each engine. No non-finite sample and no clipped sample in any of the four. Peaks -3.09 dBFS (six, worklet), -3.52 (six, oscillators), -2.64 (twelve, worklet), -2.80 (twelve, oscillators); highest true peak -2.45 dBTP.
- `node dev/audio/render.mjs --selftest --built`: the bench built for production and served from the build. The worklet loads from its one bundled file (`assets/worklet-*.js`) and the seven renders give the same figures as the development server.
- The Safari run above.

Not verified: listening, by anyone. A real running context in Safari. Firefox (not installed here; the code uses nothing Firefox lacks, and the fallback covers a missing worklet).

## Tuning

| To change | Edit |
|---|---|
| What an engine sounds like: firing order, branches, pipe, silencer, formants, scatter, turbo, overrun, shift timing, loudness law | its record in `src/audio/engine/voices.ts`, then re-run both calibrations. `lab.mjs --set` tries a change first. |
| Cockpit and exterior balance, stereo width, reverb sends | `ENGINE_MIX` and `CAMERA_MIX` in `src/audio/config.ts` |
| Doppler smoothing, pause fade, shift windows, dead-man switch | `DOPPLER`, `PAUSE_FADE_S`, `SHIFT_*`, `WATCHDOG` in `config.ts` |
| Layer levels | the `LEVEL` constants at the top of `layers/tyres.ts`, `layers/wind.ts`, `layers/ambience.ts`; `IMPACT` and `UI_DB` in `layers/oneshots.ts` |
| Surfaces | `SURFACE_MIX` in `layers/tyres.ts` |
| How tyres and wind grow with speed | `tyreRollLevel` and `windLevel` in `mapping.ts` |
| Compressor, limiter, ceiling, default volume | `MASTER` in `config.ts`; re-measure the two makeup trims with `render.mjs --master` if the compressor settings change |
| Impact sounds, bird phrases | `layers/synth.ts`; bird behaviour in `layers/birds.ts` |

After any change, `node dev/audio/render.mjs --levels`, `--mix` and `--score` show where the balance and the timbre moved.

## Originality

- No audio file is shipped and `public/assets/audio/` does not exist. There is nothing to record in `public/assets/LICENSES.md`.
- Every sound is synthesised by code in `src/audio/` written for this game. The engine voices are generic layouts built from textbook acoustics (firing orders, manifold layouts, pipe resonances). They imitate no particular car and no other game's sound, and no brand is named anywhere in the audio code or this document.
- The `docs/audio-preview-*.wav` files are our own renders of that code.

## Known limits and hooks

- **Nobody has listened.** Every claim here is a measurement. The measurements say it is an engine and not a tone, that it follows the revs, and that nothing clips; they cannot say that it is pleasant. If the owner's ear rejects the synthesised engine, the way out is recorded loops behind the same `EngineSource` interface (`src/audio/engine/source.ts`): four stems in, the rest of the mix unchanged. None could be fetched here, because this machine had no network access.
- **Not wired into the game yet.** `src/main.ts` does not import the audio domain. The wiring is the block under [Using it](#using-it).
- `slip01`, `surface`, `limiter`, the impact strength and side, and the roadside camera's distance need values from the car, world and camera domains. Until they provide them, pass `0`, `'asphalt'`, nothing, and nothing.
- A car's spec.json does not carry an `engine` block yet. Until it does the voice is chosen from the rev range.
- The oscillator fallback is darker than the worklet engine and more tonal at full throttle.
- On iOS the system silent switch mutes Web Audio; nothing here overrides that.
- A tunnel or other enclosure would want its own reverb. The reverb send per camera is in `CAMERA_MIX`; a per-frame "enclosure" input could drive the same send.
- The cut on an upshift is driven by `gear` changing. If the gearbox later reports a shift in progress, feeding that through `gearShift(direction)` at its start gives tighter timing.
- `render.mjs --safari` opens tabs in the owner's Safari. The part tabs close themselves; three tabs from the first attempts of this run may still be open at `localhost:5179` and can be closed.
