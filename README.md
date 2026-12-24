# Tornante

A calm, photoreal scenic drive in the browser: a BMW M4 Competition on a 5.3 km loop round a
mountain lake. Three.js (WebGPU, with a WebGL2 fallback) and Rapier physics.

## Play it

https://itz-ankit01.github.io/tornante-play/ (Chrome or another browser with WebGPU).
To publish a new version: `sh scripts/deploy-play.sh` (builds without source maps and pushes the
built game to the public repository itz-ankit01/tornante-play; this repository stays private).

## Run it

Needs Node 22.12 or newer and Chrome (or another browser with WebGPU).

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/, can be hosted anywhere
```

Address options: `?tier=low|medium|high|ultra`, `?renderer=webgl2`, `?scene=forest`,
`?mood=day|golden|dusk`, `?car=m4|coupe|hyper`, `?autopilot=1`, `?hud=0`.

## What there is to win

Eight challenges with bronze, silver and gold medals; medals unlock paint (`src/game/career.ts`).
The time trial races a ghost of the best lap, and its result has a link that lets a friend race that
same lap (`?race=`, `src/game/ghost.ts`). Everything is kept in the browser; there is no server.

## Controls

| Key | Does |
|---|---|
| W A S D or arrows | Drive, brake / reverse, steer |
| Space | Brake (ABS) |
| 1–8 | Camera views: chase, cockpit, bonnet, left, right, front, top, roadside |
| C / hold B | Next view / look back |
| Z X | Gears |
| G | Drive mode |
| L | Headlights |
| P | Autopilot |
| T | Time trial |
| N | Route map |
| F | Photo mode |
| J | Garage: challenges, medals and paint |
| R | Reset the car |
| M | Sound |
| Esc | Pause menu (steering sensitivity, sound, quality) |

## Checks

```bash
npm run typecheck
npm test
npm run e2e        # Playwright in Chrome, WebGPU and WebGL2
```
