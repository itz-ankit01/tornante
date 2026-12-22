"""
Prepares the five traffic vehicles of the asset plan (work/scout/asset-plan.json, keys traffic-*)
for the game and writes public/assets/traffic/<key>.glb plus public/assets/traffic/traffic.json.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/traffic/prep_traffic.py -- [--only hatch,van] [--out public/assets/traffic]

The source files are only read (glTF import); nothing in them is run.

What each output holds (glTF frame: +X forward, +Y up, +Z right, metres; origin on the ground
under the middle of the wheelbase):
  * paint      the body colour: untinted where the source paint is a flat colour, or the source's
               own texture with a paint mask in its alpha (1 = paint) where the paint is painted
               into a texture. The game tints it per car.
  * trim       every other opaque part, its colour baked into vertex colours (alpha = roughness)
  * chrome     the same for metallic parts (if the source has any)
  * glass      the windows (one material)
  * lamp_<n>   the lamps: one mesh per lamp texture, or vertex colours. The game lights a lamp by
               its colour and side: white or yellow in front = headlight, red at the rear = tail and
               brake, amber = indicator, white at the rear = reverse.
  * wheel      ONE wheel (the front left), centred on its hub, axle along Z; the game draws it four
               times (the right-hand pair turned 180 degrees about Y) and spins and steers it.
  * far        the whole car, wheels included, decimated to about 1.5k triangles in one mesh with
               vertex colours (alpha: 1 = paint, 0.5 = lamp, 0 = other): the far level of detail.
  * hub_FL/FR/RL/RR empties at the wheel centres.
traffic.json gives per vehicle: file, length/width/height, wheelbase, track, wheel radius, hub
positions, paint reference colour, mass, triangles per part, and the provenance line.
"""
import json
import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


OUT_DIR = os.path.abspath(os.path.join(ROOT, arg('--out', 'public/assets/traffic')))
ONLY = set(arg('--only', '').split(',')) - {''}
DL = os.path.join(ROOT, 'work/scout/models/dl')

# --------------------------------------------------------------------------------------------
# The vehicles. Material names are the source files' own.
#   forward: the source's forward axis in Blender's frame after import
#   length:  real length, metres (the model is scaled uniformly to it)
#   paint:   body-colour materials; paint_ref: the paint's sRGB colour in a painted texture
#   lamps:   lamp materials; lamp_tex: lamps cut out of a painted texture by colour and place
#   wheel:   materials of the wheels (tyre, rim, disc); hub: materials that find the hub centres
#   keep_tex: textured trims kept textured (everything else is baked into vertex colours)
#   drop:    materials removed
# --------------------------------------------------------------------------------------------
VEHICLES = {
    'hatch': dict(
        uid='f57b9138ff96450e8d359304b15fc3de', forward='-x', length=3.85, mass=1060,
        paint=['T188S_body'], glass=['T188S_glass'], lamps=['T188S_backlights', 'T188S_headlights'],
        wheel=['T188S_rim_colour', 'T188S_tier_1t', 'T188S_brakes_1s'], hub=['T188S_tier_1t'],
        keep_tex=[], drop=[], interior=['T188S_ucb_interior'],
        provenance='Fiat Punto mk2 - Low poly model | Daniel Zhabotinsky | https://sketchfab.com/3d-models/f57b9138ff96450e8d359304b15fc3de | by',
    ),
    'estate': dict(
        uid='2f6aea1435bd4ad093146c019c8e0fb6', forward='-y', length=4.48, mass=1450,
        paint=['hull.001'], paint_ref=(0.047, 0.094, 0.22), glass=['Glass.001'], lamps=[],
        # the tail lamps are painted into the hull's texture: red there, in the rear eighth of the car
        # the tail lamps are painted into the hull's texture (red, in the rear) and so are the
        # headlamps (the light reflectors, either side of the grille, at lamp height)
        lamp_tex=[dict(material='hull.001', colour='red', where='rear'),
                  dict(material='hull.001', colour='light', where='front', z=(0.5, 0.85), side=0.3)],
        wheel=['Car_Rim.001', 'wheel.001'], hub=['wheel.001'],
        keep_tex=['Car_extra_parts.001'], drop=[], interior=['Interior.001'],
        provenance='Audi A4 B5.5 Avant | Tomaso | https://sketchfab.com/3d-models/2f6aea1435bd4ad093146c019c8e0fb6 | by',
    ),
    'saloon': dict(
        uid='1baa016f2c814cd7ace8ea86a927fa4a', forward='-y', length=4.72, mass=1500,
        paint=['Red_paint_metallic'], glass=['Glass'], lamps=['Tail_lights', 'Headlight', 'Orange_plastic', 'Fog_lights'],
        wheel=['Aluminium', 'Rubber'], hub=['Aluminium'],
        keep_tex=['Plate'], drop=['Cutter'], interior=['Interior_1', 'Interior_2', 'Seats'],
        provenance='(Low-poly) BMW E34 (free download) | KrStolorz | https://sketchfab.com/3d-models/1baa016f2c814cd7ace8ea86a927fa4a | by',
    ),
    'van': dict(
        uid='8a651ad182414bb0a8b6c6d8d5bd7c01', forward='-y', length=4.963, mass=2050,
        paint=['varnish'], glass=['glass', 'mirror_left', 'mirror_right'],
        lamps=['back_blinkers', 'blinker_lamps', 'brakelights_red', 'front_lamps', 'rearlights_white'],
        wheel=['black_plastic.001', 'brakes', 'chrome.001', 'metal.001', 'metal_dark', 'wheel_rubber'], hub=['wheel_rubber'],
        keep_tex=[], drop=[], interior=['sits_leather', 'interior', 'panel'],
        # the file leaves the wheel materials a flat light grey: the tyres black, the steel rims grey
        override={'wheel_rubber': (0.018, 0.018, 0.02), 'black_plastic.001': (0.02, 0.02, 0.02), 'metal_dark': (0.04, 0.04, 0.045),
                  'metal.001': (0.42, 0.43, 0.44), 'brakes': (0.12, 0.12, 0.12)},
        provenance='2014 Fiat Ducato | razor24 | https://sketchfab.com/3d-models/8a651ad182414bb0a8b6c6d8d5bd7c01 | by',
    ),
    'suv': dict(
        uid='e0bb09118ab84fe0a0530bd0df2fd74a', forward='-y', length=4.37, mass=1700,
        paint=['Car_Body'], paint_ref=(0.36, 0.337, 0.345), glass=['Glass'], lamps=['Ligths'],
        wheel=['Tire'], hub=['Tire'],
        keep_tex=[], drop=[], interior=[],
        provenance='Range Rover Evoque | minghauLoh | https://sketchfab.com/3d-models/e0bb09118ab84fe0a0530bd0df2fd74a | by',
    ),
}

FAR_TRIANGLES = 1500


def log(*a):
    print('[traffic]', *a, flush=True)


# --------------------------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------------------------
def srgb_to_linear(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


_IMG = {}


def image_array(img):
    key = img.name
    if key not in _IMG:
        w, h = img.size
        a = np.empty(w * h * 4, np.float32)
        img.pixels.foreach_get(a)
        _IMG[key] = a.reshape(h, w, 4)
    return _IMG[key]


def sample(arr, uv):
    h, w = arr.shape[:2]
    x = np.clip((np.mod(uv[:, 0], 1.0) * w).astype(np.int64), 0, w - 1)
    y = np.clip((np.mod(uv[:, 1], 1.0) * h).astype(np.int64), 0, h - 1)
    return arr[y, x]


def upstream_image(socket):
    """The first image texture feeding a socket (through any chain of nodes)."""
    seen = set()
    stack = [socket]
    while stack:
        s = stack.pop()
        for link in s.links:
            n = link.from_node
            if n.name in seen:
                continue
            seen.add(n.name)
            if n.type == 'TEX_IMAGE' and n.image is not None:
                return n
            stack.extend(i for i in n.inputs if i.is_linked)
    return None


def bsdf_of(mat):
    if mat is None or mat.node_tree is None:
        return None
    for n in mat.node_tree.nodes:
        if n.type == 'BSDF_PRINCIPLED':
            return n
    return None


OVERRIDE = {}


def material_info(mat):
    """Base colour (linear rgb), its texture image, metallic, roughness, and their textures."""
    if mat is not None and mat.name in OVERRIDE:
        return dict(color=np.array(OVERRIDE[mat.name]), image=None, metal=0.0, rough=0.7, mr_image=None, alpha=1.0)
    b = bsdf_of(mat)
    info = dict(color=np.array([0.8, 0.8, 0.8]), image=None, metal=0.0, rough=0.5, mr_image=None, alpha=1.0)
    if b is None:
        return info
    info['color'] = np.array(b.inputs['Base Color'].default_value[:3])
    node = upstream_image(b.inputs['Base Color'])
    if node is not None:
        info['image'] = node.image
        info['color'] = np.array([1.0, 1.0, 1.0])
        # a factor multiplied in by the importer (glTF baseColorFactor) sits on a Mix node
        for n in mat.node_tree.nodes:
            if n.type == 'MIX' and n.data_type == 'RGBA' and n.blend_type == 'MULTIPLY':
                for i in n.inputs:
                    if i.type == 'RGBA' and not i.is_linked:
                        info['color'] = np.array(i.default_value[:3])
    info['metal'] = float(b.inputs['Metallic'].default_value)
    info['rough'] = float(b.inputs['Roughness'].default_value)
    info['alpha'] = float(b.inputs['Alpha'].default_value)
    mr = upstream_image(b.inputs['Roughness']) or upstream_image(b.inputs['Metallic'])
    if mr is not None:
        info['mr_image'] = mr.image
    return info


def mat_name(o, index):
    if index < len(o.material_slots) and o.material_slots[index].material is not None:
        return o.material_slots[index].material.name
    return None


def select_only(objs):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]


def subset(src, name, keep_face):
    """A new object holding the faces of `src` for which keep_face(poly) is true."""
    me = src.data.copy()
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    drop = [f for f in bm.faces if not keep_face(f)]
    bmesh.ops.delete(bm, geom=drop, context='FACES')
    bm.to_mesh(me)
    bm.free()
    # drop material slots no face uses
    used = sorted({p.material_index for p in me.polygons})
    if me.polygons:
        remap = {old: new for new, old in enumerate(used)}
        mats = [me.materials[i] for i in used]
        idx = np.empty(len(me.polygons), np.int32)
        me.polygons.foreach_get('material_index', idx)
        me.materials.clear()
        for m in mats:
            me.materials.append(m)
        me.polygons.foreach_set('material_index', np.array([remap[i] for i in idx], np.int32))
    me.update()
    return o


def triangles(o):
    o.data.calc_loop_triangles()
    return len(o.data.loop_triangles)


def loop_arrays(me):
    n = len(me.loops)
    uv = np.zeros((n, 2), np.float32)
    if me.uv_layers.active is not None:
        me.uv_layers.active.data.foreach_get('uv', uv.ravel())
    loop_poly = np.empty(n, np.int64)
    starts = np.empty(len(me.polygons), np.int64)
    totals = np.empty(len(me.polygons), np.int64)
    me.polygons.foreach_get('loop_start', starts)
    me.polygons.foreach_get('loop_total', totals)
    for p in range(len(me.polygons)):
        loop_poly[starts[p]:starts[p] + totals[p]] = p
    mat_idx = np.empty(len(me.polygons), np.int32)
    me.polygons.foreach_get('material_index', mat_idx)
    return uv, loop_poly, mat_idx


def bake_colours(o, alpha_mode='rough', alpha_value=None):
    """
    Per face corner: the material's colour (its texture sampled at the corner's UV, times its
    factor), linear, into a FLOAT_COLOR attribute 'Color'. Alpha: roughness, or a given value.
    Returns per-corner metallic values.
    """
    me = o.data
    uv, loop_poly, mat_idx = loop_arrays(me)
    n = len(me.loops)
    col = np.ones((n, 4), np.float32)
    metal = np.zeros(n, np.float32)
    src = None
    if 'SrcColor' in me.color_attributes:
        src = np.empty(n * 4, np.float32)
        me.color_attributes['SrcColor'].data.foreach_get('color', src)
        src = src.reshape(-1, 4)
    for mi, slot in enumerate(o.material_slots):
        sel = mat_idx[loop_poly] == mi
        if not sel.any():
            continue
        info = material_info(slot.material)
        rgb = np.tile(info['color'], (int(sel.sum()), 1))
        if info['image'] is not None:
            px = sample(image_array(info['image']), uv[sel])
            rgb = srgb_to_linear(px[:, :3]) * info['color']
        rough = np.full(int(sel.sum()), info['rough'])
        met = np.full(int(sel.sum()), info['metal'])
        if info['mr_image'] is not None:
            px = sample(image_array(info['mr_image']), uv[sel])
            rough = px[:, 1] * info['rough'] if info['rough'] > 0 else px[:, 1]
            met = px[:, 2] * info['metal'] if info['metal'] > 0 else px[:, 2]
        if src is not None:
            rgb = rgb * src[sel, :3]
        col[sel, :3] = rgb
        col[sel, 3] = alpha_value if alpha_value is not None else np.clip(rough, 0.04, 1.0)
        metal[sel] = met
    for a in list(me.color_attributes):
        me.color_attributes.remove(a)
    ca = me.color_attributes.new('Color', 'FLOAT_COLOR', 'CORNER')
    ca.data.foreach_set('color', col.ravel())
    me.color_attributes.active_color = ca
    me.color_attributes.render_color_index = 0
    return metal


def flat_material(name, metal, rough, vertex_colour=True, color=(1, 1, 1, 1)):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = bsdf_of(m)
    b.inputs['Metallic'].default_value = metal
    b.inputs['Roughness'].default_value = rough
    b.inputs['Base Color'].default_value = color
    if vertex_colour:
        vc = m.node_tree.nodes.new('ShaderNodeVertexColor')
        vc.layer_name = 'Color'
        m.node_tree.links.new(vc.outputs['Color'], b.inputs['Base Color'])
    return m


def set_single_material(o, mat):
    o.data.materials.clear()
    o.data.materials.append(mat)
    idx = np.zeros(len(o.data.polygons), np.int32)
    o.data.polygons.foreach_set('material_index', idx)


def downsize(img, limit):
    w, h = img.size
    if max(w, h) > limit:
        s = limit / max(w, h)
        img.scale(max(1, int(w * s)), max(1, int(h * s)))
        _IMG.pop(img.name, None)


def decimated(o, target):
    tris = triangles(o)
    if tris <= target:
        return o
    mod = o.modifiers.new('dec', 'DECIMATE')
    mod.decimate_type = 'COLLAPSE'
    mod.ratio = max(0.01, target / tris)
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(o.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    o.modifiers.remove(mod)
    old = o.data
    o.data = me
    bpy.data.meshes.remove(old)
    return o


def far_wheels(hubs, radius):
    """Four plain wheels for the far level: a dark tyre with a grey wheel face, 12 sides each."""
    bm = bmesh.new()
    width = radius * 0.7
    for q, h in hubs.items():
        ret = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=12, radius1=radius, radius2=radius, depth=width,
                                    matrix=Matrix.Translation(Vector((float(h[0]), float(h[1]), float(h[2])))) @ Matrix.Rotation(math.pi / 2, 4, 'X'))
    me = bpy.data.meshes.new('far_wheels')
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new('far_wheels', me)
    bpy.context.scene.collection.objects.link(o)
    o.data.materials.append(flat_material('far_wheel', 0.0, 0.8))
    col = np.empty((len(me.loops), 4), np.float32)
    for p in me.polygons:
        # the caps face along the axle (Blender Y): the wheel's face; the rest is tread
        c = (0.07, 0.07, 0.075, 0.0) if abs(p.normal.y) > 0.7 else (0.018, 0.018, 0.02, 0.0)
        col[p.loop_start:p.loop_start + p.loop_total] = c
    ca = me.color_attributes.new('Color', 'FLOAT_COLOR', 'CORNER')
    ca.data.foreach_set('color', col.ravel())
    me.color_attributes.active_color = ca
    return o


# --------------------------------------------------------------------------------------------
# one vehicle
# --------------------------------------------------------------------------------------------
def prepare(key, cfg):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    _IMG.clear()
    OVERRIDE.clear()
    OVERRIDE.update(cfg.get('override', {}))
    src = os.path.join(DL, cfg['uid'], cfg['uid'] + '.glb')
    bpy.ops.import_scene.gltf(filepath=src)
    log(key, 'imported', os.path.relpath(src, ROOT))

    # --- every mesh in world space, no parents, no modifiers; then one object ----------------
    meshes = [o for o in bpy.data.objects if o.type == 'MESH']
    for o in meshes:
        mw = o.matrix_world.copy()
        o.data = o.data.copy()
        # the source's own vertex colours (some files colour parts with them) into one corner attribute
        me_ = o.data
        src_col = np.ones((len(me_.loops), 4), np.float32)
        ca_src = me_.color_attributes.active_color
        if ca_src is not None:
            raw = np.empty(len(ca_src.data) * 4, np.float32)
            ca_src.data.foreach_get('color', raw)
            raw = raw.reshape(-1, 4)
            if ca_src.domain == 'POINT':
                lv = np.empty(len(me_.loops), np.int64)
                me_.loops.foreach_get('vertex_index', lv)
                raw = raw[lv]
            if ca_src.data_type == 'BYTE_COLOR':
                pass  # Blender hands BYTE_COLOR out linear already through .color
            src_col = raw
        for a in list(me_.color_attributes):
            me_.color_attributes.remove(a)
        sc = me_.color_attributes.new('SrcColor', 'FLOAT_COLOR', 'CORNER')
        sc.data.foreach_set('color', src_col.ravel())
        for m in list(o.modifiers):
            o.modifiers.remove(m)
        o.vertex_groups.clear()
        o.parent = None
        o.data.transform(mw)
        o.matrix_world = Matrix.Identity(4)
    for o in [o for o in bpy.data.objects if o.type != 'MESH']:
        bpy.data.objects.remove(o)
    for o in list(meshes):
        names = [s.material.name for s in o.material_slots if s.material]
        if not names or all(n in cfg['drop'] for n in names):
            meshes.remove(o)
            bpy.data.objects.remove(o)
    select_only(meshes)
    bpy.ops.object.join()
    car = bpy.context.view_layer.objects.active
    car.name = 'source'
    me = car.data
    # drop removed materials' faces
    if cfg['drop']:
        bm = bmesh.new(); bm.from_mesh(me)
        gone = [f for f in bm.faces if mat_name(car, f.material_index) in cfg['drop']]
        bmesh.ops.delete(bm, geom=gone, context='FACES')
        bm.to_mesh(me); bm.free()

    # --- frame: forward +X, up +Z, scaled to the real length --------------------------------
    turn = {'x': 0.0, '-x': math.pi, 'y': -math.pi / 2, '-y': math.pi / 2}[cfg['forward']]
    me.transform(Matrix.Rotation(turn, 4, 'Z'))
    co = np.empty(len(me.vertices) * 3, np.float64)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    length = co[:, 0].max() - co[:, 0].min()
    scale = cfg['length'] / length
    me.transform(Matrix.Scale(scale, 4))
    co *= scale
    me.update()

    # --- wheels: hubs from the hub materials' faces, one cluster per quadrant ----------------
    centre = (co.min(axis=0) + co.max(axis=0)) / 2
    hub_idx = [i for i, s in enumerate(car.material_slots) if s.material and s.material.name in cfg['hub']]
    pts = {q: [] for q in ('FL', 'FR', 'RL', 'RR')}
    for p in me.polygons:
        if p.material_index not in hub_idx:
            continue
        c = p.center
        if c.z > centre[2] + 0.2:   # nothing above the middle of the car is a wheel
            continue
        q = ('F' if c.x > centre[0] else 'R') + ('L' if c.y > centre[1] else 'R')
        for vi in p.vertices:
            pts[q].append(me.vertices[vi].co.copy())
    hubs = {}
    radii = []
    for q, ps in pts.items():
        a = np.array([[v.x, v.y, v.z] for v in ps])
        lo, hi = a.min(axis=0), a.max(axis=0)
        hubs[q] = (lo + hi) / 2
        radii.append(max(hi[0] - lo[0], hi[2] - lo[2]) / 2)
    # symmetric: one track and one height per axle, the car's centre line at y = 0
    mid_y = np.mean([h[1] for h in hubs.values()])
    for axle in ('F', 'R'):
        l, r = hubs[axle + 'L'], hubs[axle + 'R']
        half = (abs(l[1] - mid_y) + abs(r[1] - mid_y)) / 2
        x = (l[0] + r[0]) / 2
        z = (l[2] + r[2]) / 2
        hubs[axle + 'L'] = np.array([x, mid_y + half, z])
        hubs[axle + 'R'] = np.array([x, mid_y - half, z])
    # wheel radius: the wheel materials' farthest point from the hub (in side view), near each hub
    wheel_idx = [i for i, s in enumerate(car.material_slots) if s.material and s.material.name in cfg['wheel']]
    reach = max(radii) * 1.6
    owner = {}
    rad = []
    for p in me.polygons:
        if p.material_index not in wheel_idx:
            continue
        c = np.array(p.center)
        best = None
        for q, h in hubs.items():
            d = math.hypot(c[0] - h[0], c[2] - h[2])
            if d < reach and abs(c[1] - h[1]) < 0.4 and (best is None or d < best[1]):
                best = (q, d)
        if best is None:
            continue
        owner[p.index] = best[0]
        if best[0] == 'FL':
            for vi in p.vertices:
                v = me.vertices[vi].co
                rad.append(math.hypot(v.x - hubs['FL'][0], v.z - hubs['FL'][2]))
    radius = float(np.percentile(rad, 99.5)) if rad else float(max(radii))
    ground = float(min(h[2] for h in hubs.values()) - radius)
    mid_x = float((hubs['FL'][0] + hubs['RL'][0]) / 2)
    shift = Vector((-mid_x, -mid_y, -ground))
    me.transform(Matrix.Translation(shift))
    for q in hubs:
        hubs[q] = hubs[q] + np.array(shift)
    me.update()
    co = np.empty(len(me.vertices) * 3, np.float64)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    dims = dict(length=float(co[:, 0].max() - co[:, 0].min()), width=float(co[:, 1].max() - co[:, 1].min()), height=float(co[:, 2].max()),
                front=float(co[:, 0].max()), rear=float(-co[:, 0].min()))
    log(key, 'scale %.5f' % scale, 'dims', {k: round(v, 3) for k, v in dims.items()}, 'radius %.3f' % radius,
        'hubs', {q: [round(float(v), 3) for v in h] for q, h in hubs.items()})

    # --- split into parts ---------------------------------------------------------------------
    paint_set, glass_set, lamp_set, keep_set = set(cfg['paint']), set(cfg['glass']), set(cfg['lamps']), set(cfg['keep_tex'])
    # lamps painted into a texture: faces whose texture colour there is a lamp's
    lamp_faces = set()
    for rule in cfg.get('lamp_tex', []):
        mi = [i for i, s in enumerate(car.material_slots) if s.material and s.material.name == rule['material']]
        info = material_info(car.material_slots[mi[0]].material)
        arr = image_array(info['image'])
        uv, loop_poly, mat_idx = loop_arrays(me)
        for p in me.polygons:
            if p.material_index not in mi:
                continue
            c = p.center
            if rule['where'] == 'rear' and c.x > -dims['rear'] + 0.55:
                continue
            if rule['where'] == 'front' and c.x < dims['front'] - 0.55:
                continue
            if 'z' in rule and not (rule['z'][0] <= c.z <= rule['z'][1]):
                continue
            if 'side' in rule and abs(c.y) < rule['side']:
                continue
            px = sample(arr, uv[p.loop_start:p.loop_start + p.loop_total]).mean(axis=0)
            r, g, b = px[:3]
            if rule['colour'] == 'red' and r > 0.35 and g < 0.5 * r and b < 0.5 * r:
                lamp_faces.add(p.index)
            if rule['colour'] == 'light' and (r + g + b) / 3 > 0.45 and max(r, g, b) - min(r, g, b) < 0.15:
                lamp_faces.add(p.index)
    log(key, 'lamp faces cut from textures', len(lamp_faces))

    def kind(poly):
        if poly.index in owner:
            return 'wheel_' + owner[poly.index]
        if poly.index in lamp_faces:
            return 'lamp_tex'
        n = mat_name(car, poly.material_index)
        if n in paint_set:
            return 'paint'
        if n in glass_set:
            # lamp lenses (glass low down at either end of the car) are left out: the game's window
            # glass is dark and would hide the lamp behind them
            c = poly.center
            if c.z < 1.0 and (c.x > dims['front'] - 0.6 or c.x < -dims['rear'] + 0.6):
                return 'lens'
            return 'glass'
        if n in lamp_set:
            return 'lamp'
        if n in keep_set:
            return 'keep'
        info = material_info(car.material_slots[poly.material_index].material)
        return 'chrome' if info['metal'] > 0.5 and info['image'] is None else 'trim'

    kinds = {}
    for p in me.polygons:
        kinds[p.index] = kind(p)

    parts = {}
    def part(name, test):
        o = subset(car, name, lambda f: test(kinds[f.index], f))
        if len(o.data.polygons) == 0:
            bpy.data.objects.remove(o)
            return None
        parts[name] = o
        return o

    paint = part('paint', lambda k, f: k == 'paint')
    trim = part('trim', lambda k, f: k == 'trim')
    chrome = part('chrome', lambda k, f: k == 'chrome')
    glass = part('glass', lambda k, f: k == 'glass')
    lamps_all = part('lamps_all', lambda k, f: k in ('lamp', 'lamp_tex'))
    keep = part('keep', lambda k, f: k == 'keep')
    wheel = part('wheel', lambda k, f: k == 'wheel_FL')
    wheels_all = part('wheels_all', lambda k, f: k.startswith('wheel_'))
    far_src = subset(car, 'far_src', lambda f: True)
    bpy.data.objects.remove(car)

    # --- paint --------------------------------------------------------------------------------
    paint_ref = None
    paint_mask = None
    if paint is not None:
        info = material_info(paint.material_slots[0].material)
        if info['image'] is not None:
            # a painted texture: the paint mask is written to its own greyscale image next to the
            # glb (an alpha channel would be dropped, and the colour premultiplied, on export)
            img = info['image']
            downsize(img, 1024)
            arr = image_array(img)
            ref = np.array(cfg['paint_ref'])
            d = np.abs(arr[:, :, :3] - ref).max(axis=2)
            mask = np.clip(1.0 - (d - cfg.get('paint_tol', 0.06)) / 0.05, 0, 1)
            h, w = mask.shape
            m_img = bpy.data.images.new(key + '-paint-mask', w, h, alpha=False)
            px = np.ones((h, w, 4), np.float32)
            px[:, :, 0] = px[:, :, 1] = px[:, :, 2] = mask
            m_img.pixels.foreach_set(px.ravel())
            m_img.filepath_raw = os.path.join(OUT_DIR, key + '-paint-mask.png')
            m_img.file_format = 'PNG'
            os.makedirs(OUT_DIR, exist_ok=True)
            m_img.save()
            paint_mask = key + '-paint-mask.png'
            paint_ref = [float(v) for v in cfg['paint_ref']]
            log(key, 'paint mask', paint_mask, 'paint share %.2f' % float(mask.mean()))
        mat = paint.material_slots[0].material
        mat.name = 'paint'
        if len(paint.material_slots) > 1:
            set_single_material(paint, mat)

    # --- trims baked into vertex colours ---------------------------------------------------------
    if trim is not None:
        bake_colours(trim)
        set_single_material(trim, flat_material('trim', 0.0, 0.6))
    if chrome is not None:
        bake_colours(chrome)
        set_single_material(chrome, flat_material('chrome', 1.0, 0.2))
    if keep is not None:
        for s in keep.material_slots:
            info = material_info(s.material)
            if info['image'] is not None:
                downsize(info['image'], 512)
        for i, s in enumerate(keep.material_slots):
            s.material.name = 'trimtex_%d' % i
    if glass is not None:
        set_single_material(glass, flat_material('glass', 0.0, 0.05, vertex_colour=False, color=(0.03, 0.04, 0.045, 1)))

    # --- lamps: one mesh per lamp texture, the rest baked ----------------------------------------
    lamp_names = []
    if lamps_all is not None:
        textured = {}
        for i, s in enumerate(lamps_all.material_slots):
            info = material_info(s.material)
            if info['image'] is not None:
                textured.setdefault(info['image'].name, []).append(i)
        groups = list(textured.values())
        flat_idx = [i for i in range(len(lamps_all.material_slots)) if not any(i in g for g in groups)]
        n = 0
        for g in groups + ([flat_idx] if flat_idx else []):
            o = subset(lamps_all, 'lamp_%d' % n, lambda f, g=g: f.material_index in g)
            is_tex = g is not flat_idx
            if is_tex:
                info = material_info(o.material_slots[0].material)
                downsize(info['image'], 1024)
                o.material_slots[0].material.name = 'lamp_%d' % n
                if len(o.material_slots) > 1:
                    set_single_material(o, o.material_slots[0].material)
            else:
                bake_colours(o, alpha_value=1.0)
                set_single_material(o, flat_material('lamp_%d' % n, 0.0, 0.25))
            parts['lamp_%d' % n] = o
            lamp_names.append('lamp_%d' % n)
            n += 1
        bpy.data.objects.remove(lamps_all)
        parts.pop('lamps_all', None)

    # --- the wheel: one, at its hub ----------------------------------------------------------------
    hub = hubs['FL']
    wheel.data.transform(Matrix.Translation(Vector((-hub[0], -hub[1], -hub[2]))))
    bake_colours(wheel)
    set_single_material(wheel, flat_material('wheel', 0.0, 0.7))

    # --- far level of detail ------------------------------------------------------------------------
    # paint (alpha 1), lamps (0.5) and the rest (0), each decimated on its own, then one mesh
    def far_piece(name, test, alpha, share):
        o = subset(far_src, name, lambda f: test(kinds[f.index], f))
        if len(o.data.polygons) == 0:
            bpy.data.objects.remove(o)
            return None
        metal = bake_colours(o, alpha_value=alpha)
        if alpha == 0.0:
            # glass: dark and smooth; metallic parts: a little lighter so they do not go black
            me_ = o.data
            uv, loop_poly, mat_idx = loop_arrays(me_)
            col = np.empty(len(me_.loops) * 4, np.float32)
            me_.color_attributes['Color'].data.foreach_get('color', col)
            col = col.reshape(-1, 4)
            for mi, s in enumerate(o.material_slots):
                if s.material and s.material.name in glass_set:
                    sel = mat_idx[loop_poly] == mi
                    col[sel, :3] = (0.025, 0.03, 0.035)
            col[metal > 0.5, :3] = np.maximum(col[metal > 0.5, :3] * 0.6, 0.12)
            me_.color_attributes['Color'].data.foreach_set('color', col.ravel())
        return decimated(o, max(60, int(FAR_TRIANGLES * share)))

    interior = set(cfg['interior'])
    not_inside = lambda f: mat_name(far_src, f.material_index) not in interior
    pieces = [
        far_piece('far_paint', lambda k, f: k == 'paint', 1.0, 0.45),
        far_piece('far_lamp', lambda k, f: k in ('lamp', 'lamp_tex'), 0.5, 0.08),
        far_piece('far_rest', lambda k, f: k in ('trim', 'chrome', 'glass', 'keep') and not_inside(f), 0.0, 0.3),
        far_wheels(hubs, radius),
    ]
    pieces = [p for p in pieces if p is not None]
    bpy.data.objects.remove(far_src)
    bpy.data.objects.remove(wheels_all)
    parts.pop('wheels_all', None)
    select_only(pieces)
    bpy.ops.object.join()
    far = bpy.context.view_layer.objects.active
    far.name = 'far'
    set_single_material(far, flat_material('far', 0.0, 0.5))
    parts['far'] = far

    # --- names, hubs, export ------------------------------------------------------------------------
    textured = {'paint', 'keep'} | {n for n in parts if n.startswith('lamp_')}
    for name, o in parts.items():
        o.name = name
        o.data.name = name
        # UV maps: the textured parts keep their first one, the baked parts need none
        uvs = o.data.uv_layers
        keep_uv = None
        if name in textured and any(s.material and material_info(s.material)['image'] is not None for s in o.material_slots):
            keep_uv = uvs.active.name if uvs.active else None
        for layer in [l.name for l in uvs]:
            if layer != keep_uv:
                uvs.remove(uvs[layer])
        sc = o.data.color_attributes.get('SrcColor')
        if sc is not None:
            v = np.empty(len(sc.data) * 4, np.float32)
            sc.data.foreach_get('color', v)
            if name == 'glass' or np.all(v > 0.98):
                o.data.color_attributes.remove(sc)
            else:
                o.data.color_attributes.active_color = sc
                log(key, name, 'keeps the source vertex colours')
    for q, h in hubs.items():
        e = bpy.data.objects.new('hub_' + q, None)
        e.location = Vector((float(h[0]), float(h[1]), float(h[2])))
        bpy.context.scene.collection.objects.link(e)
    tris = {name: triangles(o) for name, o in parts.items()}
    os.makedirs(OUT_DIR, exist_ok=True)
    out = os.path.join(OUT_DIR, key + '.glb')
    props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
    kw = dict(filepath=out, export_format='GLB', use_selection=False, export_yup=True, export_apply=False,
              export_texcoords=True, export_normals=True, export_tangents=False, export_materials='EXPORT',
              export_cameras=False, export_lights=False, export_animations=False, export_extras=False,
              export_vertex_color='ACTIVE', export_all_vertex_colors=False, export_attributes=False,
              export_skins=False, export_morph=False, export_image_format='WEBP', export_image_quality=82,
              export_meshopt_compression_enable=True)
    kw = {k: v for k, v in kw.items() if k in props}
    bpy.ops.export_scene.gltf(**kw)
    size = os.path.getsize(out)
    log(key, 'exported', os.path.relpath(out, ROOT), size, 'bytes; triangles', tris)
    # glTF frame: x forward, y up, z right  (Blender: x forward, z up, y left)
    gl = lambda h: [round(float(h[0]), 4), round(float(h[2]), 4), round(float(-h[1]), 4)]
    return dict(
        file=key + '.glb', bytes=size, lengthM=round(dims['length'], 3), widthM=round(dims['width'], 3), heightM=round(dims['height'], 3),
        frontM=round(dims['front'], 3), rearM=round(dims['rear'], 3),
        wheelbaseM=round(float(hubs['FL'][0] - hubs['RL'][0]), 3), trackM=round(float(hubs['FL'][1] - hubs['FR'][1]), 3),
        wheelRadiusM=round(radius, 3), hubs={q: gl(h) for q, h in hubs.items()}, paintRef=paint_ref, paintMask=paint_mask, massKg=cfg['mass'],
        triangles=tris, lamps=lamp_names, provenance=cfg['provenance'],
    )


catalogue_path = os.path.join(OUT_DIR, 'traffic.json')
catalogue = {}
if os.path.exists(catalogue_path):
    with open(catalogue_path) as f:
        catalogue = json.load(f).get('vehicles', {})
for key, cfg in VEHICLES.items():
    if ONLY and key not in ONLY:
        continue
    catalogue[key] = prepare(key, cfg)
with open(catalogue_path, 'w') as f:
    json.dump({'note': 'written by scripts/traffic/prep_traffic.py; glTF frame +X forward, +Y up, +Z right, origin on the ground under mid-wheelbase',
               'vehicles': {k: catalogue[k] for k in sorted(catalogue)}}, f, indent=1)
log('wrote', os.path.relpath(catalogue_path, ROOT))
