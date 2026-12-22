# Strada: project brief

Input for gstack's `/office-hours` and the plan reviews that follow it.
It records the owner's stated vision and decisions, a description of each reference photo, and the hard constraints of the target machine.

## Vision (owner's words, lightly edited)

> I want the car to be the exact same model as in the reference images, with two POVs, FPV and TPV, plus the roadside view. The backgrounds will match the reference images, rendered in 3D with all the light effects and shadows following real physics.

## Decisions already made by the owner (2026-12-21)

| Topic | Decision |
|---|---|
| Engine | Web: Three.js in Chrome (WebGPU renderer, WebGL2 fallback). Everything lives inside `strada/`. |
| Car | Build a stand-in now that matches the Valkyrie's silhouette, proportions and colours, without Aston Martin logos, badges or name. The owner will later supply a licensed high-detail model, so the car must be one swappable glTF slot. |
| Gameplay | Drivable with real vehicle physics (suspension, tyre grip), keyboard and gamepad. One key cycles FPV, TPV and roadside cameras. An autopilot mode drives the road unattended. |
| Rejected | Unreal Engine 5 (needs 100+ GB of disk), Godot, and Blender-only renders. |

## Reference photos (`reference images/`)

The photos are real photographs, not game screenshots. They are third-party images: keep them local and never publish them.

### The car: `images (2).jpeg`
An Aston Martin Valkyrie hypercar, three-quarter front view, in a dark garage with warm side light.
- **Paint:** deep racing-green metallic with a high-gloss clear coat.
- **Accents:** gold/bronze multi-spoke centre-lock wheels and thin gold/lime accent lines.
- **Body:** exposed carbon fibre on the lower body, side skirts and front splitter. A teardrop canopy with dark tinted glass. Front fenders stand separate from the central tub, with open air tunnels between them.
- **Details:** slim LED headlights, very low ride height, low-profile tyres.

### Scene A, autumn beech tunnel: `images.jpeg` (portrait)
- **Trees:** tall, slender beech trunks with grey-green mossy bark under a light-green to yellow-green canopy.
- **Light:** a strong sun behind the canopy, high in frame, blooming through the leaves with visible light shafts and slight haze.
- **Road:** dark asphalt with a double solid yellow centre line and no edge lines, in a gentle S-curve.
- **Roadside:** thick orange-brown leaf litter on the shoulders, a curve-warning sign and a white post.
- **Grade:** warm green.

### Scene B, mountain pines at dusk: `images (1).jpeg` (portrait)
- **Road:** two lanes with solid white edge lines and a dashed white centre line, curving right.
- **Roadside:** a W-beam guardrail on the left. On the right, reflector posts (white with a red band) and dry orange grass and leaves on the verge.
- **Trees:** pines and broadleaf shrubs, with a forested hill behind.
- **Light:** a hazy, warm grey-blue dusk sky. Soft, low-contrast, mostly ambient light with no hard shadows.

### Scene C, spring beech lane: `images (3).jpeg` (landscape)
- **Road:** a narrow single-track asphalt lane with no markings, receding into the forest.
- **Trees:** tall, straight beech trunks under a fresh, bright green canopy.
- **Light:** low-angle sun casting dappled light and long shadows across the road, with hazy distance and light shafts.
- **Verges:** grass, with patches of last year's brown leaves on the banks.
- **Framing:** a car driving away, close to a TPV framing.

### Scene D, autumn lakeside from above: `images (4).jpeg` (landscape)
- **Framing:** an aerial view at about 45°, close to a roadside or drone camera.
- **Road:** a narrow road along a lake shore, with a red bike-lane strip.
- **Forest:** a steep slope of dense orange, yellow and rust deciduous trees mixed with dark conifers.
- **Light:** flat, overcast light, with fog and low cloud over the far hills and soft reflections on a calm lake.

## Technical direction (proposed, open to review)

- **Rendering:** physically based materials (clear-coat car paint, glass, carbon) and a sun with cascaded shadow maps. Image-based lighting from HDRIs, a physical sky, height fog, volumetric light shafts, ambient occlusion, bloom, AgX tone mapping, temporal anti-aliasing and physical camera exposure. A path-traced photo mode is a stretch goal for physically exact stills.
- **Physics:** a ray-cast vehicle (for example Rapier's vehicle controller) with suspension, tyre friction, downforce and a speed limiter.
- **Cameras:**
  - **FPV:** cockpit view with a dash and steering wheel.
  - **TPV:** spring-damped chase camera.
  - **Roadside:** fixed trackside cameras that hand off as the car passes, plus a drone or aerial camera for scene D.
- **World:** a spline road mesh with markings drawn in a shader, carved into procedural terrain. Instanced procedural trees with level of detail, ground cover and decals, and guardrails, posts and signs per scene.
- **Assets:** only CC0 (Poly Haven, ambientCG) or MIT/permissive assets, each recorded with its licence.

## Constraints

- **Target machine:** Apple M4 (8-core GPU), 16 GB unified memory, about 37 GB free disk, Chrome on macOS 27, a 2560×1664 Retina display.
- **Everything inside `strada/`:** toolchain under `tools/`, project skills under `.claude/skills/`.
- **No Aston Martin trademarks** in the build.
- **Performance target:** smooth driving on the M4 (aim for 60 fps with dynamic resolution, and never below 30).

## What "done" looks like for v1

1. **Scenes:** all four scenes are drivable, and each is judged side by side against its reference photo with a screenshot from a matching camera.
2. **Cameras:** FPV, TPV and roadside all work, and switching between them is instant.
3. **Driving:** the car drives believably and the autopilot completes each road without leaving it.
4. **Car:** the stand-in car reads as the reference car at a glance from the TPV and roadside cameras.
