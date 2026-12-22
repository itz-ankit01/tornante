/**
 * HUD stylesheet, injected once. Minimal, glassy, with system typography (SF Pro on macOS)
 * and tabular numerals so readouts don't jitter.
 */
export const HUD_STYLE_ID = 'strada-hud-style';

export const HUD_CSS = `
.strada-hud, .strada-hud * { box-sizing: border-box; }
.strada-hud {
  --hud-text: #f4f1e8;
  --hud-muted: rgba(244, 241, 232, 0.62);
  --hud-faint: rgba(244, 241, 232, 0.38);
  --hud-glass: rgba(16, 20, 17, 0.34);
  --hud-glass-strong: rgba(12, 15, 13, 0.62);
  --hud-line: rgba(255, 255, 255, 0.13);
  --hud-accent: #d9b766;
  --hud-good: #a6d67f;
  --hud-ok: #e9c45e;
  --hud-slow: #ec7a62;
  position: fixed;
  inset: 0;
  z-index: 20;
  pointer-events: none;
  color: var(--hud-text);
  font-family: "SF Pro Display", -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}
.strada-hud__glass {
  background: var(--hud-glass);
  border: 1px solid var(--hud-line);
  border-radius: 14px;
  -webkit-backdrop-filter: blur(16px) saturate(1.35);
  backdrop-filter: blur(16px) saturate(1.35);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
}
.strada-hud__drive { position: absolute; inset: 0; transition: opacity 260ms ease; }
.strada-hud__drive[data-hidden="true"] { opacity: 0; }

/* top-left: wordmark and state chips */
.strada-hud__top-left { position: absolute; top: 18px; left: 20px; display: flex; flex-direction: column; gap: 10px; }
.strada-hud__brand { font-size: 12px; font-weight: 600; letter-spacing: 0.42em; color: var(--hud-muted); text-shadow: 0 1px 8px rgba(0,0,0,0.35); }
.strada-hud__chips { display: flex; gap: 8px; flex-wrap: wrap; }
.strada-hud__chip { display: inline-flex; align-items: center; gap: 7px; padding: 6px 11px; font-size: 12px; font-weight: 500; letter-spacing: 0.02em; border-radius: 999px; }
.strada-hud__dot { width: 7px; height: 7px; border-radius: 50%; background: var(--hud-faint); transition: background 200ms ease, box-shadow 200ms ease; }
.strada-hud__chip[data-on="true"] .strada-hud__dot { background: var(--hud-accent); box-shadow: 0 0 10px rgba(217, 183, 102, 0.75); }

/* top-right: performance */
.strada-hud__perf { position: absolute; top: 16px; right: 18px; padding: 9px 13px; min-width: 176px; font-size: 11.5px; line-height: 1.55; text-align: right; }
.strada-hud__perf-main { font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }
.strada-hud__perf-main [data-grade="good"] { color: var(--hud-good); }
.strada-hud__perf-main [data-grade="ok"] { color: var(--hud-ok); }
.strada-hud__perf-main [data-grade="slow"] { color: var(--hud-slow); }
.strada-hud__perf-sub { color: var(--hud-muted); }

/* bottom-left: speed */
.strada-hud__speed { position: absolute; left: 22px; bottom: 20px; padding: 12px 18px 12px 16px; display: flex; align-items: baseline; gap: 8px; }
.strada-hud__speed-value { font-size: 54px; font-weight: 250; letter-spacing: -0.02em; line-height: 1; min-width: 2.2ch; text-align: right; }
.strada-hud__speed-unit { font-size: 12px; font-weight: 600; letter-spacing: 0.16em; color: var(--hud-muted); text-transform: uppercase; }

/* flash */
.strada-hud__flash { position: absolute; top: 22px; left: 50%; transform: translate(-50%, -8px); padding: 9px 18px; font-size: 14px; font-weight: 500; letter-spacing: 0.01em; border-radius: 999px; opacity: 0; transition: opacity 220ms ease, transform 220ms ease; white-space: nowrap; }
.strada-hud__flash[data-visible="true"] { opacity: 1; transform: translate(-50%, 0); }

/* first-run controls hint */
.strada-hud__hint { position: absolute; left: 50%; bottom: 26px; transform: translate(-50%, 10px); padding: 14px 18px 12px; opacity: 0; transition: opacity 400ms ease, transform 400ms ease; max-width: calc(100vw - 32px); }
.strada-hud__hint[data-visible="true"] { opacity: 1; transform: translate(-50%, 0); }
.strada-hud__hint-title { font-size: 11px; font-weight: 600; letter-spacing: 0.24em; text-transform: uppercase; color: var(--hud-muted); margin-bottom: 9px; text-align: center; }
.strada-hud__hint-grid { display: grid; grid-template-columns: repeat(3, auto); gap: 7px 20px; }
.strada-hud__hint-item { display: flex; align-items: center; gap: 9px; font-size: 12.5px; white-space: nowrap; }
.strada-hud__key { display: inline-block; min-width: 24px; padding: 2px 7px; text-align: center; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid rgba(255,255,255,0.22); background: rgba(255,255,255,0.08); color: var(--hud-text); }
.strada-hud__hint-action { color: var(--hud-muted); }

/* overlays: loading, device lost */
.strada-hud__overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: auto; transition: opacity 600ms ease; }
.strada-hud__overlay[data-hidden="true"] { opacity: 0; pointer-events: none; }
.strada-hud__loading { background: radial-gradient(120% 90% at 50% 8%, #2f3f22 0%, #1a2414 45%, #0c110a 100%); }
.strada-hud__loading-inner { width: min(420px, calc(100vw - 48px)); text-align: center; }
.strada-hud__wordmark { font-size: clamp(40px, 7vw, 64px); font-weight: 200; letter-spacing: 0.34em; margin-right: -0.34em; color: #f6f1df; }
.strada-hud__tagline { margin-top: 8px; font-size: 13px; letter-spacing: 0.2em; text-transform: uppercase; color: var(--hud-muted); }
.strada-hud__bar { margin-top: 38px; height: 2px; border-radius: 2px; background: rgba(255,255,255,0.12); overflow: hidden; }
.strada-hud__bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #b99a4e, #ecd08a); transition: width 240ms ease; }
.strada-hud__loading-meta { margin-top: 12px; display: flex; justify-content: space-between; font-size: 12px; color: var(--hud-muted); }
.strada-hud__error { margin-top: 26px; display: none; flex-direction: column; align-items: center; gap: 14px; }
.strada-hud__error[data-visible="true"] { display: flex; }
.strada-hud__error-text { font-size: 14px; line-height: 1.5; color: #f3d9cf; }
.strada-hud__button { pointer-events: auto; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600; letter-spacing: 0.06em; color: #17200f; background: linear-gradient(180deg, #f0d78f, #cfae5b); border: none; border-radius: 999px; padding: 10px 22px; box-shadow: 0 6px 18px rgba(0,0,0,0.3); }
.strada-hud__button:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
.strada-hud__lost { background: rgba(8, 10, 8, 0.55); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); cursor: pointer; }
.strada-hud__lost-card { padding: 26px 30px; text-align: center; display: flex; flex-direction: column; gap: 16px; align-items: center; background: var(--hud-glass-strong); }
.strada-hud__lost-title { font-size: 18px; font-weight: 500; }
.strada-hud__lost-sub { font-size: 13px; color: var(--hud-muted); }

@media (max-width: 640px) {
  .strada-hud__speed-value { font-size: 40px; }
  .strada-hud__perf { min-width: 0; }
  .strada-hud__hint-grid { grid-template-columns: repeat(2, auto); }
}
@media (prefers-reduced-motion: reduce) {
  .strada-hud *, .strada-hud { transition: none !important; }
}
`;
