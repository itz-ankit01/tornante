"""
Looks at candidate roadside models: imports each glb (only read; nothing in it is run), reports its
meshes, materials, triangles, size and textures, and renders it from two sides under a daylight HDR.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/roadside/inspect_models.py -- --list <file with one glb path per line> --out <dir> [--size 560x380]

Writes <out>/<stem>-a.png, <stem>-b.png and <out>/report.json.
"""
import json
import math
import os
import sys

import bpy
from mathutils import Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


LIST = arg('--list')
OUT = arg('--out')
W, H = (int(v) for v in arg('--size', '560x380').split('x'))
HDR = os.path.abspath(arg('--hdr', 'work/scout/polyhaven/downloads/hdr-1k/kloofendal_48d_partly_cloudy_puresky/kloofendal_48d_partly_cloudy_puresky_1k.hdr'))
os.makedirs(OUT, exist_ok=True)
paths = [l.strip() for l in open(LIST) if l.strip()]


def setup_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    try:
        scene.eevee.taa_render_samples = 16
    except Exception:
        pass
    scene.render.resolution_x, scene.render.resolution_y = W, H
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'AgX'
    world = bpy.data.worlds.new('w')
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    env = nt.nodes.new('ShaderNodeTexEnvironment')
    if os.path.exists(HDR):
        env.image = bpy.data.images.load(HDR)
    bg = nt.nodes['Background']
    nt.links.new(env.outputs['Color'], bg.inputs['Color'])
    bg.inputs['Strength'].default_value = 1.0
    sun = bpy.data.lights.new('sun', 'SUN')
    sun.energy = 3.0
    so = bpy.data.objects.new('sun', sun)
    so.rotation_euler = (math.radians(50), 0, math.radians(35))
    scene.collection.objects.link(so)
    return scene


def report_of(path):
    meshes = [o for o in bpy.data.objects if o.type == 'MESH']
    tris = 0
    lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
    for o in meshes:
        me = o.data
        me.calc_loop_triangles()
        tris += len(me.loop_triangles)
        for v in me.vertices:
            w = o.matrix_world @ v.co
            lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
            hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
    mats = {}
    for m in bpy.data.materials:
        if not m.use_nodes:
            continue
        imgs = []
        for n in m.node_tree.nodes:
            if n.type == 'TEX_IMAGE' and n.image:
                imgs.append(f'{n.image.name}:{n.image.size[0]}x{n.image.size[1]}')
        blend = getattr(m, 'surface_render_method', '') or getattr(m, 'blend_method', '')
        mats[m.name] = {'images': imgs, 'blend': str(blend)}
    size = hi - lo
    return {'file': path, 'meshes': len(meshes), 'triangles': tris, 'materials': mats, 'min': list(lo), 'max': list(hi), 'size': list(size)}, lo, hi


def render_views(stem, lo, hi):
    scene = bpy.context.scene
    centre = (lo + hi) / 2
    size = hi - lo
    r = max(size.x, size.y, size.z * 1.3) * 1.25 + 0.1
    cam_data = bpy.data.cameras.new('cam')
    cam_data.lens = 35
    cam = bpy.data.objects.new('cam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam_data.clip_start = r * 0.01
    cam_data.clip_end = r * 20
    # a ground plane under it
    bpy.ops.mesh.primitive_plane_add(size=r * 8, location=(centre.x, centre.y, lo.z - 0.001))
    plane = bpy.context.active_object
    pm = bpy.data.materials.new('ground')
    pm.diffuse_color = (0.25, 0.26, 0.2, 1)
    plane.data.materials.append(pm)
    for tag, az in (('a', 35), ('b', 215)):
        a = math.radians(az)
        cam.location = centre + Vector((math.cos(a) * r, math.sin(a) * r, size.z * 0.35 + r * 0.32))
        d = centre - cam.location
        cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(OUT, f'{stem}-{tag}.png')
        bpy.ops.render.render(write_still=True)


reports = []
for p in paths:
    stem = os.path.splitext(os.path.basename(p))[0][:8]
    setup_scene()
    try:
        bpy.ops.import_scene.gltf(filepath=p)
    except Exception as e:  # a file that does not import is reported and skipped
        reports.append({'file': p, 'error': str(e)})
        print('[inspect] failed', p, e)
        continue
    rep, lo, hi = report_of(p)
    rep['stem'] = stem
    reports.append(rep)
    print('[inspect]', stem, rep['meshes'], 'meshes', rep['triangles'], 'tris', 'size', [round(v, 2) for v in rep['size']], len(rep['materials']), 'materials')
    try:
        render_views(stem, lo, hi)
    except Exception as e:
        print('[inspect] render failed', stem, e)
    with open(os.path.join(OUT, 'report.json'), 'w') as f:
        json.dump(reports, f, indent=1)
