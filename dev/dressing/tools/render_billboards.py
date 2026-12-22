# Blender (headless): import a glTF tree and render orthographic RGBA billboards from two sides.
#   Blender -b --factory-startup -P render_billboards.py -- <model.gltf> <out prefix> [height px]
import bpy, sys, math
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:]
src, prefix = argv[0], argv[1]
H = int(argv[2]) if len(argv) > 2 else 768

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
for o in meshes:
    for c in o.bound_box:
        w = o.matrix_world @ Vector(c)
        lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
        hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
size = hi - lo
centre = (lo + hi) / 2
print('BBOX', tuple(round(v, 3) for v in lo), tuple(round(v, 3) for v in hi), 'tris', sum(len(o.data.polygons) for o in meshes))

scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 24
scene.cycles.use_denoising = False
scene.render.film_transparent = True
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'
scene.view_settings.view_transform = 'Standard'
scene.render.threads_mode = 'FIXED'
scene.render.threads = 4

# soft, even light: a bright sky with a gentle sun from above, so cards carry form but no hard shadows
world = bpy.data.worlds.new('w')
scene.world = world
world.use_nodes = True
bg = world.node_tree.nodes['Background']
bg.inputs[0].default_value = (1, 1, 1, 1)
bg.inputs[1].default_value = 1.15
sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN'))
sun.data.energy = 1.6
sun.data.angle = math.radians(25)
sun.rotation_euler = (math.radians(35), math.radians(15), 0)
scene.collection.objects.link(sun)

cam_data = bpy.data.cameras.new('cam')
cam_data.type = 'ORTHO'
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam

for name, angle in (('a', 0.0), ('b', math.radians(90))):
    # horizontal extent seen from this side
    width = max(size.x, size.y) * 1.04
    height = size.z * 1.02
    aspect = width / height
    W = max(64, int(round(H * aspect / 16)) * 16)
    scene.render.resolution_x = W
    scene.render.resolution_y = H
    cam_data.ortho_scale = max(width, height)
    if width > height:
        cam_data.sensor_fit = 'HORIZONTAL'
    else:
        cam_data.sensor_fit = 'VERTICAL'
    d = max(size) * 3
    cam.location = (centre.x + math.sin(angle) * d, centre.y - math.cos(angle) * d, lo.z + height / 2)
    cam.rotation_euler = (math.radians(90), 0, angle)
    cam_data.clip_end = d * 3
    scene.render.filepath = f'{prefix}_{name}.png'
    bpy.ops.render.render(write_still=True)
    print('WROTE', scene.render.filepath, W, H, 'width_m', round(width, 3), 'height_m', round(height, 3))
