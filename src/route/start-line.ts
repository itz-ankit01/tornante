/**
 * The start/finish line on the lake road: a band of painted chequers across both lanes, and a
 * timing post at each paved edge, on the shoulder outside the wheel paths (our own design: a slim
 * graphite column with a white collar, a chequered board turned to the oncoming car, and a small
 * lamp on top that the dusk makes glow).
 *
 * The line lies `START_LINE_AHEAD_OF_SPAWN` (src/game) beyond the scene's spawn point, where the
 * game modes time the lap. The paint follows the road's crown and grade; the posts carry thin fixed
 * colliders, no wider than a guard-rail post.
 */
import { BoxGeometry, BufferAttribute, BufferGeometry, CylinderGeometry, Group, Mesh, MeshStandardNodeMaterial } from 'three/webgpu';
import { Fn, float, floor, fract, min, mix, mod, positionWorld, smoothstep, uv, vec2, vec3 } from 'three/tsl';
import type { PhysicsContext, Vec3 } from '../app/types';
import type { CatmullRomRoadPath } from '../world/road-path';
import { START_LINE_AHEAD_OF_SPAWN } from '../game';
import type { LakeLamp } from './lights';

export interface StartLineInput {
  road: CatmullRomRoadPath;
  /** the paved surface at a lateral offset, given the centre line's height (LakeGround.pavedHeight) */
  pavedHeight(roadY: number, lateral: number): number;
  /** the scene's spawn distance; the line lies START_LINE_AHEAD_OF_SPAWN beyond it */
  spawnDistance: number;
  shoulderWidth: number;
  physics?: PhysicsContext;
}

export interface StartLine {
  readonly group: Group;
  /** road distance of the line */
  readonly distance: number;
  /** the posts' top lamps, for the render lane's lamp field */
  readonly lamps: readonly LakeLamp[];
  dispose(): void;
}

/** Road distance of the start/finish line for a spawn distance (wrapped onto the loop). */
export function startLineDistance(road: Pick<CatmullRomRoadPath, 'wrap'>, spawnDistance: number): number {
  return road.wrap(spawnDistance + START_LINE_AHEAD_OF_SPAWN);
}

const BAND_DEPTH = 2.4; // along the road, metres: the chequers 0.85 m across, 0.6 m deep, with a white bar each side
const CHECKS_ACROSS = 8;
const ROWS = 3;
/** share of the band's depth that each solid white bar takes */
const BAR = 0.08;
const LIFT = 0.012;

export function createStartLine(input: StartLineInput): StartLine {
  const { road } = input;
  const distance = startLineDistance(road, input.spawnDistance);
  const hw = road.halfWidth;
  const group = new Group();
  group.name = 'route/start-line';
  const fr = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };

  // ---- the band: a grid that follows the crown, 3 rows along and 25 across
  const across = 24, along = 6;
  const pos = new Float32Array((across + 1) * (along + 1) * 3);
  const nor = new Float32Array((across + 1) * (along + 1) * 3);
  const uvs = new Float32Array((across + 1) * (along + 1) * 2);
  for (let j = 0; j <= along; j++) {
    const d = distance - BAND_DEPTH / 2 + (BAND_DEPTH * j) / along;
    road.frameAt(d, fr);
    for (let i = 0; i <= across; i++) {
      const lat = -hw + (2 * hw * i) / across;
      const o = j * (across + 1) + i;
      pos[o * 3] = fr.px + fr.rx * lat;
      pos[o * 3 + 1] = input.pavedHeight(fr.py, lat) + LIFT;
      pos[o * 3 + 2] = fr.pz + fr.rz * lat;
      nor[o * 3 + 1] = 1;
      uvs[o * 2] = i / across;
      uvs[o * 2 + 1] = j / along;
    }
  }
  const idx: number[] = [];
  for (let j = 0; j < along; j++) {
    for (let i = 0; i < across; i++) {
      const a = j * (across + 1) + i, b = a + 1, c = a + across + 1, e = c + 1;
      idx.push(a, b, c, b, e, c);
    }
  }
  const bandGeometry = new BufferGeometry();
  bandGeometry.setAttribute('position', new BufferAttribute(pos, 3));
  bandGeometry.setAttribute('normal', new BufferAttribute(nor, 3));
  bandGeometry.setAttribute('uv', new BufferAttribute(uvs, 2));
  bandGeometry.setIndex(idx);
  bandGeometry.computeVertexNormals();
  bandGeometry.computeBoundingSphere();
  // white chequers on the asphalt (the dark squares are the road itself), a little worn
  const paint = new MeshStandardNodeMaterial({ roughness: 0.62, metalness: 0 });
  paint.name = 'route/start-line-paint';
  const checker = Fn(() => {
    // rows of chequers between two solid bars
    const v = uv().y.sub(BAR).div(1 - 2 * BAR);
    const p = vec2(uv().x.mul(CHECKS_ACROSS), v.mul(ROWS));
    const c = mod(floor(p.x).add(floor(p.y)), 2);
    // softened edges so the squares do not shimmer
    const f = fract(p);
    const edge = smoothstep(0, 0.04, f.x).mul(smoothstep(1, 0.96, f.x)).mul(smoothstep(0, 0.04, f.y)).mul(smoothstep(1, 0.96, f.y));
    // wear: the wheel paths (about 0.28 and 0.72 across each lane) are rubbed thin
    const lane = fract(uv().x.mul(2));
    const rubbed = smoothstep(0.03, 0.12, min(lane.sub(0.28).abs(), lane.sub(0.72).abs()));
    const grain = fract(positionWorld.x.mul(12.9898).add(positionWorld.z.mul(78.233)).sin().mul(43758.5453));
    const bar = smoothstep(BAR + 0.004, BAR - 0.004, uv().y).add(smoothstep(1 - BAR - 0.004, 1 - BAR + 0.004, uv().y)).min(1);
    return c.mul(edge).max(bar).mul(mix(float(0.7), float(1), rubbed)).mul(grain.mul(0.2).add(0.8));
  })();
  paint.colorNode = vec3(0.86, 0.86, 0.84);
  paint.opacityNode = checker;
  paint.alphaTest = 0.4;
  paint.transparent = false;
  paint.polygonOffset = true;
  paint.polygonOffsetFactor = -2;
  paint.polygonOffsetUnits = -2;
  const band = new Mesh(bandGeometry, paint);
  band.name = 'route/start-line-band';
  band.receiveShadow = true;
  band.castShadow = false;
  group.add(band);

  // ---- the posts
  const graphite = new MeshStandardNodeMaterial({ color: 0x2a2d31, roughness: 0.45, metalness: 0.6 });
  graphite.name = 'route/start-post';
  const collar = new MeshStandardNodeMaterial({ color: 0xe8e8e4, roughness: 0.5, metalness: 0 });
  collar.name = 'route/start-post-collar';
  const board = new MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0 });
  board.name = 'route/start-board';
  board.colorNode = Fn(() => {
    const p = uv().mul(vec2(6, 4));
    const c = mod(floor(p.x).add(floor(p.y)), 2);
    return mix(vec3(0.03, 0.03, 0.035), vec3(0.88, 0.88, 0.86), c);
  })();
  const HEIGHT = 3.1, W = 0.16;
  const column = new BoxGeometry(W, HEIGHT, W);
  column.translate(0, HEIGHT / 2, 0);
  const band1 = new BoxGeometry(W + 0.012, 0.22, W + 0.012);
  band1.translate(0, 1.05, 0);
  const plate = new BoxGeometry(0.5, 0.06, 0.5);
  plate.translate(0, 0.03, 0);
  const panel = new BoxGeometry(0.06, 0.48, 0.72);
  const cap = new CylinderGeometry(0.07, 0.09, 0.12, 12);
  cap.translate(0, HEIGHT + 0.06, 0);
  for (const g of [column, band1, plate, panel, cap]) g.computeBoundingSphere();
  const lamps: LakeLamp[] = [];
  road.frameAt(distance, fr);
  const yaw = Math.atan2(-fr.tz, fr.tx); // three.js turn that puts +x along the road
  for (const side of [-1, 1] as const) {
    const lat = side * (hw + Math.min(0.65, input.shoulderWidth * 0.55));
    const x = fr.px + fr.rx * lat, z = fr.pz + fr.rz * lat;
    const y = input.pavedHeight(fr.py, Math.min(Math.abs(lat), hw)) - 0.04;
    const post = new Group();
    post.name = `route/start-post-${side < 0 ? 'left' : 'right'}`;
    post.position.set(x, y, z);
    post.rotation.y = yaw;
    for (const [g, m] of [[column, graphite], [band1, collar], [plate, graphite], [cap, graphite]] as const) {
      const mesh = new Mesh(g, m);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      post.add(mesh);
    }
    // the board stands out over the shoulder toward the road, square to the oncoming car
    const b = new Mesh(panel, board);
    b.position.set(0, HEIGHT - 0.55, -side * 0.42);
    b.castShadow = true;
    post.add(b);
    group.add(post);
    const top: Vec3 = { x, y: y + HEIGHT + 0.16, z };
    lamps.push({ position: top, color: '#ff5a3c', radiance: 40, radius: 0.06 });
    if (input.physics) {
      const { RAPIER, world } = input.physics;
      world.createCollider(RAPIER.ColliderDesc.cuboid(W / 2, HEIGHT / 2, W / 2).setTranslation(x, y + HEIGHT / 2, z).setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }).setFriction(0.6));
    }
  }
  group.updateMatrixWorld(true);
  return {
    group,
    distance,
    lamps,
    dispose(): void {
      group.removeFromParent();
      bandGeometry.dispose();
      for (const g of [column, band1, plate, panel, cap]) g.dispose();
      for (const m of [paint, graphite, collar, board]) m.dispose();
    },
  };
}
