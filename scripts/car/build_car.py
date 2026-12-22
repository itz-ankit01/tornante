"""Build the Strada hypercar in Blender, export public/assets/car/strada-car.glb, render previews.

Usage (from the repo root):
  tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car/build_car.py -- [--render] [--samples N] [--views a,b]

Views: front34, side, rear34, fpv, top. Previews go to docs/car/preview-<view>.png.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # keep scripts/car free of __pycache__
sys.path.insert(0, HERE)

import bpy  # noqa: E402
from mathutils import Vector  # noqa: E402

import carlib as L  # noqa: E402
import materials as M  # noqa: E402
import parts as P  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(HERE))
OUT_GLB = os.path.join(ROOT, "public", "assets", "car", "strada-car.glb")
DOCS = os.path.join(ROOT, "docs", "car")


def cylinder_y(x: float, z: float, r: float, y0: float, y1: float, mat: int, segs: int = 64) -> L.MeshData:
    md = L.MeshData()
    a = [md.add_vert((x + r * math.cos(2 * math.pi * k / segs), y0, z + r * math.sin(2 * math.pi * k / segs))) for k in range(segs)]
    b = [md.add_vert((x + r * math.cos(2 * math.pi * k / segs), y1, z + r * math.sin(2 * math.pi * k / segs))) for k in range(segs)]
    for k in range(segs):
        k2 = (k + 1) % segs
        md.add_face((a[k], a[k2], b[k2], b[k]), mat)
    md.add_face(tuple(reversed(a)), mat)
    md.add_face(tuple(b), mat)
    return md


def build(args) -> dict:
    t0 = time.time()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    mats = M.build_materials()
    mlist = M.material_list(mats)
    col = L.collection("strada_car")

    # ---------------- main body shell ----------------
    body = L.make_object("body_shell", P.build_body_shell(), mlist, col)
    L.subdivide(body, 2)
    for side in (1, -1):
        y0, y1 = (0.56, 1.45) if side > 0 else (-1.45, -0.56)
        cut = L.make_object("arch_cut", cylinder_y(P.AXLE_R, 0.372, 0.418, y0, y1, P.TRIM), mlist, col)
        L.boolean(body, cut)
        cut = L.make_object("intake_cut", P.side_intake_cutter(side), mlist, col)
        L.boolean(body, cut)
    cut = L.make_object("cockpit_cut", P.build_cockpit_cutter(), mlist, col)
    L.boolean(body, cut)
    L.shade(body, 40)

    # gold pinstripe along the carbon / paint split
    stripes = []
    for line in L.material_boundary_polylines(body, M.idx("carbon"), M.idx("paint")):
        if len(line) < 6:
            continue
        s = L.tube_from_polyline("stripe", L.smooth_polyline(line, 2), 0.0032, mats["wheel_gold"], col, resolution=1)
        if s is not None:
            stripes.append(s)

    # ---------------- canopy + spine ----------------
    canopy = L.make_object("canopy", P.build_canopy(), mlist, col)
    L.subdivide(canopy, 1)
    zc, hw, top = P.canopy_tracks()
    gi = M.idx("glass")
    glass = L.split_faces(canopy, lambda c, m: m == gi and c.z > zc(c.x) - 0.035, "canopy_glass")
    L.delete_faces(canopy, lambda c, m: m == gi)
    L.fill_holes(canopy, M.idx("interior"))
    L.shade(canopy, 50)
    L.shade(glass, None)

    # ---------------- floating front fender pods ----------------
    pod_l = L.make_object("pod_L", P.build_pod_left(), mlist, col)
    L.subdivide(pod_l, 1)
    cut = L.make_object("pod_arch", cylinder_y(P.AXLE_F, 0.360, 0.412, 0.50, 1.20, P.TRIM), mlist, col)
    L.boolean(pod_l, cut)
    L.shade(pod_l, 40)
    # twin LED light pipes wrapping the pod nose (our own signature)
    pipes = []
    for z0, x_from, r in ((0.405, 2.02, 0.0055), (0.372, 2.06, 0.0045)):
        line = L.smooth_polyline(P.pod_waterline(z0, x_from, 0.0015), 3)
        t = L.tube_from_polyline("led", line, r, mats["light_front"], col, resolution=2)
        if t is not None:
            pipes.append(t)
    pod_l = L.join([pod_l, *pipes], "pod_L")
    pod_r = pod_l.copy()
    pod_r.data = pod_l.data.copy()
    col.objects.link(pod_r)
    L.mirror_object_data(pod_r, 1)

    # ---------------- aero + details ----------------
    def part(name: str, md: L.MeshData, subd: int = 0, sharp: float | None = 40) -> bpy.types.Object:
        o = L.make_object(name, md, mlist, col)
        if subd:
            L.subdivide(o, subd)
        L.shade(o, sharp)
        return o

    extras = [
        part("splitter", P.build_splitter(), 0, 50),
        part("bridge_L", P.build_bridge(1), 1, 50),
        part("bridge_R", P.build_bridge(-1), 1, 50),
        part("blade_L", P.build_side_blade(1), 1, 50),
        part("blade_R", P.build_side_blade(-1), 1, 50),
        part("diffuser", P.build_diffuser(), 0, 30),
        part("wing", P.build_wing(), 1, 45),
        part("exhausts", P.build_exhausts(), 0, 60),
        part("mirror_L", P.build_mirror(1), 1, 50),
        part("mirror_R", P.build_mirror(-1), 1, 50),
    ]
    body = L.join([body, canopy, pod_l, pod_r, *extras, *stripes], "body")

    # ---------------- cockpit ----------------
    seat = part("seat", P.build_seat(), 1, 50)
    dash = part("dash", P.build_dash(), 0, 40)
    cockpit = L.join([seat, dash], "cockpit")
    sw = L.make_object("steering_wheel", P.build_steering_wheel(), mlist, col)
    L.subdivide(sw, 1)
    L.shade(sw, 50)
    sw_screen = L.make_object("steering_screen", P.build_steering_screen(), mlist, col, recalc_normals=False)
    sw = L.join([sw, sw_screen], "steering_wheel")
    # the yoke is modelled around its hub; place it so it can rotate about the column axis
    sw.location = P.STEER_CENTER

    eye = bpy.data.objects.new("cockpit_camera", None)
    eye.empty_display_size = 0.1
    eye.location = P.EYE
    col.objects.link(eye)

    # ---------------- wheels ----------------
    wheels = []
    brakes = []
    for name, x, y, width, front in (
        ("FL", P.AXLE_F, P.HALF_TRACK, P.TYRE_W_F, True),
        ("FR", P.AXLE_F, -P.HALF_TRACK, P.TYRE_W_F, True),
        ("RL", P.AXLE_R, P.HALF_TRACK, P.TYRE_W_R, False),
        ("RR", P.AXLE_R, -P.HALF_TRACK, P.TYRE_W_R, False),
    ):
        tyre = L.make_object("w_tyre", P.build_wheel_open(width), mlist, col, recalc_normals=False)
        spokes = L.make_object("w_spokes", P.build_spokes(width), mlist, col)
        L.subdivide(spokes, 1)
        disc = L.make_object("w_disc", P.build_disc(), mlist, col)
        for o in (tyre, spokes, disc):
            L.shade(o, 50)
        w = L.join([tyre, spokes, disc], "wheel_" + name)
        cal = L.make_object("brake_" + name, P.build_caliper(front), mlist, col)
        L.subdivide(cal, 1)
        L.shade(cal, 50)
        if y < 0:
            L.mirror_object_data(w, 1)
            L.mirror_object_data(cal, 1)
        w.location = (x, y, P.WHEEL_R)
        cal.location = (x, y, P.WHEEL_R)
        wheels.append(w)
        brakes.append(cal)

    # ---------------- hierarchy ----------------
    root = bpy.data.objects.new("strada_car", None)
    col.objects.link(root)
    for o in (body, glass, cockpit, eye, *wheels, *brakes):
        o.parent = root
    sw.parent = cockpit
    glass.name = "canopy_glass"
    glass.data.name = "canopy_glass"

    for o in (body, glass, cockpit, sw, *wheels, *brakes):
        prune_material_slots(o)

    bpy.context.view_layer.update()
    lo, hi = L.bounds([body, *wheels])
    stats = {
        "length": round(hi.x - lo.x, 3), "width": round(hi.y - lo.y, 3), "height": round(hi.z - lo.z, 3),
        "front": round(hi.x, 3), "rear": round(lo.x, 3),
        "tris": {o.name: L.tri_count([o]) for o in (body, glass, cockpit, sw, *wheels, *brakes)},
    }
    stats["tris_total"] = sum(stats["tris"].values())
    print("BUILD", json.dumps(stats), f"{time.time() - t0:.1f}s")
    return {"body": body, "glass": glass, "cockpit": cockpit, "eye": eye, "wheels": wheels, "brakes": brakes,
            "sw": sw, "root": root, "stats": stats, "mats": mats}


def prune_material_slots(obj: bpy.types.Object) -> None:
    """Drop unused material slots (keeps the glb tidy and the per-node primitive count minimal)."""
    me = obj.data
    if me is None or not hasattr(me, "polygons"):
        return
    used = sorted({p.material_index for p in me.polygons})
    if not used:
        return
    remap = {old: new for new, old in enumerate(used)}
    keep = [me.materials[i] for i in used]
    idxs = [remap[p.material_index] for p in me.polygons]
    me.materials.clear()
    for m in keep:
        me.materials.append(m)
    me.polygons.foreach_set("material_index", idxs)
    me.update()


def export(out: str) -> int:
    os.makedirs(os.path.dirname(out), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=out, export_format="GLB", use_selection=False, export_yup=True, export_apply=True,
        export_texcoords=False, export_normals=True, export_tangents=False, export_materials="EXPORT",
        export_cameras=False, export_lights=False, export_extras=False, export_animations=False,
        export_skins=False, export_morph=False, export_vertex_color="NONE",
    )
    size = os.path.getsize(out)
    print("EXPORT", out, size, "bytes")
    return size


# ----------------------------------------------------------------------------------------
# Preview stage (Cycles, Metal GPU)
# ----------------------------------------------------------------------------------------
def setup_stage(samples: int, device: str = "cpu") -> None:
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    if device == "gpu":
        # Metal kernels compile for 20+ minutes on first use; CPU is the reliable default.
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            prefs.compute_device_type = "METAL"
            prefs.get_devices()
            for d in prefs.devices:
                d.use = d.type == "METAL"
            scene.cycles.device = "GPU"
        except Exception as exc:  # pragma: no cover - CPU fallback
            print("GPU setup failed, using CPU:", exc)
    scene.render.threads_mode = "FIXED"
    scene.render.threads = os.cpu_count() or 8
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.02
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 6
    scene.cycles.transmission_bounces = 6
    scene.render.resolution_x = 1600
    scene.render.resolution_y = 900
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    try:
        scene.view_settings.view_transform = "AgX"
        for look in ("AgX - Medium High Contrast", "Medium High Contrast"):
            try:
                scene.view_settings.look = look
                break
            except TypeError:
                continue
    except TypeError:
        pass
    scene.view_settings.exposure = -0.7

    world = bpy.data.worlds.new("stage")
    scene.world = world
    nt = world.node_tree
    bg = nt.nodes.get("Background")
    if bg is None:
        bg = nt.nodes.new("ShaderNodeBackground")
        nt.links.new(bg.outputs[0], nt.nodes.new("ShaderNodeOutputWorld").inputs[0])
    sky = nt.nodes.new("ShaderNodeTexGradient")
    tc = nt.nodes.new("ShaderNodeTexCoord")
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    mapping = nt.nodes.new("ShaderNodeMapping")
    mapping.inputs["Rotation"].default_value = (0.0, -math.pi / 2, 0.0)
    nt.links.new(tc.outputs["Generated"], mapping.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], sky.inputs["Vector"])
    nt.links.new(sky.outputs["Fac"], ramp.inputs["Fac"])
    ramp.color_ramp.elements[0].color = (0.010, 0.010, 0.011, 1.0)
    ramp.color_ramp.elements[1].color = (0.090, 0.085, 0.080, 1.0)
    nt.links.new(ramp.outputs["Color"], bg.inputs["Color"])
    bg.inputs["Strength"].default_value = 1.0

    # floor + cove
    md = L.MeshData()
    prof = [(-30.0, 0.0), (6.0, 0.0)]
    for k in range(1, 9):
        a = (math.pi / 2) * k / 8
        prof.append((6.0 + 5.0 * math.sin(a), 5.0 - 5.0 * math.cos(a)))
    prof.append((11.0, 14.0))
    ys = (-30.0, 30.0)
    rows = [[md.add_vert((x, y, z)) for (x, z) in prof] for y in ys]
    for i in range(len(prof) - 1):
        md.add_face((rows[0][i], rows[0][i + 1], rows[1][i + 1], rows[1][i]), 0)
    floor_mat = bpy.data.materials.new("stage_floor")
    if hasattr(floor_mat, "use_nodes"):
        floor_mat.use_nodes = True
    fp = [n for n in floor_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"][0]
    fp.inputs["Base Color"].default_value = (0.030, 0.029, 0.028, 1.0)
    fp.inputs["Roughness"].default_value = 0.38
    fl = L.make_object("stage_floor", md, [floor_mat], recalc_normals=False)
    fl.data.shade_smooth()
    for p in fl.data.polygons:
        if p.normal.z < 0 and abs(p.normal.z) > 0.5:
            pass
    # make sure the floor faces up
    if fl.data.polygons[0].normal.z < 0:
        import bmesh
        bm = bmesh.new()
        bm.from_mesh(fl.data)
        bmesh.ops.reverse_faces(bm, faces=list(bm.faces))
        bm.to_mesh(fl.data)
        bm.free()

    def area(name, loc, target, size, size_y, energy, color):
        ld = bpy.data.lights.new(name, "AREA")
        ld.shape = "RECTANGLE"
        ld.size = size
        ld.size_y = size_y
        ld.energy = energy
        ld.color = color
        ob = bpy.data.objects.new(name, ld)
        bpy.context.scene.collection.objects.link(ob)
        ob.location = loc
        d = Vector(target) - Vector(loc)
        ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
        return ob

    area("key", (3.2, 4.2, 2.6), (0.0, 0.0, 0.5), 3.0, 1.4, 2200.0, (1.0, 0.80, 0.60))
    area("top", (0.0, 0.0, 4.6), (0.0, 0.0, 0.0), 6.0, 2.2, 1300.0, (0.95, 0.97, 1.0))
    area("rim", (-4.6, -3.2, 2.2), (0.0, 0.0, 0.5), 2.2, 3.5, 1500.0, (0.75, 0.85, 1.0))
    area("fill", (4.5, -4.5, 1.6), (0.0, 0.0, 0.4), 3.0, 2.0, 500.0, (0.9, 0.92, 1.0))
    area("strip", (-1.0, 5.5, 1.8), (0.0, 0.0, 0.6), 6.0, 0.35, 900.0, (1.0, 0.95, 0.9))


VIEWS = {
    "front34": ((5.4, 3.9, 1.35), (0.15, 0.0, 0.45), 50.0),
    "side": ((0.0, 8.2, 0.70), (0.0, 0.0, 0.52), 50.0),
    "rear34": ((-5.2, 4.0, 1.75), (-0.25, 0.0, 0.48), 50.0),
    "top": ((0.0, 0.01, 9.5), (0.0, 0.0, 0.0), 40.0),
    "front": ((8.5, 0.0, 0.62), (0.0, 0.0, 0.50), 70.0),
    "rear": ((-8.5, 0.0, 0.75), (0.0, 0.0, 0.50), 70.0),
}


def render_views(views: list[str], eye_obj) -> list[str]:
    scene = bpy.context.scene
    out = []
    for v in views:
        cam_data = bpy.data.cameras.new("cam_" + v)
        cam = bpy.data.objects.new("cam_" + v, cam_data)
        scene.collection.objects.link(cam)
        if v == "fpv":
            cam_data.lens = 20.0
            cam_data.clip_start = 0.02
            cam.location = Vector(P.EYE)
            target = Vector((P.EYE[0] + 3.0, 0.0, P.EYE[2] - 0.45))
        else:
            loc, target, lens = VIEWS[v]
            cam_data.lens = lens
            cam.location = Vector(loc)
            target = Vector(target)
        d = target - cam.location
        cam.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
        scene.camera = cam
        path = os.path.join(DOCS, f"preview-{v}.png")
        scene.render.filepath = path
        t0 = time.time()
        bpy.ops.render.render(write_still=True)
        print("RENDER", v, path, f"{time.time() - t0:.1f}s")
        out.append(path)
    return out


def main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--render", action="store_true")
    ap.add_argument("--samples", type=int, default=128)
    ap.add_argument("--views", default="front34,side,rear34")
    ap.add_argument("--no-export", action="store_true")
    ap.add_argument("--blend", default="")
    ap.add_argument("--device", default="cpu", choices=["cpu", "gpu"])
    args = ap.parse_args(argv)
    res = build(args)
    if not args.no_export:
        export(OUT_GLB)
    if args.blend:
        bpy.ops.wm.save_as_mainfile(filepath=args.blend)
    if args.render:
        os.makedirs(DOCS, exist_ok=True)
        setup_stage(args.samples, args.device)
        render_views([v for v in args.views.split(",") if v], res["eye"])


if __name__ == "__main__":
    main()
