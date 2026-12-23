/**
 * Weathered roadside metal: hot-dip galvanised steel (guardrail beams, posts, sign posts),
 * bolts, cast iron (drain grates), aluminium (sign backs) and black plastic caps, in one
 * double-sided material so thin sheet needs no back faces.
 *
 * Nothing is clean: zinc dulls to a matte grey patina in patches, spangle shows where it is
 * fresh, dirt streaks run down from the top edges, road spray browns the bottom, rust blooms at
 * scrapes and fixings, and algae greens the foot of posts.
 *
 * A guardrail beam is old zinc: a dull, pale grey patina over most of it (not a mirror: fresh zinc
 * is the exception), grime thrown up by the traffic along its lower edge, and a rust stain running
 * down from the splice bolts at every post.
 *
 * Geometry contract: `uv` in metres (u across/along, v up or around the part);
 * `aData` = (tone 0..1 patina, wear 0..1 scrape and rust, height above ground in metres, kind);
 * on a guardrail beam `uv1` = (metres to the nearest post, 1).
 */
import { DoubleSide, MeshStandardNodeMaterial, type UniformNode } from 'three/webgpu';
import { abs, faceDirection, float, mix, normalWorldGeometry, smoothstep, uniform, uv, vec2, vec3 } from 'three/tsl';
import { aData, grunge, saturate, uv1, type F, type V3 } from './tsl';
import { STEEL_KIND } from './kinds';
import { LAMP_COLOR } from './rock';

export { STEEL_KIND };

/** `lamp`: the brightness of the tunnel lamps (their lenses glow by it), shared with the rock material. */
export function createSteelMaterial(lamp: UniformNode<'float'> = uniform(1)): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ side: DoubleSide });
  mat.name = 'dressing/steel';
  const d = aData();
  const tone = d.x, wear = d.y, height = d.z, kind = d.w;
  const u = uv();
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(kind.sub(k))));
  const hardware = is(STEEL_KIND.hardware), iron = is(STEEL_KIND.castIron), alu = is(STEEL_KIND.aluminium), plastic = is(STEEL_KIND.plastic), lens = is(STEEL_KIND.lamp);

  const big = grunge(u.mul(0.37).add(vec2(0.13, 0.71)));
  const mid = grunge(u.mul(2.1));
  const fine = grunge(u.mul(3.3).add(vec2(0.5, 0.2)));
  // rain tracks: several widths in one fetch, coming and going along the part so they never line up like a barcode
  const drips = grunge(vec2(u.x.mul(0.47), u.y.mul(0.29)));
  const runs = smoothstep(0.3, 0.72, grunge(vec2(u.x.mul(0.19).add(0.37), u.y.mul(0.11).add(0.61))).r);

  // ---- zinc: bright with spangle where fresh, dull grey where the patina has formed (years of it
  // on a mountain road: most of the beam). A metal that mirrored the sky turned the rails navy.
  const patina = saturate(tone.mul(0.6).add(big.r.sub(0.5).mul(0.65)).add(mid.r.sub(0.5).mul(0.2)).add(0.5));
  const spangle = fine.b.sub(0.5).mul(float(1).sub(patina.mul(0.8)));
  // (weathered zinc is a mid grey: brighter and it turns white in the sun)
  let color: V3 = mix(vec3(0.5, 0.515, 0.53), vec3(0.4, 0.402, 0.395), patina).mul(spangle.mul(0.09).add(1)).mul(mix(float(0.9), float(1.06), mid.a));
  // the patina is a matte film over the metal: fresh zinc is fairly glossy, old zinc is not
  let rough: F = mix(float(0.4), float(0.82), patina).add(spangle.mul(0.1)).add(mid.a.sub(0.5).mul(0.1));
  let metal: F = mix(float(0.85), float(0.16), patina);

  // other metals share the weathering below
  color = mix(color, vec3(0.7, 0.71, 0.715).mul(mix(float(0.9), float(1.05), big.r)), alu);
  rough = mix(rough, mix(float(0.34), float(0.5), mid.r), alu);
  metal = mix(metal, float(0.92), alu);
  color = mix(color, vec3(0.05, 0.047, 0.045).mul(mid.a.mul(0.6).add(0.7)), iron);
  rough = mix(rough, float(0.68), iron);
  metal = mix(metal, float(0.75), iron);
  color = mix(color, color.mul(0.72), hardware);

  // ---- rust: at scrapes and fixings, in spots where the coating has failed
  const spots = smoothstep(0.84, 0.95, mid.r.mul(0.55).add(big.r.mul(0.45)).add(tone.mul(0.08)));
  // rust blooms in hand-sized patches where the zinc has cracked and gathers in specks around
  // them; most of a worn part keeps its coating. (Stripes of rust and clean metal down a beam
  // turn into chevrons when it is seen along its length, so nothing here runs in stripes.)
  const worn = saturate(wear.sub(0.16).mul(1.9));
  const patch = smoothstep(0.5, 0.68, mid.r.mul(0.6).add(big.r.mul(0.4)));
  const specks = smoothstep(0.62, 0.82, fine.a);
  const rustAmount = saturate(worn.mul(patch.mul(0.85).add(specks.mul(0.3))).add(saturate(wear.mul(1.5).sub(0.95))).add(spots.mul(0.3)).add(hardware.mul(mid.r).mul(0.5)).add(iron.mul(big.r).mul(0.32)))
    .mul(float(1).sub(alu)).mul(float(1).sub(plastic));
  const rustColor = mix(vec3(0.19, 0.075, 0.03), vec3(0.36, 0.17, 0.06), fine.a);
  color = mix(color, rustColor, rustAmount);
  rough = mix(rough, float(0.9), rustAmount);
  metal = mix(metal, float(0.05), rustAmount);
  // bright bare steel where something has dragged along: scratches run the length of the part
  // a few of them, broken along their length: a dense set of parallel lines reads as wood grain
  const scratches = grunge(vec2(u.y.mul(2.9).add(0.23), u.x.mul(0.43)));
  const scrape = smoothstep(0.4, 0.75, wear).mul(smoothstep(0.7, 0.84, scratches.g)).mul(smoothstep(0.38, 0.62, mid.a)).mul(float(1).sub(alu));
  color = mix(color, vec3(0.55, 0.55, 0.56), scrape.mul(0.7));
  rough = mix(rough, float(0.32), scrape.mul(0.7));
  metal = mix(metal, float(0.95), scrape.mul(0.7));

  // ---- dirt: dust on anything facing up, drip streaks, road spray near the ground, algae at the foot
  const up = saturate(normalWorldGeometry.y.mul(faceDirection));
  // (a grate in the gutter is washed by every shower: cast iron keeps little dust)
  const dust = smoothstep(0.25, 0.9, up).mul(mix(float(0.45), float(0.9), mid.r)).mul(mix(float(1), float(0.22), iron));
  const streak = smoothstep(0.6, 0.92, drips.g).mul(mix(float(0.03), float(0.42), runs)).mul(float(1).sub(up));
  const spray = float(1).sub(smoothstep(0.03, 0.6, height)).mul(mix(float(0.5), float(1), mid.r)).mul(mix(float(1), float(0.16), iron));
  const dirt = saturate(dust.mul(0.55).add(streak.mul(0.5)).add(spray.mul(0.7)));
  // rain tracks stain more than they coat: they dull the metal only a little
  const film = saturate(dust.mul(0.55).add(streak.mul(0.16)).add(spray.mul(0.7)));
  const dirtColor = mix(vec3(0.115, 0.1, 0.085), vec3(0.2, 0.165, 0.12), big.a);
  color = mix(color, dirtColor, dirt.mul(0.82));
  rough = mix(rough, float(0.93), film);
  metal = mix(metal, float(0), film.mul(0.9));
  const algae = float(1).sub(smoothstep(0, 0.3, height)).mul(smoothstep(0.4, 0.75, big.r));
  color = mix(color, vec3(0.085, 0.115, 0.045), algae.mul(0.55));

  // ---- a guardrail beam: grime along its lower edge, rust running down from the splice at each post
  const beam = smoothstep(0.5, 0.9, uv1().y).mul(is(STEEL_KIND.galvanised));
  const lowEdge = float(1).sub(smoothstep(0.02, 0.15, u.y.add(mid.r.sub(0.5).mul(0.06)))).mul(beam);
  color = mix(color, mix(vec3(0.13, 0.115, 0.095), vec3(0.17, 0.15, 0.12), big.a), lowEdge.mul(0.55));
  rough = mix(rough, float(0.92), lowEdge.mul(0.7));
  metal = mix(metal, float(0.05), lowEdge.mul(0.7));
  const atSplice = float(1).sub(smoothstep(0.02, mix(float(0.1), float(0.22), fine.r), uv1().x)).mul(beam);
  const below = float(1).sub(smoothstep(0.2, 0.25, u.y));
  const runDown = smoothstep(0.35, 0.75, grunge(vec2(u.x.mul(3.7), u.y.mul(0.8).add(0.2))).g.mul(0.6).add(tone.mul(0.25)).add(0.1));
  const rustRun = atSplice.mul(below).mul(runDown).mul(float(1).sub(alu));
  color = mix(color, mix(vec3(0.2, 0.09, 0.04), vec3(0.3, 0.15, 0.07), fine.a), rustRun.mul(0.65));
  rough = mix(rough, float(0.88), rustRun);
  metal = mix(metal, float(0.1), rustRun.mul(0.8));

  // black plastic caps and clips
  color = mix(color, vec3(0.035, 0.035, 0.037).add(dust.mul(0.05)), plastic);
  rough = mix(rough, float(0.55), plastic);
  metal = mix(metal, float(0), plastic);

  // a lit lamp lens: a pale diffuser that glows
  color = mix(color, vec3(0.55, 0.5, 0.42), lens);
  rough = mix(rough, float(0.5), lens);
  metal = mix(metal, float(0), lens);

  mat.colorNode = color;
  mat.roughnessNode = rough.clamp(0.18, 1);
  mat.metalnessNode = metal.clamp(0, 1);
  mat.emissiveNode = vec3(LAMP_COLOR[0], LAMP_COLOR[1], LAMP_COLOR[2]).mul(lens).mul(lamp).mul(3.2);
  return mat;
}
