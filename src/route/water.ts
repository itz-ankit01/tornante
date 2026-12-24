/**
 * The lake: a still sheet of water at the lake level, rippled by a light evening wind.
 *
 * A physical material with water's index of refraction and almost no roughness, so the sky and
 * (through the render lane's screen-space reflections) the far shore show in it; the ripples
 * are two layers of one wave-normal texture drifting against each other, with a third, broad
 * one that moves the highlights about. Ripples blur into roughness with distance, which is
 * what draws the sun's reflection out into a path. Toward the shore the water clears: its
 * colour goes from the deep tone to the bed's, read from a depth map of the lake.
 */
import {
  BufferAttribute, BufferGeometry, DataTexture, LinearFilter, LinearMipmapLinearFilter, Mesh, MeshPhysicalNodeMaterial, NoColorSpace, RedFormat, RepeatWrapping,
  ClampToEdgeWrapping, RGBAFormat, UnsignedByteType, Color, Vector2,
} from 'three/webgpu';
import { cameraPosition, float, length, mix, normalMap, positionWorld, smoothstep, texture, time, uniform, vec2, vec3 } from 'three/tsl';
import { markOpenWater, openWaterReflectance } from '../render';
import type { Rect } from './terrain-grid';
import { hash01 } from './noise';

export interface WaterOptions {
  level: number;
  /** sRGB hex: the colour of deep water */
  color: string;
  /** 0 murky … 1 clear: how far down the bed shows */
  clarity: number;
  /** metres: scales the ripples */
  waveHeight: number;
  /** the rectangle the sheet covers */
  rect: Rect;
  /** water depth at a point, metres (0 or less on land) */
  depthAt(x: number, z: number): number;
  seed: number;
}

export interface Water {
  mesh: Mesh;
  /** wind strength 0..1 and the bearing it blows toward, radians about +Y */
  setWind(strength: number, directionRad: number): void;
  dispose(): void;
}

/**
 * A tileable wave-normal map: many small sine waves of whole wave numbers (so it repeats without
 * a seam), mostly travelling one way with a spread, steeper at short wavelengths. RG = normal XY
 * packed to 0..1, B = height.
 */
export function waveNormalData(size: number, seed: number): Uint8Array {
  const waves: { kx: number; ky: number; amp: number; phase: number }[] = [];
  for (let i = 0; i < 44; i++) {
    const r = hash01(i, 1, 0, seed), a = (hash01(i, 2, 0, seed) - 0.5) * 2.4 + (hash01(i, 5, 0, seed) < 0.25 ? Math.PI * 0.6 : 0);
    const k = 2 + Math.floor(r * r * 30);
    const kx = Math.round(Math.cos(a) * k), ky = Math.round(Math.sin(a) * k);
    if (kx === 0 && ky === 0) continue;
    const kk = Math.hypot(kx, ky);
    waves.push({ kx, ky, amp: (0.5 + hash01(i, 3, 0, seed)) / Math.pow(kk, 1.35), phase: hash01(i, 4, 0, seed) * Math.PI * 2 });
  }
  const data = new Uint8Array(size * size * 4);
  const TAU = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      let h = 0, dx = 0, dy = 0;
      for (const w of waves) {
        const p = TAU * (w.kx * u + w.ky * v) + w.phase;
        // sharpened crests: sin with a little of its own square
        const s = Math.sin(p), c = Math.cos(p);
        h += w.amp * (s + 0.3 * s * s);
        const d = w.amp * (c + 0.6 * s * c);
        dx += d * w.kx;
        dy += d * w.ky;
      }
      const scale = 0.42;
      const nx = -dx * scale, ny = -dy * scale;
      const l = Math.hypot(nx, ny, 1);
      const o = (y * size + x) * 4;
      data[o] = Math.round((nx / l) * 127.5 + 127.5);
      data[o + 1] = Math.round((ny / l) * 127.5 + 127.5);
      data[o + 2] = Math.max(0, Math.min(255, Math.round(h * 40 + 127.5)));
      data[o + 3] = 255;
    }
  }
  return data;
}

/** Water depth over the rectangle as bytes: 0 = dry land … 255 = `maxDepth` metres or more. */
export function depthMapData(rect: Rect, nx: number, nz: number, maxDepth: number, depthAt: (x: number, z: number) => number): Uint8Array {
  const data = new Uint8Array(nx * nz);
  for (let k = 0; k < nz; k++) {
    const z = rect.minZ + ((rect.maxZ - rect.minZ) * (k + 0.5)) / nz;
    for (let i = 0; i < nx; i++) {
      const x = rect.minX + ((rect.maxX - rect.minX) * (i + 0.5)) / nx;
      data[k * nx + i] = Math.round(Math.min(1, Math.max(0, depthAt(x, z) / maxDepth)) * 255);
    }
  }
  return data;
}

const MAX_DEPTH = 9;

export function createWater(opts: WaterOptions): Water {
  const { rect } = opts;
  // ---- textures
  const waveSize = 256;
  const waves = new DataTexture(waveNormalData(waveSize, opts.seed), waveSize, waveSize, RGBAFormat, UnsignedByteType);
  waves.name = 'route/water-waves';
  waves.wrapS = waves.wrapT = RepeatWrapping;
  waves.colorSpace = NoColorSpace;
  waves.generateMipmaps = true;
  waves.minFilter = LinearMipmapLinearFilter;
  waves.magFilter = LinearFilter;
  waves.anisotropy = 8;
  waves.needsUpdate = true;
  // (3 m texels: fine enough that the shallows and the line of foam follow the shore)
  const dnx = Math.min(640, Math.max(64, Math.round((rect.maxX - rect.minX) / 3))), dnz = Math.min(640, Math.max(64, Math.round((rect.maxZ - rect.minZ) / 3)));
  const depth = new DataTexture(depthMapData(rect, dnx, dnz, MAX_DEPTH, opts.depthAt), dnx, dnz, RedFormat, UnsignedByteType);
  depth.name = 'route/water-depth';
  depth.wrapS = depth.wrapT = ClampToEdgeWrapping;
  depth.colorSpace = NoColorSpace;
  depth.minFilter = LinearFilter;
  depth.magFilter = LinearFilter;
  depth.generateMipmaps = false;
  depth.needsUpdate = true;

  // ---- material
  const mat = new MeshPhysicalNodeMaterial({ roughness: 0.05, metalness: 0 });
  mat.name = 'route/water';
  mat.ior = 1.333;
  const wind = uniform(new Vector2(0.22, 0.12)); // metres per second the fine ripples drift
  const amount = uniform(Math.max(0.2, Math.min(3, opts.waveHeight / 0.06)));
  const world = positionWorld.xz;
  const dist = length(positionWorld.sub(cameraPosition));
  const t = time;
  // a broad, slow layer moves the ripples about: patches of the lake lie calmer than others,
  // and the two fine layers never line up into a pattern
  const w3 = texture(waves, world.div(97).add(wind.mul(t).mul(0.3).div(97)).add(0.71));
  const warp = w3.xy.sub(0.5).mul(0.9);
  const w1 = texture(waves, world.div(7.3).add(warp).add(wind.mul(t).div(7.3)));
  const turned = vec2(world.x.mul(0.8253).sub(world.y.mul(0.5646)), world.x.mul(0.5646).add(world.y.mul(0.8253)));
  const w2 = texture(waves, turned.div(18.7).sub(warp.mul(0.6)).add(wind.mul(t).mul(-0.6).div(18.7)).add(0.37));
  // ripples fade with distance (they turn into roughness); only the swell is left far out
  const fine = float(1).sub(smoothstep(25, 240, dist));
  const mid = float(1).sub(smoothstep(140, 1000, dist));
  const gust = mix(float(0.35), float(1.3), smoothstep(0.35, 0.65, w3.z));
  // (far out the sheet is a mirror: a tilt that is nothing close by throws a grazing reflection
  // from the hills to the sky, and the far water would be blotched with it)
  const broad = float(1).sub(smoothstep(160, 900, dist)).mul(0.25).add(0.03);
  const nxy = w1.xy.sub(0.5).mul(fine.mul(0.6)).add(w2.xy.sub(0.5).mul(mid.mul(0.6).add(0.04))).mul(gust).add(w3.xy.sub(0.5).mul(broad)).mul(amount);
  mat.normalNode = normalMap(vec3(nxy.mul(0.2).add(0.5), 1), float(1));
  const roughBase = mix(float(0.05), float(0.2), smoothstep(40, 900, dist)).add(gust.mul(0.02));

  // seen at a low angle, the faces of the ripples that are not hidden behind others lean toward the
  // eye: a rippled lake gives back about half of what a flat sheet would (a mirror's full share turned
  // the far water whiter than the sky over it)
  mat.specularIntensityNode = openWaterReflectance(dist);
  markOpenWater(mat);

  const deep = new Color(opts.color);
  const d = texture(depth, world.sub(vec2(rect.minX, rect.minZ)).div(vec2(rect.maxX - rect.minX, rect.maxZ - rect.minZ))).r.mul(MAX_DEPTH);
  // how far down the bed shows: half a metre when murky, a few metres when clear
  const sight = 0.6 + 3.4 * Math.max(0, Math.min(1, opts.clarity));
  const murk = float(1).sub(d.div(sight).negate().exp());
  // the bed: pale pebbles in the shallows, dark silt further out
  const bed = mix(vec3(0.2, 0.19, 0.14), vec3(0.105, 0.115, 0.085), smoothstep(0.2, 1.6, d));
  const body = mix(bed, vec3(deep.r, deep.g, deep.b), murk);
  // a thin, broken line of foam where the water laps at the shore, drifting with the ripples
  const lap = texture(waves, world.div(2.3).add(wind.mul(t).mul(1.6).div(2.3))).z;
  const foam = smoothstep(0.32, 0.05, d).mul(smoothstep(0.42, 0.62, lap.add(w3.z.mul(0.35)))).mul(0.75);
  mat.colorNode = mix(body, vec3(0.62, 0.64, 0.62), foam);
  mat.roughnessNode = mix(roughBase, float(0.55), foam);

  // ---- the sheet: a coarse grid (flat, so big triangles are fine)
  const cols = 24, rows = 24;
  const pos = new Float32Array((cols + 1) * (rows + 1) * 3), nor = new Float32Array((cols + 1) * (rows + 1) * 3), uvs = new Float32Array((cols + 1) * (rows + 1) * 2);
  for (let k = 0; k <= rows; k++) {
    for (let i = 0; i <= cols; i++) {
      const o = k * (cols + 1) + i;
      pos[o * 3] = rect.minX + ((rect.maxX - rect.minX) * i) / cols;
      pos[o * 3 + 1] = opts.level;
      pos[o * 3 + 2] = rect.minZ + ((rect.maxZ - rect.minZ) * k) / rows;
      nor[o * 3 + 1] = 1;
      uvs[o * 2] = pos[o * 3]!;
      uvs[o * 2 + 1] = pos[o * 3 + 2]!;
    }
  }
  const idx: number[] = [];
  for (let k = 0; k < rows; k++) {
    for (let i = 0; i < cols; i++) {
      const a = k * (cols + 1) + i, b = a + 1, c = a + cols + 1, e = c + 1;
      idx.push(a, c, b, b, c, e);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new BufferAttribute(nor, 3));
  geometry.setAttribute('uv', new BufferAttribute(uvs, 2));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  const mesh = new Mesh(geometry, mat);
  mesh.name = 'route/water';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  return {
    mesh,
    setWind(strength: number, directionRad: number): void {
      const s = 0.08 + 0.5 * Math.max(0, Math.min(1, strength));
      // direction of travel: 0 = +Z, as the sun's azimuth
      wind.value.set(Math.sin(directionRad) * s, Math.cos(directionRad) * s);
    },
    dispose(): void {
      geometry.dispose();
      mat.dispose();
      waves.dispose();
      depth.dispose();
    },
  };
}
