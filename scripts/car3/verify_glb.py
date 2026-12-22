"""Re-import the exported glb in a fresh Blender session, check the game contract and write
spec.json from what was measured in the file (not from the build parameters).

  tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car3/verify_glb.py -- [--no-spec]

All numbers are reported in the glTF / game frame: +X forward, +Y up, +Z right, metres.
"""
from __future__ import annotations

import json
import os
import struct
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
GLB = os.path.join(ROOT, "public", "assets", "car", "coupe", "strada-coupe.glb")
SPEC = os.path.join(ROOT, "public", "assets", "car", "coupe", "spec.json")

import bpy  # noqa: E402
import numpy as np  # noqa: E402
from mathutils import Vector  # noqa: E402

REQUIRED_NODES = ["body", "canopy_glass", "wheel_FL", "wheel_FR", "wheel_RL", "wheel_RR", "cockpit", "cockpit_camera"]
REQUIRED_MATERIALS = ["paint", "carbon", "glass", "wheel_gold", "tyre", "light_front", "light_rear", "interior",
                      "trim_black", "brake_disc", "caliper"]
MAX_TRIS = 350_000
MAX_BYTES = 8 * 1024 * 1024


def g(v):
    """Blender (x, y, z) -> glTF (x, z, -y)."""
    return [round(float(v[0]), 4), round(float(v[2]), 4), round(float(-v[1]), 4)]


def world_verts(ob):
    me = ob.data
    co = np.empty(len(me.vertices) * 3, dtype=np.float64)
    me.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    M = np.array(ob.matrix_world)
    w = co @ M[:3, :3].T + M[:3, 3]
    return np.stack([w[:, 0], w[:, 2], -w[:, 1]], 1)          # glTF frame


def glb_json(path):
    with open(path, "rb") as fh:
        data = fh.read()
    clen, _ = struct.unpack_from("<II", data, 12)
    return json.loads(data[20:20 + clen].decode("utf-8")), len(data)


def main():
    write_spec = "--no-spec" not in sys.argv
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=GLB)
    bpy.context.view_layer.update()
    objs = {o.name: o for o in bpy.data.objects}
    js, nbytes = glb_json(GLB)
    problems = []

    print("== nodes ==")
    for o in sorted(bpy.data.objects, key=lambda o: o.name):
        par = o.parent.name if o.parent else "-"
        print("  %-18s %-6s parent=%-10s pos=%s" % (o.name, o.type, par, g(o.matrix_world.translation)))
    for n in REQUIRED_NODES:
        if n not in objs:
            problems.append("missing node " + n)

    print("== materials ==")
    mats = sorted(m.name for m in bpy.data.materials)
    print("  " + ", ".join(mats))
    for m in REQUIRED_MATERIALS:
        if m not in mats:
            problems.append("missing material " + m)

    # geometry
    all_pts = []
    tris = 0
    by_obj = {}
    for o in bpy.data.objects:
        if o.type != "MESH":
            continue
        w = world_verts(o)
        by_obj[o.name] = w
        all_pts.append(w)
        tris += sum(len(p.vertices) - 2 for p in o.data.polygons)
    P = np.concatenate(all_pts, 0)
    lo, hi = P.min(0), P.max(0)
    body = np.concatenate([by_obj[k] for k in by_obj if k in ("body", "canopy_glass")], 0)
    below_mirrors = body[body[:, 1] < 0.95]
    width = 2.0 * float(np.abs(below_mirrors[:, 2]).max())
    width_wheels = 2.0 * max(float(np.abs(by_obj[k][:, 2]).max()) for k in by_obj if k.startswith("wheel_"))
    width = max(width, width_wheels)
    print("== bounding box (glTF frame) ==")
    print("  min %s  max %s" % ([round(float(v), 4) for v in lo], [round(float(v), 4) for v in hi]))
    print("  length %.4f  width %.4f (with mirrors %.4f)  height %.4f" % (hi[0] - lo[0], width, hi[2] - lo[2], hi[1]))
    print("== triangles == %d   glb bytes == %d (%.2f MB)" % (tris, nbytes, nbytes / 1e6))
    if tris > MAX_TRIS:
        problems.append("triangle budget exceeded: %d" % tris)
    if nbytes > MAX_BYTES:
        problems.append("glb larger than 8 MB: %d" % nbytes)
    if abs(lo[1]) > 0.004:
        problems.append("lowest point is not on the ground: %.4f" % lo[1])

    print("== wheels ==")
    centres = {}
    radii = {}
    for wid in ("FL", "FR", "RL", "RR"):
        node = objs.get("wheel_" + wid)
        if node is None:
            continue
        c = np.array(g(node.matrix_world.translation))
        centres[wid] = [round(float(v), 4) for v in c]
        rot = node.matrix_world.to_3x3()
        ident = max(abs(rot[i][j] - (1.0 if i == j else 0.0)) for i in range(3) for j in range(3))
        kids = [k for k in node.children_recursive if k.type == "MESH"]
        if not kids:
            problems.append("wheel_%s has no mesh children" % wid)
            continue
        w = np.concatenate([by_obj[k.name] for k in kids], 0) - c
        ext = w.max(0) - w.min(0)
        radii[wid] = float(max(ext[0], ext[1]) / 2.0)
        mats_used = sorted({s.material.name for k in kids for s in k.material_slots if s.material})
        print("  wheel_%s centre %s  extents x %.4f y %.4f z %.4f (axle = local Z)  rest rotation error %.1e" % (
            wid, centres[wid], ext[0], ext[1], ext[2], ident))
        print("            children: %s  materials: %s" % ([k.name for k in kids], mats_used))
        if ident > 1e-5:
            problems.append("wheel_%s node is rotated at rest" % wid)
        if not (abs(ext[0] - ext[1]) < 0.004 and ext[2] < ext[0] * 0.6):
            problems.append("wheel_%s axle is not along local Z" % wid)
        for need in ("tyre", "wheel_gold", "brake_disc"):
            if need not in mats_used:
                problems.append("wheel_%s has no %s geometry" % (wid, need))
        if abs(c[1] - radii[wid]) > 0.004:
            problems.append("wheel_%s centre height %.4f != tyre radius %.4f" % (wid, c[1], radii[wid]))
        if "caliper" in mats_used:
            problems.append("caliper is a child of wheel_%s (it would spin)" % wid)
    for wid in ("FL", "FR", "RL", "RR"):
        b = objs.get("brake_" + wid)
        if b is not None and wid in centres:
            d = np.abs(np.array(g(b.matrix_world.translation)) - np.array(centres[wid])).max()
            if d > 1e-4:
                problems.append("brake_%s pivot is not at the wheel centre" % wid)
    wheelbase = centres["FL"][0] - centres["RL"][0]
    track_f = centres["FR"][2] - centres["FL"][2]
    track_r = centres["RR"][2] - centres["RL"][2]
    tyre_r = float(np.mean(list(radii.values())))
    mid = 0.5 * (centres["FL"][0] + centres["RL"][0])
    print("  wheelbase %.4f  track F %.4f R %.4f  tyre radius %.4f  mid-wheelbase x %.4f" % (wheelbase, track_f, track_r, tyre_r, mid))
    if abs(mid) > 0.002:
        problems.append("origin is not at mid-wheelbase")
    if not (centres["FL"][2] < 0 < centres["FR"][2]):
        problems.append("left/right wheels are swapped (+Z must be the car's right)")

    eye = objs.get("cockpit_camera")
    eye_pos = g(eye.matrix_world.translation) if eye else None
    if eye is not None:
        fwd = eye.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))
        up = eye.matrix_world.to_3x3() @ Vector((0.0, 1.0, 0.0))
        print("== cockpit_camera == pos %s  looks along %s  up %s" % (eye_pos, g(fwd), g(up)))
        if eye_pos[2] >= 0:
            problems.append("driver's eye is not on the left (negative Z)")
    sw = objs.get("steering_wheel")
    sw_pos = g(sw.matrix_world.translation) if sw else None
    print("== steering_wheel == pivot %s  parent %s" % (sw_pos, sw.parent.name if sw and sw.parent else None))

    # shared wheel mesh in the file
    mesh_users = {}
    for n in js["nodes"]:
        if "mesh" in n:
            mesh_users.setdefault(n["mesh"], []).append(n.get("name"))
    shared = [v for v in mesh_users.values() if len(v) > 1]
    print("== instancing == %s" % shared)

    ground = float(body[(np.abs(body[:, 0]) < 1.0), 1].min())
    spec = {
        "id": "crinale-gt",
        "name": "Crinale GT",
        "asset": "assets/car/coupe/strada-coupe.glb",
        "frame": "+X forward, +Y up, +Z right, metres; origin on the ground at mid-wheelbase on the centreline",
        "lengthM": round(float(hi[0] - lo[0]), 3),
        "widthM": round(width, 3),
        "widthWithMirrorsM": round(float(hi[2] - lo[2]), 3),
        "heightM": round(float(hi[1]), 3),
        "wheelbaseM": round(wheelbase, 3),
        "trackFrontM": round(track_f, 3),
        "trackRearM": round(track_r, 3),
        "frontOverhangM": round(float(hi[0] - centres["FL"][0]), 3),
        "rearOverhangM": round(float(centres["RL"][0] - lo[0]), 3),
        "groundClearanceM": round(ground, 3),
        "tyreRadiusM": round(tyre_r, 3),
        "wheelCentres": centres,
        "massKg": 1725,
        "cgHeightM": 0.48,
        "weightFront": 0.52,
        "cgXM": round(centres["FL"][0] - (1.0 - 0.52) * wheelbase, 3),
        "drivetrain": "RWD",
        "powerKw": 375,
        "torqueNm": 650,
        "redlineRpm": 7200,
        "idleRpm": 800,
        "gearRatios": [5.000, 3.200, 2.143, 1.720, 1.314, 1.000, 0.822, 0.640],
        "reverseRatio": 3.478,
        "finalDrive": 3.154,
        "topSpeedKmh": 290,
        "cockpitCamera": eye_pos,
        "steeringWheel": {"node": "steering_wheel", "pivot": sw_pos, "axis": [-0.9, 0.436, 0.0]},
        "nodes": {
            "body": "body", "glass": "canopy_glass", "cockpit": "cockpit", "camera": "cockpit_camera",
            "wheels": ["wheel_FL", "wheel_FR", "wheel_RL", "wheel_RR"],
            "brakes": ["brake_FL", "brake_FR", "brake_RL", "brake_RR"],
        },
        "materials": mats,
        "triangles": int(tris),
        "glbBytes": int(nbytes),
    }
    print("== spec ==")
    print(json.dumps({k: spec[k] for k in ("lengthM", "widthM", "heightM", "wheelbaseM", "trackFrontM", "trackRearM",
                                           "frontOverhangM", "rearOverhangM", "groundClearanceM", "tyreRadiusM")}))
    if write_spec:
        with open(SPEC, "w") as fh:
            json.dump(spec, fh, indent=2)
            fh.write("\n")
        print("wrote", SPEC)
    print("== contract ==", "OK" if not problems else "PROBLEMS")
    for p in problems:
        print("  !", p)


if __name__ == "__main__":
    main()
