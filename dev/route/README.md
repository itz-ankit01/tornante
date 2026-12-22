# The lake route: page and tools

`src/route` builds the first scene of Phase 2b: "Giro del Mirolo", a 5.3 km loop round a mountain
lake at dusk. Its data is `src/config/scene-lake.ts`. This folder has the page it is developed on
and the tools that lay the road out.

```bash
cd <the strada folder>
export PATH="$PWD/tools/node/bin:$PATH"

# the page: the real render context, the lake world, the car, the cameras, the input
npx vite --port <your port> --strictPort        # then open /dev/route/index.html
#   same URL options as the game: ?tier= ?renderer=webgl2 ?d=<metres> ?camera= ?autopilot=1 ?hud=0
#   plus ?sunAz= ?sunEl= ?wet=<0..1> ?kit=0 (no roadside kit) ?flora=0 (no planting)

# captures of the nine hero views (see dev/look/README.md, "The lake route")
node dev/look/capture.mjs --port <your port> --scene lake --dev --page dev/route/index.html --no-metrics --out test-results/look/<tag>

# working shots of the tunnel, the viaduct's deck, the hairpins; and a lap on the autopilot
node dev/route/shots.mjs --port <your port>
node dev/route/shots.mjs --port <your port> --lap

# what the scene holds: triangles per object, planting counts, build times
node dev/route/probe.mjs http://127.0.0.1:<port of a running dev server> d=640
```

The game itself shows the same scene with `?scene=lake` (the forest is still the default).

## Laying the road out again

The road is not drawn by hand. `scene-lake.ts` describes the land (`LAKE_LANDFORM_BASE`: the
shoreline, how the slopes rise round the lake, spurs, the valley, the peaks) and the road the way
a surveyor would (`LAKE_ROUTE_DESIGN`: stretches that keep a distance from the shore at a height,
stretches that climb across a hillside staying on the ground, hairpins). The design tool turns
the two into the road's control points, the distances of the sections, the tunnel, the viaduct
and the overlook, and the ledges under the hairpins, and writes them into the generated block of
`scene-lake.ts`:

```bash
npx vitest run --config dev/route/tools/vitest.config.ts design                # lay out, check, write
ROUTE_WRITE=0 ROUTE_MAPS=lake,hairpins,wide npx vitest run --config dev/route/tools/vitest.config.ts design   # look first
```

It reports the length, the tightest turn, the steepest grade and how the road sits on the ground
every 100 m (`work/route/design-report.txt`), and draws maps into `work/route/` (`ROUTE_MAPS`:
`lake`, `wide`, `hairpins`, `west`). `tests/unit/route.scene.test.ts` fails when the generated
block no longer matches the design, so run the tool after changing either part.

## What an integrator needs to know

`buildLakeWorld(ctx)` returns a `WorldHandle` with a few extras (`src/route/world.ts`):

- **The far plane.** The peaks stand up to 9 km away: cameras need `far` of `LAKE_VIEW_DISTANCE`
  (12 km). `src/main.ts` passes it to the camera director for the lake.
- **The lights across the water** are data (`world.lamps`); pass `createLamps` in the context
  (the render context's) and they are drawn. `src/main.ts` does.
- **The tunnel.** `world.enclosureAt(distance)` is 0 in the open and 1 deep in the bore; this
  page feeds it to `render.setSkyVisibility`. The game does not yet.
- **`world.heightAt(x, z)`** is the surface a car stands on (the pavement in the tunnel and on
  the viaduct too, never below the water), which is what the recovery monitor wants;
  `world.ground.heightAt` is the terrain.
- **The planting follows the camera** of the render pass by itself; `world.setCamera(camera)`
  fixes it to another.
- **Sections** for a route card: `world.sections` and `world.sectionAt(distance)`.
- **The overlook's lay-by** (`LAKE_GENERATED.overlook`, on the right just short of the crest) is a
  ledge tilted with the road, level with the pavement and inside the road's collider out to 30 m
  from the paved edge: a car can pull onto it.

## The woods, near and far

Three things draw the woods, by distance from the camera:

1. **Planted trees** (`placement.ts` through the flora library): within `treeReach` of the road
   (220 to 480 m by tier). The library draws them as meshes, then as its impostor cards out to
   its far distance, which the route scales per tier (`floraDetail`).
2. **Far cards** (`far-trees.ts`): one camera-facing card per tree with a fir's or a round
   crown's outline cut out in the shader. They stand wherever the cover map says wood but no real
   tree is planted, on the slopes outside the map up to the tree line, and over the planted woods
   once the camera is further off than the library's impostors reach. Two triangles a tree, no
   shadows, one draw per 900 m chunk in view.
3. **Paint** (`materials/terrain-material.ts`): the ground under a wood is painted as dark as the
   trees from a little way off, so the cards and impostors read as one mass.
