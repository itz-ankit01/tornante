/**
 * The road after rain: worn asphalt with repair patches, white edge lines and a centre line that
 * is dashed where overtaking is allowed and solid through bends, damp all over, with standing
 * water in the ruts, along the edges and wherever the roadside kit's plan says a puddle lies.
 *
 * The water is what makes the picture: where it stands the surface goes dark, flat and mirror
 * smooth, so the sky, the trees and the car's lights show in it — through the environment light
 * at least, and through the render lane's screen-space reflections when they are on.
 *
 * Geometry contract (road-ribbon.ts): `uv` = (lateral metres, + = right; distance metres);
 * `aRoad` = (how shut in the road is, 0..1; centre line solid, 0 or 1).
 */
import { MeshStandardNodeMaterial, type Texture } from 'three/webgpu';
import { abs, attribute, float, fwidth, max, min, mix, normalMap, positionWorld, smoothstep, step, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { aaBelow, fbm01, noise01, packNormal, unpackRG, type F } from '../../world/materials/tsl-utils';
import { markWetSurface, RENDER_HINTS } from '../../render';

export interface RoadMaps {
  asphaltDiff: Texture;
  /** RG = OpenGL normal XY, B = roughness */
  asphaltNr: Texture;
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

export function createLakeRoadMaterial(maps: RoadMaps, opts: RoadMaterialOptions): RoadMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0 });
  mat.name = 'route/road';
  const rain = uniform(opts.wetness);

  const lateral = uv().x, along = uv().y;
  const road = attribute<'vec2'>('aRoad', 'vec2');
  // the rain does not fall in the tunnel: a few metres in, the road is only damp from the tyres
  const wetness = rain.mul(float(1).sub(road.x.mul(0.85)));
  const world = positionWorld.xz;
  const hw = opts.halfWidth;
  const tile = opts.length / Math.max(1, Math.round(opts.length / 3.4));
  const aUv = vec2(lateral, along).div(tile);

  // ---- asphalt: two scales against tiling, broad tonal patches, tar repairs
  const base = texture(maps.asphaltDiff, aUv).rgb;
  const large = texture(maps.asphaltDiff, vec2(lateral.mul(0.31).add(0.4), along.mul(0.097))).rgb;
  const nr = texture(maps.asphaltNr, aUv);
  const macro = fbm01(world.mul(1 / 19));
  const absLat = abs(lateral);
  const laneCentre = abs(absLat.sub(hw * 0.5));
  // tyres polish two tracks in each lane; oil darkens the strip between them
  const track = float(1).sub(smoothstep(0.12, 0.42, abs(laneCentre.sub(0.82))));
  const oil = float(1).sub(smoothstep(0.1, 0.5, laneCentre)).mul(0.12);
  // repairs: long rectangles of darker, smoother tar
  const patchNoise = fbm01(vec2(along.mul(0.021), lateral.mul(0.11)).add(7.7));
  const patch = smoothstep(0.66, 0.7, patchNoise).mul(step(0.0, lateral.mul(patchNoise.sub(0.5))));
  let color = base.mul(mix(vec3(0.82, 0.82, 0.84), large.mul(4.2).clamp(0.6, 1.5), 0.55)).mul(mix(float(0.78), float(1.12), macro)).mul(float(1).sub(oil)).mul(track.mul(0.08).add(1));
  color = mix(color, color.mul(0.62), patch);
  // dry asphalt is matte: the wheel tracks and the tar repairs are only a little smoother, so the
  // low sun does not pick them out as glossy stripes and patches
  let rough: F = mix(float(0.8), float(0.96), nr.z).sub(track.mul(0.05)).sub(patch.mul(0.06));

  // ---- markings
  const aa = fwidth(lateral).mul(0.75).add(0.002);
  const speck = noise01(vec2(lateral.mul(7.0), along.mul(7.0)));
  const wornBroad = fbm01(vec2(along.mul(0.09), lateral.mul(0.6)));
  const wear = smoothstep(0.34, 0.66, speck.mul(0.55).add(wornBroad.mul(0.6)));
  const period = CENTRE_DASH.paint + CENTRE_DASH.gap;
  const dashPhase = along.div(opts.length / Math.max(1, Math.round(opts.length / period))).fract();
  const aaAlong = fwidth(along).mul(0.75).div(period).add(0.0005);
  const dash = aaBelow(dashPhase, CENTRE_DASH.paint / period, aaAlong).mul(smoothstep(0, aaAlong.mul(2), dashPhase));
  const solid = smoothstep(0.35, 0.65, road.y);
  const centre = aaBelow(absLat, LINES.centreHalf, aa).mul(max(dash, solid));
  const edge = aaBelow(abs(absLat.sub(hw - LINES.edgeInset)), LINES.edgeHalf, aa);
  // tyres wear the centre line more than the edge lines, and nothing is quite white any more
  const paint = max(centre.mul(float(1).sub(wear.mul(0.55))), edge.mul(float(1).sub(wear.mul(0.4)))).mul(smoothstep(0.05, 0.3, base.g.mul(2.4)));
  color = mix(color, vec3(0.66, 0.66, 0.62).mul(mix(float(0.82), float(1.05), wornBroad)), paint);
  rough = mix(rough, float(0.55), paint);

  // ---- water
  // Standing water is drawn only where the pipeline mirrors it (screen-space reflections): with the
  // environment's sky alone a puddle in a wood is a white cut-out. Elsewhere the road is evenly damp.
  const mirrored = RENDER_HINTS.screenReflections;
  // the kit's puddles (sags, the low edge) …
  const planned = opts.puddles
    ? texture(opts.puddles.texture, vec2(lateral.add(hw).div(hw * 2), along.sub(opts.puddles.from).div(opts.puddles.length))).r
    : float(0);
  // … and rain lying where the surface is low: a few broad sheets and the strip below the crown at
  // the edges. Few and large, with soft shores: a film thinning out over the asphalt, not a hole.
  const sheet = fbm01(vec2(lateral.mul(0.1), along.mul(0.035)).add(11.3));
  const hollows = fbm01(vec2(lateral.mul(0.2), along.mul(0.11)).add(2.9));
  const low = smoothstep(hw * 0.55, hw, absLat).mul(0.14).add(track.mul(0.05));
  // the kit's sags draw the sheets towards them instead of standing as small ponds of their own
  // (small dark ovals read as holes)
  const lying = sheet.mul(0.75).add(hollows.mul(0.35)).add(low).add(planned.mul(0.18));
  // more rain, more of it under water: at wetness 1 about a fifth of the road, at 0.85 (the lake
  // scene) about 15 %, at 0.5 only the deepest sheets (`lying` has its median at 0.58, its 85th
  // percentile at 0.71: world/materials/noise-texture.ts sampled, 2026-12-22). The shore is wide:
  // the film thins out over a metre or two instead of ending at a line.
  const level = mix(float(0.8), float(0.62), wetness);
  const depth = smoothstep(level.sub(0.05), level.add(0.26), lying);
  // never a full mirror: at its deepest the film still lets the asphalt's grain break the
  // reflection up a little. A perfect mirror close to the car showed the dark tree line as a flat
  // dark oval against the softer sheen of the damp road round it: a hole.
  const water = depth.mul(smoothstep(0.02, 0.2, wetness)).mul(mirrored).mul(0.72);
  // the rest is damp: darker and smoother, evenly (patches of damp would read as smudges in the
  // sky's reflection), a little wetter where water lies close
  const damp = wetness.mul(mix(float(0.9), float(1), smoothstep(level.sub(0.25), level, lying).mul(mirrored)));
  // under shallow water the asphalt still shows, darker; the paint stays visible through it
  color = color.mul(mix(float(1), float(0.62), damp)).mul(mix(float(1), float(0.8), water.mul(float(1).sub(paint.mul(0.5)))));
  // a film, not a pane of glass: the reflection is a touch soft, as on real shallow water
  rough = mix(mix(rough, rough.mul(0.5).add(0.1), damp), float(0.07), water);

  // in a tunnel the road is dry-ish and the sky's light does not reach it
  const shut = road.x;
  mat.aoNode = float(1).sub(shut.mul(0.92));
  mat.colorNode = color;
  mat.roughnessNode = min(rough, 1).max(0.03);
  // shallow water keeps a little of the asphalt's relief: a perfectly flat mirror reads as a hole
  mat.normalNode = normalMap(packNormal(unpackRG(nr.xy)), mix(float(0.85), float(0.16), water).mul(mix(float(1), float(0.6), damp)));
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
