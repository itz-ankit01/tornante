"""
Prints what is in each traffic source model: objects, meshes, materials, textures, sizes.
    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec -P scripts/traffic/inspect_sources.py -- <glb> [<glb> ...]
"""
import sys
import bpy
from mathutils import Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []

for path in ARGS:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
    meshes = [o for o in bpy.data.objects if o.type == 'MESH']
    lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
    tris = 0
    for o in meshes:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            lo = Vector((min(lo[i], w[i]) for i in range(3))); hi = Vector((max(hi[i], w[i]) for i in range(3)))
        me = o.data
        me.calc_loop_triangles()
        tris += len(me.loop_triangles)
    print('=' * 100)
    print('FILE', path)
    print('objects', len(bpy.data.objects), 'meshes', len(meshes), 'tris', tris)
    print('bbox lo', tuple(round(v, 3) for v in lo), 'hi', tuple(round(v, 3) for v in hi), 'size', tuple(round(hi[i] - lo[i], 3) for i in range(3)))
    for o in sorted(bpy.data.objects, key=lambda o: o.name):
        if o.type != 'MESH':
            print('  node', o.type, o.name, 'parent', o.parent.name if o.parent else None)
            continue
        me = o.data
        me.calc_loop_triangles()
        bb = [o.matrix_world @ Vector(c) for c in o.bound_box]
        clo = [min(b[i] for b in bb) for i in range(3)]; chi = [max(b[i] for b in bb) for i in range(3)]
        cen = [(clo[i] + chi[i]) / 2 for i in range(3)]
        mats = [s.material.name if s.material else None for s in o.material_slots]
        print('  mesh %-40s tris %6d mats %s centre %s size %s' % (o.name[:40], len(me.loop_triangles), mats, tuple(round(c, 2) for c in cen), tuple(round(chi[i] - clo[i], 2) for i in range(3))))
    for m in bpy.data.materials:
        texs = []
        base = None
        if m.use_nodes:
            for n in m.node_tree.nodes:
                if n.type == 'TEX_IMAGE' and n.image:
                    texs.append('%s(%dx%d)' % (n.image.name, n.image.size[0], n.image.size[1]))
                if n.type == 'BSDF_PRINCIPLED':
                    bc = n.inputs['Base Color']
                    base = tuple(round(v, 2) for v in bc.default_value)
                    met = n.inputs['Metallic'].default_value; rough = n.inputs['Roughness'].default_value
                    alpha = n.inputs['Alpha'].default_value
                    emis = n.inputs['Emission Color'].default_value if 'Emission Color' in n.inputs else None
                    base = (base, 'met', round(met, 2), 'rough', round(rough, 2), 'alpha', round(alpha, 2), 'emis', tuple(round(v, 2) for v in emis) if emis else None)
        print('  mat %-30s users %d blend %s base %s tex %s' % (m.name[:30], m.users, getattr(m, 'surface_render_method', None), base, texs))
