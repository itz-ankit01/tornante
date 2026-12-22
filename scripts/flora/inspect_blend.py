"""Lists the objects of a .blend / .glb / .gltf: collections, triangles, size, materials, modifiers.

  Blender -b --factory-startup --disable-autoexec -P scripts/flora/inspect_blend.py -- <file>
"""
import sys
import bpy

path = sys.argv[sys.argv.index('--') + 1]
if path.endswith('.blend'):
    bpy.ops.wm.open_mainfile(filepath=path, use_scripts=False)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)

deps = bpy.context.evaluated_depsgraph_get()
print('SCENES', [s.name for s in bpy.data.scenes])
print('COLLECTIONS', [(c.name, len(c.objects)) for c in bpy.data.collections])
rows = []
for ob in bpy.data.objects:
    if ob.type != 'MESH':
        rows.append((ob.name, ob.type, 0, '', '', ''))
        continue
    me = ob.data
    tris = sum(len(p.vertices) - 2 for p in me.polygons)
    dims = 'x'.join(f'{d:.2f}' for d in ob.dimensions)
    mats = ','.join(f"{s.material.name if s.material else '-'}" for s in ob.material_slots)
    mods = ','.join(f'{m.type}' for m in ob.modifiers)
    cols = ','.join(c.name for c in ob.users_collection)
    rows.append((ob.name, cols, tris, dims, mats, mods))
for r in sorted(rows):
    print('OBJ', ' | '.join(str(x) for x in r))
print('MATERIALS', len(bpy.data.materials), 'IMAGES', [(i.name, tuple(i.size), i.filepath) for i in bpy.data.images][:40])
print('NODE GROUPS', [g.name for g in bpy.data.node_groups][:40])
