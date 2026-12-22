/**
 * Forest floor: leaf litter (dry_decay_leaves + ScatteredLeaves008 + leaves_forest_ground) blended
 * with leafy_grass by distance from the road, macro noise and height-aware weights, with
 * anti-tiling (rotated second samples) on every layer. Shared by the corridor ribbon and the far
 * terrain grid so they match where they meet.
 *
 * Geometry contract: `uv` = world (x, z); attribute `roadDistance` = metres from the centre line.
 */
import { MeshStandardNodeMaterial, type Texture } from 'three/webgpu';
import { attribute, float, mix, normalMap, positionWorld, smoothstep, vec3, max } from 'three/tsl';
import { antiTileWeight, fbm01, noise01, packNormal, sampleAntiTiled, sampleNormalAntiTiled, type F, type V3 } from './tsl-utils';

export interface GroundLayerMaps {
  diff: Texture;
  /** RG = OpenGL normal XY, B = ambient occlusion */
  nao: Texture;
  /** metres covered by one texture repeat */
  size: number;
}

export interface GroundMaterialMaps {
  dryLeaves: GroundLayerMaps;
  scatteredLeaves: GroundLayerMaps;
  forestFloor: GroundLayerMaps;
  grass: GroundLayerMaps;
}

export interface GroundMaterialOptions {
  shoulderEdge: number;
  /** 0..1 */
  leafLitter: number;
}

interface Layer { color: V3; n: V3; ao: F }

function layer(maps: GroundLayerMaps, angle: number, offset: [number, number]): Layer {
  const world = positionWorld.xz;
  const uvL = world.div(maps.size);
  const w = antiTileWeight(world, 1 / (maps.size * 5.3));
  const c = sampleAntiTiled(maps.diff, uvL, w, angle, offset).rgb;
  const nao = sampleNormalAntiTiled(maps.nao, uvL, w, angle, offset);
  return { color: c, n: nao.n, ao: nao.b };
}

/** Height-aware blend: `w` biased by the layers' AO (a height proxy) for crisp natural edges. */
function heightBlend(a: Layer, b: Layer, w: F, sharp = 6): Layer {
  const h = b.ao.sub(a.ao).mul(0.6);
  const t = smoothstep(0, 1, w.add(h.mul(w.mul(float(1).sub(w)).mul(sharp))).clamp(0, 1));
  return { color: mix(a.color, b.color, t), n: mix(a.n, b.n, t).normalize(), ao: mix(a.ao, b.ao, t) };
}

export function createGroundMaterial(maps: GroundMaterialMaps, opts: GroundMaterialOptions): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.92, metalness: 0 });
  mat.name = 'world/ground';
  const world = positionWorld.xz;
  const d = attribute<'float'>('roadDistance', 'float');

  const dry = layer(maps.dryLeaves, 2.1, [0.31, 0.77]);
  const scattered = layer(maps.scatteredLeaves, 1.3, [0.63, 0.19]);
  const floorL = layer(maps.forestFloor, 2.6, [0.11, 0.53]);
  const grass = layer(maps.grass, 0.9, [0.47, 0.29]);

  // warm the fresh yellow-green scattered leaves toward the photo's orange-brown litter
  scattered.color = scattered.color.mul(vec3(1.12, 0.8, 0.5));
  // dry_decay_leaves reads slightly pink under AgX: push it toward orange-brown
  dry.color = dry.color.mul(vec3(1.02, 0.9, 0.72));

  const n1 = fbm01(world.mul(1 / 11));
  const n2 = fbm01(world.mul(1 / 29).add(13.7));
  const n3 = noise01(world.mul(1 / 47).add(-5.1));

  const litter = heightBlend(dry, scattered, smoothstep(0.38, 0.66, n1));
  const away = smoothstep(opts.shoulderEdge + 3, opts.shoulderEdge + 16, d);
  const floorMix = heightBlend(litter, floorL, smoothstep(0.42, 0.7, n2).mul(0.85).mul(away.mul(0.7).add(0.3)));
  const grassW = smoothstep(0.58, 0.82, n3.mul(0.75).add(n1.mul(0.35))).mul(smoothstep(opts.shoulderEdge + 6, opts.shoulderEdge + 26, d)).mul(float(1.1).sub(opts.leafLitter * 0.5)).mul(0.75);
  const g = heightBlend(floorMix, grass, grassW.clamp(0, 0.85), 4);

  // macro variation: large-scale brightness and warmth changes
  const macro = fbm01(world.mul(1 / 71));
  // macro variation, darker under the far canopy (forest floor away from the bright corridor)
  const tint = mix(vec3(0.78, 0.74, 0.68), vec3(1.06, 1.0, 0.92), macro).mul(mix(float(1), float(0.82), away));
  const nearRoad = float(1).sub(smoothstep(opts.shoulderEdge, opts.shoulderEdge + 5, d));
  // thick fresh litter right at the shoulders, as in the photo's foreground
  const color = g.color.mul(tint).mul(mix(vec3(1, 1, 1), vec3(1.06, 0.84, 0.62), nearRoad.mul(opts.leafLitter)));

  mat.colorNode = color;
  mat.roughnessNode = mix(float(0.97), float(0.86), g.ao).sub(grassW.mul(0.08));
  mat.aoNode = max(g.ao, 0.35);
  mat.normalNode = normalMap(packNormal(g.n), float(1.0));
  return mat;
}
