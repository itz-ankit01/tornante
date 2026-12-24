/**
 * Roadside kit data model: the deterministic DressingPlan (what goes where, in road
 * coordinates) and the options and handles of the builders.
 *
 * Road coordinates: `distance` is arc length along the centre line (metres, as RoadPath);
 * a `Side` is +1 for the right of travel and -1 for the left; an `offset` is metres from the
 * centre line (always positive, on the item's side); a signed `lateral` is positive to the right.
 * A span's `to` may exceed the road length on a closed road (it wraps); RoadPath.sample() wraps
 * the same way.
 */
import type { Camera, Group, Object3D, Scene, Texture } from 'three/webgpu';
import type { AssetLoader, PhysicsContext, QualityTierName, RoadPath, Vec3 } from '../app/types';

export type Side = 1 | -1;
/** Travel direction an item addresses: +1 = increasing distance, -1 = decreasing. */
export type Facing = 1 | -1;

export interface Span {
  from: number;
  to: number;
}

/** A bend of the centre line, for traffic travelling in the direction of increasing distance. */
export interface Bend extends Span {
  /** distance of the tightest point */
  apex: number;
  /** +1 = turns left, -1 = turns right */
  dir: 1 | -1;
  /** minimum radius, metres */
  radius: number;
  /** total change of heading, radians (positive) */
  angle: number;
}

/**
 * How a guardrail run ends: `turndown` twists down into the ground (the end that faces
 * approaching traffic), `flare` is a rounded end piece, `anchor` stops flush against a structure.
 */
export type TerminalKind = 'turndown' | 'flare' | 'anchor';

export interface GuardrailRun extends Span {
  side: Side;
  /** centre line → traffic face of the beam */
  offset: number;
  reason: 'bend' | 'drop' | 'approach';
  startTerminal: TerminalKind;
  endTerminal: TerminalKind;
}

export interface KerbRun extends Span {
  side: Side;
  /** centre line → traffic face of the kerb */
  offset: number;
  kind: 'stone' | 'concrete';
  /** a dished concrete channel fills the strip between the pavement and the kerb (at the foot of a cut) */
  channel: boolean;
}

export interface ShoulderRun extends Span {
  side: Side;
  /** centre line → inner edge of the gravel */
  offset: number;
  width: number;
  /**
   * 'gravel' (the default): a gravel strip under a rail or a lay-by. 'verge': the narrow strip of
   * grit, soil and weeds where the paved edge otherwise meets the ground; its width wanders.
   */
  kind?: 'gravel' | 'verge';
}

/** A drain inlet (grate) in the kerb line. */
export interface DrainItem {
  distance: number;
  side: Side;
  /** centre line → middle of the grate */
  offset: number;
  /** width of the channel it lies in, metres (default 0.57) */
  width?: number;
}

export type SignKind = 'curve' | 'doubleBend' | 'chevron' | 'advisory' | 'marker';

export interface SignPlate {
  kind: SignKind;
  /** the traffic direction that reads this plate */
  facing: Facing;
  /** as the addressed driver sees it: +1 = the road bends left, -1 = right, 0 = not directional */
  turn: 1 | -1 | 0;
  /** advisory speed in km/h; distance markers: kilometre × 10 + hectometre; otherwise 0 */
  value: number;
}

/** One post (or pair of posts) carrying one or more plates. */
export interface SignPost {
  distance: number;
  side: Side;
  offset: number;
  plates: SignPlate[];
  /** index into `DressingPlan.bends` this post belongs to, or -1 */
  bend: number;
}

export interface DelineatorItem {
  distance: number;
  side: Side;
  offset: number;
  /** free-standing post, or a reflector unit clipped to the guardrail */
  mount: 'post' | 'rail';
}

export interface RockFaceRun extends Span {
  side: Side;
  /** centre line → toe of the face */
  offset: number;
  /** peak height above the road edge, metres */
  height: number;
  /** the face meets a structure (a tunnel portal) at its start / end and keeps its height there instead of tapering away */
  abutsStart?: boolean;
  abutsEnd?: boolean;
  /**
   * Set on a piece cut from a longer face (clipPlan): the `from` and the middle of the whole
   * face, so the piece has the strata and joints of the face it was cut from.
   */
  key?: number;
  pivot?: number;
}

export interface WallRun extends Span {
  side: Side;
  /** centre line → traffic face of the wall */
  offset: number;
  height: number;
  kind: 'retaining' | 'drystone';
}

export interface ViaductSpec extends Span {
  /** number of arches */
  spans: number;
  /** deepest ground below the deck along the structure, metres (pier height hint) */
  depth: number;
}

export type TunnelSpec = Span;

export interface BranchItem {
  distance: number;
  side: Side;
  offset: number;
  /** metres */
  length: number;
  /** radians about the up axis, relative to the road tangent */
  yaw: number;
  variant: number;
  /** 0..1: a quality tier keeps the clutter whose rank is below its share */
  rank: number;
}

export interface LeafDriftItem {
  distance: number;
  side: Side;
  offset: number;
  /** along the road, metres */
  length: number;
  /** across, metres */
  width: number;
  against: 'rail' | 'kerb' | 'wall' | 'open';
  /** centre line → the face of the kerb or wall the heap lies against */
  edge?: number;
  /** the kerb has a drainage channel in front of it: the heap lies in that */
  channel?: boolean;
  /** 0..1: a quality tier keeps the clutter whose rank is below its share */
  rank: number;
}

export interface GrassTuftItem {
  distance: number;
  side: Side;
  offset: number;
  /** height, metres */
  size: number;
  /** 0 = fresh green … 1 = straw */
  dry: number;
  /** 0..1: a quality tier keeps the clutter whose rank is below its share */
  rank: number;
}

export interface PuddleItem {
  distance: number;
  /** signed, positive = right of the centre line */
  lateral: number;
  /** along the road, metres */
  length: number;
  /** across, metres */
  width: number;
  /** shape seed */
  seed: number;
}

/** The country a road runs through: picks the plan's rules (plan.ts SCENE_RULES). */
export type DressingScene = 'forest' | 'mountain' | 'open';

/** What a plan can hold, for `DressingPlanOptions.omit`. */
export type DressingElement =
  | 'guardrails' | 'kerbs' | 'shoulders' | 'drains' | 'signs' | 'delineators' | 'rockFaces' | 'walls'
  | 'branches' | 'leafDrifts' | 'grassTufts' | 'puddles';

/** The numbers a plan is made by. `PLAN_RULES` is the mountain set; `SCENE_RULES` has one per scene. */
export interface PlanRules {
  /** bends tighter than this get a guardrail on the outside, metres */
  railRadius: number;
  /** bends tighter than this get a warning sign */
  warnRadius: number;
  warnMinAngle: number;
  /** bends tighter than this get chevron boards */
  chevronRadius: number;
  /** an opposite bend starting within this distance makes the pair a double bend */
  doubleBendGap: number;
  /** comfortable lateral acceleration for advisory speeds, m/s² */
  comfortLatAccel: number;
  railLead: number;
  railMinLength: number;
  railMergeGap: number;
  /** ground this far above the road near the edge makes the side a cut */
  cutHeight: number;
  /** cuts at least this high are rock faces; lower ones get a retaining wall */
  rockHeight: number;
  /** ground this far below the road near the edge makes the side a drop */
  dropHeight: number;
  /** metres between distance markers (0 = none) */
  markerSpacing: number;
  /** the inside of bends tighter than this gets a stone kerb */
  kerbRadius: number;
  /** free-standing dry-stone walls along quiet stretches */
  dryStoneWalls: boolean;
  /** no dry-stone wall runs longer than this, metres */
  wallMaxLength: number;
  /** a gravel strip under every guardrail */
  gravelUnderRails: boolean;
  /** the odd gravel lay-by strip on a quiet stretch */
  laybys: boolean;
  /** a strip of grit and weeds along every paved edge that has no kerb, gravel or structure */
  verges: boolean;
  /** how much of each kind of loose clutter, as a share of the full amount */
  branches: number;
  openDrifts: number;
  tufts: number;
}

export interface DressingPlan {
  seed: number;
  /** road length the plan was made for */
  length: number;
  closed: boolean;
  /** paved half width at distance 0 */
  halfWidth: number;
  driveSide: 'right' | 'left';
  /** the rules it was made by (absent on plans from before scenes) */
  scene?: DressingScene;
  /** set on a plan cut down to a stretch of the road (clipPlan) */
  window?: Span;
  bends: Bend[];
  guardrails: GuardrailRun[];
  kerbs: KerbRun[];
  shoulders: ShoulderRun[];
  drains: DrainItem[];
  signs: SignPost[];
  delineators: DelineatorItem[];
  rockFaces: RockFaceRun[];
  walls: WallRun[];
  viaducts: ViaductSpec[];
  tunnels: TunnelSpec[];
  clutter: {
    branches: BranchItem[];
    leafDrifts: LeafDriftItem[];
    grassTufts: GrassTuftItem[];
    puddles: PuddleItem[];
  };
}

/**
 * Terrain beside the road, relative to the road surface: how the plan learns where the ground
 * rises (rock faces, retaining walls) or falls away (guardrails, viaducts).
 */
export interface ReliefProbe {
  /**
   * Ground elevation minus the road-surface elevation at the same road distance, metres, at a
   * signed lateral offset from the centre line (positive = right).
   */
  heightAt(distance: number, lateral: number): number;
}

/** World-space ground height (metres) at a world (x, z). */
export type GroundSampler = (x: number, z: number) => number;

export interface DressingPlanOptions {
  /**
   * The country the road runs through (default 'forest', the quietest): how readily it gets
   * guardrails, whether it has field walls and gravel, how much loose clutter.
   */
  scene?: DressingScene;
  /** individual rules to change on top of the scene's */
  rules?: Partial<PlanRules>;
  /** kinds of thing to leave out altogether (for instance 'signs' when the world places its own) */
  omit?: readonly DressingElement[];
  /** which side traffic drives on (default 'right') */
  driveSide?: 'right' | 'left';
  /** terrain beside the road; without it the plan uses curvature only (no rock faces or drop rails) */
  relief?: ReliefProbe;
  /** shoulder width between the paved edge and the verge, metres (default 1.2) */
  shoulderWidth?: number;
  /** speed the road is signed for, km/h (default 70) */
  designSpeedKmh?: number;
  /** stone viaducts to place, each at least 12 m (the world must drop its terrain below them) */
  viaducts?: readonly Span[];
  /** rock tunnels to place, each at least 10 m (the world must raise its terrain over them) */
  tunnels?: readonly Span[];
  /**
   * With a relief and no `viaducts` / `tunnels`: place a viaduct wherever the ground under the
   * road falls more than 5 m away and a tunnel wherever it stands more than 6 m over it
   * (default false: structures go only where the caller says).
   */
  autoStructures?: boolean;
  /** kilometre shown by the marker at distance 0 (default: from the seed) */
  markerBaseKm?: number;
  /** multiplies the amounts of branches, leaf drifts and tufts (default 1; 0 = no clutter and no puddles) */
  clutter?: number;
  /** free-standing dry-stone walls along quiet stretches (default: the scene's rule) */
  dryStoneWalls?: boolean;
}

/** Which colliders the builders create when a PhysicsContext is given. */
export interface DressingColliderOptions {
  guardrails?: boolean;
  walls?: boolean;
  rockFaces?: boolean;
  structures?: boolean;
  /** rigid posts stop the car dead; default true */
  signPosts?: boolean;
  /** kerbs, footways and walkways, as ramps a wheel climbs (a step would stop a low car dead); default true */
  kerbs?: boolean;
}

/** What a collider of the kit belongs to, for sound and damage. */
export type DressingColliderKind = 'guardrail' | 'wall' | 'rock' | 'parapet' | 'deck' | 'tunnel' | 'post' | 'kerb';

/** The part of a renderer the kit needs to warm its pipelines up (WebGPURenderer has it). */
export interface PipelineCompiler {
  compileAsync(scene: Object3D, camera: Camera, targetScene?: Object3D | null): Promise<unknown>;
}

export interface DressingContext {
  scene: Scene;
  road: RoadPath;
  physics?: PhysicsContext;
  tier: QualityTierName;
  seed: number;
  /** a ready plan; otherwise one is derived from `road`, `seed`, `ground` and `planOptions` */
  plan?: DressingPlan;
  /** options for the derived plan (ignored when `plan` is given) */
  planOptions?: DressingPlanOptions;
  /** world ground height; without it everything sits on the road's own plane */
  ground?: GroundSampler;
  /** metres the drawn rock faces stand back from their colliders, for scanned cliffs stood in front of them (default 0) */
  rockSetBack?: number;
  /** how light the rock faces' stone is (1 = the evening's dark stone) */
  rockTone?: number;
  /**
   * How far the drawn ground may ride above `ground(x, z)`, metres (default 0.014): a terrain mesh
   * chords across hollows, and leaves, twigs and branches set exactly on the formula would be
   * buried in it. Loose clutter off the pavement is raised by this much.
   */
  groundSlack?: number;
  /**
   * Linear RGB multiplier on fallen leaves and leaf heaps (default: by the plan's scene — copper
   * and gold in a forest, the scans' own browns elsewhere). Match it to the leaves the world itself
   * scatters, or the two read as different seasons.
   */
  leafTint?: readonly [number, number, number];
  /** shared loader (ids as in public/assets/dressing/manifest.json); otherwise the kit loads from `assetBase` */
  assets?: Pick<AssetLoader, 'texture'>;
  /** directory holding the kit's manifest.json (default: 'assets/dressing/' under the site's base path) */
  assetBase?: string;
  colliders?: DressingColliderOptions;
  /** add to the scene (default true); otherwise the caller adds `handle.root` */
  addToScene?: boolean;
}

/** A lamp in a tunnel, for a renderer that wants to light the road and the car with it. */
export interface TunnelLamp {
  position: Vec3;
  /** linear RGB */
  color: readonly [number, number, number];
}

export interface DressingStats {
  /** triangles in all meshes, both LODs */
  triangles: number;
  /** triangles of the meshes currently visible */
  visibleTriangles: number;
  meshes: number;
  visibleMeshes: number;
  chunks: number;
  colliders: number;
  buildMs: number;
  /** triangles per element kind (finest LOD) */
  byKind: Record<string, number>;
  counts: {
    guardrailMetres: number;
    guardrailPosts: number;
    signs: number;
    delineators: number;
    rockFaceMetres: number;
    wallMetres: number;
    kerbMetres: number;
    viaducts: number;
    tunnels: number;
  };
}

/** A mask of standing water in road space, for the wet-road material. */
export interface PuddleMask {
  /** R8, linear: 0 = dry … 1 = deepest; u = across the paved width (0 = left edge), v = along the road */
  texture: Texture;
  /** road distance at v = 0 (0, or the start of the plan's window) */
  from: number;
  /** metres covered by the texture along the road (the road length, or the window's) */
  length: number;
  /** metres covered across (2 × halfWidth) */
  width: number;
  /** texels along and across */
  size: { along: number; across: number };
}

export interface DressingHandle {
  readonly root: Group;
  readonly plan: DressingPlan;
  readonly tier: QualityTierName;
  /** distance-based visibility and LOD; call once per frame */
  update(cameraPosition: Vec3): void;
  stats(): DressingStats;
  /**
   * Rebuilds the meshes for another quality tier. The colliders stay exactly as they are (they
   * do not depend on the tier), so nothing moves under the car.
   */
  setTier(tier: QualityTierName): Promise<void>;
  /**
   * Shows every mesh of the kit, in view or not, until the returned function is called. A
   * renderer's `compileAsync` skips what is hidden or off screen, and the kit starts with its
   * clutter and its fine levels of detail hidden: wrap the precompile step in this and nothing
   * hitches the first time the car comes within range.
   *
   *   const restore = dressing.revealForCompile();
   *   await render.precompile();
   *   restore();
   */
  revealForCompile(): () => void;
  /** The same in one call, for a caller that holds the renderer: reveal, `compileAsync`, restore. */
  warmup(renderer: PipelineCompiler, camera: Camera): Promise<void>;
  /** standing-water mask in road space (built on first use) */
  puddleMask(): PuddleMask;
  /**
   * How shut in the road is at a distance: 0 in the open … 1 deep in a tunnel (daylight is lost
   * over the first 16 m). For dimming the environment light and the exposure there.
   */
  enclosureAt(distance: number): number;
  /** the lamps hanging in the tunnels (the kit lights its own surfaces with them already) */
  readonly lamps: readonly TunnelLamp[];
  /** scales the tunnel lamps' light on the kit's surfaces and the glow of their lenses (1 = as built, 0 = off) */
  setLampIntensity(value: number): void;
  /** scales the retroreflective glint of signs and reflectors (1 = as built; raise it for headlights) */
  setRetroIntensity(value: number): void;
  /**
   * The sun's intensity in the scene's units, for the glint and the lamps (which are tuned
   * against it). By default the kit reads it from the scene's shadow-casting DirectionalLight
   * every frame; call this to fix it instead (`null` goes back to reading the light).
   */
  setSunIntensity(value: number | null): void;
  /** what a Rapier collider of the kit belongs to (by its handle), or undefined for a collider that is not the kit's */
  colliderKind(colliderHandle: number): DressingColliderKind | undefined;
  /** loads the large textures and swaps them in place, one at a time (no-op when a shared loader was given) */
  streamLarge(): Promise<void>;
  dispose(): void;
}
