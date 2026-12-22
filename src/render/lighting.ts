/**
 * Sun, cascaded shadows, the dedicated shaft-shadow light, the headlights and the analytic sky.
 *
 * - The sun is a DirectionalLight with a CSMShadowNode sized by the quality tier. The cascades
 *   are split for a low sun (a tight first cascade around the car, where a long evening shadow
 *   needs its texels) and only the nearest is rendered every frame: the world is static, so the
 *   far ones are refreshed every few frames (ShadowSettings.updateEvery).
 * - Sun shafts need a plain (non-CSM) shadow map, so a second DirectionalLight with intensity 0
 *   renders a small low-resolution shadow map around the focus (the car). It lives on a layer the
 *   cameras never enable, so it adds no shading cost to any material; a tiny "driver" mesh whose
 *   material lists only that light keeps its shadow map updated. It too is refreshed every few
 *   frames.
 * - Without a photographed sky the analytic sky (SkyMesh) is the visible background. With one,
 *   sky-dome.ts draws it and this file only keeps the sun in step with it.
 * - Image-based lighting comes from environment.ts.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  type LightShadow,
  Matrix4,
  Mesh,
  MeshLambertNodeMaterial,
  type PerspectiveCamera,
  type Scene,
  type Node,
  type UniformNode,
  Vector2,
  Vector3,
  type WebGPURenderer,
} from 'three/webgpu';
import { add, Fn, lights, reference, renderGroup, texture, uniform, vec2 } from 'three/tsl';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import type { SceneData, Vec3 } from '../app/types';
import type { QualityTier } from '../config/quality';
import { cascadeSplits, dueThisFrame, parseHexColor, preExposedSunIntensity, snapToTexel, srgbToLinear, staggerPhases, sunDirection } from './math';
import { DOME_SKY_LUX } from './sky-analysis';
import { Headlights, type VehicleLink } from './headlights';

/** Layer of the shaft-shadow light. Cameras keep the default layer mask, so they never collect it. */
export const SHAFT_LIGHT_LAYER = 31;

/**
 * Metered exposure for a sunlit beech forest seen from the shade, as in the reference photo:
 * bright enough that the shaded road and trunks read, with the sun-side canopy blooming.
 */
export const FOREST_EV100 = 12.5;

/**
 * Pre-exposed irradiance a photographed sky delivers to an upward surface at environment
 * intensity 1: a white card under the open sky then renders at 0.5, the sky itself around it.
 * This is the exposure of every dome scene; SceneData.grade.exposure moves it in stops.
 */
export const DOME_SKY_IRRADIANCE = Math.PI * 0.5;

/** Pre-exposed DirectionalLight intensity of a sun given in lux against the nominal sky (DOME_SKY_LUX). */
export function domeSunIntensity(illuminanceLux: number): number {
  if (!Number.isFinite(illuminanceLux) || illuminanceLux <= 0) return 0;
  return (illuminanceLux / DOME_SKY_LUX) * DOME_SKY_IRRADIANCE;
}

/**
 * How bright things that shine should be, in the pre-exposed units of a scene under a
 * photographed sky (radiance; the open sky is about 0.5, the glow starts near 2):
 * emissive colour × intensity of a material, or LampSpec.radiance.
 */
export const EMISSIVE_GUIDE = Object.freeze({
  /** a lit window across the lake */
  window: 6,
  /** running tail light, light bar */
  tailLight: 14,
  brakeLight: 45,
  /** daytime running light, indicator */
  markerLight: 30,
  /** headlight lens seen from the front */
  headlightLens: 160,
  /** tunnel and street lamps */
  lamp: 90,
});

/**
 * Visible-sky luminance multiplier that puts SkyMesh's output in pre-exposed units. Exposed for
 * the shaded forest floor, the sky seen through canopy gaps burns out to warm white, as in the photo.
 */
const SKY_RADIANCE_SCALE = 3.2;

/** Distance from the focus at which the shaft light's shadow camera sits (metres). */
const SHAFT_LIGHT_DISTANCE = 90;
const SUN_DISTANCE = 120;
/** Each cascade ends at this fraction of the next one's end. */
const CASCADE_RATIO = 0.27;
/**
 * A cascade that is not rendered every frame covers this much more than its slice of the view,
 * so that the camera can turn and travel for a few frames without looking past the edge of it.
 */
const STALE_CASCADE_MARGIN = 1.14;

export interface SunUniforms {
  /** unit vector from the scene to the sun */
  readonly direction: UniformNode<'vec3'>;
  /** linear sun colour × pre-exposed illuminance */
  readonly radiance: UniformNode<'color'>;
  /** sun position in screen UV (y down), for the screen-space fallback */
  readonly screenUv: UniformNode<'vec2'>;
  /** 0 when the sun is behind the camera or far off-screen, 1 when on screen */
  readonly screenVisibility: UniformNode<'float'>;
}

export function linearColorFromHex(hex: string, fallback: string): Color {
  const rgb = parseHexColor(hex) ?? parseHexColor(fallback) ?? [1, 1, 1];
  return new Color(srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2]));
}

const _snapBasis = new Matrix4();
const _right = new Vector3();
const _up = new Vector3();
const _forward = new Vector3();
const _focus = new Vector3();
const _origin = new Vector3();
const _worldUp = new Vector3(0, 1, 0);
const _altUp = new Vector3(0, 0, 1);
const _ndc = new Vector3();

/**
 * The sun's shadow filter: four hardware-compared taps (each already a 2 × 2 bilinear PCF) on a
 * fixed square `radius` texels wide. three r188's PCF rotates five taps by a per-pixel noise that
 * does not change from frame to frame, so its penumbrae carry a dither fixed to the screen that the
 * temporal filter cannot average away and that crawls over the road as the camera moves (the grain
 * round the car's shadow). A fixed pattern has no noise at all, and one tap less.
 */
type ShadowFilterInputs = { depthTexture: { isArrayTexture?: boolean }; shadowCoord: { xy: never; z: never }; shadow: object; depthLayer: unknown };
const stableShadowFilter = Fn((inputs: ShadowFilterInputs) => {
  const { depthTexture, shadowCoord, shadow, depthLayer } = inputs as unknown as {
    depthTexture: Parameters<typeof texture>[0] & { isArrayTexture?: boolean };
    shadowCoord: ReturnType<typeof vec2> & { xy: ReturnType<typeof vec2>; z: Node<'float'> };
    shadow: object;
    depthLayer: Node<'int'>;
  };
  const mapSize = reference('mapSize', 'vec2', shadow).setGroup(renderGroup);
  const radius = reference('radius', 'float', shadow).setGroup(renderGroup);
  const offset = vec2(radius.mul(0.5)).div(mapSize);
  const tap = (dx: number, dy: number): Node<'float'> => {
    let depth = texture(depthTexture, shadowCoord.xy.add(offset.mul(vec2(dx, dy))));
    if (depthTexture.isArrayTexture === true) depth = depth.depth(depthLayer);
    return depth.compare(shadowCoord.z) as unknown as Node<'float'>;
  };
  return add(tap(-1, -1), tap(1, -1), tap(-1, 1), tap(1, 1)).mul(0.25);
});

/** One degenerate triangle: drawn every frame, rasterises nothing. */
function createDriverGeometry(): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(9), 3));
  geometry.setAttribute('normal', new BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  return geometry;
}

export interface LightingRigOptions {
  /** the scene has a photographed sky: no analytic sky mesh, sun strength against the nominal sky */
  readonly dome: boolean;
  /**
   * Whether the car's headlights exist at all. Every light costs a little in every lit pixel,
   * switched on or not, so a scene under a daytime sun (where they would not show) goes without.
   */
  readonly headlights?: boolean;
}

export class LightingRig {
  readonly sunUniforms: SunUniforms;
  /** the analytic sky, or null when a photographed dome is the background */
  readonly sky: SkyMesh | null;
  /** pre-exposed sun illuminance (DirectionalLight intensity) */
  readonly sunIntensity: number;
  readonly sunColor: Color;
  readonly sunDir: Vector3;

  private sunLight: DirectionalLight | null = null;
  private csm: CSMShadowNode | null = null;
  private shaftLightObj: DirectionalLight | null = null;
  private shaftDriver: Mesh | null = null;
  private headlightsRig: Headlights | null = null;
  private vehicle: VehicleLink | null = null;
  private headlightsOn = false;
  private headlightStrength = 1;
  private readonly withHeadlights: boolean;
  private readonly focus = new Vector3();
  private shaftTexel = 0;
  private lastProjection = new Matrix4();
  private tier: QualityTier | null = null;
  private frame = 0;
  private refreshAll = true;
  /** the cascades' boxes were recomputed by the CSM node and need their margin again */
  private boundsDirty = true;
  /** frame offsets of the shadow maps: one per cascade, then the shaft light's (math.ts staggerPhases) */
  private shadowPhases: number[] = [];
  /**
   * The sun's shadow filter: `fixed` (stableShadowFilter) or three's own noise-rotated PCF
   * (`three`, for comparisons; dev/render/perf.mjs). Takes effect at the next configure().
   */
  shadowFilter: 'fixed' | 'three' = 'fixed';

  constructor(
    private readonly scene: Scene,
    sceneData: SceneData,
    options: LightingRigOptions = { dome: false },
  ) {
    const dir = sunDirection(sceneData.sun.azimuthDeg, sceneData.sun.elevationDeg);
    this.sunDir = new Vector3(dir.x, dir.y, dir.z).normalize();
    this.sunColor = linearColorFromHex(sceneData.sun.color, '#fff3dc');
    this.sunIntensity = options.dome ? domeSunIntensity(sceneData.sun.illuminance) : preExposedSunIntensity(sceneData.sun.illuminance, FOREST_EV100);
    this.withHeadlights = options.headlights ?? options.dome;

    this.sunUniforms = {
      direction: uniform(this.sunDir.clone()),
      radiance: uniform(this.sunColor.clone().multiplyScalar(this.sunIntensity)),
      screenUv: uniform(new Vector2(0.5, 0.2)),
      screenVisibility: uniform(0),
    };

    if (options.dome) {
      this.sky = null;
    } else {
      this.sky = this.createSky(sceneData);
      scene.add(this.sky);
    }
  }

  /** the CSM sun (recreated by configure()) */
  get sun(): DirectionalLight {
    if (this.sunLight === null) throw new Error('LightingRig: configure() has not run');
    return this.sunLight;
  }

  /** the dedicated shaft-shadow light, or null when the tier doesn't raymarch shafts */
  get shaftLight(): DirectionalLight | null {
    return this.shaftLightObj;
  }

  get shaftDriverMesh(): Mesh | null {
    return this.shaftDriver;
  }

  get headlights(): Headlights | null {
    return this.headlightsRig;
  }

  /** the car the headlights and the contact shadow follow */
  get vehicleLink(): VehicleLink | null {
    return this.vehicle;
  }

  /**
   * (Re)creates the sun with its CSM, the shaft light and the headlights for a tier. Creating new
   * light objects changes the scene's light set, so every lit material recompiles.
   */
  configure(tier: QualityTier): void {
    this.disposeLights();
    this.tier = tier;
    this.refreshAll = true;
    this.boundsDirty = true;
    this.shadowPhases = staggerPhases([...tier.shadows.updateEvery.slice(0, tier.shadows.cascades), tier.shafts.mode === 'godrays' ? tier.shafts.shadowUpdateEvery : 1]);

    const s = tier.shadows;
    const sun = new DirectionalLight(this.sunColor, this.sunIntensity);
    sun.name = 'Sun';
    sun.castShadow = true;
    sun.shadow.mapSize.set(s.mapSize, s.mapSize);
    sun.shadow.radius = s.radius;
    sun.shadow.bias = -0.0002;
    // a low sun grazes the road: the offset along the normal has to grow with the texel's footprint
    sun.shadow.normalBias = 0.04 + 0.03 * Math.max(0, 1 - this.sunDir.y * 3);
    // every cascade copies it (LightShadow.copy)
    if (this.shadowFilter === 'fixed') (sun.shadow as unknown as { filterNode: unknown }).filterNode = stableShadowFilter;
    const lightMargin = 140;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = lightMargin + s.maxFar * 2.2;
    sun.shadow.camera.updateProjectionMatrix();
    const csm = new CSMShadowNode(sun, {
      cascades: s.cascades,
      maxFar: s.maxFar,
      mode: 'custom',
      lightMargin,
      customSplitsCallback: (cascades: number, _near: number, _far: number, target: number[]) => {
        for (const split of cascadeSplits(cascades, CASCADE_RATIO)) target.push(split);
      },
    });
    csm.fade = s.fade;
    sun.shadow.shadowNode = csm;
    sun.position.copy(this.sunDir).multiplyScalar(SUN_DISTANCE);
    sun.target.position.set(0, 0, 0);
    this.scene.add(sun, sun.target);
    this.sunLight = sun;
    this.csm = csm;

    if (tier.shafts.mode === 'godrays') {
      const size = tier.shafts.shadowMapSize;
      const half = tier.shafts.extent / 2;
      const shaft = new DirectionalLight(0xffffff, 0);
      shaft.name = 'ShaftShadowLight';
      shaft.layers.set(SHAFT_LIGHT_LAYER);
      shaft.castShadow = true;
      shaft.shadow.mapSize.set(size, size);
      shaft.shadow.bias = -0.0005;
      shaft.shadow.normalBias = 0;
      const cam = shaft.shadow.camera;
      cam.left = -half;
      cam.right = half;
      cam.top = half;
      cam.bottom = -half;
      cam.near = 1;
      cam.far = SHAFT_LIGHT_DISTANCE * 2;
      cam.updateProjectionMatrix();
      this.scene.add(shaft, shaft.target);
      this.shaftLightObj = shaft;
      this.shaftTexel = (half * 2) / Math.max(1, size);

      const material = new MeshLambertNodeMaterial();
      material.name = 'ShaftShadowDriver';
      material.lightsNode = lights([shaft]);
      material.colorWrite = false;
      material.depthWrite = false;
      material.depthTest = false;
      material.fog = false;
      const driver = new Mesh(createDriverGeometry(), material);
      driver.name = 'ShaftShadowDriver';
      driver.frustumCulled = false;
      driver.receiveShadow = true;
      driver.castShadow = false;
      driver.renderOrder = -1000;
      this.scene.add(driver);
      this.shaftDriver = driver;
      this.placeShaftLight();
    }

    if (this.withHeadlights) {
      const headlights = new Headlights(this.scene, tier.headlights.beams);
      headlights.attach(this.vehicle);
      headlights.setStrength(this.headlightStrength);
      headlights.setOn(this.headlightsOn);
      this.headlightsRig = headlights;
    }
  }

  /**
   * Makes sure the shaft light's shadow map exists before a godrays pass is built: the godrays
   * node binds `light.shadow.map.depthTexture` when its material compiles.
   */
  async prepareShaftShadow(renderer: WebGPURenderer, camera: PerspectiveCamera): Promise<void> {
    if (this.shaftDriver === null || this.shaftLightObj === null) return;
    if (this.shaftLightObj.shadow.map !== null) return;
    await renderer.compileAsync(this.shaftDriver, camera, this.scene);
  }

  setFocus(position: Vec3): void {
    // a jump of the focus (teleport, camera cut) invalidates what the far cascades hold
    if (this.focus.distanceToSquared(position as Vector3) > 25 * 25) this.refreshAll = true;
    this.focus.set(position.x, position.y, position.z);
    this.placeShaftLight();
  }

  setVehicle(vehicle: VehicleLink | null): void {
    this.vehicle = vehicle;
    this.headlightsRig?.attach(vehicle);
  }

  setHeadlights(on: boolean): void {
    this.headlightsOn = on;
    this.headlightsRig?.setOn(on);
  }

  /** false in a scene that has no headlights (see LightingRigOptions.headlights) */
  get headlightsAreOn(): boolean {
    return this.headlightsOn && this.withHeadlights;
  }

  setHeadlightStrength(strength: number): void {
    this.headlightStrength = strength;
    this.headlightsRig?.setStrength(strength);
  }

  /** every shadow map is rendered on the next frame (camera cut, teleport) */
  refreshShadows(): void {
    this.refreshAll = true;
  }

  /**
   * Keeps every shadow map as it is until the returned function is called: for an extra view
   * rendered in the same frame (the mirrors' rear view), which three would otherwise give shadow
   * maps of its own, the near cascade each time. What was due this frame stays due.
   */
  freezeShadows(): () => void {
    const shadows: LightShadow[] = [];
    const cascades = (this.csm as unknown as { lights?: { shadow: LightShadow }[] } | null)?.lights ?? [];
    for (const cascade of cascades) shadows.push(cascade.shadow);
    if (this.sunLight !== null) shadows.push(this.sunLight.shadow);
    if (this.shaftLightObj !== null) shadows.push(this.shaftLightObj.shadow);
    const saved = shadows.map((s) => [s.autoUpdate, s.needsUpdate] as const);
    for (const s of shadows) {
      s.autoUpdate = false;
      s.needsUpdate = false;
    }
    return () => {
      shadows.forEach((s, i) => {
        s.autoUpdate = saved[i]?.[0] ?? s.autoUpdate;
        s.needsUpdate = saved[i]?.[1] ?? s.needsUpdate;
      });
    };
  }

  /** per-frame: sky follows the camera, CSM tracks projection changes, shadow schedule, sun screen position */
  update(camera: PerspectiveCamera): void {
    this.sky?.position.copy(camera.position);
    this.headlightsRig?.update();

    if (this.csm !== null && !this.lastProjection.equals(camera.projectionMatrix)) {
      this.lastProjection.copy(camera.projectionMatrix);
      // cascades are split from the camera projection; refresh them after fov/aspect/near/far changes
      this.csm.updateFrustums();
      this.refreshAll = true;
      this.boundsDirty = true;
    }
    this.scheduleShadows();

    // sun position on screen (for the radial fallback) and its visibility
    _ndc.copy(camera.position).addScaledVector(this.sunDir, camera.far * 0.5).project(camera);
    const inFront = _ndc.z < 1;
    this.sunUniforms.screenUv.value.set(_ndc.x * 0.5 + 0.5, 0.5 - _ndc.y * 0.5);
    const offscreen = Math.max(Math.abs(_ndc.x), Math.abs(_ndc.y));
    const visibility = inFront ? Math.min(1, Math.max(0, (2.2 - offscreen) / 1.2)) : 0;
    const forward = camera.getWorldDirection(_forward).dot(this.sunDir);
    this.sunUniforms.screenVisibility.value = visibility * Math.min(1, Math.max(0, forward * 2.5));
  }

  dispose(): void {
    this.disposeLights();
    if (this.sky !== null) {
      this.scene.remove(this.sky);
      this.sky.dispose();
    }
  }

  /**
   * Decides which shadow maps are rendered this frame: those with a period of one, plus the
   * others on the frames their offset gives them, which spreads the work evenly (one of them per
   * frame on the tiers that stagger). A map that is skipped keeps its content and the matrix it
   * was rendered with, so its shadows stay where they are in the world.
   */
  private scheduleShadows(): void {
    const tier = this.tier;
    if (tier === null) return;
    const frame = this.frame++;
    const all = this.refreshAll;
    const cascades = (this.csm as unknown as { lights?: { shadow: LightShadow }[] } | null)?.lights ?? [];
    if (this.boundsDirty && cascades.length > 0) {
      this.boundsDirty = false;
      cascades.forEach((cascade, index) => {
        if ((tier.shadows.updateEvery[index] ?? 1) <= 1) return;
        const box = cascade.shadow.camera as unknown as { left: number; right: number; top: number; bottom: number; updateProjectionMatrix(): void };
        box.left *= STALE_CASCADE_MARGIN;
        box.right *= STALE_CASCADE_MARGIN;
        box.top *= STALE_CASCADE_MARGIN;
        box.bottom *= STALE_CASCADE_MARGIN;
        box.updateProjectionMatrix();
      });
    }
    cascades.forEach((cascade, index) => {
      const every = tier.shadows.updateEvery[index] ?? 1;
      cascade.shadow.autoUpdate = every <= 1;
      if (every > 1 && (all || dueThisFrame(frame, every, this.shadowPhases[index] ?? 0))) cascade.shadow.needsUpdate = true;
    });
    const shaft = this.shaftLightObj;
    if (shaft !== null) {
      const every = tier.shafts.shadowUpdateEvery;
      shaft.shadow.autoUpdate = every <= 1;
      if (every > 1 && (all || dueThisFrame(frame, every, this.shadowPhases[tier.shadows.cascades] ?? 0))) shaft.shadow.needsUpdate = true;
    }
    // the cascades exist only after the first material was built with them
    if (cascades.length > 0) this.refreshAll = false;
  }

  private createSky(sceneData: SceneData): SkyMesh {
    const sky = new SkyMesh();
    sky.name = 'Sky';
    sky.scale.setScalar(1000);
    sky.frustumCulled = false;
    sky.castShadow = false;
    sky.receiveShadow = false;
    const params = sceneData.sky;
    sky.rayleigh.value = params.rayleigh;
    // r188 deprecates `turbidity`: it is folded into the Mie coefficient instead
    sky.mieCoefficient.value = params.mieCoefficient * (Math.max(0.5, params.turbidity) / 2);
    sky.mieDirectionalG.value = params.mieDirectionalG;
    sky.cloudCoverage.value = 0.15;
    sky.cloudDensity.value = 0.25;
    sky.sunPosition.value.copy(this.sunDir);
    // the sky is a background: scale its radiance into pre-exposed units
    const skyNode = (sky as unknown as { skyNode: Node<'vec4'> }).skyNode;
    sky.material.colorNode = skyNode.mul(SKY_RADIANCE_SCALE);
    return sky;
  }

  private placeShaftLight(): void {
    const light = this.shaftLightObj;
    if (light === null) return;
    // light-space basis (camera looks along −sunDir)
    const up = Math.abs(this.sunDir.y) > 0.98 ? _altUp : _worldUp;
    _snapBasis.lookAt(this.sunDir, _origin, up);
    _right.setFromMatrixColumn(_snapBasis, 0);
    _up.setFromMatrixColumn(_snapBasis, 1);
    _forward.setFromMatrixColumn(_snapBasis, 2);
    const x = snapToTexel(this.focus.dot(_right), this.shaftTexel);
    const y = snapToTexel(this.focus.dot(_up), this.shaftTexel);
    const z = this.focus.dot(_forward);
    _focus.set(0, 0, 0).addScaledVector(_right, x).addScaledVector(_up, y).addScaledVector(_forward, z);
    light.target.position.copy(_focus);
    light.position.copy(_focus).addScaledVector(this.sunDir, SHAFT_LIGHT_DISTANCE);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
  }

  private disposeLights(): void {
    if (this.sunLight !== null) {
      this.csm?.dispose();
      this.scene.remove(this.sunLight, this.sunLight.target);
      this.sunLight.dispose();
      this.sunLight = null;
      this.csm = null;
    }
    if (this.shaftLightObj !== null) {
      this.scene.remove(this.shaftLightObj, this.shaftLightObj.target);
      this.shaftLightObj.dispose();
      this.shaftLightObj = null;
    }
    if (this.shaftDriver !== null) {
      this.scene.remove(this.shaftDriver);
      this.shaftDriver.geometry.dispose();
      (this.shaftDriver.material as MeshLambertNodeMaterial).dispose();
      this.shaftDriver = null;
    }
    if (this.headlightsRig !== null) {
      this.headlightsRig.dispose();
      this.headlightsRig = null;
    }
  }
}
