"""Put the whole car together in the Blender scene with the node layout the game expects:

  body, canopy_glass, cockpit (+ child steering_wheel), cockpit_camera,
  wheel_FL/FR/RL/RR (pivot at the wheel centre, axle along glTF local Z; one shared mesh),
  brake_FL/FR/RL/RR (calipers: steer with the wheel, never spin)
"""
from __future__ import annotations

import math
import time

import bpy
from mathutils import Matrix, Vector

from . import bl, details as D, form as F, interior as I, materials as M, meshkit as K, wheels as W
from .body import BodyBuilder


def build_car(args, mats, sheets):
    wrap, top = sheets
    mlist = M.mat_list(mats)
    col = bl.collection("coupe")
    t0 = time.time()
    bb = BodyBuilder(wrap, top)
    parts = bb.build()
    print("panels cut in %.1fs" % (time.time() - t0))
    if getattr(args, "debug_l4", False):
        import numpy as np
        from . import panels as Pn
        zone = wrap.extra["zone"][:, 0]
        for i in np.nonzero(zone <= 1)[0][::3]:
            p5, p4, p3 = wrap.P[i, -1], wrap.P[i, list(wrap.v).index(4.0)], wrap.P[i, list(wrap.v).index(3.0)]
            ph = float(np.arctan2(p5[1] - Pn.PIV_F[1], p5[0] - Pn.PIV_F[0]))
            ph4 = float(np.arctan2(p4[1] - Pn.PIV_F[1], p4[0] - Pn.PIV_F[0]))
            print("  L4 rib %3d: A5 phi %.2f z %.3f | A4 (crown) phi %.2f z %.3f | A3 z %.3f" % (i, ph, p5[2], ph4, p4[2], p3[2]))
    for name, mesh in parts.items():
        print("  %-18s %6d tris" % (name, mesh.tris))
    t0 = time.time()
    extra = {
        "underskin": D.underskin(wrap, top),
        "underfloor": D.underfloor(wrap),
        "arch_liners": D.arch_liners(),
        "headlamps": D.headlamps(bb.skins["lens_front"]),
        "tail_band": D.tail_band(bb.skins["lens_band"]),
        "brake_light_3": D.third_brake_light(),
        "intakes": D.intake_inserts(),
        "gill": D.gill_insert(wrap, bb.cw),
        "plate": D.plate_floor(wrap, bb.cw),
        "skirts": D.skirts(),
        "strakes": D.diffuser_strakes(),
        "exhaust": D.exhaust_tips(),
        "mirrors": D.mirrors(),
        "aerial": D.aerial(),
        "sensors": D.sensors(),
        "wipers": D.wipers(),
        "fuel_flap": D.fuel_flap(),
        "rear_outlets": D.rear_outlet_backs(),
    }
    for name, mesh in extra.items():
        print("  %-18s %6d tris" % (name, mesh.tris))
    print("details in %.1fs" % (time.time() - t0))

    glass = [m for n, m in parts.items() if n.startswith("glass_")]
    skin = [m for n, m in parts.items() if not n.startswith("glass_")] + list(extra.values())
    body = bl.obj_from_mesh("body", K.concat(skin), mlist, col)
    canopy = bl.obj_from_mesh("canopy_glass", K.concat(glass), mlist, col)

    cockpit = bl.obj_from_mesh("cockpit", I.cockpit(), mlist, col)
    sw = bl.obj_from_mesh("steering_wheel", I.steering_wheel(), mlist, col)
    sw.location = I.STEER_HUB
    bpy.context.view_layer.update()
    bl.set_parent(sw, cockpit)
    eye = bl.empty("cockpit_camera", I.EYE, col)
    # local -Z looks along +X (forward), local +Y is up
    rot = Matrix(((0.0, 0.0, -1.0), (-1.0, 0.0, 0.0), (0.0, 1.0, 0.0)))
    eye.rotation_euler = rot.to_euler()

    t0 = time.time()
    wm = W.wheel_mesh()
    print("  %-18s %6d tris (x4, one shared mesh)" % ("wheel", wm.tris))
    first = None
    for wid, (x, y) in W.WHEEL_POS.items():
        root = bl.empty("wheel_" + wid, (x, y, F.ZW), col)
        if first is None:
            mesh_ob = bl.obj_from_mesh("wheel_" + wid + "_mesh", wm, mlist, col)
            first = mesh_ob
        else:
            mesh_ob = bpy.data.objects.new("wheel_" + wid + "_mesh", first.data)
            col.objects.link(mesh_ob)
        mesh_ob.location = (x, y, F.ZW)
        mesh_ob.rotation_euler = (0.0, 0.0, math.pi if y < 0 else 0.0)
        bpy.context.view_layer.update()
        bl.set_parent(mesh_ob, root)
        br = bl.obj_from_mesh("brake_" + wid, W.brake_mesh(wid), mlist, col)
        br.location = (x, y, F.ZW)
    print("wheels in %.1fs" % (time.time() - t0))
    bpy.context.view_layer.update()
    for ob in col.objects:
        if ob.type == "MESH":
            bl.activate(ob)
            try:
                bpy.ops.object.material_slot_remove_unused()
            except Exception as exc:  # pragma: no cover
                print("slot cleanup failed on", ob.name, exc)
    total = bl.tri_count(list(col.objects))
    print("car: %d triangles" % total)
    return I.EYE
