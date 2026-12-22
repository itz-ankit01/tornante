"""Parts of the Strada hypercar (an original design; no real brand's shapes, badges or text).

Blender frame: +X forward, +Y left, +Z up, ground at z = 0, origin mid-wheelbase on the centreline.

Design signatures (deliberately our own):
  * twin swept LED blades wrapping the nose of each floating front fender pod;
  * a long horizontal blade intake carved into each side pod;
  * a swan-neck rear wing on twin carbon pylons with plain end plates;
  * a five-strake diffuser with a centre rain light;
  * an arched tail-light bar that traces the top of the rear face.
"""
from __future__ import annotations

import math

from mathutils import Vector

import carlib as L
from materials import idx

# ---------------------------------------------------------------------------------------
# Package dimensions (metres)
# ---------------------------------------------------------------------------------------
WHEELBASE = 2.75
TRACK = 1.70
WHEEL_R = 0.36
AXLE_F = WHEELBASE / 2
AXLE_R = -WHEELBASE / 2
HALF_TRACK = TRACK / 2
TYRE_W_F = 0.255
TYRE_W_R = 0.300
EYE = (-0.30, 0.0, 0.90)

PAINT, CARBON, TRIM, GOLD = idx("paint"), idx("carbon"), idx("trim_black"), idx("wheel_gold")
LIGHT_F, LIGHT_R, GLASS, INTERIOR = idx("light_front"), idx("light_rear"), idx("glass"), idx("interior")
TYRE, DISC, CALIPER, MIRROR, SCREEN = idx("tyre"), idx("brake_disc"), idx("caliper"), idx("mirror"), idx("screen")

# ---------------------------------------------------------------------------------------
# Main body: nose, cabin tub, side pods, rear haunches and tail (one loft)
# Control points per station (u = half-width, v = height), bottom centre -> top centre:
#   P0 floor centre, P1 floor edge, P2 carbon/paint split, P3 widest, P4 shoulder / haunch
#   crest, P5 inner deck, P6 top centre.
# ---------------------------------------------------------------------------------------
BODY_KEYS: list[tuple[float, list[tuple[float, float]]]] = [
    (2.37, [(0, 0.262), (0.07, 0.262), (0.135, 0.282), (0.165, 0.318), (0.140, 0.360), (0.075, 0.380), (0, 0.390)]),
    (2.22, [(0, 0.200), (0.13, 0.200), (0.235, 0.232), (0.272, 0.305), (0.238, 0.405), (0.125, 0.445), (0, 0.462)]),
    (1.95, [(0, 0.165), (0.18, 0.165), (0.300, 0.210), (0.338, 0.325), (0.298, 0.470), (0.160, 0.522), (0, 0.542)]),
    (1.65, [(0, 0.150), (0.22, 0.150), (0.345, 0.205), (0.382, 0.350), (0.345, 0.530), (0.185, 0.584), (0, 0.604)]),
    (1.35, [(0, 0.138), (0.26, 0.138), (0.395, 0.202), (0.430, 0.378), (0.392, 0.572), (0.212, 0.626), (0, 0.642)]),
    (1.10, [(0, 0.124), (0.31, 0.124), (0.455, 0.200), (0.492, 0.402), (0.452, 0.612), (0.245, 0.658), (0, 0.670)]),
    (0.85, [(0, 0.112), (0.39, 0.112), (0.545, 0.200), (0.588, 0.420), (0.548, 0.648), (0.296, 0.690), (0, 0.700)]),
    (0.55, [(0, 0.110), (0.50, 0.110), (0.680, 0.210), (0.730, 0.440), (0.670, 0.678), (0.360, 0.708), (0, 0.714)]),
    (0.20, [(0, 0.110), (0.62, 0.110), (0.835, 0.220), (0.895, 0.470), (0.810, 0.712), (0.420, 0.724), (0, 0.730)]),
    (-0.25, [(0, 0.110), (0.72, 0.110), (0.935, 0.230), (0.985, 0.500), (0.900, 0.752), (0.450, 0.744), (0, 0.750)]),
    (-0.80, [(0, 0.114), (0.76, 0.114), (0.962, 0.240), (1.000, 0.540), (0.925, 0.808), (0.460, 0.764), (0, 0.770)]),
    (-1.375, [(0, 0.120), (0.78, 0.120), (0.965, 0.250), (1.002, 0.560), (0.915, 0.846), (0.460, 0.774), (0, 0.780)]),
    (-1.85, [(0, 0.150), (0.76, 0.150), (0.955, 0.270), (0.992, 0.560), (0.900, 0.822), (0.450, 0.764), (0, 0.770)]),
    (-2.15, [(0, 0.220), (0.72, 0.220), (0.925, 0.310), (0.965, 0.550), (0.870, 0.772), (0.440, 0.744), (0, 0.750)]),
    (-2.30, [(0, 0.280), (0.66, 0.280), (0.875, 0.350), (0.915, 0.540), (0.830, 0.732), (0.420, 0.720), (0, 0.725)]),
]
BODY_COUNTS = [3, 3, 3, 4, 4, 3]          # samples per profile segment (P0-P1, ..., P5-P6)
BODY_SPLIT = sum(BODY_COUNTS[:2])         # half-profile index of P2 (carbon below)


def _body_tracks():
    xs = [k[0] for k in BODY_KEYS]
    tracks = []
    for p in range(7):
        tu = L.Pchip(xs, [k[1][p][0] for k in BODY_KEYS])
        tv = L.Pchip(xs, [k[1][p][1] for k in BODY_KEYS])
        tracks.append((tu, tv))
    return tracks


def body_surface_z(x: float, u: float) -> float:
    """Approximate top-surface height of the main body at (x, |y| = u)."""
    tr = _body_tracks()
    ctrl = [(tu(x), tv(x)) for tu, tv in tr]
    half = L.symmetric_half_profile(ctrl, BODY_COUNTS)
    top = [p for p in half[BODY_SPLIT:]]
    best = None
    for a, b in zip(top, top[1:]):
        lo, hi = sorted((a[0], b[0]))
        if lo - 1e-9 <= u <= hi + 1e-9 and abs(b[0] - a[0]) > 1e-9:
            t = (u - a[0]) / (b[0] - a[0])
            z = a[1] + (b[1] - a[1]) * t
            best = z if best is None else max(best, z)
    return best if best is not None else top[-1][1]


def build_body_shell() -> L.MeshData:
    tr = _body_tracks()
    xs = L.cosine_stations(BODY_KEYS[0][0], BODY_KEYS[-1][0], 52)
    rings = []
    half_len = sum(BODY_COUNTS) + 1
    for x in xs:
        ctrl = [(tu(x), tv(x)) for tu, tv in tr]
        rings.append(L.mirror_ring(x, L.symmetric_half_profile(ctrl, BODY_COUNTS)))

    def mat(i: int, j: int) -> int:
        h = min(L.half_index(j, half_len), L.half_index(j + 1, half_len))
        return CARBON if h < BODY_SPLIT else PAINT

    # Tail: arched light bar tracing the top of the rear face, dark panel inside it.
    def tail_mat(k: int, j: int) -> int:
        h = min(L.half_index(j, half_len), L.half_index(j + 1, half_len))
        if h < BODY_SPLIT:
            return CARBON
        if k == 1 and h >= BODY_SPLIT + 3:
            return LIGHT_R
        if k >= 4:
            return TRIM
        return PAINT

    nose = L.dome(0.05, steps=4)
    tail = [(0.97, 0.010), (0.92, 0.018), (0.86, 0.022), (0.62, 0.024), (0.32, 0.024)]
    return L.loft(rings, mat, cap_start=nose, cap_end=tail,
                  cap_mat_start=lambda k, j: mat(0, j), cap_mat_end=tail_mat)


# ---------------------------------------------------------------------------------------
# Canopy teardrop: glass bubble at the front, painted spine flowing to the tail
# ---------------------------------------------------------------------------------------
CANOPY_KEYS = [  # x, base height zc, half-width at base, top height
    (1.30, 0.622, 0.10, 0.650),
    (1.18, 0.630, 0.245, 0.700),
    (1.00, 0.652, 0.385, 0.792),
    (0.70, 0.682, 0.505, 0.930),
    (0.35, 0.702, 0.565, 1.030),
    (0.00, 0.714, 0.580, 1.072),
    (-0.35, 0.728, 0.556, 1.058),
    (-0.62, 0.740, 0.500, 1.012),
    (-1.00, 0.756, 0.385, 0.940),
    (-1.45, 0.766, 0.255, 0.868),
    (-1.85, 0.764, 0.140, 0.806),
    (-2.06, 0.760, 0.070, 0.778),
]
CANOPY_SPLIT_X = -0.62
CANOPY_RING = 40


def canopy_tracks():
    xs = [k[0] for k in CANOPY_KEYS]
    return (L.Pchip(xs, [k[1] for k in CANOPY_KEYS]), L.Pchip(xs, [k[2] for k in CANOPY_KEYS]),
            L.Pchip(xs, [k[3] for k in CANOPY_KEYS]))


def build_canopy() -> L.MeshData:
    zc, hw, top = canopy_tracks()
    xs = L.cosine_stations(CANOPY_KEYS[0][0], CANOPY_KEYS[-1][0], 40)
    xs = sorted(set([round(x, 5) for x in xs] + [CANOPY_SPLIT_X]), reverse=True)
    rings = [L.superellipse_ring(x, 0.0, zc(x), hw(x), top(x) - zc(x), 0.20, 2.25, 2.0, CANOPY_RING) for x in xs]
    split_i = xs.index(CANOPY_SPLIT_X)

    def mat(i: int, j: int) -> int:
        return GLASS if i < split_i else PAINT

    return L.loft(rings, mat, cap_start=L.dome(0.035, 3), cap_end=L.dome(0.05, 4),
                  cap_mat_start=lambda k, j: GLASS, cap_mat_end=lambda k, j: PAINT)


def build_cockpit_cutter() -> L.MeshData:
    zc, hw, _ = canopy_tracks()
    xs = [1.03 - i * (1.03 + 0.60) / 24 for i in range(25)]
    rings = []
    for x in xs:
        a = max(0.06, 0.86 * hw(x) - 0.012)
        rings.append(L.superellipse_ring(x, 0.0, 0.73, a, 0.55, 0.53, 4.0, 5.0, 32))
    return L.loft(rings, lambda i, j: INTERIOR, cap_start=L.flat_cap(0.01), cap_end=L.flat_cap(0.01))


# ---------------------------------------------------------------------------------------
# Floating front fender pods (built for the left side, mirrored for the right)
# ---------------------------------------------------------------------------------------
POD_KEYS = [  # x, bottom, widest-point height, top, half-width, lateral centre
    (2.26, 0.270, 0.335, 0.410, 0.060, 0.835),
    (2.18, 0.225, 0.350, 0.520, 0.120, 0.842),
    (2.02, 0.198, 0.385, 0.630, 0.158, 0.848),
    (1.80, 0.190, 0.425, 0.735, 0.170, 0.850),
    (1.55, 0.196, 0.452, 0.798, 0.172, 0.850),
    (1.30, 0.206, 0.466, 0.810, 0.170, 0.850),
    (1.08, 0.246, 0.480, 0.786, 0.162, 0.848),
    (0.92, 0.320, 0.505, 0.738, 0.140, 0.842),
    (0.80, 0.410, 0.535, 0.672, 0.095, 0.834),
]
POD_RING = 40


def build_pod_left() -> L.MeshData:
    xs_k = [k[0] for k in POD_KEYS]
    tb, tc, tt, tw, ty = (L.Pchip(xs_k, [k[i] for k in POD_KEYS]) for i in range(1, 6))
    xs = L.cosine_stations(POD_KEYS[0][0], POD_KEYS[-1][0], 24)
    rings = []
    for x in xs:
        b, c, t, w, y = tb(x), tc(x), tt(x), tw(x), ty(x)
        rings.append(L.superellipse_ring(x, y, c, w, t - c, c - b, 2.6, 2.4, POD_RING))

    # ring index: 0 bottom, 10 outer (+Y), 20 top, 30 inner. Dark lens band behind the light pipes.
    def mat(i: int, j: int) -> int:
        xm = 0.5 * (xs[i] + xs[i + 1])
        if xm > 2.0 and (7 <= j <= 15 or 25 <= j <= 33):
            return TRIM
        return PAINT

    return L.loft(rings, mat, cap_start=L.dome(0.03, 3), cap_end=L.dome(0.03, 3),
                  cap_mat_start=lambda k, j: TRIM if (k <= 1 and (7 <= j <= 15 or 25 <= j <= 33)) else PAINT,
                  cap_mat_end=lambda k, j: PAINT)


def pod_tracks():
    xs_k = [k[0] for k in POD_KEYS]
    return tuple(L.Pchip(xs_k, [k[i] for k in POD_KEYS]) for i in range(1, 6))


def pod_waterline(z0: float, x_from: float, offset: float = 0.002) -> list[Vector]:
    """Horizontal contour of the left pod at height z0, from x_from on the outer side, around the
    nose, back to x_from on the inner side (pushed `offset` outward)."""
    tb, tc, tt, tw, ty = pod_tracks()
    n_up, n_dn = 2.6, 2.4
    outer, inner = [], []
    x_tip = POD_KEYS[0][0]
    steps = 40
    for k in range(steps + 1):
        x = x_from + (x_tip - x_from) * (k / steps) ** 0.8
        b, c, t, w, y = tb(x), tc(x), tt(x), tw(x), ty(x)
        if z0 >= c:
            s = min(1.0, (z0 - c) / max(t - c, 1e-6))
            sin_t = s ** (n_up / 2)
            ex = 2.0 / n_up
        else:
            s = min(1.0, (c - z0) / max(c - b, 1e-6))
            sin_t = s ** (n_dn / 2)
            ex = 2.0 / n_dn
        cos_t = math.sqrt(max(0.0, 1 - sin_t * sin_t))
        half = w * cos_t ** ex + offset
        if half < 0.004:
            break
        outer.append(Vector((x, y + half, z0)))
        inner.append(Vector((x, y - half, z0)))
    # close around the nose through the tip
    tip = outer[-1].lerp(inner[-1], 0.5)
    tip.x += 0.5 * (outer[-1] - inner[-1]).length * 0.55 + 0.004
    return outer + [tip] + list(reversed(inner))


def wheel_arch_cutter(x: float, zc: float, radius: float, y0: float, y1: float, mat: int = TRIM) -> L.MeshData:
    prof = [(0.0, y0), (radius, y0), (radius, y1), (0.0, y1)]
    md = L.revolve(prof, 64, lambda s, k: mat, closed_profile=False)
    md.verts = [(vx + x, vy, vz + zc) for (vx, vy, vz) in md.verts]
    return md


def side_intake_cutter(side: int) -> L.MeshData:
    """Horizontal blade intake carved into the side pod ahead of the rear wheel."""
    keys = [  # x, inner u, z low, z high
        (0.36, 0.985, 0.405, 0.445),
        (0.10, 0.930, 0.370, 0.470),
        (-0.30, 0.860, 0.330, 0.500),
        (-0.62, 0.810, 0.310, 0.520),
        (-0.74, 0.800, 0.325, 0.505),
    ]
    rings = []
    for x, ui, zl, zh in keys:
        uo = 1.35
        rings.append(L.superellipse_ring(x, side * (ui + uo) / 2, (zl + zh) / 2, (uo - ui) / 2,
                                         (zh - zl) / 2, (zh - zl) / 2, 5.0, 5.0, 24))
    return L.loft(rings, lambda i, j: TRIM, cap_start=L.flat_cap(0.02), cap_end=L.flat_cap(0.02))


# ---------------------------------------------------------------------------------------
# Aero: splitter, fender bridges, side blades, diffuser, swan-neck wing
# ---------------------------------------------------------------------------------------
def build_splitter() -> L.MeshData:
    """Full-width carbon splitter with a gold leading edge."""
    us = [-0.93 + 1.86 * i / 30 for i in range(31)]
    rings = []
    for u in us:
        xf = 2.345 - 0.15 * (u / 0.93) ** 2
        xr = 2.02
        cx, a = (xf + xr) / 2, (xf - xr) / 2
        ring = []
        n = 20
        for k in range(n):
            th = 2 * math.pi * k / n
            c, s = math.cos(th), math.sin(th)
            ex = 2.0 / 6.0
            ring.append((cx + a * math.copysign(abs(c) ** ex, c), u, 0.100 + 0.010 * math.copysign(abs(s) ** ex, s)))
        rings.append(ring)

    def mat(i: int, j: int) -> int:
        return GOLD if j in (19, 0) else CARBON

    md = L.loft(rings, mat, cap_start=L.dome(0.02, 2), cap_end=L.dome(0.02, 2))
    return md


def build_bridge(side: int) -> L.MeshData:
    """Carbon aerofoil strut tying a floating fender pod to the nose."""
    ys = [side * (0.36 + 0.40 * i / 6) for i in range(7)]
    rings = []
    for y in ys:
        ring = []
        n = 16
        for k in range(n):
            th = 2 * math.pi * k / n
            ring.append((1.93 + 0.13 * math.cos(th), y, 0.365 + 0.020 * math.sin(th) * (1.0 if math.sin(th) > 0 else 0.7)))
        rings.append(ring)
    return L.loft(rings, lambda i, j: CARBON, cap_start=L.dome(0.01, 1), cap_end=L.dome(0.01, 1))


def build_side_blade(side: int) -> L.MeshData:
    xs = L.cosine_stations(0.98, -0.98, 16)
    rings = [L.superellipse_ring(x, side * 0.915, 0.128, 0.062, 0.015, 0.013, 4.0, 4.0, 20) for x in xs]
    def mat(i: int, j: int) -> int:
        return GOLD if j == (4 if side > 0 else 5) else CARBON

    return L.loft(rings, mat, cap_start=L.dome(0.03, 2), cap_end=L.dome(0.03, 2))


def _ramp(x: float) -> float:
    """Diffuser roof height."""
    t = min(1.0, max(0.0, (-1.50 - x) / 0.80))
    return 0.108 + 0.21 * (t ** 1.5)


def _strake_floor(x: float) -> float:
    t = min(1.0, max(0.0, (-1.56 - x) / 0.74))
    return 0.100 + 0.12 * (t ** 1.2)


def build_diffuser() -> L.MeshData:
    md = L.MeshData()
    x_end = -2.30
    path = [(-1.48 + (x_end + 1.48) * i / 14, 0.0) for i in range(15)]
    pts = [(x, _ramp(x)) for x, _ in path]
    th = 0.012
    ring_xz = [(x, z + th) for x, z in pts] + [(x, z) for x, z in reversed(pts)]
    us = [-0.80 + 1.60 * i / 8 for i in range(9)]
    rings = [[(x, u, z) for (x, z) in ring_xz] for u in us]
    md.extend(L.loft(rings, lambda i, j: CARBON, cap_start=L.flat_cap(0.002), cap_end=L.flat_cap(0.002)))
    for u in (-0.80, -0.48, -0.16, 0.16, 0.48, 0.80):
        t = 0.014 if abs(u) > 0.7 else 0.010
        x0, x1 = -1.56, x_end
        k = 12
        bottom = [(x0 + (x1 - x0) * i / k, _strake_floor(x0 + (x1 - x0) * i / k)) for i in range(k + 1)]
        top = [(x1 + (x0 - x1) * i / k, _ramp(x1 + (x0 - x1) * i / k) + 0.004) for i in range(k + 1)]
        poly = bottom + top
        rings = [[(x, u + dy, z) for (x, z) in poly] for dy in (-t / 2, t / 2)]
        md.extend(L.loft(rings, lambda i, j: CARBON, cap_start=[(0.999, 0.0005)], cap_end=[(0.999, 0.0005)]))
    # centre rain light, F1 style
    L.box(md, (x_end - 0.004, 0.0, 0.205), (0.006, 0.05, 0.012), LIGHT_R)
    return md


def build_exhausts() -> L.MeshData:
    """Two short oval tailpipes in the dark rear panel (outer metal, sooty inside)."""
    md = L.MeshData()
    segs = 24
    for side in (-1, 1):
        cy, cz = side * 0.13, 0.455
        rings = []
        for x, r in ((-2.26, 0.044), (-2.345, 0.044), (-2.35, 0.040), (-2.345, 0.034), (-2.27, 0.034)):
            rings.append([(x, cy + r * 1.25 * math.cos(2 * math.pi * k / segs), cz + r * math.sin(2 * math.pi * k / segs))
                          for k in range(segs)])
        md.extend(L.loft(rings, lambda i, j: DISC if i < 2 else TRIM))
    return md


def _naca(t: float, thick: float) -> float:
    return 5 * thick * (0.2969 * math.sqrt(t) - 0.1260 * t - 0.3516 * t * t + 0.2843 * t ** 3 - 0.1036 * t ** 4)


def wing_section(x_le: float, z_le: float, chord: float, thick: float, camber: float, aoa_deg: float, n: int = 14):
    """Closed aerofoil ring in the XZ plane (leading edge forward = +X), inverted camber for downforce."""
    pts = []
    ts = [0.5 - 0.5 * math.cos(math.pi * k / n) for k in range(n + 1)]
    upper = [(t, camber * (-4 * t * (1 - t)) + _naca(t, thick)) for t in ts]
    lower = [(t, camber * (-4 * t * (1 - t)) - _naca(t, thick)) for t in reversed(ts[1:-1])]
    a = math.radians(aoa_deg)
    for t, zz in upper + lower:
        lx, lz = -t * chord, zz * chord
        rx = lx * math.cos(a) - lz * math.sin(a)
        rz = lx * math.sin(a) + lz * math.cos(a)
        pts.append((x_le + rx, z_le - rz))
    return pts


def build_wing() -> L.MeshData:
    md = L.MeshData()
    us = [-0.875 + 1.75 * i / 16 for i in range(17)]
    rings = []
    for u in us:
        sweep = 0.018 * (u / 0.875) ** 2
        sec = wing_section(-1.985 - sweep, 0.925 + 0.006 * (u / 0.86) ** 2, 0.34, 0.09, 0.03, -8.0)
        rings.append([(x, u, z) for (x, z) in sec])
    n = len(rings[0])
    te = n // 2 - 1  # faces around the trailing edge carry the gold gurney line
    md.extend(L.loft(rings, lambda i, j: GOLD if j in (te - 1, te, te + 1) else CARBON,
                     cap_start=[(0.98, 0.002)], cap_end=[(0.98, 0.002)]))
    # body-coloured fins growing out of the rear haunches carry the wing tips
    for side in (-1, 1):
        prof = [(-1.74, 0.70), (-2.34, 0.70), (-2.345, 0.86), (-2.29, 0.975), (-2.05, 0.982), (-1.93, 0.90)]
        rings = []
        for d, thick in ((-1.0, 0.016), (0.0, 0.020), (1.0, 0.016)):
            rings.append([(x, side * (0.872 + d * thick / 2), z) for (x, z) in prof])
        md.extend(L.loft(rings, lambda i, j: PAINT, cap_start=[(0.97, 0.002), (0.6, 0.004)], cap_end=[(0.97, 0.002), (0.6, 0.004)]))
    return md


# ---------------------------------------------------------------------------------------
# Mirrors on slim stalks from the shoulders
# ---------------------------------------------------------------------------------------
def build_mirror(side: int) -> L.MeshData:
    md = L.MeshData()
    cx, cy, cz = 0.38, side * 0.668, 0.810
    xs = L.cosine_stations(cx + 0.085, cx - 0.075, 10)
    rings = []
    for x in xs:
        t = (cx + 0.085 - x) / 0.16
        s = math.sin(math.pi * min(1.0, t * 0.62 + 0.06)) ** 0.7
        rings.append(L.superellipse_ring(x, cy, cz, 0.058 * s, 0.040 * s, 0.034 * s, 2.4, 2.2, 20))
    md.extend(L.loft(rings, lambda i, j: PAINT, cap_start=L.dome(0.02, 2),
                     cap_end=[(0.92, 0.004), (0.85, 0.004), (0.5, 0.004)],
                     cap_mat_start=lambda k, j: PAINT, cap_mat_end=lambda k, j: PAINT if k == 0 else MIRROR))
    # stalk
    base = Vector((0.43, side * 0.60, 0.700))
    tip = Vector((0.38, side * 0.650, 0.795))
    rings = []
    for i in range(5):
        t = i / 4
        p = base.lerp(tip, t)
        ring = []
        for k in range(10):
            th = 2 * math.pi * k / 10
            ring.append((p.x + 0.030 * math.cos(th), p.y + 0.008 * math.sin(th), p.z))
        rings.append(ring)
    md.extend(L.loft(rings, lambda i, j: CARBON, cap_start=[(0.9, 0.0)], cap_end=[(0.9, 0.0)]))
    return md


# ---------------------------------------------------------------------------------------
# Wheels (canonical wheel has its outer face toward +Y; right wheels are mirrored copies)
# ---------------------------------------------------------------------------------------
BEAD_R = 0.270


def tyre_profile(width: float, R: float = WHEEL_R) -> list[tuple[float, float]]:
    h = width / 2
    side = [
        (BEAD_R - 0.002, -h + 0.016),
        (BEAD_R + 0.010, -h + 0.004),
        (BEAD_R + 0.034, -h - 0.004),
        (R - 0.030, -h - 0.002),
        (R - 0.012, -h + 0.008),
        (R - 0.003, -h + 0.022),
    ]
    tread = []
    grooves = [-0.22, 0.0, 0.22]
    n = 12
    for k in range(n + 1):
        w = -h + 0.034 + (2 * h - 0.068) * k / n
        depth = 0.0
        for g in grooves:
            if abs(w / (2 * h) - g) < 0.03:
                depth = 0.006
        tread.append((R - depth, w))
    other = [(r, -w) for (r, w) in reversed(side)]
    return side + tread + other


def rim_lip_profile(width: float) -> list[tuple[float, float]]:
    h = width / 2
    return [
        (BEAD_R - 0.010, -h + 0.020), (BEAD_R + 0.004, -h + 0.006), (BEAD_R + 0.006, -h + 0.001),
        (0.250, -h + 0.004), (0.247, -h + 0.03),
        (0.247, h - 0.034), (0.250, h - 0.012), (0.260, h - 0.002), (0.276, h + 0.002),
        (0.283, h - 0.004), (0.279, h - 0.012), (BEAD_R, h - 0.016),
    ]


def build_wheel_open(width: float) -> L.MeshData:
    """Tyre, rim lip/barrel, hub, centre-lock nut and brake bell (open revolved surfaces).

    Profiles are ordered so face normals point outward by construction (no recalculation).
    """
    md = L.MeshData()
    md.extend(L.revolve(tyre_profile(width), 72, lambda s, k: TYRE))
    md.extend(L.revolve(rim_lip_profile(width), 72, lambda s, k: GOLD))
    face_w = width / 2 - 0.004
    hub = [(0.060, face_w - 0.086), (0.080, face_w - 0.080), (0.092, face_w - 0.062), (0.088, face_w - 0.048),
           (0.050, face_w - 0.040), (0.0005, face_w - 0.040)]
    md.extend(L.revolve(hub, 48, lambda s, k: GOLD))
    nut = [(0.054, face_w - 0.041), (0.050, face_w - 0.036), (0.050, face_w - 0.024), (0.046, face_w - 0.018),
           (0.026, face_w - 0.016), (0.026, face_w - 0.008), (0.020, face_w - 0.004), (0.0005, face_w - 0.004)]
    md.extend(L.revolve(nut, 12, lambda s, k: DISC if k >= 4 else GOLD))
    w0 = -0.010
    bell = [(0.128, w0 + 0.010), (0.112, w0 + 0.014), (0.100, face_w - 0.080), (0.060, face_w - 0.087)]
    md.extend(L.revolve(bell, 48, lambda s, k: DISC))
    return md


def build_spokes(width: float, pairs: int = 5) -> L.MeshData:
    """Five twin (V) spokes, concave from the lip to the recessed hub. Closed lofts."""
    md = L.MeshData()
    face_w = width / 2 - 0.004
    for p in range(pairs):
        base = 2 * math.pi * p / pairs
        for sgn in (-1, 1):
            a_hub = base + sgn * 0.075
            a_rim = base + sgn * 0.175
            rings = []
            steps = 6
            for i in range(steps + 1):
                t = i / steps
                r = 0.080 + (0.256 - 0.080) * t
                a = a_hub + (a_rim - a_hub) * (t ** 0.85)
                w_c = face_w - 0.054 + 0.044 * (t ** 0.7) - 0.010 * math.sin(math.pi * t)
                half_t = 0.0135 - 0.004 * t
                half_d = 0.017 - 0.006 * t
                rad = Vector((math.cos(a), 0.0, math.sin(a)))
                tan = Vector((-math.sin(a), 0.0, math.cos(a)))
                axl = Vector((0.0, 1.0, 0.0))
                c = rad * r + axl * w_c
                ring = []
                for k in range(8):
                    th = 2 * math.pi * k / 8 + math.pi / 8
                    cc, ss = math.cos(th), math.sin(th)
                    ex = 2.0 / 3.2
                    q = c + tan * (half_t * math.copysign(abs(cc) ** ex, cc)) + axl * (half_d * math.copysign(abs(ss) ** ex, ss))
                    ring.append(tuple(q))
                rings.append(ring)
            md.extend(L.loft(rings, lambda i, j: GOLD, cap_start=[(0.9, 0.0)], cap_end=[(0.9, 0.0)]))
    return md


def build_disc() -> L.MeshData:
    w0 = -0.010
    disc = [(0.128, w0 - 0.017), (0.206, w0 - 0.017), (0.208, w0 - 0.012), (0.208, w0 + 0.012), (0.206, w0 + 0.017),
            (0.128, w0 + 0.017), (0.126, w0 + 0.010), (0.126, w0 - 0.010)]
    return L.revolve(disc, 72, lambda s, k: DISC, closed_profile=True)


def build_caliper(front: bool) -> L.MeshData:
    w0 = -0.010
    prof = [(0.150, w0 - 0.040), (0.236, w0 - 0.040), (0.242, w0 - 0.030), (0.242, w0 + 0.030),
            (0.236, w0 + 0.040), (0.150, w0 + 0.040), (0.146, w0 + 0.030), (0.146, w0 - 0.030)]
    centre = math.radians(150 if front else 30)
    arc = math.radians(58)
    return L.revolve(prof, 10, lambda s, k: CALIPER, closed_profile=True, angle0=centre - arc / 2, arc=arc,
                     cap_ends=True)


# ---------------------------------------------------------------------------------------
# Cockpit: reclined carbon seat, dash, yoke-style wheel with a screen
# ---------------------------------------------------------------------------------------
STEER_CENTER = Vector((0.07, 0.0, 0.640))
STEER_AXIS = Vector((-0.900, 0.0, 0.436)).normalized()  # toward the driver


def build_seat() -> L.MeshData:
    md = L.MeshData()
    path = [(0.30, 0.255), (0.12, 0.225), (-0.08, 0.205), (-0.22, 0.245), (-0.32, 0.42), (-0.42, 0.62), (-0.48, 0.80),
            (-0.50, 0.93)]
    rings_shell, rings_pad = [], []
    for i, (x, z) in enumerate(path):
        if i == 0:
            dx, dz = path[1][0] - x, path[1][1] - z
        elif i == len(path) - 1:
            dx, dz = x - path[i - 1][0], z - path[i - 1][1]
        else:
            dx, dz = path[i + 1][0] - path[i - 1][0], path[i + 1][1] - path[i - 1][1]
        ln = math.hypot(dx, dz)
        tx, tz = dx / ln, dz / ln
        nx, nz = tz, -tx  # normal pointing away from the occupant side
        if nz > 0 or (nx < 0 and i > 3):
            nx, nz = -nx, -nz
        # occupant side is (-nx, -nz)
        bol = 0.15 if i < 3 else 0.12
        shell_half = [(0.0, -0.02), (0.15, -0.02), (0.235, 0.03), (0.255, bol)]
        pad_half = [(0.0, 0.015), (0.10, 0.012), (0.17, 0.035)]
        ring = []
        for (a, b) in shell_half:
            ring.append((x - nx * b, a, z - nz * b))
        for (a, b) in reversed(shell_half[1:]):
            ring.append((x - nx * b, -a, z - nz * b))
        # make it a closed thin ring (outer side offset)
        outer = [(px + nx * 0.014, py * 1.04, pz + nz * 0.014) for (px, py, pz) in ring]
        rings_shell.append(ring + list(reversed(outer)))
        pr = []
        for (a, b) in pad_half:
            pr.append((x - nx * b, a, z - nz * b))
        for (a, b) in reversed(pad_half[1:]):
            pr.append((x - nx * b, -a, z - nz * b))
        back = [(px + nx * 0.03, py * 0.98, pz + nz * 0.03) for (px, py, pz) in pr]
        rings_pad.append(pr + list(reversed(back)))
    # rotate ring order so the closed rings line up
    md.extend(L.loft(rings_shell, lambda i, j: CARBON, cap_start=[(0.95, 0.0)], cap_end=[(0.95, 0.0)]))
    md.extend(L.loft(rings_pad[1:-1], lambda i, j: INTERIOR, cap_start=L.dome(0.01, 1), cap_end=L.dome(0.01, 1)))
    return md


def build_dash() -> L.MeshData:
    """Slim, curved dash wing under the windscreen with a small centre display, plus the column."""
    us = [-0.46 + 0.92 * i / 16 for i in range(17)]
    rings = []
    for u in us:
        t = abs(u) / 0.46
        drop = 0.03 * t * t  # the wing curves down toward the sills
        prof = [(0.64, 0.625 - drop), (0.80, 0.640 - drop), (0.99, 0.630 - drop), (0.99, 0.55 - drop),
                (0.80, 0.555 - drop), (0.68, 0.575 - drop), (0.62, 0.600 - drop)]
        rings.append([(x, u, z) for (x, z) in prof])

    def mat(i: int, j: int) -> int:
        return CARBON if j in (3, 4) else INTERIOR

    md = L.loft(rings, mat, cap_start=[(0.97, 0.004)], cap_end=[(0.97, 0.004)])
    # centre display binnacle facing the driver
    c = Vector((0.66, 0.0, 0.655))
    n = Vector((-0.80, 0.0, 0.60)).normalized()
    a = Vector((0.0, 1.0, 0.0))
    b = a.cross(n).normalized()
    quad = [c + a * da + b * db for (da, db) in ((0.075, 0.032), (-0.075, 0.032), (-0.075, -0.032), (0.075, -0.032))]
    back = [q - n * 0.02 for q in quad]
    rings_s = [[tuple(q) for q in back], [tuple(q) for q in quad]]
    md.extend(L.loft(rings_s, lambda i, j: CARBON, cap_start=[(0.98, 0.0)], cap_end=[(0.97, 0.001)],
                     cap_mat_end=lambda k, j: SCREEN))
    # steering column
    s0 = Vector((0.62, 0.0, 0.53))
    s1 = STEER_CENTER + STEER_AXIS * -0.02
    side = STEER_AXIS.cross(Vector((0, 1, 0))).normalized()
    rings = []
    for i in range(4):
        p0 = s0.lerp(s1, i / 3)
        ring = []
        for k in range(12):
            th = 2 * math.pi * k / 12
            d = Vector((0.0, math.cos(th), 0.0)) * 0.028 + side * (math.sin(th) * 0.028)
            ring.append(tuple(p0 + d))
        rings.append(ring)
    md.extend(L.loft(rings, lambda i, j: CARBON, cap_start=[(0.5, 0.0)], cap_end=[(0.5, 0.0)]))
    return md


def build_steering_screen() -> L.MeshData:
    """The yoke's display: a crisp quad facing the driver (kept out of subdivision)."""
    md = L.MeshData()
    n = STEER_AXIS
    a_ax = Vector((0.0, 1.0, 0.0))
    b_ax = a_ax.cross(n).normalized()
    pts = []
    for (a, b) in ((-0.058, 0.030), (0.058, 0.030), (0.058, -0.035), (-0.058, -0.035)):
        q = a_ax * a + b_ax * b + n * 0.0105
        pts.append(md.add_vert((q.x, q.y, q.z)))
    md.add_face(tuple(pts), SCREEN)
    return md


def build_steering_wheel() -> L.MeshData:
    """Yoke built in its own frame then placed at STEER_CENTER (object origin set by the caller)."""
    md = L.MeshData()
    n = STEER_AXIS
    a_ax = Vector((0.0, 1.0, 0.0))
    b_ax = a_ax.cross(n).normalized()

    def P(a: float, b: float, c: float = 0.0) -> tuple[float, float, float]:
        q = a_ax * a + b_ax * b + n * c
        return (q.x, q.y, q.z)

    # grips: tubes along a rounded "D" path on each side
    for side in (-1, 1):
        path = [(side * 0.105, -0.072), (side * 0.140, -0.062), (side * 0.158, -0.02), (side * 0.160, 0.03),
                (side * 0.150, 0.075), (side * 0.125, 0.092)]
        rings = []
        for i, (a, b) in enumerate(path):
            if i == 0:
                da, db = path[1][0] - a, path[1][1] - b
            elif i == len(path) - 1:
                da, db = a - path[i - 1][0], b - path[i - 1][1]
            else:
                da, db = path[i + 1][0] - path[i - 1][0], path[i + 1][1] - path[i - 1][1]
            ln = math.hypot(da, db)
            pa, pb = -db / ln, da / ln
            ring = []
            for k in range(12):
                th = 2 * math.pi * k / 12
                r1 = 0.019 * math.cos(th)
                r2 = 0.016 * math.sin(th)
                ring.append(P(a + pa * r1, b + pb * r1, r2))
            rings.append(ring)
        md.extend(L.loft(rings, lambda i, j: INTERIOR, cap_start=L.dome(0.012, 2), cap_end=L.dome(0.012, 2)))
    # centre plate (carbon) with a screen facing the driver
    plate = []
    for k in range(24):
        th = 2 * math.pi * k / 24
        c, s = math.cos(th), math.sin(th)
        ex = 2.0 / 5.0
        plate.append((0.122 * math.copysign(abs(c) ** ex, c), -0.010 + 0.060 * math.copysign(abs(s) ** ex, s)))
    rings = [[P(a, b, c) for (a, b) in plate] for c in (-0.022, 0.006)]
    md.extend(L.loft(rings, lambda i, j: CARBON, cap_start=[(0.96, 0.003), (0.6, 0.003)],
                     cap_end=[(0.96, 0.003), (0.6, 0.003)], cap_mat_end=lambda k, j: CARBON))
    # gold shift paddles behind the grips
    for side in (-1, 1):
        rings = []
        for c in (-0.034, -0.028):
            ring = [P(side * 0.105 + dx, 0.005 + dy, c) for (dx, dy) in ((-0.03, -0.03), (0.03, -0.03), (0.034, 0.03), (-0.026, 0.035))]
            rings.append(ring)
        md.extend(L.loft(rings, lambda i, j: GOLD, cap_start=[(0.9, 0.0)], cap_end=[(0.9, 0.0)]))
    return md
