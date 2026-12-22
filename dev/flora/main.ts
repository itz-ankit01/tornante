/**
 * Flora viewer (development only): every species at each level beside a 1.8 m figure, species
 * sheets by kind, and a test meadow and a test wood at road-section densities under a dusk sky.
 *
 *   npx vite --port 5186 --strictPort          then open /dev/flora/index.html
 *
 *   ?view=sheet&kind=tree            species of one kind in a row (default view)
 *   ?view=species&id=fir-a           one species: near | middle | impostor side by side
 *   ?view=meadow | ?view=wood        test scenes; ?tier=low|medium|high|ultra
 *   ?renderer=webgl2                 the WebGL2 fallback
 *   ?cam=x,y,z&look=x,y,z&fov=40     camera override;  ?sun=azimuthDeg,elevationDeg;  ?wind=0.35
 *   ?shot=1                          capture mode (no navigation; window.__flora.ready when drawn)
 *   ?bench=60                        burst timing of the view (ms per frame, GPU drained) in window.__flora.stats.bench
 *   ?selftest=1                      exercises addChunk / removeChunk / setDetailScale; result in stats.selftest
 *   ?kinds=tree,shrub                wood view: place only these kinds (cost by kind)
 *
 * The species view draws its levels as separate viewports with different level ranges in one
 * frame. three r188's WebGL2 backend applies only the last of several uniform updates within a
 * frame, so on ?renderer=webgl2 only the last viewport is right: use the sheet views there.
 *
 * The scene is deliberately plain three.js (sky image as dome and light, one sun with cascaded
 * shadows, range fog) so what is judged here is the flora, lit the way the game lights it.
 */
import * as THREE from 'three/webgpu';
import { color, fog, rangeFogFactor, texture as tslTexture, positionWorld, vec2 } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import type { QualityTierName } from '../../src/app/types';
import { createAssetLoader } from '../../src/world';
import { createFlora, FLORA_STRIDE, FLORA_TIERS, type Flora, type FloraBatch, type FloraKind, type FloraSpecies } from '../../src/flora';

type DebugFlora = Flora & { debugForceLevel(level: 0 | 1 | 2 | null): void; debugBreakdown(): { id: string; kind: string; near: number; mid: number; impostor: number; triangles: number }[] };

const q = new URLSearchParams(location.search);
const num = (name: string, fallback: number): number => (q.has(name) ? Number(q.get(name)) : fallback);
const vec = (name: string): THREE.Vector3 | null => {
  const v = q.get(name)?.split(',').map(Number);
  return v && v.length === 3 && v.every(Number.isFinite) ? new THREE.Vector3(v[0], v[1], v[2]) : null;
};
const view = q.get('view') ?? 'sheet';
const tier = (q.get('tier') ?? 'high') as QualityTierName;
const shot = q.has('shot');
if (shot) document.body.classList.add('shot');

const hud = document.getElementById('hud') as HTMLDivElement;
const labels = document.getElementById('labels') as HTMLDivElement;
const state = { ready: false, errors: [] as string[], stats: {} as Record<string, unknown> };
(window as unknown as { __flora: typeof state }).__flora = state;
window.addEventListener('error', (e) => state.errors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => state.errors.push(String((e.reason as Error)?.message ?? e.reason)));

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------- scene

const canvas = document.getElementById('c') as HTMLCanvasElement;
const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, forceWebGL: q.get('renderer') === 'webgl2' });
await renderer.init();
renderer.setPixelRatio(num('dpr', window.devicePixelRatio));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = num('exposure', 1.15);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
const backend = (renderer.backend as unknown as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(num('fov', 40), window.innerWidth / window.innerHeight, 0.2, 4000);

/** Direction to the brightest part of the sky image (equirect, row 0 = zenith), above the horizon. */
function brightest(data: ArrayLike<number>, w: number, h: number, channels: number): { azimuth: number; elevation: number } {
  let best = -1, bx = 0, by = 0;
  const step = Math.max(1, Math.floor(w / 512));
  for (let y = 0; y < h / 2; y += step) {
    for (let x = 0; x < w; x += step) {
      const o = (y * w + x) * channels;
      const l = 0.2126 * data[o]! + 0.7152 * data[o + 1]! + 0.0722 * data[o + 2]!;
      if (l > best) { best = l; bx = x; by = y; }
    }
  }
  return { azimuth: (bx / w) * Math.PI * 2 - Math.PI, elevation: Math.PI / 2 - (by / h) * Math.PI };
}

let sunAz = THREE.MathUtils.degToRad(-60), sunEl = THREE.MathUtils.degToRad(9);
try {
  const hdr = await new HDRLoader().loadAsync(q.get('sky') ?? '/assets/hdri/the_sky_is_on_fire_1k.hdr');
  hdr.mapping = THREE.EquirectangularReflectionMapping;
  scene.background = hdr;
  scene.backgroundIntensity = num('skyGain', 0.55);
  scene.environmentIntensity = num('envGain', 0.32);
  const img = hdr.image as { data: Uint16Array | Float32Array; width: number; height: number };
  const channels = img.data.length / (img.width * img.height);
  // light comes from the sky only: below the horizon the environment is dark ground, not sky
  const data = img.data.slice() as Uint16Array | Float32Array;
  const half = data instanceof Uint16Array;
  const groundRgb = [0.035, 0.04, 0.028];
  for (let y = Math.floor(img.height * 0.5); y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * channels;
      for (let c = 0; c < 3; c++) data[o + c] = half ? THREE.DataUtils.toHalfFloat(groundRgb[c]!) : groundRgb[c]!;
    }
  }
  const env = new THREE.DataTexture(data, img.width, img.height, hdr.format, hdr.type);
  env.mapping = THREE.EquirectangularReflectionMapping;
  env.colorSpace = hdr.colorSpace;
  env.minFilter = env.magFilter = THREE.LinearFilter;
  env.flipY = hdr.flipY;
  env.needsUpdate = true;
  scene.environment = env;
  const lum = (i: number): number => (half ? THREE.DataUtils.fromHalfFloat(img.data[i]!) : img.data[i]!);
  const floatData = { length: img.data.length } as unknown as number[];
  const b = brightest(new Proxy(floatData, { get: (_t, k) => (typeof k === 'string' && /^\d+$/.test(k) ? lum(Number(k)) : undefined) }) as ArrayLike<number>, img.width, img.height, channels);
  // equirect u = 0.5 looks down −Z in three.js; azimuth here is about +Y from +Z toward +X
  sunAz = b.azimuth + Math.PI;
  sunEl = Math.max(THREE.MathUtils.degToRad(6), b.elevation);
} catch (err) {
  console.warn('flora viewer: no sky image, using a plain dusk gradient', err);
  scene.background = new THREE.Color(0x40465c);
  scene.add(new THREE.HemisphereLight(0x8fa0c8, 0x2a2620, 1.6));
}
const sunParam = q.get('sun')?.split(',').map(Number);
if (sunParam && sunParam.length === 2) { sunAz = THREE.MathUtils.degToRad(sunParam[0]!); sunEl = THREE.MathUtils.degToRad(sunParam[1]!); }
const sunDir = new THREE.Vector3(Math.sin(sunAz) * Math.cos(sunEl), Math.sin(sunEl), Math.cos(sunAz) * Math.cos(sunEl));

const sun = new THREE.DirectionalLight(new THREE.Color(1.0, 0.66, 0.42), num('sunGain', 3.6));
sun.castShadow = !q.has('noshadow');
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0002;
sun.shadow.normalBias = 0.04;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 600;
const csm = new CSMShadowNode(sun, { cascades: 3, maxFar: tier === 'medium' ? 110 : 170, mode: 'practical', lightMargin: 120 });
csm.fade = true;
if (!q.has('noshadow')) sun.shadow.shadowNode = csm;
sun.position.copy(sunDir).multiplyScalar(140);
scene.add(sun, sun.target);

scene.fogNode = fog(color(q.get('fog') ? Number(q.get('fog')) : 0x4a4a5c), rangeFogFactor(num('fogNear', 120), num('fogFar', 2600)));

// ground: scanned forest floor tiled in world space
const groundMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 });
groundMat.color.set(0x2f3323);
try {
  const g = await new THREE.TextureLoader().loadAsync(q.get('ground') ?? '/assets/textures/leafy_grass/leafy_grass_diff_1k.webp');
  g.wrapS = g.wrapT = THREE.RepeatWrapping;
  g.colorSpace = THREE.SRGBColorSpace;
  g.anisotropy = 8;
  const uvw = vec2(positionWorld.x, positionWorld.z);
  groundMat.colorNode = tslTexture(g, uvw.mul(0.31)).rgb.mul(tslTexture(g, uvw.mul(0.043).add(0.37)).g.mul(1.6).add(0.35)).mul(0.62);
} catch { /* plain colour */ }
const ground = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), groundMat);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

/** A 1.8 m figure for scale. */
function figure(x: number, z: number): THREE.Group {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardNodeMaterial({ color: 0xc8c2b4, roughness: 0.8 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 1.1, 4, 12), mat);
  body.position.y = 0.75;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 16, 12), mat);
  head.position.y = 1.68;
  g.add(body, head);
  g.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
  g.position.set(x, 0, z);
  scene.add(g);
  return g;
}

function addLabel(html: string, at: THREE.Vector3 | { fx: number; fy: number }): void {
  const el = document.createElement('div');
  el.innerHTML = html;
  labels.appendChild(el);
  (el as unknown as { at: typeof at }).at = at;
}
function placeLabels(): void {
  const w = window.innerWidth, h = window.innerHeight;
  for (const el of Array.from(labels.children) as HTMLDivElement[]) {
    const at = (el as unknown as { at: THREE.Vector3 | { fx: number; fy: number } }).at;
    if ('fx' in at) { el.style.left = `${at.fx * w}px`; el.style.top = `${at.fy * h}px`; continue; }
    const p = at.clone().project(camera);
    el.style.display = p.z < 1 ? '' : 'none';
    el.style.left = `${(p.x * 0.5 + 0.5) * w}px`;
    el.style.top = `${(-p.y * 0.5 + 0.5) * h + 4}px`;
  }
}

// ---------------------------------------------------------------------------------- flora

// measurement aid: ?midShadows=1|0, ?coverShadows=1|0 override the tier
for (const key of ['midShadows', 'coverShadows'] as const) if (q.has(key)) (FLORA_TIERS[tier] as { -readonly [K in typeof key]: boolean })[key] = q.get(key) === '1';
const only = view === 'species' && q.get('id') ? [q.get('id')!] : undefined;
const t0 = performance.now();
// ?loader=shared goes through the game's AssetLoader and manifest (small textures first, then streaming), as the game does
const sharedLoader = q.get('loader') === 'shared' ? createAssetLoader('/assets/manifest.json') : undefined;
const flora = (await createFlora({ scene, tier, species: only, assets: sharedLoader, preferLarge: !sharedLoader && q.get('tex') !== 'small', wetness: num('wet', 0.5) })) as DebugFlora;
if (sharedLoader && q.has('stream')) sharedLoader.startStreaming();
const loadMs = performance.now() - t0;
flora.setWind(num('wind', 0.35), THREE.MathUtils.degToRad(num('windDir', 40)));
const species = new Map(flora.species.map((s) => [s.id, s]));

class Batches {
  private readonly lists = new Map<string, number[]>();
  add(id: string, x: number, z: number, yaw: number, scale: number, y = 0): void {
    if (!species.has(id)) return;
    let l = this.lists.get(id);
    if (!l) this.lists.set(id, (l = []));
    l.push(x, y, z, yaw, scale);
  }
  build(): FloraBatch[] {
    return [...this.lists].map(([id, l]) => ({ species: id, transforms: Float32Array.from(l) }));
  }
  get count(): number {
    let n = 0;
    for (const l of this.lists.values()) n += l.length / FLORA_STRIDE;
    return n;
  }
}

const byTag = (tag: string, kind?: FloraKind): FloraSpecies[] => flora.species.filter((s) => s.tags.includes(tag) && (!kind || s.kind === kind));
const pick = <T>(list: readonly T[], r: () => number): T | undefined => list[Math.floor(r() * list.length)];

let frameViewports: { level: 0 | 1 | 2 | null }[] = [{ level: null }];
// inspection views look with the light: the sun sits behind the camera, `side` radians to one side
const side = THREE.MathUtils.degToRad(num('side', 38));
const viewDir = new THREE.Vector3(-Math.sin(sunAz + side), 0, -Math.cos(sunAz + side)); // horizontal, away from the sun
const rowDir = new THREE.Vector3(-viewDir.z, 0, viewDir.x);
let cam = new THREE.Vector3(0, 6, 30), look = new THREE.Vector3(0, 3, 0);
const ALL_KINDS: FloraKind[] = ['tree', 'sapling', 'shrub', 'plant', 'grass', 'rock', 'cliff', 'log'];

if (view === 'species') {
  const s = flora.species[0];
  if (!s) throw new Error(`unknown species ${q.get('id')}`);
  const b = new Batches();
  b.add(s.id, 0, 0, (s.kind === 'cliff' ? Math.atan2(-viewDir.x, -viewDir.z) : 0) + THREE.MathUtils.degToRad(num('yaw', 0)), 1);
  flora.addChunk('one', b.build());
  figure(rowDir.x * (s.radius + 0.9), rowDir.z * (s.radius + 0.9));
  // ground cover: mesh | cards (grass is cards only); trees and shrubs: near | middle | impostor
  const levels: (0 | 1 | 2)[] = s.kind === 'grass' ? [1] : s.kind === 'plant' ? [0, 1] : s.kind === 'tree' || s.kind === 'sapling' || (s.kind === 'shrub' && !s.tags.includes('hanging')) ? [0, 1, 2] : [0, 1];
  frameViewports = levels.map((level) => ({ level }));
  const aspect = window.innerWidth / levels.length / window.innerHeight;
  const half = Math.max(s.height * 0.56, (s.radius + 1.4) / aspect);
  const dist = half / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  // look from the side the sun lights, a little above eye height
  look = new THREE.Vector3(0, s.height * 0.5, 0).addScaledVector(rowDir, 0.4);
  cam = look.clone().addScaledVector(viewDir, -dist).add(new THREE.Vector3(0, dist * 0.08, 0));
  const names = s.kind === 'plant' || s.kind === 'grass' ? ['mesh', 'cards', ''] : ['near', 'middle', 'impostor'];
  levels.forEach((level, i) => addLabel(`<b>${s.id}</b> · ${names[level]} · ${s.kind} · ${s.height.toFixed(1)} m`, { fx: (i + 0.5) / levels.length, fy: 0.02 }));
} else if (view === 'sheet') {
  const kinds = (q.get('kind')?.split(',') ?? ALL_KINDS) as FloraKind[];
  const tag = q.get('tag');
  const not = q.get('not');
  const list = flora.species.filter((s) => kinds.includes(s.kind) && (!tag || s.tags.includes(tag)) && (!not || !s.tags.includes(not)));
  const b = new Batches();
  let x = 0, maxH = 0;
  const gap = list.some((s) => s.kind === 'tree') ? 2.0 : list.some((s) => s.kind === 'cliff') ? 3 : 0.5;
  const at = (d: number, back: number): THREE.Vector3 => new THREE.Vector3().addScaledVector(rowDir, d).addScaledVector(viewDir, back);
  for (const s of list) {
    x += s.radius;
    const p = at(x, 0);
    // cliff pieces are one-sided: their face looks along +Z at yaw 0, here toward the camera
    b.add(s.id, p.x, p.z, s.kind === 'cliff' ? Math.atan2(-viewDir.x, -viewDir.z) + num('yaw', 0) : num('yaw', 0.6), 1);
    const f = at(x + s.radius * 0.7 + 0.4, -(s.radius * 0.9 + 0.5));
    figure(f.x, f.z);
    addLabel(`<b>${s.id}</b> ${s.height.toFixed(1)} m · ${s.triangles.toLocaleString()} tris`, at(x, -(s.radius + 0.3)));
    x += s.radius + gap;
    maxH = Math.max(maxH, s.height);
  }
  flora.addChunk('sheet', b.build());
  flora.debugForceLevel(q.get('level') === 'mid' ? 1 : q.get('level') === 'imp' ? 2 : 0);
  const half = Math.max(maxH * 0.62, x / 2 / (window.innerWidth / window.innerHeight)) * 1.06;
  const dist = half / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  look = at(x / 2, 0).add(new THREE.Vector3(0, maxH * 0.42, 0));
  cam = at(x / 2, -dist).add(new THREE.Vector3(0, maxH * 0.42 + dist * 0.1, 0));
} else if (view === 'meadow') {
  const r = mulberry(7);
  const b = new Batches();
  const grass = byTag('grass'), flowers = byTag('flower', 'plant'), ferns = byTag('fern'), weeds = [...byTag('undergrowth', 'plant'), ...byTag('low', 'plant')];
  const size = 70;
  for (let i = 0; i < size * size * num('grass', 1.6); i++) {
    const s = pick(grass, r);
    if (s) b.add(s.id, (r() - 0.5) * size, (r() - 0.5) * size, r() * 6.28, 0.8 + r() * 0.6);
  }
  // flowers grow in drifts
  for (let d = 0; d < 46; d++) {
    const cx = (r() - 0.5) * size, cz = (r() - 0.5) * size, s = pick(flowers, r), rad = 2 + r() * 5;
    for (let i = 0; s && i < 26 + r() * 40; i++) {
      const a = r() * 6.28, rr = Math.sqrt(r()) * rad;
      b.add(s.id, cx + Math.cos(a) * rr, cz + Math.sin(a) * rr, r() * 6.28, 0.8 + r() * 0.5);
    }
  }
  for (let i = 0; i < 260; i++) { const s = pick([...ferns, ...weeds], r); if (s) b.add(s.id, (r() - 0.5) * size, (r() - 0.5) * size, r() * 6.28, 0.8 + r() * 0.6); }
  for (let i = 0; i < 28; i++) { const s = pick(byTag('shrub', 'shrub'), r); if (s) b.add(s.id, (r() - 0.5) * size, (r() - 0.5) * size * 0.6 - 12, r() * 6.28, 0.8 + r() * 0.5); }
  for (let i = 0; i < 16; i++) { const s = pick(byTag('rock'), r); if (s) b.add(s.id, (r() - 0.5) * size, (r() - 0.5) * size, r() * 6.28, 0.5 + r() * 0.7); }
  const trees = flora.species.filter((s) => s.kind === 'tree');
  for (let i = 0; i < 70; i++) {
    const a = r() * 6.28, d = 34 + r() * 60, s = pick(trees, r);
    if (s) b.add(s.id, Math.cos(a) * d, Math.sin(a) * d - 20, r() * 6.28, 0.85 + r() * 0.4);
  }
  flora.addChunk('meadow', b.build());
  figure(2.2, -3);
  cam = new THREE.Vector3(0, 1.5, 9);
  look = new THREE.Vector3(0.5, 0.9, -6);
  camera.fov = num('fov', 55);
} else {
  // a wood with a road through it: densities a forest road section needs
  const r = mulberry(11);
  const road = new THREE.Mesh(new THREE.PlaneGeometry(7, 1200), new THREE.MeshStandardNodeMaterial({ color: 0x15161a, roughness: 0.35 }));
  road.rotation.x = -Math.PI / 2;
  road.position.y = 0.02;
  road.receiveShadow = true;
  scene.add(road);
  const half = 4.2;
  const trees = flora.species.filter((s) => s.kind === 'tree'), saplings = flora.species.filter((s) => s.kind === 'sapling');
  const shrubs = byTag('shrub', 'shrub'), grass = byTag('grass'), ferns = byTag('fern'), flowers = byTag('flower', 'plant');
  const ground = [...byTag('undergrowth', 'plant'), ...ferns, ...ferns];
  const rocks = flora.species.filter((s) => s.kind === 'rock'), logs = flora.species.filter((s) => s.kind === 'log');
  const CH = 40;
  const chunks = new Map<string, Batches>();
  const kindsOn = q.get('kinds')?.split(',') ?? null; // measurement aid: only these kinds
  const put = (id: string | undefined, x: number, z: number, yaw: number, scale: number): void => {
    if (!id || (kindsOn && !kindsOn.includes(species.get(id)?.kind ?? ''))) return;
    const key = `${Math.floor(x / CH)},${Math.floor(z / CH)}`;
    let c = chunks.get(key);
    if (!c) chunks.set(key, (c = new Batches()));
    c.add(id, x, z, yaw, scale);
  };
  const side = (): number => (r() < 0.5 ? -1 : 1);
  const W = num('width', 360), L = num('length', 640);
  // trees: 320 per hectare within 90 m of the road, thinning beyond
  for (let i = 0; i < (W * L / 10000) * num('trees', 320); i++) {
    const x = side() * (half + 2.2 + r() * (W / 2 - half)), z = (r() - 0.5) * L;
    if (Math.abs(x) > 90 && r() < 0.35) continue;
    put(pick(trees, r)?.id, x, z, r() * 6.28, 0.8 + r() * 0.5);
  }
  for (let i = 0; i < L * 1.6; i++) put(pick(saplings, r)?.id, side() * (half + 1.5 + r() * 70), (r() - 0.5) * L, r() * 6.28, 0.7 + r() * 0.7);
  for (let i = 0; i < L * 3; i++) put(pick(shrubs, r)?.id, side() * (half + 0.8 + r() * r() * 60), (r() - 0.5) * L, r() * 6.28, 0.7 + r() * 0.7);
  // verge and forest floor near the road
  for (let i = 0; i < L * 2 * 14; i++) put(pick(grass, r)?.id, side() * (half - 0.4 + r() * r() * 9), (r() - 0.5) * L, r() * 6.28, 0.8 + r() * 0.6);
  for (let i = 0; i < L * 2 * 9; i++) put(pick(ground, r)?.id, side() * (half + 0.5 + r() * 22), (r() - 0.5) * L, r() * 6.28, 0.8 + r() * 0.7);
  for (let d = 0; d < L * 0.27; d++) {
    const cx = side() * (half + 0.3 + r() * 6), cz = (r() - 0.5) * L, s = pick(flowers, r);
    for (let i = 0; s && i < 10 + r() * 16; i++) put(s.id, cx + (r() - 0.5) * 3.5, cz + (r() - 0.5) * 7, r() * 6.28, 0.8 + r() * 0.5);
  }
  for (let i = 0; i < L * 0.6; i++) put(pick(rocks, r)?.id, side() * (half + 1.2 + r() * 50), (r() - 0.5) * L, r() * 6.28, 0.4 + r() * 0.9);
  for (let i = 0; i < L * 0.18; i++) put(pick(logs, r)?.id, side() * (half + 2 + r() * 40), (r() - 0.5) * L, r() * 6.28, 0.8 + r() * 0.4);
  for (const [key, c] of chunks) flora.addChunk(key, c.build());
  figure(half + 0.9, -9);
  cam = new THREE.Vector3(1.6, 1.25, 24);
  look = new THREE.Vector3(0.4, 1.9, -30);
  camera.fov = num('fov', 58);
}

cam = vec('cam') ?? cam;
look = vec('look') ?? look;
camera.position.copy(cam);
camera.lookAt(look);
camera.updateProjectionMatrix();
const controls = new OrbitControls(camera, canvas);
controls.target.copy(look);
controls.update();

const nav = document.getElementById('nav') as HTMLDivElement;
nav.innerHTML = ['sheet&kind=tree', 'sheet&kind=sapling,shrub', 'sheet&kind=plant,grass', 'sheet&kind=rock,log', 'sheet&kind=cliff', 'meadow', 'wood'].map((v) => `<a href="?view=${v}&tier=${tier}">${v.replace('sheet&kind=', '')}</a>`).join('')
  + '<br>' + flora.species.map((s) => `<a href="?view=species&id=${s.id}&tier=${tier}">${s.id}</a>`).join(' ');

// ---------------------------------------------------------------------------------- loop

const clock = new THREE.Clock();
let frames = 0;
const info = renderer.info as unknown as { render: { drawCalls: number; triangles: number; calls: number }; autoReset: boolean; reset(): void };
const frozen = q.has('freeze');
function frame(): void {
  const dt = frozen ? 0 : clock.getDelta();
  controls.update();
  sun.target.position.copy(controls.target);
  sun.position.copy(controls.target).addScaledVector(sunDir, 140);
  const w = window.innerWidth, h = window.innerHeight;
  const aspect = w / frameViewports.length / h;
  if (Math.abs(aspect - camera.aspect) > 1e-6) {
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    if ((csm as unknown as { camera: unknown }).camera) csm.updateFrustums();
  }
  if (frameViewports.length === 1) {
    flora.update(dt, camera);
    renderer.render(scene, camera);
  } else {
    const n = frameViewports.length;
    renderer.autoClear = false;
    renderer.setScissorTest(true);
    const order = q.get('order') === 'rev' ? [...frameViewports.keys()].reverse() : [...frameViewports.keys()];
    order.forEach((slot, i) => {
      const v = frameViewports[slot]!;
      flora.debugForceLevel(v.level);
      flora.update(i === 0 ? dt : 0, camera);
      renderer.setViewport((slot * w) / n, 0, w / n, h);
      renderer.setScissor((slot * w) / n, 0, w / n, h);
      if (i === 0) renderer.clear();
      renderer.render(scene, camera);
    });
  }
  placeLabels();
  frames++;
  const s = flora.stats();
  const byKind: Record<string, number> = {};
  for (const b of flora.debugBreakdown()) byKind[b.kind] = (byKind[b.kind] ?? 0) + b.triangles;
  state.stats = { backend, tier, loadMs: Math.round(loadMs), flora: s, selftest: selfTestResult, bench: benchResult, byKind, top: flora.debugBreakdown().sort((a, b) => b.triangles - a.triangles).slice(0, 12), render: { drawCalls: info.render.drawCalls, triangles: info.render.triangles }, frames, camera: camera.position.toArray().map((x) => +x.toFixed(2)), sun: { azimuthDeg: +THREE.MathUtils.radToDeg(sunAz).toFixed(1), elevationDeg: +THREE.MathUtils.radToDeg(sunEl).toFixed(1) } };
  if (!shot || q.has('hud')) {
    hud.textContent = `${backend} · tier ${tier} (near ${FLORA_TIERS[tier].near} m, mid ${FLORA_TIERS[tier].mid} m)\n`
      + `flora: ${s.species} species, ${s.instances.toLocaleString()} placed · drawn near ${s.drawn.near} mid ${s.drawn.mid} impostor ${s.drawn.impostor}\n`
      + `flora main pass: ${s.triangles.toLocaleString()} triangles, ${s.drawCalls} draws · frame (all passes): ${info.render.triangles.toLocaleString()} triangles, ${info.render.drawCalls} draws`;
  }
  if (frames === num('settle', 24)) {
    if (q.has('selftest')) selfTest();
    if (q.has('bench')) void bench(num('bench', 60)).then(() => { state.ready = true; });
    else state.ready = true;
  }
}

/** Burst timing: `n` frames back to back, then wait for the GPU. Throughput, independent of vsync. */
async function bench(n: number): Promise<void> {
  const device = (renderer.backend as unknown as { device?: { queue: { onSubmittedWorkDone(): Promise<void> } } }).device;
  const gl = (renderer.backend as unknown as { gl?: WebGL2RenderingContext }).gl;
  const finish = async (): Promise<void> => {
    if (device) await device.queue.onSubmittedWorkDone();
    else if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  };
  await finish();
  const runs: number[] = [];
  for (let k = 0; k < 3; k++) {
    const t = performance.now();
    let cpu = 0;
    for (let i = 0; i < n; i++) {
      const c = performance.now();
      flora.update(1 / 60, camera);
      cpu += performance.now() - c;
      renderer.render(scene, camera);
    }
    await finish();
    runs.push((performance.now() - t) / n);
    benchResult = { frames: n, msPerFrame: runs.map((x) => +x.toFixed(2)), best: +Math.min(...runs).toFixed(2), floraUpdateMs: +(cpu / n).toFixed(3), pixels: [renderer.domElement.width, renderer.domElement.height] };
  }
}
let benchResult: Record<string, unknown> | null = null;

/** Exercises the handle the way a streaming world does; results land in window.__flora.stats.selftest. */
function selfTest(): void {
  const out: Record<string, unknown> = {};
  try {
    const before = flora.stats();
    const r = mulberry(3);
    const ids = flora.species.map((s) => s.id);
    const batch = (n: number): FloraBatch[] => ids.slice(0, 12).map((id) => ({ species: id, transforms: Float32Array.from({ length: n * FLORA_STRIDE }, (_, i) => (i % FLORA_STRIDE === 4 ? 1 : i % FLORA_STRIDE === 1 ? 0 : (r() - 0.5) * 60)) }));
    flora.addChunk('selftest', batch(40));
    flora.update(0, camera);
    out.added = flora.stats().instances - before.instances;
    flora.addChunk('selftest', batch(10)); // replacing a chunk keeps one copy
    flora.update(0, camera);
    out.replaced = flora.stats().instances - before.instances;
    flora.addChunk('unknown', [{ species: 'no-such-species', transforms: new Float32Array(FLORA_STRIDE) }]);
    flora.removeChunk('selftest');
    flora.removeChunk('unknown');
    flora.removeChunk('never-added');
    flora.update(0, camera);
    out.removed = flora.stats().instances === before.instances;
    flora.setDetailScale?.(0.5);
    flora.update(0, camera);
    out.halfDetailTriangles = flora.stats().triangles;
    flora.setDetailScale?.(1);
    flora.setWetness?.(1);
    flora.setWind(1, 2);
    flora.update(0.016, camera);
    out.fullDetailTriangles = flora.stats().triangles;
    out.ok = out.added === 480 && out.replaced === 120 && out.removed === true && (out.halfDetailTriangles as number) < (out.fullDetailTriangles as number);
  } catch (err) {
    out.error = String((err as Error)?.message ?? err);
    out.ok = false;
  }
  selfTestResult = out;
}
let selfTestResult: Record<string, unknown> | null = null;
window.addEventListener('resize', () => renderer.setSize(window.innerWidth, window.innerHeight, false));
void renderer.setAnimationLoop(frame);
