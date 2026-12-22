"""
Survey of the source model: where is every material used? One Workbench tile per source material (its meshes in
orange, the rest of the car as a grey ghost), and a table of every mesh with its bounds in the vehicle frame.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/car-m4/survey_kn5.py -- --in <kn5> --out work/car-m4/adapt/survey [--tex-dir <dir>]

Writes survey/sheet-NN.png (24 tiles each, in the order printed) and survey/meshes.tsv. A working aid, not part
of the build.
"""
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kn5_scene import import_kn5  # noqa: E402

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


SRC = os.path.abspath(arg('--in'))
OUT = os.path.abspath(arg('--out'))
TILE = (640, 360)
os.makedirs(OUT, exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
car = import_kn5(SRC, os.path.abspath(arg('--tex-dir', os.path.join(OUT, '_tex'))), with_materials=False)
recs = [r for r in car['meshes'] if r['active'] and r['renderable'] and '/COCKPIT_LR/' not in r['path'] + '/']
for r in car['meshes']:
    if r not in recs:
        r['obj'].hide_render = True

ghost = bpy.data.materials.new('ghost')
ghost.diffuse_color = (0.55, 0.57, 0.6, 0.12)
hot = bpy.data.materials.new('hot')
hot.diffuse_color = (1.0, 0.35, 0.02, 1.0)
for r in recs:
    r['obj'].data.materials.clear()
    r['obj'].data.materials.append(ghost)

rows = []
for r in recs:
    me = r['obj'].data
    co = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    lo, hi = co.min(0), co.max(0)
    r['lo'], r['hi'] = lo, hi
    rows.append('\t'.join([r['material'], r['name'], str(r['tris']), str(len(me.vertices)), 'flip' if r['flipped'] else '-',
                           'transp' if r['transparent'] else '-', ' '.join(f'{v:.3f}' for v in lo), ' '.join(f'{v:.3f}' for v in hi), r['path']]))
with open(os.path.join(OUT, 'meshes.tsv'), 'w') as f:
    f.write('material\tmesh\ttris\tverts\twinding\tblend\tlo(x fwd, y left, z up)\thi\tpath\n' + '\n'.join(rows) + '\n')

cam_data = bpy.data.cameras.new('cam')
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
scene.render.engine = 'BLENDER_WORKBENCH'
sh = scene.display.shading
sh.light = 'STUDIO'
sh.color_type = 'MATERIAL'
sh.show_xray = True
sh.xray_alpha = 0.25
sh.show_shadows = False
sh.show_cavity = False
scene.display.render_aa = '5'
scene.render.resolution_x, scene.render.resolution_y = TILE
scene.render.film_transparent = False
scene.render.image_settings.file_format = 'PNG'
world = bpy.data.worlds.new('w')
scene.world = world
world.color = (0.02, 0.02, 0.025)


def look(eye, target, lens):
    eye, target = Vector(eye), Vector(target)
    cam.location = eye
    cam.rotation_euler = (target - eye).normalized().to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.clip_start = 0.02
    cam_data.clip_end = 100


mats = sorted({r['material'] for r in recs}, key=lambda m: -sum(r['tris'] for r in recs if r['material'] == m))
tiles = []
for mi, mname in enumerate(mats):
    mine = [r for r in recs if r['material'] == mname]
    for r in recs:
        r['obj'].data.materials[0] = hot if r['material'] == mname else ghost
    lo = np.min([r['lo'] for r in mine], axis=0)
    hi = np.max([r['hi'] for r in mine], axis=0)
    c = (lo + hi) / 2
    rad = max(0.25, float(np.linalg.norm(hi - lo)) / 2)
    # view from the front-left above for parts ahead of the middle of the car, from the rear-left for the rest
    d = Vector((1.0 if c[0] > -0.3 else -1.0, 0.75, 0.55)).normalized()
    dist = rad / math.tan(math.radians(13)) * 1.15
    look(Vector(c) + d * dist, Vector(c), 50)
    p = os.path.join(OUT, f'_t{mi:03d}.png')
    scene.render.filepath = p
    bpy.ops.render.render(write_still=True)
    tiles.append(p)
    print(f'TILE {mi:3d}  {mname:34s} tris {sum(r["tris"] for r in mine):6d}  meshes {len(mine):3d}  lo {np.round(lo, 2)} hi {np.round(hi, 2)}')

COLS, ROWS = 4, 6
per = COLS * ROWS
for s0 in range(0, len(tiles), per):
    sheet = np.zeros((ROWS * TILE[1], COLS * TILE[0], 4), dtype=np.float32)
    sheet[..., 3] = 1.0
    for i, p in enumerate(tiles[s0:s0 + per]):
        img = bpy.data.images.load(p)
        px = np.empty(TILE[0] * TILE[1] * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        r_, c_ = divmod(i, COLS)
        y0 = (ROWS - 1 - r_) * TILE[1]
        sheet[y0:y0 + TILE[1], c_ * TILE[0]:(c_ + 1) * TILE[0]] = px.reshape(TILE[1], TILE[0], 4)
        bpy.data.images.remove(img)
    out = bpy.data.images.new('sheet', COLS * TILE[0], ROWS * TILE[1], alpha=False)
    out.pixels.foreach_set(sheet.ravel())
    out.filepath_raw = os.path.join(OUT, f'sheet-{s0 // per:02d}.png')
    out.file_format = 'PNG'
    out.save()
    print('SHEET', out.filepath_raw, 'tiles', s0, '..', min(len(tiles), s0 + per) - 1)
for p in tiles:
    os.remove(p)
