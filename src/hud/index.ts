/**
 * hud/ — HUD v2, the game's complete on-screen interface (DOM, SVG and Canvas-2D; no 3D).
 *
 * `createHud(root)` returns a `HudV2`. It implements `Hud` from `src/app/types.ts`, so it drops in
 * where the first HUD (`src/ui`) was, and adds the speed cluster, the route card (minimap), the
 * journey chip, the sound and pause buttons, the title and loading screen, the pause menu, the
 * recovery banner, landmark cards and a compact performance line.
 *
 * Wiring in short:
 *
 *   const hud = createHud(document.body, { titleArt: '/assets/title.jpg' });   // options are optional
 *   hud.onCommand((command) => {
 *     switch (command.type) {
 *       case 'startDrive':  // the player pressed a key on the title: start audio here, begin driving
 *       case 'pause':       // stop the simulation (the menu is already open)
 *       case 'resume':      // continue
 *       case 'restart':     // put the car back at the start and continue
 *       case 'toggleSound': // command.muted
 *       case 'setVolume':   // command.volume, 0..1
 *       case 'setUnits':    // command.units — the HUD has already switched and remembers it
 *       case 'setTier':     // command.tier — the menu then follows FrameStats.tier
 *       case 'setMode':     // command.mode — 'trial' starts a time trial, 'tour' goes back to the tour
 *       case 'setSteering': // command.steering — sensitivity, return speed (1..10), assist
 *     }
 *   });
 *   hud.loadingProgress(fraction, label);          // while loading: title screen with a progress line
 *   hud.setRoute(world.road, landmarks);           // once the road exists
 *   hud.loadingDone();                             // "Press any key to drive" over the live scene
 *   // every rendered frame:
 *   hud.update(frameStats);
 *   hud.updateDrive({ position, headingRad: headingFromQuaternion(q), speedMps, gear, rpm01, mode,
 *                     abs, autopilot, damage01, routeDistance });
 *   hud.setRecovery(secondsLeftOrNull);            // while the car is disabled after a crash
 *
 * Keys. The HUD listens in the capture phase, ahead of the input domain, and acts on M (sound),
 * Esc (pause), H (display: HUD → HUD with the performance line → hidden) and "any key" on the
 * title screen. Two guarantees follow from that:
 *   - while the title, the pause menu or the graphics-reset overlay is up, no key-down reaches the
 *     game — the key that dismisses the title can never also toggle autopilot or change camera;
 *   - M, Esc and H never reach the game either, so the input domain's `toggleHud` action no longer
 *     fires from the keyboard. Keep its handler (`hud.setVisible`) for other inputs, or point it at
 *     `hud.cycleDisplay()`. `{ displayKey: false }` hands H back to the app.
 * Key-ups are never touched, so a key held across a change of screen still releases.
 *
 * Gamepad. On its own screens the HUD reads the pad itself (any button starts the drive; D-pad or
 * stick, A and B work the pause menu). A pad cannot be held back the way a key can, so gate the
 * game's own gamepad actions on `hud.screen === 'drive'`. `{ gamepadPause: true }` lets Menu /
 * Options open the pause menu once the input domain no longer uses that button.
 *
 * Glass. The panels blur the scene behind them — the HUD's one real GPU cost, so it follows the
 * quality tier: blurred on high and ultra under WebGPU, solid on low, medium and the WebGL2
 * fallback. `{ glass: 'blur' | 'solid' }` forces one look.
 *
 * Methods called by the app (`showPause`, `hidePause`, `setMuted`, `setVolume`, `setUnits`,
 * `showTitle`, `hideTitle`, `setVisible`, `setPerfVisible`, `cycleDisplay`) never raise a command;
 * only the player's own actions do.
 */
export { createHud } from './hud';
export { headingFromQuaternion } from './minimap-math';
export { HUD_CONTROLS } from './controls';
export type { ControlHint, KeyToken } from './controls';
export type {
  HudCommand,
  HudCommandType,
  HudDriveState,
  HudLandmark,
  HudMode,
  HudOptions,
  HudScreenName,
  HudSteering,
  HudUnits,
  HudV2,
} from './types';
export { STEERING_STEPS } from './types';
