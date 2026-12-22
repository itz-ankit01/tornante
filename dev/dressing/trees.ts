/**
 * Backdrop vegetation for the dev page: photographic billboards of a small gnarled tree and
 * evergreen shrubs (CC0 Poly Haven models rendered to an atlas, see trees/NOTICE.md), scattered
 * over the slopes clear of everything the plan occupies. Dev scenery only — the game's forest is
 * the world lane's.
 */
import { BufferAttribute, BufferGeometry, DoubleSide, Mesh, MeshLambertNodeMaterial, SRGBColorSpace, TextureLoader, ClampToEdgeWrapping } from 'three/webgpu';
import { abs, attribute, cameraPosition, dot, mix, normalViewGeometry, positionWorld, smoothstep, texture, uv, vec3, vec4 } from 'three/tsl';
import type { RoadPath } from '../../src/app/types';
import { createRng } from '../../src/dressing/math';
import type { DressingPlan } from '../../src/dressing';
import type { DevTerrain } from './scene';

const ATLAS = { w: 1920, h: 2304 };
interface Sprite { x0: number; x1: number; y0: number; y1: number; /** metres per pixel */ scale: number }
const TREE_A: Sprite = { x0: 20, x1: 920, y0: 12, y1: 766, scale: 4.376 / 960 };
const TREE_B: Sprite = { x0: 990, x1: 1890, y0: 12, y1: 766, scale: 4.376 / 960 };
const SHRUBS: Sprite[] = [
  { x0: 30, x1: 505, y0: 768 + 150, y1: 768 + 766, scale: 4.968 / 1600 },
  { x0: 505, x1: 1085, y0: 768 + 110, y1: 768 + 766, scale: 4.968 / 1600 },
  { x0: 985, x1: 1560, y0: 768 + 15, y1: 768 + 766, scale: 4.968 / 1600 },
  { x0: 350, x1: 640, y0: 1536 + 300, y1: 1536 + 766, scale: 4.968 / 1600 },
  { x0: 620, x1: 1250, y0: 1536 + 20, y1: 1536 + 766, scale: 4.968 / 1600 },
];

export async function buildBackdropTrees(road: RoadPath, terrain: DevTerrain, plan: DressingPlan, seed: number, avoid: readonly { x: number; z: number; r: number }[] = []): Promise<Mesh | null> {
  let atlas;
  try {
    atlas = await new TextureLoader().loadAsync(new URL('./trees/backdrop_atlas.webp', import.meta.url).href);
  } catch {
    return null;
  }
  atlas.colorSpace = SRGBColorSpace;
  atlas.wrapS = atlas.wrapT = ClampToEdgeWrapping;
  atlas.anisotropy = 4;

  const rng = createRng(seed ^ 0x7ee5);
  const hw = road.sample(0).halfWidth;
  /** metres from the centre line that must stay clear on a side at a distance */
  const clear = (d: number, side: number): number => {
    let c = hw + 4.2;
    for (const v of plan.viaducts) if (d > v.from - 10 && d < v.to + 10) c = Math.max(c, 26);
    for (const t of plan.tunnels) if (d > t.from - 26 && d < t.to + 26) c = Math.max(c, 20);
    for (const r of plan.rockFaces) if (r.side === side && d > r.from - 3 && d < r.to + 3) c = Math.max(c, r.offset + r.height * 0.45 + 4);
    for (const w of plan.walls) if (w.side === side && d > w.from - 2 && d < w.to + 2) c = Math.max(c, w.offset + 2.2);
    for (const g of plan.guardrails) if (g.side === side && d > g.from - 2 && d < g.to + 2) c = Math.max(c, g.offset + 2.4);
    return c;
  };

  const pos: number[] = [], nor: number[] = [], uvs: number[] = [], tint: number[] = [], plane: number[] = [], idx: number[] = [];
  const card = (x: number, y: number, z: number, yaw: number, s: Sprite, k: number, color: [number, number, number], centreY: number): void => {
    const w = (s.x1 - s.x0) * s.scale * k, h = (s.y1 - s.y0) * s.scale * k;
    const ex = Math.cos(yaw), ez = Math.sin(yaw);
    const base = pos.length / 3;
    for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
      const px = x + ex * (u - 0.5) * w, py = y + v * h - 0.04 * h, pz = z + ez * (u - 0.5) * w;
      pos.push(px, py, pz);
      // rounded shading: normals fan out from the middle of the crown
      const nx = px - x, ny = (py - (y + centreY * h)) * 1.2 + h * 0.35, nz = pz - z;
      const l = Math.hypot(nx, ny, nz) || 1;
      nor.push(nx / l, ny / l, nz / l);
      uvs.push((s.x0 + (s.x1 - s.x0) * u) / ATLAS.w, 1 - (s.y1 - (s.y1 - s.y0) * v) / ATLAS.h);
      tint.push(...color);
      // the card's own plane, to fade it out when it is seen edge-on
      plane.push(-ez, 0, ex);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  // autumn: most still green, some gold, a few copper
  const leaf = (): [number, number, number] => {
    const t = rng();
    const v = 0.8 + rng() * 0.35;
    if (t < 0.5) return [0.9 * v, 1.05 * v, 0.75 * v];
    if (t < 0.82) return [1.45 * v, 1.2 * v, 0.5 * v];
    return [1.6 * v, 0.9 * v, 0.42 * v];
  };

  for (let d = 0; d < road.length; d += 1.6) {
    const s = road.sample(d);
    const rh = Math.hypot(s.right.x, s.right.z) || 1;
    for (const side of [1, -1]) {
      const r = rng();
      if (r > 0.75) continue;
      const tree = rng() < 0.42;
      const min = clear(d, side) + (tree ? 3.5 : 0);
      const lateral = side * (min + rng() ** 1.7 * (tree ? 110 : 34));
      // on the inside of a bend the offset must stay short of the centre of curvature
      const inside = Math.sign(lateral) === -Math.sign(s.curvature);
      if (inside && Math.abs(s.curvature) > 1e-4 && Math.abs(lateral) > 0.7 / Math.abs(s.curvature)) continue;
      const x = s.position.x + (s.right.x / rh) * lateral, z = s.position.z + (s.right.z / rh) * lateral;
      const y = terrain.ground(x, z);
      const yaw = rng() * Math.PI;
      const color = leaf();
      if (avoid.some((a) => Math.hypot(a.x - x, a.z - z) < a.r)) continue;
      if (tree) {
        const k = 1.5 + rng() * 1.9;
        card(x, y, z, yaw, TREE_A, k, color, 0.6);
        card(x, y, z, yaw + Math.PI / 2, TREE_B, k, color, 0.6);
      } else {
        const sp = SHRUBS[Math.floor(rng() * SHRUBS.length)]!;
        const k = 0.75 + rng() * 0.9;
        card(x, y, z, yaw, sp, k, color, 0.45);
        card(x, y, z, yaw + Math.PI / 2, SHRUBS[Math.floor(rng() * SHRUBS.length)]!, k, color, 0.45);
      }
    }
  }

  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  g.setAttribute('aTint', new BufferAttribute(new Float32Array(tint), 3));
  g.setAttribute('aPlane', new BufferAttribute(new Float32Array(plane), 3));
  g.setIndex(idx);
  // matte: a card with fanned normals must not mirror the sky
  const mat = new MeshLambertNodeMaterial({ side: DoubleSide, alphaTest: 0.5 });
  const t = texture(atlas, uv());
  const c = attribute<'vec3'>('aTint', 'vec3');
  // the trunk is grey-brown in the render: tint only what is green
  const green = t.g.sub(t.r.add(t.b).mul(0.5)).mul(14).clamp(0, 1);
  // a card seen edge-on is a line, and well before that a strip of another tree down the middle
  // of its partner: it bows out by 60° off, and the partner carries the tree from there
  const toCamera = cameraPosition.sub(positionWorld);
  const facing = abs(dot(attribute<'vec3'>('aPlane', 'vec3'), vec3(toCamera.x, 0, toCamera.z).normalize()));
  mat.colorNode = vec4(mix(t.rgb, t.rgb.mul(c), green).mul(vec3(0.98, 1.1, 0.8)), t.a.mul(smoothstep(0.4, 0.68, facing)));
  mat.normalNode = normalViewGeometry;
  // Lambert takes no light from the environment: stand in for the sky's fill
  mat.emissiveNode = mix(t.rgb, t.rgb.mul(c), green).mul(vec3(0.2, 0.24, 0.27));
  const mesh = new Mesh(g, mat);
  mesh.name = 'dev/trees';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}
