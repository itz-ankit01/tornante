"""Print the station curves of the master surface as Markdown tables (measured on the implicit
body, so DESIGN.md always quotes what the code builds).

  python3 scripts/car3/design_tables.py            # print
  python3 scripts/car3/design_tables.py --write    # refresh the block in DESIGN.md
"""
from __future__ import annotations

import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402

from coupe import form as F  # noqa: E402
from coupe import sheet as S  # noqa: E402

FM = F.FORM
BEGIN = "<!-- BEGIN measured tables (scripts/car3/design_tables.py --write) -->"
END = "<!-- END measured tables -->"


def top_z(x, y):
    O = np.array([[x, y, 1.75]])
    t = S.first_hit(FM.f, O, np.array([[0.0, 0.0, -1.0]]), 1.74, n=120)
    return float(1.75 - t[0]) if np.isfinite(t[0]) else float("nan")


def bottom_z(x, y):
    O = np.array([[x, y, -0.05]])
    t = S.first_hit(FM.f, O, np.array([[0.0, 0.0, 1.0]]), 1.0, n=80)
    return float(-0.05 + t[0]) if np.isfinite(t[0]) else float("nan")


def half_w(x, z):
    O = np.array([[x, 1.3, z]])
    t = S.first_hit(FM.f, O, np.array([[0.0, -1.0, 0.0]]), 1.29, n=120)
    return float(1.3 - t[0]) if np.isfinite(t[0]) else float("nan")


def nose_x(y, z):
    O = np.array([[2.7, y, z]])
    t = S.first_hit(FM.f, O, np.array([[-1.0, 0.0, 0.0]]), 1.5, n=120)
    return float(2.7 - t[0]) if np.isfinite(t[0]) else float("nan")


def tail_x(y, z):
    O = np.array([[-2.9, y, z]])
    t = S.first_hit(FM.f, O, np.array([[1.0, 0.0, 0.0]]), 1.5, n=120)
    return float(-2.9 + t[0]) if np.isfinite(t[0]) else float("nan")


def fmt(v):
    return "-" if not np.isfinite(v) else "%.3f" % v


def in_arch(x, z):
    """Inside a wheel opening (the master surface there is cut away)."""
    return bool(np.hypot(x - F.XF, z - F.ZW) < F.R_ARCH or np.hypot(x - F.XR, z - F.ZW) < F.R_ARCH)


def side_w(x, z):
    return float("nan") if in_arch(x, z) else half_w(x, z)


def fmt_side(x, z):
    return "(arch)" if in_arch(x, z) else fmt(half_w(x, z))


AUTHORED = [
    ("Z_B", "lower-body top on the centreline, before the power dome (bonnet / cowl / belt / deck)", "x", "z"),
    ("E_B", "fall of that top surface from the centreline to y = 0.90 (exponent 2.0)", "x", "drop"),
    ("DOME_H", "power-dome height", "x", "h"),
    ("DOME_Y", "power-dome half width (the two bonnet creases)", "x", "y"),
    ("Y_W", "plan curve of the widest line of the body side (without arch flares)", "x", "y"),
    ("Z_W", "height of that widest line", "x", "z"),
    ("Z_SH", "shoulder crease height (front arch -> door -> tail lamp)", "x", "z"),
    ("S_U", "inward lean of the surface above the shoulder crease (dy/dz)", "x", "slope"),
    ("Z_LOW", "lower character line (rises to the rear arch)", "x", "z"),
    ("K_TOP", "crown radius between body side and top (fender crown / belt / haunch)", "x", "k"),
    ("X_N", "nose face on the centreline below the brow crease", "z", "x"),
    ("X_T", "tail face on the centreline (lip, undercut, bumper)", "z", "x"),
    ("Z_FLOOR", "underside", "x", "z"),
    ("Y_GB", "inner shoulder loop L4 in plan: bonnet shut line -> glass base -> boot shut line", "x", "y"),
    ("Z_ROOF", "roof on the centreline (windscreen and backlight planes cut it)", "x", "z"),
    ("Y_SEAM", "seam loop L5 in plan: windscreen edge -> roof seam -> backlight edge", "x", "y"),
    ("K_JOIN", "fillet where the greenhouse meets the lower body", "x", "k"),
]


def authored() -> str:
    out = ["### Authored station curves (spline knots in `coupe/form.py`)\n"]
    for name, what, a, b in AUTHORED:
        sp = getattr(F, name)
        out.append("**%s** - %s" % (name, what))
        out.append("")
        out.append("| %s | " % a + " | ".join("%+.2f" % v if a == "x" else "%.3f" % v for v in sp.x) + " |")
        out.append("|---|" + "---|" * len(sp.x))
        out.append("| %s | " % b + " | ".join("%.3f" % v for v in sp.y) + " |")
        out.append("")
    return "\n".join(out)


def tables() -> str:
    out = [authored()]
    xs = [2.25, 2.10, 1.90, 1.65, 1.43, 1.20, 0.90, 0.60, 0.30, 0.00, -0.30, -0.60, -0.90, -1.20, -1.43, -1.70, -1.95, -2.20, -2.40]
    out.append("### Side profile (centreline y = 0, heights in m)\n")
    out.append("| x | top z | underside z | what the top is |")
    out.append("|---|---|---|---|")
    for x in xs:
        zt = top_z(x, 0.0)
        what = "bonnet" if x > 0.52 else ("windscreen" if x > -0.18 else ("roof" if x > -1.48 else ("backlight" if x > -2.07 else "deck / ducktail")))
        out.append("| %+.2f | %s | %s | %s |" % (x, fmt(zt), fmt(bottom_z(x, 0.0)), what))
    out.append("")
    out.append("Nose and tail faces on the centreline (x at height z):\n")
    out.append("| z | nose x | tail x |")
    out.append("|---|---|---|")
    for z in (0.20, 0.30, 0.40, 0.50, 0.60, 0.68, 0.74, 0.80, 0.90, 1.00, 1.06):
        out.append("| %.2f | %s | %s |" % (z, fmt(nose_x(0.0, z)), fmt(tail_x(0.0, z))))
    out.append("")

    out.append("### Plan view (half widths in m)\n")
    out.append("| x | widest y | at z | y at z=0.30 | y at z=0.60 | glass base y (L4) | roof seam y (L5) |")
    out.append("|---|---|---|---|---|---|---|")
    zs = np.linspace(0.16, 1.05, 60)
    for x in xs:
        ws = np.array([side_w(x, z) for z in zs])
        k = int(np.nanargmax(ws))
        out.append("| %+.2f | %s | %.2f | %s | %s | %.3f | %.3f |" % (
            x, fmt(ws[k]), zs[k], fmt_side(x, 0.30), fmt_side(x, 0.60), float(F.Y_GB(x)), float(F.Y_SEAM(x))))
    out.append("")
    out.append("Plan sweep of the nose and tail faces at z = 0.50 (x at half width y):\n")
    out.append("| y | nose x | tail x |")
    out.append("|---|---|---|")
    for y in (0.0, 0.2, 0.4, 0.5, 0.6, 0.7, 0.8, 0.85, 0.9):
        out.append("| %.2f | %s | %s |" % (y, fmt(nose_x(y, 0.50)), fmt(tail_x(y, 0.50))))
    out.append("")

    out.append("### Cross sections (station x; half width y at height z, and height z at buttock y)\n")
    hs = [0.16, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95, 1.05, 1.15, 1.25, 1.33]
    bs = [0.0, 0.20, 0.40, 0.55, 0.65, 0.75, 0.85]
    stations = [(2.10, "front overhang"), (1.43, "front axle"), (0.90, "behind front arch"), (0.00, "door"),
                (-0.90, "ahead of rear arch"), (-1.43, "rear axle"), (-2.20, "rear overhang")]
    out.append("Half width y(z):\n")
    out.append("| z | " + " | ".join("x=%+.2f" % s[0] for s in stations) + " |")
    out.append("|---|" + "---|" * len(stations))
    for z in hs:
        out.append("| %.2f | " % z + " | ".join(fmt_side(s[0], z) for s in stations) + " |")
    out.append("")
    out.append("Top height z(y):\n")
    out.append("| y | " + " | ".join("x=%+.2f" % s[0] for s in stations) + " |")
    out.append("|---|" + "---|" * len(stations))
    for y in bs:
        out.append("| %.2f | " % y + " | ".join(fmt(top_z(s[0], y)) for s in stations) + " |")
    out.append("")
    out.append("Feature lines at those stations:\n")
    out.append("| x | station | shoulder crease z | lower crease z | belt z | crown blend radius | widest-line z |")
    out.append("|---|---|---|---|---|---|---|")
    for x, name in stations:
        low = "%.3f" % float(F.Z_LOW(x)) if -1.15 <= x <= 1.30 else "-"
        out.append("| %+.2f | %s | %.3f | %s | %.3f | %.3f | %.3f |" % (
            x, name, float(F.Z_SH(x)), low, float(FM.belt_z(np.array([x]))[0]), float(F.K_TOP(x)), float(F.Z_W(x))))
    out.append("")

    # overall numbers
    nose = nose_x(0.0, 0.50)
    tail = tail_x(0.0, 0.60)
    roof = max(top_z(x, 0.0) for x in np.linspace(-0.9, -0.2, 29))
    wmax = 0.0
    for x in np.linspace(-2.0, 1.9, 79):
        for z in np.linspace(0.2, 1.0, 41):
            if np.hypot(x - F.XF, z - F.ZW) > F.R_ARCH and np.hypot(x - F.XR, z - F.ZW) > F.R_ARCH:
                wmax = max(wmax, half_w(x, z))
    out.append("### Measured on the master surface\n")
    out.append("| | value | target |")
    out.append("|---|---|---|")
    out.append("| length (nose to tail) | %.3f | 4.79 |" % (nose - tail))
    out.append("| width (body) | %.3f | 1.89 |" % (2 * wmax))
    out.append("| height | %.3f | 1.39 |" % roof)
    out.append("| front overhang | %.3f | 0.85 |" % (nose - F.XF))
    out.append("| rear overhang | %.3f | 1.08 |" % (F.XR - tail))
    out.append("| floor height mid-wheelbase | %.3f | 0.12 (splitter / sill blades reach 0.12) |" % bottom_z(0.0, 0.0))
    out.append("| arch gap (opening radius - tyre radius) | %.3f | <= 0.035 |" % (F.R_ARCH - F.R_TYRE))
    out.append("")
    return "\n".join(out)


def main():
    txt = tables()
    if "--write" in sys.argv:
        path = os.path.join(HERE, "DESIGN.md")
        with open(path) as fh:
            doc = fh.read()
        a = doc.index(BEGIN) + len(BEGIN)
        b = doc.index(END)
        with open(path, "w") as fh:
            fh.write(doc[:a] + "\n\n" + txt + "\n" + doc[b:])
        print("updated", path)
    else:
        print(txt)


if __name__ == "__main__":
    main()
