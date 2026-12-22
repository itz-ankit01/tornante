/**
 * Ground cover near the road, in 100 m road chunks shown by distance: instanced leaf-litter cards
 * (LeafSet007 leaves recoloured to orange-brown / copper, on the shoulders and blown onto the
 * asphalt edges), ferns, grass tufts, fallen branches, stumps and logs (Poly Haven, with their
 * alpha and AO maps wired by hand), plus chevron curve signs and white delineator posts.
 */
import {
  BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DoubleSide, Group, InstancedBufferAttribute,
  InstancedBufferGeometry, InstancedMesh, Matrix4, Mesh, MeshStandardNodeMaterial, Object3D, PlaneGeometry, Quaternion, Sphere,
  SRGBColorSpace, Vector3, type Material, type MeshStandardMaterial, type Texture,
} from 'three/webgpu';
import {
  attribute, cameraPosition, cos, distance, float, fract, interleavedGradientNoise, luminance, mix, positionGeometry, positionWorld,
  screenCoordinate, select, sin, smoothstep, texture, uniformArray, uv, vec2, vec3, int,
} from 'three/tsl';
import type { ChunkedScatter, ScatterItem, SignPlacement } from './groundcover-placement';
import { LEAFSET007_LEAVES } from './forest/leaf-spray';
import type { V3 } from './materials/tsl-utils';

export interface GroundCoverChunk {
  group: Group;
  center: Vector3;
  radius: number;
}

/** Distance-fade mask: discard with a screen-door pattern between `start` and `end`. */
function distanceFadeMask(start: number, end: number): ReturnType<typeof select> {
  const d = distance(positionWorld, cameraPosition);
  const fade = smoothstep(start, end, d);
  return interleavedGradientNoise(screenCoordinate.xy).greaterThanEqual(fade);
}

/** Litter palette (sRGB), copper-brown beech litter as in images.jpeg. */
const LITTER = ['#9c4a1e', '#b8652b', '#7d3a19', '#c98b3c', '#a5562a', '#6a3418', '#c9a24a'];

/**
 * Leaf cards: instanced bent quads, 4 floats position/scale + 4 floats orientation/leaf/tint per
 * instance; the card's leaf rectangle is looked up in the LeafSet atlas in the vertex stage.
 */
export function createLeafLitter(chunks: ChunkedScatter, color: Texture, opacity: Texture, fade: [number, number]): GroundCoverChunk[] {
  const base = leafCardGeometry();
  const mat = new MeshStandardNodeMaterial({ roughness: 0.75, metalness: 0, side: DoubleSide });
  mat.name = 'groundcover/leaf-litter';
  const a = attribute<'vec4'>('leafA', 'vec4');
  const b = attribute<'vec4'>('leafB', 'vec4');
  // geometry: x along the leaf (0 stem → 1 tip), z across (-1..1), y = curl lift
  const g = positionGeometry;
  const yaw = b.x, tiltX = b.y, tiltZ = b.z;
  const kind = b.w.floor();
  const tint = fract(b.w);
  const size = a.w;
  const local = vec3(g.x.sub(0.5).mul(size), g.y.mul(size), g.z.mul(size).mul(0.32));
  // tilt then yaw
  const cx = cos(tiltX), sx = sin(tiltX), cz = cos(tiltZ), sz = sin(tiltZ);
  const t1 = vec3(local.x, local.y.mul(cx).sub(local.z.mul(sx)), local.y.mul(sx).add(local.z.mul(cx)));
  const t2 = vec3(t1.x.mul(cz).sub(t1.y.mul(sz)), t1.x.mul(sz).add(t1.y.mul(cz)), t1.z);
  const cy = cos(yaw), sy = sin(yaw);
  const rotated = vec3(t2.x.mul(cy).add(t2.z.mul(sy)), t2.y, t2.x.mul(sy).negate().add(t2.z.mul(cy)));
  const world = a.xyz.add(rotated);
  // collapse cards beyond the fade distance (no raster cost)
  const far = distance(a.xyz, cameraPosition).greaterThan(fade[1]);
  mat.positionNode = select(far, a.xyz, world);
  // per-leaf atlas rectangle
  const rects = LEAFSET007_LEAVES;
  const stems = uniformArray(rects.map((r) => new Vector3(r.stem[0], 1 - r.stem[1], r.halfWidth)), 'vec3');
  const tips = uniformArray(rects.map((r) => new Vector3(r.tip[0], 1 - r.tip[1], 0)), 'vec3');
  const stem = stems.element(int(kind)) as unknown as V3, tip = tips.element(int(kind)) as unknown as V3;
  const axis = vec2(tip.x.sub(stem.x), tip.y.sub(stem.y));
  const perp = vec2(axis.y.negate(), axis.x);
  const leafUv = vec2(stem.x, stem.y).add(axis.mul(uv().x)).add(perp.mul(uv().y.mul(2).sub(1)).mul(stem.z).mul(1.12));
  const c = texture(color, leafUv);
  const o = texture(opacity, leafUv).r;
  const pal = LITTER.map((h) => new Color(h));
  const palette = uniformArray(pal.map((p) => new Vector3(p.r, p.g, p.b)), 'vec3');
  const pick = palette.element(int(tint.mul(pal.length - 0.001))) as unknown as V3;
  const detail = luminance(c.rgb).div(0.5).clamp(0.4, 1.5);
  mat.colorNode = mix(pick.mul(detail), c.rgb.mul(vec3(0.85, 0.55, 0.3)), 0.18);
  mat.opacityNode = o;
  mat.alphaTest = 0.5;
  mat.maskNode = distanceFadeMask(fade[0], fade[1]);

  const out: GroundCoverChunk[] = [];
  chunks.chunks.forEach((chunk, i) => {
    if (!chunk.items.length) return;
    const n = chunk.items.length;
    const geo = new InstancedBufferGeometry();
    geo.index = base.index;
    for (const name of ['position', 'uv', 'normal'] as const) geo.setAttribute(name, base.getAttribute(name));
    const A = new Float32Array(n * 4), B = new Float32Array(n * 4);
    chunk.items.forEach((it, j) => {
      A.set([it.x, it.y, it.z, it.scale], j * 4);
      B.set([it.yaw, it.tiltX, it.tiltZ, it.kind + Math.min(0.999, it.seed)], j * 4);
    });
    geo.setAttribute('leafA', new InstancedBufferAttribute(A, 4));
    geo.setAttribute('leafB', new InstancedBufferAttribute(B, 4));
    geo.instanceCount = n;
    const { center, radius } = itemBounds(chunk.items, 0.3);
    geo.boundingSphere = new Sphere(center, radius);
    const mesh = new Mesh(geo, mat);
    mesh.name = `groundcover/leaves-${i}`;
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    const group = new Group();
    group.add(mesh);
    out.push({ group, center, radius });
  });
  return out;
}

function leafCardGeometry(): BufferGeometry {
  // 3 × 3 vertices: x 0..1 along the leaf, z -1..1 across, slight curl (edges and tip lifted)
  const pos: number[] = [], uvs: number[] = [], nrm: number[] = [];
  for (let i = 0; i <= 2; i++) {
    for (let j = 0; j <= 2; j++) {
      const x = i / 2, z = j - 1;
      const lift = 0.06 * z * z + 0.05 * x * x;
      pos.push(x, lift, z); uvs.push(x, (z + 1) / 2); nrm.push(0, 1, 0);
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 2; j++) {
      const a = i * 3 + j, b = a + 1, c = a + 3, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3));
  g.setIndex(idx);
  return g;
}

function itemBounds(items: readonly ScatterItem[], pad: number): { center: Vector3; radius: number } {
  const c = new Vector3();
  for (const it of items) c.add(new Vector3(it.x, it.y, it.z));
  c.divideScalar(Math.max(1, items.length));
  let r = 0;
  for (const it of items) r = Math.max(r, c.distanceTo(new Vector3(it.x, it.y, it.z)));
  return { center: c, radius: r + pad };
}

/** Converts a glTF material to a node material, wiring the separate alpha map and the ARM AO by hand. */
export function propMaterial(src: MeshStandardMaterial, alpha: Texture | null, opts: { side?: 'double'; fade?: [number, number]; tint?: [number, number, number] } = {}): MeshStandardNodeMaterial {
  const m = new MeshStandardNodeMaterial({ metalness: 0, roughness: 1 });
  m.name = `prop/${src.name}`;
  m.map = src.map;
  m.normalMap = src.normalMap;
  m.normalScale.copy(src.normalScale);
  // Poly Haven ARM: R = AO, G = roughness, B = metalness
  m.roughnessMap = src.roughnessMap ?? src.metalnessMap;
  m.aoMap = src.roughnessMap ?? src.metalnessMap;
  m.aoMapIntensity = 1;
  if (opts.tint) m.color.setRGB(...opts.tint);
  if (alpha) {
    m.alphaMap = alpha;
    m.alphaTest = 0.5;
    m.transparent = false;
  }
  m.side = opts.side === 'double' ? DoubleSide : src.side;
  if (opts.fade) m.maskNode = distanceFadeMask(opts.fade[0], opts.fade[1]);
  return m;
}

/** Glues one glTF prop's meshes into instanced meshes per road chunk. */
export function createPropChunks(name: string, source: Object3D, chunks: ChunkedScatter, materialFor: (mesh: Mesh) => Material, opts: { castShadow: boolean; up?: number }): Map<number, Group> {
  const meshes: Mesh[] = [];
  source.updateMatrixWorld(true);
  source.traverse((o) => { if ((o as Mesh).isMesh) meshes.push(o as Mesh); });
  const out = new Map<number, Group>();
  const m = new Matrix4(), q = new Quaternion(), s = new Vector3(), p = new Vector3();
  const tilt = new Quaternion(), yawQ = new Quaternion();
  chunks.chunks.forEach((chunk, ci) => {
    if (!chunk.items.length) return;
    const group = new Group();
    group.name = `${name}-${ci}`;
    // each item picks one sub-mesh (variant) by its kind
    const byMesh = new Map<number, ScatterItem[]>();
    for (const it of chunk.items) {
      const k = it.kind % meshes.length;
      const list = byMesh.get(k);
      if (list) list.push(it); else byMesh.set(k, [it]);
    }
    for (const [k, items] of byMesh) {
      const mesh = meshes[k]!;
      const geo = mesh.geometry.clone();
      // bake the node's own transform minus its translation (variants are laid out side by side)
      const local = mesh.matrixWorld.clone();
      local.setPosition(0, 0, 0);
      geo.applyMatrix4(local);
      geo.computeBoundingBox();
      const lift = -(geo.boundingBox?.min.y ?? 0) * (opts.up ?? 0);
      const inst = new InstancedMesh(geo, materialFor(mesh), items.length);
      items.forEach((it, j) => {
        tilt.setFromAxisAngle(new Vector3(1, 0, 0), it.tiltX).multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), it.tiltZ));
        yawQ.setFromAxisAngle(new Vector3(0, 1, 0), it.yaw);
        q.copy(yawQ).multiply(tilt);
        s.setScalar(it.scale);
        p.set(it.x, it.y + lift * it.scale, it.z);
        m.compose(p, q, s);
        inst.setMatrixAt(j, m);
      });
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      inst.castShadow = opts.castShadow;
      inst.receiveShadow = true;
      inst.name = `${name}-${ci}-${k}`;
      group.add(inst);
    }
    out.set(ci, group);
  });
  return out;
}

// ---------------------------------------------------------------- signs and posts

function chevronTexture(): Texture | null {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return null;
  const size = 256;
  const canvas: HTMLCanvasElement | OffscreenCanvas = typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: size, height: size }) : new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.fillStyle = '#121212';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#f2f2ee';
  // a bold white chevron pointing right (flipped by the mesh for left turns)
  ctx.beginPath();
  ctx.moveTo(70, 34); ctx.lineTo(150, 128); ctx.lineTo(70, 222); ctx.lineTo(112, 222); ctx.lineTo(192, 128); ctx.lineTo(112, 34);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#f2f2ee';
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, size - 10, size - 10);
  const tex = new CanvasTexture(canvas as HTMLCanvasElement);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Chevron curve signs on grey posts and white delineator posts with a black band. */
export function createSigns(placements: readonly SignPlacement[]): Group {
  const group = new Group();
  group.name = 'world/signs';
  const chevrons = placements.filter((p) => p.type === 'chevron');
  const posts = placements.filter((p) => p.type === 'post');

  const metal = new MeshStandardNodeMaterial({ color: new Color('#8c8f8f'), roughness: 0.45, metalness: 0.85 });
  metal.name = 'signs/metal';
  const face = new MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0 });
  face.name = 'signs/chevron';
  const tex = chevronTexture();
  if (tex) face.map = tex;
  else face.color = new Color('#202020');
  const back = new MeshStandardNodeMaterial({ color: new Color('#6f7273'), roughness: 0.6, metalness: 0.6 });

  const pole = new CylinderGeometry(0.035, 0.035, 2.3, 8);
  pole.translate(0, 1.15, 0);
  const plate = new PlaneGeometry(0.6, 0.75);
  plate.translate(0, 1.85, 0.045);
  const plateBack = new BoxGeometry(0.6, 0.75, 0.02);
  plateBack.translate(0, 1.85, 0.03);
  const m = new Matrix4(), q = new Quaternion(), s = new Vector3(1, 1, 1), p = new Vector3();
  const poleMesh = new InstancedMesh(pole, metal, Math.max(1, chevrons.length));
  const plateMesh = new InstancedMesh(plate, face, Math.max(1, chevrons.length));
  const backMesh = new InstancedMesh(plateBack, back, Math.max(1, chevrons.length));
  chevrons.forEach((c, i) => {
    q.setFromAxisAngle(new Vector3(0, 1, 0), c.yaw);
    p.set(c.x, c.y - 0.15, c.z);
    m.compose(p, q, s);
    poleMesh.setMatrixAt(i, m); backMesh.setMatrixAt(i, m);
    // mirror the chevron for left turns
    plateMesh.setMatrixAt(i, m.clone().multiply(new Matrix4().makeScale(c.turn > 0 ? -1 : 1, 1, 1)));
  });
  poleMesh.count = plateMesh.count = backMesh.count = chevrons.length;

  // delineator posts: white body, black band, small amber reflector
  const postGeo = new BoxGeometry(0.1, 1.1, 0.12);
  postGeo.translate(0, 0.45, 0);
  const postMat = new MeshStandardNodeMaterial({ roughness: 0.55, metalness: 0 });
  postMat.name = 'signs/post';
  const h = positionGeometry.y;
  const band = smoothstep(0.66, 0.68, h).mul(float(1).sub(smoothstep(0.86, 0.88, h)));
  const reflector = band.mul(smoothstep(0.02, 0.0, positionGeometry.x.abs().sub(0.03))).mul(smoothstep(0.73, 0.74, h)).mul(float(1).sub(smoothstep(0.8, 0.81, h)));
  postMat.colorNode = mix(mix(vec3(0.82, 0.82, 0.8), vec3(0.03, 0.03, 0.03), band), vec3(0.9, 0.45, 0.05), reflector);
  postMat.emissiveNode = vec3(0.6, 0.25, 0.02).mul(reflector).mul(0.4);
  const postMesh = new InstancedMesh(postGeo, postMat, Math.max(1, posts.length));
  posts.forEach((c, i) => {
    q.setFromAxisAngle(new Vector3(0, 1, 0), c.yaw);
    p.set(c.x, c.y - 0.12, c.z);
    m.compose(p, q, s);
    postMesh.setMatrixAt(i, m);
  });
  postMesh.count = posts.length;
  for (const mesh of [poleMesh, plateMesh, backMesh, postMesh]) {
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }
  poleMesh.name = 'signs/poles'; plateMesh.name = 'signs/plates'; backMesh.name = 'signs/backs'; postMesh.name = 'signs/posts';
  group.add(poleMesh, plateMesh, backMesh, postMesh);
  return group;
}
