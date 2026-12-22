# Look harness

Captures and measurements of the **integrated game**, so that every look and performance change
is judged on the same views with the same numbers.

- `capture.mjs` builds a test-mode bundle, serves it, drives Chrome, and writes one PNG per tier
  and view plus `metrics.json` and `summary.md`.
- `board.mjs` makes comparison boards: the reference photograph beside our photo view, or one
  round beside another.
- `hooks.ts` is the browser side: `window.__stradaTest.look` (dev and test-mode builds only).
- `docs/look/round-0/` is the baseline, recorded before the look round started.

## Quick start

```bash
cd <the strada folder>
export PATH="$PWD/tools/node/bin:$PATH"

# A full round: measurements and all nine views at high and medium on WebGPU (about 3 minutes)
node dev/look/capture.mjs --port <your port> --out docs/look/round-1 --tag round-1

# A quick look while you work: one tier, two views, no measurements (about 25 seconds)
node dev/look/capture.mjs --port <your port> --out test-results/look/<your tag> --tag <your tag> \
  --tiers high --views photo,chase --no-metrics

# The reference photograph beside our photo view (written under test-results/look/boards/ only)
node dev/look/board.mjs reference --round docs/look/round-1

# Round 0 beside round 1, one board per tier and view
node dev/look/board.mjs compare --a docs/look/round-0 --b docs/look/round-1
```

Then **open the PNGs and look at them**. The harness flags a black, white or flat frame, a wrong
size, a car that is out of frame and a wrong render scale. It cannot tell whether a picture is
good.

## Running it next to other agents

Several agents work in this folder at once. To stay out of each other's way:

- **Port:** pass the port assigned to you with `--port`. The script starts `vite preview` on
  `127.0.0.1:<port>` with `--strictPort`, so it fails at once if the port is taken, and it only
  goes on when the answer on that port is its own bundle. It stops the server and the browser
  when it ends, also on an error, Ctrl-C or `kill`; an interrupted run writes nothing. Port 4173
  is the owner's running game and is refused.
- **Tag:** `--tag` names your private bundle folder, `test-results/look/dist-<tag>/`. Use a tag
  nobody else uses (it defaults to the folder name of `--out`). The bundle is deleted at the end
  unless you pass `--keep-dist`.
- **Output:** scratch runs go under `test-results/look/<tag>/` (ignored by git). Only a round
  that is meant to be kept goes to `docs/look/round-N/`.
- **Vite's lock:** the script passes `--bypass-lock`, because Vite otherwise refuses a second
  build or preview of the same project.
- **The GPU is shared.** Frame rates are noisy when others render. Compare counters (draw calls
  and triangles per pass) and burst timings first, and look at the recorded load average.
- **A half-edited tree:** if another lane has the working tree in a state that does not run,
  `--source <dir>` builds from another copy of the source tree instead (see "The baseline").

If the script is killed with `kill -9`, its server and browser survive. Find the server with
`lsof -nP -iTCP:<your port> -sTCP:LISTEN` and stop that process id. Never stop a process you did
not start: other agents run Chrome with the same flags.

## `capture.mjs` arguments

| Argument | Default | Meaning |
|---|---|---|
| `--port <n>` | required | Port for `vite preview`. |
| `--out <dir>` | `test-results/look/<tag>` | Output folder for the PNGs, `metrics.json` and `summary.md`. |
| `--tag <name>` | folder name of `--out` | Names the run and its bundle folder `test-results/look/dist-<tag>/`. |
| `--tiers <list>` | `high,medium` | Quality tiers: `low`, `medium`, `high`, `ultra`, comma-separated, or `all`. |
| `--scene <name>` | `forest` | `forest` or `lake`: the scene to boot and its set of views. |
| `--views <list>` | `all` | Views (see below), comma-separated, `all` or `none`. |
| `--dev` | | Serve the working tree with the Vite dev server instead of building a bundle. |
| `--page <path>` | the game | A dev page to open instead of the game (needs `--dev`). |
| `--server <url>` | | Use a dev server that is already running; it is left running. |
| `--dpr <n>` | `1` | Device pixel ratio of the captures. `2` gives 3200x1800 PNGs. |
| `--backend <name>` | `webgpu` | `webgpu` or `webgl2` (adds `?renderer=webgl2`). WebGL2 files get a `-webgl2` suffix. |
| `--scale <n\|auto>` | `1` | Render scale of the captures. A number locks it; `auto` leaves the dynamic scale on. |
| `--settle <frames>` | `45` | Frames a still view renders before the screenshot (temporal anti-aliasing needs about 30). |
| `--metrics-viewport <v>` | `1440x900@2` | Viewport of the measurements: CSS pixels and device pixel ratio. |
| `--seconds <n>` | `10` | Length of the live autopilot sample. |
| `--burst-frames <n>` | `60` | Frames per burst benchmark. |
| `--no-metrics` | | Captures only. |
| `--no-auto` | | Skip the boot that records which tier the automatic choice picks. |
| `--no-build` | | Reuse the bundle already in `test-results/look/dist-<tag>/`. |
| `--keep-dist` | | Keep that bundle afterwards. |
| `--source <dir>` | this tree | Build from another copy of the source tree. |
| `--headed` | | Show the browser window. |

The exit code is 1 when a tier failed to boot or measure, or a view could not be captured (the
other views are still taken). Captures with a flagged problem are listed at the end and in
`summary.md` but do not fail the run.

## The views

Still views are taken with the simulation paused, after the image has settled. File names are
`<tier>-<view>.png`.

| View | Size (CSS px) | What it shows | How it is framed |
|---|---|---|---|
| `photo` | 900x1350 | The framing of the reference photograph. | A free camera at `PHOTO_VIEW` (`src/config/scene-autumn.ts`): standing off the right shoulder, looking along the road and up. The car is parked 32 m further on, near the right-hand edge. |
| `chase` | 1600x900 | The chase camera. | The game's chase camera, car at rest at road distance 425. |
| `chase-drive` | 1600x900 | The chase camera in motion. | The autopilot starts from rest at 281 m; the frame is taken after 8 s of simulated time, at about 68 km/h near 425 m. Not paused, not settled. |
| `cockpit` | 1600x900 | The cockpit camera. | Car at rest at 425 m. |
| `roadside` | 1600x900 | A tripod at the road edge as the car approaches. | The game's roadside director; the car waits 13 m before the first tripod after 438 m. |
| `up` | 1600x900 | The canopy against the sky. | Standing on the centre line at 425 m, 1.6 m up, looking 60° up toward the sun's azimuth, 70° field of view. |
| `surface` | 1600x900 | Asphalt, centre line, sheen. | 0.35 m above the road at 413 m, just left of the centre line, looking along the road; the car is parked 28 m ahead in the right-hand lane. |
| `verge` | 1600x900 | The forest edge at eye height. | On the right-hand paved edge at 431 m, 1.6 m up, looking 45° to the right of the road. |
| `aerial` | 1600x900 | The canopy and the road corridor from above. | 60 m above the road at 365 m, looking at the road at 515 m. |

The view definitions are the `VIEWS` table in `capture.mjs`. If you change one, say so in your
report and re-record the baseline you compare against: a board of two rounds only means
something when both used the same framing.

## The lake route (`--scene lake`)

The harness also drives the lake route (`src/route`, Phase 2b). `--scene lake` opens the game
with `?scene=lake` and takes the lake's own hero views instead of the forest's; the measurements
use the open east shore (live sample from 500 m, counters and bursts at 640 m).

```bash
# the integrated game, built as a test-mode bundle: all nine hero views and the measurements
node dev/look/capture.mjs --port <your port> --scene lake --out docs/look/lake-0 --tag lake-0

# a quick look while you work: no bundle, the Vite dev server, the route's own page
node dev/look/capture.mjs --port <your port> --scene lake --dev --page dev/route/index.html \
  --tiers high --views title,chase-lake --no-metrics --out test-results/look/<your tag>
```

| View | What it shows | How it is framed |
|---|---|---|
| `title` | A high three-quarter rear view of the car at the lakeside, as a title shot. | Free camera 6.4 m behind, 2.6 m left of and 2.5 m above the car, 150 m before the wood, looking down the road as it swings west along the bay. |
| `chase-lake` | The chase camera on the wet road, the lake on one side and the hill on the other. | Car at rest at 640 m on the east shore. |
| `chase-wood` | The chase camera in the wood, toward the low sun. | Car at rest 420 m into the Betulleto. |
| `viaduct` | The stone viaduct across the inlet. | Free camera 58 m out over the water, 95 m before the viaduct, below deck level; the car on the deck. |
| `hairpin` | The first hairpin of the climb from above its outside. | Free camera 30 m behind, 26 m right of and 17 m above the car in the turn. |
| `cockpit` | The cockpit camera on the east shore. | Car at rest at 330 m. |
| `roadside` | A tripod at the road edge as the car approaches. | The game's roadside director; the first tripod after 443 m. |
| `vista` | From the overlook, down the length of the lake. | The car stands on the lay-by 24 m out from the road's centre line; a free camera 7 m back toward the road, 1.7 m up, looks across it and down the water. |
| `aerial` | The whole lake from the air, toward the sunset. | Free camera 420 m above the east shore looking west-north-west. |

The spots are road distances taken from `LAKE_GENERATED` in `src/config/scene-lake.ts` (section
starts, the viaduct, the overlook), so the views stay on their landmarks when the road is laid
out again. The definitions are the `LAKE_VIEWS` table in `capture.mjs`.

Two more options came with the lake:

- `--dev` serves the working tree with the Vite dev server instead of building a bundle, and
  `--page <path>` opens a dev page such as `dev/route/index.html` instead of the game (it must
  carry `window.__strada` and `window.__stradaTest.look`, as that page does). The server is
  started with `dev/look/vite.dev.config.ts`: hot reload and the file watcher are off, because
  other agents edit the tree while a capture runs and a watched server reloads the page under
  it. A new server is started on every run, so changes are picked up then.
- `--server <url>` uses a dev server you already run and leaves it running. Start it with the
  same config, or the page may reload in the middle of a view.

`dev/route/shots.mjs` takes working shots of places the hero views do not show (the tunnel, the
deck of the viaduct, a hairpin from the driver's seat) and, with `--lap`, drives one lap on the
autopilot and reports whether the car stayed on the road.

## Output

In the `--out` folder:

- `<tier>-<view>.png`: the captures (WebGL2: `<tier>-<view>-webgl2.png`).
- `metrics.json` (WebGL2: `metrics-webgl2.json`): everything measured. A later run into the same
  folder merges into it: a tier or view that is measured again replaces its old entry, the rest
  stays, and `runs` lists the last 20 invocations.
- `summary.md` (WebGL2: `summary-webgl2.md`): the same numbers as tables. Generated; do not edit.

`metrics.json` in short:

| Path | Content |
|---|---|
| `tiers.<tier>.live` | 10 s of the autopilot: `fps`, `frameMs` and `gpuMs` (each with `p50`, `p95`, `mean`, `min`, `max`), `renderScale`, CPU ms per stage, `drawCalls` and `triangles` sampled four times a second, `loadAverage`. |
| `tiers.<tier>.counters` | One frame of a fixed view: `drawCalls`, `triangles`, `renderCalls`, `passes[]` (`label`, `kind`, `calls`, `drawCalls`, `triangles`, `width`, `height`) and `memory` (renderer.info.memory: counts and bytes of textures, geometries, programs). |
| `tiers.<tier>.burst` | `scale1` and `floor`: `msPerFrame`, `cpuMsPerFrame`, `buffer` (device pixels), plus `floorScale` and `loadAverage`. |
| `tiers.<tier>.boot` | `wallMs` (navigation to ready) and the game's own `stages` (renderer, world, car, compile, total). |
| `tiers.<tier>.world` | The world lane's statistics: trees, drawn per LOD, ground-cover counts. |
| `tiers.<tier>.views.<view>` | Per capture: `file`, `camera`, `cameraPose`, the car's place and where it lands on screen, `drawCalls`, `triangles`, `passes[]`, `image` (mean luma, luma by thirds, shares of dark and clipped pixels, saturation, mean RGB) and `problems[]`. |
| `auto` | The first-visit boot: the `tier` the warm-up benchmark picked, `worldTier`, then 5 s of fps, frame ms, GPU ms and render scale. |
| `runs[]` | When, tag, source tree, browser, machine, capture settings, load average at start and end, failures. |

## How the numbers are measured

Measurements use a 1440x900 CSS pixel viewport at device pixel ratio 2, the size the performance
targets are written for. High then renders 2880x1800 at render scale 1.0; medium caps the pixel
ratio at 1.5 and renders 2160x1350. Chrome runs in new headless mode with the launch flags of
`playwright.config.ts`; frames are vsync-paced, so frame times sit on 16.7, 33.3, 50 ms.

Each tier boots on its own page (`?tier=<tier>`), waits for 130 frames and for the streamed 2k
textures, then:

1. **Live.** The car is placed at 300 m and the autopilot engaged. Once it is above 45 km/h the
   game's own recorder (`window.__strada.sample(10)`) takes 10 s of frame times (requestAnimationFrame
   deltas), GPU ms (timestamp queries, smoothed by the render context) and the render scale, with
   the dynamic render scale on. This is what a player gets.
2. **Counters.** The car is put at rest at 425 m in the chase camera with the simulation paused.
   One frame is counted per render pass (see below). These do not depend on the load of the
   machine and are the first thing to compare between rounds.
3. **Burst.** In that same still view: the render scale is locked, 10 frames warm up, then 60
   frames are rendered back to back and the GPU is drained (`render.diagnostics.benchmark`). The
   result is ms per frame of pure throughput, at render scale 1.0 and at the tier's floor
   (`QUALITY_TIERS[tier].resolution.minScale`). The game loop holds meanwhile.

Then one more page boots with no tier and nothing stored, as a first visit does, with the
autopilot on: the tier the warm-up benchmark picks is recorded as `auto.tier`.

**Per-pass counters.** three r188 calls `renderer.info.beginRender()` and `finishRender()` around
every render call. The hooks wrap the two and attribute the draw calls and triangles counted in
between to that call alone (nested shadow renders are subtracted from the pass they run in).
Labels: `scene:<targets>` is a pass through the game camera (`scene:output+velocity` the normal
and velocity prepass, `scene:output` the lit scene pass), `shadow:cascadeN` a sun cascade,
`shadow:<light name>` any other shadow map (`shadow:ShaftShadowLight` is the sun-shaft map),
`post` all full-screen quads together. GPU time per pass is not available: the render context
times the whole frame with one timestamp query.

**Captures** use device pixel ratio 1 and a render scale locked at 1.0, so a capture shows the
look and not the load of the machine at that moment. `image.mean`, `image.thirds` and
`image.clipped` put the key of a picture in numbers; the boards print the same numbers for the
reference photograph.

**Load.** `loadAverage` is `os.loadavg()` (1, 5 and 15 minutes) when a measurement started. With
a load well above the number of performance cores, treat frame rates as lower bounds.

## `board.mjs`

```bash
node dev/look/board.mjs reference --round <dir> [--tiers high,medium] [--backend webgpu|webgl2] [--out <dir>]
node dev/look/board.mjs compare --a <dir> --b <dir> [--tiers <list>] [--views <list>]
                                [--layout row|column] [--reference] [--backend ...] [--out <dir>]
```

- `reference`: the reference photograph (`reference images/images.jpeg`) beside the round's
  `photo` capture, one board per tier:
  `test-results/look/boards/<round>-<tier>-photo-vs-reference.png`.
- `compare`: round A beside round B for every tier and view both folders have:
  `test-results/look/boards/<a>-vs-<b>/<tier>-<view>.png`. `--layout column` stacks the two,
  which reads better for the wide views on a narrow screen. `--reference` adds the photograph
  as a third picture on the photo board.
- Each caption carries the draw calls and triangles of the capture and the key of the picture
  (mean luma, luma of the top third, share of clipped pixels, saturation). The numbers of every
  board are also written to `boards.json` in the output folder.

**The reference photograph is somebody else's picture.** It is never shipped, never used as a
texture and never committed. A board that contains it is written under
`test-results/look/boards/` only (ignored by git); the script refuses any other `--out` for such
a board, and it reads the photograph into memory without copying it. Boards of two rounds
without the photograph may go anywhere.

## The test hooks: `window.__stradaTest.look`

`src/main.ts` creates the hooks behind its `DIAGNOSTICS_ENABLED` gate (`vite` dev server and
`vite build --mode e2e`), next to `window.__strada`. A production build contains neither:
`tests/e2e/production.spec.ts` builds one and checks. The implementation is `dev/look/hooks.ts`;
the wiring in `main.ts` is an import, one `createLookHooks({...})` call and a few lines in the
frame loop (hold during a burst, skip the physics while paused, use the free camera and its
focus when one is set).

| Hook | What it does |
|---|---|
| `info()` | Backend, tier and its render-scale bounds, road length and half width, sun azimuth and elevation, `PHOTO_VIEW`, canvas size, which optional parts the render context offers, and the current hook state. |
| `roadPoint(distance, lateral?)` | The road frame at a distance and lateral offset (positive = right): position, tangent, right, up, half width and the terrain height under the point. |
| `placeCar(distance, lateral?)` | Puts the car there (default: the centre of the right-hand lane), facing along the road, runs one second of physics with nobody at the controls so it sits on its suspension, then zeroes what motion is left. Returns where it ended up. |
| `setSimulationPaused(bool)` | Holds the physics while rendering, cameras and the world update go on. |
| `setFreeCamera(pose \| null)` | `pose` is `{ position, target }` or `{ position, yawDeg, pitchDeg }`, plus `fovDeg` (vertical, default 60), `near` and `focus`. It overrides the camera director until `null`. Headings: 0° looks along +Z, 90° along +X, like the sun azimuth. `focus` is where the shadow and shaft volumes centre (default: the camera). |
| `setCameraMode(mode)`, `setAutopilot(bool)` | The game's camera mode (`tpv`, `fpv`, `roadside`) and autopilot. `setAutopilot` returns whether the autopilot is engaged afterwards: it may refuse while the car is off its wheels. |
| `roadsideAnchors()` | The tripods of the roadside director. |
| `lockRenderScale(scale \| null)` | Pins the render scale, or hands it back to the controller. |
| `burst(frames, scale)` | The burst benchmark described above. |
| `frameStats()` | Resolves with the counters of the next frame rendered completely after the call: totals, `passes[]`, render scale, buffer size, memory. |
| `renderCamera()`, `project(point)`, `carOnScreen()` | The camera the renderer used for the last frame, and where a world point or the car landed in it (0..1 across and down). |
| `streamingDone()`, `worldStats()` | The 2k textures are in; the world lane's statistics. |

Everything optional in the render context is feature-detected (`info().capabilities`): without
`diagnostics.benchmark` a burst returns `null`, without three's `Info.beginRender` the frame
statistics carry totals only.

Three behaviours in `main.ts` are not test hooks and ship in every build:

- `render.resetHistory?.()` is called on every camera cut: a mode switch, a new roadside shot, a
  teleport of the car, and (in test builds) a free-camera change. The method is optional in the
  `RenderContext` contract; until the render lane implements it the call does nothing
  (`info().capabilities.resetHistory` tells).
- The bookkeeping after a car reset (`carTeleported`) is shared by the R key and `placeCar`.
- An autopilot request made at start-up (`?autopilot=1`, or the resume after a device loss) is
  repeated over the first frames of the drive until the autopilot accepts it. The car lane's
  autopilot refuses to engage before the wheels report contact, which they do not before the
  first physics step.

From the browser console of a dev build:

```js
const look = __stradaTest.look;
look.placeCar(425);
look.setSimulationPaused(true);
const p = look.roadPoint(425, 0);
look.setFreeCamera({ position: { x: p.position.x, y: p.position.y + 1.6, z: p.position.z }, yawDeg: 112, pitchDeg: 60, fovDeg: 70 });
await look.frameStats();
await look.burst(60, 1);
look.setFreeCamera(null);
look.setSimulationPaused(false);
```

## Tests

The e2e specs in `tests/e2e/` that belong to the harness:

- `look.spec.ts`: the hooks in the real game on WebGPU and on WebGL2 (car placement, pause, free
  camera, per-pass statistics adding up, burst, a history reset on every cut).
- `production.spec.ts`: a production build carries no `__strada`, no `__stradaTest` and none of
  the hook code; a test-mode build carries all of it.
- `look-logic.spec.ts`: the pure helpers in `lib.ts`, `png.ts` and `summary.ts`.

The last two need no browser and run once: they report as skipped in the `webgl2` project.

`playwright.config.ts` serves on port 5173 and reuses whatever answers there. To run the suite on
a port and a bundle of your own (same specs, projects and browser settings; the bundle goes to
`test-results/e2e-dist-<port>/` and the server stops with the run):

```bash
STRADA_E2E_PORT=<your port> npx playwright test -c tests/e2e/lane.config.ts
STRADA_E2E_PORT=<your port> npx playwright test -c tests/e2e/lane.config.ts look.spec.ts --project=webgpu
# against another copy of the source tree, when the working tree is half-edited by another lane:
STRADA_E2E_PORT=<your port> STRADA_E2E_SOURCE=test-results/look/baseline-src \
  npx playwright test -c tests/e2e/lane.config.ts
```

## The baseline: `docs/look/round-0/`

Recorded on 2026-12-22 before any lane of the look round changed the scene: the game as the owner
rejected it. `summary.md` there has the numbers.

Its bundle was built from a snapshot of the source tree taken at the start of the harness work,
`test-results/look/baseline-src/` (ignored by git; APFS clones, so it costs almost no disk), with
the current `src/main.ts` and `dev/look/` dropped in. That is what `--source` is for: other lanes
were already rewriting `src/car` when the final baseline was recorded. To record round 0 again
with a changed harness while the snapshot is still there:

```bash
cp src/main.ts test-results/look/baseline-src/src/main.ts
cp dev/look/hooks.ts dev/look/lib.ts test-results/look/baseline-src/dev/look/
node dev/look/capture.mjs --port <your port> --out docs/look/round-0 --tag round-0 \
  --source test-results/look/baseline-src
```

A snapshot for `--source` needs `index.html`, `vite.config.ts`, `src/`, `public/`, `dev/look/`
and a `node_modules` link to the project's.

## Known limits

- **Lateral car placement reaches past the car's contract.** `CarHandle.resetTo(distance)` only
  knows the right-hand lane, so `placeCar` finds the car's rigid body in the Rapier world (the
  dynamic body at the chassis origin) and moves it sideways. If the car lane adds a lateral
  argument, use that instead.
- **`chase-drive` is not pixel-stable.** It is photographed live after a fixed amount of
  simulated time, so the place is the same to within a few metres (425 to 429 m in the baseline
  runs; a change to the car's acceleration moves it), and wind and temporal anti-aliasing are
  wherever they are.
- **Wind keeps moving while the simulation is paused.** The pause holds the physics only; the
  render context advances its own clock.
- **Boot times depend on what came before.** The first page load of a run compiles with nothing
  cached in the GPU process; later loads usually profit (`boot.pageLoad` says which load it was).
  A busy machine moves them more than that: in the baseline, medium (second load) took longer
  than high (first load).
- **GPU ms needs a timer query.** Chrome on this machine offers one on both backends (checked
  with `--backend webgl2`); where there is none, `gpuMs` is `null` and the frame times stand alone.
- **Two captures of the same build are not identical.** Wind and temporal anti-aliasing leave a
  mean difference of about 1 to 2 levels out of 255 between two runs of a still view, with 2 to 4 %
  of the pixels more than 8 levels apart (measured on `medium-chase` and `medium-photo`). The
  image statistics of those two runs agreed to every digit a board shows.
