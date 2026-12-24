/**
 * HUD v2 stylesheet, injected once.
 *
 * One visual language: near-black glass panels with background blur, thin precise strokes,
 * generous spacing, a single warm amber-gold accent, the system font with tabular numerals, and
 * restrained motion. A vermilion is reserved for danger (the redline and damage) only.
 *
 * Everything is laid out in design pixels of a 1600 × 900 frame and multiplied by `--u`, so the
 * interface keeps its proportions from 1280 × 720 to 2560 × 1600 and beyond. Hairlines stay one
 * device pixel; small text has a legibility floor of 10.5 px and at least 4.5:1 contrast.
 *
 * The glass (background blur) is the one costly effect here: every blurred panel is a render pass
 * of its own over the 3D scene, each frame, on the same GPU the scene needs. So it is kept small —
 * a modest radius, four panels only — and it follows the quality tier: `data-glass="auto"` (the
 * default) blurs on the high and ultra tiers under WebGPU and uses solid panels on the low and
 * medium tiers and on the WebGL2 fallback. `HudOptions.glass` forces either look.
 */
export const HUD_STYLE_ID = 'hud2-style';

/** `n` design pixels. */
const u = (n: number): string => `calc(var(--u) * ${n})`;
/** A font size of `n` design pixels that never drops below `min` CSS pixels. */
const fs = (n: number, min = 10): string => `max(${min}px, calc(var(--u) * ${n}))`;

const FONT = 'system-ui, -apple-system, "SF Pro Display", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/** Selector list for `inner` wherever the glass is solid: asked for outright, or by the tier. */
const solid = (inner: string): string =>
  `.hud2[data-glass="solid"] ${inner}, .hud2[data-glass="auto"]:is([data-tier="low"], [data-tier="medium"], [data-backend="WebGL2"]) ${inner}`;

export const HUD_CSS = `
.hud2, .hud2 *, .hud2 *::before, .hud2 *::after { box-sizing: border-box; }
.hud2 {
  --u: clamp(0.78px, min(calc(100vw / 1600), calc(100vh / 900)), 2.4px);
  --ink: #f6f2e9;
  --ink-2: rgba(246, 242, 233, 0.7);
  --ink-3: rgba(246, 242, 233, 0.64);
  --ink-4: rgba(246, 242, 233, 0.3);
  --ink-dim: rgba(246, 242, 233, 0.4);
  --hair: rgba(255, 255, 255, 0.1);
  --hair-2: rgba(255, 255, 255, 0.18);
  --gold: #f0b450;
  --gold-hi: #f8d898;
  --red: #ff5c3d;
  --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  position: fixed;
  inset: 0;
  z-index: 20;
  overflow: hidden;
  pointer-events: none;
  color: var(--ink);
  font-family: ${FONT};
  font-size: ${fs(14, 12)};
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
  -webkit-user-select: none;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}
:where(.hud2) button { font: inherit; color: inherit; }
:where(.hud2) :is(h1, h2, h3) { margin: 0; font: inherit; }

/* ---------- glass ---------- */
.hud2-glass {
  background: linear-gradient(180deg, rgba(22, 23, 26, 0.66) 0%, rgba(7, 8, 10, 0.78) 100%);
  border: 1px solid var(--hair);
  -webkit-backdrop-filter: blur(${u(10)}) saturate(1.2) brightness(0.9);
  backdrop-filter: blur(${u(10)}) saturate(1.2) brightness(0.9);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 ${u(14)} ${u(40)} rgba(0, 0, 0, 0.32);
}
/* Every blurred panel is a render pass of its own over the scene, each frame. The small round
   buttons and the one-line readouts gain nothing visible from it, so they are plain dark glass. */
.hud2-btn.hud2-glass, .hud2-perf.hud2-glass {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: linear-gradient(180deg, rgba(24, 25, 28, 0.8) 0%, rgba(9, 10, 12, 0.86) 100%);
}
/* the menu panel and the graphics-reset card sit on a scrim that has already blurred the scene */
.hud2-pause__panel.hud2-glass, .hud2-lost__card.hud2-glass {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

/* Solid panels: where the frame budget is tightest, or when the app asks for them. */
${solid('.hud2-glass')} {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: linear-gradient(180deg, rgba(24, 25, 28, 0.9) 0%, rgba(9, 10, 12, 0.94) 100%);
}
${solid('.hud2-dial')} {
  background: radial-gradient(circle at 50% 38%, rgba(30, 31, 34, 0.92) 0%, rgba(12, 13, 15, 0.94) 62%, rgba(6, 7, 9, 0.96) 100%);
}
${solid(':is(.hud2-pause, .hud2-lost)')} {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: rgba(5, 6, 7, 0.76);
}

/* ---------- keycaps ---------- */
.hud2-key {
  display: inline-grid;
  place-items: center;
  min-width: ${u(26)};
  height: ${u(26)};
  padding: 0 ${u(6)};
  border-radius: ${u(7)};
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.11), rgba(255, 255, 255, 0.03));
  box-shadow: inset 0 -1px 0 rgba(0, 0, 0, 0.35), 0 1px 2px rgba(0, 0, 0, 0.28);
  color: var(--ink);
  font-size: ${fs(11, 10.5)};
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1;
}
.hud2-key[data-wide="space"] { min-width: ${u(78)}; font-size: ${fs(10, 10)}; letter-spacing: 0.2em; text-indent: 0.2em; text-transform: uppercase; }
.hud2-key[data-wide="esc"] { min-width: ${u(40)}; font-size: ${fs(10, 10)}; letter-spacing: 0.12em; text-indent: 0.12em; text-transform: uppercase; }
.hud2-key__icon { display: block; width: ${u(14)}; height: ${u(14)}; stroke-width: 2; }
.hud2-keys { display: inline-flex; gap: ${u(4)}; }
.hud2-keys--tee { display: inline-grid; grid-template-columns: repeat(3, auto); grid-template-rows: auto auto; gap: ${u(4)}; }
.hud2-keys--tee [data-slot="top"] { grid-column: 2; grid-row: 1; }
.hud2-keys--tee [data-slot="left"] { grid-column: 1; grid-row: 2; }
.hud2-keys--tee [data-slot="mid"] { grid-column: 2; grid-row: 2; }
.hud2-keys--tee [data-slot="right"] { grid-column: 3; grid-row: 2; }
.hud2-keyset { display: inline-flex; align-items: flex-end; gap: ${u(12)}; }
.hud2-keyset__or { padding-bottom: ${u(6)}; font-size: ${fs(11, 10.5)}; letter-spacing: 0.06em; color: var(--ink-3); }

/* ---------- buttons ---------- */
.hud2-button {
  pointer-events: auto;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: ${u(12)};
  width: 100%;
  height: ${u(52)};
  min-height: 40px;
  padding: 0 ${u(18)};
  border-radius: ${u(14)};
  border: 1px solid var(--hair-2);
  background: rgba(255, 255, 255, 0.045);
  color: var(--ink);
  font-size: ${fs(15, 13)};
  font-weight: 500;
  letter-spacing: 0.01em;
  text-align: left;
  transition: background 150ms ease, border-color 150ms ease, transform 150ms ease;
}
.hud2-button:hover { background: rgba(255, 255, 255, 0.09); border-color: rgba(255, 255, 255, 0.3); }
.hud2-button:active { transform: scale(0.99); }
.hud2-button:focus-visible, .hud2-btn:focus-visible, .hud2-seg__item:focus-visible, .hud2-sound__mute:focus-visible {
  outline: 2px solid var(--gold-hi);
  outline-offset: 2px;
}
.hud2-button--primary {
  border-color: rgba(255, 226, 164, 0.9);
  background: linear-gradient(180deg, #f7cb7a 0%, #e9a940 100%);
  color: #1b1407;
  font-weight: 600;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.45), 0 ${u(8)} ${u(26)} rgba(240, 180, 80, 0.2);
}
.hud2-button--primary:hover { background: linear-gradient(180deg, #fad68f 0%, #eeb450 100%); border-color: #ffe9b8; }
.hud2-button__icon { flex: none; width: ${u(20)}; height: ${u(20)}; min-width: 16px; min-height: 16px; }
.hud2-button__text { flex: 1; }
.hud2-button--primary .hud2-key { border-color: rgba(27, 20, 7, 0.38); background: rgba(27, 20, 7, 0.08); box-shadow: none; color: #1b1407; }

/* ---------- drive layer ---------- */
.hud2-drive { position: absolute; inset: 0; }
/* entering waits a beat for the title to clear; leaving is immediate */
.hud2-drive > * { transition: opacity 520ms ease 260ms, transform 700ms var(--ease) 260ms; }
.hud2[data-drive="off"] .hud2-drive { visibility: hidden; transition: visibility 0s linear 320ms; }
.hud2[data-drive="off"] .hud2-drive > * { opacity: 0; transition: opacity 300ms ease, transform 300ms ease; }
.hud2[data-drive="off"] .hud2-cluster, .hud2[data-drive="off"] .hud2-route { transform: translateY(${u(14)}); }
.hud2[data-drive="off"] .hud2-journey, .hud2[data-drive="off"] .hud2-top { transform: translateY(${u(-10)}); }

/* ---------- speed cluster ---------- */
.hud2-cluster { position: absolute; right: ${u(40)}; bottom: ${u(36)}; width: ${u(248)}; height: ${u(248)}; }
.hud2-dial {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: radial-gradient(circle at 50% 38%, rgba(26, 27, 30, 0.6) 0%, rgba(10, 11, 13, 0.74) 62%, rgba(5, 6, 8, 0.82) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.11), inset 0 0 0 ${u(5)} rgba(255, 255, 255, 0.022), 0 ${u(16)} ${u(44)} rgba(0, 0, 0, 0.36);
}
.hud2-dial__art { position: absolute; inset: 0; display: block; width: 100%; height: 100%; overflow: visible; }
.hud2-dial__track { fill: none; stroke: rgba(255, 255, 255, 0.14); stroke-width: 2.5; }
.hud2-dial__red { fill: none; stroke: var(--red); stroke-width: 2.5; opacity: 0.9; }
.hud2-dial__tick { stroke: rgba(246, 242, 233, 0.24); stroke-width: 1; }
.hud2-dial__tick--major { stroke: rgba(246, 242, 233, 0.56); stroke-width: 1.25; }
.hud2-dial__tick--red { stroke: var(--red); }
.hud2-dial__live { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
.hud2-speed {
  position: absolute;
  left: 0;
  width: 100%;
  top: 26.5%;
  height: 1em;
  contain: strict;
  text-align: center;
  font-size: ${u(80)};
  font-weight: 300;
  letter-spacing: -0.04em;
  line-height: 1;
  white-space: nowrap;
}
.hud2-unit {
  position: absolute;
  left: 0;
  right: 0;
  top: 61.5%;
  text-align: center;
  font-size: ${fs(11, 10.5)};
  font-weight: 600;
  letter-spacing: 0.28em;
  text-indent: 0.28em;
  text-transform: uppercase;
  color: var(--ink-3);
}
.hud2-gear {
  position: absolute;
  left: 50%;
  bottom: ${u(22)};
  display: grid;
  place-items: center;
  width: ${u(38)};
  height: ${u(38)};
  margin-left: ${u(-19)};
  border-radius: ${u(12)};
  border: 1px solid var(--hair-2);
  background: rgba(255, 255, 255, 0.045);
}
.hud2-gear__text { font-size: ${u(22)}; font-weight: 500; line-height: 1; color: var(--ink); transition: color 120ms ease; }
.hud2-gear[data-shift="a"] { animation: hud2-shift-a 280ms ease-out; }
.hud2-gear[data-shift="b"] { animation: hud2-shift-b 280ms ease-out; }
.hud2-dial[data-redline="true"] .hud2-gear { border-color: rgba(255, 92, 61, 0.6); }
.hud2-dial[data-redline="true"] .hud2-gear__text { color: var(--red); }

/* status ledge: docks into the dial's curve with a constant gap */
.hud2-ledge {
  position: absolute;
  right: ${u(208)};
  bottom: ${u(46)};
  height: ${u(40)};
  padding: 0 ${u(58)} 0 ${u(18)};
  display: flex;
  align-items: center;
  gap: ${u(12)};
  overflow: hidden;
  border-radius: ${u(20)} 0 0 ${u(20)};
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  white-space: nowrap;
  -webkit-mask-image: radial-gradient(circle at calc(100% + ${u(84)}) ${u(-38)}, transparent ${u(131)}, #000 calc(${u(131)} + 0.75px));
  mask-image: radial-gradient(circle at calc(100% + ${u(84)}) ${u(-38)}, transparent ${u(131)}, #000 calc(${u(131)} + 0.75px));
}
.hud2-ledge::after {
  content: "";
  position: absolute;
  width: ${u(264)};
  height: ${u(264)};
  left: calc(100% - ${u(48)});
  top: ${u(-170)};
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.13);
  pointer-events: none;
}
.hud2-mode { display: flex; align-items: center; gap: ${u(9)}; font-size: ${fs(11, 10.5)}; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: var(--ink); }
.hud2-mode__mark { flex: none; width: ${u(5)}; height: ${u(5)}; min-width: 4px; min-height: 4px; background: var(--gold); transform: rotate(45deg); }
.hud2-ledge__rule { flex: none; width: 1px; height: ${u(14)}; background: var(--hair-2); }
.hud2-ledge[data-mode="off"] .hud2-mode, .hud2-ledge[data-mode="off"] .hud2-ledge__rule { display: none; }
.hud2-tell {
  padding: ${u(4)} ${u(7)} ${u(4)} ${u(8)};
  border-radius: ${u(6)};
  border: 1px solid rgba(255, 255, 255, 0.13);
  font-size: ${fs(10.5, 10.5)};
  font-weight: 700;
  letter-spacing: 0.14em;
  line-height: 1;
  color: var(--ink-4);
  transition: color 140ms ease, border-color 140ms ease, background 140ms ease;
}
.hud2-tell[data-on="true"] {
  color: var(--gold);
  border-color: rgba(240, 180, 80, 0.6);
  background: rgba(240, 180, 80, 0.1);
  text-shadow: 0 0 ${u(10)} rgba(240, 180, 80, 0.55);
}

/* damage: only present when the car is damaged */
.hud2-damage {
  position: absolute;
  right: ${u(258)};
  bottom: ${u(96)};
  height: ${u(34)};
  padding: 0 ${u(15)};
  display: flex;
  align-items: center;
  gap: ${u(11)};
  border-radius: ${u(17)};
  white-space: nowrap;
  --tone: var(--gold);
  opacity: 0;
  visibility: hidden;
  transform: translateY(${u(8)});
  transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s linear 260ms;
}
.hud2-cluster:not([data-damage="0"]) .hud2-damage { opacity: 1; visibility: visible; transform: none; transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s; }
.hud2-cluster[data-damage="2"] .hud2-damage { --tone: #ff9a4a; }
.hud2-cluster[data-damage="3"] .hud2-damage { --tone: var(--red); border-color: rgba(255, 92, 61, 0.45); }
.hud2-damage__label { font-size: ${fs(10.5, 10.5)}; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: var(--tone); }
.hud2-damage__bar { position: relative; width: ${u(64)}; height: ${u(3)}; min-height: 2px; border-radius: 2px; background: rgba(255, 255, 255, 0.14); overflow: hidden; }
.hud2-damage__fill { position: absolute; inset: 0; background: var(--tone); transform-origin: left center; transform: scaleX(0); transition: transform 300ms ease; }
.hud2-damage__value { min-width: 3.4ch; text-align: right; font-size: ${fs(12.5, 11)}; font-weight: 600; color: var(--ink); }
.hud2-cluster[data-damage="3"] .hud2-damage__label { animation: hud2-warn 1s ease-in-out infinite; }

/* ---------- route card ---------- */
.hud2-route {
  position: absolute;
  left: ${u(40)};
  bottom: ${u(36)};
  width: ${u(232)};
  height: ${u(312)};
  border-radius: ${u(26)};
  overflow: hidden;
}
.hud2-route[data-ready="false"] { display: none; }
.hud2-route__canvas { position: absolute; left: 0; top: 0; display: block; width: 100%; height: calc(100% - ${u(40)}); }
.hud2-route::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  bottom: ${u(40)};
  background: radial-gradient(115% 85% at 50% 74%, rgba(0, 0, 0, 0) 52%, rgba(0, 0, 0, 0.26) 100%);
  pointer-events: none;
}
.hud2-route__foot {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: ${u(40)};
  padding: 0 ${u(18)} ${u(1)} ${u(20)};
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-top: 1px solid var(--hair);
  background: rgba(255, 255, 255, 0.022);
  white-space: nowrap;
}
.hud2-route__label { font-size: ${fs(10.5, 10.5)}; font-weight: 700; letter-spacing: 0.24em; text-transform: uppercase; color: var(--ink-3); }
.hud2-route__value { font-size: ${fs(12, 11)}; font-weight: 500; letter-spacing: 0.02em; color: var(--ink-3); }
.hud2-route__driven { font-weight: 600; color: var(--ink); }

/* ---------- journey chip ---------- */
.hud2-journey {
  position: absolute;
  left: ${u(40)};
  top: ${u(32)};
  min-width: ${u(300)};
  max-width: ${u(460)};
  padding: ${u(14)} ${u(22)} ${u(19)};
  border-radius: ${u(20)};
}
.hud2-journey[data-ready="false"] { display: none; }
.hud2-journey__head { display: flex; align-items: center; }
.hud2-journey__label { font-size: ${fs(10.5, 10.5)}; font-weight: 700; letter-spacing: 0.24em; text-transform: uppercase; color: var(--gold); }
.hud2-journey__row { display: flex; align-items: baseline; justify-content: space-between; gap: ${u(30)}; margin-top: ${u(6)}; }
.hud2-journey__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: ${fs(18, 14)}; font-weight: 500; letter-spacing: 0.005em; }
.hud2-journey__dist { flex: none; white-space: nowrap; }
.hud2-journey__value { font-size: ${fs(18, 14)}; font-weight: 400; }
.hud2-journey__unit { margin-left: ${u(4)}; font-size: ${fs(11.5, 10.5)}; font-weight: 600; letter-spacing: 0.08em; color: var(--ink-3); }
.hud2-journey__line { position: relative; height: 2px; margin-top: ${u(14)}; border-radius: 1px; background: rgba(255, 255, 255, 0.13); }
.hud2-journey__fill { position: absolute; inset: 0; border-radius: 1px; background: linear-gradient(90deg, rgba(240, 180, 80, 0.4), var(--gold)); transform-origin: left center; transform: scaleX(0); will-change: transform; }
.hud2-journey__rail { position: absolute; inset: 0; will-change: transform; }
.hud2-journey__marks { position: absolute; inset: 0; }
.hud2-journey__mark {
  position: absolute;
  top: 50%;
  width: ${u(6)};
  height: ${u(6)};
  min-width: 5px;
  min-height: 5px;
  background: #17181b;
  border: 1px solid rgba(246, 242, 233, 0.5);
  transform: translate(-50%, -50%) rotate(45deg);
  transition: background 300ms ease, border-color 300ms ease;
}
.hud2-journey__mark[data-state="passed"] { background: var(--gold); border-color: var(--gold); }
.hud2-journey__mark[data-state="next"] { border-color: var(--gold); box-shadow: 0 0 0 ${u(2.5)} rgba(240, 180, 80, 0.2); }
.hud2-journey__head-dot {
  position: absolute;
  left: 0;
  top: 50%;
  width: ${u(7)};
  height: ${u(7)};
  min-width: 6px;
  min-height: 6px;
  border-radius: 50%;
  background: #fffaf0;
  box-shadow: 0 0 ${u(9)} rgba(240, 180, 80, 0.95);
  transform: translate(-50%, -50%);
}

/* ---------- top right: buttons and performance line ---------- */
.hud2-top { position: absolute; right: ${u(40)}; top: ${u(32)}; display: flex; flex-direction: column; align-items: flex-end; gap: ${u(10)}; }
.hud2-top__buttons { display: flex; gap: ${u(10)}; }
.hud2-btn {
  pointer-events: auto;
  cursor: pointer;
  display: grid;
  place-items: center;
  width: ${u(44)};
  height: ${u(44)};
  min-width: 36px;
  min-height: 36px;
  padding: 0;
  border-radius: 50%;
  color: var(--ink);
  transition: border-color 150ms ease, transform 150ms ease, color 150ms ease;
}
.hud2-btn:hover { border-color: rgba(255, 255, 255, 0.3); }
.hud2-btn:active { transform: scale(0.94); }
.hud2-icon { display: block; width: ${u(22)}; height: ${u(22)}; min-width: 18px; min-height: 18px; }
[data-muted] > [data-when="off"] { display: none; }
[data-muted="true"] > [data-when="on"] { display: none; }
[data-muted="true"] > [data-when="off"] { display: block; }
.hud2-btn[data-muted="true"] { color: var(--ink-2); }
.hud2-perf {
  display: flex;
  align-items: center;
  gap: ${u(9)};
  height: ${u(28)};
  min-height: 24px;
  padding: 0 ${u(14)};
  border-radius: ${u(14)};
  font-size: ${fs(11, 10.5)};
  font-weight: 500;
  letter-spacing: 0.02em;
  color: var(--ink-2);
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  transform: translateY(${u(-4)});
  transition: opacity 200ms ease, transform 260ms var(--ease), visibility 0s linear 200ms;
}
.hud2-perf[data-visible="true"] { opacity: 1; visibility: visible; transform: none; transition: opacity 200ms ease, transform 260ms var(--ease), visibility 0s; }
.hud2-perf__sep { width: 2px; height: 2px; border-radius: 50%; background: var(--ink-dim); }
.hud2-perf__fps { font-weight: 600; color: var(--ink); }
.hud2-perf__fps[data-grade="ok"] { color: var(--gold); }
.hud2-perf__fps[data-grade="slow"] { color: var(--red); }

/* ---------- transient layer ---------- */
.hud2-transient { position: absolute; inset: 0; }
/* nothing but flash messages shows through the title screen (opacity, so entrances still animate) */
.hud2[data-screen="title"] .hud2-transient > :not(.hud2-flash) { opacity: 0; }
/* with the HUD hidden (H, or the app) the hint and the place-name card go too; messages stay */
.hud2[data-drive="off"] :is(.hud2-hint, .hud2-reveal) { visibility: hidden; }
.hud2-flash {
  position: absolute;
  top: ${u(34)};
  left: 50%;
  display: flex;
  align-items: center;
  gap: ${u(11)};
  height: ${u(40)};
  min-height: 32px;
  padding: 0 ${u(22)} 0 ${u(18)};
  border-radius: ${u(20)};
  max-width: calc(100vw - ${u(1080)});
  font-size: ${fs(13.5, 12)};
  font-weight: 500;
  letter-spacing: 0.02em;
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  transform: translate(-50%, ${u(-8)});
  transition: opacity 220ms ease, transform 300ms var(--ease), visibility 0s linear 220ms;
}
.hud2-flash__text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.hud2-flash::before { content: ""; flex: none; width: ${u(5)}; height: ${u(5)}; min-width: 4px; min-height: 4px; background: var(--gold); transform: rotate(45deg); }
.hud2-flash[data-visible="true"] { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 220ms ease, transform 300ms var(--ease), visibility 0s; }

.hud2-reveal {
  position: absolute;
  top: ${u(118)};
  left: 50%;
  text-align: center;
  opacity: 0;
  transform: translate(-50%, ${u(8)});
  transition: opacity 700ms ease, transform 1100ms var(--ease);
}
.hud2-reveal[data-visible="true"] { opacity: 1; transform: translate(-50%, 0); }
.hud2-reveal { isolation: isolate; }
.hud2-reveal::before {
  content: "";
  position: absolute;
  z-index: -1;
  left: 50%;
  top: 46%;
  width: 170%;
  height: 360%;
  transform: translate(-50%, -50%);
  background: radial-gradient(closest-side, rgba(6, 7, 8, 0.62) 0%, rgba(6, 7, 8, 0.4) 50%, rgba(6, 7, 8, 0) 100%);
  pointer-events: none;
}
.hud2-reveal__name {
  font-size: ${fs(27, 18)};
  font-weight: 400;
  letter-spacing: 0.36em;
  text-indent: 0.36em;
  text-transform: uppercase;
  white-space: nowrap;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5), 0 2px ${u(26)} rgba(0, 0, 0, 0.6);
}
.hud2-reveal__rule {
  display: block;
  width: ${u(72)};
  height: ${u(5)};
  min-height: 4px;
  margin: ${u(15)} auto 0;
  border-top: 1px solid var(--gold);
  border-bottom: 1px solid var(--gold);
  filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.5));
}

.hud2-recover {
  position: absolute;
  top: 23%;
  left: 50%;
  overflow: hidden;
  padding: ${u(15)} ${u(26)} ${u(17)};
  border-radius: ${u(18)};
  opacity: 0;
  visibility: hidden;
  transform: translate(-50%, ${u(10)});
  transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s linear 260ms;
}
.hud2-recover[data-visible="true"] { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 260ms ease, transform 360ms var(--ease), visibility 0s; }
.hud2-recover__row { display: flex; align-items: center; gap: ${u(18)}; font-size: ${fs(15, 12.5)}; white-space: nowrap; }
.hud2-recover__lead { display: flex; align-items: baseline; gap: ${u(9)}; }
.hud2-recover__count { min-width: 1.1ch; text-align: center; font-size: ${fs(28, 20)}; font-weight: 300; line-height: 1; color: var(--gold); }
.hud2-recover__unit { margin-left: ${u(-5)}; color: var(--ink-2); }
.hud2-recover__rule { flex: none; width: 1px; height: ${u(22)}; background: var(--hair-2); }
.hud2-recover__tail { display: flex; align-items: center; gap: ${u(9)}; color: var(--ink-2); }
.hud2-recover__bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: rgba(255, 255, 255, 0.08); }
.hud2-recover__fill { position: absolute; inset: 0; background: var(--gold); transform-origin: left center; }

.hud2-hint {
  position: absolute;
  left: calc(50% - ${u(133)});
  bottom: ${u(40)};
  display: flex;
  align-items: center;
  gap: ${u(22)};
  max-width: calc(100vw - ${u(870)});
  padding: ${u(12)} ${u(20)};
  border-radius: ${u(22)};
  opacity: 0;
  visibility: hidden;
  transform: translate(-50%, ${u(10)});
  transition: opacity 400ms ease, transform 500ms var(--ease), visibility 0s linear 400ms;
}
.hud2-hint[data-visible="true"] { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 400ms ease 650ms, transform 500ms var(--ease) 650ms, visibility 0s; }
.hud2-hint__item { display: flex; align-items: center; gap: ${u(10)}; white-space: nowrap; }
.hud2-hint__label { font-size: ${fs(12.5, 11)}; color: var(--ink-2); }

/* ---------- title and loading ---------- */
.hud2-title { position: absolute; inset: 0; opacity: 0; visibility: hidden; transition: opacity 420ms ease, visibility 0s linear 420ms; }
.hud2-title:not([data-state="hidden"]) { opacity: 1; visibility: visible; transition: opacity 300ms ease, visibility 0s; }
.hud2-title[data-state="ready"] { pointer-events: auto; cursor: pointer; }
.hud2-title__veil {
  position: absolute;
  inset: 0;
  background: radial-gradient(85% 120% at 16% 40%, #201d17 0%, #110f0d 46%, #070707 100%);
  transition: opacity 1600ms ease;
}
.hud2-title[data-veil="off"] .hud2-title__veil { opacity: 0; }
/* key art behind the loading screen: a still of the game, toned down so the type stays in charge */
.hud2-title__art { position: absolute; inset: 0; display: block; width: 100%; height: 100%; object-fit: cover; opacity: 0; filter: saturate(0.92) brightness(0.9); transition: opacity 900ms ease; }
.hud2-title__art[data-loaded="true"] { opacity: 1; }
.hud2-title__veil[data-art="true"]::after { content: ""; position: absolute; inset: 0; background: radial-gradient(120% 90% at 66% 46%, rgba(5, 6, 7, 0) 30%, rgba(5, 6, 7, 0.5) 100%); pointer-events: none; }
.hud2-title__veil[data-art="true"] .hud2-sketch { z-index: 1; opacity: 0.6; }
.hud2-sketch { position: absolute; right: ${u(40)}; top: 0; display: block; width: 52%; height: 100%; overflow: visible; }
.hud2-sketch__outer, .hud2-sketch__inner { fill: none; stroke-linecap: butt; stroke-linejoin: round; }
.hud2-sketch__outer { stroke: #fff; stroke-width: 8.6; }
.hud2-sketch__inner { stroke: #000; stroke-width: 5.6; }
.hud2-sketch__drawn { stroke-dasharray: 0 2; transition: stroke-dasharray 500ms ease-out; }
.hud2-sketch__marker { fill: var(--gold-hi); opacity: 0; transition: transform 500ms ease-out, opacity 300ms ease; }
.hud2-title__scrim {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(90deg, rgba(5, 6, 7, 0.88) 0%, rgba(5, 6, 7, 0.74) 26%, rgba(5, 6, 7, 0.44) 50%, rgba(5, 6, 7, 0.12) 68%, rgba(5, 6, 7, 0) 82%),
    linear-gradient(0deg, rgba(5, 6, 7, 0.74) 0%, rgba(5, 6, 7, 0) 38%),
    linear-gradient(180deg, rgba(5, 6, 7, 0.42) 0%, rgba(5, 6, 7, 0) 20%);
}
.hud2-title__body { position: absolute; left: ${u(104)}; top: 26.5%; max-width: calc(100vw - ${u(208)}); }
.hud2-mark { display: inline-block; max-width: 100%; }
.hud2-mark__word { margin: 0; }
/* the title drawn in the game's own letters: --w is the word's width in units of a 100-unit cap height */
.hud2-mark__art {
  display: block;
  width: calc(var(--u) * 0.68 * var(--w, 900));
  max-width: 100%;
  height: auto;
  overflow: visible;
  filter: drop-shadow(0 2px ${u(16)} rgba(0, 0, 0, 0.42));
}
.hud2-mark__glyph { fill: none; stroke: #faf6ec; stroke-width: 5; stroke-linecap: butt; stroke-linejoin: miter; stroke-miterlimit: 2; }
.hud2-title:not([data-state="hidden"]) .hud2-mark__art .hud2-mark__letter { animation: hud2-rise-art 900ms var(--ease) both; animation-delay: calc(var(--i) * 55ms + 80ms); }
/* a title with characters the alphabet lacks is set as text instead */
.hud2-mark__word[data-face="text"] {
  display: flex;
  font-size: min(${u(92)}, calc((100vw - ${u(208)}) / (var(--n, 8) * 1.02 + 1)));
  font-weight: 200;
  letter-spacing: 0.3em;
  line-height: 1;
  text-transform: uppercase;
  white-space: nowrap;
  color: #faf6ec;
  text-shadow: 0 2px ${u(40)} rgba(0, 0, 0, 0.45);
}
.hud2-mark__word[data-face="text"] .hud2-mark__letter { display: inline-block; }
.hud2-title:not([data-state="hidden"]) .hud2-mark__word[data-face="text"] .hud2-mark__letter { animation: hud2-rise 900ms var(--ease) both; animation-delay: calc(var(--i) * 55ms + 80ms); }
.hud2-turn { position: relative; height: ${u(46)}; min-height: 34px; margin-top: ${u(28)}; }
.hud2-turn__art { position: absolute; inset: 0; display: block; width: 100%; height: 100%; overflow: visible; }
.hud2-turn__track, .hud2-turn__fill, .hud2-turn__back { fill: none; stroke-width: clamp(1px, ${u(1.3)}, 2.6px); }
.hud2-turn__track { stroke: rgba(255, 255, 255, 0.17); }
.hud2-turn__fill { stroke: var(--gold); stroke-dasharray: 0 2; transition: stroke-dasharray 500ms ease-out; }
.hud2-turn[data-done="true"] .hud2-turn__fill { transition: stroke-dasharray 800ms cubic-bezier(0.5, 0, 0.2, 1); }
.hud2-turn__back { stroke-dasharray: 1 2; stroke-dashoffset: 1; }
.hud2-turn[data-done="true"] .hud2-turn__back { stroke-dashoffset: 0; transition: stroke-dashoffset 800ms cubic-bezier(0.3, 0.6, 0.2, 1) 620ms; }
.hud2-mark__tagline {
  position: absolute;
  left: 0;
  bottom: ${u(-4)};
  font-size: ${fs(13, 11)};
  font-weight: 500;
  letter-spacing: 0.48em;
  line-height: 1;
  text-transform: uppercase;
  white-space: nowrap;
  color: var(--ink-2);
}
.hud2-title__status { position: relative; height: ${u(60)}; margin-top: ${u(64)}; }
.hud2-load, .hud2-prompt, .hud2-error { position: absolute; left: 0; top: 0; opacity: 0; visibility: hidden; transition: opacity 360ms ease, visibility 0s linear 360ms; }
.hud2-title[data-state="loading"] .hud2-load,
.hud2-title[data-state="ready"] .hud2-prompt,
.hud2-title[data-state="error"] .hud2-error { opacity: 1; visibility: visible; transition: opacity 500ms ease, visibility 0s; }
.hud2-title[data-state="ready"] .hud2-prompt { transition-delay: 700ms, 0s; }
.hud2-load { display: flex; align-items: baseline; gap: ${u(14)}; font-size: ${fs(13.5, 12)}; white-space: nowrap; color: var(--ink-2); }
.hud2-load__pct { min-width: 3.6ch; font-weight: 600; color: var(--ink); }
.hud2-prompt { display: flex; align-items: center; gap: ${u(15)}; font-size: ${fs(14, 12)}; font-weight: 600; letter-spacing: 0.32em; text-transform: uppercase; white-space: nowrap; color: var(--ink); }
.hud2-prompt__mark { flex: none; width: ${u(7)}; height: ${u(7)}; min-width: 6px; min-height: 6px; background: var(--gold); transform: rotate(45deg); box-shadow: 0 0 ${u(14)} rgba(240, 180, 80, 0.85); }
.hud2-title[data-state="ready"] .hud2-prompt__text { animation: hud2-breathe 2.8s ease-in-out 1.4s infinite; }
.hud2-error { display: flex; flex-direction: column; align-items: flex-start; gap: ${u(16)}; max-width: ${u(560)}; }
.hud2-error__text { font-size: ${fs(14.5, 13)}; line-height: 1.5; color: #f6d9cf; -webkit-user-select: text; user-select: text; }
.hud2-error .hud2-button { width: auto; height: ${u(44)}; padding: 0 ${u(28)}; }
.hud2-title__controls {
  position: absolute;
  left: ${u(104)};
  right: ${u(104)};
  bottom: ${u(60)};
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: ${u(22)} ${u(42)};
  padding-top: ${u(26)};
}
.hud2-title__controls::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  width: min(100%, ${u(900)});
  height: 1px;
  background: linear-gradient(90deg, rgba(255, 255, 255, 0.22), rgba(255, 255, 255, 0.08) 60%, rgba(255, 255, 255, 0));
}
.hud2-ctl { display: flex; flex-direction: column; align-items: flex-start; gap: ${u(12)}; }
.hud2-ctl__label { font-size: ${fs(11, 10.5)}; font-weight: 600; letter-spacing: 0.24em; text-transform: uppercase; color: var(--ink-3); }
.hud2-title:not([data-state="hidden"]) .hud2-title__controls { animation: hud2-fade 900ms ease 500ms both; }

/* ---------- pause menu ---------- */
.hud2-pause {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgba(5, 6, 7, 0.48);
  -webkit-backdrop-filter: blur(${u(14)}) saturate(1.1);
  backdrop-filter: blur(${u(14)}) saturate(1.1);
  opacity: 0;
  visibility: hidden;
  transition: opacity 240ms ease, visibility 0s linear 240ms;
}
.hud2-pause[data-visible="true"] { pointer-events: auto; opacity: 1; visibility: visible; transition: opacity 240ms ease, visibility 0s; }
.hud2-pause__panel {
  width: min(${u(880)}, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  overflow: auto;
  padding: ${u(40)} ${u(46)} ${u(30)};
  border-radius: ${u(28)};
  background: linear-gradient(180deg, rgba(26, 27, 30, 0.8) 0%, rgba(9, 10, 12, 0.88) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 ${u(30)} ${u(90)} rgba(0, 0, 0, 0.5);
  transform: translateY(${u(12)}) scale(0.985);
  transition: transform 360ms var(--ease);
}
.hud2-pause[data-visible="true"] .hud2-pause__panel { transform: none; }
.hud2-pause__head { display: flex; align-items: baseline; justify-content: space-between; gap: ${u(24)}; margin-bottom: ${u(32)}; }
.hud2-pause__title { font-size: ${fs(36, 24)}; font-weight: 300; letter-spacing: -0.012em; line-height: 1; }
.hud2-pause__brand { display: flex; align-items: center; gap: ${u(12)}; font-size: ${fs(11.5, 10.5)}; font-weight: 600; letter-spacing: 0.44em; text-transform: uppercase; color: var(--ink-3); }
.hud2-pause__brand-mark, .hud2-lost__mark { flex: none; display: block; width: ${u(22)}; height: ${u(5)}; min-height: 4px; border-top: 1px solid var(--gold); border-bottom: 1px solid var(--gold); }
.hud2-pause__cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: ${u(52)}; }
.hud2-pause__main { display: flex; flex-direction: column; justify-content: space-between; }
.hud2-pause__actions { display: flex; flex-direction: column; gap: ${u(10)}; }
.hud2-pause__pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: ${u(10)}; }
/* the drive so far: three figures between hairlines */
.hud2-trip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: ${u(14)};
  margin-top: ${u(24)};
  padding: ${u(17)} ${u(2)} ${u(18)};
  border-top: 1px solid var(--hair);
  border-bottom: 1px solid var(--hair);
}
.hud2-trip__figure { margin-top: ${u(8)}; white-space: nowrap; line-height: 1; }
.hud2-trip__value { font-size: ${fs(21, 16)}; font-weight: 400; letter-spacing: -0.005em; color: var(--ink); }
.hud2-trip__unit { margin-left: ${u(5)}; font-size: ${fs(11.5, 10.5)}; font-weight: 600; letter-spacing: 0.06em; color: var(--ink-3); }
.hud2-trip__unit:empty { display: none; }
.hud2-pause__settings { display: flex; flex-direction: column; gap: ${u(15)}; margin-top: ${u(24)}; }
.hud2-field { display: grid; grid-template-columns: max(${u(90)}, 78px) minmax(0, 1fr); align-items: center; gap: ${u(14)}; }
.hud2-field__label, .hud2-pause__heading, .hud2-trip__label { font-size: ${fs(11, 10.5)}; font-weight: 600; letter-spacing: 0.24em; text-transform: uppercase; color: var(--ink-3); }
.hud2-seg { display: flex; padding: ${u(3)}; border-radius: ${u(12)}; border: 1px solid var(--hair); background: rgba(0, 0, 0, 0.26); }
.hud2-seg__item {
  pointer-events: auto;
  cursor: pointer;
  flex: 1;
  height: ${u(34)};
  min-height: 28px;
  padding: 0 ${u(6)};
  border: 0;
  border-radius: ${u(9)};
  background: transparent;
  color: var(--ink-2);
  font-size: ${fs(12.5, 11.5)};
  font-weight: 500;
  transition: background 150ms ease, color 150ms ease, box-shadow 150ms ease;
}
.hud2 .hud2-seg__item { color: var(--ink-2); }
.hud2 .hud2-seg__item:hover { color: var(--ink); }
.hud2 .hud2-seg__item[aria-checked="true"] { background: rgba(255, 255, 255, 0.1); color: var(--gold); box-shadow: inset 0 0 0 1px rgba(240, 180, 80, 0.4); }
.hud2-sound { display: flex; align-items: center; gap: ${u(13)}; }
.hud2-sound__mute {
  pointer-events: auto;
  cursor: pointer;
  flex: none;
  display: grid;
  place-items: center;
  width: ${u(40)};
  height: ${u(40)};
  min-width: 32px;
  min-height: 32px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--hair-2);
  background: rgba(255, 255, 255, 0.045);
  transition: border-color 150ms ease, background 150ms ease;
}
.hud2-sound__mute:hover { border-color: rgba(255, 255, 255, 0.3); background: rgba(255, 255, 255, 0.09); }
.hud2-sound__mute .hud2-icon { width: ${u(20)}; height: ${u(20)}; min-width: 16px; min-height: 16px; }
.hud2 .hud2-sound__mute[data-muted="true"] { color: var(--ink-3); }
.hud2-slider {
  pointer-events: auto;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
  flex: 1;
  min-width: 0;
  height: ${u(24)};
  min-height: 20px;
  margin: 0;
  background: transparent;
  --v: 80%;
}
.hud2-slider:focus { outline: none; }
.hud2-slider::-webkit-slider-runnable-track { height: 2px; border-radius: 1px; background: linear-gradient(90deg, var(--gold) var(--v), rgba(255, 255, 255, 0.17) var(--v)); }
.hud2-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: ${u(14)};
  height: ${u(14)};
  min-width: 12px;
  min-height: 12px;
  margin-top: calc(1px - max(6px, ${u(7)}));
  border: 0;
  border-radius: 50%;
  background: #fffaf0;
  box-shadow: 0 0 0 ${u(4)} rgba(240, 180, 80, 0.2), 0 1px 4px rgba(0, 0, 0, 0.5);
}
.hud2-pause[data-nav="keys"] .hud2-slider:focus::-webkit-slider-thumb { box-shadow: 0 0 0 ${u(5)} rgba(240, 180, 80, 0.55), 0 1px 4px rgba(0, 0, 0, 0.5); }
.hud2-pause[data-nav="keys"] .hud2-slider:focus::-moz-range-thumb { box-shadow: 0 0 0 ${u(5)} rgba(240, 180, 80, 0.55); }
/* In the menu the ring follows how it is being worked, not the browser's guess: shown for the
   keyboard and the gamepad (which the browser cannot see), hidden for the pointer. */
.hud2-pause[data-nav="pointer"] :is(.hud2-button, .hud2-seg__item, .hud2-sound__mute):focus-visible { outline: none; }
.hud2-pause[data-nav="keys"] :is(.hud2-button, .hud2-seg__item, .hud2-sound__mute):focus { outline: 2px solid var(--gold-hi); outline-offset: 2px; }
.hud2-slider::-moz-range-track { height: 2px; border-radius: 1px; background: linear-gradient(90deg, var(--gold) var(--v), rgba(255, 255, 255, 0.17) var(--v)); }
.hud2-slider::-moz-range-thumb { width: ${u(14)}; height: ${u(14)}; border: 0; border-radius: 50%; background: #fffaf0; box-shadow: 0 0 0 ${u(4)} rgba(240, 180, 80, 0.2); }
.hud2-sound__value { min-width: 3ch; text-align: right; font-size: ${fs(12.5, 11.5)}; color: var(--ink-2); }
.hud2-pause__heading { margin-bottom: ${u(16)}; }
.hud2-pause__controls { display: flex; flex-direction: column; gap: ${u(7)}; margin: 0; padding: 0; list-style: none; }
.hud2-pause__control { display: flex; align-items: center; justify-content: space-between; gap: ${u(16)}; min-height: ${u(26)}; }
.hud2-pause__control-label { font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.hud2-pause__note { margin: ${u(28)} 0 0; padding-top: ${u(17)}; border-top: 1px solid var(--hair); font-size: ${fs(12, 11)}; line-height: 1.5; color: var(--ink-3); }
/* the game mode, under the two buttons */
.hud2-pause__mode { margin-top: ${u(16)}; }
/* steering: a heading and three rows of label, control and value */
.hud2-steer { display: flex; flex-direction: column; gap: ${u(9)}; margin-top: ${u(24)}; padding-top: ${u(18)}; border-top: 1px solid var(--hair); }
.hud2-steer__heading { margin-bottom: ${u(2)}; }
.hud2-steer__row { display: grid; grid-template-columns: max(${u(132)}, 112px) minmax(0, 1fr) 3ch; align-items: center; gap: ${u(14)}; min-height: ${u(30)}; }
.hud2-steer__row--switch { grid-template-columns: max(${u(132)}, 112px) minmax(0, 1fr); }
.hud2-steer__label { font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.hud2-steer__value { text-align: right; font-size: ${fs(12.5, 11.5)}; color: var(--ink-2); font-variant-numeric: tabular-nums; }
.hud2-pause__legend { margin: ${u(16)} 0 0; font-size: ${fs(12, 11)}; line-height: 1.5; color: var(--ink-3); }
.hud2-pause .hud2-keyset { align-items: center; gap: ${u(8)}; }
.hud2-pause .hud2-keyset__or { padding: 0; }

/* ---------- device lost ---------- */
.hud2-lost {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  cursor: pointer;
  background: rgba(5, 6, 7, 0.6);
  -webkit-backdrop-filter: blur(${u(12)});
  backdrop-filter: blur(${u(12)});
  opacity: 0;
  visibility: hidden;
  transition: opacity 300ms ease, visibility 0s linear 300ms;
}
.hud2-lost[data-visible="true"] { pointer-events: auto; opacity: 1; visibility: visible; transition: opacity 300ms ease, visibility 0s; }
.hud2-lost__card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: ${u(14)};
  max-width: min(${u(560)}, calc(100vw - 32px));
  padding: ${u(38)} ${u(44)} ${u(36)};
  border-radius: ${u(26)};
  text-align: center;
  background: linear-gradient(180deg, rgba(26, 27, 30, 0.8) 0%, rgba(9, 10, 12, 0.88) 100%);
}
.hud2-lost__mark { margin-bottom: ${u(6)}; }
.hud2-lost__title { font-size: ${fs(20, 15)}; font-weight: 500; letter-spacing: 0.005em; }
.hud2-lost__sub { font-size: ${fs(13.5, 12)}; color: var(--ink-2); }
.hud2-lost .hud2-button { width: auto; height: ${u(46)}; margin-top: ${u(10)}; padding: 0 ${u(32)}; }

/* ---------- motion ---------- */
@keyframes hud2-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
@keyframes hud2-shift-a { from { transform: scale(1.14); border-color: rgba(240, 180, 80, 0.9); background: rgba(240, 180, 80, 0.2); } to { transform: none; } }
@keyframes hud2-shift-b { from { transform: scale(1.14); border-color: rgba(240, 180, 80, 0.9); background: rgba(240, 180, 80, 0.2); } to { transform: none; } }
@keyframes hud2-warn { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
@keyframes hud2-rise { from { opacity: 0; transform: translateY(0.14em); } to { opacity: 1; transform: none; } }
@keyframes hud2-rise-art { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: none; } }
@keyframes hud2-fade { from { opacity: 0; } to { opacity: 1; } }

/* ---------- small windows ---------- */
@media (max-width: 900px), (max-height: 520px) {
  .hud2-pause__cols { grid-template-columns: minmax(0, 1fr); }
  .hud2-pause__side { display: none; }
  .hud2-title__controls { gap: ${u(16)} ${u(26)}; }
}
/* below this width the interface stops shrinking, so the top row has no room left for messages */
/* laptop windows: the whole menu, its last line too, without scrolling */
@media (max-height: 860px) and (min-width: 901px) {
  .hud2-pause__panel { padding-top: ${u(28)}; padding-bottom: ${u(20)}; }
  .hud2-pause__head { margin-bottom: ${u(20)}; }
  .hud2-pause__note { margin-top: ${u(16)}; padding-top: ${u(12)}; }
}
@media (max-width: 1250px) {
  .hud2-flash { top: ${u(140)}; max-width: calc(100vw - ${u(80)}); }
  .hud2-reveal { top: ${u(204)}; }
}
@media (max-width: 680px) {
  .hud2-ledge, .hud2-damage { display: none; }
  .hud2-journey { min-width: 0; max-width: calc(100vw - ${u(190)}); }
  .hud2-hint { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .hud2, .hud2 *, .hud2 *::before, .hud2 *::after {
    animation: none !important;
    transition-duration: 0.01ms !important;
    transition-delay: 0s !important;
  }
}
`;
