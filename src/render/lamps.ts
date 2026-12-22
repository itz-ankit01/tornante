/**
 * Many small lights without any light: far-shore windows, tunnel lamps, marker lights and
 * retro-reflectors drawn as camera-facing discs that carry real HDR radiance, so the bloom makes
 * them glow. One draw call for all of them.
 *
 * Each lamp is a point source with a radius: seen from far away it would cover less than a
 * pixel and flicker, so its disc is never drawn smaller than a pixel or two and its radiance is
 * lowered by the same area ratio. The light arriving at the camera is unchanged: a distant lamp
 * dims with the square of the distance, as it does through a lens, instead of vanishing.
 *
 * A retro-reflector (`retro: true`) has no light of its own: it returns the headlights' light,
 * so it shines only inside the beam and only while the headlights are on.
 *
 * Lamps do not write the `surface` attachment (see gbuffer.ts) and are attenuated by the haze.
 */
import {
  AdditiveBlending,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  MeshBasicNodeMaterial,
  type PerspectiveCamera,
  PlaneGeometry,
  type UniformNode,
  Vector3,
} from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, dot, exp, float, Fn, length, max, normalize, positionGeometry, smoothstep, uniform, varying, vec3, vec4 } from 'three/tsl';
import type { Vec3 } from '../app/types';
import type { FogUniforms } from './fog';
import type { LooseNode } from './tsl-extras';

export interface LampSpec {
  readonly position: Vec3;
  /** sRGB hex or a linear Color */
  readonly color: string | Color;
  /**
   * Radiance of the lamp's surface in pre-exposed units (the sky at dusk is around 1; a lit
   * window 5 to 20; a street lamp or a tail light 50 to 400).
   */
  readonly radiance: number;
  /** radius of the light-emitting surface in metres */
  readonly radius: number;
  /** returns the headlights' light instead of emitting (delineators, chevrons, plates) */
  readonly retro?: boolean;
}

export interface LampUniforms {
  /** multiplies every lamp (fade lamps in at dusk, flicker, switch off) */
  readonly gain: UniformNode<'float'>;
  /** smallest radius of a drawn disc, in pixels */
  readonly minPixels: UniformNode<'float'>;
  /** 1 while the headlights are on */
  readonly headlights: UniformNode<'float'>;
  readonly headlightPosition: UniformNode<'vec3'>;
  readonly headlightDirection: UniformNode<'vec3'>;
}

export interface LampField {
  readonly mesh: Mesh;
  readonly uniforms: LampUniforms;
  readonly count: number;
  /** moves, recolours or resizes one lamp */
  set(index: number, lamp: LampSpec): void;
  /** per-frame: pixel size for the minimum disc */
  update(camera: PerspectiveCamera, bufferHeight: number): void;
  dispose(): void;
}

export interface LampEnvironment {
  /** haze the lamps shine through (null: clear air) */
  readonly fog: FogUniforms | null;
}

function linearColor(color: string | Color): Color {
  return typeof color === 'string' ? new Color(color) : color;
}

export function createLampField(lamps: readonly LampSpec[], environment: LampEnvironment = { fog: null }): LampField {
  const count = lamps.length;
  const centers = new Float32Array(Math.max(1, count) * 3);
  const emission = new Float32Array(Math.max(1, count) * 4);
  const shape = new Float32Array(Math.max(1, count) * 2);
  const write = (i: number, lamp: LampSpec): void => {
    const c = linearColor(lamp.color);
    centers.set([lamp.position.x, lamp.position.y, lamp.position.z], i * 3);
    const radiance = Math.max(0, lamp.radiance);
    emission.set([c.r * radiance, c.g * radiance, c.b * radiance, lamp.retro === true ? 1 : 0], i * 4);
    shape.set([Math.max(0.005, lamp.radius), 0], i * 2);
  };
  lamps.forEach((lamp, i) => write(i, lamp));

  const quad = new PlaneGeometry(2, 2);
  const geometry = new InstancedBufferGeometry();
  geometry.index = quad.index;
  geometry.setAttribute('position', quad.getAttribute('position'));
  geometry.setAttribute('uv', quad.getAttribute('uv'));
  const centerAttribute = new InstancedBufferAttribute(centers, 3);
  const emissionAttribute = new InstancedBufferAttribute(emission, 4);
  const shapeAttribute = new InstancedBufferAttribute(shape, 2);
  for (const a of [centerAttribute, emissionAttribute, shapeAttribute]) a.setUsage(DynamicDrawUsage);
  geometry.setAttribute('lampCenter', centerAttribute);
  geometry.setAttribute('lampEmission', emissionAttribute);
  geometry.setAttribute('lampShape', shapeAttribute);
  geometry.instanceCount = count;

  const uniforms: LampUniforms = {
    gain: uniform(1),
    minPixels: uniform(1.6),
    headlights: uniform(0),
    headlightPosition: uniform(new Vector3()),
    headlightDirection: uniform(new Vector3(1, 0, 0)),
  };
  /** world size of one pixel at unit distance */
  const pixelAngle = uniform(0.001);

  const center = attribute('lampCenter', 'vec3');
  const emissionNode = attribute('lampEmission', 'vec4');
  const radius = attribute('lampShape', 'vec2').x;
  const fog = environment.fog;

  const vRadiance = varying(vec3(0), 'vLampRadiance');
  const vCorner = varying(positionGeometry.xy, 'vLampCorner');

  const material = new MeshBasicNodeMaterial();
  material.name = 'Lamps';
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  material.depthTest = true;
  material.side = DoubleSide;
  material.fog = false;
  material.toneMapped = false;

  material.vertexNode = Fn(() => {
    const viewCenter = cameraViewMatrix.mul(vec4(center, 1)).xyz.toVar();
    const dist = max(length(viewCenter), 0.01).toVar();
    const drawn = max(radius, uniforms.minPixels.mul(pixelAngle).mul(dist)).toVar();
    // same light through a larger disc
    const dilution = radius.div(drawn).pow(2);
    // a retro-reflector returns what the headlights send it
    const toLamp = center.sub(uniforms.headlightPosition).toVar();
    const lampDistance = max(length(toLamp), 0.5);
    const inBeam = smoothstep(0.55, 0.96, dot(normalize(toLamp), uniforms.headlightDirection));
    const returned = inBeam.mul(uniforms.headlights).div(float(1).add(lampDistance.div(28).pow(2)));
    const own = emissionNode.w.greaterThan(0.5).select(returned, float(1));
    // the haze between lamp and eye takes its share
    const clear = fog !== null ? exp(fog.density.mul(dist).negate()) : float(1);
    vRadiance.assign(emissionNode.xyz.mul(dilution).mul(own).mul(clear).mul(uniforms.gain));
    const viewPosition = viewCenter.add(vec3(positionGeometry.xy.mul(drawn), 0));
    return cameraProjectionMatrix.mul(vec4(viewPosition, 1));
  })();

  material.colorNode = Fn(() => {
    const r2 = dot(vCorner, vCorner);
    // a bright core with a soft edge: reads as a small lens, not a square
    const disc = float(1).sub(smoothstep(0.35, 1, r2));
    return vec4((vRadiance as LooseNode).mul(disc), 1);
  })();

  const mesh = new Mesh(geometry, material);
  mesh.name = 'Lamps';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = 10;

  return {
    mesh,
    uniforms,
    count,
    set(index: number, lamp: LampSpec): void {
      if (index < 0 || index >= count) return;
      write(index, lamp);
      centerAttribute.needsUpdate = true;
      emissionAttribute.needsUpdate = true;
      shapeAttribute.needsUpdate = true;
    },
    update(camera: PerspectiveCamera, bufferHeight: number): void {
      pixelAngle.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, bufferHeight);
    },
    dispose(): void {
      geometry.dispose();
      quad.dispose();
      material.dispose();
    },
  };
}
