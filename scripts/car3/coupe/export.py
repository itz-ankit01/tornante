"""Write public/assets/car/coupe/strada-coupe.glb (glTF frame: +X forward, +Y up, +Z right)."""
from __future__ import annotations

import json
import os
import struct

import bpy

from . import materials as M


def _gltf_kwargs(path: str) -> dict:
    want = dict(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_apply=False,
        export_yup=True,
        export_normals=True,
        export_tangents=False,
        export_texcoords=False,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        export_animations=False,
        export_skins=False,
        export_morph=False,
        export_vertex_color="NONE",
        export_attributes=False,
        export_image_format="AUTO",
        check_existing=False,
    )
    props = {p.identifier for p in bpy.ops.export_scene.gltf.get_rna_type().properties}
    return {k: v for k, v in want.items() if k in props}


def glb_summary(path: str) -> dict:
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version, length = struct.unpack_from("<III", data, 0)
    clen, ctype = struct.unpack_from("<II", data, 12)
    js = json.loads(data[20:20 + clen].decode("utf-8"))
    acc = js.get("accessors", [])
    tris = 0
    stored = 0
    for mesh in js.get("meshes", []):
        for prim in mesh["primitives"]:
            stored += acc[prim["indices"]]["count"] // 3
    for node in js.get("nodes", []):
        if "mesh" in node:
            for prim in js["meshes"][node["mesh"]]["primitives"]:
                tris += acc[prim["indices"]]["count"] // 3
    return dict(
        bytes=len(data),
        nodes=[n.get("name") for n in js.get("nodes", [])],
        meshes=len(js.get("meshes", [])),
        materials=[m.get("name") for m in js.get("materials", [])],
        triangles_drawn=tris,
        triangles_stored=stored,
        extensions=js.get("extensionsUsed", []),
    )


def export_all(mats: dict, out_dir: str, name: str = "strada-coupe.glb") -> str:
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, name)
    M.flatten_for_gltf(mats)
    col = bpy.data.collections["coupe"]
    for o in bpy.context.view_layer.objects:
        o.select_set(False)
    for o in col.objects:
        o.hide_set(False)
        o.select_set(True)
    bpy.context.view_layer.objects.active = col.objects[0]
    bpy.ops.export_scene.gltf(**_gltf_kwargs(path))
    info = glb_summary(path)
    print("glb: %.2f MB, %d triangles drawn (%d stored), %d meshes, %d nodes" % (
        info["bytes"] / 1e6, info["triangles_drawn"], info["triangles_stored"], info["meshes"], len(info["nodes"])))
    print("glb nodes:", ", ".join(sorted(n for n in info["nodes"] if n)))
    print("glb materials:", ", ".join(info["materials"]))
    print("glb extensions:", info["extensions"])
    return path
