"""Compact inventory of one source file: mesh objects with world-space size, triangles, materials.

  Blender -b --factory-startup --disable-autoexec -P scripts/flora/inspect_all.py -- <file> <out.json>
"""
import json
import sys
import bpy
import numpy as np

args = sys.argv[sys.argv.index('--') + 1:]
path, out = args[0], args[1]
if path.endswith('.blend'):
    bpy.ops.wm.open_mainfile(filepath=path, use_scripts=False)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
rows = []
for ob in bpy.data.objects:
    if ob.type != 'MESH':
        continue
    me = ob.data
    n = len(me.vertices)
    if n == 0:
        continue
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    M = np.array(ob.matrix_world)
    P = co.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]
    lo, hi = P.min(axis=0), P.max(axis=0)
    tris = sum(len(p.vertices) - 2 for p in me.polygons) if len(me.polygons) < 3000000 else len(me.polygons) * 2
    rows.append({'name': ob.name, 'tris': int(tris), 'size': [round(float(x), 2) for x in (hi - lo)], 'min': [round(float(x), 2) for x in lo],
                 'mats': [s.material.name if s.material else '-' for s in ob.material_slots], 'mods': [m.type for m in ob.modifiers],
                 'cols': [c.name for c in ob.users_collection], 'hidden': bool(ob.hide_render)})
json.dump(rows, open(out, 'w'))
print('INVENTORY', path, len(rows))
