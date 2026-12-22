/**
 * Image-based lighting.
 *
 * Two kinds of scene:
 *
 * A photographed sky (SceneData.skyDome). The HDR named by SceneData.environment.hdri is the
 * light of the sky that the dome shows. All on the CPU, once at load:
 *  1. measure it (sky-analysis.ts): the sun cap and the irradiance of the sky without the sun;
 *  2. clamp the sun out (the DirectionalLight carries it);
 *  3. replace what lies below the horizon by the light the ground returns;
 *  4. turn it with the dome (SceneData.skyDome.rotationDeg);
 *  5. scale it so the sky delivers DOME_SKY_IRRADIANCE × environment.intensity to an upward
 *     surface; the same scale puts the visible dome in the same units;
 *  6. PMREM.
 *
 * The beech tunnel (no dome). The HDR is used only for lighting and is blended with a procedural
 * closed-canopy environment, calibrated to AMBIENT_TO_SUN of the sun's illuminance.
 *
 * Until (or unless) the HDR arrives a procedural environment is used, calibrated the same way.
 */
import {
  type Color,
  DataTexture,
  DataUtils,
  EquirectangularReflectionMapping,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  PMREMGenerator,
  RGBAFormat,
  type RenderTarget,
  type Scene,
  type Texture,
  type Vector3,
  type WebGPURenderer,
} from 'three/webgpu';
import type { SceneData } from '../app/types';
import {
  blendByElevation,
  clampLuminance,
  environmentScale,
  type EquirectImage,
  forestEnvironmentImage,
  groundBounce,
  type Rgb,
  scaleImage,
  skyGradientImage,
  sunClampThreshold,
  upwardIrradiance,
  upwardIrradianceRgb,
} from './math';
import { DOME_SKY_IRRADIANCE, linearColorFromHex } from './lighting';
import { analyseSky, rotateEquirect } from './sky-analysis';
import type { SkyInfo } from './sky-library';
import { equirectHdrTexture } from './sky-dome';

/** Diffuse sky + canopy illuminance on a horizontal surface, relative to the sun's (clear day ≈ 0.2). */
export const AMBIENT_TO_SUN = 0.2;

/** Share of the sky's light the ground sends back up (wet asphalt, rock, leaves, water). */
const GROUND_ALBEDO = 0.11;

/** How much of the procedural canopy environment replaces the HDRI: below / at / above the horizon. */
export const CANOPY_BLEND = { below: 0.25, horizon: 0.6, above: 0.72 } as const;

const PROCEDURAL_SIZE = { width: 256, height: 128 } as const;

/** The sky radiance the dome shows, handed over once the HDR is processed. */
export interface DomeRadiance {
  /** the HDR's radiance, equirect, bottom row first */
  readonly full: DataTexture;
  /** what exceeds the dome image's range */
  readonly excess: DataTexture;
  /** HDR units → pre-exposed radiance at environment intensity 1 */
  readonly scale: number;
  /** colour of the sky's light on the ground (irradiance per channel, any scale), for the white balance */
  readonly skyLight: [number, number, number];
}

export interface EnvironmentHandle {
  /** 'hdri' once the HDRI is in use, 'procedural' before / without it */
  readonly source: 'hdri' | 'procedural';
  /** resolves when the HDRI attempt finished (successfully or not) */
  readonly ready: Promise<void>;
  /** the PMREM texture in use (scene.environment) */
  readonly texture: Texture;
  /** called with the new PMREM texture whenever it is replaced */
  onChange(callback: (texture: Texture) => void): void;
  dispose(): void;
}

export interface EnvironmentOptions {
  readonly renderer: WebGPURenderer;
  readonly scene: Scene;
  readonly sceneData: SceneData;
  readonly loadHdr: (() => Promise<DataTexture>) | null;
  /** pre-exposed sun illuminance */
  readonly sunIntensity: number;
  readonly sunColor: Color;
  readonly sunDirection: Vector3;
  /** set for a photographed sky: the dome's crop and encoding */
  readonly dome?: {
    readonly info: SkyInfo;
    readonly rotationDeg: number;
    /** receives the textures the visible dome needs */
    readonly onRadiance: (radiance: DomeRadiance) => void;
  };
}

/**
 * Copies a loader's equirect DataTexture into linear float RGBA with row 0 = zenith, whatever
 * its storage (half or float, RGB or RGBA, flipY or not).
 */
export function toEquirectImage(texture: DataTexture): EquirectImage | null {
  const image = texture.image as { width?: number; height?: number; data?: ArrayLike<number> } | undefined;
  const width = image?.width ?? 0;
  const height = image?.height ?? 0;
  const source = image?.data;
  if (source === undefined || width <= 0 || height <= 0) return null;
  const pixels = width * height;
  if (source.length % pixels !== 0) return null;
  const channels = source.length / pixels;
  if (channels !== 3 && channels !== 4) return null;
  const isHalf = texture.type === HalfFloatType || source instanceof Uint16Array;
  // HDRLoader stores the top row first and uploads with flipY = true; a texture stored bottom-up
  // (flipY = false) needs its rows reversed to put the zenith in row 0
  const topFirst = texture.flipY === true;
  const out = new Float32Array(pixels * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = topFirst ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const si = (srcRow * width + x) * channels;
      const di = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const v = source[si + c] ?? 0;
        out[di + c] = isHalf ? DataUtils.fromHalfFloat(v) : v;
      }
      out[di + 3] = 1;
    }
  }
  return { width, height, data: out };
}

/** Half-float equirect texture, row 0 = zenith (flipY, like HDRLoader's output). */
function equirectTexture(image: EquirectImage): DataTexture {
  const half = new Uint16Array(image.data.length);
  for (let i = 0; i < image.data.length; i++) half[i] = DataUtils.toHalfFloat(Math.min(65000, image.data[i] ?? 0));
  const texture = new DataTexture(half, image.width, image.height, RGBAFormat, HalfFloatType);
  texture.mapping = EquirectangularReflectionMapping;
  texture.colorSpace = LinearSRGBColorSpace;
  texture.flipY = true;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function rgb(color: Color): Rgb {
  return [color.r, color.g, color.b];
}

function proceduralForest(options: EnvironmentOptions, width: number, height: number): EquirectImage {
  const { sceneData, sunColor, sunDirection } = options;
  const colors = sceneData.forest.canopyColors;
  return forestEnvironmentImage(width, height, {
    sunDirection: { x: sunDirection.x, y: sunDirection.y, z: sunDirection.z },
    canopyLow: rgb(linearColorFromHex(colors[0] ?? '#a9c24a', '#a9c24a')),
    canopyHigh: rgb(linearColorFromHex(colors[1] ?? colors[0] ?? '#c4cf58', '#c4cf58')),
    trunk: rgb(linearColorFromHex(sceneData.forest.trunkColor, '#6f7566')),
    litter: rgb(linearColorFromHex('#7a4a24', '#7a4a24')),
    sunTint: rgb(sunColor),
  });
}

/** Target upward irradiance of the beech tunnel in pre-exposed units. */
export function ambientIrradiance(sunIntensity: number, environmentIntensity: number): number {
  return AMBIENT_TO_SUN * sunIntensity * Math.max(0, environmentIntensity);
}

/** Target upward irradiance of a photographed sky in pre-exposed units. */
export function domeIrradiance(environmentIntensity: number): number {
  return DOME_SKY_IRRADIANCE * Math.max(0, environmentIntensity);
}

function calibrate(image: EquirectImage, target: number): void {
  scaleImage(image, environmentScale(upwardIrradiance(image), target));
}

/** What exceeds `range` in each channel, as its own image. */
export function excessImage(image: EquirectImage, range: number): EquirectImage {
  const out = new Float32Array(image.data.length);
  for (let i = 0; i < image.data.length; i += 4) {
    out[i] = Math.max(0, (image.data[i] ?? 0) - range);
    out[i + 1] = Math.max(0, (image.data[i + 1] ?? 0) - range);
    out[i + 2] = Math.max(0, (image.data[i + 2] ?? 0) - range);
    out[i + 3] = 1;
  }
  return { width: image.width, height: image.height, data: out };
}

export function createEnvironment(options: EnvironmentOptions): EnvironmentHandle {
  const { renderer, scene, sceneData } = options;
  const pmrem = new PMREMGenerator(renderer);
  const dome = options.dome ?? null;
  const target = dome !== null ? domeIrradiance(sceneData.environment.intensity) : ambientIrradiance(options.sunIntensity, sceneData.environment.intensity);
  let current: RenderTarget | null = null;
  let source: 'hdri' | 'procedural' = 'procedural';
  let disposed = false;
  const listeners: ((texture: Texture) => void)[] = [];

  const install = (image: EquirectImage): void => {
    const texture = equirectTexture(image);
    const pmremTarget = pmrem.fromEquirectangular(texture);
    texture.dispose();
    const previous = current;
    current = pmremTarget;
    scene.environment = pmremTarget.texture as Texture;
    scene.environmentIntensity = 1;
    previous?.dispose();
    for (const listener of listeners) listener(pmremTarget.texture as Texture);
  };

  // procedural stand-in, available immediately
  const fogTint = rgb(linearColorFromHex(sceneData.fog.color, '#b9c49a'));
  const procedural =
    dome !== null
      ? skyGradientImage(PROCEDURAL_SIZE.width, PROCEDURAL_SIZE.height, {
          sunDirection: { x: options.sunDirection.x, y: options.sunDirection.y, z: options.sunDirection.z },
          zenith: [fogTint[0] * 0.55, fogTint[1] * 0.6, fogTint[2] * 0.8],
          horizon: fogTint,
          sunTint: rgb(options.sunColor),
          groundAlbedo: GROUND_ALBEDO,
        })
      : proceduralForest(options, PROCEDURAL_SIZE.width, PROCEDURAL_SIZE.height);
  calibrate(procedural, target);
  install(procedural);

  const ready = (async () => {
    if (options.loadHdr === null) return;
    try {
      const hdr = await options.loadHdr();
      if (disposed) return;
      const image = toEquirectImage(hdr);
      if (image === null) throw new Error('unsupported HDR texture layout');
      if (dome !== null) {
        const analysis = analyseSky(image);
        const scale = environmentScale(analysis.skyIrradiance, DOME_SKY_IRRADIANCE);
        // the visible dome wants the sky as photographed, before the clamp and the ground, and
        // unturned: its material applies the rotation itself
        const excess = excessImage(image, dome.info.range);
        const full = equirectHdrTexture(image.width, image.height, image.data, DataUtils.toHalfFloat);
        clampLuminance(image, analysis.sunCap);
        dome.onRadiance({
          full,
          excess: equirectHdrTexture(excess.width, excess.height, excess.data, DataUtils.toHalfFloat),
          scale,
          skyLight: upwardIrradianceRgb(image),
        });
        groundBounce(image, GROUND_ALBEDO);
        const turned = rotateEquirect(image, dome.rotationDeg);
        scaleImage(turned, scale * Math.max(0, sceneData.environment.intensity));
        if (disposed) return;
        install(turned);
      } else {
        clampLuminance(image, sunClampThreshold(image));
        calibrate(image, target);
        const forest = proceduralForest(options, image.width, image.height);
        calibrate(forest, target);
        blendByElevation(image, forest, CANOPY_BLEND.below, CANOPY_BLEND.horizon, CANOPY_BLEND.above);
        calibrate(image, target);
        if (disposed) return;
        install(image);
      }
      source = 'hdri';
    } catch (error) {
      console.warn('[render] HDRI unavailable, keeping the procedural environment:', error);
    }
  })();

  return {
    get source() {
      return source;
    },
    ready,
    get texture() {
      if (current === null) throw new Error('environment: disposed');
      return current.texture as Texture;
    },
    onChange(callback: (texture: Texture) => void): void {
      listeners.push(callback);
    },
    dispose(): void {
      disposed = true;
      current?.dispose();
      current = null;
      pmrem.dispose();
    },
  };
}
