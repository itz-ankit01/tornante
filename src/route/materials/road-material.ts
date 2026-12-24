/**
 * A worn mountain road: scanned asphalt with its aggregate sharp up close, tyre-polished wheel
 * paths and a darker oil strip between them, the stains and scuffs of years seen from further
 * off, sharp-edged repairs ringed with tar, cracks sealed with tar where the road was looked
 * after, the odd manhole cover, worn and chipped paint, and dust, grit and fallen leaves gathered
 * along the edges where the asphalt crumbles into the verge. Dry by default; after rain the
 * same road darkens, and where the render lane mirrors the scene, water stands in the low parts.
 *
 * Layers (one fetch each unless noted):
 *   asphalt_02 (3.4 m, two samplings blended by noise so its cracks never repeat on a grid: 4)
 *   road_detail (0.95 m: the aggregate's normal and grain, so the road never goes soft up close)
 *   road_macro (31 m: a drone scan's stains, scuffs and seams, and a broad tone)
 *   road_lines (a scan of worn paint, mapped across each line so its edges chip and its body wears)
 *   dry_decay_leaves (leaves blown against the edges)
 *   everything else from the shared noise texture and per-stretch hashes.
 *
 * Geometry contract (road-ribbon.ts): `uv` = (lateral metres, + = right; distance metres);
 * `aRoad` = (how shut in the road is, 0..1; centre line solid, 0 or 1).
 */
import { MeshStandardNodeMaterial, type Texture } from 'three/webgpu';
import { abs, attribute, cameraPosition, clamp, dot, float, floor, fwidth, hash, length, max, min, mix, normalMap, positionWorld, smoothstep, step, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { aaBelow, fbm01, noise01, packNormal, unpackRG, type F, type V2, type V3 } from '../../world/materials/tsl-utils';
import { markWetSurface, RENDER_HINTS } from '../../render';

export interface RoadMaps {
  asphaltDiff: Texture;
  /** RG = OpenGL normal XY, B = roughness */
  asphaltNr: Texture;
  /** road_detail/nr: RG = normal XY of fine aggregate, B = its grain (mean 0.5) */
  detail?: Texture;
  /** road_macro/m: R = stains and scuffs (mean 0.5), G = roughness (mean 0.5), B = broad tone (mean 0.5) */
  macro?: Texture;
  /** road_lines/opacity: worn paint across a line (64 px around it), R and B two edge lines, G a dash */
  lines?: Texture;
  /** dry_decay_leaves/diff */
  leaves?: Texture;
}

export interface RoadPuddles {
  /** R8: 0 dry … 1 deepest; u across the paved width (0 = left edge), v along the road */
  texture: Texture;
  /** road distance at v = 0 and metres covered along the road */
  from: number;
  length: number;
}

export interface RoadMaterialOptions {
  halfWidth: number;
  /** road length: the asphalt's repeat along the road is fitted to it so a loop closes without a seam */
  length: number;
  /** 0 dry … 1 soaked */
  wetness: number;
  puddles?: RoadPuddles;
}

export interface RoadMaterial {
  material: MeshStandardNodeMaterial;
  setWetness(value: number): void;
}

/** Centre-line dashes: paint and gap, metres. */
export const CENTRE_DASH = { paint: 4.5, gap: 7.5 } as const;
/** Lines: half widths and the edge line's inset from the paved edge, metres. */
export const LINES = { centreHalf: 0.06, edgeHalf: 0.065, edgeInset: 0.24 } as const;

/**
 * The worn-paint scan (scripts/dressing/pack_road.py): each line sits in a 64 px column, centred
 * at about 32 px and 27 px wide; the scan's 2048 px run along the road over this many metres (the
 * paint keeps the scan's proportions at our line width).
 */
const PAINT_SCAN = { centre: 0.496, halfWidth: 13.5 / 64, length: 9.9 } as const;
/** Repeats of the detail, macro and leaf layers, metres. */
const TILE = { detail: 0.95, macro: 31, leaves: 1.7 } as const;

/** a repeat fitted to the loop, so it closes without a seam */
const fit = (length: number, tile: number): number => length / Math.max(1, Math.round(length / tile));

export function createLakeRoadMaterial(maps: RoadMaps, opts: RoadMaterialOptions): RoadMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0 });
  mat.name = 'route/road';
  const rain = uniform(opts.wetness);

  const lateral = uv().x, along = uv().y;
  const road = attribute<'vec2'>('aRoad', 'vec2');
  // the rain does not fall in the tunnel: a few metres in, the road is only damp from the tyres
  const wetness = rain.mul(float(1).sub(road.x.mul(0.85)));
  const world = positionWorld.xz;
  const dist = length(positionWorld.sub(cameraPosition));
  const hw = opts.halfWidth;
  const absLat = abs(lateral);
  /** metres in from the paved edge */
  const toEdge = float(hw).sub(absLat);
  const side = step(0, lateral).mul(2).sub(1);
  const rd: V2 = vec2(lateral, along);

  // ---- asphalt: the scan twice, at two sizes and turned half round, blended by broad noise
  const tileA = fit(opts.length, 3.4), tileB = fit(opts.length, 4.65);
  const uvA = rd.div(tileA), uvB = vec2(lateral.negate(), along.negate()).div(tileB).add(vec2(0.37, 0.71));
  const pick = smoothstep(0.36, 0.64, fbm01(world.div(13).add(3.3)));
  const base = mix(texture(maps.asphaltDiff, uvA).rgb, texture(maps.asphaltDiff, uvB).rgb, pick);
  const nrA = texture(maps.asphaltNr, uvA), nrB = texture(maps.asphaltNr, uvB);
  const nrBase = mix(nrA, nrB, pick);

  // ---- fine aggregate: normal and grain; the normal eases off with distance so it never sparkles
  const detail = maps.detail ? texture(maps.detail, rd.div(fit(opts.length, TILE.detail))) : null;
  const grain: F = detail ? detail.z.mul(2) : float(1);
  const near = float(1).sub(smoothstep(8, 45, dist));

  // ---- long-range variation: the drone scan's stains and scuffs, and its broad tone
  const macro = maps.macro ? texture(maps.macro, vec2(lateral.add(11.3), along).div(fit(opts.length, TILE.macro))) : null;
  const stains: F = macro ? macro.x.mul(2) : fbm01(world.div(19)).mul(0.34).add(0.83);
  const broad: F = macro ? macro.z.mul(2) : float(1);
  const nBroad = fbm01(vec2(along.mul(0.011), lateral.mul(0.05)).add(1.7));

  // ---- where the traffic runs: two polished wheel paths a lane, an oil strip between them, and
  // the quiet strip along the edge that only weathers
  const laneCentre = abs(absLat.sub(hw * 0.5));
  const wobble = noise01(vec2(along.mul(0.07), side.mul(3.1))).sub(0.5).mul(0.22);
  const track = float(1).sub(smoothstep(0.16, 0.52, abs(laneCentre.add(wobble).sub(0.84))));
  const drips = smoothstep(0.35, 0.75, noise01(vec2(along.mul(0.9), lateral.mul(2.3)).add(5.1)));
  const oil = float(1).sub(smoothstep(0.06, 0.42, laneCentre.add(wobble.mul(0.5)))).mul(mix(float(0.45), float(1), drips));
  // (edges rising: GLSL leaves a falling smoothstep undefined, and WebGL2 is GLSL)
  const quiet = float(1).sub(smoothstep(0.25, 0.75, toEdge.add(nBroad.sub(0.5).mul(0.4))));

  let color: V3 = base.mul(0.92);
  color = color.mul(mix(float(1), stains, 0.6)).mul(mix(float(1), broad, 0.55)).mul(mix(float(0.86), float(1.12), nBroad));
  color = color.mul(mix(float(1), grain, 0.42));
  color = color.mul(float(1).sub(track.mul(0.12))).mul(float(1).sub(oil.mul(0.16))).mul(float(1).add(quiet.mul(0.1)));
  let rough: F = mix(float(0.8), float(0.95), nrBase.z).sub(track.mul(0.09)).sub(oil.mul(0.05)).add(quiet.mul(0.03));
  if (macro) rough = rough.add(macro.y.sub(0.5).mul(0.12));

  // ---- repairs: rectangles of darker, fresher asphalt with a ring of tar where they were sealed
  const aaL = fwidth(lateral).add(fwidth(along)).mul(0.6).add(0.002);
  const cellHash = (cell: F, k: number): F => hash(cell.mul(13).add(k + 1000));
  const repair = (cellLen: number, chance: number, small: boolean): { patch: F; seam: F; fresh: F } => {
    const cell = floor(along.div(cellLen));
    const r = (k: number): F => cellHash(cell.add(small ? 5000 : 0), k);
    const there = step(r(0), float(chance));
    // a lane repair over one or both wheel paths, a trench across the whole road, or a small square
    const trench = step(r(1), float(small ? 0 : 0.16));
    const len = small ? mix(float(0.6), float(1.5), r(2)) : mix(mix(float(2.6), float(9), r(2)), mix(float(0.9), float(2.2), r(2)), trench);
    const s0 = cell.mul(cellLen).add(r(3).mul(float(cellLen).sub(len)));
    const sgn = step(0.5, r(4)).mul(2).sub(1);
    const inner = small ? mix(float(0.4), float(hw - 1.2), r(5)) : mix(float(0.05), float(1.1), r(5));
    const width = small ? len.mul(mix(float(0.7), float(1.3), r(6))) : mix(float(1.2), float(hw - 0.35), r(6));
    const l0 = mix(sgn.mul(inner), float(-hw - 0.5), trench), l1 = mix(sgn.mul(inner.add(width)), float(hw + 0.5), trench);
    const cx = l0.add(l1).mul(0.5), hx = abs(l1.sub(l0)).mul(0.5);
    const cy = s0.add(len.mul(0.5)), hy = len.mul(0.5);
    // cut with a saw, but never quite straight
    const jag = noise01(world.mul(2.7).add(r(7).mul(40))).sub(0.5).mul(0.16);
    const qx = abs(lateral.sub(cx)).sub(hx).add(jag), qy = abs(along.sub(cy)).sub(hy).add(jag);
    const sd = length(max(vec2(qx, qy), vec2(0, 0))).add(min(max(qx, qy), 0));
    const patch = aaBelow(sd, 0, aaL).mul(there);
    // the tar overbanding round a repair: a hand's breadth, poured, so its width wanders
    const band = mix(float(0.025), float(0.075), noise01(world.mul(1.9).add(r(8).mul(30))));
    const seam = float(1).sub(smoothstep(band.mul(0.6), band.add(aaL), abs(sd.add(band.mul(0.25))))).mul(there).mul(step(0.18, r(8)));
    return { patch, seam, fresh: r(9) };
  };
  const big = repair(23, 0.24, false), small = repair(11, 0.14, true);
  const patch = max(big.patch, small.patch);
  // a newer repair is blacker and its grain finer; an old one has faded nearly to the road's grey
  const fresh = mix(small.fresh, big.fresh, big.patch);
  color = mix(color, color.mul(mix(float(0.7), float(0.9), fresh)).mul(mix(float(1), grain, 0.45)), patch);
  rough = mix(rough, rough.sub(0.05), patch);

  // ---- cracks sealed with tar: along the paving joint by the centre line, along the outer wheel
  // path, and across the lanes here and there; glossy black, a few centimetres wide
  const wander = (t: F, seed: F | number, amp: number): F => {
    const s: F = typeof seed === 'number' ? float(seed) : seed;
    return noise01(vec2(t.mul(0.19), s)).sub(0.5).mul(amp).add(noise01(vec2(t.mul(1.6), s.add(3.7))).sub(0.5).mul(amp * 0.22));
  };
  const sealW = (d: F, w: F): F => aaBelow(d, w, fwidth(d).mul(0.8).add(0.001));
  const joint = sealW(abs(lateral.sub(float(0.14).add(wander(along, 1.3, 0.3)))), float(0.022)).mul(smoothstep(0.5, 0.56, fbm01(vec2(along.mul(0.012), 3.1))));
  const outer = sealW(abs(absLat.sub(float(hw - 0.62).add(wander(along, side.mul(2.1).add(4), 0.5)))), float(0.02)).mul(smoothstep(0.55, 0.6, fbm01(vec2(along.mul(0.017), side.mul(4.4)).add(8))));
  const tCell = floor(along.div(7.3));
  const tAt = tCell.mul(7.3).add(hash(tCell.add(100000)).mul(6.3)).add(wander(lateral.add(tCell.mul(3.1)), 7.7, 0.7));
  const tLane = mix(float(1), step(0, lateral.mul(hash(tCell.add(110000)).sub(0.5))), step(0.55, hash(tCell.add(120000))));
  const across = sealW(abs(along.sub(tAt)), float(0.02)).mul(step(hash(tCell.add(130000)), float(0.42))).mul(tLane).mul(step(absLat, float(hw - 0.25)));
  const seal = clamp(max(max(joint, outer), max(across, max(big.seam, small.seam))), 0, 1).mul(mix(float(0.55), float(1), near));
  color = mix(color, vec3(0.026, 0.025, 0.024), seal.mul(0.88));
  // (tar is smoother than the stone round it, not a mirror: glossier still and the low sun draws
  // pale squiggles on the road)
  rough = mix(rough, float(0.64), seal);

  // ---- a manhole cover now and then, in a lane between the wheel paths
  const mCell = floor(along.div(163));
  const mThere = step(hash(mCell.add(200000)), float(0.6));
  const mAt = vec2(step(0.5, hash(mCell.add(210000))).mul(2).sub(1).mul(hw * 0.5 + 0.15), mCell.mul(163).add(hash(mCell.add(220000)).mul(150)).add(6));
  const md = length(rd.sub(mAt));
  const cover = aaBelow(md, 0.31, aaL).mul(mThere);
  const ring = aaBelow(md, 0.36, aaL).mul(mThere).sub(cover);
  const surround = aaBelow(md, 0.62, aaL).mul(mThere).sub(cover).sub(ring);
  // cast iron: a raised grid of ribs in concentric bands, worn bright on top, rust in the hollows
  const local = rd.sub(mAt);
  const ribs = max(smoothstep(0.38, 0.47, abs(local.x.mul(18).fract().sub(0.5))), smoothstep(0.38, 0.47, abs(local.y.mul(18).fract().sub(0.5))));
  const bands = smoothstep(0.4, 0.48, abs(md.mul(11).fract().sub(0.5)));
  const grooves = max(ribs.mul(float(1).sub(near.mul(0.3))), bands).mul(near);
  const iron = mix(vec3(0.032, 0.03, 0.028), vec3(0.06, 0.04, 0.026), smoothstep(0.55, 0.8, fbm01(world.mul(4.3)))).mul(mix(float(0.7), float(1.25), grooves));
  color = mix(color, color.mul(0.62), surround);
  color = mix(color, vec3(0.07, 0.066, 0.062), ring);
  color = mix(color, iron, cover);
  rough = mix(rough, mix(float(0.78), float(0.62), grooves), cover.add(ring));

  // ---- paint: the scan of a worn line laid across each line, so its edges chip and its body
  // wears through to the stone; from further off, where the scan would blur wider, a clean line
  const aa = fwidth(lateral).mul(0.75).add(0.002);
  const wornBroad = fbm01(vec2(along.mul(0.09), lateral.mul(0.6)));
  const period = CENTRE_DASH.paint + CENTRE_DASH.gap;
  const dashPhase = along.div(opts.length / Math.max(1, Math.round(opts.length / period))).fract();
  const aaAlong = fwidth(along).mul(0.75).div(period).add(0.0005);
  const dash = aaBelow(dashPhase, CENTRE_DASH.paint / period, aaAlong).mul(smoothstep(0, aaAlong.mul(2), dashPhase));
  const solid = smoothstep(0.35, 0.65, road.y);
  const edgeAt = hw - LINES.edgeInset;
  const centreLine = aaBelow(absLat, LINES.centreHalf, aa).mul(max(dash, solid));
  const edgeLine = aaBelow(abs(absLat.sub(edgeAt)), LINES.edgeHalf, aa);
  let paintNear: F = max(centreLine, edgeLine);
  if (maps.lines) {
    const atCentre = step(absLat, float(hw * 0.5));
    const t = mix(absLat.sub(edgeAt).div(LINES.edgeHalf), lateral.div(LINES.centreHalf), atCentre);
    const scan = texture(maps.lines, vec2(float(PAINT_SCAN.centre).add(t.mul(PAINT_SCAN.halfWidth)).clamp(0.02, 0.98), along.div(PAINT_SCAN.length).add(mix(side.mul(0.31), float(0.57), atCentre))));
    const worn = mix(mix(scan.x, scan.z, step(0, lateral)), scan.x, atCentre);
    // the scan's chipped outline; where it has worn right through, the body of the line only fades
    const core = aaBelow(abs(t), float(0.72), fwidth(t).add(0.05));
    paintNear = max(worn, core.mul(0.58)).mul(mix(float(1), max(dash, solid), atCentre)).mul(step(abs(t), float(1.6)));
  }
  const farPaint = max(centreLine, edgeLine).mul(0.86);
  const lineFade = smoothstep(14, 38, dist);
  // tyres wear the centre line more than the edge lines; nothing is quite white any more; a
  // repair has taken the paint with it unless it was repainted
  const wear = smoothstep(0.34, 0.66, noise01(rd.mul(7)).mul(0.55).add(wornBroad.mul(0.6)));
  const paint = mix(paintNear, farPaint, lineFade)
    .mul(float(1).sub(wear.mul(mix(float(0.3), float(0.18), step(hw * 0.5, absLat)))))
    .mul(float(1).sub(patch.mul(step(0.45, fresh))));
  const paintColor = vec3(0.64, 0.64, 0.6).mul(mix(float(0.8), float(1.04), wornBroad)).mul(mix(float(1), grain, 0.3));
  color = mix(color, paintColor, paint);
  rough = mix(rough, float(0.6), paint);

  // ---- the edges: grit and dust the traffic throws off, the asphalt crumbling at its very edge,
  // and leaves blown against the verge
  const edgeNoise = fbm01(vec2(along.mul(0.43), side.mul(1.9)).add(2.2));
  const fine = noise01(vec2(along.mul(3.1), lateral.mul(3.1)).add(9.1));
  const dust = float(1).sub(smoothstep(0.05, mix(float(0.35), float(0.95), edgeNoise), toEdge));
  color = mix(color, color.mul(vec3(1.22, 1.14, 1.0)).add(vec3(0.012, 0.01, 0.007)), dust.mul(0.55));
  rough = mix(rough, float(0.96), dust.mul(0.6));
  const crumble = float(1).sub(smoothstep(0.0, aa.add(0.03), toEdge.sub(mix(float(0.0), float(0.16), edgeNoise.mul(0.6).add(fine.mul(0.4))))));
  const soil = vec3(0.058, 0.054, 0.048).mul(mix(float(0.7), float(1.25), grain.mul(0.5).add(fine.mul(0.5))));
  color = mix(color, soil, crumble.mul(0.8));
  rough = mix(rough, float(0.97), crumble);
  if (maps.leaves) {
    const leaf = texture(maps.leaves, rd.div(TILE.leaves).add(vec2(0.13, 0.41)));
    // leaf-shaped: the scan's lighter leaves come through first, in clumps, thick against the edge
    // and thinning to none a metre in
    const shape = dot(leaf.rgb, vec3(0.3, 0.55, 0.15)).sub(0.05).mul(7).clamp(0, 1);
    const clump = fbm01(vec2(along.mul(0.23), side.mul(5.3)));
    const prox = float(1).sub(smoothstep(0.0, mix(float(0.35), float(1.0), edgeNoise), toEdge));
    // (from further off a leaf is less than a pixel and the scan's average is a rusty line: fewer)
    const leaves = smoothstep(0.93, 1.0, shape.mul(0.5).add(clump.mul(0.6)).add(prox.mul(0.38))).mul(float(1).sub(smoothstep(12, 40, dist).mul(0.75))).mul(float(1).sub(paint.mul(0.85)));
    // (averaged over a few metres the scan is a saturated rust: leaves seen from further off go
    // to the dull brown-grey a drift of old leaves is)
    const leafColor = mix(mix(leaf.rgb, vec3(dot(leaf.rgb, vec3(0.33, 0.34, 0.33))), 0.5).mul(vec3(0.7, 0.64, 0.58)), vec3(0.07, 0.058, 0.045), smoothstep(5, 22, dist));
    color = mix(color, leafColor, leaves);
    rough = mix(rough, float(0.85), leaves);
  }

  // ---- water
  // Standing water is drawn only where the pipeline mirrors it (screen-space reflections): with the
  // environment's sky alone a puddle in a wood is a white cut-out. Elsewhere the road is evenly damp.
  const mirrored = RENDER_HINTS.screenReflections;
  // the kit's puddles (sags, the low edge) …
  const planned = opts.puddles
    ? texture(opts.puddles.texture, vec2(lateral.add(hw).div(hw * 2), along.sub(opts.puddles.from).div(opts.puddles.length))).r
    : float(0);
  // … and rain lying where the surface is low: a few broad sheets, the wheel paths, the repairs'
  // tar rings and the strip below the crown at the edges. Few and large, with soft shores.
  const sheet = fbm01(vec2(lateral.mul(0.1), along.mul(0.035)).add(11.3));
  const hollows = fbm01(vec2(lateral.mul(0.2), along.mul(0.11)).add(2.9));
  const low = smoothstep(hw * 0.55, hw, absLat).mul(0.14).add(track.mul(0.05));
  const lying = sheet.mul(0.75).add(hollows.mul(0.35)).add(low).add(planned.mul(0.18));
  const level = mix(float(0.8), float(0.62), wetness);
  const depth = smoothstep(level.sub(0.05), level.add(0.26), lying);
  // never a full mirror: at its deepest the film still lets the asphalt's grain break it up
  const water = depth.mul(smoothstep(0.02, 0.2, wetness)).mul(mirrored).mul(0.72);
  const damp = wetness.mul(mix(float(0.9), float(1), smoothstep(level.sub(0.25), level, lying).mul(mirrored)));
  // under shallow water the asphalt still shows, darker; the paint stays visible through it; tar
  // and paint darken less when wet than the open aggregate does
  color = color.mul(mix(float(1), mix(float(0.62), float(0.85), max(seal, paint)), damp)).mul(mix(float(1), float(0.8), water.mul(float(1).sub(paint.mul(0.5)))));
  // without screen-space reflections (Medium, Low) a rained-on road still needs its sheen: smoother,
  // so the grey sky and the lamps lie in it (moods lane, 04:16)
  const dampRough = mix(rough.mul(0.5).add(0.1), float(0.3), float(1).sub(mirrored).mul(smoothstep(0.5, 0.8, wetness)));
  rough = mix(mix(rough, dampRough, damp), float(0.07), water);

  // in a tunnel the road is dry-ish and the sky's light does not reach it
  const shut = road.x;
  mat.aoNode = float(1).sub(shut.mul(0.92));
  mat.colorNode = color;
  mat.roughnessNode = min(rough, 1).max(0.03);
  // relief: the scan's, the aggregate's close up (whiteout blend); paint, tar and leaves are
  // smoother; shallow water keeps a little of it (a perfectly flat mirror reads as a hole)
  const nBase = unpackRG(nrBase.xy);
  let n: V3 = nBase;
  if (detail) {
    const nd = unpackRG(detail.xy);
    n = vec3(nBase.xy.add(nd.xy.mul(near.mul(0.75).add(0.25))), nBase.z.mul(nd.z)).normalize();
  }
  const smooth = max(max(paint.mul(0.5), seal.mul(0.7)), cover.mul(0.3));
  const strength = mix(float(0.85), float(0.16), water).mul(mix(float(1), float(0.6), damp)).mul(float(1).sub(smooth));
  mat.normalNode = normalMap(packNormal(n), strength);
  // a wet road's reflection is traced over its whole roughness (render/surface-hints.ts), so a
  // puddle's shore does not light up with the sky between the water and the damp asphalt. A dry road
  // is not traced at all: its roughness is above every tier's limit, which saves the reflection pass
  // the work and keeps blurred sky and dark smudges off the asphalt. (The choice is made when the
  // material is built: wetness raised later from 0 draws water mirrored by the sky alone.)
  if (opts.wetness > 0) markWetSurface(mat);
  return {
    material: mat,
    setWetness(value: number): void {
      rain.value = value;
    },
  };
}
