"""
Working aid: look at chosen parts of the source model from a given point (Workbench, fast).

    Blender -b --factory-startup --disable-autoexec -P scripts/car-m4/peek_kn5.py -- --in <kn5> --out <png> \
        [--show <regex over "path|material">] [--hide <regex>] [--ghost] [--color random|texture|material] \
        --eye x,y,z --target x,y,z [--lens 50] [--size 1280x720] [--cull]

Coordinates are the vehicle frame of kn5_scene (X forward, Y left, Z up), unscaled metres as in the file.
--cull draws with back-face culling, which shows inverted faces as holes.
"""
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kn5_scene import import_kn5  # noqa: E402

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


def vec(s):
    return Vector([float(v) for v in s.split(',')])


SRC = os.path.abspath(arg('--in'))
SHOTS = arg('--shots')  # several views in one run: "name:ex,ey,ez:tx,ty,tz:lens;..."
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
mode = arg('--color', 'texture')
car = import_kn5(SRC, os.path.abspath(arg('--tex-dir', 'work/car-m4/adapt/tex-src')), with_materials=(mode == 'texture'))
show = re.compile(arg('--show'), re.I) if arg('--show') else None
hide = re.compile(arg('--hide'), re.I) if arg('--hide') else None
ghost = bpy.data.materials.new('ghost')
ghost.diffuse_color = (0.5, 0.52, 0.55, 1.0)
rng = np.random.default_rng(3)
rand = {}
for r in car['meshes']:
    key = r['path'] + '|' + r['material']
    o = r['obj']
    dead = (not r['active']) or (not r['renderable']) or '/COCKPIT_LR/' in r['path'] + '/'
    if dead or (hide is not None and hide.search(key)):
        o.hide_render = True
        continue
    chosen = show is None or bool(show.search(key))
    if not chosen:
        if '--ghost' in ARGS:
            o.data.materials.clear()
            o.data.materials.append(ghost)
        else:
            o.hide_render = True
        continue
    if mode == 'random':
        m = rand.get(r['material'] if '--by-material' in ARGS else key)
        if m is None:
            m = bpy.data.materials.new('r')
            h = rng.random(3) * 0.8 + 0.2
            m.diffuse_color = (float(h[0]), float(h[1]), float(h[2]), 1.0)
            rand[r['material'] if '--by-material' in ARGS else key] = m
            print('COLOUR', [round(float(v), 2) for v in h], key)
        o.data.materials.clear()
        o.data.materials.append(m)

cam_data = bpy.data.cameras.new('cam')
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
scene.render.engine = 'BLENDER_WORKBENCH'
sh = scene.display.shading
sh.light = 'STUDIO'
sh.color_type = 'TEXTURE' if mode == 'texture' else 'MATERIAL'
sh.show_shadows = False
sh.show_cavity = True
sh.cavity_type = 'BOTH'
sh.show_backface_culling = '--cull' in ARGS
sh.show_specular_highlight = True
scene.display.render_aa = '8'
size = [int(v) for v in arg('--size', '1280x720').split('x')]
scene.render.resolution_x, scene.render.resolution_y = size
scene.render.image_settings.file_format = 'PNG'
world = bpy.data.worlds.new('w')
scene.world = world
world.color = (0.9, 0.2, 0.9) if '--cull' in ARGS else (0.12, 0.12, 0.13)


def shoot(path, eye, target, lens):
    cam.location = eye
    cam.rotation_euler = (target - eye).normalized().to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.clip_start = 0.01
    cam_data.clip_end = 200
    scene.render.filepath = os.path.abspath(path)
    bpy.ops.render.render(write_still=True)
    print('PEEK', scene.render.filepath)


if SHOTS:
    base = os.path.abspath(arg('--out'))
    for part in SHOTS.split(';'):
        name, e, t, lens = part.split(':')
        shoot(os.path.join(base, name + '.png'), vec(e), vec(t), float(lens))
else:
    shoot(arg('--out'), vec(arg('--eye')), vec(arg('--target')), float(arg('--lens', '50')))
