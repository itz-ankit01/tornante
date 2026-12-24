/**
 * The ground of the lake route: scanned materials laid by what the land is doing.
 *
 *   meadow        on open, gentle ground
 *   wood floor    under the broadleaf wood, and along the verges
 *   needle litter under the conifers
 *   rock          where it is steep, on cut faces and embankments, and above the tree line
 *   snow          from the snow line up, thinning on the steepest faces
 *
 * Where the woods are comes from the cover map the placement rules are also read from
 * (src/route/cover.ts), so the floor under the trees is the floor of that wood; outside the map
 * (the far mountains) woods climb to a tree line by rule. Beyond the distance at which real
 * trees stop being drawn the woods are painted onto the slopes as a dark, mottled canopy.
 * Each layer is sampled at two scales, tinted by broad noise and rotated against itself, so no
 * tiling shows on a hillside a kilometre away; after rain everything is a little darker and
 * smoother, and the shore is wet.
 *
 * Geometry contract: attribute `uv` = world (x, z); `aSurf` = (metres from the paved edge, cut
 * depth, fill height, unused).
 */
import { type DataTexture, MeshStandardNodeMaterial, type Texture, Vector2, Vector4 } from 'three/webgpu';
import { abs, attribute, cameraPosition, clamp, dot, float, length, luminance, max, min, mix, normalMap, normalize, normalWorldGeometry, positionWorld, select, smoothstep, texture, uniform, vec2, vec3 } from 'three/tsl';
import { fbm01, noise01, packNormal, rotate2, unpackRG, type F, type V2, type V3 } from '../../world/materials/tsl-utils';

/** 1 below `from`, 0 above `to` (a smoothstep running down; its edges must rise for the shader). */
const fall = (from: number | F, to: number | F, x: F): F => float(1).sub(smoothstep(from as number, to as number, x)) as F;

export interface TerrainMaps {
  meadowDiff: Texture;
  meadowNao: Texture;
  floorDiff: Texture;
  floorNao: Texture;
  needleDiff: Texture;
  rockDiff: Texture;
  rockNao: Texture;
  /** R = broadleaf wood, G = conifer wood, B = bare ground, A = real trees are planted here; over `coverRect` */
  cover: DataTexture;
}

export interface TerrainMaterialOptions {
  /** world rectangle the cover map lies over: min x, min z, size x, size z */
  coverRect: [number, number, number, number];
  waterLevel: number;
  /** height above the water where snow lies, metres */
  snowLine: number;
  /** highest woods outside the cover map, metres above the water */
  treeLine: number;
  /** 0 dry … 1 soaked */
  wetness: number;
  /** colours of the grass and the wood floors (config/scene-lake.ts Surroundings); default 'green' */
  surroundings?: 'autumn' | 'green';
}

export interface TerrainMaterial {
  material: MeshStandardNodeMaterial;
  /** distance from the camera over which the painted canopy takes over from real trees, metres */
  setCanopyFade(start: number, end: number): void;
  setWetness(value: number): void;
}

interface Layer { color: V3; n: V3; ao: F }

export function createTerrainMaterial(maps: TerrainMaps, opts: TerrainMaterialOptions): TerrainMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  const autumn = opts.surroundings === 'autumn';
  mat.name = 'route/terrain';

  const world = positionWorld.xz;
  const surf = attribute<'vec4'>('aSurf', 'vec4');
  const height = positionWorld.y.sub(opts.waterLevel);
  const slope = float(1).sub(normalWorldGeometry.y);
  const canopyFade = uniform(new Vector2(420, 760));
  const wetness = uniform(opts.wetness);
  const coverRect = uniform(new Vector4(...opts.coverRect));

  // ---- noise at three scales (one fetch each of the shared texture)
  const nBroad = fbm01(world.mul(1 / 137));
  const nMid = fbm01(world.mul(1 / 31).add(5.3));
  const nFine = noise01(world.mul(1 / 6.5));

  // ---- steep ground takes its scans from the side, or they smear down the face: along x or along z,
  // whichever the face runs more nearly along (one fixed diagonal smeared every face across it)
  const alongFace = select(abs(normalWorldGeometry.x).greaterThan(abs(normalWorldGeometry.z)), world.y, world.x);
  const sideUv = vec2(alongFace, positionWorld.y);
  const ground2d = select(slope.greaterThan(0.34), sideUv, world) as unknown as V2;

  // ---- a layer: near sample, plus a larger rotated one that carries it into the distance
  const layer = (diff: Texture, nao: Texture | null, size: number, far: number, angle: number): Layer => {
    const uvNear: V2 = ground2d.div(size);
    const uvFar: V2 = rotate2(ground2d, float(angle)).div(far).add(vec2(0.37, 0.71));
    const cNear = texture(diff, uvNear).rgb, cFar = texture(diff, uvFar).rgb;
    // the far sample takes over with distance; up close it only varies the tone
    const dist = length(positionWorld.sub(cameraPosition));
    const t = smoothstep(size * 6, size * 40, dist);
    const tone = cFar.div(max(vec3(0.02), vec3(0.18, 0.2, 0.14))).clamp(0.55, 1.6);
    const color = mix(cNear.mul(mix(vec3(1, 1, 1), tone, 0.45)), cFar, t) as V3;
    if (!nao) return { color, n: vec3(0, 0, 1) as V3, ao: float(1) };
    const s = texture(nao, uvNear);
    return { color, n: unpackRG(s.xy), ao: s.z };
  };
  const meadow = layer(maps.meadowDiff, maps.meadowNao, 5.2, 37, 1.1);
  const floorL = layer(maps.floorDiff, maps.floorNao, 3.4, 23, 2.3);
  const needles = layer(maps.needleDiff, null, 3.0, 19, 0.7);

  // rock: laid flat on gentle ground, wrapped down the face where it is steep
  const rockTop = world.div(13), rockSide = sideUv.div(13);
  // (from about 35 degrees: laid from above, a scan on a 60 degree slope is drawn out to twice its length and read as bark)
  const sideW = smoothstep(0.16, 0.24, slope);
  // (two pieces of the scan at two sizes change places in patches, or a high bank repeats every 13 m)
  const swap = smoothstep(0.44, 0.58, nMid.mul(0.5).add(nFine.mul(0.5)));
  const rockSideB = rotate2(sideUv, float(0.35)).div(21).add(vec2(0.31, 0.17));
  const rockColor = mix(texture(maps.rockDiff, rockTop).rgb, mix(texture(maps.rockDiff, rockSide).rgb, texture(maps.rockDiff, rockSideB).rgb, swap), sideW) as V3;
  const rockBig = texture(maps.rockDiff, rotate2(ground2d, float(0.9)).div(61)).rgb;
  const rockNao = texture(maps.rockNao, select(slope.greaterThan(0.2), rockSide, rockTop) as unknown as V2);
  const rock: Layer = { color: rockColor.mul(mix(vec3(1, 1, 1), rockBig.mul(3.2).clamp(0.6, 1.5), 0.5)) as V3, n: unpackRG(rockNao.xy), ao: rockNao.z };

  // ---- where the woods are
  const coverUv = world.sub(coverRect.xy).div(coverRect.zw);
  const inMap = smoothstep(0.0, 0.02, min(min(coverUv.x, coverUv.y), min(float(1).sub(coverUv.x), float(1).sub(coverUv.y))));
  const cover = texture(maps.cover, coverUv.clamp(0.001, 0.999));
  // outside the map: conifers up to the tree line, thinner where it is steep
  const ruleConifer = fall(opts.treeLine - 140, opts.treeLine + 60, height.add(nBroad.sub(0.5).mul(240))).mul(fall(0.4, 0.62, slope)).mul(smoothstep(0.25, 0.5, nMid.mul(0.6).add(nBroad.mul(0.6))));
  const broadleaf = cover.r.mul(inMap);
  const conifer = mix(ruleConifer, cover.g, inMap);
  const bare = cover.b.mul(inMap);

  // ---- weights
  const cut = surf.y, fill = surf.z, roadGap = surf.x;
  const rockW = clamp(
    smoothstep(0.3, 0.5, slope.add(nMid.sub(0.5).mul(0.2)))
      .add(smoothstep(0.5, 2.2, cut).mul(0.9))
      .add(smoothstep(0.8, 2.5, fill).mul(0.8))
      .add(smoothstep(opts.treeLine, opts.treeLine + 260, height.add(nBroad.sub(0.5).mul(200))).mul(0.85))
      .add(bare.mul(0.5)),
    0,
    1,
  );
  // verges: the mown, littered strip beside the road reads as wood floor even in the open
  const verge = fall(1.5, 7, roadGap).mul(0.55);
  const floorW = clamp(broadleaf.mul(1.15).add(verge).add(nFine.sub(0.5).mul(0.3)), 0, 1).mul(float(1).sub(conifer));
  const needleW = clamp(conifer.mul(1.2).add(nFine.sub(0.5).mul(0.25)), 0, 1);

  // meadow tone: lush in the hollows, drier on the ribs. The scan averages olive (R as high as G,
  // almost no blue: linear 0.083, 0.078, 0.014), which read as tan sand on the slopes in daylight;
  // grass is green: about 0.045, 0.075, 0.02 lush and 0.07, 0.083, 0.021 dry (nature lane, round 4)
  // (autumn: the scan's own gold, lit by a low sun, is the evening look)
  const meadowTint = autumn
    ? mix(vec3(0.7, 1.08, 0.5), vec3(1.05, 1.1, 0.62), smoothstep(0.35, 0.7, nBroad)).mul(mix(float(0.9), float(1.25), nMid))
    : mix(vec3(0.6, 1.04, 1.3), vec3(0.9, 1.12, 1.4), smoothstep(0.35, 0.7, nBroad)).mul(mix(float(0.85), float(1.15), nMid));
  let color = meadow.color.mul(meadowTint) as V3;
  let n = meadow.n;
  let ao = meadow.ao;
  let rough: F = float(0.9);
  const blend = (l: Layer, w: F, r: number, tint?: V3): void => {
    color = mix(color, tint ? l.color.mul(tint) : l.color, w) as V3;
    n = mix(n, l.n, w).normalize() as V3;
    ao = mix(ao, l.ao, w);
    rough = mix(rough, float(r), w);
  };
  // the wood floors: dark earth, leaf mould and moss, not the bright tan of the scans' own exposure
  // (forest floor scan averages 0.29, 0.25, 0.12 and the needle scan 0.35, 0.23, 0.14: under a
  // wood they read as a sunlit lawn and as salmon-pink sand)
  const moss = smoothstep(0.45, 0.7, nMid.mul(0.7).add(nFine.mul(0.3)));
  blend(floorL, floorW, 0.93, autumn ? vec3(0.9, 1.04, 0.74) as V3 : mix(vec3(0.27, 0.28, 0.26), vec3(0.2, 0.3, 0.2), moss) as V3);
  // (autumn: russet needles, moss and bracken; the scan's own tan read as bare orange sand)
  blend(needles, needleW, 0.95, autumn ? mix(vec3(0.2, 0.28, 0.2), vec3(0.15, 0.29, 0.12), moss) as V3 : mix(vec3(0.15, 0.25, 0.2), vec3(0.11, 0.26, 0.13), moss.mul(0.8)) as V3);
  // rock: a little greyer than the drone scan's ochre
  const rockGrey = autumn ? rock.color : mix(rock.color, vec3(luminance(rock.color)), 0.35).mul(vec3(0.95, 0.98, 1.06)) as V3;
  blend({ color: rockGrey, n: rock.n, ao: rock.ao }, rockW, 0.84, (autumn ? mix(vec3(0.8, 0.8, 0.82), vec3(1.0, 0.97, 0.9), nBroad) : mix(vec3(0.82, 0.82, 0.84), vec3(1.0, 0.97, 0.92), nBroad)) as V3);
  // autumn: grass is tussocks with shade between them, tawny here and still green there; without this
  // a slope past the reach of the grown grass is one smooth sheet of colour
  if (autumn) {
    const near = float(1).sub(smoothstep(120, 420, length(positionWorld.sub(cameraPosition))));
    const tuft = noise01(ground2d.div(1.35)).mul(0.6).add(noise01(ground2d.div(0.55).add(7.7)).mul(0.4));
    const shade = mix(float(1), mix(float(0.42), float(1.18), smoothstep(0.28, 0.62, tuft)), near.mul(0.85));
    const patch = smoothstep(0.42, 0.68, nMid.mul(0.6).add(nFine.mul(0.4)));
    // (under firs the floor is mostly moss and bilberry, so greener and darker there)
    const hue = mix(mix(vec3(1, 1, 1), vec3(0.62, 0.86, 0.72), patch.mul(0.75)), vec3(0.4, 0.68, 0.42), needleW.mul(patch.mul(0.6).add(0.3))) as V3;
    const grown = float(1).sub(rockW).mul(float(1).sub(bare.mul(0.5)));
    color = color.mul(mix(vec3(1, 1, 1), hue.mul(shade), grown)) as V3;
  }
  // past the reach of the ground-cover field (src/flora/cover-field.ts, 30 m on Medium) the wood
  // floor is what its low plants make of it from a distance: a mottled dark green, not bare earth
  const camDist = length(positionWorld.sub(cameraPosition));
  const carpet = smoothstep(14, 34, camDist).mul(clamp(floorW.add(needleW.mul(0.7)).mul(1.3), 0, 1)).mul(float(1).sub(rockW)).mul(float(1).sub(bare));
  const carpetColor = mix(vec3(0.016, 0.03, 0.009), vec3(0.045, 0.068, 0.019), smoothstep(0.3, 0.75, nFine.mul(0.6).add(nMid.mul(0.4)))) as V3;
  if (!autumn) color = mix(color, carpetColor, carpet.mul(0.72)) as V3;
  // grass and litter seen edge-on are darker and deeper in colour than seen from above: the blades'
  // sides and the shade between them (the slopes beside the road are nearly always seen edge-on)
  const toEye = normalize(cameraPosition.sub(positionWorld));
  const edgeOn = float(1).sub(smoothstep(0.04, 0.5, dot(normalWorldGeometry, toEye).clamp(0, 1)));
  const soft = float(1).sub(rockW).mul(float(1).sub(bare.mul(0.6)));
  if (!autumn) color = color.mul(mix(vec3(1, 1, 1), vec3(0.7, 0.78, 0.6), edgeOn.mul(soft))) as V3;

  // ---- painted canopy where real trees are no longer drawn
  const dist = length(positionWorld.sub(cameraPosition));
  const wood = max(broadleaf, conifer).mul(float(1).sub(rockW.mul(0.8)));
  // (also wherever no real trees are planted at all: far from the road, and outside the map; and
  // partly under the planted trees from a little way off, so a wood reads as one mass with the
  // trees standing out of it, not as trunks dotted over bare ground)
  const planted = cover.a.mul(inMap);
  const canopyW = wood.mul(max(max(smoothstep(canopyFade.x, canopyFade.y, dist), float(1).sub(planted)), smoothstep(70, 260, dist).mul(0.72)));
  // crowns: a mottle of light and dark at tree size, stands and gaps at wood size; greener for
  // broadleaf, blacker for conifer
  const crowns = noise01(world.mul(1 / 4.2)).mul(0.6).add(noise01(world.mul(1 / 9.7).add(3.1)).mul(0.4));
  const stands = fbm01(world.mul(1 / 47).add(9.1)).mul(0.6).add(nBroad.mul(0.4));
  // (as dark as the trees that stand in it: a wood seen from across the water is a near-black
  // green mass, and the low sun is warm, so the paint leans to blue-green to stay green under it)
  const canopyColor = mix(vec3(0.012, 0.031, 0.019), vec3(0.03, 0.06, 0.021), broadleaf.div(max(wood, 0.001)).clamp(0, 1))
    .mul(mix(float(0.42), float(1.5), crowns))
    .mul(mix(float(0.6), float(1.3), smoothstep(0.3, 0.72, stands)));
  color = mix(color, canopyColor, canopyW) as V3;
  // leaves scatter: no sheen along the ridges
  rough = mix(rough, float(1), canopyW);
  ao = mix(ao, mix(float(0.5), float(1), crowns), canopyW);

  // ---- snow
  // it lies in the gullies and thins on the ribs, so its edge runs in streaks down the mountain
  const streak = fbm01(world.mul(1 / 83).add(2.2));
  // above the tree line a mountain face is ribs of pale rock and dark gullies, scree fans and
  // shadowed couloirs, not one even grey-green: broad light and dark streaks down the slope,
  // strongest where it is steep (nature lane, round 4)
  const alpine = smoothstep(opts.treeLine - 40, opts.treeLine + 220, height.add(nBroad.sub(0.5).mul(160))).mul(float(1).sub(conifer.mul(0.8)));
  const ribs = fbm01(vec2(world.x.add(world.y.mul(0.35)).div(57), height.div(240)).add(4.7));
  const steepness = smoothstep(0.25, 0.6, slope);
  const relief = mix(float(1), mix(float(0.58), float(1.32), smoothstep(0.3, 0.72, ribs.mul(0.7).add(streak.mul(0.3)))), alpine.mul(steepness.mul(0.7).add(0.3)));
  if (!autumn) color = color.mul(relief).mul(mix(vec3(1, 1, 1), vec3(0.95, 0.97, 1.03), alpine)) as V3;
  const snowW = smoothstep(opts.snowLine - 110, opts.snowLine + 140, height.add(nBroad.sub(0.5).mul(280)).add(streak.sub(0.5).mul(260)).add(nMid.sub(0.5).mul(90))).mul(fall(0.42, 0.74, slope.add(nFine.sub(0.5).mul(0.16)).add(streak.sub(0.5).mul(0.2))));
  color = mix(color, vec3(0.8, 0.84, 0.9).mul(mix(float(0.86), float(1.04), nFine)), snowW) as V3;
  rough = mix(rough, float(0.62), snowW);
  n = mix(n, vec3(0, 0, 1), snowW.mul(0.7)).normalize() as V3;

  // ---- the beach: a strip of grey-brown pebbles and gravel where the water laps, never a lawn
  // running straight into the lake; broken by the noise so it is wider in the coves
  const beach = fall(0.55, 1.25, height.add(nMid.sub(0.5).mul(0.9)).add(nFine.sub(0.5).mul(0.35))).mul(fall(0.45, 0.7, slope)).mul(float(1).sub(snowW));
  const pebbles = texture(maps.rockDiff, rotate2(world, float(1.9)).div(1.7)).rgb;
  const gravel = texture(maps.rockDiff, world.div(0.9).add(0.43)).rgb;
  const beachColor = mix(pebbles, gravel, nFine).mul(vec3(0.86, 0.82, 0.74)).mul(mix(float(0.8), float(1.15), nMid));
  color = mix(color, beachColor, beach) as V3;
  rough = mix(rough, float(0.8), beach);
  n = mix(n, rock.n, beach.mul(0.6)).normalize() as V3;
  // ---- wet after rain, and wet where the water reaches: a dark, glossy line at the edge
  const shore = fall(0.05, 1.6, height.add(nFine.sub(0.5).mul(0.5)));
  const edge = fall(0.04, 0.38, height.add(nFine.sub(0.5).mul(0.12)));
  const wet = clamp(wetness.mul(0.45).add(shore.mul(0.6)).add(edge.mul(0.5)), 0, 1).mul(float(1).sub(snowW));
  color = color.mul(mix(float(1), float(0.55), wet)) as V3;
  rough = mix(rough, rough.mul(0.42), wet).clamp(0.18, 1);
  // under water the bed goes dark and green
  const under = fall(-1.2, 0.0, height);
  color = mix(color, color.mul(vec3(0.35, 0.5, 0.45)), under) as V3;

  mat.colorNode = color;
  mat.roughnessNode = rough;
  mat.aoNode = max(ao, 0.3);
  // far away the scanned detail averages out: the rock's own scanned relief, laid large, keeps
  // slopes from going smooth. (Slopes taken from the noise texture would band: it has 8 bits.)
  const farDetail = smoothstep(250, 1400, dist);
  const broadRelief = unpackRG(texture(maps.rockNao, world.div(170).add(0.21)).xy);
  n = n.add(vec3(broadRelief.xy.mul(1.5), 0).mul(farDetail)).normalize() as V3;
  // the painted woods are not flat: the same relief at the size of crowns catches the low sun
  const crownRelief = unpackRG(texture(maps.rockNao, rotate2(world, float(0.6)).div(21).add(0.63)).xy);
  n = n.add(vec3(crownRelief.xy.mul(2.4), 0).mul(canopyW)).normalize() as V3;
  mat.normalNode = normalMap(packNormal(n), float(1.0));
  return {
    material: mat,
    setCanopyFade(start: number, end: number): void {
      canopyFade.value.set(start, Math.max(start + 1, end));
    },
    setWetness(value: number): void {
      wetness.value = value;
    },
  };
}
