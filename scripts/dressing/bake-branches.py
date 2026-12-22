# Blender (headless) half of the branch bake: imports the CC0 Poly Haven scan
# "dry_branches_medium_01" (glTF), decimates each of its branches to the triangle budgets asked
# for, and writes plain JSON for bake-branches.mjs to quantise.
#
#   Blender -b --factory-startup -P scripts/dressing/bake-branches.py -- <in.gltf> <out.json> <tris,tris,...>
#
# Output space: metres, Y up, the branch lying along +X from x = 0, centred on z = 0, resting on
# y = 0. UVs have v flipped (v = 0 at the bottom of the image), which is how the kit loads images.
import json
import math
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1:]
src, out = argv[0], argv[1]
targets = [int(v) for v in argv[2].split(",")]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
objects = sorted((o for o in bpy.context.scene.objects if o.type == "MESH"), key=lambda o: o.name)
if not objects:
    raise SystemExit("bake-branches: no meshes in " + src)


def bake(obj, target):
    dup = obj.copy()
    dup.data = obj.data.copy()
    bpy.context.collection.objects.link(dup)
    for o in bpy.context.selected_objects:
        o.select_set(False)
    dup.select_set(True)
    bpy.context.view_layer.objects.active = dup
    tris = sum(len(p.vertices) - 2 for p in dup.data.polygons)
    if target < tris:
        mod = dup.modifiers.new("decimate", "DECIMATE")
        mod.ratio = target / tris
        mod.use_collapse_triangulate = True
        bpy.ops.object.modifier_apply(modifier=mod.name)
    mesh = dup.data
    mesh.calc_loop_triangles()
    world = dup.matrix_world
    uv_layer = mesh.uv_layers.active.data
    normals = mesh.vertex_normals
    rot = world.to_3x3()

    # Blender is Z up: (x, y, z) → Y up (x, z, -y)
    def to_y_up(v):
        return (v.x, v.z, -v.y)

    key_to_index = {}
    positions, norms, uvs, indices = [], [], [], []
    for tri in mesh.loop_triangles:
        for loop_index, vert_index in zip(tri.loops, tri.vertices):
            uv = uv_layer[loop_index].uv
            key = (vert_index, round(uv.x, 5), round(uv.y, 5))
            i = key_to_index.get(key)
            if i is None:
                i = len(positions)
                key_to_index[key] = i
                positions.append(to_y_up(world @ mesh.vertices[vert_index].co))
                n = (rot @ normals[vert_index].vector).normalized()
                norms.append(to_y_up(n))
                # the importer has already turned glTF's top-left origin into Blender's bottom-left one
                uvs.append((uv.x, uv.y))
            indices.append(i)

    # lay the long horizontal axis along +X
    xs = [p[0] for p in positions]
    zs = [p[2] for p in positions]
    if max(zs) - min(zs) > max(xs) - min(xs):
        positions = [(p[2], p[1], -p[0]) for p in positions]
        norms = [(n[2], n[1], -n[0]) for n in norms]
    # roll it about that axis to the way it would come to rest on flat ground: the pose with the
    # most of it lying low (a scan of a forked branch propped on its twigs stands in the air once
    # the twigs are decimated away)
    best = None
    for step in range(72):
        a = math.radians(step * 5)
        c, s = math.cos(a), math.sin(a)
        ys = [p[1] * c - p[2] * s for p in positions]
        low = min(ys)
        resting = sum(1 for y in ys if y - low < 0.035) / len(ys)
        score = resting - 0.6 * (max(ys) - low)
        if best is None or score > best[0]:
            best = (score, c, s)
    _, c, s = best
    positions = [(p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c) for p in positions]
    norms = [(n[0], n[1] * c - n[2] * s, n[1] * s + n[2] * c) for n in norms]
    x0 = min(p[0] for p in positions)
    y0 = min(p[1] for p in positions)
    zc = sum(p[2] for p in positions) / len(positions)
    positions = [(p[0] - x0, p[1] - y0, p[2] - zc) for p in positions]
    bpy.data.objects.remove(dup, do_unlink=True)
    return {
        "name": obj.name,
        "target": target,
        "triangles": len(indices) // 3,
        "positions": [round(c, 5) for p in positions for c in p],
        "normals": [round(c, 4) for n in norms for c in n],
        "uvs": [round(c, 5) for uv in uvs for c in uv],
        "indices": indices,
    }


result = {"source": src.replace("\\", "/").split("/")[-1], "levels": []}
for target in targets:
    result["levels"].append({"target": target, "branches": [bake(o, target) for o in objects]})
with open(out, "w") as f:
    json.dump(result, f)
print("bake-branches:", [(lv["target"], [b["triangles"] for b in lv["branches"]]) for lv in result["levels"]])
