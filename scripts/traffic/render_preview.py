"""
Renders a car model (a source file or a prepared traffic glb) from four sides, for looking at it.
    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec -P scripts/traffic/render_preview.py -- \
        --in <glb> --out <png prefix> [--up z|y] [--forward -x|x|-y|y] [--scale s] [--size 640x400] [--engine eevee|workbench]
Writes <prefix>-front34.png, -rear34.png, -side.png, -top.png. The source files are only read.
"""
import math
import sys

import bpy
from mathutils import Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


SRC = arg('--in')
OUT = arg('--out')
FORWARD = arg('--forward', 'x')  # the model's forward axis after import (Blender axes)
W, H = (int(v) for v in arg('--size', '640x400').split('x'))
ENGINE = arg('--engine', 'eevee')

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
meshes = [o for o in bpy.data.objects if o.type == 'MESH']
# a prepared traffic car: the one wheel drawn at the four hubs, the far level hidden
hubs = {o.name[4:]: o for o in bpy.data.objects if o.name.startswith('hub_')}
wheel = bpy.data.objects.get('wheel')
if hubs and wheel is not None and arg('--only') is None:
    for q, h in hubs.items():
        w = wheel.copy()
        bpy.context.scene.collection.objects.link(w)
        w.parent = None
        w.matrix_world = h.matrix_world.copy()
        w.rotation_mode = 'XYZ'
        w.scale = (1, 1, 1)
        w.rotation_euler = (0, 0, math.pi if q.endswith('R') else 0)
        meshes.append(w)
    wheel.hide_render = True
    meshes.remove(wheel)
    far = bpy.data.objects.get('far')
    if far is not None:
        far.hide_render = True
        meshes.remove(far)
# the paint mask lives in the paint texture's alpha: the game reads it, the preview must not see through it
for m in bpy.data.materials:
    if m.node_tree is None:
        continue
    for n in m.node_tree.nodes:
        if n.type == 'BSDF_PRINCIPLED':
            for l in list(n.inputs['Alpha'].links):
                m.node_tree.links.remove(l)
            if m.name != 'glass':
                n.inputs['Alpha'].default_value = 1.0
only = arg('--only')
if only:
    for o in meshes:
        if only not in o.name:
            o.hide_render = True
    meshes = [o for o in meshes if only in o.name]
lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
for o in meshes:
    for c in o.bound_box:
        w = o.matrix_world @ Vector(c)
        for i in range(3):
            lo[i] = min(lo[i], w[i]); hi[i] = max(hi[i], w[i])
centre = (lo + hi) / 2
size = max(hi - lo)

scene = bpy.context.scene
scene.render.engine = 'BLENDER_EEVEE' if ENGINE == 'eevee' else 'BLENDER_WORKBENCH'
scene.render.resolution_x = W
scene.render.resolution_y = H
scene.render.film_transparent = False
world = bpy.data.worlds.new('w')
scene.world = world
world.use_nodes = True
bg = world.node_tree.nodes['Background']
bg.inputs['Color'].default_value = (0.62, 0.7, 0.8, 1)
bg.inputs['Strength'].default_value = 0.9
sun = bpy.data.lights.new('sun', 'SUN')
sun.energy = 3.5
so = bpy.data.objects.new('sun', sun)
so.rotation_euler = (math.radians(50), math.radians(10), math.radians(140))
scene.collection.objects.link(so)
# ground
bpy.ops.mesh.primitive_plane_add(size=size * 8, location=(centre.x, centre.y, lo.z))
g = bpy.context.active_object
gm = bpy.data.materials.new('ground')
gm.use_nodes = True
gm.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.25, 0.25, 0.25, 1)
g.data.materials.append(gm)

fx = {'x': Vector((1, 0, 0)), '-x': Vector((-1, 0, 0)), 'y': Vector((0, 1, 0)), '-y': Vector((0, -1, 0))}[FORWARD]
right = fx.cross(Vector((0, 0, 1)))
cam_data = bpy.data.cameras.new('cam')
cam_data.lens = 50
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
views = {
    'front34': fx * 1.0 + right * 0.8 + Vector((0, 0, 0.45)),
    'rear34': -fx * 1.0 - right * 0.8 + Vector((0, 0, 0.45)),
    'side': -right * 1.0 + Vector((0, 0, 0.12)),
    'top': fx * 0.25 + Vector((0, 0, 1.0)) - right * 0.05,
}
for name, d in views.items():
    d = d.normalized()
    cam.location = centre + d * size * 2.1
    direction = centre - cam.location
    cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = f'{OUT}-{name}.png'
    bpy.ops.render.render(write_still=True)
print('rendered', OUT)
