# Blender (headless): prepares the lake's boats, a sailing sloop and an old rowing boat.
#
#   Blender -b --factory-startup --disable-autoexec -P scripts/route/prep_boats.py -- <sloop.glb> <rowboat.glb> <out_dir>
#
# Both files come in arbitrary units. Each boat is joined into one mesh, turned so its bow points
# along +x, scaled to a real length (sloop 9 m, rowing boat 4.2 m), set down so z = 0 is its
# waterline, and reduced (about 6,000 and 2,000 triangles). Their colour maps share one 1024 x 512
# atlas (sloop left, rowing boat right) so all the boats draw with one material.
# Writes <out_dir>/<boat>.bin + .json (three.js axes, texture v from the bottom as the game's loader
# wants it), atlas.png and previews/*.png.
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index("--") + 1:]
SLOOP, ROWBOAT, OUT = argv[0], argv[1], argv[2]
os.makedirs(os.path.join(OUT, "previews"), exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)

BOATS = [
    # name, file, bow direction in the file (Blender axes), length (m), target triangles, how the waterline is found
    {"name": "sloop", "file": SLOOP, "bow": (1, 0), "length": 9.0, "target": 6000, "freeboard": 0.62},
    {"name": "rowboat", "file": ROWBOAT, "bow": (0, -1), "length": 4.2, "target": 2000, "draft": 0.17},
]


def import_joined(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    new = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in new if o.type == "MESH"]
    for o in meshes:
        o.data = o.data.copy()
        o.data.transform(o.matrix_world)
        o.parent = None
        o.matrix_world = Matrix.Identity(4)
    for o in new:
        if o.type != "MESH":
            bpy.data.objects.remove(o)
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    return bpy.context.view_layer.objects.active


def base_colour(obj):
    for slot in obj.material_slots:
        for link in slot.material.node_tree.links:
            if link.to_socket.name == "Base Color" and link.from_node.type == "TEX_IMAGE":
                return link.from_node.image
    raise SystemExit(f"{obj.name}: no base colour map")


def pixels(img, size):
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)[..., :3]
    while px.shape[0] > size:
        px = px.reshape(px.shape[0] // 2, 2, px.shape[1] // 2, 2, 3).mean(axis=(1, 3))
    return px


atlas = np.zeros((512, 1024, 3), dtype=np.float32)
report = {}
objs = []
for k, b in enumerate(BOATS):
    obj = import_joined(b["file"])
    obj.name = b["name"]
    me = obj.data
    img = base_colour(obj)
    atlas[:, k * 512:(k + 1) * 512] = pixels(img, 512)
    # bow along +x
    bx, by = b["bow"]
    me.transform(Matrix.Rotation(-math.atan2(by, bx), 4, "Z"))
    co = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get("co", co); co = co.reshape(-1, 3)
    length = float(co[:, 0].max() - co[:, 0].min())
    s = b["length"] / length
    me.transform(Matrix.Translation((-(co[:, 0].max() + co[:, 0].min()) / 2, -(co[:, 1].max() + co[:, 1].min()) / 2, -co[:, 2].min())))
    me.transform(Matrix.Scale(s, 4))
    co = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get("co", co); co = co.reshape(-1, 3)
    if "freeboard" in b:
        # the deck: the largest flat area low down; the waterline lies `freeboard` under it
        nf = len(me.polygons)
        nrm = np.empty(nf * 3, dtype=np.float32); me.polygons.foreach_get("normal", nrm); nrm = nrm.reshape(-1, 3)
        cen = np.empty(nf * 3, dtype=np.float32); me.polygons.foreach_get("center", cen); cen = cen.reshape(-1, 3)
        area = np.empty(nf, dtype=np.float32); me.polygons.foreach_get("area", area)
        flat = (nrm[:, 2] > 0.9) & (cen[:, 2] < 2.5)
        hist, edges = np.histogram(cen[flat, 2], bins=60, weights=area[flat])
        deck = float(edges[np.argmax(hist)] + (edges[1] - edges[0]) / 2)
        water = deck - b["freeboard"]
    else:
        water = b["draft"]
    me.transform(Matrix.Translation((0, 0, -water)))
    # one atlas: u squeezed into this boat's half
    uv = me.uv_layers.active.data
    uvs = np.empty(len(me.loops) * 2, dtype=np.float32); uv.foreach_get("uv", uvs); uvs = uvs.reshape(-1, 2)
    uvs[:, 0] = np.clip(uvs[:, 0] - np.floor(uvs[:, 0].min()), 0, 1) * 0.5 + 0.5 * k
    uvs[:, 1] = np.clip(uvs[:, 1] - np.floor(uvs[:, 1].min()), 0, 1)
    uv.foreach_set("uv", uvs.ravel())
    tris = sum(len(p.vertices) - 2 for p in me.polygons)
    if tris > b["target"]:
        mod = obj.modifiers.new("decimate", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = b["target"] / tris
        mod.use_collapse_triangulate = True
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=mod.name)
    co = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get("co", co); co = co.reshape(-1, 3)
    report[b["name"]] = {
        "scale": s, "waterline_above_keel_m": float(water), "triangles_before": tris, "triangles": len(me.polygons),
        "min": co.min(axis=0).tolist(), "max": co.max(axis=0).tolist(),
    }
    print(f"[boats] {b['name']}: {tris} → {len(me.polygons)} triangles, {co[:, 0].max() - co[:, 0].min():.2f} m long, {co[:, 1].max() - co[:, 1].min():.2f} m wide, {co[:, 2].min():.2f}..{co[:, 2].max():.2f} m about the waterline")
    objs.append(obj)


def export_raw(o, name):
    m = o.data
    m.calc_loop_triangles()
    nt = len(m.loop_triangles)
    tl = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("loops", tl)
    tv = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("vertices", tv)
    vco = np.empty(len(m.vertices) * 3, dtype=np.float32); m.vertices.foreach_get("co", vco); vco = vco.reshape(-1, 3)
    cn = np.empty(len(m.loops) * 3, dtype=np.float32); m.corner_normals.foreach_get("vector", cn); cn = cn.reshape(-1, 3)
    luv = np.empty(len(m.loops) * 2, dtype=np.float32); m.uv_layers.active.data.foreach_get("uv", luv); luv = luv.reshape(-1, 2)
    pos, nor, tuv = vco[tv], cn[tl], luv[tl]
    key = np.concatenate([tv[:, None].astype(np.float64), np.round(nor * 127), np.round(tuv * 65535)], axis=1)
    uniq, inverse = np.unique(key, axis=0, return_inverse=True)
    inverse = inverse.ravel()
    first = np.zeros(len(uniq), dtype=np.int64)
    first[inverse[::-1]] = np.arange(len(inverse))[::-1]
    P, N, T = pos[first], nor[first], tuv[first]
    P3 = np.stack([P[:, 0], P[:, 2], -P[:, 1]], axis=1).astype(np.float32)
    N3 = np.stack([N[:, 0], N[:, 2], -N[:, 1]], axis=1).astype(np.float32)
    # v stays as Blender has it (from the bottom): the game's loader pre-flips its bitmaps
    T3 = T.astype(np.float32)
    with open(os.path.join(OUT, f"{name}.bin"), "wb") as f:
        f.write(P3.tobytes()); f.write(N3.tobytes()); f.write(T3.tobytes()); f.write(inverse.astype(np.uint32).tobytes())
    meta = {"vertices": int(len(P3)), "triangles": int(nt), "uv": "v from the bottom", "min": P3.min(axis=0).tolist(), "max": P3.max(axis=0).tolist()}
    with open(os.path.join(OUT, f"{name}.json"), "w") as f:
        json.dump(meta, f)
    return meta


for o in objs:
    bpy.ops.object.select_all(action="DESELECT")
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.shade_smooth_by_angle(angle=math.radians(35))
    report[o.name]["export"] = export_raw(o, o.name)

aimg = bpy.data.images.new("boats-atlas", 1024, 512, alpha=False)
aimg.pixels.foreach_set(np.concatenate([atlas, np.ones((512, 1024, 1), dtype=np.float32)], axis=2).ravel())
aimg.filepath_raw = os.path.join(OUT, "atlas.png")
aimg.file_format = "PNG"
aimg.save()
with open(os.path.join(OUT, "boats.json"), "w") as f:
    json.dump(report, f, indent=1)

# previews: both boats side by side on a grey ground, the atlas on them
mat = bpy.data.materials.new("boats")
mat.use_nodes = True
tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
tex.image = aimg
mat.node_tree.links.new(tex.outputs["Color"], mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
for i, o in enumerate(objs):
    o.data.materials.clear()
    o.data.materials.append(mat)
    o.location = (0, i * 6.0, 0)
scene = bpy.context.scene
scene.render.engine = "BLENDER_WORKBENCH"
scene.display.shading.light = "STUDIO"
scene.display.shading.color_type = "TEXTURE"
scene.render.resolution_x, scene.render.resolution_y = 1400, 800
scene.world = bpy.data.worlds.new("w")
cam_data = bpy.data.cameras.new("cam")
cam = bpy.data.objects.new("cam", cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
for name, pos in (("side", (2, -16, 3)), ("quarter", (12, -12, 5))):
    cam.location = Vector(pos)
    cam.rotation_euler = (Vector((0, 3, 2.5)) - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.render.filepath = os.path.join(OUT, "previews", f"boats-{name}.png")
    bpy.ops.render.render(write_still=True)
print("[boats] done")
