/**
 * Alpha-tested foliage cards from the kit's atlas: grass tufts, fallen leaves and ivy.
 *
 * Fallen leaves keep the colour of their scans (a little duller, a little varied) and take their
 * shading from the atlas's normal twin, so each leaf has its ribs and its curl and the ones
 * underneath sit in the shade of those on top. Grass and ivy cards are double-sided and keep one
 * shading normal on both faces (a tuft lit like the ground it grows from), with a darker base.
 *
 * Geometry contract (elements/foliage.ts): `uv` = atlas UV;
 * `aData` = (tint 0 fresh … 1 dry (grass) or 0 russet … 1 grey (litter), seed, shade, kind: 0 litter, 1 grass, 2 ivy).
 */
import { DoubleSide, MeshStandardNodeMaterial, type Node, type Texture } from 'three/webgpu';
import { abs, float, mix, normalMap, normalViewGeometry, smoothstep, texture, uv, vec3 } from 'three/tsl';
import { aData, luminance, unpackRG, type F, type V3 } from './tsl';

/**
 * `normals`: the atlas's twin (R, G = normal XY, B = occlusion); without it the cards shade flat.
 * `leafTint`: a linear multiplier on fallen leaves (see LEAF_TINT in dressing.ts): the scans are
 * of last year's leaves, and a wood that is shedding now lies in copper and gold.
 */
export function createFoliageMaterial(atlas: Texture, normals?: Texture, leafTint?: Node): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ side: DoubleSide, alphaTest: 0.42 });
  mat.name = 'dressing/foliage';
  const t = texture(atlas, uv());
  const nt = normals ? texture(normals, uv()) : null;
  const d = aData();
  const tint = d.x, seed = d.y, shade = d.z, kind = d.w;
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(kind.sub(k))));
  const grass = is(1), ivy = is(2);
  const litter = float(1).sub(grass).sub(ivy).clamp(0, 1);
  const occlusion: F = nt ? nt.z : float(1);

  let color: V3 = t.rgb;
  // verge grass is an olive green, not a lawn's: the scans are of fresh summer blades, which
  // under a cool sky read blue-green beside fallen leaves. Then it dries from green to straw.
  color = mix(color, vec3(luminance(color)).mul(vec3(1.16, 1.02, 0.5)), grass.mul(0.42));
  color = mix(color, color.mul(vec3(1.22, 1.03, 0.6)), grass.mul(tint).mul(0.7));
  color = color.mul(mix(float(0.8), float(1.08), seed));
  // ivy is a dark, leathery green
  // (strand by strand from a deep to a lighter green: one tone made a curtain of it a flat sheet)
  color = mix(color, color.mul(vec3(0.4, 0.5, 0.34)).mul(mix(float(0.5), float(1.2), seed)), ivy);
  // dead leaves: the scan's own colour, a touch duller than a studio scan under a bright sky, and
  // no two alike — from the russet of a fresh fall to the grey tan of last year's (never far)
  const dull = color.mul(vec3(0.8, 0.74, 0.68));
  const aged = vec3(luminance(dull)).mul(vec3(1.04, 0.95, 0.82));
  let fallen: V3 = mix(dull, aged, mix(float(0.04), float(0.3), tint));
  if (leafTint) fallen = fallen.mul(leafTint as V3);
  color = mix(color, fallen, litter);
  color = color.mul(mix(float(0.45), float(1), shade));
  // leaves under other leaves
  color = color.mul(mix(float(0.62), float(1), occlusion));

  mat.colorNode = color;
  mat.opacityNode = t.a;
  // (ivy is leathery but not a mirror: glossier, and the bright sky turns it pale)
  mat.roughnessNode = mix(mix(float(0.82), float(0.78), ivy), float(0.7), litter);
  mat.metalnessNode = float(0);
  if (nt) {
    mat.aoNode = mix(float(1), occlusion, litter);
    // fallen leaves take the scans' relief; grass and ivy keep one normal for both faces
    const relief = normalMap(unpackRG(nt.xy, 1).mul(0.5).add(0.5), float(1.6));
    mat.normalNode = mix(normalViewGeometry, relief, litter.mul(0.9).add(ivy.mul(0.35))).normalize();
  } else {
    mat.normalNode = normalViewGeometry;
  }
  return mat;
}
