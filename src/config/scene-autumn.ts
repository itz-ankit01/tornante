/**
 * Scene A, the autumn beech tunnel (`reference images/images.jpeg`): a ~2 km closed loop of
 * two-lane road with a double yellow centre line, gentle S-curves and mild elevation, through a
 * tall beech forest whose high yellow-green canopy closes over the road, lit by a low sun behind
 * the canopy.
 *
 * Conventions (shared with render/ and camera/):
 * - Sun direction (from the ground toward the sun) = `Vector3.setFromSphericalCoords(1, φ, θ)`
 *   with φ = (90° − elevationDeg) and θ = azimuthDeg, i.e. azimuth 0° = +Z, 90° = +X, as in the
 *   three.js Sky example. `illuminance` is the sun's illuminance in lux at the ground.
 * - `forest.density` is trees per hectare in the open forest; `forest.corridor` is the clear
 *   half-width (m) from the road centre to the nearest trunk; `forest.leafLitter` (0..1) scales
 *   leaf litter on the shoulders and on the asphalt edges.
 * - Colours are sRGB hex strings.
 */
import type { SceneData } from '../app/types';

export const SCENE_AUTUMN: SceneData = {
  id: 'autumn-beech-tunnel',
  road: {
    // x, y (elevation), z in metres; clockwise seen from above (+Y), driven on the right.
    controlPoints: [
      [0, 0.0, 0],
      [114, 1.7, -22],
      [223, 3.6, -9],
      [316, 5.5, 26],
      [412, 7.0, 37],
      [510, 7.4, 13],
      [610, 6.5, 24],
      [685, 4.8, 85],
      [703, 3.1, 180],
      [661, 1.7, 270],
      [578, 0.7, 318],
      [480, 0.0, 325],
      [382, -1.4, 301],
      [286, -2.6, 325],
      [185, -2.9, 360],
      [87, -1.9, 349],
      [2, -0.7, 301],
      [-65, 0.0, 223],
      [-92, 0.5, 133],
      [-74, 0.2, 55],
    ],
    closed: true,
    laneWidth: 3.2,
    shoulderWidth: 1.2,
    marking: 'double-yellow',
    spawnDistance: 150,
  },
  // Low, backlit sun behind the canopy ahead of the photo viewpoint (see PHOTO_VIEW).
  sun: { azimuthDeg: 112, elevationDeg: 34, illuminance: 95000, color: '#fff1d6' },
  sky: { turbidity: 6.5, rayleigh: 1.4, mieCoefficient: 0.009, mieDirectionalG: 0.86 },
  environment: { hdri: 'autumn_forest_04', intensity: 0.55 },
  fog: { color: '#c3c9a3', density: 0.0065, heightFalloff: 0.045, baseHeight: 0 },
  forest: {
    species: 'beech',
    density: 420,
    corridor: 5.2,
    // yellow-green → light green → copper, as in the photo's canopy
    canopyColors: ['#a2d232', '#c4dc3c', '#86c230', '#dcd844', '#cc8a30'],
    trunkColor: '#4c5246',
    leafLitter: 1,
    seed: 1977,
  },
  grade: { exposure: 0, contrast: 1.06, saturation: 1.04, warmth: 0.18 },
};

/**
 * Where to stand to reproduce `images.jpeg`: on the leaf litter just off the right shoulder, on the
 * inside of a right-hand bend, looking along the road and up into the canopy toward the sun. `distance` is along the
 * road; `lateral` is metres to the right of the centre line; `yawOffsetDeg` turns the view left (+)
 * of the road tangent; `pitchDeg` tilts it up. Used by dev/world screenshots and camera tuning.
 */
export const PHOTO_VIEW = {
  distance: 1370,
  lateral: 4.9,
  height: 1.6,
  yawOffsetDeg: 12,
  pitchDeg: 13,
  fovDeg: 62,
} as const;
