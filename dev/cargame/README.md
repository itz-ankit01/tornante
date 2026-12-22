# The car in the game

One command that boots the **real game** with a car from the registry (`src/config/cars.ts`),
checks with numbers that the car stands on the road as its spec says, and photographs it through
the game's own cameras and a set of free-camera beauty views.

```bash
cd <the strada folder>
export PATH="$PWD/tools/node/bin:$PATH"

# the player's car (the default) on the lake route: 12 pictures, sheet.png and report.json
node dev/cargame/capture.mjs --car m4 --scene lake --out docs/car/game-m4

# the stand-in of the same size class, and the built-in hypercar
node dev/cargame/capture.mjs --car coupe --scene lake
node dev/cargame/capture.mjs --car hyper --scene lake
```

Then **open the pictures and look at them**. The script flags a black or flat frame, a car that
is out of frame, a wheel that floats or sinks, a steering wheel that swings instead of turning.
It cannot tell whether a picture is good.

## It never passes one car off as another

The game falls back to the built-in car when the requested car's files cannot be loaded (see
"Which car is on screen" below). The script therefore reads back from the running game which car
is really drawn (`window.__strada.car`), prints it, writes it into `report.json`, and:

- **without `--allow-fallback`** it stops before taking any picture and exits with code **2**
  when the car on screen is not the car that was asked for;
- **with `--allow-fallback`** it photographs the stand-in and labels it: a yellow banner on
  `sheet.png` ("FALLBACK: asked for m4 … these pictures show the built-in Hypercar, not that
  car"), `carIsTheOneAskedFor: false` and the reason in `report.json`, and a `PROBLEM` line.

Exit codes: `0` fine · `1` a view or a check failed, or a usage error · `2` the wrong car.

## Options

| Option | Default | Meaning |
|---|---|---|
| `--car <id>` | `m4` | `m4`, `coupe` or `hyper`: an id of the registry in `src/config/cars.ts`. |
| `--scene <name>` | `lake` | `lake` or `forest`. |
| `--tier <name>` | `high` | `low`, `medium`, `high`, `ultra`. |
| `--renderer <name>` | `webgpu` | `webgpu` or `webgl2` (adds `?renderer=webgl2`). |
| `--port <n>` | `5196` | Port for the server (`--strictPort`: it fails at once when the port is taken). 4173 is the owner's running game and is refused. |
| `--out <dir>` | `test-results/cargame/<tag>` | Output folder. |
| `--tag <name>` | `<car>-<scene>[-webgl2]` | Names the run and its bundle folder `test-results/cargame/dist-<tag>/`. |
| `--allow-fallback` | | See above. |
| `--views <list>` | `all` | Comma-separated view names (below), `all` or `none` (measurements only). |
| `--spot <metres>` | lake 640, forest 425 | Road distance of the photo spot. |
| `--drive-spot <metres>` | lake 500, forest 425 | Road distance where `chase-drive` is photographed. |
| `--drive-kmh <n>` | `80` | Speed the autopilot is asked for in `chase-drive` and `roadside`. |
| `--settle <frames>` | `45` | Frames a still view renders before the screenshot (temporal anti-aliasing needs about 30). |
| `--dpr <n>` | `1` | Device pixel ratio. `2` gives 3200x1800 pictures. |
| `--no-checks` | | Skip the measurements. |
| `--dev` | | Serve the working tree with the Vite dev server instead of building a bundle. |
| `--no-build`, `--keep-dist` | | Reuse the bundle of an earlier run with the same `--tag`; keep it afterwards. |
| `--headed` | | Show the browser window. |

A run builds a test-mode bundle (as the look harness does: `vite build --mode e2e`), serves it
with `vite preview` on `127.0.0.1:<port>`, drives Chrome, and stops the server and the browser
when it ends, also on an error or Ctrl-C. The bundle does not depend on the car: to photograph
several cars, build once with `--tag <t> --keep-dist` and pass `--tag <t> --no-build` afterwards.
On a quiet machine a full run takes about four minutes.

## The views

All pictures are 1600x900 with the HUD hidden and the render scale locked at 1. Still views are
taken with the simulation held, after the image has settled.

| View | Camera | What it shows |
|---|---|---|
| `chase` | the game's chase camera | The car at rest at the photo spot. The report says where the car's box lands in the frame and how many metres of road beyond the nose the roof hides (`framing`). |
| `chase-drive` | the game's chase camera | The car at about 80 km/h on the autopilot, photographed in motion (not held, not settled) on the straight before the photo spot. |
| `cockpit` | the game's cockpit camera | From the driver's eye, car at rest at the photo spot. |
| `roadside` | the game's roadside director | The car driving past a tripod on the hill side, held 13 m before it so the picture can settle. |
| `front34` | free | Front three-quarter from the hill side, the front wheels turned toward the camera. |
| `rear34` | free | Rear three-quarter from the hill side, toward the water. |
| `side` | free | The car's left side, the guardrail and the water behind it. |
| `front-low` | free | Low in front of the nose. |
| `wheel` | free | The front-left wheel and brake filling the frame (the shaded side at dusk: dark by nature). |
| `wheel-lit` | free | The front-right wheel in the low sun. The car stands in the left lane for this one, to make room for the camera between the car and the guardrail. |
| `top34` | free | High rear three-quarter, like a title shot: the car, the road ahead and the lake. |
| `lights` | free | Rear three-quarter with the dipped beam, the tail lights and the brake lights on. |

**The lake spot** is the one the look harness uses for its `chase-lake` view (`LAKE.chaseLake` in
`dev/look/capture.mjs`, 640 m): the open east shore, the water behind the guardrail on the driver's
right, a rock cutting on the hill side and the mountain ahead. The free cameras stand on the hill
side, so the guardrail, the lake and the far shore are behind the car; the low sun is over the
water, so that side of the car is in shade (`wheel-lit` shows the lit side). Their distances
scale with the car's length.

**Why `chase-drive` is not at the photo spot.** The photo spot lies in a bend of 71 m radius, which
the autopilot takes at 52 km/h (it keeps to 3 m/s² sideways). The straight before it (500 m) lets
the car reach the speed asked for with the same scenery around it. The autopilot's own cruise
speed is 70 km/h; for `chase-drive` and `roadside` the script raises it to `--drive-kmh` through
the live game object and puts it back afterwards. The speed actually reached is in the picture's
note and in `report.json`.

**How the lights come on.** `lights` calls the car's `setHeadlights(true)` (lamps and tail lights)
and the render context's `setHeadlights(true)` (the beams on the road), and runs a few physics
steps with the handbrake on, which lights the brake lamps without moving the car. A car or a
renderer that does not offer one of these is named in the note.

## The measurements

Before the pictures the car is parked at the photo spot and measured in the live scene graph
(world matrices and vertex positions, not screenshots). A failed check is listed under `FAILED`,
written to `report.json` (`checks.problems`) and makes the exit code 1; the pictures are still
taken.

| Check | How it is measured | Fails when |
|---|---|---|
| Wheel positions | Each `wheel_*` node's position in the car's frame against the spec's `wheelCentres`. | More than 1 cm fore-aft or sideways, 3.5 cm in height (the suspension settles a few millimetres). |
| Tyre radius | The farthest vertex of the wheel's meshes from its axle against `tyreRadiusM`. | More than 2 cm apart. |
| Tyre contact | The lowest vertex of each wheel against **the road as drawn** under it: a ray straight down through the scene's visible, opaque meshes (the report names the mesh). The same against **the physics collider** under the wheel (a Rapier ray), and the two against each other. | The tyre floats more than 1.5 cm or sinks more than 2 cm; the drawn road and the collider are more than 2 cm apart; a wheel reports no contact. |
| Attitude | The chassis against the plane through the road under its four wheels; the chassis origin against the road under it. | More than 1 degree; more than 4 cm. |
| Size | The model's box in the car's frame against the spec's length and height. | 12 cm in length, 8 cm in height. |
| Driver's eye | The `cockpit_camera` node against the spec's `cockpitCamera`, and against the cabin (between the axles, inside the body, under the roof). | 2 cm from the spec; outside the cabin. |
| Cockpit lens | The game's cockpit camera against that node; the nearest car vertex inside its field of view against the near plane. | The camera is more than 5 cm from the eye; the near plane reaches geometry. |
| Steering | Full lock with the handbrake on: the road-wheel angle, the front wheel nodes, and the rotation of the `steering_wheel` node (axis against the spec's column, angle against steering ratio times road-wheel angle, the pivot standing still, the rim's centre on the axis). | The wheel does not turn, turns about another axis (2 degrees) or by another angle (2 degrees), its pivot moves, or the rim's centre is more than 4 cm off the axis (it would swing instead of turning about its hub). |

## Output

In the `--out` folder: `<view>.png`, `sheet.png` (all views with their names, and the fallback
banner when it applies) and `report.json`:

| Path | Content |
|---|---|
| `requested`, `car`, `carIsTheOneAskedFor` | The car asked for, the game's own answer (`window.__strada.car`: id, name, the spec's id and name, model file, source, fallback flag and reason), and whether they agree. |
| `readyLine` | The game's "[strada] ready" console line, which names the car too. |
| `checks` | `passed`, `problems[]`, and every number behind them: `rest` (wheels, tyre gaps, attitude, box, eye), `steering`, `cockpitLens`. |
| `views.<view>` | `file`, `camera` (`tpv`, `fpv`, `roadside` or `free`), `cameraPose` (world), `cameraInCarFrame` (x forward, y up, z right of the car's origin), the car's road distance, speed and place on screen, `framing` for the chase views, image statistics, `note`, `problems[]`. |
| `console` | Console errors and warnings of the page. |
| `problems[]`, `failures[]`, `exitCode` | What was flagged, what failed. |

## Which car is on screen

`src/config/cars.ts` is the registry: `m4` (the player's car and the default), `coupe` (the
stand-in of the same size class) and `hyper` (the built-in car, which needs no files of its own).
`?car=<id>` selects one; a missing or unknown id gives the default.

A car other than the built-in one is two files under `public/`: a spec (`spec.json`, see
`src/car/spec.ts`) and the model its `asset` field names. `src/main.ts` starts loading the spec at
the top of the boot sequence and the model as soon as the spec names it. If either cannot be
loaded, or the car cannot be built, the game takes the half-built car out of the scene and the
physics world again, logs **one** `console.warn` that names the car and the reason, and starts with
the built-in car. It never fails to boot because a car file is missing.

In dev and test-mode builds `window.__strada.car` says which car was asked for and which one is
drawn; the "[strada] ready" console line says the same in every build:

```js
__strada.car
// { requested: 'm4', requestedName: 'BMW M4 Competition', id: 'hyper', name: 'Hypercar',
//   specId: 'strada-hypercar', specName: 'Hypercar', asset: 'assets/car/strada-car.glb',
//   source: 'gltf', fallback: true, reason: 'car spec: GET /assets/car/m4/spec.json → 404' }
```

The cameras follow the car on screen: `fitCamerasToCar(car.spec)` (`src/camera/car-fit.ts`) scales
the chase camera's distance, height and aim, the cockpit's near plane and the roadside aim from
the spec's length, height, wheelbase and cockpit geometry. For the built-in car every number
comes out as the default, so that car is framed as before (`chase` of `--car hyper` has the same
camera pose as `docs/look/lake-0/high-chase-lake.png`).

## Running it next to other agents

Use a port and a tag nobody else uses. The script only stops the server and the browser it
started. If it is killed with `kill -9` they survive: find the server with
`lsof -nP -iTCP:<your port> -sTCP:LISTEN` and stop that process id; never stop a process you did
not start. Frame rates are not measured here: the machine is shared.
