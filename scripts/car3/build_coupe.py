"""Build the coupe: master surface -> panels -> details -> wheels -> interior, render and export.

  tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car3/build_coupe.py -- \
      [--stage form|full] [--render] [--views front34,side,rear34,detail,top] [--samples 256] \
      [--res 1600x900] [--no-export] [--tag name] [--draft]

Outputs: public/assets/car/coupe/strada-coupe.glb + spec.json, docs/car/coupe-<view>.png
(intermediate renders go to scripts/car3/out/).
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
import time

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(HERE, "out")
CACHE = os.path.join(OUT, "cache")
DOCS = os.path.join(ROOT, "docs", "car")
ASSET_DIR = os.path.join(ROOT, "public", "assets", "car", "coupe")

import bpy  # noqa: E402
import numpy as np  # noqa: E402

from coupe import bl, form as F, materials as M, meshkit as K, render as R, sheet as S  # noqa: E402


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", default="full")
    ap.add_argument("--render", action="store_true")
    ap.add_argument("--views", default="front34,side,rear34,detail,top")
    ap.add_argument("--samples", type=int, default=256)
    ap.add_argument("--res", default="1600x900")
    ap.add_argument("--no-export", action="store_true")
    ap.add_argument("--tag", default="")
    ap.add_argument("--draft", action="store_true", help="renders go to scripts/car3/out instead of docs/car")
    ap.add_argument("--dx", type=float, default=0.02)
    ap.add_argument("--save-blend", action="store_true")
    ap.add_argument("--exposure", type=float, default=0.0)
    ap.add_argument("--cam", default="", help="debug camera: x,y,z,tx,ty,tz,lens[,sun_az] (view name 'cam')")
    ap.add_argument("--quick-wheels", action="store_true")
    ap.add_argument("--debug-l4", action="store_true")
    ap.add_argument("--sun", type=float, default=None, help="override the key sun strength (W/m2)")
    ap.add_argument("--sun-az", default="", help="override sun azimuths, e.g. front34=60,rear34=125")
    ap.add_argument("--look", default="beauty", help="beauty | clay | zebra (surfacing checks, written to scripts/car3/out)")
    return ap.parse_args(argv)


def sheets(dx: float):
    """WRAP and TOP sheets, cached on the hash of the form sources."""
    os.makedirs(CACHE, exist_ok=True)
    h = hashlib.sha1()
    for name in ("form.py", "sheet.py", "nmath.py"):
        with open(os.path.join(HERE, "coupe", name), "rb") as fh:
            h.update(fh.read())
    h.update(repr(dx).encode())
    path = os.path.join(CACHE, "sheets-%s.npz" % h.hexdigest()[:16])
    if os.path.exists(path):
        d = np.load(path)
        wrap = S.Sheet("wrap", d["wP"], d["wN"], d["wv"], d["ww"])
        wrap.extra["zone"] = d["wzone"]
        wrap.extra["degenerate"] = d["wdeg"]
        wrap.extra["x_station"] = d["wx"]
        top = S.Sheet("top", d["tP"], d["tN"], d["tv"], d["tw"])
        top.extra["shared"] = d["tshared"]
        print("sheets: cache hit", os.path.basename(path))
        return wrap, top
    t0 = time.time()
    wrap = S.build_wrap(dx)
    print("wrap sheet %s in %.1fs" % (wrap.shape, time.time() - t0))
    t0 = time.time()
    top = S.build_top(wrap, dx)
    print("top sheet %s in %.1fs" % (top.shape, time.time() - t0))
    np.savez_compressed(
        path, wP=wrap.P, wN=wrap.N, wv=wrap.v, ww=wrap.w, wzone=np.asarray(wrap.extra["zone"]),
        wdeg=wrap.extra["degenerate"], wx=wrap.extra["x_station"], tP=top.P, tN=top.N, tv=top.v, tw=top.w,
        tshared=top.extra["shared"],
    )
    for old in os.listdir(CACHE):
        if old.startswith("sheets-") and os.path.join(CACHE, old) != path:
            os.remove(os.path.join(CACHE, old))
    return wrap, top


def stage_form(args, mats):
    """Unbroken master surface in paint: judge proportion and highlights before any detail."""
    wrap, top = sheets(args.dx)
    mlist = M.mat_list(mats)
    body = K.symmetric(K.concat([K.whole(wrap, M.idx("paint")), K.whole(top, M.idx("paint"))]))
    ob = bl.obj_from_mesh("body", body, mlist)
    objs = [ob]
    for name, x, y in (("FL", F.XF, F.YWF), ("FR", F.XF, -F.YWF), ("RL", F.XR, F.YWR), ("RR", F.XR, -F.YWR)):
        bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=F.R_TYRE, depth=F.TYRE_W, location=(x, y, F.ZW), rotation=(1.5707963, 0, 0))
        w = bpy.context.active_object
        w.name = "wheel_" + name
        w.data.materials.append(mats["tyre"])
        objs.append(w)
    print("form stage: %d tris" % bl.tri_count(objs))
    return objs


def do_renders(args, eye=None):
    w, h = (int(v) for v in args.res.split("x"))
    if args.sun is not None:
        R.SUN_STRENGTH = args.sun
    for kv in [t for t in args.sun_az.split(",") if t]:
        k, v = kv.split("=")
        R.VIEWS[k]["sun"] = float(v)
    check = args.look in ("clay", "zebra", "zebray")
    R.setup_cycles(args.samples, (w, h), denoise=not args.look.startswith("zebra"))
    if args.look in ("zebra", "zebray"):
        R.setup_zebra(axis="y" if args.look == "zebray" else "x")
        R.override_material("mirror")
        R.SUN_STRENGTH = 0.0
    else:
        R.setup_world(1.0)
        R.make_ground()
        if args.look == "clay":
            R.override_material("clay")
    out_dir = OUT if (args.draft or check or args.stage != "full") else DOCS
    os.makedirs(out_dir, exist_ok=True)
    if args.cam:
        v = [float(t) for t in args.cam.split(",")]
        R.VIEWS["cam"] = dict(cam=tuple(v[0:3]), tgt=tuple(v[3:6]), lens=v[6] if len(v) > 6 else 50.0, fstop=11.0,
                              sun=v[7] if len(v) > 7 else 80.0, focus=tuple(v[3:6]))
    for view in [v for v in args.views.split(",") if v]:
        name = "coupe-%s%s%s.png" % (view, ("-" + args.look) if check else "", ("-" + args.tag) if args.tag else "")
        t0 = time.time()
        R.render_view(view, os.path.join(out_dir, name), eye=eye, exposure=args.exposure)
        print("rendered %s in %.1fs" % (name, time.time() - t0))


def main():
    args = parse_args()
    t0 = time.time()
    bl.reset_scene()
    mats = M.build()
    eye = None
    if args.stage == "form":
        stage_form(args, mats)
    else:
        from coupe import assemble
        eye = assemble.build_car(args, mats, sheets(args.dx))
    print("build done in %.1fs" % (time.time() - t0))
    if args.save_blend:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, "coupe.blend"))
    if args.render:
        do_renders(args, eye)
    if args.stage == "full" and not args.no_export:
        from coupe import export
        export.export_all(mats, ASSET_DIR)
    print("total %.1fs" % (time.time() - t0))


if __name__ == "__main__":
    main()
