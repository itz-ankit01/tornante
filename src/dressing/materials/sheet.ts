/**
 * Sign faces, delineator bodies and reflectors: everything textured from the sign atlas
 * (sign-atlas.ts). The atlas' alpha is retroreflection, so sheeting glows a little toward the
 * viewer and prismatic reflectors glint — strongly when the light comes from behind the camera
 * (low sun, or headlights through `retro`).
 *
 * Weathering per sign: a dirt film thickest at the bottom, drip streaks from the top edge, grime
 * creeping in from the rim, faded pigment and a green tinge low down on old plates.
 *
 * Geometry contract (elements/signs.ts, elements/delineators.ts): `uv` = atlas UV;
 * `uv1` = position on the plate, 0..1 from its bottom-left;
 * `aData` = (wear 0 new … 1 old, seed, retro scale, rim: 1 inside → 0 at the plate's edge).
 */
import { MeshStandardNodeMaterial, Vector3, type Texture, type UniformNode } from 'three/webgpu';
import { cameraPosition, dot, float, floor, fract, mix, normalView, positionViewDirection, positionWorld, pow, sin, smoothstep, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { aData, grunge, luminance, saturate, uv1 } from './tsl';

export interface SheetMaterial {
  material: MeshStandardNodeMaterial;
  /** overall strength of the retroreflective glow (1 = as built) */
  retro: UniformNode<'float'>;
  /** unit direction toward the sun, world space */
  sunDirection: UniformNode<'vec3'>;
  /**
   * How bright the light is that the sheeting sends back: the sun's intensity in the scene's own
   * units over the kit's reference (see SUN_REFERENCE). A retroreflector has no light of its own,
   * so with the sun down it is dark until headlights (`retro`) find it.
   */
  sunRadiance: UniformNode<'float'>;
}

/** The DirectionalLight intensity the glint was tuned at: `sunRadiance` = intensity / this. */
export const SUN_REFERENCE = 8.5;

export function createSheetMaterial(atlas: Texture, atlasSize: number): SheetMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = 'dressing/sheet';
  const retro = uniform(1);
  const sunDirection = uniform(new Vector3(0.4, 0.6, 0.3).normalize());
  const sunRadiance = uniform(1);

  const t = texture(atlas, uv());
  const d = aData();
  const wear = d.x, seed = d.y, rim = d.w;
  const l = uv1();
  const g = grunge(l.mul(1.3).add(vec2(seed.mul(7.31), seed.mul(3.17))));
  const drips = grunge(vec2(l.x.mul(2.1).add(seed.mul(5.1)), l.y.mul(0.24).add(seed)));

  // ---- dirt
  const low = float(1).sub(smoothstep(0, 0.65, l.y));
  const film = wear.mul(low.mul(0.85).add(0.28)).mul(g.r.mul(0.9).add(0.45));
  const streak = smoothstep(0.56, 0.86, drips.g).mul(wear).mul(0.6);
  const creep = pow(float(1).sub(rim), float(3)).mul(wear).mul(0.8);
  const dirt = saturate(film.add(streak).add(creep));
  let color = t.rgb;
  // pigment fades and chalks with age
  const faded = mix(color, vec3(luminance(color)), wear.mul(0.34).mul(g.a.mul(0.6).add(0.4)));
  color = mix(faded, faded.mul(1.06).add(0.025), wear.mul(0.3));
  // white plastic and sheeting go grey out of doors: nothing beside a road stays white
  color = mix(color, color.mul(0.8), wear.mul(0.6).add(0.2).mul(smoothstep(0.35, 0.7, luminance(color))));
  color = mix(color, mix(vec3(0.16, 0.14, 0.11), vec3(0.27, 0.23, 0.17), g.a), dirt.mul(0.72));
  const algae = float(1).sub(smoothstep(0, 0.16, l.y)).mul(wear).mul(smoothstep(0.35, 0.7, g.r));
  color = mix(color, vec3(0.13, 0.17, 0.07), algae.mul(0.5));

  // ---- retroreflection: toward the viewer, and of the sun when it is behind the viewer
  const strength = t.a.mul(d.z).mul(float(1).sub(dirt.mul(0.7)));
  const facing = saturate(dot(normalView, positionViewDirection));
  const cell = floor(uv().mul(atlasSize / 5));
  const h = fract(sin(dot(cell, vec2(127.1, 311.7))).mul(43758.5453));
  const toCamera = cameraPosition.sub(positionWorld).normalize();
  const twinkle = sin(h.mul(41).add(dot(toCamera.xz, vec2(53, 37)).mul(11))).mul(0.5).add(0.5);
  const sunBehind = pow(saturate(dot(toCamera, sunDirection)), float(18));
  const lens = smoothstep(0.6, 0.9, t.a);
  const glow = pow(facing, float(5)).mul(mix(float(0.1), twinkle.mul(0.75).add(0.12), lens)).add(sunBehind.mul(mix(float(0.5), float(2.6), lens)));
  mat.emissiveNode = t.rgb.mul(strength).mul(glow).mul(retro).mul(sunRadiance);

  mat.colorNode = color;
  mat.roughnessNode = mix(mix(float(0.34), float(0.2), lens), float(0.85), dirt).add(g.a.sub(0.5).mul(0.08));
  mat.metalnessNode = float(0);
  return { material: mat, retro, sunDirection, sunRadiance };
}
