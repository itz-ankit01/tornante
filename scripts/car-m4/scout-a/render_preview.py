"""
Scout A: quick review stills of a downloaded glb, exactly as it imports (its own materials, no clean-up).

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car-m4/scout-a/render_preview.py -- \
        <model.glb> <out_dir/> [--views f34,r34,side,eye] [--samples 32] [--w 800] [--h 450] [--sheet 2]
        [--front auto|keep|flip] [--hide name1,name2] [--cpu]

The model is scaled to the real length (4.794 m), turned so its length lies on X, centred and dropped on z = 0.
--front auto (default) puts the end with the SHORTER overhang (measured from the tyre contact patches; the real
car has 0.87 m in front and 1.07 m behind) at +X. Writes <out_dir>/<view>.png and, with --sheet N, sheet.png
(N columns). Cycles (Metal, falling back to the CPU when the GPU is out of memory), OpenImageDenoise, the
project's forest HDRI for light and a plain grey backdrop for the camera.
"""
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:]
GLB = os.path.abspath(ARGS[0])
PREFIX = os.path.abspath(ARGS[1]) + '/'


def arg(name, default):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


VIEWS = arg('--views', 'f34,r34,side,eye').split(',')
SAMPLES = int(arg('--samples', '32'))
W = int(arg('--w', '800'))
H = int(arg('--h', '450'))
SHEET = int(arg('--sheet', '0'))
FRONT = arg('--front', 'auto')
HIDE = [s for s in arg('--hide', '').split(',') if s]
REAL_LENGTH = 4.794
HDRI = os.path.join(ROOT, 'public/assets/hdri/autumn_forest_04_1k.hdr')

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
scene = bpy.context.scene

meshes = [o for o in scene.objects if o.type == 'MESH']
for o in meshes:
    if any(h and h in o.name for h in HIDE):
        o.hide_render = True

pts = []
for o in meshes:
    me = o.data
    n = len(me.vertices)
    if not n or o.hide_render:
        continue
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3).astype(np.float64)
    M = np.array(o.matrix_world, dtype=np.float64)
    w = co @ M[:3, :3].T + M[:3, 3]
    d = w.max(axis=0) - w.min(axis=0)
    if d[2] < 0.01 * max(d[0], d[1], 1e-9) and len(me.polygons) <= 64:
        o.hide_render = True   # ground / shadow card
        continue
    pts.append(w)
pts = np.concatenate(pts)
mn, mx = pts.min(axis=0), pts.max(axis=0)
size = mx - mn
la = 0 if size[0] >= size[1] else 1
wa = 1 - la
scale = REAL_LENGTH / size[la]
ctr = (mn + mx) / 2

# which end is the front: the one with the shorter overhang past the tyre contact patches
flip = FRONT == 'flip'
front_note = FRONT
if FRONT == 'auto':
    low = pts[pts[:, 2] < mn[2] + 0.035 * size[2]]
    pos = low[low[:, la] > ctr[la]]
    neg = low[low[:, la] < ctr[la]]
    if len(pos) > 8 and len(neg) > 8:
        over_pos = (mx[la] - pos[:, la].mean()) * scale
        over_neg = (neg[:, la].mean() - mn[la]) * scale
        flip = over_pos > over_neg          # the +end has the long (rear) overhang: turn the car round
        front_note = 'auto: overhang +end %.3f, -end %.3f -> front is the %s end' % (over_pos, over_neg, '-' if flip else '+')
    else:
        front_note = 'auto: no contact patches, orientation kept'
print('PREVIEW front', front_note)

rig = bpy.data.objects.new('rig', None)
scene.collection.objects.link(rig)
for o in [o for o in scene.objects if o.parent is None and o is not rig]:
    o.parent = rig
T = Matrix.Translation(Vector((-ctr[0], -ctr[1], -mn[2])))
S = Matrix.Scale(scale, 4)
R = Matrix.Rotation(math.radians(-90.0 if la == 1 else 0.0), 4, 'Z')
if flip:
    R = Matrix.Rotation(math.pi, 4, 'Z') @ R
rig.matrix_world = R @ S @ T
bpy.context.view_layer.update()
width = float(size[wa] * scale)
height = float(size[2] * scale)
print('PREVIEW scale', scale, 'width', width, 'height', height)

# ground
bpy.ops.mesh.primitive_plane_add(size=120, location=(0, 0, -0.002))
ground = bpy.context.active_object
gm = bpy.data.materials.new('preview_ground')
gm.use_nodes = True
b = gm.node_tree.nodes.get('Principled BSDF')
b.inputs['Base Color'].default_value = (0.19, 0.19, 0.2, 1)
b.inputs['Roughness'].default_value = 0.55
ground.data.materials.append(gm)

# world: HDRI for light, grey for the camera
world = bpy.data.worlds.new('world')
scene.world = world
world.use_nodes = True
wn = world.node_tree
wn.nodes.clear()
wout = wn.nodes.new('ShaderNodeOutputWorld')
bg_cam = wn.nodes.new('ShaderNodeBackground')
bg_cam.inputs['Color'].default_value = (0.42, 0.44, 0.47, 1)
bg_cam.inputs['Strength'].default_value = 1.0
bg_light = wn.nodes.new('ShaderNodeBackground')
if os.path.exists(HDRI):
    tc = wn.nodes.new('ShaderNodeTexCoord')
    mp = wn.nodes.new('ShaderNodeMapping')
    mp.inputs['Rotation'].default_value = (0, 0, math.radians(70))
    env = wn.nodes.new('ShaderNodeTexEnvironment')
    env.image = bpy.data.images.load(HDRI)
    wn.links.new(tc.outputs['Generated'], mp.inputs['Vector'])
    wn.links.new(mp.outputs[0], env.inputs['Vector'])
    wn.links.new(env.outputs[0], bg_light.inputs['Color'])
    bg_light.inputs['Strength'].default_value = 1.1
else:
    bg_light.inputs['Color'].default_value = (0.8, 0.85, 0.9, 1)
lp = wn.nodes.new('ShaderNodeLightPath')
mix = wn.nodes.new('ShaderNodeMixShader')
wn.links.new(lp.outputs['Is Camera Ray'], mix.inputs['Fac'])
wn.links.new(bg_light.outputs[0], mix.inputs[1])
wn.links.new(bg_cam.outputs[0], mix.inputs[2])
wn.links.new(mix.outputs[0], wout.inputs['Surface'])
# a soft key from the front right so that dark paint still reads
sun_d = bpy.data.lights.new('key', 'SUN')
sun_d.energy = 2.6
sun_d.angle = math.radians(12)
sun = bpy.data.objects.new('key', sun_d)
scene.collection.objects.link(sun)
sun.rotation_euler = (math.radians(52), 0, math.radians(35))

scene.render.engine = 'CYCLES'
cy = scene.cycles
if '--cpu' not in ARGS:
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = d.type == 'METAL'
        cy.device = 'GPU'
    except Exception as e:
        print('[preview] GPU not available, using CPU:', e)
cy.samples = SAMPLES
cy.use_adaptive_sampling = False
cy.use_denoising = True
cy.denoiser = 'OPENIMAGEDENOISE'
cy.max_bounces = 6
cy.transparent_max_bounces = 16
cy.transmission_bounces = 6
cy.sample_clamp_indirect = 8.0
scene.render.resolution_x = W
scene.render.resolution_y = H
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.view_settings.view_transform = 'AgX'
try:
    scene.view_settings.look = 'AgX - Medium High Contrast'
except Exception:
    pass

cam_d = bpy.data.cameras.new('cam')
cam = bpy.data.objects.new('cam', cam_d)
scene.collection.objects.link(cam)
scene.camera = cam
cam_d.sensor_width = 36.0
cam_d.clip_start = 0.02


def look(pos, target, lens, ortho=None):
    cam.location = Vector(pos)
    d = Vector(target) - Vector(pos)
    cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    if ortho:
        cam_d.type = 'ORTHO'
        cam_d.ortho_scale = ortho
    else:
        cam_d.type = 'PERSP'
        cam_d.lens = lens


def polar(az_deg, dist, z):
    a = math.radians(az_deg)
    return (dist * math.cos(a), dist * math.sin(a), z)


hz = height * 0.42
eh = height * 0.795          # driver's eye height
SHOTS = {
    # the front is +X, the car's left is +Y
    'f34': (polar(-38, 8.3, 1.25), (0.05, 0, hz), 50, None),
    'r34': (polar(142, 8.3, 1.25), (-0.05, 0, hz), 50, None),
    'f34l': (polar(38, 8.3, 1.25), (0.05, 0, hz), 50, None),
    'r34l': (polar(218, 8.3, 1.25), (-0.05, 0, hz), 50, None),
    'side': (polar(-90, 9.6, 0.95), (0, 0, hz), 55, None),
    'front': (polar(0, 8.0, 0.9), (0, 0, hz), 70, None),
    'rear': (polar(180, 8.0, 0.9), (0, 0, hz), 70, None),
    'top': ((0, 0, 12), (0, 0, 0), 50, 5.6),
    'eye': ((-0.28, 0.37, eh), (1.5, 0.33, eh - 0.20), 18, None),       # left-hand drive
    'eyeR': ((-0.28, -0.37, eh), (1.5, -0.33, eh - 0.20), 18, None),    # right-hand drive
    'cabin': ((-1.05, 0.0, eh), (1.2, 0.0, eh - 0.28), 15, None),       # from the rear bench, looking forward
    'cabinB': ((0.15, 0.0, eh), (-1.6, 0.0, eh - 0.35), 15, None),      # looking back at the rear bench
    'nose': (polar(-20, 4.2, 0.85), (2.0, -0.1, 0.62), 55, None),
    'tail': (polar(160, 4.2, 0.95), (-2.0, 0.1, 0.78), 55, None),
    'wheel': ((2.75, -3.5, 0.62), (1.43, -0.9, 0.36), 70, None),
    'wheelR': ((-2.75, -3.5, 0.62), (-1.43, -0.9, 0.36), 70, None),
    'badge': ((3.6, -0.55, 1.05), (2.25, 0.0, 0.72), 85, None),
    'under': ((0.0, -0.01, -6.0), (0, 0, 0), 50, 5.6),
}

done = []
os.makedirs(PREFIX, exist_ok=True)
for v in VIEWS:
    if v not in SHOTS:
        print('unknown view', v)
        continue
    pos, tgt, lens, ortho = SHOTS[v]
    look(pos, tgt, lens, ortho)
    ground.hide_render = v == 'under'
    scene.render.filepath = PREFIX + v + '.png'
    try:
        bpy.ops.render.render(write_still=True)
    except RuntimeError as e:   # Metal ran out of memory (other jobs share the GPU): finish on the CPU
        print('[preview] GPU render failed, retrying on CPU:', str(e)[:160])
        cy.device = 'CPU'
        bpy.ops.render.render(write_still=True)
    done.append(PREFIX + v + '.png')
    print('PREVIEW_OK', scene.render.filepath)

if SHEET and done:
    cols = SHEET
    rows = (len(done) + cols - 1) // cols
    sheet = np.zeros((rows * H, cols * W, 4), dtype=np.float32)
    sheet[..., 3] = 1
    for i, p in enumerate(done):
        im = bpy.data.images.load(p)
        px = np.empty(W * H * 4, dtype=np.float32)
        im.pixels.foreach_get(px)
        px = px.reshape(H, W, 4)
        r, c = divmod(i, cols)
        y0 = (rows - 1 - r) * H
        sheet[y0:y0 + H, c * W:(c + 1) * W, :] = px
    out = bpy.data.images.new('sheet', cols * W, rows * H, alpha=False)
    out.pixels.foreach_set(sheet.ravel())
    out.filepath_raw = PREFIX + 'sheet.png'
    out.file_format = 'PNG'
    out.save()
    print('SHEET_OK', PREFIX + 'sheet.png')
