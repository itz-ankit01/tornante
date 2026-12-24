/**
 * What the car's mirrors show: a small render of the world behind the car, made only while the
 * camera is in the cabin (the one view where the mirrors are big enough to read), at a reduced
 * rate, on the tiers that afford it (QualityTier.mirrors). Elsewhere, and until it is ready, a
 * mirror reflects the environment as any metal does.
 *
 * One camera above the rear of the roof looks back along the car with a wide lens; every mirror
 * of the car samples it along its own reflected ray, aimed at a point REAR_DEPTH metres away, so
 * the door mirrors see down the flanks and the interior mirror out of the rear window. The
 * player's car is hidden while it renders (a real mirror would show a sliver of flank; the cabin,
 * seen from above the roof, would be wrong) and the shadow maps are left as the frame made them.
 *
 * For the car's materials (src/car/model.ts, material "mirror"): `rearViewReflection()` gives the
 * radiance to add as emission and the weight by which to fade the mirror's own environment
 * reflection out, both 0 where the rear view does not reach.
 */
import {
  DataTexture,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  Matrix4,
  type Node,
  PerspectiveCamera,
  Quaternion,
  RenderTarget,
  RGBAFormat,
  type Scene,
  Vector3,
  type WebGPURenderer,
} from 'three/webgpu';
import { cameraPosition, float, max, normalWorld, positionWorld, reflect, step, texture, uniform, vec2, vec4 } from 'three/tsl';
import type { VehicleLink } from './headlights';

/** How the rear view is made on a tier. */
export interface RearViewSettings {
  readonly width: number;
  readonly height: number;
  /** frames between two renders (1 = every frame) */
  readonly every: number;
}

/** Vertical field of view and aspect of the rear camera: about 78° across, enough for both door mirrors. */
const REAR_FOV_DEG = 36;
const REAR_ASPECT = 2.5;
/** metres behind the car at which a mirror's ray is aimed: right for a car following at that distance */
const REAR_DEPTH = 30;
/** the camera stands this far above the roof and this far behind the middle of the car (fractions of its length) */
const ROOF_CLEARANCE = 0.06;
const BEHIND_MIDDLE = 0.18;

function blackTexture(): DataTexture {
  const tex = new DataTexture(new Uint16Array(4), 1, 1, RGBAFormat, HalfFloatType);
  tex.colorSpace = LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const placeholder = blackTexture();
const rearMap = texture(placeholder);
const rearViewProjection = uniform(new Matrix4());
const rearWeight = uniform(0);
/** 1 while the cabin is shown but its rear view is still being compiled: the glass stays dim, not sky-white */
const rearPending = uniform(0);

/**
 * The rear view along a perfect mirror's reflected ray at this fragment: pre-exposed radiance to
 * add as emission (already multiplied by `weight`), and `weight` (0..1), how much of the mirror
 * the rear view covers here. Shared by every material that calls it.
 */
export function rearViewReflection(): { radiance: Node<'vec3'>; weight: Node<'float'>; pending: Node<'float'> } {
  const view = positionWorld.sub(cameraPosition).normalize();
  const ray = reflect(view, normalWorld);
  const aim = positionWorld.add(ray.mul(REAR_DEPTH));
  const clip = rearViewProjection.mul(vec4(aim, 1));
  const wide = clip.xy.div(max(clip.w, 1e-4));
  // a ray past the picture's edge is bent back inside it, more the further out it points: beyond the
  // edge there is only the bare sky's reflection, and the glass went blank white from there on
  const ndc = wide.div(wide.mul(wide).mul(wide).mul(wide).add(1).pow(0.25)).mul(0.98);
  const inside = step(0, clip.w);
  const weight = rearWeight.mul(inside);
  // texture coordinates run down from the top row on both backends (three flips WebGL's to match)
  const uv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5)));
  const radiance = rearMap.sample(uv).rgb.mul(weight);
  return { radiance: radiance as unknown as Node<'vec3'>, weight: float(weight) as unknown as Node<'float'>, pending: float(rearPending) as unknown as Node<'float'> };
}

const _position = new Vector3();
const _quaternion = new Quaternion();
const _scale = new Vector3();
const _turn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);

export class RearView {
  private target: RenderTarget | null = null;
  private settings: RearViewSettings | null = null;
  private readonly camera = new PerspectiveCamera(REAR_FOV_DEG, REAR_ASPECT, 0.3, 2000);
  private frame = 0;
  private compiled = false;
  private compiling = false;
  private disposed = false;
  /** renders made so far (diagnostics) */
  renders = 0;

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly scene: Scene,
  ) {
    this.camera.name = 'RearViewCamera';
  }

  /** The tier's rear view, or null for none (the mirrors then reflect the environment). */
  configure(settings: RearViewSettings | null): void {
    const same = settings !== null && this.settings !== null && settings.width === this.settings.width && settings.height === this.settings.height;
    this.settings = settings;
    rearWeight.value = 0;
    if (same) return;
    this.target?.dispose();
    this.target = null;
    rearMap.value = placeholder;
    if (settings === null) return;
    const target = new RenderTarget(settings.width, settings.height, { type: HalfFloatType, format: RGBAFormat, depthBuffer: true, generateMipmaps: false });
    target.texture.name = 'RearView';
    target.texture.colorSpace = LinearSRGBColorSpace;
    target.texture.minFilter = LinearFilter;
    target.texture.magFilter = LinearFilter;
    this.target = target;
    rearMap.value = target.texture;
    this.compiled = false;
  }

  /** 1 while the mirrors show the rear view */
  get weight(): number {
    return rearWeight.value;
  }

  /**
   * Once per frame, before the frame is rendered. `active`: the mirrors are worth a render now (the
   * camera is in the cabin). `freezeShadows` stops every shadow map from rendering again and
   * returns the function that undoes it.
   */
  update(vehicle: VehicleLink | null, active: boolean, far: number, freezeShadows: () => () => void): void {
    const target = this.target;
    const settings = this.settings;
    if (!active || target === null || settings === null || vehicle === null || this.disposed) {
      rearWeight.value = 0;
      rearPending.value = 0;
      return;
    }
    this.place(vehicle, far);
    rearPending.value = this.compiled ? 0 : 1;
    if (!this.compiled) {
      rearWeight.value = 0;
      this.compile(target, vehicle);
      return;
    }
    // the first frame after becoming active always renders, then every n-th
    const due = rearWeight.value === 0 || this.frame++ % Math.max(1, settings.every) === 0;
    if (!due) return;
    const car = vehicle.object;
    const wasVisible = car.visible;
    car.visible = false;
    const thaw = freezeShadows();
    const previous = this.renderer.getRenderTarget();
    try {
      this.renderer.setRenderTarget(target);
      this.renderer.render(this.scene, this.camera);
    } finally {
      this.renderer.setRenderTarget(previous);
      thaw();
      car.visible = wasVisible;
    }
    rearViewProjection.value.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    rearWeight.value = 1;
    this.renders += 1;
  }

  dispose(): void {
    this.disposed = true;
    rearWeight.value = 0;
    rearMap.value = placeholder;
    this.target?.dispose();
    this.target = null;
  }

  /** above the rear of the roof, looking back along the car */
  private place(vehicle: VehicleLink, far: number): void {
    const car = vehicle.object;
    car.updateWorldMatrix(true, false);
    car.matrixWorld.decompose(_position, _quaternion, _scale);
    const local = new Vector3((vehicle.centerOffset ?? 0) - BEHIND_MIDDLE * vehicle.length, (vehicle.groundOffset ?? 0) + vehicle.height + ROOF_CLEARANCE, 0);
    this.camera.position.copy(local.applyMatrix4(car.matrixWorld));
    // the camera looks along its −Z; a quarter turn about +Y points that at the car's −X (backwards)
    this.camera.quaternion.copy(_quaternion).multiply(_turn);
    if (this.camera.far !== far) {
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
    this.camera.updateMatrixWorld(true);
  }

  /**
   * Compiles the scene's materials for the rear view's target (a render target of its own format
   * needs pipelines of its own) without stalling a frame; the mirrors keep reflecting the
   * environment until it is done.
   */
  private compile(target: RenderTarget, vehicle: VehicleLink): void {
    if (this.compiling) return;
    this.compiling = true;
    const car = vehicle.object;
    const wasVisible = car.visible;
    car.visible = false;
    const previous = this.renderer.getRenderTarget();
    // compileAsync takes the render target in force when it is called (r188: synchronously)
    this.renderer.setRenderTarget(target);
    const done = this.renderer.compileAsync(this.scene, this.camera);
    this.renderer.setRenderTarget(previous);
    car.visible = wasVisible;
    done.then(
      () => {
        this.compiled = true;
        this.compiling = false;
      },
      (error: unknown) => {
        console.warn('[render] rear view could not be compiled; the mirrors keep reflecting the sky:', error);
        this.compiling = false;
        this.disposed = true;
      },
    );
  }
}
