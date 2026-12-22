/**
 * buildWorld: assembles Scene A (the autumn beech tunnel) from SceneData — road and corridor,
 * far terrain, colliders, the beech forest, ground cover, props and signs — and returns the
 * WorldHandle whose update() drives forest LOD, ground-cover visibility and sun tracking.
 */
import { Box3, DirectionalLight, Group, Sphere, Vector3, type InstancedMesh, type Light, type MeshStandardMaterial, type Object3D, type Scene, type Texture } from 'three/webgpu';
import type { AssetLoader, PhysicsContext, QualityTierName, SceneData, Vec3, WorldHandle } from '../app/types';
import { createRoadPath, type CatmullRomRoadPath } from './road-path';
import { TerrainModel } from './terrain-model';
import { buildRoadChunks } from './road-mesh';
import { buildRoadMeshes, createRoadCollider } from './road';
import { buildFarTerrain, createTerrainCollider } from './terrain';
import { createRoadMaterial } from './materials/road-material';
import { createGroundMaterial } from './materials/ground-material';
import { Forest, FOREST_TIERS } from './forest/forest';
import { composeSprayAtlas, type LeafSource } from './forest/leaf-spray';
import { placeRoadsideSigns, scatterAlongRoad, type ScatterSpec } from './groundcover-placement';
import { createLeafLitter, createPropChunks, createSigns, propMaterial, type GroundCoverChunk } from './groundcover';

export interface WorldBuildContext {
  scene: Scene;
  physics: PhysicsContext;
  sceneData: SceneData;
  assets: AssetLoader;
  tier: QualityTierName;
}

interface CoverTier { litter: number; litterFade: [number, number]; ferns: number; grass: number; props: boolean; coverDistance: number }
const COVER_TIERS: Readonly<Record<QualityTierName, CoverTier>> = {
  low: { litter: 0.35, litterFade: [18, 26], ferns: 0.5, grass: 0.4, props: true, coverDistance: 70 },
  medium: { litter: 0.6, litterFade: [24, 34], ferns: 0.75, grass: 0.7, props: true, coverDistance: 90 },
  high: { litter: 1, litterFade: [30, 42], ferns: 1, grass: 1, props: true, coverDistance: 110 },
  ultra: { litter: 1.4, litterFade: [38, 52], ferns: 1.3, grass: 1.3, props: true, coverDistance: 140 },
};

export interface WorldStats {
  buildMs: Record<string, number>;
  trees: number;
  forest: Forest['stats'];
  roadChunks: number;
  terrainTiles: number;
  leafCards: number;
  ferns: number;
  grass: number;
  props: number;
  signs: number;
  visibleCoverChunks: number;
}

/** The handle returned by buildWorld: the shared contract plus inspection helpers. */
export interface StradaWorld extends WorldHandle {
  readonly road: CatmullRomRoadPath;
  readonly terrain: TerrainModel;
  readonly forest: Forest;
  readonly root: Group;
  stats(): WorldStats;
  /** ground height (m) at a world point */
  heightAt(x: number, z: number): number;
}

/** Direction toward the sun from SceneData (see config/scene-autumn.ts for the convention). */
export function sunDirectionFromSceneData(scene: SceneData): Vector3 {
  const phi = ((90 - scene.sun.elevationDeg) * Math.PI) / 180;
  const theta = (scene.sun.azimuthDeg * Math.PI) / 180;
  return new Vector3().setFromSphericalCoords(1, phi, theta);
}

async function leafSource(color: Texture, opacity: Texture): Promise<LeafSource> {
  const read = (img: CanvasImageSource & { width: number; height: number }): Uint8ClampedArray => {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(img.width, img.height) : Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, img.width, img.height).data;
  };
  const ci = color.image as CanvasImageSource & { width: number; height: number };
  const oi = opacity.image as CanvasImageSource & { width: number; height: number };
  if (ci.width !== oi.width || ci.height !== oi.height) throw new Error('world: LeafSet colour and opacity sizes differ');
  // our loader pre-flips bitmaps (flipY = false); a plain TextureLoader image is top-down (flipY = true)
  return { width: ci.width, height: ci.height, color: read(ci), alpha: read(oi), topDown: color.flipY !== false };
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export async function buildWorld(ctx: WorldBuildContext): Promise<StradaWorld> {
  const { scene, physics, sceneData, assets, tier } = ctx;
  const timings: Record<string, number> = {};
  let t0 = now();
  const mark = (name: string): void => { const t = now(); timings[name] = Math.round(t - t0); t0 = t; };

  const root = new Group();
  root.name = 'world';
  const road = createRoadPath(sceneData.road);
  const terrain = new TerrainModel(road, sceneData);
  mark('terrainModel');

  // ---- assets (first-load variants; the loader upgrades them in place when streaming)
  const tex = (id: string, colorSpace: 'srgb' | 'linear'): Promise<Texture> => assets.texture(id, { colorSpace });
  const [asphaltDiff, asphaltNr, dryDiff, dryNao, scatDiff, scatNao, floorDiff, floorNao, grassDiff, grassNao, barkDiff, barkNao, leafColor, leafOpacity] = await Promise.all([
    tex('clean_asphalt/diff', 'srgb'), tex('clean_asphalt/nr', 'linear'),
    tex('dry_decay_leaves/diff', 'srgb'), tex('dry_decay_leaves/nao', 'linear'),
    tex('ScatteredLeaves008/diff', 'srgb'), tex('ScatteredLeaves008/nao', 'linear'),
    tex('leaves_forest_ground/diff', 'srgb'), tex('leaves_forest_ground/nao', 'linear'),
    tex('leafy_grass/diff', 'srgb'), tex('leafy_grass/nao', 'linear'),
    tex('Bark005/diff', 'srgb'), tex('Bark005/nao', 'linear'),
    tex('LeafSet007/color', 'srgb'), tex('LeafSet007/opacity', 'linear'),
  ]);
  const gltfIds = ['fern_02', 'grass_medium_01', 'dry_branches_medium_01', 'tree_stump_01', 'dead_tree_trunk_02'] as const;
  const [fern, grassModel, branches, stump, log, fernAlpha, grassAlpha] = await Promise.all([
    ...gltfIds.map((id) => assets.gltf(id)),
    tex('fern_02/alpha', 'linear'),
    tex('grass_medium_01/alpha', 'linear'),
  ]) as [{ scene: Object3D }, { scene: Object3D }, { scene: Object3D }, { scene: Object3D }, { scene: Object3D }, Texture, Texture];
  mark('assets');

  // ---- road, corridor and terrain
  const roadMat = createRoadMaterial({ asphaltDiff, asphaltNr, litterDiff: dryDiff, litterNao: dryNao }, {
    halfWidth: road.halfWidth, length: road.length, closed: road.closed, marking: sceneData.road.marking, leafLitter: sceneData.forest.leafLitter,
  });
  const groundMat = createGroundMaterial({
    dryLeaves: { diff: dryDiff, nao: dryNao, size: 2.9 },
    scatteredLeaves: { diff: scatDiff, nao: scatNao, size: 2.1 },
    forestFloor: { diff: floorDiff, nao: floorNao, size: 3.0 },
    grass: { diff: grassDiff, nao: grassNao, size: 2.6 },
  }, { shoulderEdge: terrain.shoulderEdge, leafLitter: sceneData.forest.leafLitter });
  const chunks = buildRoadChunks(road, terrain, { spacing: 1.5, chunkLength: 100 });
  const roadGroup = buildRoadMeshes(chunks, roadMat, groundMat);
  const terrainGroup = buildFarTerrain(terrain, groundMat);
  root.add(roadGroup, terrainGroup);
  mark('roadTerrainMeshes');
  createRoadCollider(physics, chunks);
  createTerrainCollider(physics, terrain);
  mark('colliders');

  // ---- forest
  const spray = composeSprayAtlas(await leafSource(leafColor, leafOpacity), { size: FOREST_TIERS[tier].sprayAtlas, grid: 2, seed: sceneData.forest.seed });
  mark('sprayAtlas');
  const forest = new Forest({ road, terrain, scene: sceneData, tier, bark: { diff: barkDiff, nao: barkNao }, spray });
  root.add(forest.group);
  mark('forest');

  // ---- ground cover, props and signs (road chunks shown by distance)
  const cover = COVER_TIERS[tier];
  const hw = road.halfWidth;
  const seed = sceneData.forest.seed;
  const litterAmount = sceneData.forest.leafLitter;
  const litterSpec: ScatterSpec = {
    bands: [
      { from: hw - 0.55, to: hw + 0.2, density: 12 * cover.litter * litterAmount },
      { from: hw + 0.2, to: hw + 2.4, density: 22 * cover.litter * litterAmount },
      { from: hw + 2.4, to: hw + 7.5, density: 7 * cover.litter * litterAmount },
      { from: 0.4, to: hw - 0.55, density: 0.35 * cover.litter * litterAmount, patchiness: 0.55 },
    ],
    kinds: 6, scale: [0.11, 0.19], maxTilt: 0.35, onAsphalt: true, seed: seed + 101,
  };
  const litter = scatterAlongRoad(road, terrain, litterSpec);
  const leafChunks = createLeafLitter(litter, leafColor, leafOpacity, cover.litterFade);

  const fernScatter = scatterAlongRoad(road, terrain, { bands: [{ from: hw + 3.2, to: 26, density: 0.05 * cover.ferns, patchiness: 0.45 }], kinds: 4, scale: [0.8, 1.35], maxTilt: 0.12, sink: 0.05, seed: seed + 202 });
  const grassScatter = scatterAlongRoad(road, terrain, { bands: [{ from: hw + 1.8, to: 18, density: 0.16 * cover.grass, patchiness: 0.5 }], kinds: 17, scale: [1.4, 2.6], maxTilt: 0.1, sink: 0.02, seed: seed + 303 });
  const branchScatter = scatterAlongRoad(road, terrain, { bands: [{ from: hw + 1.6, to: 14, density: 0.012 }], kinds: 3, scale: [0.9, 1.5], maxTilt: 0.06, sink: 0.04, seed: seed + 404 });
  const stumpScatter = scatterAlongRoad(road, terrain, { bands: [{ from: 6.5, to: 22, density: 0.0016 }], kinds: 1, scale: [0.8, 1.2], maxTilt: 0.05, sink: 0.12, seed: seed + 505 });
  const logScatter = scatterAlongRoad(road, terrain, { bands: [{ from: 7.5, to: 24, density: 0.0009 }], kinds: 1, scale: [0.9, 1.3], maxTilt: 0.04, sink: 0.25, seed: seed + 606 });

  const fade = (d: number): [number, number] => [d * 0.8, d];
  const fernChunks = createPropChunks('ferns', fern.scene, fernScatter, (m) => propMaterial(m.material as MeshStandardMaterial, fernAlpha, { side: 'double', fade: fade(cover.coverDistance * 0.6), tint: [0.92, 0.95, 0.78] }), { castShadow: false });
  const grassChunks = createPropChunks('grass', grassModel.scene, grassScatter, (m) => propMaterial(m.material as MeshStandardMaterial, grassAlpha, { side: 'double', fade: fade(cover.coverDistance * 0.42), tint: [0.95, 0.9, 0.7] }), { castShadow: false });
  const branchChunks = createPropChunks('branches', branches.scene, branchScatter, (m) => propMaterial(m.material as MeshStandardMaterial, null, { side: 'double', fade: fade(cover.coverDistance * 0.6) }), { castShadow: false });
  const stumpChunks = createPropChunks('stumps', stump.scene, stumpScatter, (m) => propMaterial(m.material as MeshStandardMaterial, null, { fade: fade(cover.coverDistance) }), { castShadow: true });
  const logChunks = createPropChunks('logs', log.scene, logScatter, (m) => propMaterial(m.material as MeshStandardMaterial, null, { fade: fade(cover.coverDistance) }), { castShadow: true });

  // each chunk is shown while the camera is within its own distance (small things fade sooner)
  const coverChunks: (GroundCoverChunk & { maxDistance: number })[] = leafChunks.map((c) => ({ ...c, maxDistance: cover.litterFade[1] + 4 }));
  const coverGroup = new Group();
  coverGroup.name = 'world/groundcover';
  const sphere = new Sphere();
  const addProps = (map: Map<number, Group>, maxDistance: number): void => {
    for (const group of map.values()) {
      const b = new Box3();
      for (const child of group.children) {
        const mesh = child as InstancedMesh;
        if (mesh.boundingSphere) b.union(new Box3().setFromCenterAndSize(mesh.boundingSphere.center, new Vector3().setScalar(mesh.boundingSphere.radius * 2)));
      }
      b.getBoundingSphere(sphere);
      coverChunks.push({ group, center: sphere.center.clone(), radius: sphere.radius, maxDistance });
    }
  };
  addProps(fernChunks, cover.coverDistance * 0.6);
  addProps(grassChunks, cover.coverDistance * 0.42);
  addProps(branchChunks, cover.coverDistance * 0.6);
  addProps(stumpChunks, cover.coverDistance);
  addProps(logChunks, cover.coverDistance);
  for (const c of coverChunks) coverGroup.add(c.group);
  root.add(coverGroup);

  const signs = placeRoadsideSigns(road, terrain, seed);
  root.add(createSigns(signs));
  mark('groundCover');

  root.updateMatrixWorld(true);
  scene.add(root);

  // initial buckets around the spawn point
  const spawn = road.sample(sceneData.road.spawnDistance).position;
  forest.update({ x: spawn.x, y: spawn.y + 2, z: spawn.z }, true);
  const sunFallback = sunDirectionFromSceneData(sceneData);
  forest.setSun(sunFallback, { r: 3, g: 2.9, b: 2.6 });

  let sun: DirectionalLight | null = null;
  let sunSearch = 0;
  const sunPos = new Vector3(), sunTarget = new Vector3(), sunDir = new Vector3();
  let visibleCover = 0;

  const updateCover = (p: Vec3): void => {
    visibleCover = 0;
    for (const c of coverChunks) {
      const d = Math.hypot(c.center.x - p.x, c.center.z - p.z) - c.radius;
      c.group.visible = d < c.maxDistance;
      if (c.group.visible) visibleCover++;
    }
  };
  updateCover(spawn);
  mark('initialUpdate');

  const counts = {
    leafCards: litter.total, ferns: fernScatter.total, grass: grassScatter.total,
    props: branchScatter.total + stumpScatter.total + logScatter.total, signs: signs.length,
  };

  const handle: StradaWorld = {
    road,
    terrain,
    forest,
    root,
    update(_dt: number, cameraPosition: Vec3): void {
      // track the render lane's sun (a shadow-casting DirectionalLight) for leaf translucency
      if (!sun && sunSearch-- <= 0) {
        sunSearch = 60;
        scene.traverse((o) => {
          const l = o as Light;
          if (!sun && (l as DirectionalLight).isDirectionalLight && l.castShadow) sun = l as DirectionalLight;
        });
      }
      if (sun) {
        sun.getWorldPosition(sunPos);
        sun.target.getWorldPosition(sunTarget);
        sunDir.subVectors(sunPos, sunTarget);
        if (sunDir.lengthSq() > 1e-8) forest.setSun(sunDir, { r: sun.color.r * sun.intensity, g: sun.color.g * sun.intensity, b: sun.color.b * sun.intensity });
      }
      forest.update(cameraPosition);
      updateCover(cameraPosition);
    },
    stats(): WorldStats {
      return {
        buildMs: { ...timings },
        trees: forest.stats.trees,
        forest: forest.stats,
        roadChunks: chunks.length,
        terrainTiles: terrainGroup.children.length,
        ...counts,
        visibleCoverChunks: visibleCover,
      };
    },
    heightAt: (x: number, z: number): number => terrain.heightAt(x, z),
  };
  return handle;
}
