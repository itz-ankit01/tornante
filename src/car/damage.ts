/**
 * What a crash does to the car's body, as numbers: dents, scrapes, broken lamps, a cracked
 * windscreen, smoke and fire. No three.js in here (damage-look.ts draws it on the model,
 * damage-fx.ts adds sparks, smoke and flames).
 *
 *   const damage = createDamageModel(bodyShapeFromSpec(spec));
 *   car.onImpact((hit) => damage.noteImpact(hit));        // a hit: a dent where it was, lamps, glass
 *   damage.noteScrape(sample);                             // per physics step while sliding along something
 *   damage.step(dt);                                       // timers (the fire takes a moment to catch)
 *   damage.repair();                                       // R: everything as new
 *
 * Everything is in the car frame (+X forward, +Y up, +Z right, metres; origin on the ground at
 * mid-wheelbase). A dent pushes the body in the direction the car was pushed, by an amount that
 * grows with the hit's strength (`strength01`: the change of speed over 20 m/s) and never beyond
 * what that part of the car can take: deep at the bumpers, shallow at the doors and the roof, so
 * nothing reaches the cabin. Hits add up; a dent near an older one deepens it instead of taking
 * another slot, so the list stays short (the GPU reads it every frame).
 */
import type { Vec3 } from '../app/types';

/** Where the body is, in the car frame (measured from the car's spec). */
export interface DamageBodyShape {
  /** x of the front and the rear of the body, metres (front > 0 > rear) */
  readonly front: number;
  readonly rear: number;
  /** half the body's width without the mirrors, metres */
  readonly halfWidth: number;
  /** roof height above the ground, metres */
  readonly height: number;
  /** x of the front and rear wheel axles */
  readonly frontAxle: number;
  readonly rearAxle: number;
  /** wheel centres FL, FR, RL, RR */
  readonly wheels: readonly Vec3[];
  readonly tyreRadius: number;
}

/** What the model needs of the car's spec (a `CarSpec` fits). */
export interface DamageSpecLike {
  readonly lengthM: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly wheelbaseM: number;
  readonly frontOverhangM: number;
  readonly rearOverhangM: number;
  readonly tyreRadiusM: number;
  readonly wheelCentres: Readonly<Record<'FL' | 'FR' | 'RL' | 'RR', readonly [number, number, number]>>;
}

export function bodyShapeFromSpec(spec: DamageSpecLike): DamageBodyShape {
  const half = spec.wheelbaseM / 2;
  const w = spec.wheelCentres;
  const wheels = (['FL', 'FR', 'RL', 'RR'] as const).map((id) => {
    const c = w[id];
    return { x: c[0], y: c[1], z: c[2] };
  });
  return {
    front: half + spec.frontOverhangM,
    rear: -(half + spec.rearOverhangM),
    halfWidth: spec.widthM / 2,
    height: spec.heightM,
    frontAxle: half,
    rearAxle: -half,
    wheels,
    tyreRadius: spec.tyreRadiusM,
  };
}

/** The impact fields the model reads (an `ImpactEvent` fits). */
export interface DamageImpact {
  readonly localPoint: Vec3;
  /** unit, car frame: the direction the car was pushed */
  readonly localNormal: Vec3;
  readonly zone: 'front' | 'rear' | 'left' | 'right' | 'top' | 'bottom';
  readonly strength01: number;
}

/** One physics step of the body sliding along something. */
export interface ScrapeSample {
  /** where the body touches, car frame */
  readonly point: Vec3;
  /** unit, car frame: the direction the contact pushes the car (away from what it touches) */
  readonly normal: Vec3;
  /** speed at which the body slides along the surface there, m/s */
  readonly slideSpeed: number;
  /** unit, car frame: the direction of that sliding (the scratches run along it) */
  readonly slideDir: Vec3;
  /** normal impulse the contact gave the car in this step, N s */
  readonly impulse: number;
}

export const DAMAGE = Object.freeze({
  /** dents the GPU reads (the list is merged to stay within this) */
  maxDents: 8,
  maxScrapes: 6,
  /** below this strength a hit leaves no dent (a touch) */
  minStrength: 0.03,
  /** deepest dent, metres, by part: bumpers and boot, doors and sills, roof */
  capFront: 0.3,
  capRear: 0.24,
  capSide: 0.09,
  capTop: 0.07,
  /** depth = cap × min(1, gain × strength^power) */
  endGain: 1.1,
  endPower: 1.0,
  sideGain: 1.6,
  sidePower: 0.9,
  /** radius = base + span × strength^power, metres */
  radiusBase: 0.24,
  radiusSpan: 0.5,
  radiusPower: 0.6,
  sideRadiusBase: 0.22,
  sideRadiusSpan: 0.36,
  /** creases and folds: none below `crumpleFrom`, full at `crumpleTo` */
  crumpleFrom: 0.12,
  crumpleTo: 0.6,
  /** a hit this close to an older dent (share of the smaller radius), pushing the same way, deepens it */
  mergeReach: 0.6,
  /** how much a dent in a door or the roof counts towards the whole car's damage, against an end's */
  panelWeight: 0.6,
  /** a dent (or dents joined into one) is never wider than this, metres */
  maxRadius: 1.1,
  mergeFacing: 0.5,
  /** a later hit on the same dent adds this share of its own depth */
  mergeShare: 0.8,
  /** however often it is hit, a dent grows no deeper than this many times what the present hit alone would make */
  repeatLimit: 1.6,
  /** lamps: how much a hit at a corner breaks it (strength × gain × closeness) */
  lampGain: 2.4,
  /** closeness falls to 0 this far beyond the dent's radius, metres */
  lampReach: 0.6,
  /** a lamp's glass shows cracks from here, the lamp is dead from here */
  lampCracked: 0.35,
  lampDead: 0.7,
  /** the windscreen cracks after a front hit stronger than this; fully shattered at `+ crackSpan` */
  crackFrom: 0.45,
  crackSpan: 0.35,
  /** a hit on the roof cracks it this much per unit of strength */
  crackTop: 1.5,
  /** steam from the bonnet from this engine damage, thick smoke at `smokeFull` */
  smokeFrom: 0.35,
  smokeFull: 0.8,
  /** a single hit at least this strong at an end of the car sets it on fire */
  fireStrength: 0.9,
  /** seconds until it catches, and until it burns fully */
  fireDelay: 1.8,
  fireGrow: 4,
  /** scraping: slower than this or with less impulse in a step leaves no mark */
  scrapeMinSpeed: 1.2,
  scrapeMinImpulse: 4,
  /** intensity added per step = impulse × speed × gain (at most `scrapeStepMax`) */
  scrapeGain: 1e-5,
  scrapeStepMax: 0.05,
  /** half the height of a scraped band, metres, and how far a new contact may be to extend it */
  scrapeRadius: 0.07,
  /** a scrape marks the body this far either side of the contact, along the slide, metres */
  scrapeReach: 0.35,
  scrapeJoin: 0.4,
  scrapeFacing: 0.7,
});

/** A dent: the body pushed in around `centre` along `push` (unit) by `depth` metres. */
export interface Dent {
  centre: Vec3;
  radius: number;
  push: Vec3;
  depth: number;
  /** 0 smooth .. 1 creased and folded */
  crumple: number;
  /** the part it is on (its depth limit) */
  part: 'front' | 'rear' | 'side' | 'top';
}

/** A band of scratches from `from` to `to` on the side that faces `outward`. */
export interface Scrape {
  from: Vec3;
  to: Vec3;
  radius: number;
  /** unit: the outward normal of the scraped side */
  outward: Vec3;
  /** unit: the direction the scratches run (sign does not matter) */
  along: Vec3;
  /** 0 .. 1 */
  intensity: number;
}

export interface DamageModel {
  readonly shape: DamageBodyShape;
  readonly dents: readonly Readonly<Dent>[];
  readonly scrapes: readonly Readonly<Scrape>[];
  /** how broken each corner's lamps are, 0 .. 1: FL, FR, RL, RR */
  readonly lamps: readonly number[];
  /** windscreen: 0 whole .. 1 shattered, and where across it the crack starts (-1 left .. 1 right) */
  readonly crack: number;
  readonly crackPan: number;
  /** 0 .. 1: steam, then smoke from the bonnet */
  readonly smoke01: number;
  /** 0 .. 1: the fire once it has caught */
  readonly fire01: number;
  /** damage to the front (engine bay), 0 .. 1 */
  readonly engine01: number;
  /** the whole car, 0 pristine .. 1 wrecked */
  readonly total01: number;
  /** goes up by one whenever anything above changed (the view uploads only then) */
  readonly version: number;
  noteImpact(hit: DamageImpact): boolean;
  noteScrape(sample: ScrapeSample): boolean;
  step(dt: number): void;
  repair(): void;
  /** dents as 8 floats each (centre xyz, radius, push × depth xyz, crumple), `maxDents` of them */
  packDents(out: Float32Array): Float32Array;
  /** scrapes as 16 floats each (from xyz, radius, to xyz, intensity, outward xyz, 0, along xyz, 0), `maxScrapes` of them */
  packScrapes(out: Float32Array): Float32Array;
}

const clamp01 = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x);
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const dist = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const unit = (v: Vec3, fallback: Vec3): Vec3 => {
  const l = Math.hypot(v.x, v.y, v.z);
  return l > 1e-9 && Number.isFinite(l) ? { x: v.x / l, y: v.y / l, z: v.z / l } : { ...fallback };
};
const finite = (v: Vec3): boolean => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

/** the depth limit of a part, metres */
export function partCap(part: Dent['part']): number {
  return part === 'front' ? DAMAGE.capFront : part === 'rear' ? DAMAGE.capRear : part === 'side' ? DAMAGE.capSide : DAMAGE.capTop;
}

/** Depth and radius of a fresh dent from a hit of `strength` on a part. */
export function dentSize(part: Dent['part'], strength: number): { depth: number; radius: number; crumple: number } {
  const s = clamp01(strength);
  const end = part === 'front' || part === 'rear';
  const share = end ? Math.min(1, DAMAGE.endGain * s ** DAMAGE.endPower) : Math.min(1, DAMAGE.sideGain * s ** DAMAGE.sidePower);
  const radius = end ? DAMAGE.radiusBase + DAMAGE.radiusSpan * s ** DAMAGE.radiusPower : DAMAGE.sideRadiusBase + DAMAGE.sideRadiusSpan * s ** DAMAGE.radiusPower;
  return { depth: partCap(part) * share, radius, crumple: smooth(DAMAGE.crumpleFrom, DAMAGE.crumpleTo, s) };
}

/** The lamp corners: FL, FR, RL, RR (just inside the body's corners, at lamp height). */
export function lampCorners(shape: DamageBodyShape): Vec3[] {
  const z = Math.max(0.2, shape.halfWidth - 0.26);
  return [
    { x: shape.front - 0.25, y: 0.66, z: -z },
    { x: shape.front - 0.25, y: 0.66, z },
    { x: shape.rear + 0.2, y: 0.85, z: -z },
    { x: shape.rear + 0.2, y: 0.85, z },
  ];
}

/**
 * The point on the body's outline (a box) where a hit pushing along `push` landed, near `point`:
 * the contact point lies on the collision body, which is a little inside or outside the paint.
 */
export function onBody(shape: DamageBodyShape, point: Vec3, push: Vec3): Vec3 {
  const p = {
    x: clamp(point.x, shape.rear, shape.front),
    y: clamp(point.y, 0.25, shape.height - 0.05),
    z: clamp(point.z, -shape.halfWidth, shape.halfWidth),
  };
  // the obstacle is on the far side from the push: move out to the outline on that side
  const ax = Math.abs(push.x);
  const ay = Math.abs(push.y);
  const az = Math.abs(push.z);
  if (ax >= ay && ax >= az) {
    p.x = push.x < 0 ? shape.front : shape.rear;
    p.y = clamp(p.y, 0.32, 0.8);
    // a square hit on a flat face is spread across the whole end; the solver names one corner of it
    p.z *= 1 - 0.65 * smooth(0.9, 0.99, ax / Math.max(1e-9, Math.hypot(push.x, push.y, push.z)));
  } else if (az >= ay) {
    p.z = push.z < 0 ? shape.halfWidth : -shape.halfWidth;
    p.y = clamp(p.y, 0.3, 0.95);
  } else if (push.y < 0) {
    p.y = shape.height;
  } else {
    p.y = 0.25;
  }
  return p;
}

export function createDamageModel(shape: DamageBodyShape): DamageModel {
  const dents: Dent[] = [];
  const scrapes: Scrape[] = [];
  const lamps = [0, 0, 0, 0];
  const corners = lampCorners(shape);
  let crack = 0;
  let crackPan = 0;
  let fireArmed = false;
  let fireTimer = 0;
  let fire = 0;
  let version = 0;
  let engine = 0;
  let total = 0;
  let smoke = 0;

  const partOf = (zone: DamageImpact['zone']): Dent['part'] | null =>
    zone === 'front' ? 'front' : zone === 'rear' ? 'rear' : zone === 'left' || zone === 'right' ? 'side' : zone === 'top' ? 'top' : null;

  const refresh = (): void => {
    let keep = 1;
    let front = 0;
    for (const d of dents) {
      const severity = clamp01(d.depth / partCap(d.part));
      // (a light dent is a cosmetic matter, a deep one a wreck: the square keeps small bumps small)
      // a dented door or roof is less of a wreck than a crushed end of the car
      keep *= 1 - 0.9 * severity * severity * (d.part === 'side' || d.part === 'top' ? DAMAGE.panelWeight : 1);
      // the engine bay: dents at the front, by how far forward they reach
      if (d.part === 'front') front += severity ** 1.5 * smooth(shape.frontAxle - 0.6, shape.frontAxle + 0.2, d.centre.x);
    }
    let scraped = 0;
    for (const s of scrapes) scraped += s.intensity;
    engine = clamp01(front);
    total = clamp01(1 - keep + 0.03 * scraped);
    // the engine is at the front: a rear or side hit steams only once the whole car is wrecked
    smoke = smooth(DAMAGE.smokeFrom, DAMAGE.smokeFull, Math.max(engine, smooth(0.85, 1, total)));
    version += 1;
  };

  const addDent = (fresh: Dent): void => {
    // the nearest dent, and the nearest one pushed the same way
    let near: Dent | null = null;
    let nearGap = Infinity;
    let alike: Dent | null = null;
    let alikeGap = Infinity;
    for (const d of dents) {
      const gap = dist(d.centre, fresh.centre);
      if (gap < nearGap) {
        nearGap = gap;
        near = d;
      }
      if (dot(d.push, fresh.push) > DAMAGE.mergeFacing && gap < alikeGap) {
        alikeGap = gap;
        alike = d;
      }
    }
    // a hit on (nearly) the same spot deepens that dent; elsewhere it is a dent of its own while
    // there is room, and when the list is full it joins the closest dent (pushed the same way if any)
    let into: Dent | null = null;
    let gap = 0;
    if (alike !== null && alikeGap < DAMAGE.mergeReach * Math.min(alike.radius, fresh.radius)) {
      into = alike;
      gap = alikeGap;
    } else if (dents.length >= DAMAGE.maxDents) {
      into = alike ?? near;
      gap = alike !== null ? alikeGap : nearGap;
    }
    if (into === null) {
      dents.push(fresh);
      return;
    }
    const a = into.depth;
    const b = fresh.depth * DAMAGE.mergeShare;
    // the joined dent covers both: the smallest sphere round the two (its size then limited)
    const r1 = into.radius;
    const r2 = fresh.radius;
    let radius = r1;
    let shift = 0;
    if (gap + r2 <= r1) {
      radius = r1; // the new one lies inside the old one
    } else if (gap + r1 <= r2) {
      radius = r2;
      shift = gap;
    } else {
      radius = (gap + r1 + r2) / 2;
      shift = radius - r1;
    }
    const t = gap > 1e-9 ? shift / gap : 0;
    into.centre = { x: into.centre.x + (fresh.centre.x - into.centre.x) * t, y: into.centre.y + (fresh.centre.y - into.centre.y) * t, z: into.centre.z + (fresh.centre.z - into.centre.z) * t };
    into.radius = Math.min(DAMAGE.maxRadius, radius);
    into.push = unit({ x: into.push.x * a + fresh.push.x * b, y: into.push.y * a + fresh.push.y * b, z: into.push.z * a + fresh.push.z * b }, into.push);
    // the shallower part's limit holds (a hit on a door next to the boot does not let the door go deeper)
    const cap = Math.min(partCap(into.part), partCap(fresh.part));
    // light bumps on one spot do not add up to a wreck: metal that has folded takes a harder hit to fold further
    into.depth = Math.min(Math.max(cap, a), Math.max(a, Math.min(a + b, fresh.depth * DAMAGE.repeatLimit)));
    into.crumple = Math.max(into.crumple, fresh.crumple, clamp01(into.depth / partCap(into.part)) * 0.8);
  };

  const model: DamageModel = {
    shape,
    dents,
    scrapes,
    lamps,
    get crack() {
      return crack;
    },
    get crackPan() {
      return crackPan;
    },
    get smoke01() {
      return smoke;
    },
    get fire01() {
      return fire;
    },
    get engine01() {
      return engine;
    },
    get total01() {
      return total;
    },
    get version() {
      return version;
    },

    noteImpact(hit: DamageImpact): boolean {
      const s = clamp01(hit.strength01);
      if (!(s >= DAMAGE.minStrength) || !finite(hit.localPoint) || !finite(hit.localNormal)) return false;
      const part = partOf(hit.zone);
      if (part === null) return false; // the underbody: nothing anyone sees
      const push = unit(hit.localNormal, { x: -1, y: 0, z: 0 });
      const size = dentSize(part, s);
      const centre = onBody(shape, hit.localPoint, push);
      addDent({ centre, radius: size.radius, push, depth: size.depth, crumple: size.crumple, part });

      // lamps at the corners near the hit
      for (let k = 0; k < 4; k++) {
        const c = corners[k] as Vec3;
        const sameEnd = k < 2 ? centre.x > shape.frontAxle : centre.x < shape.rearAxle;
        if (!sameEnd) continue;
        const gap = Math.hypot(centre.x - c.x, centre.z - c.z);
        const close = 1 - smooth(0, size.radius + DAMAGE.lampReach, gap);
        lamps[k] = clamp01((lamps[k] as number) + s * DAMAGE.lampGain * close);
      }

      // the windscreen: a very hard front hit, or a blow to the roof
      let crackAdd = 0;
      if (part === 'front') crackAdd = clamp01((s - DAMAGE.crackFrom) / DAMAGE.crackSpan);
      else if (part === 'top') crackAdd = clamp01(s * DAMAGE.crackTop);
      if (crackAdd > 0) {
        if (crack === 0) crackPan = clamp(centre.z / Math.max(0.1, shape.halfWidth), -1, 1);
        crack = clamp01(crack + crackAdd);
      }

      if (!fireArmed && s >= DAMAGE.fireStrength && (part === 'front' || part === 'rear')) {
        fireArmed = true;
        fireTimer = 0;
      }
      refresh();
      return true;
    },

    noteScrape(sample: ScrapeSample): boolean {
      if (!(sample.slideSpeed >= DAMAGE.scrapeMinSpeed) || !(sample.impulse >= DAMAGE.scrapeMinImpulse)) return false;
      if (!finite(sample.point) || !finite(sample.normal) || !finite(sample.slideDir)) return false;
      const push = unit(sample.normal, { x: 0, y: 0, z: 1 });
      const outward = { x: -push.x, y: -push.y, z: -push.z };
      const p = onBody(shape, sample.point, push);
      let along = unit(sample.slideDir, { x: 1, y: 0, z: 0 });
      if (along.x < 0) along = { x: -along.x, y: -along.y, z: -along.z };
      const gain = Math.min(DAMAGE.scrapeStepMax, sample.impulse * sample.slideSpeed * DAMAGE.scrapeGain);

      // the band this contact continues: same side, close to its line
      let target: Scrape | null = null;
      let nearest: Scrape | null = null;
      let nearestGap = Infinity;
      for (const s of scrapes) {
        const gap = distanceToSegment(p, s.from, s.to);
        if (gap < nearestGap) {
          nearestGap = gap;
          nearest = s;
        }
        if (dot(s.outward, outward) > DAMAGE.scrapeFacing && gap < s.radius + DAMAGE.scrapeJoin && (target === null || gap < distanceToSegment(p, target.from, target.to))) target = s;
      }
      if (target === null && scrapes.length >= DAMAGE.maxScrapes) target = nearest;
      if (target === null) {
        // the thing slid past along the body: the marks run a little way either side of the contact
        const r = DAMAGE.scrapeReach;
        scrapes.push({
          from: { x: p.x - along.x * r, y: p.y - along.y * r, z: p.z - along.z * r },
          to: { x: p.x + along.x * r, y: p.y + along.y * r, z: p.z + along.z * r },
          radius: DAMAGE.scrapeRadius,
          outward,
          along,
          intensity: gain,
        });
      } else {
        extendSegment(target, p);
        const w = gain / Math.max(1e-6, target.intensity + gain);
        let a = unit({ x: target.along.x + (along.x - target.along.x) * w, y: target.along.y + (along.y - target.along.y) * w, z: target.along.z + (along.z - target.along.z) * w }, target.along);
        if (a.x < 0) a = { x: -a.x, y: -a.y, z: -a.z };
        target.along = a;
        target.intensity = clamp01(target.intensity + gain);
        target.radius = Math.min(0.16, target.radius + gain * 0.05);
      }
      refresh();
      return true;
    },

    step(dt: number): void {
      if (!fireArmed || !(dt > 0)) return;
      fireTimer += dt;
      const next = clamp01((fireTimer - DAMAGE.fireDelay) / DAMAGE.fireGrow);
      if (next !== fire) {
        fire = next;
        version += 1;
      }
    },

    repair(): void {
      dents.length = 0;
      scrapes.length = 0;
      lamps.fill(0);
      crack = 0;
      crackPan = 0;
      fireArmed = false;
      fireTimer = 0;
      fire = 0;
      refresh();
    },

    packDents(out: Float32Array): Float32Array {
      out.fill(0);
      for (let i = 0; i < dents.length && i < DAMAGE.maxDents; i++) {
        const d = dents[i] as Dent;
        const o = i * 8;
        out[o] = d.centre.x;
        out[o + 1] = d.centre.y;
        out[o + 2] = d.centre.z;
        out[o + 3] = d.radius;
        out[o + 4] = d.push.x * d.depth;
        out[o + 5] = d.push.y * d.depth;
        out[o + 6] = d.push.z * d.depth;
        out[o + 7] = d.crumple;
      }
      return out;
    },

    packScrapes(out: Float32Array): Float32Array {
      out.fill(0);
      for (let i = 0; i < scrapes.length && i < DAMAGE.maxScrapes; i++) {
        const s = scrapes[i] as Scrape;
        const o = i * 16;
        out[o] = s.from.x;
        out[o + 1] = s.from.y;
        out[o + 2] = s.from.z;
        out[o + 3] = s.radius;
        out[o + 4] = s.to.x;
        out[o + 5] = s.to.y;
        out[o + 6] = s.to.z;
        out[o + 7] = s.intensity;
        out[o + 8] = s.outward.x;
        out[o + 9] = s.outward.y;
        out[o + 10] = s.outward.z;
        out[o + 11] = 0;
        out[o + 12] = s.along.x;
        out[o + 13] = s.along.y;
        out[o + 14] = s.along.z;
        out[o + 15] = 0;
      }
      return out;
    },
  };
  refresh();
  version = 0;
  return model;
}

/**
 * The shape of the dent field, shared by the GPU (damage-look.ts) and its mirror here
 * (`displacementAt`, which the tests and tools use).
 */
export const FIELD = Object.freeze({
  /** a dent reaches this much further along its push than across it (the end crushes back as a whole) */
  alongReach: 1.6,
  /** the arch keeps its shape within tyre radius + margin of the wheel centre (side view), fading out over `archFade` */
  archMargin: 0.035,
  archFade: 0.2,
  /** ... within this lateral distance of the wheel centre, fading out by `archSideTo` */
  archSideFrom: 0.32,
  archSideTo: 0.5,
  /** where the depth limit changes from the cabin's to the bumpers' (relative to the axles), metres */
  capFrontFrom: -0.5,
  capFrontTo: 0.25,
  capRearFrom: 0.5,
  capRearTo: -0.3,
});

const smoothJs = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * How far the body moves at a car-frame point, metres (car frame), without the folds' noise: the
 * sum of the dents, the arches kept, the part's limit applied. The GPU computes the same, plus folds
 * of crushed metal, before the same limits.
 */
export function displacementAt(model: Pick<DamageModel, 'dents' | 'shape'>, p: Vec3): Vec3 {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const d of model.dents) {
    const qx = p.x - d.centre.x;
    const qy = p.y - d.centre.y;
    const qz = p.z - d.centre.z;
    const along = qx * d.push.x + qy * d.push.y + qz * d.push.z;
    const r2 = Math.max(d.radius * d.radius, 1e-4);
    const s2 = (qx * qx + qy * qy + qz * qz - along * along) / r2 + (along * along) / (r2 * FIELD.alongReach * FIELD.alongReach);
    const w = Math.max(1 - s2, 0);
    const bump = w * w * d.depth;
    x += d.push.x * bump;
    y += d.push.y * bump;
    z += d.push.z * bump;
  }
  const shape = model.shape;
  const arch = Math.max(0.3, shape.tyreRadius + FIELD.archMargin);
  let keep = 1;
  for (const w of shape.wheels) {
    const inPlane = 1 - smoothJs(FIELD.archSideFrom, FIELD.archSideTo, Math.abs(p.z - w.z));
    const inside = 1 - smoothJs(arch, arch + FIELD.archFade, Math.hypot(p.x - w.x, p.y - w.y));
    keep *= 1 - inPlane * inside;
  }
  x *= keep;
  y *= keep;
  z *= keep;
  const front = DAMAGE.capSide + (DAMAGE.capFront - DAMAGE.capSide) * smoothJs(shape.frontAxle + FIELD.capFrontFrom, shape.frontAxle + FIELD.capFrontTo, p.x);
  const rear = DAMAGE.capSide + (DAMAGE.capRear - DAMAGE.capSide) * (1 - smoothJs(shape.rearAxle + FIELD.capRearTo, shape.rearAxle + FIELD.capRearFrom, p.x));
  const cap = Math.max(front, rear);
  const len = Math.hypot(x, y, z);
  const k = len > cap ? cap / len : 1;
  return { x: x * k, y: y * k, z: z * k };
}

/** Distance from `p` to the segment a-b. */
export function distanceToSegment(p: Vec3, a: Vec3, b: Vec3): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  const t = len2 > 1e-12 ? clamp01(((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2) : 0;
  return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t), p.z - (a.z + abz * t));
}

/** Grows the segment so it reaches `p` (each end moves only outwards along the band). */
function extendSegment(s: Scrape, p: Vec3): void {
  const ax = s.to.x - s.from.x;
  const ay = s.to.y - s.from.y;
  const az = s.to.z - s.from.z;
  const len2 = ax * ax + ay * ay + az * az;
  if (len2 < 1e-8) {
    // a point so far: the band runs from it to the new contact (the end with the larger x is `to`)
    if (p.x >= s.from.x) s.to = { ...p };
    else s.from = { ...p };
    return;
  }
  const t = ((p.x - s.from.x) * ax + (p.y - s.from.y) * ay + (p.z - s.from.z) * az) / len2;
  if (t > 1) s.to = { ...p };
  else if (t < 0) s.from = { ...p };
}
