/**
 * Natural rock for cut faces, tunnel bores, fallen stones and wall copings.
 *
 * Two CC0 scans at two scales: a cliff some four metres across gives the large pattern of
 * fractures, staining and ledges (so nothing repeats at arm's length), and a bedded close-up
 * modulates it for sharpness near the camera; their normals add. On top: a tone per bed and
 * block, thin dark lines along every joint and bedding plane, damp streaks below seeps, broad
 * warm and cool patches tens of metres across, soil splashed up from the ditch, moss in the
 * crevices and on ledges, and a cap of dark soil where the turf overhangs the brow.
 *
 * The rock is mapped, not projected: faces carry (metres along, bedding coordinate), so the
 * scans' own strata dip with the beds; stones carry a flat mapping per facet.
 *
 * Geometry contract (elements/rock.ts, stones.ts, tunnel.ts): `uv` = surface coordinates in
 * metres; `uv1` = (bed tone 0..1, seep 0..1); `aData` = (distance to the nearest joint or bedding
 * plane in metres — lamp light 0..1 in a tunnel —, height above the toe in metres, cap 0..1 — or
 * enclosure 0..1 inside a tunnel —, kind: 0 face, 1 loose stone, 2 tunnel).
 */
import { MeshStandardNodeMaterial, type Node, type UniformNode } from 'three/webgpu';
import { abs, float, Fn, mix, normalMap, normalWorldGeometry, positionWorld, smoothstep, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { ROCK_KIND } from './kinds';
import { aData, grunge, luminance, saturate, unpackRG, uv1, type F, type PbrMaps, type V3 } from './tsl';

export interface RockMaterial {
  material: MeshStandardNodeMaterial;
  /** brightness of the tunnel lamps' light on the bore (1 = as built; 0 = lamps off) */
  lamp: UniformNode<'float'>;
}

/** Warm white of the tunnel lamps (linear). */
export const LAMP_COLOR: readonly [number, number, number] = [1.0, 0.85, 0.79];

export function createRockMaterial(macro: PbrMaps, detail: PbrMaps, lamp: UniformNode<'float'> = uniform(1), tone = 1): RockMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = 'dressing/rock';
  const d = aData();
  const first = d.x, height = d.y, capOrEnclosure = d.z, kind = d.w;
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(kind.sub(k))));
  const tunnel = is(ROCK_KIND.tunnel), loose = is(ROCK_KIND.loose);
  const solid = float(1).sub(loose);
  const cap = capOrEnclosure.mul(float(1).sub(tunnel));
  const enclosure = capOrEnclosure.mul(tunnel);
  const seam = mix(first, float(0.5), tunnel);
  const lampLight = first.mul(tunnel);
  const bed = uv1().x, seep = uv1().y;
  const p = positionWorld;
  const m = uv();

  // ---- the two scans
  // (one scan of a few metres shows as a pattern along a long cutting, so two pieces of it change
  // places in broad patches. Never by sliding the mapping about with noise, as it was until round 6:
  // that bent the stone's own cracks into swirls, and every face read as wood grain)
  const far = grunge(m.mul(0.021).add(vec2(0.2, 0.6)));
  const mid = grunge(m.mul(0.047).add(vec2(0.71, 0.13)));
  const stM = m.div(macro.tile), stN = m.div(macro.tile * 1.37).add(vec2(0.43, 0.29));
  const other = smoothstep(0.44, 0.56, mid.g.mul(0.6).add(far.g.mul(0.4)));
  const cM = mix(texture(macro.diff, stM).rgb, texture(macro.diff, stN).rgb, other);
  const nM = mix(texture(macro.nor, stM), texture(macro.nor, stN), other);
  const aoh = macro.aoh ? mix(texture(macro.aoh, stM), texture(macro.aoh, stN), other) : null;
  const aoTex: F = aoh ? aoh.x : float(1);
  const heightTex: F = aoh ? aoh.y : float(0.5);
  const stD = m.div(detail.tile).add(vec2(0.37, 0.11));
  const cD = texture(detail.diff, stD).rgb;
  const nD = texture(detail.nor, stD);
  // the close-up scan sharpens the cliff: its light and dark, and a little of its colour
  const fineTone = luminance(cD).div(0.115).clamp(0.45, 1.7);
  let color: V3 = cM.mul(mix(float(1), fineTone, 0.62));
  color = mix(color, vec3(luminance(cD)).mul(3.6), 0.16);
  // a weathered grey-brown limestone rather than fresh ochre
  // (menu-01's cut faces are grey-brown; at 0.36 ours read orange beside them: nature lane, 04:12)
  // (the cracked limestone of round 6 is pale and ochre as scanned: greyed and darkened to stand
  // beside the scanned cliffs in front of it, which average about 0.11)
  color = mix(color, vec3(luminance(color)), 0.78).mul(vec3(0.4, 0.4, 0.385)).mul(tone);
  let rough: F = mix(nM.z, nD.z, 0.5);

  // ---- broad patches tens of metres across: lighter and darker, warmer and cooler
  color = color.mul(mix(float(0.8), float(1.14), far.r));
  color = mix(color.mul(vec3(1.07, 1.0, 0.9)), color.mul(vec3(0.93, 0.98, 1.05)), mid.r);

  // ---- structure: a tone per bed and block, a thin dark line along every joint and bedding plane
  color = color.mul(mix(float(0.76), float(1.16), bed));
  // (a joint is tight in one place and open in the next: the line comes and goes along its length)
  const open = grunge(vec2(m.x.mul(0.29).add(m.y.mul(0.07)), m.y.mul(0.83))).r;
  const crack = float(1).sub(smoothstep(0.01, 0.055, seam)).mul(solid).mul(smoothstep(0.22, 0.55, open).mul(0.7).add(0.3));
  const recess = float(1).sub(smoothstep(0.0, 0.32, seam)).mul(solid);
  // (the strip of mesh that carries a joint or a ledge is a few centimetres of texture stretched
  // over the step's whole depth: it is drawn as the shadowed gap it is, not as rock)
  color = mix(color.mul(mix(float(1), float(0.82), recess)), vec3(0.04, 0.036, 0.031), crack.mul(0.7));

  // ---- damp streaks below seeps and joints: darker and glossier (u is constant down the face)
  const streaks = grunge(vec2(m.x.mul(0.31), m.y.mul(0.028)));
  const damp = saturate(smoothstep(0.55, 0.8, streaks.g).mul(seep.mul(0.9).add(0.22)).add(crack.mul(0.3))).mul(solid);
  color = color.mul(mix(float(1), float(0.56), damp));
  rough = mix(rough, float(0.42), damp.mul(0.7));

  // ---- soil splashed up at the foot
  const foot = float(1).sub(smoothstep(0.05, 0.9, height)).mul(mid.a.mul(0.6).add(0.4)).mul(float(1).sub(tunnel));
  color = mix(color, vec3(0.17, 0.125, 0.085), foot.mul(0.6));
  rough = mix(rough, float(0.95), foot.mul(0.6));

  // ---- moss: in crevices, on anything facing up (ledges, the tops of stones), where it stays damp
  const up = smoothstep(0.3, 0.8, normalWorldGeometry.y);
  const mossNoise = grunge(p.xz.mul(0.37).add(p.y.mul(0.21)));
  const nook = float(1).sub(smoothstep(0.0, 0.13, seam)).mul(solid);
  const moss = saturate(nook.mul(0.36).add(up.mul(0.85)).add(cap.mul(0.5)).add(damp.mul(0.3)).add(mossNoise.r.sub(0.58).mul(1.7)).add(float(0.5).sub(heightTex).mul(0.5)).sub(0.5))
    .mul(float(1).sub(tunnel.mul(0.8))).mul(float(1).sub(loose.mul(0.5)));
  const mossColor = mix(vec3(0.05, 0.08, 0.022), vec3(0.13, 0.155, 0.04), mossNoise.a);
  color = mix(color, mossColor, moss.mul(0.9));
  rough = mix(rough, float(0.97), moss);
  // pale lichen in small blotches on the open faces
  const lichen = smoothstep(0.7, 0.86, grunge(m.mul(0.53).add(vec2(0.3, 0.8))).r).mul(float(1).sub(moss)).mul(float(1).sub(damp)).mul(float(1).sub(tunnel));
  color = mix(color, mix(vec3(0.5, 0.5, 0.42), vec3(0.44, 0.4, 0.2), mossNoise.a), lichen.mul(0.3));
  // the lip over the brow is topsoil and leaf mould, not rock; where it faces the sky, dry turf
  const soil = smoothstep(0.4, 0.8, cap);
  // (its grain is the soil's own crumb, not the rock scan's bedding: where the bank behind a
  // notch in the brow shows as a face, stripes across it read as a plank)
  const crumb = grunge(m.mul(1.7).add(vec2(0.41, 0.07)));
  const earth = mix(vec3(0.06, 0.047, 0.03), vec3(0.12, 0.096, 0.056), mossNoise.r).mul(mix(float(0.74), float(1.14), crumb.a)).mul(mix(float(0.9), float(1.1), crumb.r));
  color = mix(color, earth, soil.mul(0.92));
  // turf holds on anything a sheep could stand on, and thins out on a steeper bank
  const bank = smoothstep(0.12, 0.62, normalWorldGeometry.y);
  color = mix(color, mix(vec3(0.06, 0.075, 0.024), vec3(0.12, 0.118, 0.045), mossNoise.a), soil.mul(bank).mul(smoothstep(0.3, 0.62, mossNoise.r.mul(0.6).add(crumb.g.mul(0.4)))).mul(0.74));
  rough = mix(rough, float(0.96), soil);

  // a stone or a coping that is asked to be grey (a wall's stone, not the cliff's): `cap` 0.25 on a loose stone
  const grey = smoothstep(0.15, 0.24, capOrEnclosure).mul(float(1).sub(smoothstep(0.26, 0.35, capOrEnclosure))).mul(loose);
  color = mix(color, vec3(luminance(color)).mul(vec3(1.02, 1.04, 1.07)), grey.mul(0.85));

  // ---- a tunnel: hewn, sooty rock that does not shine like wet stone in daylight
  color = mix(color, color.min(vec3(0.2, 0.19, 0.175)), tunnel);
  rough = mix(rough, float(0.9), tunnel.mul(0.8));
  // what the lamps light is the rock as it is …
  const lampLit = color.mul(0.62);
  // … but daylight is lost within a few metres of a portal, whatever the scene's lights and
  // shadow maps would say (a shadow map cannot be trusted along a bore: its own walls are the
  // casters): the surface simply stops answering to them
  const daylight = float(1).sub(smoothstep(0.0, 0.55, enclosure));
  color = color.mul(mix(float(1), daylight.mul(0.97).add(0.03), tunnel));
  // (the scan's own occlusion is deep: a face out of the sun went black, so it is lifted outside the tunnel)
  const ao = mix(aoTex.mul(0.4).add(0.6), aoTex, tunnel).mul(mix(float(1), float(0.6), crack)).mul(mix(float(1), float(0.9), recess)).mul(mix(float(1), float(0.1), enclosure))
    // (a cut face out of the sun is lit by the road and the lake in front of it, which the sky's light alone leaves out)
    .mul(mix(float(1.55), float(1), tunnel));

  mat.colorNode = color;
  mat.roughnessNode = rough.clamp(0.3, 1);
  mat.metalnessNode = float(0);
  mat.aoNode = ao;
  // both scans' relief; softer under moss and soil
  const relief = nM.xy.sub(0.5).add(nD.xy.sub(0.5).mul(0.8)).add(0.5).clamp(0.02, 0.98);
  mat.normalNode = normalMap(unpackRG(relief, 1).mul(0.5).add(0.5), mix(float(1.5), float(0.45), saturate(moss.add(soil))));
  // lamp light: pools, so the light a vertex carries is steepened a little
  // (a little of every lamp's light finds its way round the bore: it is never quite black between the pools)
  mat.emissiveNode = lampLit.mul(vec3(LAMP_COLOR[0], LAMP_COLOR[1], LAMP_COLOR[2])).mul(lampLight.mul(lampLight.mul(0.6).add(0.4)).add(enclosure.mul(0.11))).mul(lamp);
  // and no sun at all once inside
  mat.receivedShadowNode = Fn(([shadow]: [Node]) => (shadow as F).mul(float(1).sub(smoothstep(0.02, 0.2, enclosure)))) as unknown as () => Node;
  return { material: mat, lamp };
}
