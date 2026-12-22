"""
Builds Blender objects from an Assetto Corsa .kn5 car model (parsed by kn5_reader.py; nothing in the file is run).

    from kn5_scene import import_kn5
    car = import_kn5(path, tex_dir)

Every mesh node becomes one mesh object with its world transform baked in, in the VEHICLE FRAME the rest of the
pipeline works in: +X forward, +Y left, +Z up, metres (the file is +X left, +Y up, +Z forward; the change is a pure
rotation, nothing is mirrored). Authored normals and texture coordinates are kept (V flipped to Blender's
convention); the triangle winding is checked against the authored normals and reversed where it disagrees.

Returns a dict:
    kn         the parsed file (materials with shader names, properties and texture slots; textures)
    meshes     [{'obj', 'index', 'name', 'path', 'material' (kn5 material name), 'tris', 'active', 'renderable',
                 'transparent', 'flipped'}]
    dummies    {path: {'index', 'name', 'origin' (3,), 'axes' (3x3 rows = the node's local axes), 'active'}}
    by_name    {node name: [paths]}
    tex_path   {kn5 texture name: file written to tex_dir}
    materials  [bpy material per kn5 material, a plain preview translation]
"""
import json
import os
import sys

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kn5_reader import path_of, read_kn5  # noqa: E402

# rows: the vehicle axes written in the file's axes  (X_vehicle = z_file, Y_vehicle = x_file, Z_vehicle = y_file)
AXES = np.array([[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])


def to_vehicle(p):
    return np.asarray(p, dtype=np.float64) @ AXES.T


def extract_textures(kn, tex_dir):
    os.makedirs(tex_dir, exist_ok=True)
    out = {}
    for t in kn['textures']:
        name = os.path.basename(t['name'].replace('\\', '/'))
        p = os.path.join(tex_dir, name)
        if not os.path.exists(p) or os.path.getsize(p) != len(t['data']):
            with open(p, 'wb') as f:
                f.write(t['data'])
        out[t['name']] = p
    return out


def preview_material(km, tex_path):
    """A plain Principled translation of a kn5 material: good enough to look at the file as it is."""
    m = bpy.data.materials.new(km['name'])
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes.get('Principled BSDF')
    props = km['props']
    d = props.get('ksDiffuse', 0.6)
    name = km['name'].lower()
    shader = km['shader'].lower()
    b.inputs['Base Color'].default_value = (d, d, d, 1)
    b.inputs['Roughness'].default_value = 0.4
    m['kn5_shader'] = km['shader']
    m['kn5_textures'] = json.dumps(km['textures'])
    m['kn5_props'] = json.dumps({k: round(float(v), 5) for k, v in props.items()})
    glassy = 'glass' in name or 'window' in name or 'windscreen' in shader
    tx = km['textures'].get('txDiffuse')
    if tx in tex_path:
        try:
            img = bpy.data.images.load(tex_path[tx], check_existing=True)
            tn = nt.nodes.new('ShaderNodeTexImage')
            tn.image = img
            use_detail = props.get('useDetail', 0.0) > 0.5 and km['textures'].get('txDetail') in tex_path
            if use_detail:
                # multi-map shaders: txDiffuse is a shading/occlusion skin, txDetail the tiled colour
                dimg = bpy.data.images.load(tex_path[km['textures']['txDetail']], check_existing=True)
                dn = nt.nodes.new('ShaderNodeTexImage')
                dn.image = dimg
                uvn = nt.nodes.new('ShaderNodeTexCoord')
                mp = nt.nodes.new('ShaderNodeMapping')
                k = props.get('detailUVMultiplier', 1.0) or 1.0
                mp.inputs['Scale'].default_value = (k, k, k)
                nt.links.new(uvn.outputs['UV'], mp.inputs['Vector'])
                nt.links.new(mp.outputs['Vector'], dn.inputs['Vector'])
                mix = nt.nodes.new('ShaderNodeMix')
                mix.data_type = 'RGBA'
                mix.blend_type = 'MULTIPLY'
                mix.inputs['Factor'].default_value = 1.0
                nt.links.new(tn.outputs['Color'], mix.inputs['A'])
                nt.links.new(dn.outputs['Color'], mix.inputs['B'])
                nt.links.new(mix.outputs['Result'], b.inputs['Base Color'])
            else:
                nt.links.new(tn.outputs['Color'], b.inputs['Base Color'])
            if (km['alpha_blend'] or km['alpha_tested']) and not glassy:
                nt.links.new(tn.outputs['Alpha'], b.inputs['Alpha'])
                m.surface_render_method = 'BLENDED' if km['alpha_blend'] else 'DITHERED'
        except RuntimeError as e:
            print('texture not loaded:', tx, str(e)[:80])
    if glassy:
        b.inputs['Alpha'].default_value = 0.3
        b.inputs['Roughness'].default_value = 0.02
        m.surface_render_method = 'BLENDED'
    if 'carpaint' in name:
        b.inputs['Metallic'].default_value = 0.6
        b.inputs['Roughness'].default_value = 0.25
        b.inputs['Coat Weight'].default_value = 1.0
    return m


def import_kn5(path, tex_dir, link_to=None, with_materials=True, skip=None):
    kn = read_kn5(path)
    nodes = kn['nodes']
    tex_path = extract_textures(kn, tex_dir)
    mats = [preview_material(km, tex_path) for km in kn['materials']] if with_materials else []
    coll = link_to or bpy.context.scene.collection
    meshes, dummies, by_name = [], {}, {}
    active = []
    for i, nd in enumerate(nodes):
        par_active = True if nd['parent'] < 0 else active[nd['parent']]
        active.append(par_active and nd['active'])
        p = path_of(nodes, i)
        by_name.setdefault(nd['name'], []).append(p)
        W = nd['world']
        if nd['type'] == 1:
            key = p
            n = 1
            while key in dummies:       # sibling nodes may share a name
                n += 1
                key = f'{p}#{n}'
            dummies[key] = {'index': i, 'name': nd['name'], 'origin': to_vehicle(W[3, :3]), 'axes': to_vehicle(W[:3, :3]), 'active': active[i]}
            continue
        if skip is not None and skip(p, nd):
            continue
        pos = np.c_[nd['pos'].astype(np.float64), np.ones(len(nd['pos']))] @ W
        pos = to_vehicle(pos[:, :3])
        A = W[:3, :3]
        try:
            NT = np.linalg.inv(A).T          # normals: inverse transpose (row-vector form: n @ inv(A).T)
        except np.linalg.LinAlgError:
            NT = A
        nrm = to_vehicle(nd['nrm'].astype(np.float64) @ NT)
        ln = np.linalg.norm(nrm, axis=1, keepdims=True)
        nrm = nrm / np.where(ln < 1e-12, 1.0, ln)
        idx = nd['idx'].astype(np.int32)[: (len(nd['idx']) // 3) * 3].reshape(-1, 3)
        if len(idx) == 0:
            continue
        # winding: follow the authored normals
        a, b_, c = pos[idx[:, 0]], pos[idx[:, 1]], pos[idx[:, 2]]
        fn = np.cross(b_ - a, c - a)
        vn = nrm[idx[:, 0]] + nrm[idx[:, 1]] + nrm[idx[:, 2]]
        agree = float((np.einsum('ij,ij->i', fn, vn)).sum())
        flipped = agree < 0
        if flipped:
            idx = idx[:, [0, 2, 1]]
        me = bpy.data.meshes.new(nd['name'])
        me.vertices.add(len(pos))
        me.vertices.foreach_set('co', pos.astype(np.float32).ravel())
        me.loops.add(idx.size)
        me.loops.foreach_set('vertex_index', idx.ravel())
        me.polygons.add(len(idx))
        me.polygons.foreach_set('loop_start', np.arange(0, idx.size, 3, dtype=np.int32))
        me.polygons.foreach_set('loop_total', np.full(len(idx), 3, dtype=np.int32))
        uv = me.uv_layers.new(name='UVMap')
        uvs = nd['uv'].astype(np.float32)[idx.ravel()].copy()
        uvs[:, 1] = 1.0 - uvs[:, 1]
        uv.data.foreach_set('uv', uvs.ravel())
        me.update()
        nv_before = len(me.vertices)
        me.validate(clean_customdata=False)
        if len(me.vertices) == nv_before and len(me.polygons) > 0:
            me.polygons.foreach_set('use_smooth', np.ones(len(me.polygons), dtype=bool))
            me.normals_split_custom_set_from_vertices(nrm.astype(np.float32).tolist())
        km = kn['materials'][nd['material']] if 0 <= nd['material'] < len(kn['materials']) else None
        if with_materials and km is not None:
            me.materials.append(mats[nd['material']])
        o = bpy.data.objects.new(nd['name'], me)
        coll.objects.link(o)
        o['kn5_path'] = p
        o['kn5_material'] = km['name'] if km else ''
        meshes.append({'obj': o, 'index': i, 'name': nd['name'], 'path': p, 'material': km['name'] if km else '',
                       'tris': len(me.polygons), 'active': active[i], 'renderable': bool(nd.get('renderable', True)),
                       'transparent': bool(nd.get('transparent', False)), 'flipped': flipped})
    return {'kn': kn, 'meshes': meshes, 'dummies': dummies, 'by_name': by_name, 'tex_path': tex_path, 'materials': mats}
