"""
Builds the game's hypercar ("Vetta") from a third-party concept model and exports
public/assets/car/hyper/strada-hyper.glb in the game's car contract.

Source model: "Selva Hypercar concept by Max Hordin 2019" by Max Hordin (https://sketchfab.com/maxhordin),
licensed CC BY 4.0. Fetch it first with scripts/car-alt/fetch-alt.mjs (it goes to work/car-alt/src/, which
git ignores and the build never copies).

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car-alt/adapt_alt.py
    options after "--":  --out <glb>  --report <json>  --src <glb>  --blend <file>

What it changes (CC BY 4.0 asks for changes to be indicated; details are logged into the report json):
  * axes/scale: +X forward, +Y up, +Z right, metres, origin on the ground under mid-wheelbase;
    uniform scale 1.027 so the wheelbase is 2.75 m; both tracks 1.70 m; the body is widened laterally by
    about 1 % at the front axle (0 % at the rear) so that the arch lips stand 8 mm outboard of the tyres;
    body 20 mm higher on its wheels
  * wheels straightened (the source is posed with steering lock), split into wheel_FL/FR/RL/RR nodes with
    hub pivots and Z axles, front and rear wheels brought to one tyre radius (0.36 m)
  * tyres replaced by generated ones (grooves, shoulder, one sidewall ridge, no lettering)
  * wheel arches reshaped: every body vertex is moved out of the volume the tyres sweep over the suspension's
    bump travel and the steering lock (plus a margin), with a smooth fall-off (see "arch clearance")
  * calipers separated into brake_FL/FR/RL/RR, steering wheel straightened and re-pivoted (steering_wheel)
  * removed: number plate, plate screws and lamps, the designer's "MH" emblems (nose, tail, wheel centres,
    steering-wheel pad, centre console) and the caliper lettering (covered by a blank pad)
  * the wire-mesh grilles (a quarter of a million triangles of lattice) are replaced by smooth panels with
    texture coordinates; the game draws the mesh in the material
  * a blank instrument face on the steering wheel is replaced by a disc with texture coordinates (material
    "screen") for the game's live instrument display
  * recoloured: deep racing-green paint, satin bronze-gold wheels, tan leather; materials renamed to the contract
  * meshes decimated/merged; everything no camera can ever see (from outside, from below, from the seats,
    with the wheels on or off) is removed (about 1.26 M -> 0.2 M triangles); texture coordinates dropped
    except on the grille panels and the instrument face
  * face winding made to follow what is visible, reversed twins added for sheets seen from both sides, so
    that every material except the glass can be drawn single-sided
  * the active-aero animation is dropped (wing and front flaps stay in their rest pose)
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
sys.path.insert(0, HERE)
from lattice_panels import lattice_panel  # noqa: E402
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


# The raw download lives outside public/ (work/ is ignored by git; scripts/car-alt/fetch-alt.mjs restores it).
SRC = os.path.abspath(arg('--src', os.path.join(ROOT, 'work/car-alt/src/selva-hypercar-concept.glb')))
OUT = os.path.abspath(arg('--out', os.path.join(ROOT, 'public/assets/car/hyper/strada-hyper.glb')))
REPORT = os.path.abspath(arg('--report', os.path.join(HERE, 'hyper-report.json')))  # measurements and the build log
SAVE_BLEND = arg('--blend')

WHEELBASE = 2.75
TRACK = 1.70
TYRE_R = 0.36
# The body rides this much higher on its wheels than the scaled source (the front tyres grow by 17 mm in
# radius to match the rears, and the source's arches leave no room for suspension travel).
RIDE_LIFT = 0.020
# The arch lips stand this far outboard of the tyre faces, so a wheel can rise behind its lip.
LIP_CLEAR = 0.008
# Half section width of the generated tyres beyond the rim flange, including the sidewall ridge.
TYRE_OVER = 0.004
# Arch clearance: the body is kept out of the volume a tyre sweeps over this much bump travel (from static ride
# height) and, at the front, this much steering lock, plus a margin. The game's hypercar set-up: 60 mm of
# bump before the stops are solid in the car's own spec, and 25.8 degrees of lock.
BUMP_TRAVEL = 0.062
STEER_LOCK_DEG = 25.8
TYRE_SHOULDER = 0.016  # shoulder radius of the generated tyre
# The clearance surface is the swept tyre with its shoulders rounded off much more (ARCH_ROUND) and a margin
# around it; the margin is what the true, squarer shoulder needs to stay clear of the rounder surface. A soft
# step of width ARCH_BLEND joins the moved bodywork to the untouched bodywork.
ARCH_ROUND = 0.036
ARCH_MARGIN = 0.009
ARCH_BLEND = 0.007
ARCH_MAX_MOVE = 0.045
ARCH_SOFT = 0.010
# The game's steering column axis in the vehicle frame (src/car/model.ts STEERING_COLUMN_AXIS), pointing at
# the driver. Vehicle frame here is Blender's pre-export one: +X forward, +Y left, +Z up.
STEER_AXIS = Vector((-0.9, 0.0, 0.436)).normalized()

COPYRIGHT = ('Based on "Selva Hypercar concept by Max Hordin 2019" by Max Hordin '
             '(https://sketchfab.com/maxhordin), CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). '
             'Modified: see LICENSE.md next to this file.')

log_lines = []


def log(*a):
    s = ' '.join(str(x) for x in a)
    print('[hyper]', s)
    log_lines.append(s)


# ----------------------------------------------------------------------------------------------------------
# mesh helpers
# ----------------------------------------------------------------------------------------------------------
def O(n):
    return bpy.data.objects.get('Object_%d' % n)


def coords(obj):
    me = obj.data
    a = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get('co', a)
    return a.reshape(-1, 3).astype(np.float64)


def set_coords(obj, co):
    obj.data.vertices.foreach_set('co', np.ascontiguousarray(co, np.float32).ravel())
    obj.data.update()


def clear_custom_normals(me):
    a = me.attributes.get('custom_normal')
    if a is not None:
        me.attributes.remove(a)


def bake(obj, M, keep_normals=True):
    """Bake the 4x4 matrix M (numpy, applied to the object's current mesh coordinates) into the mesh.
    Authored per-vertex normals are carried along (inverse transpose) when keep_normals is set."""
    me = obj.data
    nv = len(me.vertices)
    A = M[:3, :3]
    t = M[:3, 3]
    vn2 = None
    if keep_normals and nv:
        nl = len(me.loops)
        vi = np.empty(nl, np.int32)
        me.loops.foreach_get('vertex_index', vi)
        cn = np.empty(nl * 3, np.float32)
        me.corner_normals.foreach_get('vector', cn)
        vn = np.zeros((nv, 3), np.float64)
        vn[vi] = cn.reshape(-1, 3)
        vn2 = vn @ np.linalg.inv(A)  # row-vector form of (A^-T) n
        ln = np.linalg.norm(vn2, axis=1, keepdims=True)
        vn2 = np.where(ln > 1e-12, vn2 / np.maximum(ln, 1e-12), 0.0)
    co = coords(obj) @ A.T + t
    set_coords(obj, co)
    if np.linalg.det(A) < 0:
        me.flip_normals()
    if vn2 is not None:
        me.normals_split_custom_set_from_vertices(vn2.tolist())
    else:
        clear_custom_normals(me)
    me.update()


def unparent_identity(obj):
    obj.parent = None
    obj.matrix_world = Matrix.Identity(4)
    obj.location = (0, 0, 0)
    obj.rotation_mode = 'XYZ'
    obj.rotation_euler = (0, 0, 0)
    obj.scale = (1, 1, 1)


def weld(obj, dist=2e-5):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=dist)
    bm.to_mesh(obj.data)
    bm.free()
    clear_custom_normals(obj.data)
    obj.data.update()


def islands(bm):
    bm.verts.ensure_lookup_table()
    seen = set()
    out = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack = [v]
        seen.add(v.index)
        comp = []
        while stack:
            a = stack.pop()
            comp.append(a)
            for e in a.link_edges:
                b = e.other_vert(a)
                if b.index not in seen:
                    seen.add(b.index)
                    stack.append(b)
        out.append(comp)
    return out


def delete_islands(obj, pred, label):
    """Weld, then delete every connected part for which pred(n, mn, mx) is true. Returns the removed boxes."""
    weld(obj)
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    removed = []
    kill = []
    for comp in islands(bm):
        cs = np.array([v.co[:] for v in comp])
        mn, mx = cs.min(0), cs.max(0)
        if pred(len(comp), mn, mx):
            removed.append((len(comp), [round(float(x), 4) for x in mn], [round(float(x), 4) for x in mx]))
            kill.extend(comp)
    if kill:
        bmesh.ops.delete(bm, geom=kill, context='VERTS')
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    log('removed %d part(s) from %s (%s): %s' % (len(removed), obj.name, label, removed))
    return removed


def smooth(obj, angle_deg=38.0):
    me = obj.data
    clear_custom_normals(me)
    if len(me.polygons) == 0:
        return
    me.polygons.foreach_set('use_smooth', [True] * len(me.polygons))
    try:
        me.set_sharp_from_angle(angle=math.radians(angle_deg))
    except Exception as e:  # pragma: no cover - API guard
        log('set_sharp_from_angle unavailable:', e)
    me.update()


def decimate(obj, ratio):
    if ratio is None or ratio >= 0.999 or len(obj.data.polygons) < 64:
        return
    m = obj.modifiers.new('dec', 'DECIMATE')
    m.decimate_type = 'COLLAPSE'
    m.ratio = ratio
    m.use_collapse_triangulate = True
    dg = bpy.context.evaluated_depsgraph_get()
    ev = obj.evaluated_get(dg)
    new = bpy.data.meshes.new_from_object(ev, preserve_all_data_layers=True, depsgraph=dg)
    obj.modifiers.clear()
    old = obj.data
    obj.data = new
    bpy.data.meshes.remove(old)


def tri_count(obj):
    return sum(len(p.vertices) - 2 for p in obj.data.polygons)


def join(objs, name):
    objs = [o for o in objs if o is not None and len(o.data.polygons) > 0]
    tgt = objs[0]
    if len(objs) > 1:
        with bpy.context.temp_override(active_object=tgt, object=tgt, selected_objects=objs, selected_editable_objects=objs):
            bpy.ops.object.join()
    tgt.name = name
    tgt.data.name = name
    return tgt


def duplicate(obj, name):
    c = obj.copy()
    c.data = obj.data.copy()
    c.name = name
    bpy.context.scene.collection.objects.link(c)
    return c


def keep_side(obj, positive):
    """Delete the vertices on the other side of x = 0 (source space: +X is the car's left)."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    kill = [v for v in bm.verts if (v.co.x < 0) == positive]
    bmesh.ops.delete(bm, geom=kill, context='VERTS')
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def set_material(obj, mat):
    obj.data.materials.clear()
    obj.data.materials.append(mat)


PART_NAMES = {}


def tag(obj, label):
    """Marks every face of obj with a part number (kept through joins) so the report can speak about parts."""
    pid = len(PART_NAMES) + 1
    PART_NAMES[pid] = label
    me = obj.data
    a = me.attributes.get('part') or me.attributes.new(name='part', type='INT', domain='FACE')
    a.data.foreach_set('value', [pid] * len(me.polygons))


def drop_uvs(obj):
    me = obj.data
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    for a in list(me.color_attributes):
        me.color_attributes.remove(a)


def new_mesh_object(name, verts, faces):
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.update()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def cap_hole(obj, lo, hi, name):
    """Close the hole of `obj` whose rim lies inside the box lo..hi with a triangle fan that carries the
    surrounding surface normal (used where an emblem sat in a pocket). Returns the cap object or None."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=2e-5)

    def inside(co):
        return all(lo[k] <= co[k] <= hi[k] for k in range(3))

    edges = [e for e in bm.edges if len(e.link_faces) == 1 and inside(e.verts[0].co) and inside(e.verts[1].co)]
    adj = {}
    for e in edges:
        a, b = e.verts[0].index, e.verts[1].index
        adj.setdefault(a, []).append(b)
        adj.setdefault(b, []).append(a)
    pos = {v.index: np.array(v.co[:]) for e in edges for v in e.verts}
    loops = []
    seen = set()
    for start in adj:
        if start in seen:
            continue
        loop = [start]
        seen.add(start)
        prev, cur = None, start
        closed = False
        while True:
            nxt = [n for n in adj[cur] if n != prev]
            if not nxt:
                break
            prev, cur = cur, nxt[0]
            if cur == start:
                closed = True
                break
            if cur in seen:
                break
            seen.add(cur)
            loop.append(cur)
        if closed and len(loop) >= 3:
            loops.append(loop)
    if not loops:
        bm.free()
        return None

    def extent(loop):
        P = np.array([pos[i] for i in loop])
        return float(np.linalg.norm(P.max(0) - P.min(0)))

    loop = max(loops, key=extent)
    ring = set(loop)
    nrm = np.mean([np.array(e.link_faces[0].normal[:]) for e in edges if e.verts[0].index in ring and e.verts[1].index in ring], axis=0)
    nrm /= max(float(np.linalg.norm(nrm)), 1e-12)
    bm.free()
    P = np.array([pos[i] for i in loop])
    c = P.mean(0)
    verts = [tuple(c)] + [tuple(q) for q in P]
    faces = [(0, 1 + i, 1 + (i + 1) % len(P)) for i in range(len(P))]
    cap = new_mesh_object(name, verts, faces)
    if float(np.array(cap.data.polygons[0].normal[:]) @ nrm) < 0:
        cap.data.flip_normals()
    cap.data.polygons.foreach_set('use_smooth', [True] * len(faces))
    cap.data.normals_split_custom_set_from_vertices([tuple(nrm)] * len(verts))
    log('capped a hole of', obj.name, 'as', name, 'rim vertices', len(P), 'size', np.round(P.max(0) - P.min(0), 4))
    return cap


# ----------------------------------------------------------------------------------------------------------
# materials (glTF-exportable Principled set; the game swaps the contract names for its own node materials)
# ----------------------------------------------------------------------------------------------------------
def make_material(name, base, metallic=0.0, roughness=0.5, coat=0.0, coat_rough=0.03, emission=None, strength=0.0, alpha=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*base, 1.0)
    b.inputs['Metallic'].default_value = metallic
    b.inputs['Roughness'].default_value = roughness
    if coat > 0:
        b.inputs['Coat Weight'].default_value = coat
        b.inputs['Coat Roughness'].default_value = coat_rough
    if emission is not None:
        b.inputs['Emission Color'].default_value = (*emission, 1.0)
        b.inputs['Emission Strength'].default_value = strength
    if alpha < 1.0:
        b.inputs['Alpha'].default_value = alpha
        for attr, val in (('surface_render_method', 'BLENDED'), ('blend_method', 'BLEND')):
            try:
                setattr(m, attr, val)
            except Exception:
                pass
    # winding is made sound below (orientation pass), so only see-through sheets stay double-sided
    m.use_backface_culling = alpha >= 1.0 or name == 'lens'
    m.diffuse_color = (*base, 1.0)
    return m


def build_materials():
    M = {}
    # contract materials (linear colours)
    M['paint'] = make_material('paint', (0.004, 0.045, 0.025), metallic=0.6, roughness=0.34, coat=1.0, coat_rough=0.03)
    M['carbon'] = make_material('carbon', (0.014, 0.015, 0.017), metallic=0.1, roughness=0.34, coat=1.0, coat_rough=0.06)
    M['glass'] = make_material('glass', (0.012, 0.02, 0.017), metallic=0.0, roughness=0.02, alpha=0.6)
    M['wheel_gold'] = make_material('wheel_gold', (0.47, 0.30, 0.10), metallic=1.0, roughness=0.3, coat=0.5, coat_rough=0.08)
    M['tyre'] = make_material('tyre', (0.02, 0.02, 0.02), metallic=0.0, roughness=0.86)
    M['light_front'] = make_material('light_front', (0.012, 0.013, 0.015), roughness=0.2, emission=(0.86, 0.93, 1.0), strength=9.0)
    M['light_rear'] = make_material('light_rear', (0.014, 0.001, 0.001), roughness=0.25, emission=(1.0, 0.012, 0.006), strength=1.3)
    M['interior'] = make_material('interior', (0.009, 0.009, 0.01), roughness=0.88)
    # names the game also knows
    M['trim_black'] = make_material('trim_black', (0.0025, 0.0025, 0.003), roughness=0.3, coat=1.0, coat_rough=0.04)
    M['brake_disc'] = make_material('brake_disc', (0.19, 0.19, 0.2), metallic=1.0, roughness=0.42)
    M['caliper'] = make_material('caliper', (0.006, 0.006, 0.0065), metallic=0.3, roughness=0.3, coat=0.6, coat_rough=0.05)
    M['mirror'] = make_material('mirror', (0.9, 0.9, 0.9), metallic=1.0, roughness=0.03)
    # extra materials (kept as authored by the game)
    M['grille'] = make_material('grille', (0.004, 0.004, 0.0045), metallic=0.0, roughness=0.8)
    M['matte_black'] = make_material('matte_black', (0.002, 0.002, 0.002), roughness=0.75)
    M['dark_chrome'] = make_material('dark_chrome', (0.22, 0.22, 0.23), metallic=1.0, roughness=0.16)
    M['metal_satin'] = make_material('metal_satin', (0.33, 0.33, 0.34), metallic=1.0, roughness=0.36)
    M['exhaust'] = make_material('exhaust', (0.2, 0.19, 0.18), metallic=1.0, roughness=0.3)
    M['accent_bronze'] = make_material('accent_bronze', (0.42, 0.27, 0.1), metallic=1.0, roughness=0.34)
    M['leather'] = make_material('leather', (0.16, 0.068, 0.03), roughness=0.62)
    M['lens'] = make_material('lens', (0.75, 0.78, 0.8), roughness=0.03, alpha=0.22)
    # instrument face on the steering wheel: the game draws a live display on it (it has texture coordinates)
    M['screen'] = make_material('screen', (0.004, 0.005, 0.005), roughness=0.12, emission=(0.3, 0.95, 0.62), strength=0.4)
    return M


# ----------------------------------------------------------------------------------------------------------
# generated parts
# ----------------------------------------------------------------------------------------------------------
def tyre_profile(R, r_lip, hr, h):
    """Half cross-section (y >= 0 side, from the bead inside the rim to the tread centre) as (y, r) points.
    R: outer radius, r_lip: rim lip radius, hr: rim half width at the lip, h: tyre half section width."""
    sw = R - r_lip
    t = 0.84 * h  # half tread width
    P = [
        (hr - 0.034, r_lip - 0.016),
        (hr - 0.014, r_lip - 0.010),
        (hr - 0.003, r_lip - 0.002),
        (hr + 0.0005, r_lip + 0.004),  # the bead sits just outside the rim flange
        (h - 0.0005, r_lip + 0.014),
        (h, r_lip + 0.30 * sw),
        (h, r_lip + 0.47 * sw),  # widest point
        (h + 0.0001, r_lip + 0.530 * sw),  # one raised sidewall ridge (no lettering)
        (h + 0.0018, r_lip + 0.545 * sw),
        (h + 0.0018, r_lip + 0.600 * sw),
        (h, r_lip + 0.615 * sw),
        (0.985 * h, R - 0.021),
        (0.957 * h, R - 0.0105),  # shoulder
        (0.915 * h, R - 0.0045),
        (t + 0.004, R - 0.0020),
    ]
    crown = 0.0022
    gw, gd = 0.0055, 0.0062  # groove half width, depth

    def top(y):
        return R - crown * (y / t) ** 2

    ys = [t]
    for gc in (0.62 * t, 0.21 * t):
        ys += [gc + gw + 0.0009, ('g', gc + gw), ('g', gc - gw), gc - gw - 0.0009]
    ys.append(0.0)
    for y in ys:
        if isinstance(y, tuple):
            P.append((y[1], top(y[1]) - gd))
        else:
            P.append((y, top(y)))
    return P


def make_tyre(name, R, r_lip, hr, h, segments=64):
    half = tyre_profile(R, r_lip, hr, h)
    prof = half + [(-y, r) for (y, r) in reversed(half[:-1])]  # full section, +y bead ... tread ... -y bead
    n = len(prof)
    verts = []
    for s in range(segments):
        a = 2 * math.pi * s / segments
        ca, sa = math.cos(a), math.sin(a)
        for (y, r) in prof:
            verts.append((r * ca, y, r * sa))
    faces = []
    for s in range(segments):
        s2 = (s + 1) % segments
        for i in range(n - 1):
            faces.append((s * n + i, s * n + i + 1, s2 * n + i + 1, s2 * n + i))
    ob = new_mesh_object(name, verts, faces)
    # make sure the faces look outward (away from the axle)
    me = ob.data
    c = np.array([p.center[:] for p in me.polygons])
    nrm = np.array([p.normal[:] for p in me.polygons])
    radial = c.copy()
    radial[:, 1] = 0
    if float((nrm * radial).sum()) < 0:
        me.flip_normals()
    smooth(ob, 32)
    return ob


def make_disc_pad(name, radius, depth, toward):
    """Plain steering-wheel centre pad: a shallow dome on a short cylinder around local Z.
    The face is at z = 0 looking towards `toward` (+1 or -1 along Z), the back at -toward * depth."""
    seg = 40
    prof = [(0.0, 0.10 * depth), (0.45 * radius, 0.085 * depth), (0.8 * radius, 0.03 * depth),
            (0.93 * radius, -0.05 * depth), (radius, -0.2 * depth), (radius, -depth)]
    verts = [(0.0, 0.0, toward * prof[0][1])]
    for (r, z) in prof[1:]:
        for s in range(seg):
            a = 2 * math.pi * s / seg
            verts.append((r * math.cos(a), r * math.sin(a), toward * z))
    faces = []
    for s in range(seg):
        faces.append((0, 1 + s, 1 + (s + 1) % seg))
    for k in range(len(prof) - 2):
        b0 = 1 + k * seg
        b1 = 1 + (k + 1) * seg
        for s in range(seg):
            s2 = (s + 1) % seg
            faces.append((b0 + s, b1 + s, b1 + s2, b0 + s2))
    ob = new_mesh_object(name, verts, faces)
    me = ob.data
    c = np.array([p.center[:] for p in me.polygons])
    nrm = np.array([p.normal[:] for p in me.polygons])
    out = c.copy()
    out[:, 2] += toward * depth  # outward ~ away from the centre of the back face
    if float((nrm * out).sum()) < 0:
        me.flip_normals()
    smooth(ob, 40)
    return ob


def rounded_rect(hw, hh, r, seg=5):
    pts = []
    for (cx, cy, a0) in ((hw - r, hh - r, 0), (-(hw - r), hh - r, 90), (-(hw - r), -(hh - r), 180), (hw - r, -(hh - r), 270)):
        for i in range(seg + 1):
            a = math.radians(a0 + 90.0 * i / seg)
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def make_plaque(name, cy, cz, hw, hh, x_front, x_back):
    """Blank raised pad (rounded rectangle in the YZ plane, chamfered front edge) between x_back and x_front."""
    outward = 1.0 if x_front > x_back else -1.0
    r = min(hw, hh) * 0.45
    ch = 0.0012
    rings = ((rounded_rect(hw - ch, hh - ch, r - ch), x_front), (rounded_rect(hw, hh, r), x_front - outward * ch),
             (rounded_rect(hw, hh, r), x_back))
    n = len(rings[0][0])
    verts = []
    for ring, xx in rings:
        for (y, z) in ring:
            verts.append((xx, cy + y, cz + z))
    faces = [tuple(range(n))]
    for k in range(2):
        for i in range(n):
            j = (i + 1) % n
            faces.append((k * n + i, (k + 1) * n + i, (k + 1) * n + j, k * n + j))
    ob = new_mesh_object(name, verts, faces)
    if ob.data.polygons[0].normal.x * outward < 0:
        ob.data.flip_normals()
    smooth(ob, 30)
    return ob


# ----------------------------------------------------------------------------------------------------------
# 0. import, clear the animation (active aero), straighten the steering
# ----------------------------------------------------------------------------------------------------------
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
scene = bpy.context.scene
for o in bpy.data.objects:
    o.animation_data_clear()
for a in list(bpy.data.actions):
    bpy.data.actions.remove(a)
for n in ('Empty_14', 'Empty.001_19'):  # front wheel steering pivots: the source is posed at ~24 deg of lock
    e = bpy.data.objects[n]
    e.rotation_mode = 'QUATERNION'
    e.rotation_quaternion = (1, 0, 0, 0)
bpy.context.view_layer.update()

src_tris = sum(tri_count(o) for o in bpy.data.objects if o.type == 'MESH')
log('source triangles', src_tris)
for m in list(bpy.data.materials):  # keep the contract names free for the new materials
    m.name = 'src_' + m.name

MAT = build_materials()

# Steering wheel: remember its local frame before anything is baked.
SW_PARENT = bpy.data.objects['Circle.007_26']
SW_M = np.array(SW_PARENT.matrix_world, dtype=np.float64)
SW_IDS = (77, 78, 79, 80)

# The calipers carry the designer's name: letter-shaped cut-outs in the caliper skin with gloss inlays (objects
# 39, 53, 14). Remember where the lettering is (source world space, wheels straight) so that a blank pad can
# cover the cut-outs, then drop the inlays.
def world_coords(obj):
    Mw = np.array(obj.matrix_world, dtype=np.float64)
    return coords(obj) @ Mw[:3, :3].T + Mw[:3, 3]


LETTER_BOX = {}
for key, n, positive in (('FL', 39, None), ('FR', 53, None), ('RL', 14, True), ('RR', 14, False)):
    co = world_coords(O(n))
    if positive is not None:
        co = co[(co[:, 0] > 0) == positive]
    LETTER_BOX[key] = (co.min(0), co.max(0))

# The centre console carries a raised "MH" shield (loose parts of object 119, located in its local frame).
def console_emblem(n, mn, mx):
    return mn[0] > 0.08 and mx[0] < 0.25 and mn[1] > -0.02 and mx[1] < 0.1 and mn[2] > -0.065 and mx[2] < 0.065


removed_console = delete_islands(O(119), console_emblem, 'console emblem')
CONSOLE_BOX = None
if removed_console:
    lo_ = np.min([g[1] for g in removed_console], axis=0)
    hi_ = np.max([g[2] for g in removed_console], axis=0)
    cs_ = np.array([[x, y, z] for x in (lo_[0], hi_[0]) for y in (lo_[1], hi_[1]) for z in (lo_[2], hi_[2])])
    Mw_ = np.array(O(119).matrix_world, dtype=np.float64)
    wc_ = cs_ @ Mw_[:3, :3].T + Mw_[:3, 3]
    CONSOLE_BOX = (wc_.min(0) - 0.008, wc_.max(0) + 0.008)

# Things that must not ship: plate screws (their material name shows they came from a third-party game asset),
# plate lamps, "MH" emblem lettering (nose + tail), "HORDIN" caliper lettering.
for n in (90, 105, 106, 107, 10, 39, 53, 14):
    ob = O(n)
    if ob is not None:
        bpy.data.objects.remove(ob, do_unlink=True)

# ----------------------------------------------------------------------------------------------------------
# 1. bake every mesh into source world space (front = -Y, left = +X, up = +Z), keeping authored normals
# ----------------------------------------------------------------------------------------------------------
mesh_objs = [o for o in bpy.data.objects if o.type == 'MESH']
world = {o.name: np.array(o.matrix_world, dtype=np.float64) for o in mesh_objs}
for o in mesh_objs:
    if o.name in ['Object_%d' % i for i in SW_IDS]:
        continue  # steering wheel stays in its local frame for now
    bake(o, world[o.name])
for o in mesh_objs:
    if o.name in ['Object_%d' % i for i in SW_IDS]:
        continue
    unparent_identity(o)
bpy.context.view_layer.update()

# ----------------------------------------------------------------------------------------------------------
# 2. measure the wheels (source space)
# ----------------------------------------------------------------------------------------------------------
def measure_wheel(rim_co, tyre_co):
    cy = 0.5 * (rim_co[:, 1].min() + rim_co[:, 1].max())
    cz = 0.5 * (rim_co[:, 2].min() + rim_co[:, 2].max())
    cx = 0.5 * (tyre_co[:, 0].min() + tyre_co[:, 0].max())
    rt = np.hypot(tyre_co[:, 1] - cy, tyre_co[:, 2] - cz)
    rr = np.hypot(rim_co[:, 1] - cy, rim_co[:, 2] - cz)
    return {
        'c': np.array([cx, cy, cz]),
        'R': float(rt.max()),
        'r_bead': float(rt.min()),
        'half_w': float(0.5 * (tyre_co[:, 0].max() - tyre_co[:, 0].min())),
        'rim_R': float(rr.max()),
        'rim_half_w': float(0.5 * (rim_co[:, 0].max() - rim_co[:, 0].min())),
        'rim_cx': float(0.5 * (rim_co[:, 0].max() + rim_co[:, 0].min())),
    }


def side(co, positive):
    return co[(co[:, 0] > 0) == positive]


W = {}
W['FL'] = measure_wheel(coords(O(43)), coords(O(50)))
W['FR'] = measure_wheel(coords(O(57)), coords(O(64)))
W['RL'] = measure_wheel(side(coords(O(96)), True), side(coords(O(103)), True))
W['RR'] = measure_wheel(side(coords(O(96)), False), side(coords(O(103)), False))
for k, w in W.items():
    log('src wheel', k, 'centre', np.round(w['c'], 4), 'R', round(w['R'], 4), 'bead r', round(w['r_bead'], 4),
        'tyre half w', round(w['half_w'], 4), 'rim R', round(w['rim_R'], 4), 'rim half w', round(w['rim_half_w'], 4))

cf = 0.5 * (W['FL']['c'] + W['FR']['c'] * np.array([-1, 1, 1]))  # mean front centre, mirrored to +X
cr = 0.5 * (W['RL']['c'] + W['RR']['c'] * np.array([-1, 1, 1]))
d_side = math.hypot(cr[1] - cf[1], cr[2] - cf[2])
S = WHEELBASE / d_side
# The game puts both axles on one track (1.70 m); the source's rear track is 1.4 % wider than its front track.
# The body's width is set by a factor that goes linearly from KY (front axle) to KY_R (rear axle), chosen so
# that the painted lip of each wheel arch stands LIP_CLEAR outboard of the tyre's outer face: a wheel can then
# rise behind its lip on bump instead of through it (in the source the lips sit over the tread).
def arch_lip(c, R):
    """Outermost painted point above the tyre within 12 cm of the axle (source space, the car's left)."""
    best = 0.0
    for n in (4, 109, 86):
        co = coords(O(n))
        m = (np.abs(co[:, 1] - c[1]) < 0.12) & (co[:, 2] > c[2] + R - 0.03) & (co[:, 2] < c[2] + R + 0.06) & (co[:, 0] > 0)
        if m.any():
            best = max(best, float(co[m][:, 0].max()))
    return best


lip_f = arch_lip(W['FL']['c'], W['FL']['R'])
lip_r = arch_lip(W['RL']['c'], W['RL']['R'])
face_f = TRACK / 2 + W['FL']['rim_half_w'] * TYRE_R / W['FL']['R'] + TYRE_OVER
face_r = TRACK / 2 + W['RL']['rim_half_w'] * TYRE_R / W['RL']['R'] + TYRE_OVER
KY = (face_f + LIP_CLEAR) / (S * lip_f)
KY_R = (face_r + LIP_CLEAR) / (S * lip_r)
log('scale S', round(S, 5), 'lateral factor front/rear', round(KY, 5), round(KY_R, 5), 'src wheelbase', round(d_side, 4),
    'src front/rear centre x', round(cf[0], 4), round(cr[0], 4), 'src arch lips front/rear', round(lip_f, 4), round(lip_r, 4),
    'tyre faces front/rear', round(face_f, 4), round(face_r, 4))

# ----------------------------------------------------------------------------------------------------------
# 3. transforms
# ----------------------------------------------------------------------------------------------------------
R90 = np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]], dtype=np.float64)  # src (x left, -y fwd) -> vehicle (x fwd, y left)


def mat4(A, t):
    M = np.eye(4)
    M[:3, :3] = A
    M[:3, 3] = t
    return M


D = np.diag([S, S * KY, S])
A1 = D @ R90
pf = A1 @ cf
pr = A1 @ cr
alpha = -math.atan2(pf[2] - pr[2], pf[0] - pr[0])  # pitch that levels the axle line
ca, sa = math.cos(alpha), math.sin(alpha)
RP = np.array([[ca, 0, -sa], [0, 1, 0], [sa, 0, ca]])
A_body = RP @ A1
mid = 0.5 * (A_body @ cf + A_body @ cr)
t_body = np.array([-mid[0], 0.0, TYRE_R - mid[2] + RIDE_LIFT])
B = mat4(A_body, t_body)


def taper_factor(x):
    t = np.clip((WHEELBASE / 2 - x) / WHEELBASE, -0.6, 1.6)
    return 1.0 + (KY_R / KY - 1.0) * t


def body_point(p_src):
    q = A_body @ np.asarray(p_src, dtype=np.float64) + t_body
    q[1] *= float(taper_factor(q[0]))
    return q


def taper(obj):
    co = coords(obj)
    co[:, 1] *= taper_factor(co[:, 0])
    set_coords(obj, co)


log('body pitch (deg)', round(math.degrees(alpha), 4), 'front centre ->', np.round(body_point(cf), 4),
    'rear centre ->', np.round(body_point(cr), 4))

NODE_POS = {
    'FL': (WHEELBASE / 2, TRACK / 2, TYRE_R),
    'FR': (WHEELBASE / 2, -TRACK / 2, TYRE_R),
    'RL': (-WHEELBASE / 2, TRACK / 2, TYRE_R),
    'RR': (-WHEELBASE / 2, -TRACK / 2, TYRE_R),
}
for k, w in W.items():
    w['s'] = TYRE_R / w['R']
    w['M'] = mat4(w['s'] * R90, -(w['s'] * R90) @ w['c'])
    body_pos = body_point(w['c'])
    w['offset'] = [round(float(NODE_POS[k][i] - body_pos[i]), 4) for i in range(3)]
    log('wheel', k, 'assembly scale', round(w['s'], 4), 'node offset vs designed position (m)', w['offset'])

# ----------------------------------------------------------------------------------------------------------
# 4. wheels and brakes
# ----------------------------------------------------------------------------------------------------------
WHEEL_PARTS = {
    # key: (rim, inlays, hub bell, centre cap, disc, tyre, caliper body, caliper bolts, split-by-side?)
    'FL': dict(rim=43, inlay=44, hub=47, cap=48, disc=46, tyre=50, cal=41, bolts=40, split=None),
    'FR': dict(rim=57, inlay=58, hub=61, cap=62, disc=60, tyre=64, cal=55, bolts=54, split=None),
    'RL': dict(rim=96, inlay=97, hub=101, cap=100, disc=99, tyre=103, cal=16, bolts=15, split=True),
    'RR': dict(rim=96, inlay=97, hub=101, cap=100, disc=99, tyre=103, cal=16, bolts=15, split=False),
}
WHEEL_MAT = dict(rim='wheel_gold', inlay='trim_black', hub='metal_satin', cap='trim_black', disc='brake_disc',
                 cal='caliper', bolts='metal_satin')
WHEEL_DEC = dict(rim=0.24, inlay=0.3, hub=0.025, cap=0.45, disc=0.5, cal=0.085, bolts=0.15)
WHEEL_SMOOTH = dict(rim=40, inlay=36, hub=62, cap=40, disc=40, cal=55, bolts=50)  # sharp-edge angle after decimation

final_objs = []
report_wheels = {}
for key, spec in WHEEL_PARTS.items():
    w = W[key]
    parts = {}
    for role in ('rim', 'inlay', 'hub', 'cap', 'disc', 'cal', 'bolts'):
        src = O(spec[role])
        ob = duplicate(src, '%s_%s' % (key, role))
        if spec['split'] is not None:
            keep_side(ob, spec['split'])
        parts[role] = ob
    # the "MH" emblem floats on the centre nut: ring + two letter parts, all within a few cm of the axle
    c = w['c']

    def near_axle(n, mn, mx, c=c):
        mid_ = 0.5 * (mn + mx)
        return math.hypot(mid_[1] - c[1], mid_[2] - c[2]) < 0.03 and max(mx[1] - mn[1], mx[2] - mn[2]) < 0.075

    delete_islands(parts['inlay'], near_axle, 'wheel-centre emblem')

    # ... and the nut face of the rim mesh is a flat letter-shaped part over a stencil disc with the same letters
    # cut out: drop both and close the nut with a plain disc.
    def nut_logo(n, mn, mx, c=c):
        mid_ = 0.5 * (mn + mx)
        dy, dz = mx[1] - mn[1], mx[2] - mn[2]
        return (mx[0] - mn[0]) < 0.0015 and math.hypot(mid_[1] - c[1], mid_[2] - c[2]) < 0.02 and max(dy, dz) < 0.07

    gone = delete_islands(parts['rim'], nut_logo, 'wheel-nut logo + stencil disc')
    if gone:
        big = max(gone, key=lambda g: max(g[2][1] - g[1][1], g[2][2] - g[1][2]))
        nut_r = 0.5 * max(big[2][1] - big[1][1], big[2][2] - big[1][2])
        nut_x = min(g[1][0] for g in gone) if c[0] > 0 else max(g[2][0] for g in gone)
        segs = 32
        dv = [(nut_x, c[1], c[2])] + [(nut_x, c[1] + nut_r * math.cos(2 * math.pi * i / segs), c[2] + nut_r * math.sin(2 * math.pi * i / segs)) for i in range(segs)]
        df = [(0, 1 + i, 1 + (i + 1) % segs) for i in range(segs)]
        nut_disc = new_mesh_object('%s_nutdisc' % key, dv, df)
        if nut_disc.data.polygons[0].normal.x * (1.0 if c[0] > 0 else -1.0) < 0:
            nut_disc.data.flip_normals()
        parts['rim'] = join([parts['rim'], nut_disc], '%s_rim' % key)

    # blank pad over the lettering cut-outs of the caliper (and drop the letter counters under it)
    lmn, lmx = LETTER_BOX[key]
    left_side = c[0] > 0
    m_ = 0.005

    def under_pad(n, mn, mx, lmn=lmn, lmx=lmx):
        return n < 600 and mn[1] > lmn[1] - m_ and mx[1] < lmx[1] + m_ and mn[2] > lmn[2] - m_ and mx[2] < lmx[2] + m_

    delete_islands(parts['cal'], under_pad, 'caliper letter counters')
    cco = coords(parts['cal'])
    foot = cco[(cco[:, 1] > lmn[1] - m_) & (cco[:, 1] < lmx[1] + m_) & (cco[:, 2] > lmn[2] - m_) & (cco[:, 2] < lmx[2] + m_)]
    if left_side:
        face = max(float(lmx[0]), float(foot[:, 0].max()) if len(foot) else -1e9)
        x_front, x_back = face + 0.0012, face - 0.008
    else:
        face = min(float(lmn[0]), float(foot[:, 0].min()) if len(foot) else 1e9)
        x_front, x_back = face - 0.0012, face + 0.008
    pad_ob = make_plaque('%s_pad' % key, 0.5 * (lmn[1] + lmx[1]), 0.5 * (lmn[2] + lmx[2]),
                         0.5 * (lmx[1] - lmn[1]) + m_, 0.5 * (lmx[2] - lmn[2]) + m_, x_front, x_back)
    bake(pad_ob, w['M'], keep_normals=False)
    smooth(pad_ob, 30)
    set_material(pad_ob, MAT['caliper'])
    log('caliper pad', key, 'lettering box', np.round(lmn, 4), np.round(lmx, 4), 'face x', round(face, 4))
    for role, ob in parts.items():
        dec = WHEEL_DEC[role]
        if dec is not None:
            weld(ob)
            bake(ob, w['M'], keep_normals=False)
            decimate(ob, dec)
            smooth(ob, WHEEL_SMOOTH[role])
        else:
            bake(ob, w['M'], keep_normals=True)
        set_material(ob, MAT[WHEEL_MAT[role]])
        drop_uvs(ob)
        tag(ob, '%s %s %s' % (key, role, WHEEL_MAT[role]))
    # tyre: generated, sized from the (scaled) rim so that it seats on the rim lip
    rim_co = coords(parts['rim'])
    rim_rad = np.hypot(rim_co[:, 0], rim_co[:, 2])
    rim_R = float(rim_rad.max())
    lip_y = rim_co[rim_rad > rim_R - 0.015][:, 1]  # the two flanges
    lip_lo, lip_hi = float(lip_y.min()), float(lip_y.max())
    rim_hw = 0.5 * (lip_hi - lip_lo)
    rim_cy = 0.5 * (lip_hi + lip_lo)
    tyre_hw = w['half_w'] * w['s']
    log('rim', key, 'R', round(rim_R, 4), 'flanges y', round(lip_lo, 4), round(lip_hi, 4), 'bbox y',
        round(float(rim_co[:, 1].min()), 4), round(float(rim_co[:, 1].max()), 4), 'src tyre half w (scaled)', round(tyre_hw, 4))
    tyre_h = rim_hw + TYRE_OVER - 0.0018  # the sidewall ridge adds 1.8 mm
    tyre = make_tyre('%s_tyre' % key, TYRE_R, rim_R - 0.002, rim_hw, tyre_h)
    tco = coords(tyre)
    tco[:, 1] += rim_cy  # seat the tyre on the rim
    set_coords(tyre, tco)
    set_material(tyre, MAT['tyre'])
    tag(tyre, '%s tyre' % key)
    tag(pad_ob, '%s caliper pad' % key)
    wheel = join([parts['rim'], parts['inlay'], parts['hub'], parts['cap'], parts['disc'], tyre], 'wheel_%s' % key)
    wheel.location = NODE_POS[key]
    brake = join([parts['cal'], parts['bolts'], pad_ob], 'brake_%s' % key)
    brake.location = NODE_POS[key]
    final_objs += [wheel, brake]
    wc = coords(wheel)
    report_wheels[key] = {
        'node': list(NODE_POS[key]), 'tyre_radius': round(float(np.hypot(wc[:, 0], wc[:, 2]).max()), 4),
        'width': round(float(wc[:, 1].max() - wc[:, 1].min()), 4), 'rim_radius': round(rim_R, 4),
        'rim_half_width': round(rim_hw, 4), 'rim_centre_y_in_node': round(rim_cy, 4), 'tyre_half_width': round(tyre_h + 0.0018, 4),
        'bounds_centre_y_in_node': round(float(0.5 * (wc[:, 1].max() + wc[:, 1].min())), 4),
        'designed_offset': w['offset'], 'triangles': tri_count(wheel) + tri_count(brake),
    }
    log('built wheel', key, report_wheels[key])

# source wheel objects are no longer needed
for n in (43, 44, 46, 47, 48, 50, 41, 40, 57, 58, 60, 61, 62, 64, 55, 54, 96, 97, 99, 100, 101, 103, 16, 15):
    ob = O(n)
    if ob is not None:
        bpy.data.objects.remove(ob, do_unlink=True)

# ----------------------------------------------------------------------------------------------------------
# 5. body, glass, cockpit
# ----------------------------------------------------------------------------------------------------------
# number plate and the two emblem shields are loose parts of the big "tub" mesh
def plate_or_badge(n, mn, mx):
    size = mx - mn
    plate = abs(mn[0] + mx[0]) < 0.02 and 0.25 < size[0] < 0.36 and mn[1] > 2.1 and size[1] < 0.03 and 0.1 < size[2] < 0.2
    badge = abs(mn[0] + mx[0]) < 0.01 and size[0] < 0.06 and size[1] < 0.075 and size[2] < 0.085 and n > 300 and (
        (mn[1] < -1.25 and mx[1] > -1.4 and mn[2] > 0.58) or (mn[1] > 2.15 and mn[2] > 0.6))
    return plate or badge


removed_body = delete_islands(O(9), plate_or_badge, 'number plate + emblem shields')

# The tail emblem sat in a shield-shaped pocket of the painted rear panel: close the pocket flush.
caps_paint = [c_ for c_ in [cap_hole(O(4), np.array([-0.04, 2.16, 0.61]), np.array([0.04, 2.25, 0.75]), 'tail_cap')] if c_]
caps_cockpit = []
if CONSOLE_BOX is not None:
    for n_, mat_ in ((116, 'interior'), (121, 'interior'), (118, 'trim_black')):
        c_ = cap_hole(O(n_), CONSOLE_BOX[0], CONSOLE_BOX[1], 'console_cap_%d' % n_)
        if c_:
            caps_cockpit.append((c_, mat_))

# grille meshes were split at 65k vertices by the exporter: put them back together before reducing them
grille = join([O(18), O(19), O(20)], 'grille_src')
weld(grille)

# source object -> (material, decimate ratio or None, keep authored normals). The ratios follow what the game's
# cameras see (the "share_of_view" and area columns of the report): paint, glass and the big black panels keep
# every triangle; small or half-hidden parts that were modelled very finely are reduced hard.
BODY = {
    4: ('paint', None, True), 109: ('paint', None, True), 86: ('paint', None, True),
    5: ('carbon', None, True), 7: ('carbon', None, True), 9: ('carbon', 0.2, False),
    11: ('matte_black', 0.28, False), 12: ('exhaust', 0.5, False),
    22: ('trim_black', 0.25, False), 24: ('light_front', None, True), 25: ('trim_black', 0.3, False),
    26: ('dark_chrome', 0.25, False), 27: ('trim_black', 0.25, False), 28: ('lens', 0.3, False),
    29: ('matte_black', None, True), 30: ('light_rear', 0.35, False),
    32: ('carbon', 0.6, False), 34: ('trim_black', None, True),
    36: ('dark_chrome', None, True), 73: ('dark_chrome', 0.4, False), 74: ('trim_black', None, True),
    83: ('dark_chrome', None, True), 87: ('dark_chrome', 0.3, False), 88: ('trim_black', 0.3, False),
    67: ('carbon', 0.6, False), 70: ('carbon', 0.6, False),
    92: ('trim_black', None, True), 94: ('trim_black', 0.4, False),
    126: ('trim_black', 0.3, False), 129: ('trim_black', None, True), 130: ('trim_black', 0.35, False),
    110: ('carbon', 0.16, False), 111: ('accent_bronze', 0.25, False), 112: ('mirror', None, True),
    114: ('dark_chrome', 0.3, False),
}
GLASS = {128: ('glass', None, True), 125: ('glass', None, True)}
COCKPIT = {
    116: ('interior', 0.26, False), 117: ('leather', 0.3, False), 113: ('leather', 0.5, False),
    118: ('trim_black', 0.6, False), 119: ('metal_satin', 0.4, False), 120: ('accent_bronze', None, True),
    121: ('interior', None, True), 122: ('trim_black', 0.1, False), 123: ('accent_bronze', 0.5, False),
    132: ('accent_bronze', 0.3, False), 134: ('carbon', 0.45, False),
}


part_tris = {}


def process(table):
    out = []
    for n, (mat, dec, keep) in table.items():
        ob = O(n)
        if ob is None:
            log('WARNING: missing source object', n)
            continue
        if keep:
            bake(ob, B, keep_normals=True)
            taper(ob)
            arch_clearance(ob, True, arches)
        else:
            weld(ob)
            bake(ob, B, keep_normals=False)
            taper(ob)
            decimate(ob, dec)
            arch_clearance(ob, False, arches)
            smooth(ob, 38)
        set_material(ob, MAT[mat])
        drop_uvs(ob)
        tag(ob, 'Object_%d %s' % (n, mat))
        part_tris['Object_%d %s' % (n, mat)] = tri_count(ob)
        out.append(ob)
    return out


# ----------------------------------------------------------------------------------------------------------
# arch clearance
# ----------------------------------------------------------------------------------------------------------
# A tyre is a cylinder with rounded shoulders. Seen from the body it sweeps a volume: up by the bump travel
# (and down by the droop), and at the front through the steering lock about the vertical axis of its hub.
# swept_sd() is the signed distance to the union of the four swept volumes. Every body vertex closer than the
# margin is moved out along the distance gradient; a soft step (softplus) blends the moved surface into the
# untouched one, so a lip that hugged the tread becomes a smooth arch around the wheel's whole travel.
DROOP_TRAVEL = 0.06


def steer_samples(lock_deg, n=13):
    return [math.radians(a) for a in np.linspace(-lock_deg, lock_deg, n)]


# What the front wheels must be able to do without touching the body: the whole bump travel with the wheels
# nearly straight, and the whole steering lock up to ARCH_LOCK_BUMP of compression (a hard hairpin loads the
# outer front wheel by about that much); in between the two shrink together. Full lock at full bump would need
# the lip a hand's width from the tyre, and does not happen on the road.
ARCH_LOCK_BUMP = 0.036
ENVELOPE = [(BUMP_TRAVEL, steer_samples(STEER_LOCK_DEG / 3, 7)), (0.5 * (BUMP_TRAVEL + ARCH_LOCK_BUMP), steer_samples(STEER_LOCK_DEG * 2 / 3, 11)),
            (ARCH_LOCK_BUMP, steer_samples(STEER_LOCK_DEG, 13))]


def swept_sd(P, bump=None, steer=None, shoulder=ARCH_ROUND, soft=0.0):
    """Signed distance (m, negative inside) from the points P (vehicle frame) to the volume the four tyres sweep.
    Without `bump` and `steer` it is the whole envelope above; with them, one bump travel and a list of steering
    angles. `shoulder` is the rounding radius of the tyre section: the big ARCH_ROUND gives a distance field
    without creases to move the bodywork with, TYRE_SHOULDER is the true tyre. With `soft` (m) the union over
    the wheel positions is a smooth minimum: not a distance any more, but its gradient turns smoothly from one
    position's direction to the next, which is what the bodywork is moved along."""
    if bump is None and steer is None:
        cases = ENVELOPE
    else:
        cases = [(BUMP_TRAVEL if bump is None else bump, [0.0] if steer is None else steer)]
    best = np.full(len(P), 1e9)
    for key, pos in NODE_POS.items():
        rw = report_wheels[key]
        h = rw['tyre_half_width']
        X = P[:, 0] - pos[0]
        L = P[:, 1] - (pos[1] + rw['rim_centre_y_in_node'])
        Z = P[:, 2] - pos[2]
        near = (np.abs(X) < 0.65) & (np.abs(L) < 0.55) & (Z > -0.5) & (Z < 0.65)
        if not near.any():
            continue
        Xn, Ln, Zn = X[near], L[near], Z[near]
        d = np.full(len(Xn), 1e9)
        acc = np.zeros(len(Xn))
        for bump_, angles in (cases if key[0] == 'F' else [(max(c_[0] for c_ in cases), [0.0])]):
            az = Zn - np.clip(Zn, -DROOP_TRAVEL, bump_)
            for delta in angles:
                cd, sn = math.cos(delta), math.sin(delta)
                Xr = Xn * cd + Ln * sn
                Lr = -Xn * sn + Ln * cd
                qx = np.hypot(Xr, az) - (TYRE_R - shoulder)
                qy = np.abs(Lr) - (h - shoulder)
                di = np.minimum(np.maximum(qx, qy), 0.0) + np.hypot(np.maximum(qx, 0.0), np.maximum(qy, 0.0)) - shoulder
                if soft > 0:
                    acc += np.exp(np.clip(-di / soft, -60.0, 60.0))
                d = np.minimum(d, di)
        if soft > 0:
            d = -soft * np.log(np.maximum(acc, 1e-300))
        best[near] = np.minimum(best[near], d)
    return best


def sd_gradient(P, eps=4e-4, soft=0.0):
    """Unit gradient of swept_sd over the whole envelope (of its smooth-minimum version with `soft`)."""
    kw_ = dict(soft=soft)
    g = np.empty((len(P), 3))
    for k in range(3):
        e = np.zeros(3)
        e[k] = eps
        g[:, k] = (swept_sd(P + e, **kw_) - swept_sd(P - e, **kw_)) / (2 * eps)
    ln = np.linalg.norm(g, axis=1, keepdims=True)
    return np.where(ln > 1e-6, g / np.maximum(ln, 1e-6), 0.0)


def vertex_normals(me):
    nl = len(me.loops)
    vi = np.empty(nl, np.int32)
    me.loops.foreach_get('vertex_index', vi)
    cn = np.empty(nl * 3, np.float32)
    me.corner_normals.foreach_get('vector', cn)
    vn = np.zeros((len(me.vertices), 3), np.float64)
    vn[vi] = cn.reshape(-1, 3)
    return vn


def arch_clearance(obj, keep_normals, stats):
    """Moves the vertices of obj (already in the vehicle frame) out of the tyres' swept volumes."""
    co = coords(obj)
    if len(co) == 0:
        return
    d0 = swept_sd(co)
    sel = d0 < ARCH_MARGIN + 10 * ARCH_BLEND
    if not sel.any():
        return
    P = co[sel].copy()
    d = d0[sel]
    x = (d - ARCH_MARGIN) / ARCH_BLEND
    target = ARCH_MARGIN + ARCH_BLEND * np.logaddexp(0.0, x)  # softplus: -> margin deep inside, -> d far outside
    slope = 1.0 / (1.0 + np.exp(-x))  # d(target)/d(d)
    # The distance comes from the swept volume itself. The direction comes from its smooth-minimum version: the
    # plain union has creases where the nearest wheel position jumps (straight ahead / locked, low / high), and
    # moving neighbouring vertices along the two sides of a crease tears the arch lip.
    g0 = sd_gradient(P, soft=ARCH_SOFT)
    off_ = (g0 * sd_gradient(P)).sum(1) < 0.3
    for it in range(10):
        P += np.clip(target - swept_sd(P), -0.003, 0.015)[:, None] * g0
    moved = np.linalg.norm(P - co[sel], axis=1)
    far = moved > ARCH_MAX_MOVE  # nothing should need more: keep such strays within bounds
    if far.any():
        P[far] = co[sel][far] + (P[far] - co[sel][far]) * (ARCH_MAX_MOVE / moved[far])[:, None]
        moved[far] = ARCH_MAX_MOVE
    stats_far = int(far.sum())
    short = swept_sd(P) < ARCH_MARGIN * 0.5
    if keep_normals:
        vn = vertex_normals(obj.data)
        n = vn[sel]
        # normals transform with the inverse transpose of the deformation: the part along the gradient grows
        # as the surface is flattened onto the clearance surface
        n = n + ((1.0 - slope) / np.maximum(slope, 0.03) * (n * g0).sum(1))[:, None] * g0
        ln = np.linalg.norm(n, axis=1, keepdims=True)
        vn[sel] = np.where(ln > 1e-9, n / np.maximum(ln, 1e-9), vn[sel])
    old_co = co.copy()
    co[sel] = P
    set_coords(obj, co)
    # how unevenly neighbours moved: |difference of the two displacements| / edge length, per mesh edge
    me_ = obj.data
    ev = np.empty(len(me_.edges) * 2, np.int32)
    me_.edges.foreach_get('vertices', ev)
    ev = ev.reshape(-1, 2)
    disp = co - old_co
    touched = (np.abs(disp[ev[:, 0]]).sum(1) + np.abs(disp[ev[:, 1]]).sum(1)) > 1e-4
    el = np.linalg.norm(old_co[ev[touched, 0]] - old_co[ev[touched, 1]], axis=1)
    strain = np.linalg.norm(disp[ev[touched, 0]] - disp[ev[touched, 1]], axis=1) / np.maximum(el, 1e-4)
    strain = strain[el > 0.002]
    if keep_normals:
        obj.data.normals_split_custom_set_from_vertices(vn.tolist())
        obj.data.update()
    big = moved > 0.001
    if big.any():
        mats = [sl.material.name if sl.material else '?' for sl in obj.material_slots]
        stats.append({'object': obj.name, 'material': mats[0] if mats else '?', 'vertices_moved_over_1mm': int(big.sum()),
                      'edges_strained_over_0.5': int((strain > 0.5).sum()), 'edges_strained_over_1': int((strain > 1.0).sum()),
                      'edges_touched': int(len(strain)),
                      'direction_off_the_gradient': int(off_.sum()), 'capped': stats_far, 'still_closer_than_half_margin': int(short.sum()),
                      'max_move_mm': round(float(moved.max()) * 1000, 1), 'median_move_mm': round(float(np.median(moved[big])) * 1000, 1),
                      'over_10mm': int((moved > 0.010).sum()), 'over_20mm': int((moved > 0.020).sum())})


arches = []


# driver's eye from the left seat (source space), before the seat mesh is transformed
seat = coords(O(117))
left = seat[(seat[:, 0] > 0.15)]
seat_cx = float(0.5 * (left[:, 0].min() + left[:, 0].max()))
top = left[left[:, 2] > left[:, 2].max() - 0.12]  # headrest
head_front = float(top[:, 1].min())
head_top = float(left[:, 2].max())
hub_src = SW_M[:3, 3].copy()
eye_src = np.array([hub_src[0], head_front - 0.20, head_top - 0.115])
log('seat centre x', round(seat_cx, 3), 'steering hub', np.round(hub_src, 3), 'headrest front y', round(head_front, 3),
    'top z', round(head_top, 3), 'eye (src)', np.round(eye_src, 3))

body_parts = process(BODY)
for c_ in caps_paint:
    bake(c_, B, keep_normals=True)
    taper(c_)
    set_material(c_, MAT['paint'])
    body_parts.append(c_)
# The grilles are fine wire lattices (237 000 triangles in the source): at driving distance they are sub-pixel
# and shimmer. Each lattice island becomes one smooth panel with texture coordinates in metres; the game's
# "grille" material draws the mesh and fades it to a flat tone before it can alias.
bake(grille, B, keep_normals=False)
taper(grille)
bm = bmesh.new()
bm.from_mesh(grille.data)
gv, gt, guv = [], [], []
grille_report = []
car_mid = np.array([0.0, 0.0, 0.45])
for comp in islands(bm):
    if len(comp) < 500:
        continue
    gco = np.array([v.co[:] for v in comp])
    gfaces = set()
    for v in comp:
        gfaces.update(v.link_faces)
    samples = np.concatenate([gco, np.array([f.calc_center_median()[:] for f in gfaces])])
    hint = gco.mean(0) - car_mid
    res = lattice_panel(gco, samples, hint)
    if res is None:
        log('WARNING: no panel for a grille island of', len(comp), 'vertices')
        continue
    pv, pt, puv, pn = res
    base_ = sum(len(a) for a in gv)
    gv.append(pv)
    gt.append(pt + base_)
    guv.append(puv)
    grille_report.append({'lattice_triangles': len(gfaces), 'panel_triangles': len(pt), 'normal': [round(float(x), 3) for x in pn],
                          'centre': [round(float(x), 3) for x in gco.mean(0)]})
bm.free()
bpy.data.objects.remove(grille, do_unlink=True)
gv = np.concatenate(gv)
gt = np.concatenate(gt)
guv = np.concatenate(guv)
grille = new_mesh_object('grille', gv.tolist(), gt.tolist())
gme = grille.data
gme.polygons.foreach_set('use_smooth', [True] * len(gme.polygons))
gl = gme.uv_layers.new(name='UVMap')
gvi = np.empty(len(gme.loops), np.int32)
gme.loops.foreach_get('vertex_index', gvi)
gl.data.foreach_set('uv', guv[gvi].astype(np.float32).ravel())
set_material(grille, MAT['grille'])
tag(grille, 'grille panels')
arch_clearance(grille, False, arches)
part_tris['grille'] = tri_count(grille)
log('grille panels', grille_report)
body = join(body_parts, 'body')
canopy = join(process(GLASS), 'canopy_glass')
cockpit_parts = process(COCKPIT)
for c_, mat_ in caps_cockpit:
    bake(c_, B, keep_normals=True)
    taper(c_)
    set_material(c_, MAT[mat_])
    cockpit_parts.append(c_)
cockpit = join(cockpit_parts, 'cockpit')
grille.parent = body
final_objs += [body, grille, canopy, cockpit]
log('arch clearance', arches)

# ----------------------------------------------------------------------------------------------------------
# 6. steering wheel: straighten, drop the embossed emblem pad, pivot on the game's column axis
# ----------------------------------------------------------------------------------------------------------
sw_objs = [O(n) for n in SW_IDS]
for ob in sw_objs:
    ob.parent = None
    ob.matrix_world = Matrix.Identity(4)
# the centre pad (largest leather part) carries an embossed "MH": replace it with a plain pad
weld(O(78))
bm = bmesh.new()
bm.from_mesh(O(78).data)
comps = sorted(islands(bm), key=len, reverse=True)
pad = np.array([v.co[:] for v in comps[0]])
pmn, pmx = pad.min(0), pad.max(0)
bmesh.ops.delete(bm, geom=comps[0], context='VERTS')
bm.to_mesh(O(78).data)
bm.free()
log('steering pad (local) min', np.round(pmn, 3), 'max', np.round(pmx, 3), 'verts', len(pad))

A_sw = SW_M[:3, :3]
sc = np.linalg.norm(A_sw, axis=0)  # local axis lengths in the source
# In Blender's local frame the wheel lies in the local XY plane: X is its mirror axis (lateral), Y points
# from the hub to the top of the rim, Z is the column axis.
up_w = R90 @ (A_sw[:, 1] / sc[1])
ax_w = R90 @ (A_sw[:, 2] / sc[2])
A_drv = np.array(STEER_AXIS)
U = np.array([0.436, 0.0, 0.9])
U /= np.linalg.norm(U)
sA = 1.0 if float(ax_w @ A_drv) > 0 else -1.0
sU = 1.0 if float(up_w @ U) > 0 else -1.0
Lv = np.array([0.0, 1.0, 0.0])
N_ = np.column_stack([Lv, sU * U, sA * A_drv])
if np.linalg.det(N_) * np.linalg.det(A_sw) < 0:
    N_[:, 0] *= -1
N_sw = N_ @ np.diag(sc * S)
turn = math.degrees(math.atan2(float(up_w @ np.array([0.0, 1.0, 0.0])), float(up_w @ U)))
log('steering wheel: source column axis (vehicle frame)', np.round(ax_w, 3), 'tilt vs the game axis (deg)',
    round(math.degrees(math.acos(min(1.0, abs(float(ax_w @ A_drv))))), 2), 'source turn angle (deg)', round(turn, 1),
    'signs', sA, sU, 'local scale', np.round(sc, 4))
hub_final = body_point(hub_src)

# plain pad, in the steering wheel's local frame
pad_r = 0.25 * ((pmx[0] - pmn[0]) + (pmx[1] - pmn[1]))
pad_c = 0.5 * (pmn + pmx)
toward = sA  # the face looks at the driver: local +Z maps to sA * A_drv
face_z = pmx[2] if toward > 0 else pmn[2]
pad_depth = (pmx[2] - pmn[2]) * 0.9
padob = make_disc_pad('sw_pad', pad_r, pad_depth, toward)
pco = coords(padob)
pco[:, 0] += pad_c[0]
pco[:, 1] += pad_c[1]
pco[:, 2] += face_z - toward * 0.1 * pad_depth
set_coords(padob, pco)
set_material(padob, MAT['leather'])

SW_MAT = {77: 'trim_black', 78: 'leather', 79: 'metal_satin', 80: 'trim_black'}
M_sw = mat4(N_sw, np.zeros(3))
for n in SW_IDS:
    ob = O(n)
    weld(ob)
    bake(ob, M_sw, keep_normals=False)
    decimate(ob, 0.3 if n in (78, 79) else None)
    smooth(ob, 38)
    set_material(ob, MAT[SW_MAT[n]])
    drop_uvs(ob)
    tag(ob, 'steering Object_%d %s' % (n, SW_MAT[n]))
bake(padob, M_sw, keep_normals=False)
smooth(padob, 40)

# The round pod at the top of the wheel has a blank flat face: the instrument binnacle of this car. Replace the
# face by a disc with texture coordinates (u to the driver's right, v up the wheel) so the game can draw a live
# display on it.
display = None
A_drv = np.array(STEER_AXIS)
best_face = None
for n in (77, 80):
    ob = O(n)
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    for comp in islands(bm):
        if not (8 <= len(comp) <= 200):
            continue
        cs = np.array([v.co[:] for v in comp])
        cc = cs.mean(0)
        _, sv, vt_ = np.linalg.svd(cs - cc, full_matrices=False)
        flat = sv[2] / math.sqrt(len(cs))
        rad = float(np.linalg.norm(cs - cc, axis=1).max())
        round_ = sv[1] / max(sv[0], 1e-9)
        if flat < 3e-4 and abs(float(vt_[2] @ A_drv)) > 0.97 and 0.03 < rad < 0.06 and round_ > 0.85 and cc[0] > 0.06 and abs(cc[1]) < 0.02:
            if best_face is None or rad > best_face[2]:
                best_face = (n, cc, rad, [v.index for v in comp])
    bm.free()
if best_face is not None:
    n_, fc, fr, fidx = best_face
    ob = O(n_)
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bm.verts.ensure_lookup_table()
    bmesh.ops.delete(bm, geom=[bm.verts[i] for i in fidx], context='VERTS')
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()
    right = np.array([0.0, -1.0, 0.0])  # vehicle frame: +Y is the car's left
    upw = np.cross(A_drv, right)
    upw /= np.linalg.norm(upw)
    if upw[2] < 0:
        upw = -upw
    seg = 48
    centre = fc + A_drv * 0.0004  # a hair proud of the old face, towards the driver
    dverts = [tuple(centre)]
    duv = [(0.5, 0.5)]
    for i in range(seg):
        a = 2 * math.pi * i / seg
        dverts.append(tuple(centre + fr * (math.cos(a) * right + math.sin(a) * upw)))
        duv.append((0.5 + 0.5 * math.cos(a), 0.5 + 0.5 * math.sin(a)))
    dfaces = [(0, 1 + i, 1 + (i + 1) % seg) for i in range(seg)]
    display = new_mesh_object('instrument_display', dverts, dfaces)
    if float(np.array(display.data.polygons[0].normal[:]) @ A_drv) < 0:
        display.data.flip_normals()
    dme = display.data
    dme.polygons.foreach_set('use_smooth', [True] * len(dme.polygons))
    dl = dme.uv_layers.new(name='UVMap')
    dvi = np.empty(len(dme.loops), np.int32)
    dme.loops.foreach_get('vertex_index', dvi)
    dl.data.foreach_set('uv', np.array(duv, np.float32)[dvi].ravel())
    dme.normals_split_custom_set_from_vertices([tuple(A_drv)] * len(dverts))
    set_material(display, MAT['screen'])
    log('instrument face: object', n_, 'centre (wheel frame)', np.round(fc, 4), 'radius', round(fr, 4), 'removed vertices', len(fidx))
else:
    log('WARNING: no instrument face found on the steering wheel')

steer = join([O(n) for n in SW_IDS] + [padob], 'steering_wheel')
steer.location = tuple(hub_final)
steer.parent = cockpit
final_objs.append(steer)
if display is not None:
    display.parent = steer
    final_objs.append(display)

# ----------------------------------------------------------------------------------------------------------
# 7. cockpit camera (driver's eye, left seat)
# ----------------------------------------------------------------------------------------------------------
eye = body_point(eye_src)
cam = bpy.data.objects.new('cockpit_camera', None)
cam.empty_display_size = 0.1
scene.collection.objects.link(cam)
cam.location = tuple(eye)
cam.rotation_euler = (0.0, 0.0, -math.pi / 2)  # glTF: local -Z looks along +X (forward)
final_objs.append(cam)

# ----------------------------------------------------------------------------------------------------------
# 8. clean the scene; orient every surface; drop what no camera can see; twins for two-sided sheets
# ----------------------------------------------------------------------------------------------------------
keep = set(o.name for o in final_objs)
for o in list(bpy.data.objects):
    if o.name not in keep:
        bpy.data.objects.remove(o, do_unlink=True)
UV_OBJECTS = {'grille', 'instrument_display'}  # the only meshes that carry texture coordinates
for o in final_objs:
    if o.type == 'MESH' and o.name not in UV_OBJECTS:
        drop_uvs(o)
bpy.context.view_layer.update()

# The source renders every material double-sided, its face winding / normals are not reliable (whole panels
# are wound inwards, many panels are single sheets seen from both sides), and two thirds of its triangles are
# inside the car where nothing ever looks. The game draws every material except the glass single-sided, so the
# mesh is made correct and lean on its own:
#   1. cast rays at the car from all around, from the seats and from below, with the wheels on and off, and
#      record which side of each triangle is hit first;
#   2. flip every connected part that is mostly seen from behind (glass and lenses included, in a pass of
#      their own);
#   3. test every triangle that no sampled ray reached from its own centre (parallel views from all around and
#      towards the seats), so that small triangles are not missed;
#   4. keep what was seen plus a ring of neighbours, and measure with fresh rays what a camera would miss;
#   5. sheets that are seen from behind: paint and carbon (the costly shaders, drawn single-sided) get a
#      reversed twin 0.2 mm inside (matt black inside the wheel arches, where the back of a painted panel
#      shows); every other material that is seen from behind anywhere keeps its double-sided flag instead,
#      which costs no triangles;
#   6. make the authored normals agree with the winding.
SEE_THROUGH = {'glass', 'lens'}
ALWAYS_KEPT = {'glass', 'lens', 'tyre', 'light_front', 'light_rear', 'screen', 'grille'}
TWIN_MATERIALS = {'paint', 'carbon', 'grille', 'screen'}
MIN_CAMERA_HEIGHT = 0.12  # no game camera goes lower (the lowest harness view is at 0.35 m)
rng = np.random.default_rng(7)


def tri_data(obj):
    me = obj.data
    me.calc_loop_triangles()
    T = len(me.loop_triangles)
    tv = np.empty(T * 3, np.int32)
    me.loop_triangles.foreach_get('vertices', tv)
    tl = np.empty(T * 3, np.int32)
    me.loop_triangles.foreach_get('loops', tl)
    tm = np.empty(T, np.int32)
    me.loop_triangles.foreach_get('material_index', tm)
    cn = np.empty(len(me.loops) * 3, np.float32)
    me.corner_normals.foreach_get('vector', cn)
    cn = cn.reshape(-1, 3).astype(np.float64)
    tv = tv.reshape(-1, 3)
    tl = tl.reshape(-1, 3)
    uv = None
    if me.uv_layers:
        luv = np.empty(len(me.loops) * 2, np.float32)
        me.uv_layers[0].data.foreach_get('uv', luv)
        vi = np.empty(len(me.loops), np.int32)
        me.loops.foreach_get('vertex_index', vi)
        uv = np.zeros((len(me.vertices), 2), np.float64)
        uv[vi] = luv.reshape(-1, 2)
    part = np.zeros(T, np.int64)
    pa = me.attributes.get('part')
    if pa is not None:
        vals = np.empty(len(me.polygons), np.int32)
        pa.data.foreach_get('value', vals)
        pi = np.empty(T, np.int32)
        me.loop_triangles.foreach_get('polygon_index', pi)
        part = vals[pi].astype(np.int64)
    loc = np.array(obj.matrix_world.translation, dtype=np.float64)
    names = [sl.material.name for sl in obj.material_slots]
    return dict(obj=obj, co=coords(obj), tv=tv, tn=cn[tl], tm=tm, names=names, loc=loc, uv=uv, part=part)


def geo_normals(P):
    c = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
    ln = np.linalg.norm(c, axis=1)
    return c / np.maximum(ln, 1e-20)[:, None], 0.5 * ln


def components(tw, n):
    parent = list(range(n))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a, b, c in tw.tolist():
        ra = find(a)
        rb = find(b)
        if rb != ra:
            parent[rb] = ra
        rc = find(c)
        if rc != ra:
            parent[rc] = ra
    return np.array([find(i) for i in tw[:, 0].tolist()], dtype=np.int64)


def cast(bvh, sub, fn, viewpoints, per_vp, front, back, target_P, target_area):
    """sub: global triangle index of each bvh polygon. Aims at area-weighted random points of target triangles.
    Counts first hits into front / back (either may be None). Returns the number of rays that hit something."""
    cdf = np.cumsum(target_area)
    cdf /= cdf[-1]
    fnl = fn.tolist()
    subl = sub.tolist()
    rc = bvh.ray_cast
    hits = 0
    for vp in viewpoints:
        idx = np.minimum(np.searchsorted(cdf, rng.random(per_vp)), len(cdf) - 1)
        r1 = np.sqrt(rng.random(per_vp))
        r2 = rng.random(per_vp)
        P = target_P[idx]
        tgt = (1 - r1)[:, None] * P[:, 0] + (r1 * (1 - r2))[:, None] * P[:, 1] + (r1 * r2)[:, None] * P[:, 2]
        d = tgt - vp
        d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-12)
        o = (float(vp[0]), float(vp[1]), float(vp[2]))
        for dx, dy, dz in d.tolist():
            hit = rc(o, (dx, dy, dz))
            i = hit[2]
            if i is None:
                continue
            hits += 1
            g = subl[i]
            n = fnl[g]
            if dx * n[0] + dy * n[1] + dz * n[2] < 0.0:
                if front is not None:
                    front[g] += 1
            elif back is not None:
                back[g] += 1
    return hits


def ring(centre, n, dist_lo, dist_hi, el_lo, el_hi, min_z=MIN_CAMERA_HEIGHT):
    az = rng.random(n) * 2 * math.pi
    el = np.radians(el_lo + rng.random(n) * (el_hi - el_lo))
    dist = dist_lo + rng.random(n) * (dist_hi - dist_lo)
    pts = np.column_stack([centre[0] + dist * np.cos(el) * np.cos(az), centre[1] + dist * np.cos(el) * np.sin(az),
                           centre[2] + dist * np.sin(el)])
    pts[:, 2] = np.maximum(pts[:, 2], min_z)
    return pts


def directions(elevations):
    """Unit vectors: (elevation in degrees, number of azimuths) pairs."""
    out = []
    for k, (el, n) in enumerate(elevations):
        e = math.radians(el)
        for i in range(n):
            a = 2 * math.pi * (i + 0.5 * (k % 2)) / n
            out.append((math.cos(e) * math.cos(a), math.cos(e) * math.sin(a), math.sin(e)))
    return np.array(out)


from mathutils.bvhtree import BVHTree  # noqa: E402

mesh_final = [o for o in final_objs if o.type == 'MESH']
data = [tri_data(o) for o in mesh_final]
off = np.cumsum([0] + [len(d['tv']) for d in data])
NT = int(off[-1])
P_all = np.concatenate([(d['co'] + d['loc'])[d['tv']] for d in data])
fn_all, area_all = geo_normals(P_all)
mat_of = np.concatenate([np.array([d['names'][m] for m in d['tm'].tolist()], dtype=object) for d in data])
solid = np.array([m not in SEE_THROUGH for m in mat_of.tolist()])
obj_of = np.concatenate([np.full(len(d['tv']), i) for i, d in enumerate(data)])
part_of = np.concatenate([d['part'] for d in data])
name_of = [d['obj'].name for d in data]
is_wheel = np.array([name_of[i].startswith(('wheel_', 'brake_')) for i in obj_of.tolist()])
log('triangles before the visibility pass', NT, {n: int((obj_of == i).sum()) for i, n in enumerate(name_of)})

front_vis = np.zeros(NT, np.int64)  # first hits from where a game camera can be, car as it stands
back_vis = np.zeros(NT, np.int64)
front_vote = np.zeros(NT, np.int64)  # further orientation votes (from below, wheels off, wheels alone, glass as solid)
back_vote = np.zeros(NT, np.int64)
kept_hit = np.zeros(NT, np.int64)  # seen in a situation that only matters for keeping (not for twins)


def make_bvh(mask):
    sub = np.nonzero(mask)[0]
    Pm = P_all[sub].reshape(-1, 3)
    polys = np.arange(len(Pm)).reshape(-1, 3)
    return BVHTree.FromPolygons(Pm.tolist(), polys.tolist(), all_triangles=True), sub


car_c = np.array([0.0, 0.0, 0.5])
eye_w = np.array(eye, dtype=np.float64)
cabin = np.array([eye_w, eye_w + [0.0, 0.0, 0.05], eye_w + [0.10, 0.04, -0.04], eye_w + [-0.04, -0.05, 0.02], eye_w + [0.03, -0.04, -0.03],
                  eye_w + [-0.03, 0.04, 0.0], eye_w * [1, -1, 1], eye_w * [1, 0, 1] + [-0.15, 0.0, 0.03]])


def outside_views(n_far, n_near, n_low):
    return np.concatenate([ring(car_c, n_far, 6.0, 11.0, 0.0, 85.0), ring(car_c, n_near, 2.6, 4.5, -4.0, 45.0),
                           ring(car_c, n_low, 3.0, 9.0, -1.0, 6.0)])


# A: the car as it stands, from where the game's cameras can be
bvh_solid, sub_solid = make_bvh(solid)
rays = cast(bvh_solid, sub_solid, fn_all, outside_views(300, 200, 100), 4000, front_vis, back_vis, P_all[sub_solid], area_all[sub_solid])
rays += cast(bvh_solid, sub_solid, fn_all, cabin, 40000, front_vis, back_vis, P_all[sub_solid], area_all[sub_solid])
hero_hits = front_vis + back_vis  # how often the game's cameras see each triangle
# ... and from below (a car on its roof, or a camera in a dip): kept, and an orientation vote, but no twins
below = ring(car_c, 60, 3.0, 8.0, -85.0, -8.0, min_z=-50.0)
tmp_f = np.zeros(NT, np.int64)
tmp_b = np.zeros(NT, np.int64)
rays += cast(bvh_solid, sub_solid, fn_all, below, 3000, tmp_f, tmp_b, P_all[sub_solid], area_all[sub_solid])
front_vote += tmp_f
back_vote += tmp_b
kept_hit += tmp_f + tmp_b
# B: wheels and brakes taken off, so that the arches and what is behind the wheels are oriented and kept
m = solid & ~is_wheel
bvh_body, sub_body = make_bvh(m)
tmp_f[:] = 0
tmp_b[:] = 0
rays += cast(bvh_body, sub_body, fn_all, ring(car_c, 180, 2.6, 8.0, -3.0, 60.0), 3000, tmp_f, tmp_b, P_all[sub_body], area_all[sub_body])
front_vote += tmp_f
back_vote += tmp_b
kept_hit += tmp_f + tmp_b
# C: each wheel with its brake on its own. A wheel spins and steers, so whatever can be seen from the outboard
# side at any angle around the axle is seen sooner or later; the inboard side is only seen edge-on.
wheel_bvh = {}
for key in ('FL', 'FR', 'RL', 'RR'):
    m = np.array([name_of[i] in ('wheel_' + key, 'brake_' + key) for i in obj_of.tolist()]) & solid
    bvh, sub = make_bvh(m)
    wheel_bvh[key] = (bvh, sub)
    node = np.array(NODE_POS[key])
    rays += cast(bvh, sub, fn_all, ring(node, 60, 1.2, 2.5, -80.0, 80.0, min_z=-5.0), 2000, front_vote, back_vote, P_all[sub], area_all[sub])
    out_y = 1.0 if NODE_POS[key][1] > 0 else -1.0
    vp = ring(node, 190, 1.2, 2.5, -85.0, 85.0, min_z=-5.0)
    vp = vp[(vp[:, 1] - node[1]) * out_y > -0.45 * np.linalg.norm(vp - node, axis=1)]
    rays += cast(bvh, sub, fn_all, vp, 2500, front_vis, back_vis, P_all[sub], area_all[sub])
# D: glass and lenses as solids, only to orient them
see_idx = np.nonzero(~solid)[0]
if len(see_idx):
    bvh_all, sub_all = make_bvh(np.ones(NT, bool))
    tmp_f[:] = 0
    tmp_b[:] = 0
    rays += cast(bvh_all, sub_all, fn_all, ring(car_c, 120, 3.0, 9.0, 0.0, 80.0), 2000, tmp_f, tmp_b, P_all[see_idx], area_all[see_idx])
    front_vote[see_idx] += tmp_f[see_idx]
    back_vote[see_idx] += tmp_b[see_idx]
log('rays that hit the car', rays)

# --- connected parts per object (welded by position, kept apart per material), and their orientation ---------
parts = []
flip_all = np.zeros(NT, bool)
for i, d in enumerate(data):
    sl = slice(off[i], off[i + 1])
    P = P_all[sl]
    tm = d['tm']
    keyv = np.concatenate([np.round(P.reshape(-1, 3) / 2e-5).astype(np.int64), np.repeat(tm, 3)[:, None].astype(np.int64)], axis=1)
    _, inv = np.unique(keyv, axis=0, return_inverse=True)
    tw = inv.reshape(-1, 3)
    comp = components(tw, int(inv.max()) + 1)
    _, comp = np.unique(comp, return_inverse=True)
    nc = int(comp.max()) + 1
    fo = front_vis[sl] + front_vote[sl]
    bo = back_vis[sl] + back_vote[sl]
    cf_ = np.bincount(comp, weights=fo, minlength=nc)
    cb_ = np.bincount(comp, weights=bo, minlength=nc)
    flip = (cb_ > cf_)[comp]
    flip_all[sl] = flip
    parts.append(dict(tw=tw, comp=comp, nc=nc, nw=int(inv.max()) + 1))
# apply the flips to the working arrays (geometry normals, vis counters)
fn_all[flip_all] *= -1.0
fv_all = np.where(flip_all, back_vis, front_vis)
bv_all = np.where(flip_all, front_vis, back_vis)

# --- 3. centre tests for the triangles no sampled ray reached --------------------------------------------------
# Parallel views from all around and above (what a far camera sees), towards the seats, from below and, for the
# body, with the wheels taken off. A triangle whose centre has a free line of sight in any of them is seen.
seen_area = (fv_all + bv_all + kept_hit) > 0
cent = P_all.mean(1)
DIR_CAMERA = directions([(2, 12), (13, 10), (30, 8), (52, 6), (78, 3), (89, 1)])
DIR_BELOW = directions([(-14, 6), (-45, 6), (-80, 2)])
front_c = np.zeros(NT, bool)
back_c = np.zeros(NT, bool)
keep_c = np.zeros(NT, bool)
# only what is close to a wheel can be hidden by it
near_wheel = np.zeros(NT, bool)
for key, pos in NODE_POS.items():
    near_wheel |= (np.hypot(cent[:, 0] - pos[0], cent[:, 2] - pos[2]) < 0.8) & (np.abs(cent[:, 1] - pos[1]) < 0.6)
todo = np.nonzero(solid & ~seen_area & ~np.isin(mat_of, list(ALWAYS_KEPT)))[0]
tests = 0
rc_solid = bvh_solid.ray_cast
rc_body = bvh_body.ray_cast
dcam = DIR_CAMERA.tolist()
dbel = DIR_BELOW.tolist()
cab = cabin.tolist()
for g in todo.tolist():
    c = cent[g]
    n = fn_all[g]
    cx, cy, cz = float(c[0]), float(c[1]), float(c[2])
    nx, ny, nz = float(n[0]), float(n[1]), float(n[2])
    wheel_part = bool(is_wheel[g])
    done = False
    for (dx, dy, dz) in dcam:
        tests += 1
        if rc_solid((cx + dx * 3e-4, cy + dy * 3e-4, cz + dz * 3e-4), (dx, dy, dz))[2] is None:
            if dx * nx + dy * ny + dz * nz > 0:
                front_c[g] = True
            else:
                back_c[g] = True
            done = True
            break
    if done:
        continue
    for (ex, ey, ez) in cab:
        dx, dy, dz = ex - cx, ey - cy, ez - cz
        ln = math.sqrt(dx * dx + dy * dy + dz * dz)
        if ln < 1e-6:
            continue
        dx, dy, dz = dx / ln, dy / ln, dz / ln
        tests += 1
        if rc_solid((cx + dx * 3e-4, cy + dy * 3e-4, cz + dz * 3e-4), (dx, dy, dz), ln - 6e-4)[2] is None:
            if dx * nx + dy * ny + dz * nz > 0:
                front_c[g] = True
            else:
                back_c[g] = True
            done = True
            break
    if done:
        continue
    for (dx, dy, dz) in dbel:
        tests += 1
        if rc_solid((cx + dx * 3e-4, cy + dy * 3e-4, cz + dz * 3e-4), (dx, dy, dz))[2] is None:
            keep_c[g] = True
            done = True
            break
    if done or wheel_part or not near_wheel[g]:
        continue
    for (dx, dy, dz) in dcam:
        tests += 1
        if rc_body((cx + dx * 3e-4, cy + dy * 3e-4, cz + dz * 3e-4), (dx, dy, dz))[2] is None:
            keep_c[g] = True
            break
# wheel parts: free line of sight from the outboard side with the wheel on its own
for key in ('FL', 'FR', 'RL', 'RR'):
    bvh, sub = wheel_bvh[key]
    rcw = bvh.ray_cast
    out_y = 1.0 if NODE_POS[key][1] > 0 else -1.0
    dirs = [d_ for d_ in directions([(-70, 6), (-35, 10), (-10, 12), (10, 12), (35, 10), (70, 6)]).tolist() if d_[1] * out_y > -0.45]
    for g in sub.tolist():
        if seen_area[g] or front_c[g] or back_c[g] or keep_c[g] or mat_of[g] in ALWAYS_KEPT:
            continue
        c = cent[g]
        cx, cy, cz = float(c[0]), float(c[1]), float(c[2])
        for (dx, dy, dz) in dirs:
            tests += 1
            if rcw((cx + dx * 3e-4, cy + dy * 3e-4, cz + dz * 3e-4), (dx, dy, dz))[2] is None:
                keep_c[g] = True
                break
log('centre tests', tests, 'on', len(todo), 'triangles: seen', int((front_c | back_c).sum()), 'kept only', int(keep_c.sum()))
fv_all = fv_all + front_c
bv_all = bv_all + back_c
seen = seen_area | front_c | back_c | keep_c | np.isin(mat_of, list(ALWAYS_KEPT))


# --- 4. keep what is seen plus neighbours; measure what a camera would miss --------------------------------------
def grow(mask, rings):
    out = mask.copy()
    for i, pr in enumerate(parts):
        sl = slice(off[i], off[i + 1])
        m = out[sl]
        for _ in range(rings):
            vflag = np.zeros(pr['nw'], bool)
            vflag[pr['tw'][m].ravel()] = True
            m = vflag[pr['tw']].any(1)
        # a small part is kept whole as soon as any of it is seen
        cnt = np.bincount(pr['comp'], minlength=pr['nc'])
        any_seen = np.bincount(pr['comp'], weights=m, minlength=pr['nc']) > 0
        m = m | ((cnt <= 48) & any_seen)[pr['comp']]
        out[sl] = m
    return out


kept = grow(seen, 1)
cull_report = {'triangles_before': NT, 'seen': int(seen.sum()), 'kept_first_pass': int(kept.sum())}
for round_ in range(2):
    hit_f = np.zeros(NT, np.int64)
    n_rays = cast(bvh_solid, sub_solid, fn_all, outside_views(160, 110, 50), 4000, hit_f, hit_f, P_all[sub_solid], area_all[sub_solid])
    n_rays += cast(bvh_solid, sub_solid, fn_all, cabin, 15000, hit_f, hit_f, P_all[sub_solid], area_all[sub_solid])
    missed = (hit_f > 0) & ~kept
    miss_rays = int(hit_f[missed].sum())
    cull_report['check_%d' % round_] = {'rays': n_rays, 'rays_on_dropped_triangles': miss_rays, 'dropped_triangles_hit': int(missed.sum()),
                                        'rate': round(miss_rays / max(n_rays, 1), 7)}
    log('visibility check', round_, cull_report['check_%d' % round_])
    if not missed.any():
        break
    kept = kept | grow(missed, 1)
cull_report['kept'] = int(kept.sum())
cull_report['kept_by_object'] = {n: [int(kept[off[i]:off[i + 1]].sum()), int(off[i + 1] - off[i])] for i, n in enumerate(name_of)}
log('visibility cull', cull_report)

# --- 5 and 6. rebuild every mesh: flips, kept triangles, twins, normals ----------------------------------------
orient_report = {}
two_sided_names = set()
twins_by_part = {}
for i, d in enumerate(data):
    sl = slice(off[i], off[i + 1])
    T = len(d['tv'])
    pr = parts[i]
    tw, comp, nc = pr['tw'], pr['comp'], pr['nc']
    fn = fn_all[sl]
    tv = d['tv'].copy()
    tn = d['tn'].copy()
    tm = d['tm']
    flip = flip_all[sl]
    tv[flip] = tv[flip][:, [0, 2, 1]]
    tn[flip] = tn[flip][:, [0, 2, 1]]
    fv2, bv2 = fv_all[sl], bv_all[sl]
    keep_t = kept[sl]
    # authored normals must agree with the winding
    sgn = np.where((tn * fn[:, None, :]).sum(2) < 0.0, -1.0, 1.0)
    tn *= sgn[:, :, None]
    # triangles still seen from behind: reversed twins (glass and lenses are see-through and get none)
    see = np.array([d['names'][mm] in SEE_THROUGH for mm in tm.tolist()])
    cfv = np.bincount(comp, weights=fv2, minlength=nc)
    cbv = np.bincount(comp, weights=bv2, minlength=nc)
    two_sided_part = (cbv > 0.25 * (cfv + cbv + 1e-9))[comp]
    from_behind = ((bv2 >= 1) | two_sided_part) & ~see & keep_t
    twin_mat = np.array([d['names'][mm] in TWIN_MATERIALS for mm in tm.tolist()])
    for mm in set(tm[from_behind & ~twin_mat].tolist()):
        two_sided_names.add(d['names'][mm])
    mark = from_behind & twin_mat
    vflag = np.zeros(pr['nw'], bool)
    vflag[tw[mark].ravel()] = True
    mark = (vflag[tw].any(1)) & twin_mat & keep_t  # one ring of neighbours
    dv = tv[mark]
    dn = tn[mark]
    dm = tm[mark].copy()
    # the back of a painted panel inside a wheel arch is matt black
    if 'paint' in d['names'] and 'matte_black' in d['names'] and mark.any():
        cen_ = (d['co'] + d['loc'])[dv].mean(1)
        in_arch = np.zeros(len(dv), bool)
        for key, pos in NODE_POS.items():
            h_ = report_wheels[key]['tyre_half_width']
            in_arch |= ((np.hypot(cen_[:, 0] - pos[0], cen_[:, 2] - pos[2]) < TYRE_R + 0.22) & (np.abs(cen_[:, 1] - pos[1]) < h_ + 0.05)
                        & (cen_[:, 2] > pos[2] - 0.12))
        dm[in_arch & (dm == d['names'].index('paint'))] = d['names'].index('matte_black')
    for pid, cnt in zip(*np.unique(d['part'][mark], return_counts=True)):
        twins_by_part[int(pid)] = twins_by_part.get(int(pid), 0) + int(cnt)
    kv = tv[keep_t]
    kn = tn[keep_t]
    km = tm[keep_t]
    nv0 = len(d['co'])
    # twins share vertices wherever the original corners share vertex and normal
    if len(dv):
        ck = np.concatenate([dv.reshape(-1, 1).astype(np.int64), np.round(dn.reshape(-1, 3) * 512).astype(np.int64)], axis=1)
        _, first, cinv = np.unique(ck, axis=0, return_index=True, return_inverse=True)
        src_v = dv.reshape(-1)[first]
        twin_co = d['co'][src_v] - 0.0002 * dn.reshape(-1, 3)[first]
        twin_tv = (nv0 + cinv).reshape(-1, 3)[:, [0, 2, 1]]
        twin_tn = -dn[:, [0, 2, 1]]
    else:
        src_v = np.zeros(0, np.int64)
        twin_co = np.zeros((0, 3))
        twin_tv = np.zeros((0, 3), np.int64)
        twin_tn = np.zeros((0, 3, 3))
    all_co = np.concatenate([d['co'], twin_co])
    all_tv = np.concatenate([kv, twin_tv]).astype(np.int64)
    all_tn = np.concatenate([kn, twin_tn])
    all_tm = np.concatenate([km, dm])
    all_uv = None if d['uv'] is None else np.concatenate([d['uv'], d['uv'][src_v]])
    # drop the vertices nothing uses any more
    used = np.zeros(len(all_co), bool)
    used[all_tv.ravel()] = True
    remap = np.cumsum(used) - 1
    all_co = all_co[used]
    all_tv = remap[all_tv]
    if all_uv is not None:
        all_uv = all_uv[used]
    ob = d['obj']
    mats = [sl_.material for sl_ in ob.material_slots]
    me = bpy.data.meshes.new(ob.name)
    me.from_pydata(all_co.tolist(), [], all_tv.tolist())
    for mt in mats:
        me.materials.append(mt)
    me.polygons.foreach_set('material_index', all_tm.astype(np.int32))
    me.polygons.foreach_set('use_smooth', [True] * len(all_tv))
    me.update()
    if all_uv is not None:
        ul = me.uv_layers.new(name='UVMap')
        lvi = np.empty(len(me.loops), np.int32)
        me.loops.foreach_get('vertex_index', lvi)
        ul.data.foreach_set('uv', all_uv[lvi].astype(np.float32).ravel())
    me.normals_split_custom_set(all_tn.reshape(-1, 3).tolist())
    old = ob.data
    ob.data = me
    bpy.data.meshes.remove(old)
    me.name = ob.name
    # material slots nothing uses any more would become empty primitives
    used_slots = sorted(set(all_tm.tolist()))
    if len(used_slots) < len(mats):
        slot_map = {s_: k_ for k_, s_ in enumerate(used_slots)}
        me.polygons.foreach_set('material_index', np.array([slot_map[s_] for s_ in all_tm.tolist()], np.int32))
        me.materials.clear()
        for s_ in used_slots:
            me.materials.append(mats[s_])
        me.update()
    orient_report[ob.name] = {'triangles_in': T, 'parts': nc, 'flipped_triangles': int(flip.sum()), 'kept': int(keep_t.sum()),
                              'twins_added': int(mark.sum()), 'triangles_out': int(len(all_tv))}
    log('rebuilt', ob.name, orient_report[ob.name])
bpy.context.view_layer.update()

# materials that are seen from behind somewhere keep the double-sided flag; all others are single-sided
for name_, mat_ in MAT.items():
    if name_ in SEE_THROUGH:
        continue
    mat_.use_backface_culling = name_ not in two_sided_names
log('double-sided materials', sorted(two_sided_names | {'glass'}))

# per part: triangles in, kept, twins, and how much of what the game's cameras see is this part
part_report = {}
total_hits = max(int(hero_hits.sum()), 1)
for pid in sorted(set(part_of.tolist())):
    m = part_of == pid
    part_report[PART_NAMES.get(int(pid), 'untagged')] = {
        'triangles': int(m.sum()), 'kept': int((m & kept).sum()), 'twins': twins_by_part.get(int(pid), 0),
        'seen_by_cameras': int((m & (hero_hits > 0)).sum()), 'share_of_view': round(float(hero_hits[m].sum()) / total_hits, 5),
        'area_m2': round(float(area_all[m].sum()), 4), 'kept_area_m2': round(float(area_all[m & kept].sum()), 4)}


def bounds_of(objs):
    mn = np.array([1e9] * 3)
    mx = -mn
    for o in objs:
        if o.type != 'MESH':
            continue
        Mw = np.array(o.matrix_world)
        co = coords(o) @ Mw[:3, :3].T + Mw[:3, 3]
        mn = np.minimum(mn, co.min(0))
        mx = np.maximum(mx, co.max(0))
    return mn, mx


# --- what is left inside the tyres' swept volumes, for several wheel positions (the proof of the arch fix) -----
def clearance_check():
    out = {}
    fixed = [o for o in final_objs if o.type == 'MESH' and not o.name.startswith(('wheel_', 'brake_'))]
    pts = []
    for o in fixed:
        Mw = np.array(o.matrix_world)
        pts.append(coords(o) @ Mw[:3, :3].T + Mw[:3, 3])
    pts = np.concatenate(pts)
    full = steer_samples(STEER_LOCK_DEG, 25)
    for label, bump_, steer_ in (('rest', 0.0, [0.0]), ('bump_30mm', 0.030, [0.0]), ('bump_60mm', 0.060, [0.0]),
                                 ('full_lock', 0.0, full), ('bump_35mm_full_lock', 0.035, full),
                                 ('bump_48mm_lock_17deg', 0.048, steer_samples(STEER_LOCK_DEG * 2 / 3, 17)),
                                 ('bump_60mm_lock_8deg', 0.060, steer_samples(STEER_LOCK_DEG / 3, 9)),
                                 ('beyond_the_design_bump_60mm_full_lock', 0.060, full), ('beyond_the_design_bump_85mm', 0.085, [0.0])):
        dd = swept_sd(pts, bump=bump_, steer=steer_, shoulder=TYRE_SHOULDER)
        inside = dd < 0
        out[label] = {'vertices_inside': int(inside.sum()), 'deepest_mm': round(float(-dd.min()) * 1000, 1) if inside.any() else 0.0,
                      'closest_mm': round(float(dd.min()) * 1000, 1)}
    return out


clearance = clearance_check()
log('clearance of the fixed bodywork to the tyres', clearance)

mn, mx = bounds_of(final_objs)
bmn, bmx = bounds_of([body, grille, canopy])
tris = {o.name: tri_count(o) for o in final_objs if o.type == 'MESH'}
report = {
    'source': {'title': 'Selva Hypercar concept by Max Hordin 2019', 'author': 'Max Hordin',
               'url': 'https://sketchfab.com/3d-models/selva-hypercar-concept-by-max-hordin-2019-e426a6e57b364b3fa6c29775c72cac05',
               'licence': 'CC-BY-4.0', 'triangles': src_tris},
    'frame': 'glTF: +X forward, +Y up, +Z right, metres, origin on the ground under mid-wheelbase',
    'scale': {'uniform': round(S, 5), 'lateral_factor_front_axle': round(KY, 5), 'lateral_factor_rear_axle': round(KY_R, 5),
              'pitch_deg': round(math.degrees(alpha), 4), 'ride_lift': RIDE_LIFT},
    'wheelbase': WHEELBASE, 'track': TRACK, 'tyre_radius': TYRE_R,
    'length': round(float(mx[0] - mn[0]), 4), 'width_over_tyres_and_mirrors': round(float(mx[1] - mn[1]), 4),
    'height': round(float(mx[2]), 4), 'lowest_point': round(float(mn[2]), 4),
    'body_min_z_ride_height': round(float(bmn[2]), 4),
    'front_overhang': round(float(mx[0] - WHEELBASE / 2), 4), 'rear_overhang': round(float(-WHEELBASE / 2 - mn[0]), 4),
    'cockpit_camera_gltf': [round(float(eye[0]), 4), round(float(eye[2]), 4), round(float(-eye[1]), 4)],
    'steering_wheel_hub_gltf': [round(float(hub_final[0]), 4), round(float(hub_final[2]), 4), round(float(-hub_final[1]), 4)],
    'wheels': report_wheels, 'triangles': tris, 'triangles_total': sum(tris.values()),
    'removed_parts': {'body': removed_body, 'console': removed_console}, 'part_triangles': part_tris,
    'arch_clearance': {'bump_travel': BUMP_TRAVEL, 'steer_lock_deg': STEER_LOCK_DEG, 'full_lock_up_to_bump': ARCH_LOCK_BUMP,
                       'margin': ARCH_MARGIN, 'lip_clear': LIP_CLEAR,
                       'moved': arches, 'check': clearance},
    'grille_panels': grille_report, 'visibility_cull': cull_report, 'parts': part_report,
    'double_sided_materials': sorted(two_sided_names | {'glass'}),
    'orientation_pass': orient_report,
    'log': log_lines,
}

if SAVE_BLEND:
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(SAVE_BLEND))

props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
kw = dict(filepath=OUT, export_format='GLB', use_selection=False, export_yup=True, export_apply=False,
          export_texcoords=True, export_normals=True, export_tangents=False, export_materials='EXPORT',
          export_cameras=False, export_lights=False, export_animations=False, export_extras=False,
          export_copyright=COPYRIGHT, export_vertex_color='NONE', export_attributes=False,
          export_skins=False, export_morph=False, export_image_format='NONE')
kw = {k: v for k, v in kw.items() if k in props}
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(**kw)
report['bytes'] = os.path.getsize(OUT)
with open(REPORT, 'w') as f:
    json.dump(report, f, indent=1)
    f.write('\n')
log('exported', OUT, report['bytes'], 'bytes; triangles', report['triangles_total'])
print(json.dumps({k: v for k, v in report.items() if k not in ('log', 'wheels', 'removed_parts')}, indent=1))
