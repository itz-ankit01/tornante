/**
 * Asphalt with a procedural worn double yellow centre line (TSL), a subtle crown, darker oil
 * bands and polished wheel paths, and worn edges that crumble into the leaf-litter shoulders.
 *
 * Geometry contract (world/road-mesh.ts): `uv` = (lateral metres, + = right; distance metres).
 */
import { MeshStandardNodeMaterial, type Texture } from 'three/webgpu';
import { abs, float, fwidth, mix, normalMap, positionWorld, smoothstep, texture, uniform, uv, vec2, vec3, max, min } from 'three/tsl';
import { aaBelow, antiTileWeight, fbm01, noise01, packNormal, sampleAntiTiled, sampleNormalAntiTiled } from './tsl-utils';

export interface RoadMaterialMaps {
  asphaltDiff: Texture;
  /** RG = OpenGL normal XY, B = roughness */
  asphaltNr: Texture;
  litterDiff: Texture;
  /** RG = OpenGL normal XY, B = ambient occlusion */
  litterNao: Texture;
}

export interface RoadMaterialOptions {
  halfWidth: number;
  /** road length; the asphalt repeat along the road is snapped so the loop closes seamlessly */
  length: number;
  closed: boolean;
  marking: 'double-yellow' | 'white-dashed' | 'none';
  /** 0..1, leaf litter amount on the asphalt edges */
  leafLitter: number;
}

/** Asphalt texture repeat in metres (snapped per road so a closed loop has no seam). */
export function asphaltTile(length: number, closed: boolean, nominal = 2.6): number {
  return closed ? length / Math.max(1, Math.round(length / nominal)) : nominal;
}

export function createRoadMaterial(maps: RoadMaterialMaps, opts: RoadMaterialOptions): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  mat.name = 'world/asphalt';

  const lateral = uv().x;
  const along = uv().y;
  const tile = asphaltTile(opts.length, opts.closed);
  const aUv = vec2(lateral, along).div(tile);
  const world = positionWorld.xz;

  // ---- asphalt base, anti-tiled, with macro variation
  const wA = antiTileWeight(world, 1 / 23);
  const asphalt = sampleAntiTiled(maps.asphaltDiff, aUv, wA).rgb;
  const nr = sampleNormalAntiTiled(maps.asphaltNr, aUv, wA);
  const macro = fbm01(world.mul(1 / 17));
  const absLat = abs(lateral);
  // darker oil band along each lane centre, lighter polished wheel paths
  const laneCentre = abs(absLat.sub(opts.halfWidth * 0.5));
  const oil = float(1).sub(smoothstep(0.15, 0.55, laneCentre)).mul(0.1);
  const wheelPath = float(1).sub(smoothstep(0.1, 0.35, abs(laneCentre.sub(0.85)))).mul(0.06);
  const tone = float(0.56).mul(mix(0.86, 1.1, macro)).mul(float(1).sub(oil)).mul(float(1).add(wheelPath));
  let color = asphalt.mul(tone).mul(vec3(1.0, 0.98, 0.95));
  let rough = mix(float(0.86), float(0.98), nr.b).sub(wheelPath.mul(0.5)).add(oil.mul(0.2));

  // ---- double yellow centre line: two 11 cm lines, 12 cm apart, worn
  if (opts.marking === 'double-yellow') {
    const aa = fwidth(lateral).mul(0.75).add(0.002);
    const lineHalf = 0.055;
    const centre = 0.115;
    const line = max(aaBelow(abs(lateral.sub(centre)), lineHalf, aa), aaBelow(abs(lateral.add(centre)), lineHalf, aa));
    const speck = noise01(world.mul(9.0));
    const patches = fbm01(vec2(along.mul(0.11), lateral.mul(0.5)));
    const wear = smoothstep(0.32, 0.62, speck.mul(0.6).add(patches.mul(0.55)));
    const paintCover = line.mul(float(1).sub(wear.mul(0.75))).mul(smoothstep(0.08, 0.4, asphalt.g.mul(2.2).add(0.1)));
    const paint = mix(vec3(0.78, 0.46, 0.03), vec3(0.86, 0.6, 0.09), noise01(world.mul(0.7))).mul(mix(0.85, 1.05, patches));
    color = mix(color, paint, paintCover);
    rough = mix(rough, float(0.62), paintCover);
  } else if (opts.marking === 'white-dashed') {
    const aa = fwidth(lateral).mul(0.75).add(0.002);
    const dash = smoothstep(0.0, 0.02, along.mod(12).sub(9).negate());
    const line = aaBelow(abs(lateral), 0.06, aa).mul(dash);
    color = mix(color, vec3(0.78, 0.78, 0.74), line.mul(0.9));
    rough = mix(rough, float(0.6), line);
  }

  // ---- worn edges crumbling into leaf litter, and leaves blown onto the asphalt
  const edgeDist = float(opts.halfWidth).sub(absLat);
  const edgeNoise = fbm01(world.mul(1.7));
  const crumble = float(1).sub(smoothstep(0.02, 0.55, edgeDist.sub(edgeNoise.mul(0.42))));
  // occasional drifts of leaves only within ~1 m of the edge (single leaves elsewhere are cards)
  const nearEdge = float(1).sub(smoothstep(0.25, 1.1, edgeDist));
  const leafPatch = smoothstep(0.62, 0.82, fbm01(world.mul(0.9))).mul(nearEdge);
  const litterUv = world.mul(1 / 1.9);
  const litter = texture(maps.litterDiff, litterUv).rgb;
  const litterNao = texture(maps.litterNao, litterUv);
  const leafMask = min(float(1), crumble.add(leafPatch.mul(0.7).mul(opts.leafLitter))).mul(opts.leafLitter > 0 ? 1 : 0);
  color = mix(color, litter.mul(litterNao.b.mul(0.35).add(0.65)), leafMask);
  rough = mix(rough, float(0.9), leafMask);

  const n = mix(nr.n, vec3(litterNao.xy.mul(2).sub(1), 0.8).normalize(), leafMask);
  mat.colorNode = color;
  mat.roughnessNode = rough.clamp(0.3, 1);
  mat.normalNode = normalMap(packNormal(n), uniform(vec2(0.9, 0.9)));
  return mat;
}
