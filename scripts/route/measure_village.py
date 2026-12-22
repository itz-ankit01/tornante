# Blender (headless): measures the village scan before it is prepared.
#   Blender -b --factory-startup --disable-autoexec -P scripts/route/measure_village.py -- <in.glb> <out_dir>
# Works in the file's own units, Blender axes (Z up; glTF -Z is Blender +Y). Writes
# <out_dir>/measure.json: the sea level (the most common height of near-flat faces low down), the
# height distribution of the top surface seen from above, and its highest points.
import json
import math
import os
import sys

import bpy
import bmesh
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index("--") + 1:]
src, out_dir = argv[0], argv[1]
os.makedirs(out_dir, exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]

bm = bmesh.new()
for o in meshes:
    tmp = bmesh.new()
    tmp.from_mesh(o.data)
    tmp.transform(o.matrix_world)
    me = bpy.data.meshes.new("tmp")
    tmp.to_mesh(me)
    tmp.free()
    bm.from_mesh(me)
bm.faces.ensure_lookup_table()

# sea level: area-weighted histogram of the heights of near-horizontal faces in the lowest part
bins = {}
lo_z = min(v.co.z for v in bm.verts)
hi_z = max(v.co.z for v in bm.verts)
for f in bm.faces:
    if f.normal.z < 0.97:
        continue
    z = f.calc_center_median().z
    if z > lo_z + 0.4 * (hi_z - lo_z):
        continue
    k = round(z, 3)
    bins[k] = bins.get(k, 0) + f.calc_area()
best = sorted(bins.items(), key=lambda kv: -kv[1])[:12]
sea = best[0][0]

tree = BVHTree.FromBMesh(bm)
xs = [v.co.x for v in bm.verts]
ys = [v.co.y for v in bm.verts]
x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
step = 0.02
nx, ny = int((x1 - x0) / step) + 1, int((y1 - y0) / step) + 1
tops = []
grid = []
for j in range(ny):
    row = []
    for i in range(nx):
        x, y = x0 + i * step, y0 + j * step
        hit = tree.ray_cast(Vector((x, y, hi_z + 1)), Vector((0, 0, -1)), (hi_z - lo_z) + 2)
        if hit[0] is None:
            row.append(None)
            continue
        z = hit[0].z
        row.append(round(z, 4))
        tops.append((z, x, y))
    grid.append(row)

zs = sorted(t[0] for t in tops)
pct = {p: zs[int(p / 100 * (len(zs) - 1))] for p in (1, 5, 25, 50, 75, 95, 99, 100)}
# highest points, at least 0.25 units apart
peaks = []
for z, x, y in sorted(tops, key=lambda t: -t[0]):
    if all(math.hypot(x - px, y - py) > 0.25 for _, px, py in peaks):
        peaks.append((z, x, y))
    if len(peaks) >= 12:
        break
covered = sum(1 for t in tops)
report = {
    "units": "file units, Blender axes (Z up)",
    "bounds": {"x": [x0, x1], "y": [y0, y1], "z": [lo_z, hi_z]},
    "sea_candidates": best,
    "sea": sea,
    "top_percentiles_above_sea": {str(k): round(v - sea, 4) for k, v in pct.items()},
    "highest_points": [{"z_above_sea": round(z - sea, 4), "x": round(x, 3), "y": round(y, 3)} for z, x, y in peaks],
    "grid": {"step": step, "x0": x0, "y0": y0, "nx": nx, "ny": ny, "covered": covered},
}
print(json.dumps({k: v for k, v in report.items() if k != "grid"}, indent=1))
with open(os.path.join(out_dir, "measure.json"), "w") as f:
    json.dump(report, f, indent=1)
with open(os.path.join(out_dir, "topgrid.json"), "w") as f:
    json.dump({"step": step, "x0": x0, "y0": y0, "nx": nx, "ny": ny, "sea": sea, "z": grid}, f)
print("[measure] done")
