"""Cabin seen through the glass and from the driver's eye: tub, dash with a wide curved display,
flat-bottom wheel with paddles, sport seats, console, door cards. Left-hand drive (+Y = left)."""
from __future__ import annotations

import math

import numpy as np

from . import form as F
from . import geo as G
from . import materials as M
from . import meshkit as K
from .nmath import tab, unit

SEAT_Y = 0.37
EYE = (-0.42, SEAT_Y, 1.15)
STEER_HUB = (0.105, SEAT_Y, 0.885)
STEER_AXIS = unit(np.array([-0.9, 0.0, 0.436]))        # hub -> driver (matches the game's column axis)


def _m(name):
    return M.idx(name)


def _quad(pts, mat, flip=False):
    pts = np.asarray(pts, dtype=np.float64)
    f = (3, 2, 1, 0) if flip else (0, 1, 2, 3)
    return G.shade(pts, [f], mat, 80)


def _grid(fn, us, vs, mat, flip=False):
    """Surface patch from fn(u, v) -> (x, y, z)."""
    V = np.array([fn(u, v) for u in us for v in vs], dtype=np.float64)
    nv = len(vs)
    faces = []
    for i in range(len(us) - 1):
        for j in range(nv - 1):
            q = (i * nv + j, (i + 1) * nv + j, (i + 1) * nv + j + 1, i * nv + j + 1)
            faces.append(tuple(reversed(q)) if flip else q)
    return G.shade(V, faces, mat, 60)


# ----------------------------------------------------------------------------- tub
def tub() -> K.Mesh:
    mat = _m("interior")
    parts = []
    fz = 0.205
    parts.append(_quad([(0.50, -0.74, fz), (0.50, 0.74, fz), (-1.74, 0.78, fz), (-1.74, -0.78, fz)], mat))
    parts.append(_quad([(0.50, 0.74, fz), (0.50, -0.74, fz), (0.44, -0.60, 0.88), (0.44, 0.60, 0.88)], mat))        # firewall
    parts.append(_quad([(-1.74, -0.76, fz), (-1.74, 0.76, fz), (-1.62, 0.72, 0.985), (-1.62, -0.72, 0.985)], mat))  # rear bulkhead
    parts.append(_quad([(-1.62, -0.72, 0.985), (-1.62, 0.72, 0.985), (-2.08, 0.62, 1.035), (-2.08, -0.62, 1.035)], mat))  # parcel shelf

    # door cards: follow the inside of the body side, with an armrest ledge
    def card(u, v):
        x = 0.40 - 2.14 * u
        xc = np.array([min(x, 0.30)])
        belt = float(F.FORM.belt_z(xc)[0]) - 0.012
        y_in = float(F.Y_GB(xc)[0]) - 0.070 + 0.035 * (1.0 - v)
        if 0.50 < v < 0.62:
            y_in -= 0.045                                  # armrest ledge
        return (x, y_in, fz + (belt - fz) * v)

    us = np.linspace(0.0, 1.0, 25)
    vs = np.array([0.0, 0.2, 0.40, 0.499, 0.501, 0.619, 0.621, 0.80, 0.93, 1.0])
    left = _grid(card, us, vs, mat, flip=True)
    parts.append(G.both_sides(left))
    # centre tunnel / console body
    rings = []
    for x, w, zt in ((0.46, 0.16, 0.60), (0.34, 0.17, 0.60), (0.20, 0.19, 0.555), (-0.10, 0.20, 0.520), (-0.42, 0.20, 0.535),
                     (-0.55, 0.20, 0.585), (-0.98, 0.20, 0.585), (-1.10, 0.19, 0.50), (-1.74, 0.17, 0.48)):
        sec = G.rounded_rect(w, zt - fz + 0.02, 0.022, 3)
        rings.append(np.stack([np.full(len(sec), x), -sec[:, 0], fz - 0.02 + (zt - fz + 0.02) / 2 + sec[:, 1]], 1))
    V, faces = G.loft(rings, True, True)
    parts.append(G.shade(V, faces, mat, 45))
    return K.concat(parts)


# ----------------------------------------------------------------------------- dashboard
def dash() -> K.Mesh:
    parts = []
    mat = _m("interior")
    # cross-section in (x, z), closed, clockwise seen from +y so that a loft toward -y faces outward
    prof = np.array([
        (0.640, 0.930), (0.600, 0.972), (0.420, 0.990), (0.250, 0.990), (0.205, 0.975), (0.185, 0.945), (0.185, 0.900),
        (0.205, 0.800), (0.235, 0.700), (0.300, 0.630), (0.420, 0.600), (0.640, 0.600),
    ])
    rings = []
    x_ref0, x_ref1 = 0.185, 0.640
    for y in np.linspace(0.79, -0.79, 27):
        t = abs(y) / 0.79
        # the dash lives under the windscreen: its front edge follows the glass base (swept back at
        # the corners) and its rear face wraps gently toward the doors
        x_front = 0.455 - 0.36 * y * y
        x_back = x_ref0 - 0.060 * t ** 2.4
        xs = x_back + (prof[:, 0] - x_ref0) / (x_ref1 - x_ref0) * (x_front - x_back)
        zs = prof[:, 1] - 0.020 * t ** 2 - 0.050 * np.clip((prof[:, 0] - 0.30) / 0.34, 0.0, 1.0)
        rings.append(np.stack([xs, np.full(len(prof), y), zs], 1))
    V, faces = G.loft(rings, True, True)
    parts.append(G.shade(V, faces, mat, 40))
    # wide curved display: one housing from the driver's cluster to the centre stack
    ys = np.linspace(0.640, -0.085, 21)
    xc = 0.175 + 0.085 * ((ys - SEAT_Y) / 0.46) ** 2
    zc = np.full_like(ys, 0.992)
    path = np.stack([xc, ys, zc], 1)
    V, faces = G.sweep(path, G.rounded_rect(0.014, 0.104, 0.006, 3))
    parts.append(G.shade(V, faces, _m("trim_black"), 40))
    # the glass face (driver side of the housing)
    tang = np.gradient(path, axis=0)
    nrm = unit(np.cross(tang, np.array([0.0, 0.0, 1.0])))
    nrm = np.where(nrm[:, :1] > 0, -nrm, nrm)              # facing the driver (-x)
    face = []
    for dz in (-0.043, 0.043):
        face.append(path + nrm * 0.0076 + np.array([0.0, 0.0, dz]))
    Vf = np.concatenate([face[0][1:-1], face[1][1:-1]], 0)
    n = len(ys) - 2
    ff = [(i, i + 1, n + i + 1, n + i) for i in range(n - 1)]
    scr = G.shade(Vf, ff, _m("screen"), 80)
    # make sure it faces -x
    if scr.N[:, 0].mean() > 0:
        scr = K.Mesh(scr.V, -scr.N, [tuple(reversed(f)) for f in scr.faces], None, scr.fmat)
    parts.append(scr)
    # stand, vents and steering column
    V, faces = G.box((0.205, 0.20, 0.945), (0.04, 0.16, 0.03))
    parts.append(G.shade(V, faces, _m("trim_black"), 30))
    for y0 in (-0.62, -0.30, 0.02):
        V, faces = G.box((0.176 - 0.06 * (abs(y0) / 0.79) ** 2.4, y0, 0.865), (0.012, 0.15, 0.042))
        parts.append(G.shade(V, faces, _m("trim_black"), 30))
        V, faces = G.box((0.172 - 0.06 * (abs(y0) / 0.79) ** 2.4, y0, 0.865), (0.012, 0.135, 0.006))
        parts.append(G.shade(V, faces, _m("lamp_dark"), 30))
    h = np.array(STEER_HUB)
    path = np.stack([h + STEER_AXIS * (-0.02), h - STEER_AXIS * 0.22])
    V, faces = G.tube(path, 0.030, 14, up=(0.0, 1.0, 0.0))
    parts.append(G.shade(V, faces, mat, 50))
    # interior mirror
    V, faces = G.box((-0.130, 0.0, 1.262), (0.035, 0.215, 0.062))
    parts.append(G.shade(V, faces, _m("plastic_black"), 30))
    V, faces = G.box((-0.085, 0.0, 1.292), (0.07, 0.022, 0.022))
    parts.append(G.shade(V, faces, _m("plastic_black"), 30))
    return K.concat(parts)


# ----------------------------------------------------------------------------- steering wheel
def steering_wheel() -> K.Mesh:
    """Built in a local frame (rim in the XY plane, +X = top of the wheel, +Z toward the driver),
    then turned so +Z lies on the column axis. Origin = hub centre (the node's pivot)."""
    parts = []
    grip = _m("interior")
    Rm, r_flat = 0.184, 0.148
    segs = 56
    rings = []
    for k in range(segs):
        a = 2.0 * math.pi * k / segs
        # flat bottom: the lower sector follows a chord (bottom = -X)
        ca = math.cos(a - math.pi)
        r = Rm if ca <= 0.0 else min(Rm, r_flat / max(ca, 1e-6))
        c = np.array([r * math.cos(a), r * math.sin(a), 0.0])
        radial = np.array([math.cos(a), math.sin(a), 0.0])
        tang = np.array([-math.sin(a), math.cos(a), 0.0])
        sec = G.superellipse(0.0150, 0.0175, 2.3, 12)
        # ring CCW seen from +tang: u x v = tang with u = radial, v = z?  radial x z = -tang -> use (z, radial)
        rings.append(G.place(sec, c, np.array([0.0, 0.0, 1.0]), radial))
    rings.append(rings[0])
    V, faces = G.loft(rings, False, False)
    parts.append(G.shade(V, faces, grip, 60))
    # hub pad
    pad = [(0.0, 0.030), (0.040, 0.030), (0.056, 0.022), (0.060, 0.008), (0.060, -0.020), (0.0, -0.020)][::-1]
    V, faces, _ = G.revolve(pad, 28, axis="z")
    parts.append(G.shade(V, faces, grip, 45))
    # spokes: left, right, bottom
    for ang, length, w in ((90.0, 0.172, 0.034), (-90.0, 0.172, 0.034), (180.0, 0.140, 0.026)):
        a = math.radians(ang)
        d = np.array([math.cos(a), math.sin(a), 0.0])
        path = np.stack([d * 0.045 + np.array([0.0, 0.0, 0.004]), d * (length * 0.6) + np.array([0.0, 0.0, 0.002]), d * length])
        V, faces = G.sweep(path, G.rounded_rect(w, 0.012, 0.004, 2), up=(0.0, 0.0, 1.0))
        parts.append(G.shade(V, faces, _m("trim_black"), 40))
        if abs(ang) == 90.0:
            V, faces = G.sweep(path[:2] * 1.0 + np.array([0.0, 0.0, 0.0075]), G.rounded_rect(w * 0.55, 0.003, 0.001, 1), up=(0.0, 0.0, 1.0))
            parts.append(G.shade(V, faces, _m("lamp_dark"), 40))
    # shift paddles behind the horizontal spokes
    for sgn in (1.0, -1.0):
        V, faces = G.box((0.030, sgn * 0.122, -0.030), (0.085, 0.034, 0.005))
        parts.append(G.shade(V, faces, _m("lamp_dark"), 30))
    # top-centre marker
    V, faces = G.box((Rm, 0.0, 0.0), (0.040, 0.012, 0.034))
    parts.append(G.shade(V, faces, _m("reflector_red"), 30))
    m = K.concat(parts)
    a = math.atan2(STEER_AXIS[0], STEER_AXIS[2])        # rot_y maps +Z to (sin a, 0, cos a)
    return G.transform(m, G.mat4(G.rot_y(a)))


# ----------------------------------------------------------------------------- seats
def _seat(scale: float = 1.0) -> K.Mesh:
    """Sport seat in a local frame: origin at the hip point on the floor line, +X forward."""
    parts = []
    lea = _m("leather")
    npts = 28
    # backrest + integrated headrest along a reclined spine
    p0 = np.array([-0.060, 0.0, 0.150])
    p1 = np.array([-0.335, 0.0, 1.030])
    spine = unit(p1 - p0)
    fwd = unit(np.cross(np.array([0.0, 1.0, 0.0]), spine))       # seat-back normal (toward +x)
    side = np.array([0.0, 1.0, 0.0])
    table = [(0.00, 0.225, 0.052, 0.50), (0.12, 0.245, 0.058, 0.90), (0.36, 0.262, 0.060, 1.00), (0.58, 0.268, 0.058, 0.90),
             (0.70, 0.235, 0.054, 0.55), (0.775, 0.150, 0.046, 0.10), (0.84, 0.150, 0.052, 0.15), (0.93, 0.142, 0.050, 0.10),
             (0.985, 0.110, 0.036, 0.0), (1.0, 0.055, 0.016, 0.0)]
    rings = []
    L = float(np.linalg.norm(p1 - p0))
    for t, a, b, bol in table:
        sec = G.superellipse(b, a, 3.0, npts)                  # x = thickness (toward fwd), y = width
        front = sec[:, 0] > 0
        sec[front, 0] -= 0.034 * bol * (1.0 - np.abs(sec[front, 1] / a) ** 2.5)   # hollow between the bolsters
        c = p0 + spine * (t * L)
        rings.append(G.place(sec, c, fwd, side))               # fwd x side = spine (loft direction)
    V, faces = G.loft(rings, True, True)
    parts.append(G.shade(V, faces, lea, 50))
    # cushion, lofted front -> rear (travel -x): ring CCW seen from -x
    rings = []
    for x, a, zt, bol in ((0.470, 0.215, 0.150, 0.2), (0.440, 0.245, 0.178, 0.6), (0.300, 0.255, 0.176, 1.0), (0.120, 0.255, 0.160, 1.0),
                          (-0.020, 0.250, 0.150, 0.8), (-0.090, 0.235, 0.150, 0.3)):
        b = 0.060
        sec = G.superellipse(a, b, 3.2, npts)
        top = sec[:, 1] > 0
        sec[top, 1] -= 0.030 * bol * (1.0 - np.abs(sec[top, 0] / a) ** 2.5)
        rings.append(np.stack([np.full(npts, x), -sec[:, 0], zt - b + sec[:, 1]], 1))
    V, faces = G.loft(rings, True, True)
    parts.append(G.shade(V, faces, lea, 50))
    # plinth
    V, faces = G.box((0.19, 0.0, 0.045), (0.50, 0.40, 0.09))
    parts.append(G.shade(V, faces, _m("interior"), 30))
    m = K.concat(parts)
    if scale != 1.0:
        m = G.transform(m, G.mat4(np.eye(3) * scale))
    return m


def seats() -> K.Mesh:
    parts = []
    front = _seat(1.0)
    for y in (SEAT_Y, -SEAT_Y):
        parts.append(G.translate(front, (-0.435, y, 0.205)))
    rear = _seat(0.86)
    for y in (0.335, -0.335):
        parts.append(G.translate(rear, (-1.320, y, 0.215)))
    return K.concat(parts)


def console_details() -> K.Mesh:
    parts = []
    # selector, rotary controller, cup-holder surround, armrest pad
    sel = [(0.0, 0.050), (0.018, 0.048), (0.026, 0.034), (0.022, 0.010), (0.016, 0.0)][::-1]
    V, faces, _ = G.revolve(sel, 20, axis="z")
    parts.append(G.translate(G.shade(V, faces, _m("trim_black"), 50), (-0.070, 0.035, 0.522)))
    dial = [(0.0, 0.014), (0.024, 0.014), (0.027, 0.010), (0.027, 0.0)][::-1]
    V, faces, _ = G.revolve(dial, 24, axis="z")
    parts.append(G.translate(G.shade(V, faces, _m("alu"), 40), (-0.205, -0.030, 0.523)))
    V, faces = G.box((-0.76, 0.0, 0.598), (0.40, 0.185, 0.030))
    parts.append(G.shade(V, faces, _m("leather"), 30))
    V, faces = G.box((-0.10, 0.0, 0.524), (0.36, 0.165, 0.004))
    parts.append(G.shade(V, faces, _m("carbon"), 30))
    return K.concat(parts)


def cockpit() -> K.Mesh:
    return K.concat([tub(), dash(), seats(), console_details()])
