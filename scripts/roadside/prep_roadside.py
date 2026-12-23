"""
Prepares the roadside buildings and props (houses, barn, chapels, boathouse, jetty, lamps, poles,
walls, fences, farm and garden things) for the game.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/roadside/prep_roadside.py -- [--only chalet,house-a] [--preview] [--out public/assets/roadside]

The source files are only read (glTF import); nothing in them is run. Sources: the Objaverse 1.0
mirror on Hugging Face (work/roadside/dl/<uid>/, work/scout/models/dl/<uid>/) and Poly Haven
(work/roadside/ph/<id>/); provenance in public/assets/LICENSES.md.

Each asset becomes public/assets/roadside/<key>.glb with two meshes:
  <key>-lod0   the near model, metres, glTF frame: +Y up, its FRONT (door, the side that faces the
               road) toward +Z, origin on the ground in the middle of its footprint (y = 0 is where
               the ground meets the front; a building's plinth below that is the game's)
  <key>-lod1   the far model: the same, decimated, same material
and ONE material: base colour (the source's own maps, or an atlas baked from all of them), normal
map, and for buildings a window mask as the emissive map (1 = window glass, 0 = wall): the game
lights the windows at night with it.
work/roadside/prep/catalogue.json lists per key: size, triangles per level, materials, bake.
With --preview, work/roadside/prep/<key>-{front,side,back34}.png are rendered beside a 1.8 m figure.
"""
import json
import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


OUT_DIR = os.path.join(ROOT, arg('--out', 'public/assets/roadside'))
PREP = os.path.join(ROOT, 'work/roadside/prep')
ONLY = set(arg('--only', '').split(',')) - {''}
PREVIEW = '--preview' in ARGS
NO_EXPORT = '--no-export' in ARGS
HDR = os.path.join(ROOT, 'work/scout/polyhaven/downloads/hdr-1k/kloofendal_48d_partly_cloudy_puresky/kloofendal_48d_partly_cloudy_puresky_1k.hdr')


def src(uid):
    if uid.startswith('ph:'):
        i = uid[3:]
        return os.path.join(ROOT, 'work/roadside/ph', i, i + '_1k.gltf')
    for d in ('work/roadside/dl', 'work/scout/models/dl'):
        p = os.path.join(ROOT, d, uid, uid + '.glb')
        if os.path.exists(p):
            return p
    raise FileNotFoundError(uid)


# turn: degrees about +Z (Blender) applied after import so that the front faces -Y (glTF +Z).
# size: ('height'|'length'|'width'|'scale', value): uniform scale so that the model has that size.
# drop: material names whose faces are removed; below: remove faces wholly below this share of the
# height (scan ground); loose_max: remove loose parts longer than this many metres (after scaling).
# bake: atlas size (multi-material models, or to make a window mask); windows: material names (or
# 'auto') that are window glass; lod1: far triangles; decimate: near triangle target (scans).
CONFIG = {
    # ---------------- buildings
    'chalet': dict(uid='2ac40506a2d74e60be6e9df6657a6367', turn=0, size=('height', 6.9), bake=2048, windows='auto', lod1=500),
    'house-a': dict(uid='a81c9bcf068f47ccb737bead5fac3e0d', turn=-90, size=('height', 9.2), bake=2048, windows=['HouseWindowsAndDoorsAtlas'], lod1=400),
    'house-b': dict(uid='c44f6b63ce494780856947d6c337aa0d', turn=-90, size=('height', 7.4), bake=2048, windows=['HouseWindowsAndDoorsAtlas'], lod1=400),
    'house-c': dict(uid='ebdc29841f4d4b1fbc3d63c841a0a48a', turn=-90, size=('height', 7.0), bake=2048, windows=['HouseWindowsAndDoorsAtlas'], lod1=400),
    'house-d': dict(uid='e70c4aebc911429ba9a894b38146892c', turn=0, size=('height', 7.6), drop=['ground'], bake=2048, windows=['windows'], lod1=600),
    # not shipped (round 4): its painted decay and blank white windows read as a cartoon next to the others
    # 'house-it': dict(uid='4c0c8c1244b84e3b97288867f47f5f04', turn=0, size=('height', 8.6), bake=2048, windows='auto-names', lod1=1200),
    'barn': dict(uid='5e59322d38d445ada354967ef5932abf', turn=0, size=('height', 9.0), drop_flat_below=0.12, bake=2048, windows=None, lod1=900),
    'chapel': dict(uid='bb4098bdeec84cfbaf0476540662dd37', turn=0, size=('length', 17.0), decimate=16000, lod1=1500),
    'kapelle': dict(uid='47027db9cda04e6dac356ed171928b36', turn=0, size=('height', 5.6), below=0.035, decimate=9000, lod1=700),
    'boathouse': dict(uid='c9abdda79db9485ab50ae35a92d1ce6a', turn=0, size=('height', 6.5), bake=2048, windows=None, lod1=800),
    'jetty': dict(uid='3c21842960a74452a13609a584f38762', turn=0, size=('length', 14.0), lod1=900),
    'busstop': dict(texmax=512, uid='ffcf2f95eb1f4005a6e7555c2b6739c3', turn=180, size=('height', 2.75), lod1=300),
    # ---------------- props
    'lamp': dict(uid='6881aa1e84b047d79860fa9297e05e22', turn=0, size=('height', 4.6), decimate=2600, bake=1024, windows=['light'], lod1=300),
    'pole': dict(uid='001a960897dd46c9a6a439e5fb1167f8', turn=0, size=('scale', 1.0), near_tallest=2.2, decimate=1800, lod1=240),
    'wall': dict(uid='238c2af61ece44d5869a766d13764bfa', turn=0, size=('length', 4.0), decimate=1400, lod1=160),
    'fence': dict(texmax=512, uid='1f4b998025224824a2a63875baad08a8', turn=0, size=('height', 1.15), lod1=120),
    'gate': dict(texmax=512, uid='b8fa672cbd60481fad6be5b686d77d0f', turn=0, size=('height', 3.1), lod1=150),
    'tractor': dict(texmax=512, uid='1b258bcc01bf4ed0935ef73e80442c30', turn=0, size=('length', 3.6), lod1=500),
    'hay': dict(texmax=512, uid='6b775049e57e4d9da87977905493ebfb', turn=0, size=('height', 1.5), lod1=300),
    'bench': dict(texmax=512, uid='6eef6bec8b4b41e680082690e19b221f', turn=0, size=('length', 1.8), lod1=200),
    'picnic': dict(texmax=512, uid='6856c37e6f88401f8d5c689428e536e3', turn=0, size=('length', 1.9), lod1=120),
    'parasol': dict(texmax=512, uid='d6c9705a4f8e421ea473196ab9910088', turn=0, size=('height', 2.5), lod1=200),
    'shrine': dict(texmax=512, uid='34804b9ead4c46aea0cc33c07ee59824', turn=0, size=('height', 2.3), decimate=4000, lod1=300),
    'bin': dict(texmax=512, uid='81e273d7b3fe438a89a7a25dd0903b07', turn=0, size=('height', 1.07), decimate=600, bake=512, windows=None, lod1=120),
    'chair': dict(texmax=512, uid='ph:plastic_monobloc_chair_01', turn=0, size=('height', 0.82), decimate=700, lod1=120),
    'table': dict(texmax=512, uid='ph:WoodenTable_02', turn=0, size=('height', 0.76), lod1=120),
    'planter': dict(texmax=512, uid='ph:planter_box_01', turn=0, size=('scale', 1.0), decimate=900, lod1=150),
    'potplant': dict(texmax=512, uid='ph:potted_plant_04', turn=0, size=('scale', 1.0), decimate=700, lod1=120),
}


def log(*a):
    print('[roadside]', *a, flush=True)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_glb(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    objs = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in objs if o.type == 'MESH']
    # skinned meshes: drop the skin (the rest pose is the model); helper meshes without a material
    # (bone shapes) go when there are real ones
    for o in meshes:
        for m in [m for m in o.modifiers if m.type == 'ARMATURE']:
            o.modifiers.remove(m)
    real = [o for o in meshes if any(m is not None for m in o.data.materials)]
    if real and len(real) < len(meshes):
        for o in meshes:
            if o not in real:
                bpy.data.objects.remove(o, do_unlink=True)
        meshes = real
        objs = [o for o in bpy.data.objects if o not in before]
    # bake every transform into the meshes and drop the hierarchy
    for o in meshes:
        mw = o.matrix_world.copy()
        o.parent = None
        o.matrix_world = mw
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for o in objs:
        if o.type != 'MESH':
            bpy.data.objects.remove(o, do_unlink=True)
    if len(meshes) > 1:
        bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = 'model'
    return ob


def bounds(ob):
    vs = [ob.matrix_world @ v.co for v in ob.data.vertices]
    lo = Vector((min(v.x for v in vs), min(v.y for v in vs), min(v.z for v in vs)))
    hi = Vector((max(v.x for v in vs), max(v.y for v in vs), max(v.z for v in vs)))
    return lo, hi


def tri_count(ob):
    ob.data.calc_loop_triangles()
    return len(ob.data.loop_triangles)


def remove_faces(ob, keep):
    """Removes every face for which keep(face, bm) is False."""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    gone = [f for f in bm.faces if not keep(f)]
    bmesh.ops.delete(bm, geom=gone, context='FACES')
    loose = [v for v in bm.verts if not v.link_faces]
    bmesh.ops.delete(bm, geom=loose, context='VERTS')
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()
    return len(gone)


def drop_materials(ob, names):
    idx = {i for i, m in enumerate(ob.data.materials) if m and any(m.name.startswith(n) for n in names)}
    n = remove_faces(ob, lambda f: f.material_index not in idx)
    log('dropped', n, 'faces of', names)


def drop_loose_long(ob, max_len):
    """Removes loose parts (islands) longer than max_len (wires, ground strips)."""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bm.verts.ensure_lookup_table()
    seen = set()
    remove = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack, part = [v], []
        seen.add(v.index)
        while stack:
            a = stack.pop()
            part.append(a)
            for e in a.link_edges:
                b = e.other_vert(a)
                if b.index not in seen:
                    seen.add(b.index)
                    stack.append(b)
        xs = [p.co.x for p in part]; ys = [p.co.y for p in part]; zs = [p.co.z for p in part]
        span = max(max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs))
        if span > max_len:
            remove.extend(part)
    bmesh.ops.delete(bm, geom=list({v: 1 for v in remove}.keys()), context='VERTS')
    bm.to_mesh(ob.data)
    bm.free()
    log('dropped loose parts longer than', max_len, 'm:', len(remove), 'vertices')


def keep_near_tallest(ob, reach):
    """Keeps the tallest loose part (a pole) and the parts within `reach` metres of it in plan."""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bm.verts.ensure_lookup_table()
    seen, parts = set(), []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack, part = [v], []
        seen.add(v.index)
        while stack:
            a = stack.pop()
            part.append(a)
            for e in a.link_edges:
                b = e.other_vert(a)
                if b.index not in seen:
                    seen.add(b.index)
                    stack.append(b)
        parts.append(part)
    def box(p):
        xs = [q.co.x for q in p]; ys = [q.co.y for q in p]; zs = [q.co.z for q in p]
        return min(xs), max(xs), min(ys), max(ys), min(zs), max(zs)
    boxes = [box(p) for p in parts]
    t = max(range(len(parts)), key=lambda i: boxes[i][5] - boxes[i][4])
    tx, ty = (boxes[t][0] + boxes[t][1]) / 2, (boxes[t][2] + boxes[t][3]) / 2
    remove = []
    for p, b in zip(parts, boxes):
        cx, cy = (b[0] + b[1]) / 2, (b[2] + b[3]) / 2
        if math.hypot(cx - tx, cy - ty) > reach or max(b[1] - b[0], b[3] - b[2]) > reach * 2:
            remove.extend(p)
    bmesh.ops.delete(bm, geom=remove, context='VERTS')
    bm.to_mesh(ob.data)
    bm.free()
    log('kept the tallest part and', len(parts) - 1, 'others near it; removed', len(remove), 'vertices')


def normalise(ob, cfg):
    """Turn, scale and set down: front toward -Y, origin on the ground in the middle of the footprint."""
    if cfg.get('turn'):
        ob.data.transform(Matrix.Rotation(math.radians(cfg['turn']), 4, 'Z'))
    lo, hi = bounds(ob)
    size = hi - lo
    kind, value = cfg['size']
    s = value if kind == 'scale' else value / {'height': size.z, 'length': max(size.x, size.y), 'width': min(size.x, size.y)}[kind]
    ob.data.transform(Matrix.Scale(s, 4))
    lo, hi = bounds(ob)
    centre = (lo + hi) / 2
    ob.data.transform(Matrix.Translation(Vector((-centre.x, -centre.y, -lo.z))))
    ob.data.update()
    return s


def decimate(ob, target):
    t = tri_count(ob)
    if t <= target:
        return t
    # scans come as triangle soup in places: weld first, so the collapse can work across the seams
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0015)
    bm.to_mesh(ob.data)
    bm.free()
    t = tri_count(ob)
    m = ob.modifiers.new('dec', 'DECIMATE')
    m.decimate_type = 'COLLAPSE'
    m.ratio = target / t
    m.use_collapse_triangulate = True
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.modifier_apply(modifier=m.name)
    return tri_count(ob)


def principled(mat):
    if not mat or not mat.use_nodes:
        return None
    for n in mat.node_tree.nodes:
        if n.type == 'BSDF_PRINCIPLED':
            return n
    return None


def window_mask_node(mat, mode):
    """An emission strength for the window-mask bake: 1 on glass, 0 elsewhere, 0..1 for 'auto'."""
    nt = mat.node_tree
    bsdf = principled(mat)
    if bsdf is None:
        return None
    if mode == 'all':
        v = nt.nodes.new('ShaderNodeValue'); v.outputs[0].default_value = 1.0
        return v.outputs[0]
    if mode == 'alpha':
        a = bsdf.inputs['Alpha']
        inv = nt.nodes.new('ShaderNodeMath'); inv.operation = 'SUBTRACT'; inv.inputs[0].default_value = 1.0
        if a.is_linked:
            nt.links.new(a.links[0].from_socket, inv.inputs[1])
        else:
            inv.inputs[1].default_value = a.default_value
        return inv.outputs[0]
    colour = bsdf.inputs['Base Color']
    src_socket = colour.links[0].from_socket if colour.is_linked else None
    if src_socket is None:
        v = nt.nodes.new('ShaderNodeValue'); v.outputs[0].default_value = 0.0
        return v.outputs[0]
    # glass is dark and nearly grey; timber is dark and brown, plaster is light: dark & unsaturated
    sep = nt.nodes.new('ShaderNodeSeparateColor'); sep.mode = 'HSV'
    nt.links.new(src_socket, sep.inputs[0])
    dark = nt.nodes.new('ShaderNodeMapRange'); dark.inputs['From Min'].default_value = 0.42; dark.inputs['From Max'].default_value = 0.22
    nt.links.new(sep.outputs[2], dark.inputs['Value'])
    grey = nt.nodes.new('ShaderNodeMapRange'); grey.inputs['From Min'].default_value = 0.45; grey.inputs['From Max'].default_value = 0.2
    nt.links.new(sep.outputs[1], grey.inputs['Value'])
    mul = nt.nodes.new('ShaderNodeMath'); mul.operation = 'MULTIPLY'
    nt.links.new(dark.outputs[0], mul.inputs[0]); nt.links.new(grey.outputs[0], mul.inputs[1])
    # walls only: faces that stand upright
    geo = nt.nodes.new('ShaderNodeNewGeometry')
    sepn = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(geo.outputs['True Normal'], sepn.inputs[0])
    up = nt.nodes.new('ShaderNodeMath'); up.operation = 'ABSOLUTE'
    nt.links.new(sepn.outputs[2], up.inputs[0])
    upright = nt.nodes.new('ShaderNodeMapRange'); upright.inputs['From Min'].default_value = 0.35; upright.inputs['From Max'].default_value = 0.15
    nt.links.new(up.outputs[0], upright.inputs['Value'])
    mul2 = nt.nodes.new('ShaderNodeMath'); mul2.operation = 'MULTIPLY'
    nt.links.new(mul.outputs[0], mul2.inputs[0]); nt.links.new(upright.outputs[0], mul2.inputs[1])
    return mul2.outputs[0]


def bake_atlas(ob, key, size, windows):
    """Bakes every material of the object into one atlas: colour, normal, window mask."""
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 4
    scene.render.bake.margin = 6
    me = ob.data
    # a fresh texture layout for the atlas
    atlas_uv = me.uv_layers.new(name='atlas')
    me.uv_layers.active = atlas_uv
    bpy.context.view_layer.objects.active = ob
    ob.select_set(True)
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.003, area_weight=0.0, correct_aspect=True, scale_to_bounds=False)
    bpy.ops.object.mode_set(mode='OBJECT')
    images = {}
    for kind in ('colour', 'normal', 'mask'):
        img = bpy.data.images.new(f'{key}-{kind}', size, size, alpha=False, float_buffer=(kind == 'normal'))
        img.colorspace_settings.name = 'sRGB' if kind == 'colour' else 'Non-Color'
        images[kind] = img
    mats = [m for m in me.materials if m]
    for m in mats:
        if not m.use_nodes:
            m.use_nodes = True
    # see-through glass bakes as dark glass, not as the white of its colour map; and it is a window
    glassy = set()
    for m in mats:
        b = principled(m)
        if b is None:
            continue
        a = b.inputs['Alpha']
        col = b.inputs['Base Color']
        if not a.is_linked and a.default_value > 0.98:
            continue
        nt = m.node_tree
        glass = (0.055, 0.07, 0.08, 1.0)
        mix = nt.nodes.new('ShaderNodeMix'); mix.data_type = 'RGBA'
        mix.inputs['A'].default_value = glass
        if col.is_linked:
            nt.links.new(col.links[0].from_socket, mix.inputs['B'])
        else:
            mix.inputs['B'].default_value = col.default_value
        if a.is_linked:
            nt.links.new(a.links[0].from_socket, mix.inputs['Factor'])
        else:
            mix.inputs['Factor'].default_value = a.default_value
        nt.links.new(mix.outputs['Result'], col)
        glassy.add(m.name)
        log(key, 'glass material', m.name)
    # every material bakes into the same image: the active image node of each
    def target(img):
        for m in mats:
            nt = m.node_tree
            n = nt.nodes.get('bake_target') or nt.nodes.new('ShaderNodeTexImage')
            n.name = 'bake_target'
            n.image = img
            n.select = True
            nt.nodes.active = n
    target(images['colour'])
    bpy.ops.object.bake(type='DIFFUSE', pass_filter={'COLOR'}, margin=6, use_clear=True, uv_layer='atlas')
    target(images['normal'])
    bpy.ops.object.bake(type='NORMAL', normal_space='TANGENT', margin=6, use_clear=True, uv_layer='atlas')
    has_windows = False
    if windows:
        for m in mats:
            bsdf = principled(m)
            if bsdf is None:
                continue
            if m.name in glassy:
                mode = 'alpha'
            elif windows == 'auto':
                mode = 'auto'
            elif windows == 'auto-names':
                mode = 'auto' if any(w in m.name.lower() for w in ('window', 'glass')) else None
            else:
                mode = 'auto' if m.name in windows else None
                if m.name in windows and 'light' in m.name.lower():
                    mode = 'all'
            sock = window_mask_node(m, mode) if mode else None
            em_col = bsdf.inputs.get('Emission Color') or bsdf.inputs.get('Emission')
            em_str = bsdf.inputs.get('Emission Strength')
            for l in list(em_col.links):
                m.node_tree.links.remove(l)
            em_col.default_value = (1, 1, 1, 1)
            if sock is not None:
                m.node_tree.links.new(sock, em_str)
                has_windows = True
            else:
                for l in list(em_str.links):
                    m.node_tree.links.remove(l)
                em_str.default_value = 0.0
        if has_windows:
            target(images['mask'])
            bpy.ops.object.bake(type='EMIT', margin=6, use_clear=True, uv_layer='atlas')
    # one material from the atlas
    mat = bpy.data.materials.new(key)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = principled(mat)
    tc = nt.nodes.new('ShaderNodeTexImage'); tc.image = images['colour']
    nt.links.new(tc.outputs['Color'], bsdf.inputs['Base Color'])
    tn = nt.nodes.new('ShaderNodeTexImage'); tn.image = images['normal']
    nm = nt.nodes.new('ShaderNodeNormalMap')
    nt.links.new(tn.outputs['Color'], nm.inputs['Color'])
    nt.links.new(nm.outputs['Normal'], bsdf.inputs['Normal'])
    bsdf.inputs['Roughness'].default_value = 0.85
    bsdf.inputs['Metallic'].default_value = 0.0
    if has_windows:
        tm = nt.nodes.new('ShaderNodeTexImage'); tm.image = images['mask']
        nt.links.new(tm.outputs['Color'], bsdf.inputs['Emission Color'])
        bsdf.inputs['Emission Strength'].default_value = 1.0
    me.materials.clear()
    me.materials.append(mat)
    for p in me.polygons:
        p.material_index = 0
    # keep only the atlas layout
    for uv in [u for u in me.uv_layers if u.name != 'atlas']:
        me.uv_layers.remove(uv)
    # pack the baked images so the exporter writes them
    for img in images.values():
        img.pack()
    return has_windows


def simplify_materials(ob):
    """Unbaked models: keep base colour and normal maps only (no emission, no transmission, no
    metal/roughness or occlusion maps: the game sets those per kind)."""
    for m in ob.data.materials:
        b = principled(m)
        if b is None:
            continue
        for name, value in (('Metallic', 0.0), ('Roughness', 0.78)):
            i = b.inputs[name]
            for l in list(i.links):
                m.node_tree.links.remove(l)
            i.default_value = value
        for n in list(m.node_tree.nodes):
            if n.type == 'GROUP' and n.node_tree and 'gltf' in n.node_tree.name.lower():
                m.node_tree.nodes.remove(n)
        em = b.inputs.get('Emission Strength')
        if em is not None and not em.is_linked:
            em.default_value = 0.0
        for name in ('Transmission Weight', 'Specular IOR Level'):
            i = b.inputs.get(name)
            if i is not None and not i.is_linked and name.startswith('Transmission'):
                i.default_value = 0.0


def far_copy(ob, target):
    far = ob.copy()
    far.data = ob.data.copy()
    bpy.context.scene.collection.objects.link(far)
    n = decimate(far, target)
    return far, n


def preview(key, ob):
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x, scene.render.resolution_y = 640, 420
    scene.view_settings.view_transform = 'AgX'
    if scene.world is None:
        w = bpy.data.worlds.new('w'); scene.world = w; w.use_nodes = True
        env = w.node_tree.nodes.new('ShaderNodeTexEnvironment')
        if os.path.exists(HDR):
            env.image = bpy.data.images.load(HDR)
        w.node_tree.links.new(env.outputs['Color'], w.node_tree.nodes['Background'].inputs['Color'])
        sun = bpy.data.lights.new('sun', 'SUN'); sun.energy = 3.0
        so = bpy.data.objects.new('sun', sun); so.rotation_euler = (math.radians(50), 0, math.radians(-35))
        scene.collection.objects.link(so)
    lo, hi = bounds(ob)
    size = hi - lo
    # a 1.8 m figure 1 m in front of the front face, at the left corner
    bpy.ops.mesh.primitive_cylinder_add(radius=0.22, depth=1.8, location=(lo.x + 0.6, lo.y - 1.0, 0.9))
    fig = bpy.context.active_object
    fm = bpy.data.materials.new('fig'); fm.diffuse_color = (0.8, 0.1, 0.1, 1)
    fm.use_nodes = True; principled(fm).inputs['Base Color'].default_value = (0.8, 0.1, 0.1, 1)
    fig.data.materials.append(fm)
    bpy.ops.mesh.primitive_plane_add(size=max(size.x, size.y) * 6 + 10, location=(0, 0, -0.001))
    plane = bpy.context.active_object
    pm = bpy.data.materials.new('ground'); pm.use_nodes = True; principled(pm).inputs['Base Color'].default_value = (0.18, 0.2, 0.14, 1)
    plane.data.materials.append(pm)
    cam_data = bpy.data.cameras.new('cam'); cam_data.lens = 32
    cam = bpy.data.objects.new('cam', cam_data); scene.collection.objects.link(cam); scene.camera = cam
    r = max(size.x, size.y, size.z) * 1.6 + 2.5
    cam_data.clip_start = 0.05; cam_data.clip_end = r * 10
    centre = Vector((0, 0, size.z * 0.45))
    for tag, az, el in (('front', -90, 0.18), ('side', 0, 0.18), ('back34', 135, 0.45)):
        a = math.radians(az)
        cam.location = centre + Vector((math.cos(a) * r, math.sin(a) * r, r * el))
        cam.rotation_euler = (centre - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(PREP, f'{key}-{tag}.png')
        bpy.ops.render.render(write_still=True)
    bpy.data.objects.remove(fig, do_unlink=True)
    bpy.data.objects.remove(plane, do_unlink=True)
    bpy.data.objects.remove(cam, do_unlink=True)


def downsize_images(limit):
    for img in bpy.data.images:
        if img.size[0] > limit or img.size[1] > limit:
            k = limit / max(img.size[0], img.size[1])
            img.scale(max(1, int(img.size[0] * k)), max(1, int(img.size[1] * k)))


def base_and_deck(ob):
    """The footprint of what stands on the ground (walls, posts; not the eaves) and the height of
    the largest upward-facing floor (a jetty's deck), glTF frame."""
    lo, hi = bounds(ob)
    h = hi.z - lo.z
    cut = lo.z + min(1.2, 0.3 * h)
    pts = [ob.matrix_world @ v.co for v in ob.data.vertices]
    low = [p for p in pts if p.z <= cut] or pts
    base = [min(p.x for p in low), -max(p.y for p in low), max(p.x for p in low), -min(p.y for p in low)]
    areas = {}
    for f in ob.data.polygons:
        if f.normal.z > 0.95:
            z = round((ob.matrix_world @ f.center).z, 1)
            areas[z] = areas.get(z, 0.0) + f.area
    deck = max(areas.items(), key=lambda kv: kv[1])[0] if areas else 0.0
    return [round(v, 3) for v in base], round(deck, 2)


def export(key, objs):
    out = os.path.join(OUT_DIR, key + '.glb')
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
    kw = dict(filepath=out, export_format='GLB', use_selection=True, export_yup=True, export_apply=False,
              export_texcoords=True, export_normals=True, export_tangents=False, export_materials='EXPORT',
              export_cameras=False, export_lights=False, export_animations=False, export_extras=False,
              export_vertex_color='NONE', export_attributes=False, export_skins=False, export_morph=False,
              export_image_format='WEBP', export_image_quality=84, export_meshopt_compression_enable=True)
    kw = {k: v for k, v in kw.items() if k in props}
    bpy.ops.export_scene.gltf(**kw)
    return os.path.getsize(out)


def prepare(key, cfg):
    reset()
    ob = import_glb(src(cfg['uid']))
    t0 = tri_count(ob)
    if cfg.get('drop'):
        drop_materials(ob, cfg['drop'])
    if cfg.get('below') or cfg.get('drop_flat_below'):
        lo, hi = bounds(ob)
        h = hi.z - lo.z
        if cfg.get('below'):
            cut = lo.z + h * cfg['below']
            n = remove_faces(ob, lambda f: max((ob.matrix_world @ v.co).z for v in f.verts) > cut)
            log(key, 'removed', n, 'ground faces below', round(cut, 3))
        else:
            cut = lo.z + h * cfg['drop_flat_below']
            n = remove_faces(ob, lambda f: not (max((ob.matrix_world @ v.co).z for v in f.verts) < cut and abs(f.normal.z) > 0.9 and f.calc_area() > 0.0))
            log(key, 'removed', n, 'flat ground faces below', round(cut, 3))
    s = normalise(ob, cfg)
    if cfg.get('loose_max'):
        drop_loose_long(ob, cfg['loose_max'])
        normalise(ob, dict(cfg, size=('scale', 1.0), turn=0))
    if cfg.get('near_tallest'):
        keep_near_tallest(ob, cfg['near_tallest'])
        normalise(ob, dict(cfg, size=('scale', 1.0), turn=0))
    if cfg.get('decimate'):
        decimate(ob, cfg['decimate'])
    windows = False
    nmat = len([m for m in ob.data.materials if m])
    if cfg.get('bake'):
        windows = bake_atlas(ob, key, cfg['bake'], cfg.get('windows'))
    else:
        simplify_materials(ob)
    ob.name = f'{key}-lod0'
    ob.data.name = f'{key}-lod0'
    t_near = tri_count(ob)
    far, t_far = far_copy(ob, cfg.get('lod1', max(200, t_near // 8)))
    far.name = f'{key}-lod1'
    far.data.name = f'{key}-lod1'
    lo, hi = bounds(ob)
    base, deck = base_and_deck(ob)
    downsize_images(cfg.get('texmax', 1024 if not cfg.get('bake') else cfg['bake']))
    info = dict(key=key, base=base, deck=deck, uid=cfg['uid'], scale=round(s, 6), sourceTriangles=t0, triangles=[t_near, t_far], sourceMaterials=nmat,
                baked=bool(cfg.get('bake')), windows=windows,
                size=[round(hi.x - lo.x, 3), round(hi.z - lo.z, 3), round(hi.y - lo.y, 3)],
                min=[round(lo.x, 3), round(lo.z, 3), round(-hi.y, 3)], max=[round(hi.x, 3), round(hi.z, 3), round(-lo.y, 3)])
    if PREVIEW:
        far.hide_render = True
        preview(key, ob)
        far.hide_render = False
    if not NO_EXPORT:
        info['bytes'] = export(key, [ob, far])
    log(key, json.dumps(info))
    return info


os.makedirs(OUT_DIR, exist_ok=True)
os.makedirs(PREP, exist_ok=True)
cat_path = os.path.join(PREP, 'catalogue.json')
catalogue = json.load(open(cat_path)) if os.path.exists(cat_path) else {}
for key, cfg in CONFIG.items():
    if ONLY and key not in ONLY:
        continue
    try:
        catalogue[key] = prepare(key, cfg)
    except Exception as e:  # report and go on with the next one
        import traceback
        traceback.print_exc()
        log(key, 'FAILED', e)
    with open(cat_path, 'w') as f:
        json.dump(catalogue, f, indent=1)
