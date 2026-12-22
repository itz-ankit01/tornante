"""Dumps material node trees and mesh attributes of named objects (debugging aid).

  Blender -b --factory-startup --disable-autoexec -P scripts/flora/inspect_materials.py -- <file> <object> [...]
"""
import sys
import bpy

args = sys.argv[sys.argv.index('--') + 1:]
path, names = args[0], args[1:]
if path.endswith('.blend'):
    bpy.ops.wm.open_mainfile(filepath=path, use_scripts=False)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
objs = [bpy.data.objects[n] for n in names] if names else [o for o in bpy.data.objects if o.type == 'MESH'][:3]
for ob in objs:
    me = ob.data
    print('OBJECT', ob.name, 'polys', len(me.polygons), 'uv_layers', [(u.name, u.active, u.active_render) for u in me.uv_layers])
    print('  ATTRS', [(a.name, a.domain, a.data_type) for a in me.attributes])
    print('  MODS', [(m.type, m.name) for m in ob.modifiers], 'parent', ob.parent.name if ob.parent else None)
    print('  WORLD', [tuple(round(x, 3) for x in row) for row in ob.matrix_world])
    for s in ob.material_slots:
        m = s.material
        if not m or not m.node_tree:
            continue
        print('  MATERIAL', m.name, 'blend', getattr(m, 'blend_method', '?'), getattr(m, 'surface_render_method', '?'))
        for n in m.node_tree.nodes:
            extra = ''
            if n.type == 'TEX_IMAGE':
                extra = f"image={n.image.name if n.image else None} cs={n.image.colorspace_settings.name if n.image else None} size={tuple(n.image.size) if n.image else None}"
            elif n.type == 'ATTRIBUTE':
                extra = f'attr={n.attribute_name} type={n.attribute_type}'
            elif n.type == 'UVMAP':
                extra = f'uv={n.uv_map}'
            elif n.type == 'GROUP':
                extra = f'group={n.node_tree.name if n.node_tree else None}'
            print('    NODE', n.type, repr(n.name), extra)
        for l in m.node_tree.links:
            print('    LINK', repr(l.from_node.name), l.from_socket.name, '->', repr(l.to_node.name), l.to_socket.name)
