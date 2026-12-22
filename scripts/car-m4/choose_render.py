"""
Step 1 (CHOOSE): render one downloaded candidate under the same conditions as every other candidate, so that
they can be judged side by side: same scale (wheelbase 2.857 m), same cameras, same light, same paint.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/car-m4/choose_render.py -- --in <glb> --out <dir> --tag <name> \
        --paint-re <regex over material names> --tyre-re <regex over object-name chains or material names> \
        [--hide-re <regex over object-name chains>] [--samples 96] [--size 1600x900] [--views a,b,c]

Views: front34, rear34, side, chase, cockpit, wheel, zebra_front, zebra_side
  * the paint is replaced by one deep metallic green on every candidate (surfacing is judged like for like);
    every other material is drawn as the file has it
  * zebra_*: the paint becomes a black mirror under a world of light bands, which shows every kink in the
    surface normals (a real car body carries the bands smoothly from panel to panel)
Nothing in the download is executed.
"""
import math
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


SRC = os.path.abspath(arg('--in'))
OUT = os.path.abspath(arg('--out'))
TAG = arg('--tag', 'cand')
PAINT_RE = re.compile(arg('--paint-re', r'paint'), re.I)
TYRE_RE = re.compile(arg('--tyre-re', r'tire|tyre'), re.I)
HIDE_RE = re.compile(arg('--hide-re'), re.I) if arg('--hide-re') else None
SAMPLES = int(arg('--samples', '96'))
SIZE = tuple(int(v) for v in arg('--size', '1600x900').split('x'))
VIEWS = arg('--views', 'front34,rear34,side,chase,cockpit,wheel,zebra_front,zebra_side').split(',')
DRIVE_SIDE = float(arg('--drive-side', '1'))  # +1: left-hand drive
EYE = [float(v) for v in arg('--eye', '-0.20,0.37,1.10').split(',')]
WHEELBASE = 2.857

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
if SRC.lower().endswith('.kn5'):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from kn5_scene import import_kn5
    car = import_kn5(SRC, os.path.abspath(arg('--tex-dir', os.path.join(OUT, '_kn5_tex'))))
    for rec in car['meshes']:
        # the low-detail cockpit duplicates the detailed one; inactive and non-renderable nodes are not drawn by the sim
        if not rec['active'] or not rec['renderable'] or '/COCKPIT_LR/' in rec['path'] + '/':
            rec['obj'].hide_render = True
else:
    bpy.ops.import_scene.gltf(filepath=SRC)
for o in list(scene.objects):
    if o.type in ('CAMERA', 'LIGHT'):
        bpy.data.objects.remove(o, do_unlink=True)
bpy.context.view_layer.update()


def chain(o):
    names = []
    while o is not None:
        names.append(o.name)
        o = o.parent
    return '/'.join(names)


hidden = 0
if HIDE_RE is not None:
    for o in scene.objects:
        if o.type == 'MESH' and HIDE_RE.search(chain(o)):
            o.hide_render = True
            hidden += 1
meshes = [o for o in scene.objects if o.type == 'MESH' and not o.hide_render and len(o.data.polygons) > 0]


def world_points(o):
    me = o.data
    co = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get('co', co)
    M = np.array(o.matrix_world, dtype=np.float64)
    return co.reshape(-1, 3).astype(np.float64) @ M[:3, :3].T + M[:3, 3]


# ---- wheels: four corners from the tyre geometry -----------------------------------------------------------
tyre_pts = []
for o in meshes:
    names = chain(o) + '/' + '/'.join(s.material.name for s in o.material_slots if s.material)
    if TYRE_RE.search(names):
        tyre_pts.append(world_points(o))
if not tyre_pts:
    raise SystemExit('no tyre geometry matched --tyre-re')
T = np.concatenate(tyre_pts)
allp = np.concatenate([world_points(o) for o in meshes])
lo_all, hi_all = np.percentile(allp, 0.05, axis=0), np.percentile(allp, 99.95, axis=0)
size_all = hi_all - lo_all
long_axis = 0 if size_all[0] >= size_all[1] else 1
lat_axis = 1 - long_axis
lc = (T[:, long_axis].min() + T[:, long_axis].max()) / 2
wc = (T[:, lat_axis].min() + T[:, lat_axis].max()) / 2
corner = {}
for sl in (-1, 1):
    for sw in (-1, 1):
        c = T[((T[:, long_axis] - lc) * sl > 0) & ((T[:, lat_axis] - wc) * sw > 0)]
        lo, hi = c.min(0), c.max(0)
        corner[(sl, sw)] = {'centre': (lo + hi) / 2, 'dia': float(max(hi[long_axis] - lo[long_axis], hi[2] - lo[2])),
                            'width': float(hi[lat_axis] - lo[lat_axis]), 'lo': lo, 'hi': hi}
ax = {sl: (corner[(sl, -1)]['centre'][long_axis] + corner[(sl, 1)]['centre'][long_axis]) / 2 for sl in (-1, 1)}
wheelbase_raw = abs(ax[1] - ax[-1])
ground = float(min(v['lo'][2] for v in corner.values()))
oh = {sl: (hi_all[long_axis] - ax[sl]) if sl > 0 else (ax[sl] - lo_all[long_axis]) for sl in (-1, 1)}
front = 1 if oh[1] < oh[-1] else -1   # the M4's front overhang is the shorter one
if arg('--front'):
    front = 1 if arg('--front') == '+' else -1
S = WHEELBASE / wheelbase_raw
mid_long = (ax[1] + ax[-1]) / 2
mid_lat = float(np.mean([v['centre'][lat_axis] for v in corner.values()]))

# model -> standard frame (X forward, Y left, Z up, metres, origin on the ground under mid-wheelbase)
fwd = np.zeros(3)
fwd[long_axis] = front
up = np.array([0.0, 0.0, 1.0])
left = np.cross(up, fwd)
R = np.stack([fwd, left, up])            # rows: standard axes expressed in model axes
origin = np.zeros(3)
origin[long_axis] = mid_long
origin[lat_axis] = mid_lat
origin[2] = ground
M = np.identity(4)
M[:3, :3] = R * S
M[:3, 3] = -(R * S) @ origin
root = bpy.data.objects.new('CAR_ROOT', None)
scene.collection.objects.link(root)
for o in list(scene.objects):
    if o.parent is None and o is not root:
        o.parent = root
root.matrix_world = Matrix(M.tolist())
bpy.context.view_layer.update()

allp = np.concatenate([world_points(o) for o in meshes])
lo_s, hi_s = np.percentile(allp, 0.02, axis=0), np.percentile(allp, 99.98, axis=0)
front_c = [corner[(front, sw)] for sw in (-1, 1)]
rear_c = [corner[(-front, sw)] for sw in (-1, 1)]
info = {
    'file': os.path.relpath(SRC), 'scale': S, 'hidden_objects': hidden,
    'length': float(hi_s[0] - lo_s[0]), 'width_with_mirrors': float(hi_s[1] - lo_s[1]), 'height': float(hi_s[2]),
    'front_overhang': float(hi_s[0] - WHEELBASE / 2), 'rear_overhang': float(-WHEELBASE / 2 - lo_s[0]),
    'track_front': float(abs(front_c[0]['centre'][lat_axis] - front_c[1]['centre'][lat_axis]) * S),
    'track_rear': float(abs(rear_c[0]['centre'][lat_axis] - rear_c[1]['centre'][lat_axis]) * S),
    'tyre_dia_front': float(np.mean([c['dia'] for c in front_c]) * S), 'tyre_dia_rear': float(np.mean([c['dia'] for c in rear_c]) * S),
    'tyre_width_front': float(np.mean([c['width'] for c in front_c]) * S), 'tyre_width_rear': float(np.mean([c['width'] for c in rear_c]) * S),
    'triangles': int(sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in meshes)),
}
paint_tris = 0
for o in meshes:
    slots = [i for i, s in enumerate(o.material_slots) if s.material and PAINT_RE.search(s.material.name)]
    if slots:
        mi = np.empty(len(o.data.polygons), np.int32)
        o.data.polygons.foreach_get('material_index', mi)
        lt = np.empty(len(o.data.polygons), np.int32)
        o.data.polygons.foreach_get('loop_total', lt)
        paint_tris += int((lt[np.isin(mi, slots)] - 2).sum())
info['paint_triangles'] = paint_tris
print('CHOOSE', TAG, info)

# ---- the common paint ----------------------------------------------------------------------------------------
paint_mats = [m for m in bpy.data.materials if PAINT_RE.search(m.name)]


def set_paint(mode):
    for m in paint_mats:
        m.use_nodes = True
        nt = m.node_tree
        nt.nodes.clear()
        b = nt.nodes.new('ShaderNodeBsdfPrincipled')
        o = nt.nodes.new('ShaderNodeOutputMaterial')
        nt.links.new(b.outputs['BSDF'], o.inputs['Surface'])
        if mode == 'green':
            b.inputs['Base Color'].default_value = (0.010, 0.085, 0.052, 1)
            b.inputs['Metallic'].default_value = 0.85
            b.inputs['Roughness'].default_value = 0.30
            b.inputs['Coat Weight'].default_value = 1.0
            b.inputs['Coat Roughness'].default_value = 0.03
        else:  # black mirror for the zebra test
            b.inputs['Base Color'].default_value = (0.004, 0.004, 0.004, 1)
            b.inputs['Metallic'].default_value = 0.0
            b.inputs['Roughness'].default_value = 0.0
            b.inputs['Coat Weight'].default_value = 1.0
            b.inputs['Coat Roughness'].default_value = 0.0
            b.inputs['IOR'].default_value = 2.2


# ---- ground, world, camera -------------------------------------------------------------------------------------
bpy.ops.mesh.primitive_plane_add(size=400, location=(0, 0, -0.0005))
ground_obj = bpy.context.active_object
gm = bpy.data.materials.new('choose_ground')
gm.use_nodes = True
gb = gm.node_tree.nodes.get('Principled BSDF')
gb.inputs['Base Color'].default_value = (0.16, 0.16, 0.17, 1)
gb.inputs['Roughness'].default_value = 0.6
ground_obj.data.materials.append(gm)

world = bpy.data.worlds.new('choose_world')
scene.world = world
world.use_nodes = True


def world_hdri(name='city.exr', strength=1.0, rot_deg=0.0):
    nt = world.node_tree
    nt.nodes.clear()
    tc = nt.nodes.new('ShaderNodeTexCoord')
    mp = nt.nodes.new('ShaderNodeMapping')
    mp.inputs['Rotation'].default_value = (0, 0, math.radians(rot_deg))
    env = nt.nodes.new('ShaderNodeTexEnvironment')
    env.image = bpy.data.images.load(os.path.join(bpy.utils.resource_path('LOCAL'), 'datafiles', 'studiolights', 'world', name), check_existing=True)
    bg = nt.nodes.new('ShaderNodeBackground')
    bg.inputs['Strength'].default_value = strength
    wo = nt.nodes.new('ShaderNodeOutputWorld')
    nt.links.new(tc.outputs['Generated'], mp.inputs['Vector'])
    nt.links.new(mp.outputs['Vector'], env.inputs['Vector'])
    nt.links.new(env.outputs['Color'], bg.inputs['Color'])
    nt.links.new(bg.outputs['Background'], wo.inputs['Surface'])


def world_zebra():
    """A light tunnel: bands that run along the car (constant angle about its long axis), 15 degrees each."""
    nt = world.node_tree
    nt.nodes.clear()
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
    at = nt.nodes.new('ShaderNodeMath')
    at.operation = 'ARCTAN2'
    nt.links.new(sep.outputs['Z'], at.inputs[0])
    nt.links.new(sep.outputs['Y'], at.inputs[1])
    mul = nt.nodes.new('ShaderNodeMath')
    mul.operation = 'MULTIPLY'
    mul.inputs[1].default_value = 12.0 / math.pi   # 24 bands round the tunnel
    nt.links.new(at.outputs[0], mul.inputs[0])
    fr = nt.nodes.new('ShaderNodeMath')
    fr.operation = 'FRACT'
    nt.links.new(mul.outputs[0], fr.inputs[0])
    st = nt.nodes.new('ShaderNodeMath')
    st.operation = 'GREATER_THAN'
    st.inputs[1].default_value = 0.5
    nt.links.new(fr.outputs[0], st.inputs[0])
    mix = nt.nodes.new('ShaderNodeMix')
    mix.data_type = 'RGBA'
    mix.inputs['A'].default_value = (0.03, 0.03, 0.03, 1)
    mix.inputs['B'].default_value = (1.5, 1.5, 1.5, 1)
    nt.links.new(st.outputs[0], mix.inputs['Factor'])
    bg = nt.nodes.new('ShaderNodeBackground')
    wo = nt.nodes.new('ShaderNodeOutputWorld')
    nt.links.new(mix.outputs['Result'], bg.inputs['Color'])
    nt.links.new(bg.outputs['Background'], wo.inputs['Surface'])


cam_data = bpy.data.cameras.new('choose_cam')
cam = bpy.data.objects.new('choose_cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
cam_data.sensor_width = 36


def look(eye, target, lens, clip=0.05):
    eye, target = Vector(eye), Vector(target)
    cam.location = eye
    cam.rotation_euler = (target - eye).normalized().to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.clip_start = clip
    cam_data.clip_end = 2000


scene.render.engine = 'CYCLES'
try:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'METAL'
    prefs.get_devices()
    for d in prefs.devices:
        d.use = True
    scene.cycles.device = 'CPU' if '--cpu' in ARGS else 'GPU'
except Exception as e:  # pragma: no cover
    print('GPU not available:', e)
scene.cycles.samples = SAMPLES
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = 0.02
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 8
scene.cycles.transparent_max_bounces = 24
scene.render.resolution_x, scene.render.resolution_y = SIZE
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'

s = DRIVE_SIDE
SHOTS = {
    'front34': dict(eye=(5.55, 3.35, 1.30), target=(0.35, 0.0, 0.62), lens=50),
    'rear34': dict(eye=(-5.7, -3.3, 1.40), target=(-0.35, 0.0, 0.62), lens=50),
    'side': dict(eye=(0.0, 13.5, 0.95), target=(0.0, 0.0, 0.66), lens=85),
    'chase': dict(eye=(-6.6, 0.0, 2.05), target=(0.4, 0.0, 0.85), lens=30),
    'cockpit': dict(eye=(EYE[0], EYE[1] * s, EYE[2]), target=(EYE[0] + 1.45, 0.24 * s, EYE[2] - 0.20), lens=17, clip=0.02, exposure=1.4),
    'wheel': dict(eye=(3.35, 2.45, 0.80), target=(1.25, 0.55, 0.50), lens=58),
    'zebra_front': dict(eye=(5.2, 2.9, 2.3), target=(0.5, 0.0, 0.7), lens=50, zebra=True),
    'zebra_side': dict(eye=(0.6, 7.5, 1.5), target=(0.0, 0.0, 0.7), lens=70, zebra=True),
}
os.makedirs(OUT, exist_ok=True)
for name in VIEWS:
    shot = SHOTS[name]
    if shot.get('zebra'):
        world_zebra()
        set_paint('mirror')
        ground_obj.hide_render = True
    else:
        world_hdri(arg('--light', 'city.exr'), float(arg('--strength', '1.0')), float(arg('--rot', '0')))
        set_paint('green')
        ground_obj.hide_render = False
    look(shot['eye'], shot['target'], shot['lens'], shot.get('clip', 0.05))
    scene.view_settings.exposure = shot.get('exposure', 0.0)
    path = os.path.join(OUT, f'{TAG}-{name}.png')
    scene.render.filepath = path
    try:
        bpy.ops.render.render(write_still=True)
    except RuntimeError as e:   # the GPU is shared with other jobs
        print('GPU render failed, falling back to CPU:', str(e)[:160])
        scene.cycles.device = 'CPU'
        bpy.ops.render.render(write_still=True)
    print('RENDERED', path)
