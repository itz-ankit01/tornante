"""Wheels: tyre with tread grooves and sidewall ridges, forged ten twin-spoke rim, drilled disc
with an alloy bell, six-pot caliper. One wheel mesh is built in a local frame (+Y outboard) and
instanced on all four corners; calipers are separate so they can steer without spinning."""
from __future__ import annotations

import math

import numpy as np

from . import form as F
from . import geo as G
from . import materials as M
from . import meshkit as K
from .nmath import tab

RIM_BEAD_R = 0.254            # 20 inch
RIM_FLANGE_R = 0.2715
TYRE_SEGS = 120
N_PAIRS = 10
WHEEL_POS = {
    "FL": (F.XF, F.YWF),
    "FR": (F.XF, -F.YWF),
    "RL": (F.XR, F.YWR),
    "RR": (F.XR, -F.YWR),
}


def _m(name):
    return M.idx(name)


# ----------------------------------------------------------------------------- tyre
def tyre() -> K.Mesh:
    R = F.R_TYRE
    half = [
        (R, 0.000), (R - 0.0002, 0.0215), (R - 0.0064, 0.0232), (R - 0.0064, 0.0298), (R - 0.0004, 0.0315),
        (R - 0.0008, 0.0630), (R - 0.0070, 0.0647), (R - 0.0070, 0.0713), (R - 0.0013, 0.0730),
        (R - 0.0020, 0.0960), (R - 0.0036, 0.1075),
        (R - 0.0072, 0.1162), (R - 0.0132, 0.1232), (R - 0.0212, 0.1284),
        (R - 0.0320, 0.1315), (R - 0.0440, 0.1325), (R - 0.0550, 0.1310),
        (R - 0.0600, 0.1298), (R - 0.0604, 0.1311), (R - 0.0626, 0.1311), (R - 0.0630, 0.1290),
        (R - 0.0680, 0.1268), (R - 0.0712, 0.1260), (R - 0.0730, 0.1290), (R - 0.0760, 0.1290), (R - 0.0786, 0.1240),
        (R - 0.0820, 0.1200), (R - 0.0850, 0.1140),
    ]
    prof = [(r, -y) for (r, y) in reversed(half)] + half[1:]
    V, faces, pidx = G.revolve(prof, TYRE_SEGS, axis="y")
    V = V.reshape(TYRE_SEGS, len(prof), 3).copy()
    # lateral sipes: every third column of the shoulder ribs is cut 4.5 mm deep, the inner ribs 2 mm
    ys = np.array([p[1] for p in prof])
    rs = np.array([p[0] for p in prof])
    shoulder = (np.abs(ys) > 0.074) & (np.abs(ys) < 0.110) & (rs > R - 0.004)
    inner = (np.abs(ys) > 0.033) & (np.abs(ys) < 0.062) & (rs > R - 0.002)
    for k in range(TYRE_SEGS):
        a = 2.0 * math.pi * k / TYRE_SEGS
        radial = np.array([math.cos(a), 0.0, math.sin(a)])
        if k % 3 == 0:
            V[k, shoulder] -= radial * 0.0045
        if k % 3 == 1:
            V[k, inner] -= radial * 0.0022
    return G.shade(V.reshape(-1, 3), faces, _m("tyre"), 48)


# ----------------------------------------------------------------------------- rim
_SPOKE_YF = tab([(0.055, 0.0610), (0.100, 0.0620), (0.150, 0.0705), (0.200, 0.0880), (0.244, 0.1070)])
_SPOKE_D = tab([(0.055, 0.042), (0.100, 0.032), (0.160, 0.026), (0.244, 0.021)], "pchip")
_SPOKE_W = tab([(0.055, 0.0190), (0.100, 0.0158), (0.170, 0.0148), (0.244, 0.0175)], "pchip")
_SPOKE_S = tab([(0.055, 0.0130), (0.100, 0.0155), (0.170, 0.0190), (0.244, 0.0240)], "pchip")


def _spoke_section(w: float, d: float):
    """Cross-section in (axial, tangential): crowned outer face, chamfered edges. CCW."""
    hw, hd = w / 2.0, d / 2.0
    c = min(0.0032, hw * 0.45)
    return np.array([
        (hd, -hw + c), (hd + 0.0010, 0.0), (hd, hw - c), (hd - c, hw), (-hd + c, hw), (-hd, hw - c),
        (-hd, -hw + c), (-hd + c, -hw), (hd - c, -hw),
    ])


def rim() -> K.Mesh:
    parts = []
    gold = _m("wheel_gold")
    # barrel: outboard lip, inner barrel, inboard lip (clockwise in (axial, radius))
    barrel = [
        (0.2715, 0.1245), (0.2690, 0.1262), (0.2610, 0.1250), (0.2545, 0.1195), (0.2490, 0.1130),
        (0.2445, 0.1040), (0.2400, 0.0900), (0.2360, 0.0700), (0.2240, 0.0350), (0.2220, 0.0100),
        (0.2220, -0.0600), (0.2330, -0.0900), (0.2440, -0.1080), (0.2520, -0.1190), (0.2620, -0.1245), (0.2715, -0.1235),
    ]
    V, faces, _ = G.revolve(barrel, 72, axis="y")
    parts.append(G.shade(V, faces, gold, 40))
    # tyre-side of the outboard flange (closes the lip)
    back = [(0.2715, -0.1235), (0.2560, -0.1160), (0.2560, 0.1160), (0.2715, 0.1245)]
    V, faces, _ = G.revolve(back, 48, axis="y")
    parts.append(G.shade(V, faces, gold, 40))
    # hub: outer shoulder -> face -> cap groove -> centre cap
    hub = [(0.060, -0.020), (0.082, -0.010), (0.082, 0.030), (0.078, 0.0500), (0.071, 0.0585), (0.0365, 0.0600),
           (0.0345, 0.0565), (0.0315, 0.0565), (0.0300, 0.0610), (0.0240, 0.0648), (0.0120, 0.0668), (0.0, 0.0672)]
    V, faces, pidx = G.revolve(hub, 60, axis="y")
    black = _m("trim_black")
    fm = [black if i >= 7 else gold for i in pidx]
    parts.append(G.shade(V, faces, 0, 38, fmat=fm))
    # lug nuts
    for k in range(5):
        a = 2.0 * math.pi * (k + 0.5) / 5.0
        nut = [(0.0, 0.0700), (0.0085, 0.0700), (0.0100, 0.0680), (0.0100, 0.0560)][::-1]
        V, faces, _ = G.revolve(nut, 6, axis="y")
        V = V + np.array([0.0535 * math.cos(a), 0.0, 0.0535 * math.sin(a)])
        parts.append(G.shade(V, faces, _m("steel"), 30))
    # spokes
    rs = np.array([0.058, 0.074, 0.095, 0.125, 0.160, 0.195, 0.222, 0.240, 0.2475])
    A = np.array([0.0, 1.0, 0.0])
    for k in range(N_PAIRS):
        th = 2.0 * math.pi * k / N_PAIRS
        Rr = np.array([math.cos(th), 0.0, math.sin(th)])
        T = np.array([-math.sin(th), 0.0, math.cos(th)])
        for sgn in (-1.0, 1.0):
            rings = []
            for r in rs:
                d = float(_SPOKE_D(r))
                w = float(_SPOKE_W(r))
                c = Rr * r + T * (sgn * float(_SPOKE_S(r))) + A * (float(_SPOKE_YF(r)) - d / 2.0)
                # keep the spoke end inside the barrel wall
                rings.append(G.place(_spoke_section(w, d), c, A, T))
            V, faces = G.loft(rings, True, True)
            parts.append(G.shade(V, faces, gold, 42))
    return K.concat(parts)


# ----------------------------------------------------------------------------- brakes
def disc(radius: float = 0.200) -> K.Mesh:
    parts = []
    ri = radius - 0.068
    ring = [
        (ri, -0.020), (radius, -0.020), (radius, -0.0085), (radius - 0.008, -0.0065), (radius - 0.008, 0.0005),
        (radius, 0.0025), (radius, 0.0140), (ri, 0.0140),
    ]
    V, faces, _ = G.revolve(ring, 72, axis="y")
    parts.append(G.shade(V, faces, _m("brake_disc"), 35))
    bell = [(ri, 0.0140), (ri - 0.004, 0.0165), (ri - 0.010, 0.0300), (0.092, 0.0460), (0.070, 0.0495), (0.060, 0.0495)]
    V, faces, _ = G.revolve(bell, 48, axis="y")
    parts.append(G.shade(V, faces, _m("alu"), 35))
    # cross-drilled holes: dark recessed dots on both faces
    hole = [(0.0, 0.0), (0.0038, 0.0)]
    for face_y, flip in ((0.01415, False), (-0.02015, True)):
        for g in range(12):
            for j, (r, da) in enumerate(((ri + 0.014, 0.0), (ri + 0.032, 7.0), (ri + 0.050, 14.0))):
                a = math.radians(g * 30.0 + da)
                c = np.array([r * math.cos(a), face_y, r * math.sin(a)])
                ang = 2.0 * math.pi * np.arange(8) / 8.0
                pts = c[None, :] + 0.0040 * np.stack([np.cos(ang), np.zeros(8), np.sin(ang)], 1)
                # +y facing polygon: CCW seen from +y is z -> x
                order = list(range(7, -1, -1)) if not flip else list(range(8))
                parts.append(K.Mesh(pts, np.tile(np.array([0.0, -1.0 if flip else 1.0, 0.0]), (8, 1)), [tuple(order)], None, [_m("underbody")]))
    return K.concat(parts)


def caliper(angle_deg: float, radius: float = 0.200) -> K.Mesh:
    """Six-pot caliper wrapped over the disc edge, centred at `angle_deg` (0 = forward, 90 = up)."""
    parts = []
    mat = _m("caliper")
    ro = radius + 0.022
    prof = [
        (radius - 0.046, -0.052), (ro - 0.012, -0.052), (ro, -0.040), (ro + 0.002, 0.038), (ro - 0.008, 0.052),
        (ro - 0.026, 0.058), (radius - 0.034, 0.058), (radius - 0.046, 0.050),
    ]
    a0, a1 = angle_deg - 31.0, angle_deg + 31.0
    segs = 14
    V, faces, _ = G.revolve(prof, segs, axis="y", closed_profile=True, arc=(a0, a1))
    n = len(prof)
    faces.append(tuple(range(n - 1, -1, -1)))                  # end caps
    faces.append(tuple(range(segs * n, segs * n + n)))
    parts.append(G.shade(V, faces, mat, 32))
    # piston bosses and a bridge bar on the outboard face
    for da in (-19.0, 0.0, 19.0):
        a = math.radians(angle_deg + da)
        c = np.array([(radius - 0.014) * math.cos(a), 0.058, (radius - 0.014) * math.sin(a)])
        boss = [(0.0, 0.0065), (0.0150, 0.0065), (0.0175, 0.0040), (0.0175, 0.0)][::-1]
        Vb, fb, _ = G.revolve(boss, 20, axis="y")
        parts.append(G.shade(Vb + c, fb, mat, 40))
    return K.concat(parts)


DISC_R = 0.190                # 380 mm
BRAKE_Y = -0.030              # the brake sits 30 mm inboard so the spokes clear the caliper


def wheel_mesh() -> K.Mesh:
    return K.concat([tyre(), rim(), G.translate(disc(DISC_R), (0.0, BRAKE_Y, 0.0))])


def brake_mesh(wid: str) -> K.Mesh:
    front = wid[0] == "F"
    m = G.translate(caliper(168.0 if front else 14.0, DISC_R), (0.0, BRAKE_Y, 0.0))
    if wid[1] == "R":
        m = G.mirror_y(m)
    return m
