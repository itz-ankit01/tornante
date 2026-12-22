/**
 * Node materials (TSL) for the coupe, keyed by the glb material names. Anything not listed here
 * keeps the PBR factors stored in the glb. Works with WebGPURenderer and its WebGL2 fallback.
 */
import {
  Color,
  DoubleSide,
  FrontSide,
  type Material,
  type Mesh,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Object3D,
} from 'three/webgpu';
import {
  abs,
  clamp,
  cos,
  dot,
  float,
  floor,
  fract,
  fwidth,
  hash,
  length,
  mix,
  mod,
  normalLocal,
  normalView,
  normalize,
  positionLocal,
  positionView,
  positionViewDirection,
  select,
  sin,
  smoothstep,
  transformNormalToView,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';

export interface CoupeMaterials {
  readonly byName: Map<string, Material>;
  /** multiplies every lamp's emission (headlamps, tail blades, screen) */
  readonly emissiveScale: { value: number };
  /** 0..1 brake-light boost */
  readonly brake: { value: number };
}

/** Deep metallic green: tinted metallic base with sub-millimetre flakes under a smooth clear coat. */
function makePaint(): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({ name: 'paint', metalness: 1.0, roughness: 0.3, clearcoat: 1.0, clearcoatRoughness: 0.03 });
  const ndv = clamp(dot(normalView, positionViewDirection), 0, 1);
  // colour travel: brighter, yellower green face-on; darker and bluer toward grazing angles
  m.colorNode = mix(vec3(0.003, 0.034, 0.022), vec3(0.0068, 0.062, 0.031), ndv.pow(0.75));
  const cell = floor(positionLocal.mul(1 / 0.00036));
  const rnd = vec3(
    hash(dot(cell, vec3(1, 57, 113))),
    hash(dot(cell, vec3(37, 17, 71)).add(0.31)),
    hash(dot(cell, vec3(91, 23, 7)).add(0.73)),
  )
    .mul(2)
    .sub(1);
  // flakes are far below a pixel at driving distance: let them fade to a slightly rougher base
  const near = smoothstep(float(5.0), float(0.8), length(positionView));
  m.normalNode = transformNormalToView(normalize(normalLocal.add(rnd.mul(near.mul(0.2)))));
  m.roughnessNode = mix(float(0.36), float(0.28), near);
  m.clearcoatNormalNode = normalView;
  return m;
}

/** 2x2 twill carbon under clear coat (object-space projection on the dominant axis). */
function makeCarbon(): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({ name: 'carbon', metalness: 0.0, roughness: 0.4, clearcoat: 1.0, clearcoatRoughness: 0.04, specularIntensity: 0.3 });
  const p = positionLocal.mul(1 / 0.003);
  const n = abs(normalLocal);
  const useY = n.y.greaterThan(n.x).and(n.y.greaterThan(n.z)); // glTF: +Y up -> roof, diffuser floor
  const useX = n.x.greaterThan(n.z).and(useY.not());
  const uv2 = select(useY, vec2(p.x, p.z), select(useX, vec2(p.z, p.y), vec2(p.x, p.y)));
  const axisU = select(useY, vec3(1, 0, 0), select(useX, vec3(0, 0, 1), vec3(1, 0, 0)));
  const axisV = select(useY, vec3(0, 0, 1), vec3(0, 1, 0));
  const cell = floor(uv2);
  const f = fract(uv2);
  const warp = mod(cell.x.add(cell.y), float(4)).lessThan(2);
  const across = select(warp, f.y, f.x);
  const bulge = sin(across.mul(Math.PI));
  const slope = cos(across.mul(Math.PI));
  const aa = clamp(float(1.25).sub(length(fwidth(uv2)).mul(2.6)), 0, 1); // fade the weave before it aliases
  const shade = mix(float(0.42), select(warp, float(1.0), float(0.62)).mul(bulge.mul(0.5).add(0.5)), aa);
  m.colorNode = mix(vec3(0.0022, 0.0024, 0.0028), vec3(0.03, 0.031, 0.034), shade);
  m.roughnessNode = mix(float(0.36), select(warp, float(0.3), float(0.44)), aa);
  // tilt each tow across its fibres; perturb in object space so the vector is never zero
  const tilt = select(warp, axisV, axisU).mul(slope.mul(0.3).mul(aa));
  m.normalNode = transformNormalToView(normalize(normalLocal.add(tilt)));
  m.clearcoatNormalNode = normalView;
  return m;
}

function fresnel(power = 5, f0 = 0.04) {
  const ndv = clamp(abs(dot(normalView, positionViewDirection)), 0, 1);
  return float(1).sub(ndv).pow(power).mul(1 - f0).add(f0);
}

/** Dark neutral glazing: mostly transparent face-on, mirror-like at grazing angles. */
function makeGlass(): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({
    name: 'glass',
    color: new Color(0x030504),
    metalness: 0,
    roughness: 0.015,
    transparent: true,
    side: FrontSide,
    depthWrite: false,
  });
  m.opacityNode = mix(float(0.8), float(1.0), fresnel(5, 0.05));
  return m;
}

function makeLens(name: string, color: number, base: number): MeshPhysicalNodeMaterial {
  const m = new MeshPhysicalNodeMaterial({ name, color: new Color(color), metalness: 0, roughness: 0.02, transparent: true, side: FrontSide, depthWrite: false });
  m.opacityNode = mix(float(base), float(1.0), fresnel(4, 0.06));
  return m;
}

export function createCoupeMaterials(): CoupeMaterials {
  const emissiveScale = uniform(1);
  const brake = uniform(0);
  const byName = new Map<string, Material>();
  byName.set('paint', makePaint());
  byName.set('carbon', makeCarbon());
  byName.set('glass', makeGlass());
  byName.set('lamp_lens', makeLens('lamp_lens', 0xdfe6ea, 0.1));
  byName.set('lens_smoke', makeLens('lens_smoke', 0x1c0405, 0.6));

  const std = (name: string, color: number, metalness: number, roughness: number): MeshStandardNodeMaterial => {
    const m = new MeshStandardNodeMaterial({ name, color: new Color(color), metalness, roughness });
    byName.set(name, m);
    return m;
  };
  const phys = (name: string, color: number, metalness: number, roughness: number, clearcoat: number, ccr: number): MeshPhysicalNodeMaterial => {
    const m = new MeshPhysicalNodeMaterial({ name, color: new Color(color), metalness, roughness, clearcoat, clearcoatRoughness: ccr });
    byName.set(name, m);
    return m;
  };
  phys('wheel_gold', 0x9c7e57, 1.0, 0.36, 0.25, 0.18); // satin bronze-gold, not yellow
  std('tyre', 0x121213, 0.0, 0.86);
  std('brake_disc', 0xbcbcbe, 1.0, 0.32);
  phys('caliper', 0xdeb026, 0.0, 0.3, 1.0, 0.05); // warm yellow, as in the glb
  phys('trim_black', 0x0c0c0d, 0.0, 0.22, 1.0, 0.04);
  std('plastic_black', 0x1c1c1d, 0.0, 0.62);
  // the cabin and the cavities see little of the sky: scale their ambient light down
  const shaded = (m: MeshStandardNodeMaterial, k: number, twoSided = true): void => {
    m.aoNode = float(k);
    if (twoSided) m.side = DoubleSide;
  };
  shaded(std('interior', 0x2c2c2e, 0.0, 0.78), 0.22);
  shaded(std('underbody', 0x121212, 0.0, 0.9), 0.35);
  {
    // diamond wire mesh behind the intakes (fades to its average when it gets sub-pixel)
    const g = std('grille', 0x101011, 0.0, 0.5);
    const k = Math.PI / 0.011;
    const h = positionLocal.z.negate().add(positionLocal.x.mul(0.6)); // glTF -Z = car left
    const u = h.add(positionLocal.y).mul(k);
    const v = h.sub(positionLocal.y).mul(k);
    const wire = abs(cos(u)).max(abs(cos(v)));
    const aa = clamp(float(1.3).sub(length(fwidth(vec2(u, v))).mul(0.8)), 0, 1);
    const mask = smoothstep(float(0.86), float(0.94), wire).mul(aa);
    g.colorNode = mix(vec3(0.004, 0.004, 0.0045), vec3(0.03, 0.03, 0.033), mask.add(float(0.25).mul(float(1).sub(aa))));
    g.metalnessNode = mask.mul(0.6);
    g.roughnessNode = mix(float(0.9), float(0.4), mask);
    shaded(g, 0.4);
  }
  shaded(std('leather', 0x86573a, 0.0, 0.52), 0.2, false);
  std('lamp_chrome', 0xeeeeef, 1.0, 0.1);
  std('lamp_dark', 0x1a1a1c, 0.5, 0.35);
  std('steel', 0xc9c5bf, 1.0, 0.16);
  std('alu', 0xdadbdd, 1.0, 0.3);
  std('mirror', 0xf2f2f2, 1.0, 0.02);
  phys('reflector_red', 0xae1010, 0.0, 0.18, 1.0, 0.03);

  const front = std('light_front', 0xeef0f3, 0.0, 0.2);
  front.emissiveNode = vec3(0.86, 0.93, 1.0).mul(emissiveScale.mul(14));
  const rear = std('light_rear', 0x900808, 0.0, 0.25);
  rear.emissiveNode = vec3(1.0, 0.02, 0.008).mul(emissiveScale.mul(float(5).add(brake.mul(9))));
  const screen = std('screen', 0x080a0a, 0.0, 0.08);
  screen.emissiveNode = vec3(0.1, 0.32, 0.3).mul(emissiveScale.mul(0.1));
  return { byName, emissiveScale, brake };
}

/** Swap the glb materials for the node materials and set shadow flags. */
export function applyCoupeMaterials(root: Object3D, mats: CoupeMaterials): void {
  root.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    const swap = (m: Material): Material => mats.byName.get(m.name) ?? m;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const seeThrough = list.some((m) => m.transparent);
    mesh.castShadow = !seeThrough;
    mesh.receiveShadow = true;
    if (seeThrough) mesh.renderOrder = list.some((m) => m.name === 'glass') ? 10 : 5;
  });
}
