/**
 * The photographed sky: a sphere around the camera that shows SceneData.skyDome.image.
 *
 * - The image is the part of an equirectangular panorama above `vMin`, stored as 8-bit sRGB of
 *   radiance / `range` (scripts/assets/render-sky.mjs). The few texels brighter than `range` come
 *   back from the lighting HDR, which is also what is shown until the image has arrived.
 * - It turns with the environment lighting: one rotation about +Y for both (a shift in u).
 * - Its brightness is physically tied to the lighting: the same scale that calibrates the
 *   image-based lighting, times 2^exposure for the visible dome only.
 * - At the horizon it fades into the haze that also covers distant geometry (fog.ts).
 * - It writes `surface` roughness 1 and its own velocity, like any other opaque mesh, so
 *   reflections can pick the sky off the screen and temporal anti-aliasing reprojects it.
 */
import {
  BackSide,
  ClampToEdgeWrapping,
  DataTexture,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  MeshBasicNodeMaterial,
  type Node,
  type PerspectiveCamera,
  RepeatWrapping,
  RGBAFormat,
  SphereGeometry,
  type Texture,
  type UniformNode,
} from 'three/webgpu';
import { equirectUV, float, Fn, mix, positionWorldDirection, step, texture, uniform, vec2, vec4 } from 'three/tsl';
import type { FogRig } from './fog';
import type { SkyInfo } from './sky-library';
import { rotationToU } from './sky-analysis';

export interface SkyDomeUniforms {
  /** rotation about +Y as a shift in u */
  readonly rotationU: UniformNode<'float'>;
  /** HDR units → pre-exposed radiance, including the dome's own exposure offset */
  readonly radianceScale: UniformNode<'float'>;
  /** 1 once the dome image is shown, 0 while only the HDR is */
  readonly imageWeight: UniformNode<'float'>;
  /** 0 hides the haze over the dome (diagnostics) */
  readonly haze: UniformNode<'float'>;
}

/** A 1x1 texture so the material compiles before the real ones exist. */
function placeholder(r: number, g: number, b: number): DataTexture {
  const tex = new DataTexture(new Uint16Array([toHalf(r), toHalf(g), toHalf(b), toHalf(1)]), 1, 1, RGBAFormat, HalfFloatType);
  tex.colorSpace = LinearSRGBColorSpace;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function toHalf(v: number): number {
  // enough for the constants used here (0 and 1)
  return v === 0 ? 0 : 0x3c00;
}

export class SkyDome {
  readonly mesh: Mesh;
  readonly uniforms: SkyDomeUniforms;
  private readonly imageNode;
  private readonly hdrNode;
  private readonly blank: DataTexture;
  private readonly dark: DataTexture;
  private image: Texture | null = null;
  private hdrFull: DataTexture | null = null;
  private hdrExcess: DataTexture | null = null;
  private baseScale = 0;
  private exposureGain = 1;

  /**
   * @param info        crop and encoding of the dome image
   * @param rotationDeg SceneData.skyDome.rotationDeg
   * @param exposure    SceneData.skyDome.exposure in stops
   */
  constructor(info: SkyInfo, rotationDeg: number, exposure: number, fog: FogRig) {
    this.blank = placeholder(0, 0, 0);
    this.dark = placeholder(0, 0, 0);
    this.exposureGain = 2 ** (Number.isFinite(exposure) ? Math.min(6, Math.max(-6, exposure)) : 0);
    this.uniforms = {
      rotationU: uniform(rotationToU(Number.isFinite(rotationDeg) ? rotationDeg : 0)),
      radianceScale: uniform(0),
      imageWeight: uniform(0),
      haze: uniform(1),
    };
    const u = this.uniforms;
    this.imageNode = texture(this.blank);
    this.hdrNode = texture(this.dark);
    const vMin = float(info.vMin);
    const range = float(info.range);

    const material = new MeshBasicNodeMaterial();
    material.name = 'SkyDome';
    material.side = BackSide;
    material.depthWrite = false;
    material.fog = false;
    material.toneMapped = false;
    const imageNode = this.imageNode;
    const hdrNode = this.hdrNode;
    material.colorNode = Fn(() => {
      const direction = positionWorldDirection.normalize();
      const uvFull = equirectUV(direction);
      const uShifted = uvFull.x.add(u.rotationU);
      // dome image: rows cover v from vMin (bottom edge) to 1 (zenith)
      const vImage = uvFull.y.sub(vMin).div(float(1).sub(vMin));
      const inside = step(0, vImage);
      const ldr = imageNode.sample(vec2(uShifted, vImage.clamp(0.0005, 0.9995))).rgb.mul(range).mul(inside).mul(u.imageWeight);
      // the HDR: only what the image clips once the image is there, everything before
      const hdr = hdrNode.sample(vec2(uShifted, uvFull.y)).rgb;
      const radiance = ldr.add(hdr).mul(u.radianceScale);
      const haze = fog.skyHaze(direction as unknown as Node<'vec3'>).mul(u.haze);
      return vec4(mix(radiance, fog.colorAlong(direction as unknown as Node<'vec3'>), haze), 1);
    })();

    const mesh = new Mesh(new SphereGeometry(1, 48, 24), material);
    mesh.name = 'SkyDome';
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    // after every other opaque object: the depth test then rejects all covered sky pixels
    mesh.renderOrder = 1000;
    this.mesh = mesh;
  }

  /** The dome image (from the asset loader). Its sampling is set up for a panorama here. */
  setImage(image: Texture): void {
    image.wrapS = RepeatWrapping;
    image.wrapT = ClampToEdgeWrapping;
    // one screen pixel is about one texel: mip levels would only add a seam where u wraps
    image.generateMipmaps = false;
    image.minFilter = LinearFilter;
    image.magFilter = LinearFilter;
    image.needsUpdate = true;
    this.image = image;
    this.apply();
  }

  /**
   * The HDR behind the lighting, as equirect textures stored bottom row first:
   * `full` is its radiance, `excess` what is brighter than the dome image can store.
   * `scale` converts HDR units to pre-exposed radiance.
   */
  setHdr(full: DataTexture, excess: DataTexture, scale: number): void {
    this.hdrFull?.dispose();
    this.hdrExcess?.dispose();
    this.hdrFull = full;
    this.hdrExcess = excess;
    this.baseScale = scale;
    this.apply();
  }

  /** Radiance scale known before the HDR has loaded (from the sky library). */
  setScale(scale: number): void {
    this.baseScale = scale;
    this.apply();
  }

  setRotation(rotationDeg: number): void {
    this.uniforms.rotationU.value = rotationToU(rotationDeg);
  }

  setExposure(stops: number): void {
    this.exposureGain = 2 ** stops;
    this.apply();
  }

  /** keeps the dome around the camera, inside its far plane */
  update(camera: PerspectiveCamera): void {
    this.mesh.position.copy(camera.position);
    // just inside the far plane (the sphere's facets dip 0.2 % below its radius)
    const radius = camera.far * 0.99;
    if (this.mesh.scale.x !== radius) this.mesh.scale.setScalar(radius);
    this.mesh.updateMatrixWorld();
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as MeshBasicNodeMaterial).dispose();
    this.blank.dispose();
    this.dark.dispose();
    this.hdrFull?.dispose();
    this.hdrExcess?.dispose();
  }

  private apply(): void {
    const hasImage = this.image !== null;
    this.imageNode.value = this.image ?? this.blank;
    this.uniforms.imageWeight.value = hasImage ? 1 : 0;
    this.hdrNode.value = (hasImage ? this.hdrExcess : this.hdrFull) ?? this.dark;
    this.uniforms.radianceScale.value = this.baseScale * this.exposureGain;
  }
}

/**
 * Equirect half-float texture from linear RGBA floats whose row 0 is the zenith; stored bottom
 * row first with flipY off, so v = 0 is the nadir on both backends.
 */
export function equirectHdrTexture(width: number, height: number, data: Float32Array, toHalfFloat: (v: number) => number): DataTexture {
  const half = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * width * 4;
    const dst = y * width * 4;
    for (let i = 0; i < width * 4; i++) half[dst + i] = toHalfFloat(Math.min(65000, data[src + i] ?? 0));
  }
  const tex = new DataTexture(half, width, height, RGBAFormat, HalfFloatType);
  tex.colorSpace = LinearSRGBColorSpace;
  tex.flipY = false;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}
