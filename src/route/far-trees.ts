/**
 * The woods too far off for the planted trees: one upright card per tree, turned to the camera
 * about its trunk, with the outline of a fir or of a round crown cut out of it in the shader.
 *
 * The flora library draws real trees (and their impostors) only where the route planted them
 * and only out to its impostor distance; past that a wooded slope was a smooth painted hill.
 * These cards stand wherever the cover says wood: beyond the planted strip always, inside it
 * once the camera is further off than the library's impostors reach, and on the slopes outside
 * the cover map up to the tree line. Two triangles a tree, no shadows, one draw per chunk in
 * view.
 *
 * `layoutFarTrees` is pure (typed arrays out); `createFarTrees` draws a layout.
 */
import { DataTexture, Float32BufferAttribute, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, MeshStandardNodeMaterial, SRGBColorSpace, Sphere, Vector2, Vector3, Vector4, type NodeBuilder, type Texture } from 'three/webgpu';
import { Fn, abs, atan, attribute, cameraPosition, dFdx, dFdy, dot, float, floor, fract, length, log2, max, mix, normalize, positionGeometry, positionPrevious, sin, smoothstep, step, texture, textureSize, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import { noise01, type F } from '../world/materials/tsl-utils';
import type { CoverMap } from './cover';
import { fbm, hash01, smoothstep as smooth } from './noise';
import type { GridLevel } from './terrain-grid';

/** floats per tree in each of the two streams: A = (x, y, z, height), B = (half width, kind, tint, planted) */
const STRIDE = 4;

export interface FarTreeLayoutInput {
  /** the fine grid the cover map lies over: the ground the inner trees stand on */
  inner: GridLevel;
  /** the middle grid: the country outside the cover map that still gets trees */
  outer: GridLevel;
  cover: CoverMap;
  /** water level, metres */
  level: number;
  /** woods stop at this height above the water, metres */
  treeLine: number;
  seed: number;
  /** lattice spacing inside the cover map and outside it, metres */
  cellIn: number;
  cellOut: number;
  /** chunk size, metres (default 900) */
  chunk?: number;
}

export interface FarTreeChunk {
  readonly a: Float32Array;
  readonly b: Float32Array;
  readonly count: number;
  /** bounding sphere of the cards */
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
}

export interface FarTreeLayout {
  readonly chunks: readonly FarTreeChunk[];
  readonly trees: number;
  /** of which inside the cover map */
  readonly inside: number;
}

export function layoutFarTrees(input: FarTreeLayoutInput): FarTreeLayout {
  const { inner, outer, cover, level, treeLine, seed } = input;
  const size = input.chunk ?? 900;
  const lists = new Map<string, { a: number[]; b: number[] }>();
  const push = (x: number, y: number, z: number, height: number, halfWidth: number, kind: number, tint: number, planted: number): void => {
    const key = `${Math.floor((x - outer.minX) / size)}_${Math.floor((z - outer.minZ) / size)}`;
    let list = lists.get(key);
    if (!list) lists.set(key, (list = { a: [], b: [] }));
    list.a.push(x, y, z, height);
    list.b.push(halfWidth, kind, tint, planted);
  };
  let inside = 0, trees = 0;

  // ---- inside the cover map: by the cover, as the planted trees are
  const ri = cover.rect;
  const cov = { broadleaf: 0, conifer: 0, bare: 0, planted: 0 };
  {
    const c = input.cellIn;
    const nx = Math.ceil((ri.maxX - ri.minX) / c), nz = Math.ceil((ri.maxZ - ri.minZ) / c);
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const x = ri.minX + (i + hash01(i, k, 31, seed)) * c, z = ri.minZ + (k + hash01(i, k, 32, seed)) * c;
        if (x >= ri.maxX || z >= ri.maxZ) continue;
        cover.sample(x, z, cov);
        const wood = cov.broadleaf + cov.conifer;
        // open meadow far from the road: groves and rows of trees with grass between, not a bare slope
        // (never where real trees stand, nor on cleared ground: the villages, the shore)
        const grove = wood < 0.35 && cov.planted < 0.02 && cov.bare < 0.1 ? 0.62 * smooth(0.5, 0.62, fbm(x / 74, z / 74, seed + 133, 3) * 0.5 + 0.5) + 0.035 : 0;
        const share = Math.max(wood < 0.1 ? 0 : wood, grove);
        if (hash01(i, k, 33, seed) >= share) continue;
        const y = inner.interp(x, z);
        if (y - level < 0.8) continue;
        const broad = hash01(i, k, 34, seed) < (wood < 0.1 ? 0.7 : cov.broadleaf / wood);
        const r = hash01(i, k, 35, seed);
        const height = broad ? 11 + 8 * r : 15 + 3 * r + 9 * r * r;
        // where the route planted real trees the card shows only from beyond their reach
        const planted = hash01(i, k, 37, seed) < cov.planted ? 1 : 0;
        push(x, y - 0.4, z, height, broad ? height * 0.38 : height * 0.18, broad ? 1 : 0, hash01(i, k, 36, seed), planted);
        inside++;
        trees++;
      }
    }
  }

  // ---- outside it: conifers up to the tree line, thinner where it is steep, smaller as they climb
  {
    const c = input.cellOut;
    const ro = outer.rect;
    const edge = outer.cell * 2;
    const n = new Float32Array(3);
    const nx = Math.ceil((ro.maxX - ro.minX) / c), nz = Math.ceil((ro.maxZ - ro.minZ) / c);
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const x = ro.minX + (i + hash01(i, k, 41, seed)) * c, z = ro.minZ + (k + hash01(i, k, 42, seed)) * c;
        if (x >= ri.minX && x <= ri.maxX && z >= ri.minZ && z <= ri.maxZ) continue;
        if (x < ro.minX + edge || x > ro.maxX - edge || z < ro.minZ + edge || z > ro.maxZ - edge) continue;
        const y = outer.interp(x, z);
        const h = y - level;
        if (h < 1.5) continue;
        const stand = fbm(x / 210, z / 210, seed + 77, 3) * 0.5 + 0.5;
        const below = smooth(treeLine - 20, treeLine - 190, h + (stand - 0.5) * 200);
        if (below <= 0) continue;
        const gi = Math.min(outer.nx - 1, Math.max(0, Math.round((x - outer.minX) / outer.cell))), gk = Math.min(outer.nz - 1, Math.max(0, Math.round((z - outer.minZ) / outer.cell)));
        outer.normal(gi, gk, n, 0);
        const slope = 1 - n[1]!;
        const keep = below * smooth(0.6, 0.36, slope) * smooth(0.12, 0.3, stand);
        if (hash01(i, k, 43, seed) > keep) continue;
        const r = hash01(i, k, 45, seed);
        const height = (17 + 11 * r) * (0.55 + 0.45 * smooth(treeLine - 20, treeLine - 260, h));
        push(x, y - 0.5, z, height, height * 0.19, 0, hash01(i, k, 46, seed), 0);
        trees++;
      }
    }
  }

  const chunks: FarTreeChunk[] = [];
  for (const list of lists.values()) {
    const count = list.a.length / STRIDE;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let t = 0; t < count; t++) {
      const x = list.a[t * 4]!, y = list.a[t * 4 + 1]!, z = list.a[t * 4 + 2]!, top = y + list.a[t * 4 + 3]!;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (top > maxY) maxY = top;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    chunks.push({
      a: Float32Array.from(list.a), b: Float32Array.from(list.b), count,
      cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, cz: (minZ + maxZ) / 2,
      radius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2 + 12,
    });
  }
  return { chunks, trees, inside };
}

export interface FarTrees {
  readonly group: Group;
  readonly trees: number;
  /** triangles when every chunk is in view */
  readonly triangles: number;
  /** cards over planted woods appear between these distances from the camera, metres */
  setFade(start: number, end: number): void;
  /**
   * Draws the cards from real trees' impostor views (the flora library's atlases) instead of the
   * outlines cut in the shader: a fixed baked view per tree, as seen from a distance.
   */
  setAtlases(atlases: { conifer: FarTreeAtlas | null; broadleaf: FarTreeAtlas | null }): void;
  dispose(): void;
}

/** A tree's baked impostor views (the flora library's FloraAtlas, structurally). */
export interface FarTreeAtlas {
  readonly color: Texture;
  readonly cols: number;
  readonly rows: number;
  readonly views: number;
  readonly tileWorld: readonly [number, number];
  readonly card: readonly [number, number];
  readonly centerY: number;
  readonly height: number;
}

export function createFarTrees(layout: FarTreeLayout, opts: { surroundings?: 'autumn' | 'green' } = {}): FarTrees {
  const autumn = opts.surroundings === 'autumn';
  const fade = uniform(new Vector2(640, 900));
  const mat = new MeshStandardNodeMaterial({ roughness: 1, metalness: 0 });
  mat.name = 'route/far-trees';

  const a = attribute<'vec4'>('treeA', 'vec4');
  const b = attribute<'vec4'>('treeB', 'vec4');
  const isBroadleaf = step(0.5, b.y);

  // ---- the atlases (round 4): a 1-pixel stand-in until the flora library's have loaded
  const placeholder = new DataTexture(new Uint8Array([40, 70, 40, 255]), 1, 1);
  placeholder.colorSpace = SRGBColorSpace;
  placeholder.needsUpdate = true;
  const useAtlas = uniform(0);
  const atlasC = texture(placeholder), atlasB = texture(placeholder);
  /** per kind: cols, rows, views, unused; and card / tile (x, y), card height / tree height, card aspect */
  const gridC = uniform(new Vector4(1, 1, 1, 0)), gridB = uniform(new Vector4(1, 1, 1, 0));
  const cardC = uniform(new Vector4(1, 1, 1, 0.3)), cardB = uniform(new Vector4(1, 1, 1, 1));
  const card = mix(cardC, cardB, isBroadleaf);

  // ---- the card: upright, turned about its trunk to face the camera
  const toCamera = cameraPosition.sub(a.xyz);
  const facing = normalize(vec2(toCamera.x, toCamera.z).add(vec2(1e-4, 0)));
  const right = vec3(facing.y, 0, facing.x.negate());
  const shown = mix(float(1), smoothstep(fade.x, fade.y, length(toCamera)), b.w);
  // with an atlas the card takes the baked subject's own proportions
  const height = mix(a.w, a.w.mul(card.z), useAtlas);
  const halfWidth = mix(b.x, height.mul(card.w).mul(0.5), useAtlas);
  const placed = a.xyz
    .add(right.mul(positionGeometry.x.mul(halfWidth).mul(shown)))
    .add(vec3(0, positionGeometry.y.mul(height).mul(shown), 0));
  mat.positionNode = Fn((builder: NodeBuilder) => {
    const p = placed.toVar();
    // the cards do not move: without this the velocity pass would take the bare quad as last frame's position
    if ((builder as unknown as { needsPreviousData?: () => boolean }).needsPreviousData?.() === true) positionPrevious.assign(p);
    return p;
  })();

  // ---- the outline: x across the card (-1..1), y up it (0..1)
  const p = uv();
  const x = p.x.mul(2).sub(1) as F, y = p.y as F;
  const rnd = b.z as F;
  // a fir: boughs in tiers, each widest at its foot, tapering to the leader; a stub of trunk below
  const t = y.sub(0.06).div(0.94).clamp(0, 1);
  const tier = fract(float(1).sub(t).mul(mix(float(5), float(8.5), rnd)).add(rnd.mul(3.7)));
  const firWidth = float(1).sub(t).pow(0.85).mul(tier.mul(0.4).add(0.6));
  const fir = max(step(abs(x), firWidth).mul(step(0.06, y)), step(abs(x), float(0.07)));
  // a broadleaf: a lumpy crown on a bare trunk
  const cx = x.div(0.97), cy = y.sub(0.63).div(0.37);
  const around = atan(cy, cx);
  const lumps = sin(around.mul(5).add(rnd.mul(6.283))).mul(0.13).add(sin(around.mul(11).add(rnd.mul(17))).mul(0.07)).add(0.8);
  const crown = step(length(vec2(cx, cy)), lumps);
  const broadleaf = max(crown, step(abs(x), float(0.05)).mul(step(y, float(0.45))));
  const drawn = mix(fir, broadleaf, isBroadleaf);
  // ...or a baked view of a real tree: one view per tree, fixed (at this distance it does not turn)
  const tileUv = (grid: typeof gridC, k: typeof cardC): ReturnType<typeof vec2> => {
    const view = floor(fract(rnd.mul(7.13)).mul(grid.z));
    const col = view.sub(floor(view.div(grid.x)).mul(grid.x)), row = floor(view.div(grid.x));
    const inX = x.mul(0.5).mul(k.x).add(0.5), inY = y.sub(0.5).mul(k.y).add(0.5);
    // (images load bottom-up: v = 1 is the atlas's top row)
    return vec2(col.add(inX).div(grid.x), float(1).sub(row.add(float(1).sub(inY)).div(grid.y)));
  };
  const uvC = tileUv(gridC, cardC), uvB = tileUv(gridB, cardB);
  const sampleC = atlasC.sample(uvC), sampleB = atlasB.sample(uvB);
  const baked = mix(sampleC, sampleB, isBroadleaf);
  // alpha raised with the mip level, so a far crown keeps its coverage instead of thinning to nothing
  const px = mix(uvC, uvB, isBroadleaf).mul(vec2(textureSize(atlasC, float(0)) as unknown as F));
  const lod = max(log2(max(dot(dFdx(px), dFdx(px)), dot(dFdy(px), dFdy(px)))).mul(0.5), 0.0);
  const inside = mix(drawn, baked.a.mul(lod.mul(0.35).add(1)), useAtlas);

  // ---- colour: as dark as the woods painted under them, clumped, lighter toward the top
  const clump = noise01(vec2(x.mul(b.x).add(a.x), y.mul(a.w).add(a.z)).div(1.9));
  // (round 4: lighter than before, which read as black cut-outs from the air, and each tree a little
  // different in hue, so a slope is a canopy of many trees, not one stamp repeated)
  const hue = fract(rnd.mul(13.7));
  // (autumn: the dark, even fir slopes of the evening look)
  const tone = autumn
    ? mix(vec3(0.013, 0.031, 0.019), vec3(0.032, 0.06, 0.021), isBroadleaf)
      .mul(mix(float(0.7), float(1.25), rnd))
      .mul(mix(float(0.5), float(1.2), y))
      .mul(mix(float(0.55), float(1.35), clump))
    : mix(vec3(0.02, 0.042, 0.026), vec3(0.045, 0.078, 0.026), isBroadleaf)
    .mul(mix(vec3(0.9, 1.05, 1.05), vec3(1.12, 1.0, 0.82), hue))
    .mul(mix(float(0.72), float(1.3), rnd))
    .mul(mix(float(0.5), float(1.25), y))
    .mul(mix(float(0.55), float(1.35), clump));
  const bakedTone = baked.rgb.mul(0.82).mul(mix(vec3(0.92, 1.04, 1.04), vec3(1.1, 1.0, 0.86), hue)).mul(mix(float(0.8), float(1.15), rnd));
  mat.colorNode = vec4(mix(tone, bakedTone, useAtlas), inside);
  mat.alphaTest = 0.5;
  mat.aoNode = mix(float(0.45), float(1), y);
  mat.roughnessNode = float(1);
  // a round crown, not a flat board: the low sun catches the side turned to it (view space)
  mat.normalNode = normalize(vec3(x.mul(0.85), y.sub(0.5).mul(0.4), 0.55));

  const group = new Group();
  group.name = 'route/far-trees';
  const corners = new Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3);
  const uvs = new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2);
  const normals = new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3);
  const geometries: InstancedBufferGeometry[] = [];
  for (const chunk of layout.chunks) {
    if (chunk.count === 0) continue;
    const g = new InstancedBufferGeometry();
    g.setAttribute('position', corners);
    g.setAttribute('normal', normals);
    g.setAttribute('uv', uvs);
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('treeA', new InstancedBufferAttribute(chunk.a, 4));
    g.setAttribute('treeB', new InstancedBufferAttribute(chunk.b, 4));
    g.instanceCount = chunk.count;
    g.boundingSphere = new Sphere(new Vector3(chunk.cx, chunk.cy, chunk.cz), chunk.radius);
    geometries.push(g);
    const mesh = new Mesh(g, mat);
    mesh.name = 'route/far-trees/chunk';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
  }

  return {
    group,
    trees: layout.trees,
    triangles: layout.trees * 2,
    setFade(start: number, end: number): void {
      fade.value.set(start, Math.max(start + 1, end));
    },
    setAtlases(atlases: { conifer: FarTreeAtlas | null; broadleaf: FarTreeAtlas | null }): void {
      const set = (atlas: FarTreeAtlas, node: typeof atlasC, grid: typeof gridC, k: typeof cardC): void => {
        node.value = atlas.color;
        grid.value.set(atlas.cols, atlas.rows, atlas.views, 0);
        k.value.set(atlas.card[0] / atlas.tileWorld[0], atlas.card[1] / atlas.tileWorld[1], atlas.card[1] / atlas.height, atlas.card[0] / atlas.card[1]);
      };
      const { conifer, broadleaf } = atlases;
      if (!conifer || !broadleaf) return;
      set(conifer, atlasC, gridC, cardC);
      set(broadleaf, atlasB, gridB, cardB);
      useAtlas.value = 1;
    },
    dispose(): void {
      for (const g of geometries) g.dispose();
      mat.dispose();
      placeholder.dispose();
    },
  };
}
