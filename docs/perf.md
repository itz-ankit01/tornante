# Performance: the integrated game (Apple M4, Chrome, WebGPU)

Frame-rate lane, round 2 (2026-12-22). The round-1 version of this file, which described the old
pipeline with a separate prepass, is superseded; its first-load and boot-time sections are kept at
the end, unmeasured since.

## How to measure

One command, `dev/render/perf.mjs`. It builds a test-mode bundle, serves it on its own port,
boots the lake scene in Chrome on a tier and prints what it measured; the JSON (every frame) goes
to `test-results/perf/<tag>/` and one line per tier to `test-results/perf/history.jsonl`.

```bash
export PATH="$PWD/tools/node/bin:$PATH"
node dev/render/perf.mjs --tiers low,medium,high --auto     # the stretch at 0.8 and dynamic, and the automatic choice
node dev/render/perf.mjs --tiers medium --pairs --only hide-car,hide-flora   # what parts cost (paired)
node dev/render/perf.mjs --tiers medium --ablate            # each part off in turn (unpaired, quick look)
node dev/render/perf.mjs --tiers low,medium,high --road     # pictures of the road: chase, from above, driving
node dev/render/perf.mjs --tiers medium --lap               # one whole lap, for the worst frames
node dev/render/perf.mjs --tiers medium,low --query mood=golden   # a mood (day is the default)
node dev/render/perf.mjs --tiers medium --camera fpv        # the cockpit view, mirrors included
node dev/render/perf.mjs --revalidate <run.json>            # judge a saved run by the current rules
```

What a tier run does: at 1440 x 900 CSS pixels and device pixel ratio 2 it waits until the 2k
textures have streamed in, parks the car at three still views (the open lakeside at 640 m, the
wood at 1250 m, the tunnel at 1950 m) and measures each with the probe and with bursts, then lets
the autopilot drive the three sections (6 to 8 s each, sampled from 50 km/h), first with the
render scale locked at 0.8 (the condition the targets are written for), then with the dynamic
scale. It prints frame-time percentiles, late frames, GPU time per render pass (timestamp
queries), draw calls and triangles per pass, and the scale the controller settled at.

- **Burst**: frames rendered back to back with the game loop held, timed until the GPU is done.
  This is the GPU's throughput at full clock; it is what the automatic choice measures.
- **Live GPU time**: from timestamp queries in the normal 60 Hz loop. On this machine it is NOT
  the cost of a frame (next section).
- **Paired ablation** (`--pairs`): at each still view the base and the variant alternate five
  times (a hidden part, an effect off), each a 24-frame burst; the median of the paired
  differences is the part's cost. Drift and other programs fall on both sides of each pair.

### When a run counts

The tool marks a run INVALID, and its numbers are not reported, when any of these holds:

- the 1-minute load average was above 6 before our browser started, or above 11 after a tier (our
  own WebGPU page adds about 5 while it runs);
- the GPU was more than 12 % busy with no browser of ours open (macOS IORegistry "Device
  Utilization", sampled before launch and after closing): another program was drawing;
- the same still view did not cost the same: two bursts of it, or its burst at the start and at the
  end of the run, differ by more than 15 % **and** more than 1.5 ms. (Its live GPU time in four
  windows is printed for information: on a light frame the clock wanders with nothing else running.)

Not caught: a macOS background job (Spotlight, Photos' media analysis) that starts during a run.
The 23:24 run below was slowed by one while every rule passed; its CPU-only burst was twice that of
the runs around it.

## The machine, and what it does to measurements

- **MacBook Air M4 (Mac16,12), 8-core GPU, 16 GB, fanless.** Long GPU loads heat it and it slows
  down: the same still view can cost 10 to 30 % more at the end of a run than at the start.
- **Low Power Mode was on until 23:39** (`pmset -g`: lowpowermode 1, on battery, later on AC); the
  owner switched it off then. It caps the CPU and GPU clocks: the same Medium still view cost 14 to
  20 ms per frame in a burst with it on and 5 to 6 ms with it off. The tables say which was which.
- **The GPU clocks itself down when a frame has slack.** Low at render scale 0.8: 5 ms per frame
  in a burst, 13 to 14 ms of GPU time per frame in the 60 Hz loop. Medium: 14.5 ms in a burst,
  16 to 20 ms in the loop. A GPU timestamp in the live loop therefore overstates the cost, the
  more so the lighter the frame. The render-scale controller used to read it as load and only
  ever stepped down (Low sat at 0.65, Medium and High at the 0.6 floor). See "Changes".
- **The machine is shared** with the other lanes' builds, unit tests and Playwright browsers. Two
  browsers rendering at once make each other's frames 1.5 to 2 times as long. Valid windows were
  short and rare this round.

## Where the time goes

Only runs the tool marked valid are quoted. Decisions also drew on paired ablations (`--pairs`) and
a second hide ablation that it marked invalid (load from other lanes); their numbers are not quoted.

**Hiding one group at a time** (`test-results/perf/r2abl`, 21:32 to 21:37, valid, Low Power Mode on;
unpaired bursts at scale 0.8, differences against a base of 16.2 / 18.8 / 14.3 ms on Medium and
41.0 / 44.8 / 27.7 ms on High at the lakeside / wood / tunnel views; repeat noise is 2 to 4 ms):

| Hidden | Medium | High |
|---|---|---|
| all flora | −2.3 / −5.2 / −2.0 ms | −11.5 / −19.1 / −5.2 ms |
| the player's car | −0.6 / −1.6 / −2.5 ms | −5.4 / −8.4 / −8.2 ms |
| terrain | −0.8 / −1.4 / −1.8 ms | −7.9 / −2.6 / −3.4 ms |
| far tree cards | −0.4 / −1.9 / −4.2 ms | −7.9 / −3.2 / −2.6 ms |
| roadside kit | −0.1 / −1.3 / −0.4 ms | −3.0 / −1.5 / +1.6 ms |
| water, road | within the noise | within the noise |

**GPU time per pass** at the lakeside still view (live 60 Hz loop: the GPU's clock settles to fill
the frame, so these overstate each pass; their shares are what matters):

| Pass | High, baseline, Low Power Mode (r2base, valid) | Medium, final tree, full power (r2full, valid) |
|---|---|---|
| scene (colour, surface, velocity) | 19.3 ms | 11.2 ms |
| screen-space reflections | 4.6 ms | (off on Medium) |
| ambient occlusion | 3.8 ms | (off on Medium) |
| temporal anti-aliasing | 2.5 ms | 1.6 ms |
| combine (occlusion, reflections, shafts) | 2.3 ms | 0.9 ms |
| sun shadow, near cascade (every frame) | 1.1 ms | 0.7 ms |
| shafts (raymarch, blur) | 1.5 ms | 0.5 ms |
| grade and output, glow | 1.2 ms | 1.1 ms |
| **whole frame, burst at full clock** | **34.0 ms** | **5.3 ms** |

## Changes

| Change | Files | What it does | Look cost |
|---|---|---|---|
| Medium without ambient occlusion and screen-space reflections | config/quality.ts | the two costliest effects off on Medium | no contact darkening in creases on Medium |
| Dry road (the owner's decision, 23:45: wetness 0 in every mood, src/config/scene-lake.ts, lead) | route/materials/road-material.ts | no water, no damp darkening; a dry road is not traced by the reflections (its roughness is above every tier's limit), the wheel tracks and tar repairs only a little smoother than the rest | the wet look is gone, as asked |
| Standing water only where it is mirrored (wet weather only) | road-material.ts, render/surface-hints.ts, render/pipeline.ts | `RENDER_HINTS.screenReflections`, set by the pipeline: with wetness above 0, Low and Medium draw an evenly damp road, High and Ultra fewer, softer puddles traced over the whole wet road (`markWetSurface`) | applies only if wet weather comes back |
| Reflections read from mip level 1 at least | render/ssr.ts | averages the per-frame ray jitter | mirror reflections a touch softer |
| Sun shadow filter: 4 fixed taps | render/lighting.ts | three's PCF rotates 5 taps by a per-pixel noise that never changes, a dither that crawls over the road in motion; 4 hardware-filtered taps in a fixed square have no noise and one tap less | none seen (smooth penumbrae) |
| High: cheaper shafts | config/quality.ts | godrays at 0.25 resolution, 18 steps, 512 map, no edge search (were 0.35, 24, 1024, 4) | none seen at the still views |
| High keeps its ambient occlusion and reflections | config/quality.ts | cheaper versions (0.4 resolution) were tried and reverted: they speckled the cabin through the glass and blotched the car's clear coat in motion (test-results/perf/speck-*) | none |
| Flora budgets | flora/tiers.ts | Medium: middle level 50 m, impostors 700 m, ground cover 32 m at 0.55, shadow stand-ins 38 m (were 55, 800, 36 at 0.65, 45). High: middle level 64 m, impostors 1100 m, stand-ins 52 m (were 75, 1300, 65) | impostors begin a little nearer; slightly sparser ground cover on Medium |
| Roadside kit budget, Medium | dressing/tiers.ts | fine meshes to 60 m, clutter to 72 m at 0.5 (were 70, 90, 0.6) | clutter thins out a little sooner |
| Render-scale controller | config/quality.ts | steps down on late frames, or on a GPU time far over budget while frames slip (not on a GPU time that a slowed clock stretched, nor on one the delivered frames contradict); climbs when frames are on time and the GPU time is under 97 % of the budget; remembers a scale it had to leave after climbing to it (20 s, then 40 s, ...); 6 s of grace for hitches after a reset | the scale no longer sinks for nothing, so the picture stays sharper |
| GPU timing one frame in eight | render/context.ts | three timestamps every render pass of a timed frame; the game no longer times every frame | none |
| Automatic choice | app/boot.ts, render/context.ts, config/quality.ts | first visit builds the world at Medium and benchmarks Medium (was: a High world under whatever render tier won); 16 warm-up frames, best of 5 bursts of 12; relative costs re-measured at full power (Low 0.15, Medium 0.33 of High); High is chosen only where it is predicted to hold 60 fps | none |

### Before and after, per tier

Render scale 0.8 locked unless it says dynamic; frames per second over the lakeside, wood and tunnel
stretch (6 s each from 50 km/h), with the slowest section and the share of late frames (over 25 ms)
in brackets. Only runs the tool marked valid; the time is when the tier ran.

| Tier | Baseline tree, Low Power Mode on | Final tree, Low Power Mode on | Final tree, full power (dry road) |
|---|---|---|---|
| Low, WebGPU | no valid run | 59.9 fps (59.8; 0.1 %), 23:31 | **60.0 fps (60.0; 0.0 %)**, 00:14 |
| Low, dynamic scale | no valid run | 59.1 fps at scale 0.83 (0.75 to 0.95) | **60.0 fps at scale 1.0** |
| Low, WebGL2 fallback | not measured | not measured | **60.0 fps (60.0; 0.0 %)**, 23:53 (wet road then; Low draws no water either way) |
| Medium | no valid run of mine | 27.8 fps (25.0; 88 %), 23:25: valid by the rules, but Spotlight and Photos' media analysis were running (its CPU-only burst was twice the others') | **60.0 fps (60.0; 0.0 %)**, 00:12 |
| Medium, dynamic scale | no valid run of mine | 35.4 fps at 0.6, same run | **60.0 fps at scale 0.97 (0.95 to 1.0)** |
| High | 22.5 fps (19.1; 87 %), 21:28 | no valid run | **no valid run**: three runs (23:47, 23:55, 00:16), each with the GPU otherwise idle, drifted 17 to 35 % in one to three minutes (bursts 14.0 to 17.7 ms per frame at the start, 16.4 to 23.3 at the end): the fanless machine heating under High |
| High, dynamic scale | 29.8 fps at 0.6 | no valid run | no valid run |
| Automatic choice | Low (bursts at High 40 to 50 ms), 21:31 | Medium (bursts at Medium 15 to 20 ms), 23:33 | **Medium** (bursts at Medium 7.3 to 7.7 ms), 00:17; its first 12 s of driving at 60 fps, the scale still climbing back from the start-up hitches (0.7) |

Cost of the same still views on the final dry tree at full power, burst at 0.8 (lakeside / wood /
tunnel): Low 2.7 / 2.8 / 2.0 ms at 1152 x 720 (260 / 281 / 250 draws); Medium 5.7 / 6.6 / 4.7 ms at
1728 x 1080 (354 / 372 / 308 draws, 1.0 to 1.2 M triangles). The same Medium views cost 15.5 /
17.9 / 11.0 ms on the baseline tree with Low Power Mode on (not a valid run: its bursts disagreed).

## Targets

- **Medium, a steady 60 fps at render scale 0.8 or more: met at full power** (dry road: 60.0 fps, 0.0 %
  late frames at 0.8; the dynamic scale holds 0.95 to 1.0; valid). **Not met with Low Power Mode on.**
- **High, 45 fps or more at 0.8: no valid run shows it.** All three full-power runs were invalidated
  by the machine heating within minutes. The automatic choice therefore asks High for 60 fps.
- **Low, 60 fps on WebGPU and on the WebGL2 fallback: met at full power** (valid), on WebGPU also with
  Low Power Mode on.
- **Automatic choice: lands on Medium at full power** (valid), on Medium or Low with Low Power Mode on;
  it benchmarks after 16 warm-up frames, best of 5 bursts, on a Medium world it then keeps.
- **The road: dry, clean on every tier** (owner's decision 23:45). No water, no sheen patches, no
  smudges; the dry road is not traced by the reflections. Captures: `test-results/perf/r2dryroad`
  (Low, Medium, High; chase, from above, driving) and `r2roadfinal` (High before the dry-road fix:
  the dark blobs and red sheen that tracing the dry road caused).

## Round 3 (render lane, 2026-12-23)

### Changes

| Change | Files | What it does | Cost |
|---|---|---|---|
| Render-scale controller climbs on frames that stay on time | config/quality.ts | besides climbing on GPU headroom, it probes one step up after 3 s of on-time frames while the GPU timer reads near the budget (an Apple GPU clocked down to fill the frame); never probes a scale it stepped down from in the last 25 s, twice as long after each failed probe there. Lead's check (00:20): Medium sat at 0.6 for a whole minute at 60 fps, because the clocked-down GPU read 16+ ms and the old rule needed under 16.2 ms for 1.5 s straight | a genuinely near-budget load costs one probe (a few late frames, undone within 0.3 s) after 3 s, then one after 25 s, 50 s, ... (unit test: at most 4 in two minutes) |
| Mirrors show the road behind | render/rear-view.ts, config/quality.ts (`mirrors`), car/model.ts (material "mirror") | only while the camera is in the cabin: a 320x128 (Medium) / 400x160 (High) / 480x192 (Ultra) render behind the car, every 2nd frame below Ultra; Low has none (the mirrors reflect the environment). The player's car is hidden and every shadow map frozen while it renders (three would otherwise render the near cascade again for the second camera); its pipelines compile in the background the first time | one extra scene render of what lies behind the car, at about 2 % of Medium's pixels: its CPU cost (draw submission) matters more than its GPU cost. Not yet measured alone: see below |
| Exposure opens in the cabin; cabin light | render/context.ts, render/grade.ts, car/model.ts | +0.6 stop (golden +0.3) while the camera is in the cabin; more sky and an even bounce fill on cabin surfaces, near-black trim lifted to albedo 0.04 | none (uniforms) |

### Measurements this round: none valid

Every frame-rate run this round was invalid by the tool's rules, and none is quoted as a result:
Low Power Mode was on with the Mac on battery (`pmset`: lowpowermode 1), and other lanes' Chrome,
Vite and Vitest processes ran at the same time (load average 4.5 to 168). Seen in those runs, for
the record and not as results:

- The same Medium still view (lakeside, 0.8) cost 15 to 17 ms per frame in a burst, against 5.7 ms
  in the valid full-power run of 2026-12-22 23:41: the power state alone triples it.
- Under that load the frame is CPU-bound: main-thread time 15 to 26 ms per frame (median), of which
  physics 8 to 10 ms and render submission 7 to 9 ms. No render scale can hold 60 fps then.
- With frames on time the new controller moved: Low, day, dynamic lap, 59.9 to 60 fps with the scale
  between 0.65 and 0.8 (it stepped back up from the start-up hitches within the lap).

- The rear view's own counters (cockpit, Medium, day; counters, not timings): 74 to 86 draws and
  0.23 to 0.29 M triangles per render at 320 x 128, rendered on every second frame (share 0.5 in
  the pass table), so about 40 draws and 0.13 M triangles per frame on average. The cockpit view's
  scene pass itself is 245 to 257 draws (the cabin), the whole frame 405 to 450.
- In that run (01:45, load 34, another program at 77 to 82 % GPU) one frame took 2983 ms while its
  JavaScript took 43 ms (render submission 14 ms): a stall outside our code, not attributed. A few
  frames spent 90 to 100 ms in render submission (first-time pipeline builds, by the look of it);
  under that load it could not be told which pass they belonged to. To check alone: whether objects
  that first appear behind the car after the cockpit was entered (traffic) cost a synchronous
  pipeline build for the rear view's target.

What still has to be measured, alone on the machine at full power: Medium and Low per mood (day,
golden, dusk) with `--query mood=<mood>`, and Medium in the cockpit with the mirrors
(`--camera fpv`, new; the rear view shows as its own pass, `other:RearViewCamera`).

## Round 4 (moods lane, 2026-12-23): five moods, rain and night

### Changes

| Change | Files | What it does | Cost (Medium, still views at 0.8) |
|---|---|---|---|
| Rain: falling streaks | render/rain.ts, render/pipeline.ts, config/quality.ts (`rain`) | one instanced draw of camera-facing streaks in a box that travels with the camera (Low 7000, Medium 14 000, High 20 000, Ultra 24 000), drawn by a pass of its own after the temporal anti-aliasing and depth-tested by hand; lit by the sky and the dipped beams; none inside the car's box; not drawn in a tunnel | +0.9 to 1.0 ms per frame against dusk at all three views (two runs minutes apart); the pass itself 0.3 to 0.8 ms of live GPU time, 4 draws, 0.06 M triangles |
| Rain: drops on the windscreen | render/rain.ts `windscreenDrops`, render/pipeline.ts | in the cockpit view only (one uniform test elsewhere): two layers of drops in screen space refract the anti-aliased frame where the scene lies beyond the glass | the cockpit run holds 60 fps at 0.8 |
| Rain: spray behind the rear wheels | render/rain.ts | 240 soft puffs in the rain pass, building up from 18 km/h | in the pass above |
| Night: the sky's light at 0.0255, the beams ×5 | sky library (`suggestedEnvironment`), config/scene-lake.ts (`beams`), render/context.ts | no new pass | none measured |

### Measurements (valid)

All runs: `node dev/render/perf.mjs --tiers medium --query mood=<mood>` (bundle of the tree at 05:26),
1440 x 900 @ 2, WebGPU, AC power, Low Power Mode off, the other lanes holding their browsers and
tests (05:26 to 05:46); every run VALID by the tool's rules. Frames per second over the stretch,
slowest section and late frames in brackets; the dynamic scale's settled value and lowest.

| Mood | Locked at 0.8 | Dynamic scale | Still-view burst at 0.8, lakeside / wood / tunnel | Draws / triangles, lakeside still |
|---|---|---|---|---|
| dusk (default) | 60 (59.9; 0.1 %) | 60 at 0.9 (0.85) | 7.9 / 8.9 / 5.9 ms | 410 / 2.11 M |
| day | 60 (59.9; 0.1 %) | 60 at 0.95 (0.9) | 7.9 / 8.9 / 5.9 ms | 429 / 2.22 M |
| golden | 60 (60; 0.0 %) | 60 at 0.83 (0.75) | 9.0 / 11.0 / 5.9 ms | 413 / 2.18 M |
| rain | 60 (60; 0.0 %) | 60 at 0.95 (0.9) | 8.8 / 9.9 / 6.8 ms | 430 / 2.29 M |
| night | 60 (59.9; 0.1 %) | 60 at 0.93 (0.9) | 8.0 / 9.5 / 5.8 ms | 441 / 2.21 M |
| rain, cockpit (drops + mirrors) | 59.9 (59.9; 0.1 %) | 60 at 0.95 (0.9) | 6.9 / 7.8 / 6.5 ms | 615 / 3.71 M |

The slowest sections' 59.9 are single 33 ms frames (≤ 0.2 % late). A first cockpit run (05:34) had
two stalls of about 500 ms at the moments a typecheck and a test run of mine started on the same
machine; it was run again and the second run is the one in the table. Golden's wood view costs the
most (11.0 ms) and its dynamic scale settled lowest (0.83); why was not looked into this round.
Not measured: Low, High and the WebGL2 fallback per mood.

## What to cut next

1. **The player's car** (src/car/model.ts, public/assets/car/m4): 108 meshes, 249k triangles, about
   158 draw calls a frame, and 5 to 8 ms of High's frame (its shading, not its shadow). Merge meshes
   by material and add a level of detail for the views from outside. The largest single item left.
2. **High's middle-level trees and impostor cards** (flora): the two flora parts that cost; a cheaper
   impostor shader or a depth-only pass for the alpha-tested cards.
3. **Temporal upscaling** (three r188 `TAAUNode`): render the scene pass at the dynamic scale and
   reconstruct at the tier's output size, so 0.6 to 0.7 still looks sharp. Needs the combine pass and
   the reduced-resolution effects sized to the input. Not started.
4. **CPU-bound frames**: late frames from CPU work (High at 400 draws) still lower the render scale,
   which cannot help; telling them apart needs the frame's CPU time in the controller.

---

## Round 1, kept for reference (not re-measured)

### First load (review decision R3: ≤ 25 MB before driving)

| Part | Bytes on the wire |
|---|---|
| index.html, CSS, asset manifest | 2.5 kB gzip |
| JS bundle: three, game code and Rapier's WASM inlined as base64 (`rapier3d-compat`) | 5,614,781 raw → **2,031,571 gzip** (1,516,435 brotli) |
| First-load assets: 1k textures, 1k HDRI, 512 px prop glTFs and the car glb, per `public/assets/manifest.json` | **13,042,898** (already compressed formats) |
| **Total** | **15,076,952 bytes (15.1 MB) with gzip**, or 18,670,307 bytes uncompressed |

### Boot time (high tier, warm Metal shader cache)

| Stage | WebGPU | WebGL2 (cold) |
|---|---|---|
| Renderer and Rapier | 0.3–0.6 s | 2.4 s |
| Assets and world build | 2.5–3.4 s | 4.3 s |
| Car, cameras, input | < 0.03 s | < 0.03 s |
| Precompile (all materials and passes) | 3.7–5.3 s warm, 16–20 s cold | 58 s |
| **Total** | **6.5–8 s** warm | **64 s** |

## Round 5, 2026-12-23: headland crags and trees, denser far meadows, finer birch leaves

Medium, WebGPU, 1440 x 900 at pixel ratio 2, battery power, both runs valid (`test-results/perf/r5-dusk`, `r5-day`).

| Mood | Locked 0.8 | Slowest section | Dynamic | Scale (lowest) | GPU p50 |
|---|---|---|---|---|---|
| Evening | 60 fps | 60 fps | 60 fps | 0.9 (0.85) | 16.22 ms |
| Day | 60 fps | 59.9 fps | 60 fps | 0.9 (0.85) | 16.22 ms |

Golden hour, rain and night were not measured in this round.
