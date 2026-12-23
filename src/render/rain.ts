/**
 * Rain: streaks falling round the camera, and drops on the windscreen in the cockpit view.
 *
 * Falling rain. One instanced draw of thin camera-facing streaks in a box that travels with the
 * camera. Each streak has a fixed place in the world (the box only decides which of the endless
 * lattice of drops is drawn), so the car drives through the rain instead of carrying it along. A
 * streak is the path its drop takes during a short exposure, seen from the moving camera: it
 * lengthens and leans towards the camera with speed, as rain does past a windscreen. Each streak
 * is lit by the sky and by the car's dipped beams (the light the drops scatter is what makes rain
 * show at night). The streaks are drawn by a pass of their own after the temporal anti-aliasing,
 * which would otherwise smear thin fast-moving lines into a haze, and are tested against the
 * scene's depth by hand. A streak never narrower than a pixel: further ones are drawn a pixel wide
 * and dimmer by the same ratio (as the lamps are, lamps.ts).
 *
 * Windscreen drops. In the cockpit view, screen space is the glass's own space, so the drops are a
 * function of the screen position and time: beads that land, sit and dry, and larger drops that run
 * down the glass at a standstill and are blown up and off it at speed. Each drop is a small lens: it
 * shows the scene behind it upside down and minified, with a dark rim and a glint. Only what lies
 * beyond the glass (scene depth over about a metre) is seen through drops; the dashboard and the
 * pillars are not. Neither the M4's model nor this file has wipers.
 *
 * Nothing here exists in a scene without rain: the render context creates it only for a mood that
 * has rain (config/scene-lake.ts `rain`).
 */
import {
  AdditiveBlending,
  DoubleSide,
  Matrix4,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  MeshBasicNodeMaterial,
  type PerspectiveCamera,
  PlaneGeometry,
  Scene,
  type TextureNode,
  type UniformNode,
  Vector3,
} from 'three/webgpu';
import {
  abs,
  attribute,
  cameraFar,
  cameraNear,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cross,
  dot,
  exp,
  float,
  floor,
  Fn,
  fract,
  If,
  length,
  max,
  min,
  mix,
  perspectiveDepthToViewZ,
  positionGeometry,
  screenUV,
  sin,
  smoothstep,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { RainSettings } from '../config/quality';
import type { LooseNode } from './tsl-extras';

/** The most streaks any tier draws (the geometry is made once at this size). */
export const MAX_RAIN_STREAKS = 24_000;

/** How rain falls and how it is drawn (world units: metres, seconds). */
export const RAIN = Object.freeze({
  /** terminal speed of a raindrop of a millimetre or two */
  fallSpeed: 8.5,
  /** the box of drawn drops round the camera: across, up, along */
  box: [24, 12, 28] as const,
  /** the box is pushed ahead of the camera by this share of its length (most of the view is ahead) */
  ahead: 0.3,
  /** exposure that turns a falling drop into a streak (a camera at 1/40 s) */
  exposure: 1 / 40,
  /** real width of a streak, metres */
  width: 0.0018,
  /** narrowest a streak is drawn, pixels */
  minPixels: 1.0,
  /** brightness of a streak against the sky light that lights it (drops refract the bright sky) */
  skyGain: 3.0,
  /** share of the dipped beams' light a streak in the beam returns to the eye */
  beamGain: 0.035,
  /** beams fade into the rain over this distance (metres): further away the beam has spread */
  beamReach: 32,
  /** below this distance from the camera a streak fades away (it would fill the screen) */
  nearFade: [0.35, 1.2] as const,
});

/** Spray thrown up behind the player's car's wheels on a wet road. */
export const SPRAY = Object.freeze({
  /** puffs per wheel (two rear wheels): many faint ones make a mist, a few bright ones read as blobs */
  puffs: 120,
  /** seconds a puff lives */
  life: 0.45,
  /** speeds over which the spray builds up, m/s */
  speeds: [5, 26] as const,
  /** the rear wheels' contact points in the car's frame, as shares of its length and width */
  wheelX: -0.3,
  wheelZ: 0.42,
  /** brightness against the sky light that lights it */
  gain: 0.16,
  /** puffs nearer the camera than this fade away (they would sit on the lens), metres */
  nearFade: [1.8, 3.6] as const,
});

/** The windscreen's drops (screen-height units; the screen is 1 tall). */
export const SCREEN_DROPS = Object.freeze({
  /** small beads: cell size, share of cells holding one, radius in cells, lifetime in seconds */
  beads: { cell: 0.032, share: 0.55, radius: 0.3, life: 7 },
  /** larger drops that run: cell size, share of cells, radius in cells, lifetime */
  drops: { cell: 0.085, share: 0.42, radius: 0.24, life: 4.5 },
  /** how far the scene behind a drop is displaced, in drop radii (a lens turns it over) */
  lens: 1.9,
  /** scene depth beyond which a pixel is seen through the glass, metres */
  glassFrom: [0.95, 1.5] as const,
  /** speed at which the airflow takes over from gravity on the glass, m/s */
  airflow: [6, 22] as const,
  /** how fast running drops slide: down at a standstill, up at speed (screen heights per second) */
  flowRate: [-0.035, 0.42] as const,
  /** +1 when the post-processing uv's y grows up the screen, -1 when it grows down */
  up: 1,
});

export interface RainUniforms {
  /** 0 … 1: how hard it rains (multiplies the number of streaks seen and the drops on the glass) */
  readonly intensity: UniformNode<'float'>;
  /** 1 under the open sky, 0 in a tunnel: the rain there does not reach the car */
  readonly open: UniformNode<'float'>;
  /** the lattice offset of the falling drops (fall and wind so far, wrapped into the box) */
  readonly offset: UniformNode<'vec3'>;
  /** centre of the box of drawn drops */
  readonly center: UniformNode<'vec3'>;
  /** the drops' velocity relative to the camera, m/s */
  readonly relative: UniformNode<'vec3'>;
  /** linear radiance of the sky light the drops refract */
  readonly ambient: UniformNode<'vec3'>;
  /** dipped beams: position and direction of the lamps' midpoint, and their strength (0 = off) */
  readonly beamPosition: UniformNode<'vec3'>;
  readonly beamDirection: UniformNode<'vec3'>;
  readonly beamStrength: UniformNode<'float'>;
  /** world size of a pixel at one metre */
  readonly pixelAngle: UniformNode<'float'>;
  /** world → the player's car's frame, and its box there: no rain falls inside the car */
  readonly carInverse: UniformNode<'mat4'>;
  readonly carMin: UniformNode<'vec3'>;
  readonly carMax: UniformNode<'vec3'>;
  /** the car's frame → world (for the spray), and its speed along its nose, m/s */
  readonly carMatrix: UniformNode<'mat4'>;
  readonly carSpeed: UniformNode<'float'>;
  /** drops on the glass: 1 while the camera is in the cabin (times the rain's intensity) */
  readonly screen: UniformNode<'float'>;
  /** the camera's speed, m/s */
  readonly speed: UniformNode<'float'>;
  /** 0 … 1: how much the air pushes the drops on the glass (from the speed) */
  readonly airflow: UniformNode<'float'>;
  /** how far the running drops have slid so far, screen heights (+ = up the glass) */
  readonly flow: UniformNode<'float'>;
  /** seconds since the rain started (drives the drops on the glass) */
  readonly clock: UniformNode<'float'>;
  /** width / height of the picture */
  readonly aspect: UniformNode<'float'>;
}

export interface RainFrame {
  readonly camera: PerspectiveCamera;
  /** seconds since the last frame */
  readonly dt: number;
  /** linear radiance of the sky (pre-exposed), before the rain's own gain */
  readonly sky: { r: number; g: number; b: number };
  /** the dipped beams, when they are on */
  readonly beams: { position: Vector3; direction: Vector3; strength: number } | null;
  /** 1 while the camera is in the car's cabin */
  readonly interior: number;
  /** the player's car: its object (world matrix) and its box in its own frame, or null */
  readonly car: { readonly matrixWorld: Matrix4; readonly min: Vector3; readonly max: Vector3 } | null;
  /** drawing-buffer height in pixels */
  readonly bufferHeight: number;
}

export interface Rain {
  /** the streaks, rendered by a pass of their own (pipeline.ts) */
  readonly scene: Scene;
  readonly uniforms: RainUniforms;
  /** how many streaks and whether the glass has drops, per quality tier */
  configure(settings: RainSettings): void;
  readonly settings: RainSettings;
  /**
   * A material for the streaks that hides them behind the scene: built once per pipeline (the
   * scene's depth texture belongs to the pipeline).
   */
  useDepth(depth: TextureNode): void;
  /** 1 under the open sky … 0 sheltered (a tunnel) */
  setOpen(open: number): void;
  update(frame: RainFrame): void;
  dispose(): void;
}

/** A small deterministic generator (the streaks' seeds are the same on every visit). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wraps a value into [0, size). */
export function wrap(value: number, size: number): number {
  const r = value % size;
  return r < 0 ? r + size : r;
}

/** The world position of a lattice drop drawn in a box of `size` round `center` (rain.ts's vertex rule, on the CPU). */
export function dropPosition(seed: readonly [number, number, number], offset: readonly [number, number, number], center: readonly [number, number, number], size: readonly [number, number, number]): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const s = size[i]!;
    const f = wrap((seed[i]! * s + offset[i]! - center[i]!) / s, 1);
    out[i] = center[i]! + (f - 0.5) * s;
  }
  return out;
}

const _forward = new Vector3();
const _previous = new Vector3();
const _velocity = new Vector3();
const _target = new Vector3();
const _carPosition = new Vector3();
const _carPrevious = new Vector3();
const _carDelta = new Vector3();
const _carForward = new Vector3();

export function createRain(intensity: number, settings: RainSettings): Rain {
  const scene = new Scene();
  scene.name = 'Rain';
  const uniforms: RainUniforms = {
    intensity: uniform(Math.min(1, Math.max(0, intensity))),
    open: uniform(1),
    offset: uniform(new Vector3()),
    center: uniform(new Vector3()),
    relative: uniform(new Vector3(0, -RAIN.fallSpeed, 0)),
    ambient: uniform(new Vector3(0.1, 0.1, 0.1)),
    beamPosition: uniform(new Vector3()),
    beamDirection: uniform(new Vector3(1, 0, 0)),
    beamStrength: uniform(0),
    pixelAngle: uniform(0.001),
    carInverse: uniform(new Matrix4()),
    carMin: uniform(new Vector3(1, 1, 1)),
    carMax: uniform(new Vector3(-1, -1, -1)),
    carMatrix: uniform(new Matrix4()),
    carSpeed: uniform(0),
    screen: uniform(0),
    speed: uniform(0),
    airflow: uniform(0),
    flow: uniform(0),
    clock: uniform(0),
    aspect: uniform(16 / 9),
  };

  // --- geometry: one quad, MAX_RAIN_STREAKS instances with a seed each ----------------------
  const quad = new PlaneGeometry(1, 1);
  const geometry = new InstancedBufferGeometry();
  geometry.index = quad.index;
  geometry.setAttribute('position', quad.getAttribute('position'));
  const random = mulberry32(0x5eed);
  const seeds = new Float32Array(MAX_RAIN_STREAKS * 4);
  for (let i = 0; i < seeds.length; i++) seeds[i] = random();
  geometry.setAttribute('rainSeed', new InstancedBufferAttribute(seeds, 4));
  let current: RainSettings = settings;
  geometry.instanceCount = Math.min(MAX_RAIN_STREAKS, Math.max(0, Math.round(settings.streaks)));

  const box = vec3(...RAIN.box);
  const seed = attribute<'vec4'>('rainSeed', 'vec4');
  const vRadiance = varying(vec3(0), 'vRainRadiance');
  const vCorner = varying(vec2(0), 'vRainCorner');
  const vViewZ = varying(float(-1), 'vRainViewZ');

  const vertex = Fn(() => {
    // the drop: a fixed point of the world lattice, drawn while it is inside the box
    const f = fract(seed.xyz.mul(box).add(uniforms.offset).sub(uniforms.center).div(box)).sub(0.5).toVar();
    const head = uniforms.center.add(f.mul(box)).toVar();
    // fade at the box's faces so drops do not pop as the box moves on
    const edge = float(1).sub(smoothstep(0.38, 0.5, max(max(abs(f.x), abs(f.y)), abs(f.z))));
    // a share of the lattice, by intensity: a drizzle draws fewer streaks, not fainter ones
    const present = smoothstep(seed.w.sub(0.04), seed.w, uniforms.intensity.mul(uniforms.open));
    // the path during the exposure, as the moving camera sees it
    const tail = head.sub(uniforms.relative.mul(RAIN.exposure)).toVar();
    const headView = cameraViewMatrix.mul(vec4(head, 1)).xyz.toVar();
    const tailView = cameraViewMatrix.mul(vec4(tail, 1)).xyz.toVar();
    const along = positionGeometry.y.add(0.5);
    const across = positionGeometry.x.mul(2);
    const mid = mix(headView, tailView, along).toVar();
    const axis = tailView.sub(headView);
    const side = cross(axis, mid).toVar();
    const sideLength = max(length(side), 1e-6);
    const distance = max(mid.z.negate(), 0.01).toVar();
    const drawn = max(float(RAIN.width), uniforms.pixelAngle.mul(RAIN.minPixels).mul(distance)).toVar();
    const dilution = float(RAIN.width).div(drawn);
    const viewPosition = mid.add(side.div(sideLength).mul(across.mul(drawn).mul(0.5)));
    // light: the sky the drop refracts, and the dipped beams it stands in
    const toDrop = head.sub(uniforms.beamPosition).toVar();
    const beamDistance = max(length(toDrop), 0.6);
    const toDropDir = toDrop.div(beamDistance);
    const inCone = smoothstep(0.82, 0.97, dot(toDropDir, uniforms.beamDirection));
    // dipped: little light above the lamps' height a few metres out
    const cut = smoothstep(0.12, -0.03, toDropDir.y.sub(-0.035));
    const beam = inCone.mul(cut).mul(uniforms.beamStrength).div(beamDistance.mul(beamDistance).add(4)).mul(exp(beamDistance.div(RAIN.beamReach).negate()));
    const near = smoothstep(RAIN.nearFade[0], RAIN.nearFade[1], distance);
    // the car's roof and body keep the rain out of its own box (the cockpit camera sits inside it)
    const local = uniforms.carInverse.mul(vec4(head, 1)).xyz;
    const beyond = max(local.sub(uniforms.carMax), uniforms.carMin.sub(local)).toVar();
    const outside = max(max(beyond.x, beyond.y), beyond.z);
    const sheltered = smoothstep(-0.05, 0.1, outside);
    const lit = vec3(uniforms.ambient).mul(RAIN.skyGain).add(vec3(1, 0.95, 0.86).mul(beam.mul(RAIN.beamGain)));
    // a little variety from drop to drop
    const variety = fract(seed.w.mul(17.3)).mul(0.6).add(0.7);
    vRadiance.assign(lit.mul(dilution).mul(edge).mul(present).mul(near).mul(sheltered).mul(variety));
    vCorner.assign(vec2(across, along));
    vViewZ.assign(mid.z);
    return cameraProjectionMatrix.mul(vec4(viewPosition, 1));
  });

  let material: MeshBasicNodeMaterial | null = null;
  const mesh = new Mesh(geometry, new MeshBasicNodeMaterial());
  mesh.name = 'RainStreaks';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  scene.add(mesh);

  // --- spray behind the rear wheels --------------------------------------------------------
  const sprayGeometry = new InstancedBufferGeometry();
  sprayGeometry.index = quad.index;
  sprayGeometry.setAttribute('position', quad.getAttribute('position'));
  const spraySeeds = new Float32Array(SPRAY.puffs * 2 * 4);
  for (let i = 0; i < spraySeeds.length; i += 4) {
    spraySeeds[i] = random();
    spraySeeds[i + 1] = random();
    spraySeeds[i + 2] = random();
    spraySeeds[i + 3] = i / 4 < SPRAY.puffs ? -1 : 1; // which wheel
  }
  sprayGeometry.setAttribute('spraySeed', new InstancedBufferAttribute(spraySeeds, 4));
  sprayGeometry.instanceCount = SPRAY.puffs * 2;
  const spraySeed = attribute<'vec4'>('spraySeed', 'vec4');
  const vSpray = varying(vec3(0), 'vSprayRadiance');
  const vSprayCorner = varying(vec2(0), 'vSprayCorner');
  const vSprayZ = varying(float(-1), 'vSprayViewZ');
  const sprayVertex = Fn(() => {
    const carLength = uniforms.carMax.x.sub(uniforms.carMin.x);
    const carWidth = uniforms.carMax.z.sub(uniforms.carMin.z);
    const age = fract(uniforms.clock.div(SPRAY.life).add(spraySeed.x)).toVar();
    const speed = uniforms.carSpeed;
    const amount = smoothstep(SPRAY.speeds[0], SPRAY.speeds[1], speed).mul(uniforms.intensity.max(0.4)).mul(uniforms.open);
    // in the car's frame: thrown back off the tread, rising and spreading as it slows in the air
    const back = float(0.3).add(speed.mul(age).mul(0.36));
    const up = float(0.12).add(age.mul(1.6)).sub(age.mul(age).mul(1.1)).add(spraySeed.z.mul(0.15));
    const side = spraySeed.w.mul(carWidth.mul(SPRAY.wheelZ)).add(spraySeed.y.sub(0.5).mul(age.mul(1.4).add(0.15)));
    const centreX = uniforms.carMin.x.add(uniforms.carMax.x).mul(0.5);
    const local = vec3(centreX.add(carLength.mul(SPRAY.wheelX)).sub(back), uniforms.carMin.y.add(up), side);
    const world = uniforms.carMatrix.mul(vec4(local, 1)).xyz;
    const view = cameraViewMatrix.mul(vec4(world, 1)).xyz.toVar();
    const size = age.mul(0.85).add(0.14);
    const near = smoothstep(SPRAY.nearFade[0], SPRAY.nearFade[1], view.z.negate());
    const fade = smoothstep(0, 0.12, age).mul(float(1).sub(age).pow(1.5)).mul(near);
    // lit by the sky like the streaks; it builds up with speed and fades as it rises and spreads
    vSpray.assign(vec3(uniforms.ambient).mul(SPRAY.gain).mul(fade).mul(amount));
    vSprayCorner.assign(positionGeometry.xy.mul(2));
    vSprayZ.assign(view.z);
    return cameraProjectionMatrix.mul(vec4(view.add(vec3(positionGeometry.xy.mul(size), 0)), 1));
  });
  const sprayMesh = new Mesh(sprayGeometry, new MeshBasicNodeMaterial());
  sprayMesh.name = 'RainSpray';
  sprayMesh.frustumCulled = false;
  sprayMesh.visible = false;
  scene.add(sprayMesh);
  let sprayMaterial: MeshBasicNodeMaterial | null = null;

  const buildSprayMaterial = (depth: TextureNode): MeshBasicNodeMaterial => {
    const m = new MeshBasicNodeMaterial();
    m.name = 'RainSpray';
    m.transparent = true;
    m.blending = AdditiveBlending;
    m.depthWrite = false;
    m.depthTest = false;
    m.side = DoubleSide;
    m.fog = false;
    m.toneMapped = false;
    m.vertexNode = sprayVertex();
    m.colorNode = Fn(() => {
      const corner = vSprayCorner as LooseNode;
      const r2 = dot(corner, corner);
      const puff = float(1).sub(smoothstep(0.1, 1, r2)).pow(2);
      const sceneZ = perspectiveDepthToViewZ(depth.sample(screenUV).r, cameraNear, cameraFar);
      // soft against what stands behind it (the road it rises from)
      const visible = smoothstep(-0.6, 0.2, (vSprayZ as LooseNode).sub(sceneZ));
      return vec4((vSpray as LooseNode).mul(puff).mul(visible), 1);
    })();
    return m;
  };

  const buildMaterial = (depth: TextureNode): MeshBasicNodeMaterial => {
    const m = new MeshBasicNodeMaterial();
    m.name = 'RainStreaks';
    m.transparent = true;
    m.blending = AdditiveBlending;
    m.depthWrite = false;
    m.depthTest = false;
    m.side = DoubleSide;
    m.fog = false;
    m.toneMapped = false;
    m.vertexNode = vertex();
    m.colorNode = Fn(() => {
      // soft across, tapered at both ends
      const corner = vCorner as LooseNode;
      const width = float(1).sub(corner.x.mul(corner.x));
      const length01 = sin(corner.y.mul(Math.PI)).max(0);
      // behind the scene: hidden (soft over 30 cm so a streak meets a surface without a hard cut)
      const sceneZ = perspectiveDepthToViewZ(depth.sample(screenUV).r, cameraNear, cameraFar);
      const visible = smoothstep(-0.3, 0.05, (vViewZ as LooseNode).sub(sceneZ));
      const shape = width.mul(length01).mul(visible);
      return vec4((vRadiance as LooseNode).mul(shape), 1);
    })();
    return m;
  };

  let elapsed = 0;
  let hasCar = false;
  let hasPrevious = false;
  const offset = [0, 0, 0];
  let open = 1;

  return {
    scene,
    uniforms,
    get settings() {
      return current;
    },
    configure(next: RainSettings): void {
      current = next;
      geometry.instanceCount = Math.min(MAX_RAIN_STREAKS, Math.max(0, Math.round(next.streaks)));
      mesh.visible = geometry.instanceCount > 0;
    },
    useDepth(depth: TextureNode): void {
      const next = buildMaterial(depth);
      mesh.material = next;
      material?.dispose();
      material = next;
      const spray = buildSprayMaterial(depth);
      sprayMesh.material = spray;
      sprayMaterial?.dispose();
      sprayMaterial = spray;
    },
    setOpen(value: number): void {
      open = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 1));
    },
    update(frame: RainFrame): void {
      const dt = Number.isFinite(frame.dt) && frame.dt > 0 ? Math.min(frame.dt, 0.1) : 1 / 60;
      elapsed += dt;
      const camera = frame.camera;
      // shelter fades in and out over about half a second (a tunnel's mouth)
      uniforms.open.value += (open - uniforms.open.value) * Math.min(1, dt * 3);
      // sheltered (a tunnel): nothing falls, so nothing is drawn
      const falling = uniforms.open.value * uniforms.intensity.value > 0.005;
      mesh.visible = falling && geometry.instanceCount > 0;
      // the camera's velocity; a jump (a cut, a teleport) counts as standing still
      if (hasPrevious) {
        _velocity.copy(camera.position).sub(_previous).divideScalar(dt);
        if (_velocity.lengthSq() > 90 * 90) _velocity.set(0, 0, 0);
      } else {
        _velocity.set(0, 0, 0);
      }
      _previous.copy(camera.position);
      hasPrevious = true;
      const relative = uniforms.relative.value as Vector3;
      // smoothed a little: the physics steps at its own rate
      relative.lerp(_target.set(-_velocity.x + 0.6, -RAIN.fallSpeed - _velocity.y, -_velocity.z + 0.35), Math.min(1, dt * 12));
      uniforms.speed.value += (Math.hypot(_velocity.x, _velocity.z) - uniforms.speed.value) * Math.min(1, dt * 4);
      const a = Math.min(1, Math.max(0, (uniforms.speed.value - SCREEN_DROPS.airflow[0]) / (SCREEN_DROPS.airflow[1] - SCREEN_DROPS.airflow[0])));
      uniforms.airflow.value = a * a * (3 - 2 * a);
      // integrated, so a change of speed changes how fast the drops run, never where they are
      uniforms.flow.value = (uniforms.flow.value + (SCREEN_DROPS.flowRate[0] + (SCREEN_DROPS.flowRate[1] - SCREEN_DROPS.flowRate[0]) * uniforms.airflow.value) * dt) % 1000;
      // the lattice falls (and drifts with a light wind)
      offset[0] = wrap(offset[0]! + 0.6 * dt, RAIN.box[0]);
      offset[1] = wrap(offset[1]! - RAIN.fallSpeed * dt, RAIN.box[1]);
      offset[2] = wrap(offset[2]! + 0.35 * dt, RAIN.box[2]);
      (uniforms.offset.value as Vector3).set(offset[0]!, offset[1]!, offset[2]!);
      camera.getWorldDirection(_forward);
      _forward.y = 0;
      if (_forward.lengthSq() < 1e-6) _forward.set(1, 0, 0);
      _forward.normalize();
      (uniforms.center.value as Vector3).copy(camera.position).addScaledVector(_forward, RAIN.box[2] * RAIN.ahead);
      uniforms.ambient.value.set(frame.sky.r, frame.sky.g, frame.sky.b);
      if (frame.beams !== null) {
        (uniforms.beamPosition.value as Vector3).copy(frame.beams.position);
        (uniforms.beamDirection.value as Vector3).copy(frame.beams.direction);
        uniforms.beamStrength.value = frame.beams.strength;
      } else {
        uniforms.beamStrength.value = 0;
      }
      uniforms.pixelAngle.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, frame.bufferHeight);
      if (frame.car !== null) {
        // the car's speed along its nose, from its motion since the last frame
        _carPosition.setFromMatrixPosition(frame.car.matrixWorld);
        const moved = hasCar ? _carDelta.copy(_carPosition).sub(_carPrevious) : _carDelta.set(0, 0, 0);
        _carForward.setFromMatrixColumn(frame.car.matrixWorld, 0).normalize();
        const along = moved.dot(_carForward) / dt;
        uniforms.carSpeed.value += ((Math.abs(along) < 90 ? Math.max(0, along) : 0) - uniforms.carSpeed.value) * Math.min(1, dt * 6);
        _carPrevious.copy(_carPosition);
        hasCar = true;
        uniforms.carMatrix.value.copy(frame.car.matrixWorld);
        sprayMesh.visible = falling && uniforms.carSpeed.value > SPRAY.speeds[0];
        uniforms.carInverse.value.copy(frame.car.matrixWorld).invert();
        uniforms.carMin.value.copy(frame.car.min);
        uniforms.carMax.value.copy(frame.car.max);
      } else {
        uniforms.carMin.value.set(1, 1, 1);
        uniforms.carMax.value.set(-1, -1, -1);
        sprayMesh.visible = false;
        hasCar = false;
      }
      uniforms.screen.value = current.screenDrops ? frame.interior * uniforms.intensity.value * uniforms.open.value : 0;
      uniforms.clock.value = elapsed;
      uniforms.aspect.value = camera.aspect;
    },
    dispose(): void {
      scene.remove(mesh, sprayMesh);
      geometry.dispose();
      sprayGeometry.dispose();
      sprayMaterial?.dispose();
      (sprayMesh.material as MeshBasicNodeMaterial).dispose();
      quad.dispose();
      material?.dispose();
      (mesh.material as MeshBasicNodeMaterial).dispose();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Drops on the windscreen
// ---------------------------------------------------------------------------------------------

/** three hashes in 0..1 of a 2D cell id */
const hash3 = (p: LooseNode): LooseNode => {
  const q = vec3(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)), dot(p, vec2(419.2, 371.9)));
  return fract(sin(q).mul(43758.5453));
};

/**
 * One layer of drops. Returns vec4(lens offset x, y in screen-height units, coverage, rim). The
 * layer's columns slide by `flow` (screen heights, + = up the glass), each column at its own share
 * of it, so the drops run at different speeds; `stretch` draws a running drop out along its path.
 */
function dropLayer(p: LooseNode, layer: { cell: number; share: number; radius: number; life: number }, salt: number, clock: LooseNode, flow: LooseNode, stretch: LooseNode, amount: LooseNode): LooseNode {
  const gx = p.x.div(layer.cell);
  const column = floor(gx);
  const pace = fract(sin(column.mul(91.7).add(salt)).mul(43758.5453));
  const gy = p.y.sub(flow.mul(pace.mul(0.8).add(0.6))).div(layer.cell).add(pace.mul(13.1));
  const id = vec2(column, floor(gy));
  const local = vec2(fract(gx), fract(gy)).sub(0.5);
  const h = hash3(id.add(salt));
  // one life after another in each cell, each drop at its own place and time
  const phase = clock.div(layer.life).mul(h.x.mul(0.5).add(0.75)).add(h.y);
  const life = floor(phase);
  const age = fract(phase);
  const h2 = hash3(id.add(life.mul(7.31)).add(salt * 3.7));
  const threshold = float(1).sub(amount.mul(layer.share));
  const exists = smoothstep(threshold, threshold.add(0.05), h2.z);
  const centre = h2.xy.sub(0.5).mul(0.5);
  const radius = h2.x.mul(0.5).add(0.6).mul(layer.radius);
  const d = local.sub(centre);
  const shaped = vec2(d.x, d.y.div(float(1).add(stretch)));
  const r = length(shaped).div(radius);
  const inside = float(1).sub(smoothstep(0.72, 1.0, r));
  // lands quickly, sits, dries (or is blown away) at the end of its life
  const alive = smoothstep(0, 0.05, age).mul(float(1).sub(smoothstep(0.75, 1.0, age)));
  const cover = inside.mul(alive).mul(exists);
  // the lens: the scene behind is turned over about the drop's centre
  const lens = shaped.div(radius).mul(cover).mul(layer.cell * layer.radius);
  return vec4(lens, cover, cover.mul(smoothstep(0.45, 0.95, r)));
}

/**
 * The picture seen through a rain-covered windscreen: `image` (a texture of the anti-aliased frame,
 * scene-linear) at `uvNode`, refracted by the drops where the scene lies beyond the glass. A no-op
 * (one uniform test) while the camera is outside the cabin. `near` and `far` are the scene camera's.
 */
export function windscreenDrops(image: TextureNode, depth: TextureNode, uvNode: LooseNode, base: LooseNode, uniforms: RainUniforms, near: LooseNode, far: LooseNode): LooseNode {
  return Fn(() => {
    const color = vec3(base).toVar();
    If(uniforms.screen.greaterThan(0.001), () => {
      // the scene camera's planes (a post-processing quad's own camera is not the scene's)
      const viewZ = perspectiveDepthToViewZ(depth.sample(uvNode).r, near, far);
      const glass = smoothstep(SCREEN_DROPS.glassFrom[0], SCREEN_DROPS.glassFrom[1], viewZ.negate());
      If(glass.greaterThan(0.001), () => {
        // screen-height units, x across, y up the glass
        const p = vec2(uvNode.x.sub(0.5).mul(uniforms.aspect), uvNode.y.sub(0.5).mul(SCREEN_DROPS.up).add(0.5));
        const amount = uniforms.screen.mul(glass);
        // beads sit (and creep up a little at speed); fewer stay on the glass at speed
        const beads = dropLayer(p, SCREEN_DROPS.beads, 3.1, uniforms.clock, uniforms.flow.mul(0.12), uniforms.airflow.mul(0.3), amount.mul(mix(float(1), float(0.6), uniforms.airflow)));
        const drops = dropLayer(p, SCREEN_DROPS.drops, 11.7, uniforms.clock, uniforms.flow, mix(float(0.4), float(1.6), uniforms.airflow), amount);
        const lens = beads.xy.add(drops.xy).mul(SCREEN_DROPS.lens);
        const cover = min(max(beads.z, drops.z), 1);
        const rim = min(beads.w.add(drops.w), 1);
        const refracted = image.sample(uvNode.add(vec2(lens.x.negate().div(uniforms.aspect), lens.y.negate().mul(SCREEN_DROPS.up)))).rgb;
        // a drop darkens at its rim and returns a glint of the sky at its middle
        const glint = vec3(uniforms.ambient).mul(cover.sub(rim).max(0).mul(0.18));
        const seen = refracted.mul(float(1).sub(rim.mul(0.45))).add(glint);
        color.assign(mix(color, seen, cover.mul(0.94)));
      });
    });
    return color;
  })();
}
