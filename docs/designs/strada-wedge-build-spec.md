# Strada wedge: build spec

This is the plan of record for building v1. It combines the approved decision memo (`docs/memos/strada-playable-wedge.md`), the engineering review decisions (R1–R5, plus auto-decisions taken on the owner's "don't ask, just build" instruction), and verified research on three.js r188, Safari WebGPU, Rapier, trees and CC0 assets.

**Owner's bar:** the best possible quality. The scene must look like `reference images/images.jpeg`: a road through an autumn beech forest with dark asphalt, a double yellow centre line, gentle S-curves, leaf litter on the shoulders, and sun shafts through a yellow-green canopy. It must be smooth. The car is derived from the reference hypercar in `reference images/images (2).jpeg`, but modified so it is legally distinct (see Car).

## Toolchain (everything inside strada/)
- **Node:** 24.24.0 at `tools/node/bin` (prepend it to PATH). npm's cache is pinned to `tools/cache/npm`.
- **No new packages in build lanes.** Lanes must NOT run `npm install`. If a lane needs a package, it says so in its report.
- **Blender:** 5.3.1 at `tools/blender/Blender.app/Contents/MacOS/Blender`. Run it headless with `-b -P script.py`.
- **Commands:** `npm run typecheck`, `npm test` (Vitest, `tests/unit/**/*.test.ts`), `npm run build`, `npm run dev` (http://localhost:5173).
- **Browsers:** Google Chrome is at `/Applications/Google Chrome.app` (use Playwright `channel: 'chrome'`), and Safari 27.2 is installed. Playwright browsers go under `tools/state/ms-playwright` (PLAYWRIGHT_BROWSERS_PATH).

## Versions (exact pins)
| Package | Version |
|---|---|
| three | 0.188.0 (fallback 0.187.0) |
| @dimforge/rapier3d-compat | 0.21.0 |
| @types/three | 0.187.0 |
| typescript | 7.1.2 |
| vite | 8.4.5 |
| vitest | 5.1.2 |
| @playwright/test | 1.66.1 |

`@casmo/tree.js` 1.1.0 is installed with `--no-save` for evaluation only.

## Conventions
- **Shared contracts** live in `src/app/types.ts`. Never redeclare them, and never edit that file from a lane: put a local type in your module and note it in your report.
- **Imports:** each domain folder exposes `index.ts`. Import other domains only through their `index.ts`.
- **Frames and units:** SI units, Y-up. The car's local frame is +X forward, +Y up, +Z right. Positive steering turns left, which is Rapier's default.
- **Physics timing:** fixed step `PHYSICS_DT = 1/120` s with an accumulator, at most `MAX_SUBSTEPS = 4` per frame, and the frame dt clamped to `MAX_FRAME_DT = 0.1` s. Interpolate visuals.
- **Imports from three:** `three/webgpu`, `three/tsl` and `three/addons/...`. Vite aliases `three` to `three.webgpu.js`.
- **Materials:** node materials and TSL only. No `ShaderMaterial`, `RawShaderMaterial` or `onBeforeCompile` (WebGPURenderer can't run them).
- **No indexed (palette) PNGs**, because of Safari WebKit bug 326048. Convert them to RGBA.

## Decisions in force
| ID | Decision |
|---|---|
| R1′ | three 0.188.0, reopened from 0.187.0 because r188 fixes the Safari buffer-creation stalls and compileAsync, and adds depth-only shadow maps, device-loss reporting, `LOD.transition` and `GPUTimer`. Keep 0.187.0 as a smoke-test fallback. |
| R2 | WebGPU when available, otherwise WebGL2 automatically (`WebGPURenderer` does this). `?renderer=webgl2` forces `forceWebGL: true`. The HUD shows the backend. Both backends are tested. |
| R3 | First load ≤ 25 MB compressed before driving: 1k textures and a 1k HDRI. 2k variants stream in after the first drive. Loading screen with progress and retry. |
| R4 | GPU device or context loss shows "Graphics were reset — click to continue". On click, save `{distance, camera}` to sessionStorage, reload, and resume there. |
| R5 | Steering beyond a small dead zone, or any braking, disengages autopilot. Throttle alone does not. The HUD flashes "Autopilot off" and P re-engages. |
| AA | `antialias: false` plus TRAA. Safari 27.2 has an MSAA device-loss regression. FXAA or SMAA on the low tier. |
| Outside reviews | gstack second-model (Codex) reviews are disabled, so code stays local. |

## Rendering (lane: render)
- **Renderer:** `new WebGPURenderer({ antialias: false, powerPreference: 'high-performance', forceWebGL })`, then `await renderer.init()`.
  - Report `renderer.backend.isWebGPUBackend`, `backend.compatibilityMode` and whether `renderer.hasFeature('timestamp-query')`.
  - Request no limits beyond the shared Chrome/Safari floor.
  - No render bundles and no indirect draws.
- **Pipeline:** `new RenderPipeline(renderer)` (PostProcessing is a deprecated alias), with `outputColorTransform = false`:
  1. Prepass `mrt({ normal, velocity })`.
  2. `ao()` (GTAO) at half resolution through `builtinAOContext`.
  3. Scene pass.
  4. `traa()`.
  5. `bloom()`.
  6. `renderOutput()` with AgX tone mapping.

  On the low tier, drop GTAO and TRAA and use FXAA or SMAA after renderOutput. Never run bloom before TRAA.
- **Sun:** a DirectionalLight with `shadow.shadowNode = new CSMShadowNode(...)`.
  - Cascades and map size per tier: 3–4 cascades, maxFar a few hundred metres, depth-only shadow maps.
  - Physically plausible intensities with exposure. Sun direction comes from SceneData: low and backlit, as in the photo.
- **Sky and environment:** SkyMesh (or the r188 `sky()` node) plus PMREM for `scene.environment`.
  - Use the HDRI only for image-based lighting, with its sun clamped or the environment intensity reduced so the sun isn't counted twice.
  - Use the sky, not the HDRI, as the visible background.
- **Fog:** `scene.fogNode = fog(color, exponentialHeightFogFactor(...))` mixed with range fog, for warm haze.
- **Sun shafts:** the main technical risk; prototype them first.
  - Primary: `godrays()` driven by a dedicated, low-resolution, non-CSM DirectionalLight. Its shadow camera follows the car and only nearby canopy casts into it. Add `bilateralBlur` and `depthAwareBlend`.
  - Fallback: a screen-space radial-blur sun mask.
  - Must look like the photo: shafts through the canopy toward the camera. Cheaper or off on the low tier and WebGL2 if needed.
- **Quality tiers** (`config/quality.ts`): low, medium, high and ultra.
  - Pick the tier automatically from a warm-up frame-time benchmark, never from `adapter.info`.
  - Dynamic render scale with hysteresis targets 60 fps, with a floor of 30.
  - Q cycles tiers. The tier is persisted in localStorage (wrap in try/catch).
  - Changing tier recompiles behind a short fade.
- **Frame timing:** derive fps and frame ms from rAF deltas. Show GPU ms only when the timestamp-query feature is available (`GPUTimer` in r188); otherwise show "n/a".
- **Precompile:** run `compileAsync` on every material and variant behind the loading screen.
- **Device loss:** `onDeviceLost` fires for WebGPU `device.lost` and WebGL `webglcontextlost`.
- **HUD** (`src/ui`): minimal and tasteful.
  - Shows speed in km/h, the camera, autopilot state, fps / frame ms / GPU ms, the backend and the tier. H toggles it.
  - Includes the loading screen (progress and retry), the device-lost overlay, a first-run controls hint, and flash messages.

## World (lane: world)
- **RoadPath** (`world/road.ts`) is the sole owner of road geometry.
  - Build it from SceneData control points as a centripetal Catmull–Rom curve, then an arc-length table.
  - Provide `sample(distance)`, `closest(point, hint)` (windowed search) and signed curvature.
  - Road: about 2 km, gentle S-curves, mild elevation, closed loop preferred.
- **Road mesh:** two lanes of about 3.2 m on the `clean_asphalt` PBR texture.
  - The double yellow centre line is drawn procedurally in TSL: slightly worn, with a little colour variation.
  - Dark asphalt, a subtle crown, worn edges blending into leaf-litter shoulders.
  - Fixed trimesh collider.
- **Terrain:** a heightfield around the road with the road carved in.
  - Shoulders and banks blend leaf litter (dry_decay_leaves, leaves_forest_ground, ScatteredLeaves008) with leafy_grass, using a mask, macro variation and stochastic or rotated sampling to hide tiling.
  - Collider.
- **Forest:** tall, slender beech trunks with smooth grey-green mossy bark, and a high yellow-green canopy that lets light through.
  - Evaluate `@casmo/tree.js` 1.1.0 quickly: its realistic style, Fagus sylvatica (beech) and autumn season uniform. Adopt it only if it renders correctly on WebGPU and WebGL2 and holds the frame budget.
  - Otherwise use an in-house procedural beech generator: seeded variants, bark node material, alpha-tested leaf-card material from the LeafSet atlas recoloured yellow-green to copper, and alpha-preserving mips.
  - Draw trees as chunked InstancedMesh (spatial chunks so frustum culling works).
  - Use `LOD.transition` with `lodDither`, and custom instanced impostor cards for far trees so both backends work.
  - TSL wind: a main bend scaled by height² plus flutter scaled by uv.y, with phase taken from instance position and `time`.
  - Keep a clear corridor along the road, with denser trees lining it so the canopy closes overhead like the photo.
- **Ground cover:** instanced leaf-litter cards and ferns near the road. Poly Haven props: fern_02, dead_tree_trunk_02, tree_stump_01, dry_branches_medium_01, grass_medium_01, wiring their alpha and AO maps by hand.
- **Props:** a curve-warning sign and white posts, as in the photo.
- **Assets** (`public/assets/`, `scripts/assets/`): download each CC0 asset once and self-host it.
  - 1k variants are the first-load set, 2k variants are streamed.
  - Record every asset's id, URL, md5 and licence in `public/assets/LICENSES.md`.
  - Asset manifest: `public/assets/manifest.json` with both sizes and byte counts. Implement `AssetLoader` (`world/assets.ts`), and check that the first-load total is ≤ 25 MB including JS and WASM estimates.
  - The asset IDs and URLs come from the research results. Poly Haven API: `https://api.polyhaven.com/files/<id>`; ambientCG: `https://ambientcg.com/get?file=<id>_1K-JPG.zip`. Use a generic User-Agent.
- **SceneData** (`config/scene-autumn.ts`): sun azimuth and elevation, fog, grade, palette and so on, tuned to images.jpeg.

## Car (lane: car)
- **Model** (Blender, scripted with bpy): an original hypercar derived from the reference car's spirit and proportions.
  - Low and wide, with a teardrop bubble canopy, open front wheel pods with separate fenders, deep racing-green clear-coat paint, gold or bronze multi-spoke centre-lock wheels, thin gold accent lines, exposed carbon lower body, splitter and diffuser, and slim LED light strips.
  - It must be distinct from any real car: its own headlight signature, side intakes, rear wing and diffuser shape, and tail-light graphic. No badges, logos, text or real-brand grille shapes.
  - Approximate size: 4.7 m long, 2.0 m wide, 1.07 m high, 2.75 m wheelbase, 1.7 m track, wheel radius about 0.36 m.
  - Export `public/assets/car/strada-car.glb` (≤ 6 MB) with named nodes: `body`, `canopy_glass`, `wheel_FL`, `wheel_FR`, `wheel_RL`, `wheel_RR` (pivots at the wheel centres), `cockpit` (seat, steering wheel, dash) and `cockpit_camera` (the driver's eye).
  - Render previews (3/4 front, side, 3/4 rear) to `docs/car/` and iterate until they look premium.
- **Materials in three:**
  - Paint: MeshPhysicalNodeMaterial with clearcoat 1, a low clearcoat roughness and a metallic flake normal.
  - Glass: dark tinted, with transmission or low opacity plus reflections.
  - Wheels: gold metal. Carbon: anisotropic or a weave normal. Lights: emissive strips.
- **Vehicle** (`car/vehicle.ts`), following the verified Rapier notes:
  - Chassis: a dynamic body with a box or convex collider and a lowered centre of mass.
  - Controller: `world.createVehicleController(chassis)`, with four wheels via `addWheel(conn, {0,-1,0}, {0,0,1}, rest, radius)`.
  - Retune every wheel:
    - stiffness ≈ (π · f)² with f ≈ 1.6–2.0 Hz;
    - damping ≈ ζ · √stiffness;
    - travel 0.08–0.12 m;
    - maxSuspensionForce well above the peak corner load including downforce;
    - frictionSlip and sideFrictionStiffness tuned.
  - Each step:
    1. `resetForces(true)` and `resetTorques(true)`.
    2. Downforce at the axles and drag via `addForceAtPoint`.
    3. Engine force per wheel from a torque curve and auto gearbox; brake as force × dt.
    4. Steering: speed-sensitive, rate-limited, with keyboard assist.
    5. `updateVehicle(dt)`.

    The caller then steps the world.
  - Speed limiter around 220 km/h.
  - Wheel visuals: connection point + direction × suspensionLength, steering and wrapped spin.
  - Speedometer: dot(linvel, forward).
- **Autopilot** (`car/autopilot.ts`):
  - Pure pursuit on RoadPath with lookahead ≈ 6 + 0.8·v m, aiming for the centre of the right-hand lane.
  - Target speed is cruise (about 70 km/h), limited by curvature (lateral acceleration ≤ 3 m/s²).
  - Smooth throttle and brake. R5 takeover.

## Interaction (lane: interact)
- **Input** (`input/`):
  - Keyboard: W/↑ throttle, S/↓ brake and reverse, A/D/←/→ steer, Space handbrake, C camera, P autopilot, Q quality, H HUD, R reset.
  - Gamepad API: triggers, left stick, buttons.
  - Steering smoothing and dead zones.
- **Cameras** (`camera/`), all switching instantly:
  - **TPV:** spring-damped chase camera, behind and above with a slight look-ahead, about 60° FOV.
  - **FPV:** at `cockpit_camera` with subtle head motion and acceleration lean, about 70° FOV.
  - **Roadside director:** anchors every ~70 m, alternating sides, 1.2–4 m high, plus occasional high "drone" anchors (like `images (4).jpeg`). Choose the nearest anchor ahead with hysteresis, cut as the car passes, and look at the car with lag. FOV is about 35–50° for a telephoto feel.
- **Loop** (`app/loop.ts`): the fixed-step accumulator as above, plus interpolation alpha.

## Integration (lane: integrate)
- **Files:** `src/main.ts`, `src/app/physics.ts`, `index.html`, `tests/e2e/**` and `playwright.config.ts`.
- **Boot sequence:**
  1. Parse `?renderer` and `?tier`.
  2. Create the render context, with `RAPIER.init()` in parallel.
  3. Create the asset loader and load the first-load set with progress.
  4. Build the world, car, cameras and input.
  5. Precompile.
  6. Hide the loading screen and start the loop.
  7. After the first frames, start streaming 2k assets.
- **Failure paths:** retry and error screens; the device-lost overlay (R4) with sessionStorage resume.
- **Tests:**
  - Unit tests per lane.
  - Playwright E2E with Chrome (`channel: 'chrome'`, WebGPU) and forced WebGL2:
    - boot with no console errors;
    - a non-black canvas;
    - the HUD shows the backend;
    - C cycles three cameras;
    - P engages autopilot, and the car advances more than 200 m in 30 s without leaving the road;
    - screenshots per camera.

## Performance budget (M4, Chrome, high tier, ~1440p internal)
- **Frame:** ≤ 16.6 ms.
  - Shadows ≤ 3 ms.
  - Opaque and foliage ≤ 6.5 ms.
  - GTAO ≤ 1.5 ms.
  - Shafts ≤ 1.5 ms.
  - TRAA, bloom and output ≤ 1.5 ms.
- **CPU:** physics ≤ 1 ms, scene update ≤ 2 ms.
- **Scene:** ≤ 400 draw calls, ≤ 3M triangles.
- These numbers are **estimated**. Measure them and record the results in `docs/perf.md`.

## Done criteria
1. **Driving:** the whole road can be driven without falling through, and the autopilot completes it.
2. **Cameras:** FPV, TPV and roadside switch instantly.
3. **First load:** ≤ 25 MB before driving.
4. **Backends:** WebGPU works in Chrome and Safari, and the WebGL2 fallback works.
5. **Frame rate:** 60 fps on the M4 high tier, or the measured gap is documented with what was cut.
6. **Look:** the TPV screenshot, framed like images.jpeg, reads as the same kind of place: light shafts, palette, leaf litter, double yellow line.

---

# Phase 2: the full experience (owner's raised bar, 2026-12-21)

The owner showed screenshots of an existing browser driving game as the quality bar: "stunning, real, engaging, catchy". Phase 2 raises this game to that level.

## Originality rule (not negotiable)
This is our own game in the same genre. Do not copy that game or any other: no reuse of its title, car brand or model names, number plates, route or place names, map layout, landmark designs, HUD artwork, code or assets. Genre conventions are fine (a speedometer, a minimap, traffic, crash damage). Their visual design must be our own.
- **Title:** the player-facing name comes from `src/config/brand.ts` (`GAME_TITLE`, working title "Tornante"). Never print the word "Strada" on screen.
- **Look target:** the owner's photographs in `reference images/` remain the look target for scenes and for the car.

## What "that level" means (build all of it)
1. **Wet-look road.** Asphalt with believable sheen: reflections of sky, trees and tail-lights, with puddle patches after rain. Use screen-space reflections where the backend supports them and a cheaper fallback elsewhere. Must hold the frame budget.
2. **Dense roadside.** Guardrails with posts, kerbs, edge lines, chevron and warning signs, delineator posts with reflectors, rock faces and retaining walls, undergrowth, flowers, fallen branches, varied tree species. No bare verges.
3. **A landscape, not a corridor.** Distant hills and mountains, a lake or valley seen through gaps, a dramatic sky with clouds, haze with depth. At least one memorable landmark of our own design (for example a stone viaduct or a short tunnel).
4. **A real car.** High-detail model, deep paint, working light bar and brake lights, visible interior, exhausts. See the car-realism workflow.
5. **A real HUD.** Speedometer with gear and drive mode, minimap with the route and the car, next-landmark and distance banner, sound toggle and pause. Our own visual design.
6. **Title and loading screen.** A cinematic view of our car on our road, the title from `brand.ts`, control hints and loading progress.
7. **Traffic.** A few other vehicles driving both directions in their lanes, of our own generic design, that the player can overtake and collide with.
8. **Crashes.** Impact detection, visible damage (broken glass, crumpled panels or at minimum scorch and smoke), sparks and debris, fire and smoke when badly damaged, a recovery countdown, and a key to repair and reset.
9. **Sound.** Engine tied to revs and load, tyres, wind, impacts, forest ambience, UI clicks. Starts on the first key press (browser autoplay rules) and can be muted.
10. **Feel.** Gears, speed-sensitive camera with a little motion blur, ABS behaviour, at least two drive modes.

## Phase 2 lanes
| Lane | Folder | Notes |
|---|---|---|
| HUD v2 | `src/hud/**` | Implements `Hud` from `src/app/types.ts` (drop-in replacement for `src/ui`) plus speedometer, minimap, route banner, title/loading screen, pause menu. Replaces `src/ui` at the next integration. |
| Audio | `src/audio/**` | Web Audio engine and ambience. No copyrighted samples: synthesise, or use CC0 files recorded in `public/assets/LICENSES.md`. |
| Roadside kit | `src/dressing/**` | Builders for guardrails, kerbs, signs, delineators, rock faces and the landmark, placed from `RoadPath`. |
| Later, after integration | `src/world`, `src/render`, `src/car` | Wet-road material and reflections, landscape and sky, traffic, damage and effects, gears and drive modes. |

## Car direction change (owner, 2026-12-21 late)
The owner rejected the hypercar twice ("looks like a cartoon", "very bad") and asked for "something like a BMW M4 Competition".
- **New hero car:** our own front-engined GT coupe in that class. Deep metallic green, satin bronze-gold wheels, own front end and light signatures. No real brand's grille shape, badges, lettering or plates.
- **Files:** built by the `strada-car-coupe` workflow into `public/assets/car/coupe/strada-coupe.glb`, with physics data in `public/assets/car/coupe/spec.json`.
- **Physics must read the car's `spec.json`** (wheelbase, tracks, tyre radius, mass, power, gears) instead of hard-coded hypercar numbers. This also enables more than one car later.
- The hypercar (`public/assets/car/strada-car.glb`) stays only as a placeholder until the coupe passes its critics.

## Phase 3: modes and the journey (from the owner's second set of screenshots)
These are genre-standard features; build them in our own design with our own names (places, drivers, car models).
1. **Pause menu:** resume, change car, free drive, route map, road race, time trial, photo mode, settings, controls, restart. Keyboard and gamepad navigation.
2. **The journey:** one continuous road of roughly 10–15 km. It passes through sections based on the owner's four photographs (autumn beech forest, mountain pines at dusk, spring beech lane, autumn lakeside) plus a landmark crossing. Each section has its own name, light and palette. This needs chunked world streaming along `RoadPath`: build and dispose terrain, forest and dressing around the player.
3. **Route map screen:** section list with distances, an elevation profile, the current position, and "start a new drive here" (travel).
4. **Road race:** a grid of AI drivers in other cars, positions, a finish line, difficulty levels, results.
5. **Time trial:** timed run of a section or the whole route with best-time storage (localStorage).
6. **Photo mode:** free camera, exposure, depth of field, time-of-day nudge, hide HUD, save PNG.
7. **Change car:** at least three cars of our own design (the coupe first), with a paint picker.
8. **Settings:** quality tier, units, sound volumes, camera options, controls reference.

## Order of work
1. Core game integrated and playable (in progress).
2. Phase 2 integration: coupe in, HUD v2, audio and the roadside kit wired; wet road and reflections; landscape and sky; traffic; damage and repair; gears and drive modes.
3. Look and performance rounds against the owner's photographs; `/review` and `/qa`.
4. Phase 3: the long journey with sections, then modes (route map and travel, time trial, road race, photo mode, more cars).

# Phase 2b: the hero route (owner's verdict, 2026-12-22)

The owner played the first integrated build and rejected it: "it looks like a noob has built it… not even 0.000001 % of the images I have shared". Two causes, both ours:
1. **Everything was generated from code.** Tube trunks, flat leaf fans, a flat tinted ground and a synthetic sky read as a cartoon however they are lit.
2. **The wrong target.** The lanes were judged against one forest photograph. The owner judges against the twelve screenshots of the quality-bar game, now saved in `reference images/game-ref/` (git-ignored).

## Decisions
- **Judge against the screenshots.** Every look review puts our capture beside them. The originality rule above is unchanged: match the polish, copy nothing.
- **Assets over generators.** Trees, shrubs, plants, rocks and cliffs come from photo-scanned or artist-made libraries. Licences are not a filter (owner's ruling, 2026-12-22; see `CLAUDE.md`): take the best-looking assets that can be downloaded, and keep one provenance line per asset in `public/assets/LICENSES.md`. Skies are photographed HDRIs used as the visible dome and as the light. Code generates layout (terrain, road, placement), not organic shapes.
- **New first scene: a loop around a mountain lake at dusk**, our own design and names. Wet road after rain, guardrail and kerb on the lake side, rock faces and retaining walls on the hill side, mixed forest with undergrowth, a stone viaduct, distant mountains, far-shore lights, a dramatic evening sky. The beech forest becomes a later section of the route.
- **The player's car is a BMW M4 Competition** (owner, 2026-12-22): a downloaded model of the real car, prepared by `scripts/car-m4`. The scouted hypercar is a spare second car; our own coupe design is dropped.
- **A new world module, `src/route/**`,** builds the lake route from the shared `RoadPath`, the roadside kit (`src/dressing`) and the asset library. `src/world/**` (the beech loop) stays selectable with `?scene=forest` until its content moves over.
- **The first-load target stays 25 MB** with the rest streamed, but look wins if the two conflict; report the number.

## Order of work
1. Asset search and one curated asset plan (`work/scout/asset-plan.json`).
2. In parallel: render core (photographed sky dome, exposure and grade to the screenshots, wet-road and water reflections, light shafts, headlights, cheaper passes) and the route world (terrain, lake, road, kit placement).
3. Asset preparation (levels of detail, atlases, impostors) and the vegetation and rock scatter.
4. Integration: hypercar, new HUD with title screen, sound, drive modes, credits.
5. Critic rounds against the screenshots until a still passes; then traffic, damage, more route, modes.

## Round 2 (2026-12-22, after the first captures of the M4 in the lake scene)

State when it started: the lake route "Giro del Mirolo" (5.35 km loop) runs behind `?scene=lake`; the BMW M4 Competition loads by default (`src/config/cars.ts`, `?car=m4|coupe|hyper`) from `public/assets/car/m4/`; the first twelve in-game views are `docs/car/game-m4-first-*.png`.

- **The drive is in daylight after rain.** Put beside the owner's screenshots, every driving view of theirs is bright daylight after rain (cloudy sky with blue breaks, soft light, green greens); only the title screen is dusk. Our fiery sunset made the frame dark and red, and wheels, tyres and the cabin black. Moods from now on: `day` (default), `golden`, `dusk` (kept for the title screen), chosen with `?mood=`. The render lane owns how each sky is lit and graded; the route lane owns which sky a mood uses and where the sun stands.
- **The lake is the scene the game opens with.** The beech forest stays reachable with `?scene=forest`.
- **Car in the picture:** readable cabin and working mirrors in the driver's view, readable wheels and tyres, deep red lamps, no black fringe where the car meets the wet road. The offline renders `docs/car/m4-evening-*.png` are the look to reach.
- **Scene:** a jagged massif from real elevation data, scanned rock for the cutting, a closed wood floor and dense verge, a far-shore village and boats, soft-edged puddles.
- **Lanes talk through `work/round2/notes.md`** (append-only requests and hand-overs), because running agents cannot message each other.
- **Machine capacity:** at most about five capture- or Blender-heavy agents at once on the owner's MacBook; frame rates count only from a stage that runs alone (`dev/render/perf.mjs`).
- Order: render and route lanes (running) → flora round 2 from `work/scout/asset-plan.json` (sources already in `work/assets-src/`) → HUD, sound and drive-mode wiring in `src/main.ts` → assembly and a lap → frame-rate check alone on the machine → art and technical critics against the screenshots → traffic.

## The owner's first drive of the lake scene (2026-12-22, evening)

"This looks amazing … but a lot of things have to be done": the map is very limited and not shown, the frame rate is very bad, it is very hard to control with the keyboard, the road needs more on it, nothing tells the player what to do, there is no sound, and the lake, the forest and everything else built so far should be joined into one game that looks real.

Measured alone on the owner's MacBook (1440×900, pixel ratio 2, WebGPU): Medium 55–60 fps at 60 % render scale, High 28–34 fps at 60 %.

- **Order:** frame rate and keyboard control first; then sound, the HUD with minimap and route card, and a goal; then a longer route with a beech-forest section, traffic and more roadside life; the look round (daylight mood and the rest) rides along.
- **Frame-rate target:** Medium a steady 60 fps and High ≥ 45 fps at render scale ≥ 0.8, measured with `dev/render/perf.mjs` on a quiet machine; the automatic tier must land on the tier that meets its target.
- **What the player does:** *Tour* (default): landmark to landmark with the route card and a lap summary at the start line. *Time trial*: standing start, countdown, splits against the player's best, result screen. Chase and road race follow once there is traffic. Mode logic lives in a DOM-free `src/game/**`.
- **One journey:** the lake loop grows into a longer route whose sections include the beech forest (rebuilt from the asset library, not the generated trees); `?scene=forest` goes away when that section exists.
- **Work orders are files:** `work/round2/briefs/*.md`, with `work/round2/notes.md` as the shared, append-only log between lanes. Lanes run as individual agents, at most about five heavy ones at a time, and nothing heavy while the owner is playing.
