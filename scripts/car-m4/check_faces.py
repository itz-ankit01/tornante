"""
Draws the exported car with back-face culling and one flat colour per material on a magenta backdrop
(Workbench, fast): a face that points the wrong way shows as a hole. The game draws every material except the
glass single-sided, so these views must be free of holes.

    Blender -b --factory-startup --disable-autoexec -P scripts/car-m4/check_faces.py -- [--glb <file>] [--out <dir>]
"""
import colorsys
import os
import sys

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


GLB = os.path.abspath(arg('--glb', os.path.join(ROOT, 'public/assets/car/m4/strada-m4.glb')))
OUT = os.path.abspath(arg('--out', os.path.join(ROOT, 'work/car-m4/adapt/faces')))
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
bpy.ops.import_scene.gltf(filepath=GLB)
eye = Vector(bpy.data.objects['cockpit_camera'].matrix_world.translation)
see_through = ('glass', 'lens', 'lens_red')
for i, m in enumerate(sorted(bpy.data.materials, key=lambda m: m.name)):
    h = (i * 0.61803398875) % 1.0
    r, g, b = colorsys.hsv_to_rgb(h, 0.45, 0.85)
    m.diffuse_color = (r, g, b, 1.0)
for o in scene.objects:
    if o.type == 'MESH' and any(s.material and s.material.name.split('.')[0] in see_through for s in o.material_slots):
        o.hide_render = True          # look through the glazing and the lamp covers
cam_data = bpy.data.cameras.new('cam')
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
scene.render.engine = 'BLENDER_WORKBENCH'
sh = scene.display.shading
sh.light = 'STUDIO'
sh.color_type = 'MATERIAL'
sh.show_shadows = False
sh.show_cavity = True
sh.show_backface_culling = True
scene.display.render_aa = '8'
scene.render.resolution_x, scene.render.resolution_y = 1280, 720
scene.render.image_settings.file_format = 'PNG'
scene.view_settings.view_transform = 'Standard'
world = bpy.data.worlds.new('w')
scene.world = world
world.color = (1.0, 0.0, 1.0)
SHOTS = {
    'front34': ((4.6, 2.6, 1.3), (0.4, 0, 0.6), 40), 'rear34': ((-4.8, -2.6, 1.4), (-0.4, 0, 0.6), 40),
    'low-front': ((3.2, 3.4, 0.25), (0.6, 0, 0.45), 35), 'low-rear': ((-3.6, 3.2, 0.25), (-0.8, 0, 0.45), 35),
    'top': ((0.2, 0.0, 7.5), (0.0, 0, 0.5), 35), 'under': ((0.2, 0.3, -6.0), (0.0, 0, 0.5), 35),
    'eye-ahead': (tuple(eye), tuple(eye + Vector((1, 0, -0.1))), 14.5), 'eye-left': (tuple(eye), tuple(eye + Vector((0.3, 1, -0.3))), 14.5),
    'eye-right': (tuple(eye), tuple(eye + Vector((0.3, -1, -0.25))), 14.5), 'eye-back': (tuple(eye), tuple(eye + Vector((-1, -0.2, -0.15))), 14.5),
    'eye-up': (tuple(eye), tuple(eye + Vector((0.4, -0.2, 1))), 14.5), 'eye-down': (tuple(eye), tuple(eye + Vector((0.5, -0.1, -1))), 14.5),
    'wheel-arch': ((2.3, 2.3, 0.45), (1.43, 0.7, 0.5), 45), 'passenger': ((-0.3, -0.37, 1.05), (1.0, 0.3, 0.8), 14.5),
}
os.makedirs(OUT, exist_ok=True)
for name, (e, t, lens) in SHOTS.items():
    e, t = Vector(e), Vector(t)
    cam.location = e
    cam.rotation_euler = (t - e).normalized().to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.clip_start = 0.02
    cam_data.clip_end = 100
    scene.render.filepath = os.path.join(OUT, name + '.png')
    bpy.ops.render.render(write_still=True)
    print('FACES', scene.render.filepath)
