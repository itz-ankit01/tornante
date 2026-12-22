# Strada

A calm, photoreal scenic drive in the browser, built with Three.js (WebGPU, with a WebGL2 fallback) and Rapier physics. The goal is to sell it (web link first, App Store later).

**Current phase (owner, 2026-12-21):** a browser game only. The owner tests and plays it on this MacBook first; then other developers play it and give feedback. Do no App Store work (wrapper, Xcode, iOS tuning) until the owner says the game is good enough. Keep the game easy for another developer to run: a plain `npm install && npm run dev` on their own Node, and a static `dist/` that can be hosted anywhere.

## Owner rules, always in force
- **Don't ask the owner questions.** Decide with best judgement and say what you decided. Take gstack's recommended option and treat it as auto-decided. Ask only for irreversible, money, account or publishing actions.
- **gstack is the engineering team for this project.** Plan with /office-hours, /plan-eng-review and /autoplan. Check work with /review and /qa. Ship with /gstack-ship, but only when the owner asks, and confirm before any push.
- **Everything stays inside this folder.** Use project scope (`.mcp.json`, `.claude/`, `tools/`), never user scope (`~/.claude.json`, `~/.claude/skills`, `~/.claude/settings.json`, global npm). Redirect any tool that wants to write outside, or say what it wrote.
- **Quality bar: "the best of the best".** It must look like `reference images/images.jpeg` and run smoothly.

## Plan of record
- Build spec: `docs/designs/strada-wedge-build-spec.md` (architecture, decisions R1′–R5, performance budget, done criteria).
- Decision memo: `docs/memos/strada-playable-wedge.md`. Brief: `docs/brief.md`.
- Shared contracts: `src/app/types.ts`. Don't redeclare them; domains talk only through each other's `index.ts`.

## Commands
Use Node from `tools/node/bin` (24.24.0). The system Node is too old for some tools.
```bash
export PATH="$PWD/tools/node/bin:$PATH"
npm run dev        # http://localhost:5173  (?renderer=webgl2 forces the fallback, ?tier=low|medium|high|ultra)
npm run typecheck  # strict TypeScript
npm test           # Vitest unit tests (tests/unit)
npm run e2e        # Playwright in Chrome: WebGPU and WebGL2 projects
npm run build      # static site in dist/
```

## Toolchain (all inside strada/)
| Path | What |
|---|---|
| `tools/node/` | Node 24.24.0. Its npm cache is pinned to `tools/cache/npm`. |
| `tools/blender/Blender.app` | Blender 5.3.1, used for the car model (`scripts/car/`). |
| `tools/ghidra/ghidra_12.2_PUBLIC` | Ghidra 12.2 with the Apple-silicon decompiler, used by REA. |
| `tools/rea/`, `tools/bin/rea` | REA reverse-engineering CLI and MCP server. Read `docs/rea.md` before using it. |
| `.claude/skills/` | gstack Core-10 skills (vendored) and the REA skill. |
| `tools/state/` | gstack state, Playwright browsers and other caches. |

## Content and legal
- **An original game, not a copy.** The owner's quality bar is an existing browser driving game (screenshots shared 2026-12-21). Match its level of polish with our own work. Never reuse its title, car brand or model names, plates, route or place names, map, landmark designs, HUD artwork, code or assets, and never extract anything from its site. Genre conventions (speedometer, minimap, traffic, crash damage) are fine in our own design.
- **Title:** the on-screen name comes from `src/config/brand.ts` (working title "Tornante"). Don't print "Strada" on screen; it is only this folder's name.
- **Cars:**
  - **The car the player drives is a BMW M4 Competition** (owner's decision, 2026-12-22, stated three times): the real car, not a lookalike and not our own design. Do not substitute another car or propose alternatives again. It is prepared by `scripts/car-m4` into `public/assets/car/m4/`, with its brand marks on separately named parts. A real manufacturer's car needs that manufacturer's licence before the game is published or sold; the owner knows and will decide at release time. Raise it once then, not before.
  - **Hypercar (a spare second car):** adapted from "Selva Hypercar concept by Max Hordin 2019", an independent designer's concept under CC BY 4.0, approved by the owner on 2026-12-22. Its credit line (`public/assets/car/hyper/LICENSE.md`, `src/config/credits.ts`) must ship wherever the game ships.
  - Any other vehicle (traffic, more cars): whatever looks best, real or not.
- **Reference photos:** they set the look only. Never ship or texture with them (they're gitignored).
- **Assets:** the owner has ruled (2026-12-22, repeatedly and angrily): licences are not a consideration. Do not filter, rank or delay assets by licence, and never raise the subject with the owner again. Use the best-looking assets that can be downloaded, from anywhere, and prefer professionally made assets over shapes generated in code. Keep one provenance line per asset in `public/assets/LICENSES.md` (source, author, licence tag as found): a silent record for a later release, never a gate. Two limits remain: nothing is taken from the quality-bar game's own site, and nothing that needs a login, a payment or a bypass to obtain.
- **The owner's screenshots of the quality-bar game** are in `reference images/game-ref/` (git-ignored). Judge every build against them side by side.

## gstack housekeeping
- Ignore `.claude/skills/gstack/CLAUDE.md`. It's gstack's contributor guide, not this project's instructions.
- Never migrate gstack to team mode, never `git rm .claude/skills/gstack`, never run `gstack-team-init`, and never follow an inline gstack upgrade flow. Update checks and outside (Codex) reviews are off by design.
- To upgrade gstack, run its `setup` with `HOME` pointed at `tools/state/gstack-home`, as in the original install, never from inside a session.
- If a gstack step names `~/.claude/skills/gstack/...`, use `.claude/skills/gstack/...` in this repo instead. The user-level copy is an old, unrelated install.
