/**
 * Roadside kit public API (Phase 2 lane: dressing).
 *
 *   buildDressing(ctx)                      → Promise<DressingHandle>  everything, from a RoadPath
 *   createDressingPlan(road, seed, opts)    → DressingPlan             pure, deterministic placement
 *   clipPlan(plan, window)                  → DressingPlan             a stretch of it, for streaming a long road
 *   occupiedStrips(plan)                    → ground the structures stand on (keep trees out)
 *   createHillsideRelief / reliefFromGround → ReliefProbe              terrain beside the road
 *   puddleMaskData(...)                     → road-space water mask for the wet-road material
 *
 * The individual element builders, materials and mesh helpers (for custom assemblies and dev
 * pages) are exported from './kit'.
 */
export { buildDressing } from './dressing';
export { DRESSING_TIERS, type DressingTier } from './tiers';
export { createDressingPlan, clipPlan, cutProfile, occupiedStrips, PLAN_RULES, SCENE_RULES, type OccupiedStrip } from './plan';
export { createHillsideRelief, reliefFromGround, type HillsideOptions, type HillsideRelief } from './relief';
export { puddleMaskData, type PuddleMaskData, type PuddleMaskOptions } from './puddle-mask';
export { DEFAULT_ASSET_BASE, dressingTextureIds } from './assets';

export type {
  Bend, BranchItem, DelineatorItem, DrainItem, DressingColliderKind, DressingColliderOptions, DressingContext, DressingElement, DressingHandle, DressingPlan,
  DressingPlanOptions, DressingScene, DressingStats, Facing, GrassTuftItem, GroundSampler, GuardrailRun, KerbRun, LeafDriftItem, PipelineCompiler, PlanRules, PuddleItem,
  PuddleMask, ReliefProbe, RockFaceRun, ShoulderRun, Side, SignKind, SignPlate, SignPost, Span, TerminalKind, TunnelLamp, TunnelSpec, ViaductSpec, WallRun,
} from './types';
