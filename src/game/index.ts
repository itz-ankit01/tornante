/**
 * game/ — what the player does: the modes, the lap, the clock. No DOM and no three.js in here;
 * `src/main.ts` feeds a `GameSession` one frame at a time and shows what it reports through the
 * HUD (`src/hud`) and the game screens (`src/app/screens.ts`).
 *
 *   const route = lakeRoute(world.road.length, SCENE.road.spawnDistance);
 *   const session = createGameSession({ route, store: localStorage });
 *   session.onEvent((event) => { ... });         // countdown, go, split, lap, wrongWay, offCourse
 *   session.startTour(tracker.distance);          // or: car.resetTo(route.gridDistance); session.startTrial();
 *   // per frame:
 *   session.update({ dt, routeDistance, lateral, halfWidth, speedMps, autopilot });
 *   // R key:  car.resetTo(session.resetTarget(closest)); session.noteReset();
 */
export { createGameSession, rateLap, OFF_ROAD_MARGIN, OFF_ROAD_SECONDS, WRONG_WAY_DISTANCE } from './session';
export type { GameSession, GameSessionOptions } from './session';
export { createLapProgress, arc, PROGRESS_WINDOW, GRID_ZONE } from './progress';
export type { LapProgress, ProgressStep } from './progress';
export { distanceAtOffset, forestRoute, lakeRoute, offsetFromStart, splitPoints, wrapDistance, MIN_SPLIT_GAP, START_LINE_AHEAD_OF_SPAWN } from './route';
export type { GameLandmark, GameRoute, SplitPoint } from './route';
export { bestLapStorageKey, decodeBestLap, encodeBestLap, loadBestLap, saveBestLap, BEST_LAP_PREFIX } from './best';
export type { BestLap, BestLapKey } from './best';
export { createStuckDetector, DEFAULT_STUCK } from './stuck';
export type { StuckDetector, StuckOptions, StuckSample } from './stuck';
export { countLabel, formatClock, formatDelta, formatLapTime, MODE_LABEL, MODE_OBJECTIVE } from './format';
export { applySteering, DEFAULT_STEERING, loadSteering, normaliseSteering, sameSteering, saveSteering, steeringStep, STEERING_MAX, STEERING_MIN, STEERING_STORAGE_KEY } from './steering';
export type { SteeringSettings, SteeringTarget } from './steering';
export type { GameEvent, GameFrame, GameMode, GamePhase, GameStore, LapRating, LapSummary, SplitResult } from './types';
export { CAREER_STORAGE_KEY, CHALLENGES, createCareer, createOvertakeCounter, DEFAULT_PAINT_ID, formatFigure, MEDAL_LABEL, MEDALS, medalsFor, PAINTS } from './career';
export type { Career, CareerDrive, Challenge, ChallengeId, ChallengeStatus, Medal, MedalEvent, OvertakeCar, Paint } from './career';
export { createGhostRecorder, decodeGhost, encodeGhost, ghostAt, ghostPoints, ghostTime, loadGhost, RACE_PARAM, raceLink, saveGhost } from './ghost';
export type { GhostLap, GhostPlace, GhostRecorder } from './ghost';
