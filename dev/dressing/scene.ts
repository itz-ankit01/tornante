/**
 * Roadside-kit dev page scenery: a stand-in world for judging the kit against the reference
 * photos — the synthetic road's asphalt, a hillside terrain built from the same relief the
 * dressing plan reads, a sky and a sun with shadows (trees are in trees.ts). None of this ships in
 * the game; the world lane owns the real road, terrain and forest.
 */
import {
  BufferAttribute, BufferGeometry, Color, DataTexture, DirectionalLight, EquirectangularReflectionMapping, FloatType, FogExp2, HemisphereLight,
  LinearFilter, LinearMipmapLinearFilter, Mesh, MeshStandardNodeMaterial, NoColorSpace, RepeatWrapping, RGBAFormat,
  SRGBColorSpace, Texture, Vector3, type Scene,
} from 'three/webgpu';
import { abs, attribute, float, fwidth, max, mix, normalMap, normalWorldGeometry, positionWorld, smoothstep, texture, uv, vec2, vec3 } from 'three/tsl';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import type { RoadPath } from '../../src/app/types';
import { fbm2 } from '../../src/dressing/math';
import { grungeTexture } from '../../src/dressing/materials/grunge';
import type { GroundSampler, HillsideRelief, PuddleMask } from '../../src/dressing';
import { TUNNEL, type DressingTextures } from '../../src/dressing/kit';

export interface Borrowed {
  asphaltDiff: Texture | null;
  asphaltNr: Texture | null;
  grassDiff: Texture | null;
  litterDiff: Texture | null;
}

async function loadTexture(url: string, srgb: boolean): Promise<Texture | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const bitmap = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const t = new Texture(bitmap);
    t.flipY = false;
    t.wrapS = t.wrapT = RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = LinearMipmapLinearFilter;
    t.magFilter = LinearFilter;
    t.anisotropy = 8;
    t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
    t.needsUpdate = true;
    return t;
  } catch {
    return null;
  }
}

/** Textures of the world lane, read through its manifest; any that are missing fall back to flat colours. */
export async function loadBorrowed(): Promise<Borrowed> {
  let urls: Record<string, string> = {};
  try {
    const m = (await (await fetch('/assets/manifest.json')).json()) as { textures: Record<string, { small: { url: string } }> };
    urls = Object.fromEntries(Object.entries(m.textures).map(([k, v]) => [k, `/assets/${v.small.url}`]));
  } catch {
    urls = {};
  }
  const get = (id: string, srgb: boolean): Promise<Texture | null> => (urls[id] ? loadTexture(urls[id], srgb) : Promise.resolve(null));
  const [asphaltDiff, asphaltNr, grassDiff, litterDiff] = await Promise.all([get('clean_asphalt/diff', true), get('clean_asphalt/nr', false), get('leafy_grass/diff', true), get('leaves_forest_ground/diff', true)]);
  return { asphaltDiff, asphaltNr, grassDiff, litterDiff };
}

// ---------------------------------------------------------------- road

export interface RoadOptions {
  /** the kit's standing-water mask: the asphalt goes dark and glossy where it is set */
  puddles?: PuddleMask;
  /** how shut in the road is at a distance (the kit's `enclosureAt`): the sky's light is taken off it there */
  enclosure?: (distance: number) => number;
  crownDrop?: number;
}

/**
 * The asphalt ribbon: crowned like the world's road, with edge lines and a double centre line.
 * It stands in for the game's road material in the two things the kit hands over to it: the
 * puddle mask and the tunnels' enclosure.
 */
export function buildRoad(road: RoadPath, tex: Borrowed, opts: RoadOptions = {}): Mesh {
  const crownDrop = opts.crownDrop ?? 0.065;
  const step = 1;
  const n = Math.round(road.length / step);
  const offsets = [-1, -0.92, -0.6, -0.3, -0.04, 0, 0.04, 0.3, 0.6, 0.92, 1];
  const cols = offsets.length;
  const pos = new Float32Array((n + 1) * cols * 3), nor = new Float32Array((n + 1) * cols * 3), uvs = new Float32Array((n + 1) * cols * 2);
  const enc = new Float32Array((n + 1) * cols);
  for (let i = 0; i <= n; i++) {
    const s = road.sample((i / n) * road.length);
    const rh = Math.hypot(s.right.x, s.right.z) || 1;
    const shut = opts.enclosure ? opts.enclosure(s.distance) : 0;
    for (let c = 0; c < cols; c++) {
      const lat = offsets[c]! * s.halfWidth;
      const o = (i * cols + c) * 3;
      pos[o] = s.position.x + (s.right.x / rh) * lat;
      pos[o + 1] = s.position.y + s.right.y * lat - crownDrop * offsets[c]! ** 2;
      pos[o + 2] = s.position.z + (s.right.z / rh) * lat;
      nor[o] = s.up.x; nor[o + 1] = s.up.y; nor[o + 2] = s.up.z;
      uvs[(i * cols + c) * 2] = lat;
      uvs[(i * cols + c) * 2 + 1] = s.distance;
      enc[i * cols + c] = shut;
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = i * cols + c, b = a + 1, d = a + cols, e = d + 1;
      idx.push(a, b, d, b, e, d);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setAttribute('normal', new BufferAttribute(nor, 3));
  g.setAttribute('uv', new BufferAttribute(uvs, 2));
  g.setAttribute('aEnclosure', new BufferAttribute(enc, 1));
  g.setIndex(idx);

  const mat = new MeshStandardNodeMaterial({ roughness: 0.82, metalness: 0 });
  const lat = uv().x, along = uv().y;
  const hw = road.sample(0).halfWidth;
  const a = vec2(lat, along).div(2.6);
  // worn asphalt: big tonal patches, lighter polished wheel tracks, a darker strip between them
  const gr = texture(grungeTexture(), vec2(lat, along).mul(0.043)), gr2 = texture(grungeTexture(), vec2(lat.mul(0.9), along.mul(0.21)).add(0.3));
  const track = float(1).sub(smoothstep(0.12, 0.5, abs(abs(abs(lat).sub(hw * 0.5)).sub(0.78))));
  const tone = mix(float(0.8), float(1.16), gr.r).mul(mix(float(0.92), float(1.08), gr2.a)).mul(track.mul(0.1).add(1));
  let color = (tex.asphaltDiff ? texture(tex.asphaltDiff, a).rgb.mul(0.6) : vec3(0.075, 0.075, 0.078)).mul(tone);
  const aa = fwidth(lat).mul(0.8).add(0.003);
  const band = (centre: number, half: number) => float(1).sub(smoothstep(float(half).sub(aa), float(half).add(aa), abs(lat.sub(centre))));
  const wear = smoothstep(0.35, 0.75, texture(tex.asphaltDiff ?? whitePixel(), vec2(lat.mul(0.9), along.mul(0.17))).g.mul(2.2));
  const yellow = max(band(0.115, 0.055), band(-0.115, 0.055)).mul(mix(float(0.55), float(1), wear));
  const white = max(band(hw - 0.2, 0.06), band(-(hw - 0.2), 0.06)).mul(mix(float(0.5), float(0.95), wear));
  color = mix(color, vec3(0.8, 0.52, 0.06), yellow);
  color = mix(color, vec3(0.74, 0.74, 0.7), white);
  // standing water from the kit's mask: a damp halo, then a film that mirrors the sky
  // (the water finds the asphalt's own low texels first, which gives the puddle a ragged shore)
  const pool = opts.puddles ? texture(opts.puddles.texture, vec2(lat.add(hw).div(hw * 2), along.sub(opts.puddles.from).div(opts.puddles.length))).r : float(0);
  const grain = texture(grungeTexture(), vec2(lat, along).mul(1.9)).r.mul(0.55).add(texture(grungeTexture(), vec2(lat, along).mul(0.37)).a.mul(0.45));
  const depth = pool.add(grain.sub(0.5).mul(0.42).mul(smoothstep(0.02, 0.2, pool)));
  const dampness = smoothstep(0.0, 0.35, depth), water = smoothstep(0.34, 0.5, depth);
  color = color.mul(mix(float(1), float(0.5), dampness)).mul(mix(float(1), float(0.4), water));
  mat.colorNode = color;
  let rough = float(0.82).sub(max(yellow, white).mul(0.2)).sub(track.mul(0.12));
  if (tex.asphaltNr) {
    const nr = texture(tex.asphaltNr, a);
    mat.normalNode = normalMap(vec3(nr.xy, 1), mix(float(0.8), float(0.02), water));
    rough = mix(float(0.68), float(0.95), nr.z).sub(max(yellow, white).mul(0.2)).sub(track.mul(0.12));
  }
  mat.roughnessNode = mix(mix(rough, float(0.45), dampness), float(0.09), water);
  // in a tunnel the sky's light does not reach the road
  mat.aoNode = float(1).sub(attribute<'float'>('aEnclosure', 'float').mul(0.94));
  const mesh = new Mesh(g, mat);
  mesh.name = 'dev/road';
  mesh.receiveShadow = true;
  return mesh;
}

let white: DataTexture | null = null;
function whitePixel(): DataTexture {
  if (!white) {
    white = new DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1, RGBAFormat);
    white.needsUpdate = true;
  }
  return white;
}

// ---------------------------------------------------------------- terrain

export interface DevTerrainOptions {
  seed: number;
  /** valleys run on across country under the viaducts */
  valleys: readonly { from: number; to: number; depth: number }[];
  /** ridges the tunnels pass under */
  ridges: readonly { from: number; to: number; cover: number }[];
}

export interface DevTerrain {
  /** world ground height: the hillside relief near the road, rolling mountains further out */
  ground: GroundSampler;
  /** the same in road coordinates */
  elevation(distance: number, lateral: number): number;
}

/**
 * The dev world's ground: the kit's hillside relief within ~35 m of the road, blending by ~95 m
 * into smooth mountains, with each viaduct's valley carried on across country and each tunnel's
 * ridge standing over it.
 */
export function createDevTerrain(road: RoadPath, relief: HillsideRelief, opts: DevTerrainOptions): DevTerrain {
  let meanY = 0, n = 0;
  for (let d = 0; d <= road.length; d += 20) { meanY += road.sample(d).position.y; n++; }
  meanY /= n;
  // a valley or a ridge is a band across the country, square to the road where it crosses it:
  // defined in world space so it runs on unbroken however far from the road
  const band = (from: number, to: number) => {
    const s = road.sample((from + to) / 2);
    const th = Math.hypot(s.tangent.x, s.tangent.z) || 1, rh = Math.hypot(s.right.x, s.right.z) || 1;
    return { x: s.position.x, y: s.position.y, z: s.position.z, tx: s.tangent.x / th, tz: s.tangent.z / th, rx: s.right.x / rh, rz: s.right.z / rh, half: (to - from) / 2 };
  };
  const valleys = opts.valleys.map((v) => ({ ...band(v.from, v.to), depth: v.depth }));
  const ridges = opts.ridges.map((r) => ({ ...band(r.from, r.to), cover: r.cover }));
  const at = (d: number, lateral: number, x: number, z: number): number => {
    const a = Math.abs(lateral);
    const near = relief.elevation(d, Math.sign(lateral) * Math.min(a, 150));
    const w = smoothstep01((a - 35) / 60);
    if (w <= 0) return near;
    const mountains = (fbm2(x / 330, z / 330, opts.seed + 3, 4) - 0.46) * 130 + (fbm2(x / 85, z / 85, opts.seed + 9, 3) - 0.5) * 12;
    let far = meanY + mountains;
    for (const v of valleys) {
      const u = (x - v.x) * v.tx + (z - v.z) * v.tz, across = (x - v.x) * v.rx + (z - v.z) * v.rz;
      // the floor falls gently to the left of the road; the sides climb out over 30 m
      const wv = smoothstep01((v.half - Math.abs(u)) / 30) * (1 - smoothstep01((Math.abs(across) - 380) / 160));
      if (wv > 0) far += (v.y - v.depth * 0.92 + across * 0.035 + (fbm2(x / 37, z / 37, opts.seed + 5, 3) - 0.5) * 3 - far) * wv;
    }
    for (const r of ridges) {
      const u = (x - r.x) * r.tx + (z - r.z) * r.tz, across = (x - r.x) * r.rx + (z - r.z) * r.rz;
      const wr = smoothstep01((r.half + 22 - Math.abs(u)) / 14) * (1 - smoothstep01((Math.abs(across) - 150) / 140));
      if (wr > 0) far = Math.max(far, far + (r.y + r.cover * 0.9 + Math.abs(across) * 0.05 - far) * wr);
    }
    return near + (far - near) * w;
  };
  return {
    elevation(distance: number, lateral: number): number {
      const s = road.sample(distance);
      const rh = Math.hypot(s.right.x, s.right.z) || 1;
      return at(distance, lateral, s.position.x + (s.right.x / rh) * lateral, s.position.z + (s.right.z / rh) * lateral);
    },
    ground(x: number, z: number): number {
      const c = road.closest({ x, y: 0, z });
      return at(c.distance, c.lateral, x, z);
    },
  };
}

export interface GroundOptions {
  /** tunnels: the terrain is opened at their portals */
  tunnels: readonly { from: number; to: number }[];
}

function groundMaterial(tex: Borrowed, kit: DressingTextures): MeshStandardNodeMaterial {
  const scree = kit.scree;
  if (!scree) throw new Error('dev ground: the scree textures were not loaded');
  const mat = new MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 });
  const w = positionWorld.xz;
  const near = attribute<'float'>('aRoad', 'float');
  const slope = float(1).sub(normalWorldGeometry.y);
  const g1 = texture(grungeTexture(), w.mul(0.0131)), g2 = texture(grungeTexture(), w.mul(0.057).add(0.37));
  // autumn hill grass: green going to straw, two scales so it does not tile
  const grassA = tex.grassDiff ? texture(tex.grassDiff, w.div(3.1)).rgb : vec3(0.16, 0.2, 0.07);
  const grassB = tex.grassDiff ? texture(tex.grassDiff, w.div(11.7).add(0.31)).rgb : vec3(0.18, 0.2, 0.08);
  let grass = mix(grassA, grassB, 0.45).mul(mix(vec3(0.62, 0.86, 0.42), vec3(1.02, 0.98, 0.5), smoothstep(0.42, 0.78, g1.r)));
  grass = grass.mul(mix(float(0.7), float(1.1), g2.r));
  const litter = tex.litterDiff ? texture(tex.litterDiff, w.div(3.3)).rgb.mul(vec3(0.95, 0.84, 0.68)) : vec3(0.2, 0.14, 0.08);
  const soil = texture(scree.diff, w.div(scree.tile)).rgb.mul(vec3(0.74, 0.68, 0.6));
  // leaves gather along the verge; bare earth and stone show where it is steep or scuffed
  let color = mix(grass, litter, smoothstep(0.5, 0.78, g2.g.mul(0.5).add(near.mul(0.55))).mul(0.8));
  const bare = smoothstep(0.24, 0.46, slope.add(g2.a.sub(0.5).mul(0.16))).add(smoothstep(0.74, 0.9, g1.a.mul(0.6).add(g2.r.mul(0.4))).mul(0.6)).clamp(0, 1);
  color = mix(color, soil, bare);
  mat.colorNode = color;
  const nr = texture(scree.nor, w.div(scree.tile));
  mat.normalNode = normalMap(vec3(nr.xy, 1), bare.mul(0.9).add(0.2));
  mat.roughnessNode = mix(float(0.88), float(0.97), bare);
  return mat;
}

/**
 * Terrain meshes: a fine ribbon that follows the road (so the bench, ditch and cut are crisp)
 * over a coarse grid for everything further out.
 */
export function buildGround(road: RoadPath, terrain: DevTerrain, tex: Borrowed, kit: DressingTextures, opts: GroundOptions): Mesh[] {
  const mat = groundMaterial(tex, kit);
  const hw = road.sample(0).halfWidth;
  const inTunnel = (d: number): boolean => opts.tunnels.some((t) => d > t.from && d < t.to);
  const boreHalf = hw + TUNNEL.walkway + TUNNEL.ring + 1.2;
  const boreTop = TUNNEL.wallHeight + TUNNEL.rise + TUNNEL.ring + 0.8;

  // ---- ribbon
  const half = [0, 0.5, 1].map((t) => t * hw).concat([0.35, 0.8, 1.2, 1.55, 1.9, 2.4, 2.9, 3.2, 3.5, 3.9, 4.5, 5.4, 6.6, 8.2, 10.5, 13.5, 17.5, 23, 30, 39].map((v) => hw + v));
  const lats = [...half.slice(1).map((v) => -v).reverse(), ...half];
  const cols = lats.length;
  // stations every 2 m, plus a pair either side of each portal so the terrain can be opened there
  const stations: number[] = [];
  for (let d = 0; d <= road.length + 1e-6; d += 2) stations.push(Math.min(d, road.length));
  for (const t of opts.tunnels) stations.push(t.from - 0.01, t.from + 0.01, t.to - 0.01, t.to + 0.01);
  stations.sort((a, b) => a - b);
  const rows = stations.length;
  const pos = new Float32Array(rows * cols * 3), nearRoad = new Float32Array(rows * cols);
  for (let i = 0; i < rows; i++) {
    const d = stations[i]!;
    const s = road.sample(d);
    const rh = Math.hypot(s.right.x, s.right.z) || 1;
    // on the inside of a bend the ribbon must not cross the centre of curvature
    const limit = Math.abs(s.curvature) > 1e-4 ? 0.8 / Math.abs(s.curvature) : Infinity;
    for (let c = 0; c < cols; c++) {
      let lat = lats[c]!;
      const inside = (s.curvature > 0 && lat < 0) || (s.curvature < 0 && lat > 0);
      if (inside && Math.abs(lat) > limit) lat = Math.sign(lat) * limit;
      let y = terrain.elevation(d, lat);
      // over a tunnel the ground stands clear of the bore
      if (inTunnel(d) && Math.abs(lat) < boreHalf) y = Math.max(y, s.position.y + boreTop);
      const o = (i * cols + c) * 3;
      pos[o] = s.position.x + (s.right.x / rh) * lat;
      pos[o + 1] = y;
      pos[o + 2] = s.position.z + (s.right.z / rh) * lat;
      nearRoad[i * cols + c] = 1 - Math.min(1, Math.max(0, (Math.abs(lat) - hw) / 6));
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < rows - 1; i++) {
    const d0 = stations[i]!, d1 = stations[i + 1]!;
    // the curtain across a portal: left open for the headwall
    const portal = opts.tunnels.some((t) => (d0 <= t.from && d1 > t.from) || (d0 < t.to && d1 >= t.to));
    for (let c = 0; c < cols - 1; c++) {
      // (the headwall is wider than the bore: it covers the step in the hillside either side too)
      if (portal && Math.abs((lats[c]! + lats[c + 1]!) / 2) < boreHalf + 3.4) continue;
      const a = i * cols + c, b = a + 1, e = a + cols, f = e + 1;
      idx.push(a, b, e, b, f, e);
    }
  }
  const xzUv = (p: Float32Array): BufferAttribute => {
    const uvs = new Float32Array((p.length / 3) * 2);
    for (let i = 0; i < p.length / 3; i++) { uvs[i * 2] = p[i * 3]! / 2; uvs[i * 2 + 1] = p[i * 3 + 2]! / 2; }
    return new BufferAttribute(uvs, 2);
  };
  const ribbon = new BufferGeometry();
  ribbon.setAttribute('position', new BufferAttribute(pos, 3));
  ribbon.setAttribute('uv', xzUv(pos));
  ribbon.setAttribute('aRoad', new BufferAttribute(nearRoad, 1));
  ribbon.setIndex(idx);
  ribbon.computeVertexNormals();
  const ribbonMesh = new Mesh(ribbon, mat);
  ribbonMesh.name = 'dev/ground-ribbon';
  ribbonMesh.receiveShadow = true;
  ribbonMesh.castShadow = true;

  // ---- far grid
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let d = 0; d <= road.length; d += 10) {
    const p = road.sample(d).position;
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
  }
  const margin = 520, cell = 8;
  minX -= margin; maxX += margin; minZ -= margin; maxZ += margin;
  const nx = Math.ceil((maxX - minX) / cell) + 1, nz = Math.ceil((maxZ - minZ) / cell) + 1;
  const gp = new Float32Array(nx * nz * 3), gn = new Float32Array(nx * nz), gl = new Float32Array(nx * nz), gd = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      const x = minX + i * cell, z = minZ + k * cell;
      const c = road.closest({ x, y: 0, z });
      const o = (k * nx + i) * 3;
      const a = Math.abs(c.lateral);
      let y = terrain.ground(x, z);
      if (inTunnel(c.distance) && a < boreHalf) y = Math.max(y, road.sample(c.distance).position.y + boreTop);
      // tucked under the ribbon where the two overlap
      const sink = 0.6 * (1 - smoothstep01((a - (hw + 30)) / 8));
      gp[o] = x; gp[o + 1] = y - sink; gp[o + 2] = z;
      gl[k * nx + i] = a;
      gd[k * nx + i] = c.distance;
    }
  }
  const gi: number[] = [];
  for (let k = 0; k < nz - 1; k++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = k * nx + i, b = a + 1, e = a + nx, f = e + 1;
      // cells wholly under the ribbon are not needed
      if (Math.max(gl[a]!, gl[b]!, gl[e]!, gl[f]!) < hw + 26) continue;
      // nor the cells that would curtain a portal
      const nearPortal = (q: number): boolean => gl[q]! < boreHalf + 4 && opts.tunnels.some((t) => Math.abs(gd[q]! - t.from) < 9 || Math.abs(gd[q]! - t.to) < 9);
      if (nearPortal(a) || nearPortal(b) || nearPortal(e) || nearPortal(f)) continue;
      gi.push(a, e, b, b, e, f);
    }
  }
  const grid = new BufferGeometry();
  grid.setAttribute('position', new BufferAttribute(gp, 3));
  grid.setAttribute('uv', xzUv(gp));
  grid.setAttribute('aRoad', new BufferAttribute(gn, 1));
  grid.setIndex(gi);
  grid.computeVertexNormals();
  const gridMesh = new Mesh(grid, mat);
  gridMesh.name = 'dev/ground-grid';
  gridMesh.receiveShadow = true;
  gridMesh.castShadow = true;
  return [ribbonMesh, gridMesh];
}

const smoothstep01 = (t: number): number => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
};

// ---------------------------------------------------------------- sky, sun, light

export interface Lighting {
  sun: DirectionalLight;
  sunDirection: Vector3;
  /** centre the shadow map on a point */
  focus(p: Vector3, extent: number): void;
}

/** A procedural sky as image-based light: blue above, bright haze at the horizon, warm toward the sun, dim earth below. */
function skyEnvironment(sunDir: Vector3): DataTexture {
  const w = 128, h = 64;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    // row 0 = straight down (v = 0), top row = zenith, as an equirect with flipY = false expects
    const el = ((y + 0.5) / h - 0.5) * Math.PI;
    for (let x = 0; x < w; x++) {
      const az = ((x + 0.5) / w) * Math.PI * 2 - Math.PI;
      const dir = new Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az));
      const up = Math.max(0, dir.y);
      const toSun = Math.max(0, dir.dot(sunDir));
      let r: number, g: number, b: number;
      if (dir.y >= 0) {
        const horizon = Math.pow(1 - up, 3);
        r = 0.22 + 0.72 * horizon; g = 0.36 + 0.62 * horizon; b = 0.72 + 0.3 * horizon;
        const glow = Math.pow(toSun, 6) * 0.9 + Math.pow(toSun, 40) * 2.5;
        r += glow * 1.0; g += glow * 0.86; b += glow * 0.62;
      } else {
        // below the horizon: haze, then sunlit ground (it bounces light up under arches and overhangs)
        const t = Math.min(1, -dir.y * 3);
        r = (0.95 * (1 - t) + 0.34 * t) * 0.6; g = (0.97 * (1 - t) + 0.31 * t) * 0.6; b = (1.0 * (1 - t) + 0.2 * t) * 0.6;
      }
      const o = (y * w + x) * 4;
      data[o] = r * 1.15; data[o + 1] = g * 1.15; data[o + 2] = b * 1.15; data[o + 3] = 1;
    }
  }
  const tex = new DataTexture(data, w, h, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = 'srgb-linear';
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function buildLighting(scene: Scene, azimuthDeg: number, elevationDeg: number, shadowSize: number): Lighting {
  const phi = ((90 - elevationDeg) * Math.PI) / 180, theta = (azimuthDeg * Math.PI) / 180;
  const sunDirection = new Vector3().setFromSphericalCoords(1, phi, theta);

  const sky = new SkyMesh();
  sky.scale.setScalar(6000);
  sky.turbidity.value = 4.5;
  sky.rayleigh.value = 1.6;
  sky.mieCoefficient.value = 0.006;
  sky.mieDirectionalG.value = 0.82;
  sky.sunPosition.value.copy(sunDirection);
  const s = sky as unknown as { cloudCoverage?: { value: number }; cloudDensity?: { value: number }; cloudElevation?: { value: number } };
  if (s.cloudCoverage) s.cloudCoverage.value = 0.42;
  if (s.cloudDensity) s.cloudDensity.value = 0.5;
  if (s.cloudElevation) s.cloudElevation.value = 0.55;
  sky.name = 'dev/sky';
  scene.add(sky);
  scene.fog = new FogExp2(new Color('#bcc9d4'), 0.00085);
  scene.environment = skyEnvironment(sunDirection);
  scene.environmentIntensity = 0.5;

  // direct sun about five times the sky's light on the ground, as on a clear afternoon
  const sun = new DirectionalLight(new Color('#ffeed6'), 8.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(shadowSize, shadowSize);
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.03;
  sun.shadow.radius = 2.2;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 900;
  scene.add(sun, sun.target);
  // a little bounce from the ground into the shadows
  const hemi = new HemisphereLight(new Color('#b9cbe0'), new Color('#6a5a40'), 0.12);
  scene.add(hemi);

  return {
    sun, sunDirection,
    focus(p: Vector3, extent: number): void {
      const c = sun.shadow.camera;
      c.left = -extent; c.right = extent; c.top = extent; c.bottom = -extent;
      c.updateProjectionMatrix();
      sun.position.copy(p).addScaledVector(sunDirection, 420);
      sun.target.position.copy(p);
      sun.target.updateMatrixWorld();
      sun.updateMatrixWorld();
    },
  };
}
