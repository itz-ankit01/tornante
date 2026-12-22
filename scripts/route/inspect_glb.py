# Blender (headless): what is in a downloaded GLB, and how it looks from a few sides.
#   Blender -b --factory-startup --disable-autoexec -P scripts/route/inspect_glb.py -- <in.glb> <out_dir> [views]
# Prints every mesh object (triangles, bounds, materials, images) and writes Workbench renders
# (textured, flat light) from four sides and above into <out_dir>/view-*.png, plus report.json.
import json
import math
import os
import sys

import bpy
from mathutils import Vector

argv = sys.argv[sys.argv.index("--") + 1:]
src, out_dir = argv[0], argv[1]
render_views = len(argv) < 3 or argv[2] != "0"
os.makedirs(out_dir, exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)

report = {"file": os.path.basename(src), "objects": [], "images": []}
lo = Vector((1e9, 1e9, 1e9))
hi = Vector((-1e9, -1e9, -1e9))
total = 0
for obj in bpy.context.scene.objects:
    if obj.type != "MESH":
        report["objects"].append({"name": obj.name, "type": obj.type})
        continue
    me = obj.data
    tris = sum(len(p.vertices) - 2 for p in me.polygons)
    total += tris
    ws = [obj.matrix_world @ v.co for v in me.vertices]
    olo = Vector((min(v.x for v in ws), min(v.y for v in ws), min(v.z for v in ws)))
    ohi = Vector((max(v.x for v in ws), max(v.y for v in ws), max(v.z for v in ws)))
    lo = Vector((min(lo.x, olo.x), min(lo.y, olo.y), min(lo.z, olo.z)))
    hi = Vector((max(hi.x, ohi.x), max(hi.y, ohi.y), max(hi.z, ohi.z)))
    mats = []
    for slot in obj.material_slots:
        m = slot.material
        if m is None:
            continue
        imgs = []
        if m.use_nodes:
            for n in m.node_tree.nodes:
                if n.type == "TEX_IMAGE" and n.image is not None:
                    links = [l.to_socket.name + "@" + l.to_node.name for l in n.outputs[0].links]
                    imgs.append({"image": n.image.name, "size": list(n.image.size), "to": links})
        mats.append({"name": m.name, "images": imgs})
    report["objects"].append({
        "name": obj.name, "type": "MESH", "triangles": tris, "vertices": len(me.vertices),
        "uv_layers": [u.name for u in me.uv_layers], "colors": [c.name for c in me.color_attributes],
        "min": list(olo), "max": list(ohi), "materials": mats,
    })
for img in bpy.data.images:
    report["images"].append({"name": img.name, "size": list(img.size), "packed": img.packed_file is not None})
report["triangles"] = total
report["min"] = list(lo)
report["max"] = list(hi)
print(json.dumps(report, indent=1))
with open(os.path.join(out_dir, "report.json"), "w") as f:
    json.dump(report, f, indent=1)

if render_views:
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.display.shading.light = "FLAT"
    scene.display.shading.color_type = "TEXTURE"
    scene.render.resolution_x = 1600
    scene.render.resolution_y = 1000
    scene.render.film_transparent = False
    scene.world = bpy.data.worlds.new("w")
    center = (lo + hi) / 2
    size = (hi - lo).length
    cam_data = bpy.data.cameras.new("cam")
    cam_data.lens = 35
    cam_data.clip_end = size * 10
    cam_data.clip_start = size / 1000
    cam = bpy.data.objects.new("cam", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    views = {
        "front": (0, -1, 0.35), "back": (0, 1, 0.35), "left": (-1, 0, 0.35), "right": (1, 0, 0.35),
        "top": (0.001, -0.001, 1), "low-front": (0.2, -1, 0.08),
    }
    for name, d in views.items():
        dv = Vector(d).normalized()
        cam.location = center + dv * size * 0.95
        direction = center - cam.location
        cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = os.path.join(out_dir, f"view-{name}.png")
        bpy.ops.render.render(write_still=True)
        print("[inspect] wrote", scene.render.filepath)
print("[inspect] done")
