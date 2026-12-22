/**
 * MeshData → three.js BufferGeometry. Attribute names used by the kit's materials:
 * `position`, `normal`, `uv`, `uv1` and `aData` (vec4 of per-vertex material inputs).
 */
import { BufferAttribute, BufferGeometry } from 'three/webgpu';
import type { MeshData } from './mesh-builder';

export function toGeometry(mesh: MeshData): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(mesh.positions, 3));
  g.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
  g.setAttribute('uv', new BufferAttribute(mesh.uvs, 2));
  g.setAttribute('uv1', new BufferAttribute(mesh.uv1, 2));
  g.setAttribute('aData', new BufferAttribute(mesh.data, 4));
  g.setIndex(new BufferAttribute(mesh.vertexCount > 65535 ? mesh.indices : new Uint16Array(mesh.indices), 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}
