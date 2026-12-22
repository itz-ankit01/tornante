"""Everything that is not body skin: inner shell, wheel-house liners, lamp internals, intake
inserts, splitter and sill blades, diffuser, exhaust tips, mirrors, aerial, sensors, wipers."""
from __future__ import annotations

import math

import numpy as np

from . import form as F
from . import geo as G
from . import materials as M
from . import meshkit as K
from . import panels as P
from . import sheet as S
from .body import coarse
from .nmath import sstep, unit

FM = F.FORM
Z3 = np.array([0.0, 0.0, 1.0])
X3 = np.array([1.0, 0.0, 0.0])


# ----------------------------------------------------------------------------- surface queries
def _hit(O, D, tmax, sign=1.0, n=48):
    O = np.atleast_2d(np.asarray(O, dtype=np.float64))
    D = np.broadcast_to(np.asarray(D, dtype=np.float64), O.shape)
    t = S.first_hit(FM.f, O, D, tmax, n=n, sign=sign)
    P_ = O + np.nan_to_num(t)[:, None] * D
    return P_, FM.normal(P_)


def from_front(y, z):
    y = np.atleast_1d(np.asarray(y, dtype=np.float64))
    z = np.broadcast_to(np.asarray(z, dtype=np.float64), y.shape)
    return _hit(np.stack([np.full_like(y, 2.7), y, z], 1), (-1.0, 0.0, 0.0), 1.6)


def from_rear(y, z):
    y = np.atleast_1d(np.asarray(y, dtype=np.float64))
    z = np.broadcast_to(np.asarray(z, dtype=np.float64), y.shape)
    return _hit(np.stack([np.full_like(y, -2.9), y, z], 1), (1.0, 0.0, 0.0), 1.6)


def from_side(x, z, sgn=1.0):
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    z = np.broadcast_to(np.asarray(z, dtype=np.float64), x.shape)
    return _hit(np.stack([x, np.full_like(x, 1.3 * sgn), z], 1), (0.0, -sgn, 0.0), 1.2)


def from_above(x, y):
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    y = np.broadcast_to(np.asarray(y, dtype=np.float64), x.shape)
    return _hit(np.stack([x, y, np.full_like(x, 1.75)], 1), (0.0, 0.0, -1.0), 1.7, n=64)


def from_below(x, y):
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    y = np.broadcast_to(np.asarray(y, dtype=np.float64), x.shape)
    return _hit(np.stack([x, y, np.full_like(x, -0.03)], 1), (0.0, 0.0, 1.0), 0.9, n=64)


def from_pivot(piv, phi, z, rear=False):
    """Surface point seen from a plan pivot along wrap angle phi (see panels.phi_f / phi_r)."""
    phi = np.atleast_1d(np.asarray(phi, dtype=np.float64))
    z = np.broadcast_to(np.asarray(z, dtype=np.float64), phi.shape)
    sx = -1.0 if rear else 1.0
    O = np.stack([np.full_like(phi, piv[0]), np.full_like(phi, piv[1]), z], 1)
    D = np.stack([sx * np.cos(phi), np.sin(phi), np.zeros_like(phi)], 1)
    t = S.first_hit(FM.f, O, D, 1.4, n=60, sign=-1.0)
    P_ = O + np.nan_to_num(t)[:, None] * D
    return P_, FM.normal(P_)


def _m(name: str) -> int:
    return M.idx(name)


def _new_faces(base: K.Mesh, flanged: K.Mesh) -> K.Mesh:
    """Only the flange faces that K.flange added to `base`."""
    n = len(base.faces)
    return K.compact(K.Mesh(flanged.V, flanged.N, flanged.faces[n:], flanged.cls, flanged.fmat[n:]))


# ----------------------------------------------------------------------------- inner shell
def underskin(wrap, top) -> K.Mesh:
    """Matt-black inner shell 12 mm under the skin: what you see through shut lines, and (from the
    inside) the headliner and pillar trims. Open under glass, lamps, intakes, pockets and wheel arches."""
    terms = [
        (-1, lambda c: -(P.windscreen(c) + 0.020)),
        (-1, lambda c: -(P.backlight(c) + 0.020)),
        (-1, lambda c: -(P.side_glass(c) + 0.012)),
        (-1, lambda c: P.arches(c) + 0.012),
        (-1, lambda c: -(P.front_ducts(c) - 0.012)),
        (-1, lambda c: -(P.lamp_front(c) - 0.004)),
        (-1, lambda c: -(P.lamp_rear(c) - 0.004)),
        (-1, lambda c: -(P.exhaust_holes(c) - 0.010)),
        (-1, lambda c: -(P.rear_outlet(c) - 0.008)),
        (-1, lambda c: -(P.gill(c) - 0.004)),
        (-1, lambda c: -(P.plate_pocket(c) - 0.004)),
        (-1, lambda c: -P.handle(c, 0.008)),
    ]
    pieces = []
    for sh in (coarse(wrap, 2), coarse(top, 2)):
        pieces.append(K.clip(sh, terms, mat=_m("underbody"), refine=1))
    m = K.offset(K.symmetric(K.weld(K.concat(pieces))), 0.012, flip=False)
    # the shell is coarse: drop any facet that cuts a concave corner and would show through the skin
    keep_f, keep_m = [], []
    cent = np.array([m.V[list(f)].mean(0) for f in m.faces])
    worst = FM.f(cent)
    for k in range(4):
        mids = np.array([0.5 * (m.V[f[k % len(f)]] + m.V[f[(k + 1) % len(f)]]) for f in m.faces])
        worst = np.maximum(worst, FM.f(mids))
    for f, mt, w in zip(m.faces, m.fmat, worst):
        if w < -0.0045:
            keep_f.append(f)
            keep_m.append(mt)
    return K.compact(K.Mesh(m.V, m.N, keep_f, m.cls, keep_m))


def underfloor(wrap) -> K.Mesh:
    """Flat undertray between the two underside edges of the wrap sheet."""
    L = wrap.P[:, 0, :]
    n = len(L)
    R = L * np.array([1.0, -1.0, 1.0])
    V = np.concatenate([L, R], 0)
    faces = [(i, n + i, n + i + 1, i + 1) for i in range(n - 1)]
    N = np.tile(np.array([0.0, 0.0, -1.0]), (len(V), 1))
    return K.Mesh(V, N, faces, None, [_m("underbody")] * len(faces))


def arch_liners() -> K.Mesh:
    """Wheel-house tubs: matt black, starting just behind each arch lip."""
    out = []
    mat = _m("underbody")
    for xw, yw in ((F.XF, F.YWF), (F.XR, F.YWR)):
        r = F.R_ARCH + 0.012
        y_in = yw - 0.21
        ang = np.radians(np.linspace(-16.0, 196.0, 54))
        ex = xw + r * np.cos(ang)
        ez = F.ZW + r * np.sin(ang)
        w = F.wrap_w(ex, np.full_like(ex, 0.9))
        yo = FM.side(ex, np.maximum(ez, 0.22), F.Z2(w), F.Z3(w)) - 0.034
        yo = np.clip(yo, yw + 0.02, 0.908)
        n = len(ang)
        V = np.concatenate([np.stack([ex, np.full_like(ex, y_in), ez], 1), np.stack([ex, yo, ez], 1)], 0)
        faces = [(i, i + 1, n + i + 1, n + i) for i in range(n - 1)]          # facing the wheel
        tub = G.shade(V, faces, mat, 60)
        Vw = np.concatenate([np.array([[xw, y_in, F.ZW]]), V[:n]], 0)
        fw = [(0, k + 2, k + 1) for k in range(n - 1)]
        wall = G.shade(Vw, fw, mat, 60)
        out.append(G.both_sides(K.concat([tub, wall])))
    return K.concat(out)


# ----------------------------------------------------------------------------- lamps
def _rr_module(c, axis, w, h, depth, mat_bezel, mat_glass, mat_bowl) -> K.Mesh:
    """Rectangular projector module: satin bezel, clear lens slab over a dark bowl."""
    u, v, n = G.frame_from_normal(axis)
    parts = []
    rr = lambda ww, hh, r: G.rounded_rect(ww, hh, r, 3)
    # bezel: outer shell and front ring
    rings = [G.place(rr(w + 0.010, h + 0.010, 0.007), c - n * depth, u, v),
             G.place(rr(w + 0.010, h + 0.010, 0.007), c + n * 0.002, u, v),
             G.place(rr(w + 0.006, h + 0.006, 0.006), c + n * 0.004, u, v),
             G.place(rr(w, h, 0.005), c + n * 0.004, u, v),
             G.place(rr(w, h, 0.005), c - n * 0.004, u, v)]
    V, faces = G.loft(rings, False, False)
    parts.append(G.shade(V, faces, mat_bezel, 40))
    # lens: a slightly domed clear slab
    rings = [G.place(rr(w, h, 0.005), c - n * 0.004, u, v),
             G.place(rr(w, h, 0.005), c - n * 0.001, u, v),
             G.place(rr(w - 0.008, h - 0.006, 0.004), c + n * 0.0015, u, v)]
    V, faces = G.loft(rings, False, True)
    parts.append(G.shade(V, faces, mat_glass, 50))
    # dark bowl behind the lens with a small bright emitter window
    rings = [G.place(rr(w, h, 0.005), c - n * 0.005, u, v),
             G.place(rr(w * 0.55, h * 0.55, 0.003), c - n * (depth - 0.004), u, v)]
    V, faces = G.loft(rings, True, False)
    parts.append(G.shade(V, [tuple(reversed(f)) for f in faces], mat_bowl, 40))
    return K.concat(parts)


def headlamps(skin: K.Mesh) -> K.Mesh:
    """Satin-black housing behind the clear lens, a light guide along the upper edge that hooks down
    at the inner end, and two rectangular projector modules (unlit in daylight)."""
    parts = []
    dark = _m("lamp_dark")
    depth = 0.062
    walls = K.flange(skin, {k: dict(r=0.0, depth=depth, mat=dark) for k in (P.LAMP, P.LAMP_TOP, P.LAMP_LOW)})
    parts.append(_new_faces(skin, walls))
    floor = K.offset(skin, depth, flip=False)
    floor.fmat = [dark] * len(floor.faces)
    parts.append(floor)
    # light guide: 12 mm strip following the upper edge (and the inner end), 10 mm behind the lens
    guide = K.ribbon(skin, [P.LAMP_TOP], [-0.0050, -0.0090, -0.0130, -0.0170], _m("light_front"))
    parts.append(K.offset(guide, 0.010, flip=False))
    carrier = K.ribbon(skin, [P.LAMP_TOP], [-0.0015, -0.0210], _m("trim_black"))
    parts.append(K.offset(carrier, 0.0125, flip=False))
    # a stepped satin shelf under the modules
    shelf = K.ribbon(skin, [P.LAMP_LOW], [-0.0020, -0.0140], _m("lamp_dark"))
    parts.append(K.offset(shelf, 0.024, flip=False))
    # projector modules (built for the left lamp, mirrored)
    mods = []
    for phi_deg, w in ((17.5, 0.066), (31.0, 0.058)):
        ph = math.radians(phi_deg)
        zc = float(P.lamp_front_mid(np.array([ph]))[0]) - 0.012
        Pt, Nn = from_pivot(P.PIV_F, [ph], zc)
        p, n = Pt[0], Nn[0]
        axis = unit(0.50 * n + 0.50 * X3)
        mods.append(_rr_module(p - n * 0.036, axis, w, 0.026, 0.024, _m("lamp_chrome"), _m("lamp_glass"), _m("lamp_dark")))
    return K.concat(parts + [G.both_sides(K.concat(mods))])


def _tail_guide_path():
    """Wrap angle and height along the tail light guide: a long blade under the lamp's upper edge
    that hooks down at the outer end (our own signature)."""
    ph = np.linspace(0.035, 0.905, 64)
    z = P._TAIL_HI(ph) - 0.024
    # the hook: a quarter turn down to just above the lower edge
    r = 0.030
    a = np.linspace(0.0, math.pi / 2, 9)[1:]
    ph_h = ph[-1] + (r * np.sin(a)) / P.R_WRAP * 0.9
    z_h = z[-1] - r * (1.0 - np.cos(a))
    z_end = float(P._TAIL_LO(ph_h[-1])) + 0.020
    ph_t = np.full(4, ph_h[-1])
    z_t = np.linspace(z_h[-1], min(z_end, z_h[-1] - 0.004), 5)[1:]
    return np.r_[ph, ph_h, ph_t], np.r_[z, z_h, z_t]


def tail_lamps(skins) -> K.Mesh:
    """Each lamp: dark satin housing 30 mm deep under the red lens, one continuous light guide,
    a ribbed reflector band along the lower edge."""
    parts = []
    dark = _m("lamp_dark")
    depth = 0.030
    for skin in skins:
        walls = K.flange(skin, {k: dict(r=0.0, depth=depth, mat=dark) for k in (P.LAMP, P.SEAL, P.LAMP_TOP, P.LAMP_LOW)})
        parts.append(_new_faces(skin, walls))
        floor = K.offset(skin, depth, flip=False)
        floor.fmat = [dark] * len(floor.faces)
        parts.append(floor)
        refl = K.ribbon(skin, [P.LAMP_LOW], [-0.0040, -0.0110, -0.0180], _m("reflector_red"))
        parts.append(K.offset(refl, 0.016, flip=False))
    ph, z = _tail_guide_path()
    Pt, Nn = from_pivot(P.PIV_R, ph, z, rear=True)
    V, faces = G.sweep(Pt - Nn * 0.0125, G.rounded_rect(0.014, 0.007, 0.0025, 2), normals=Nn)
    guide = G.solid(V, faces, _m("light_rear"), 50)
    V, faces = G.sweep(Pt - Nn * 0.0180, G.rounded_rect(0.022, 0.004, 0.0015, 1), normals=Nn)
    back = G.solid(V, faces, _m("trim_black"), 50)
    return K.concat(parts + [G.both_sides(K.concat([guide, back]))])


def third_brake_light() -> K.Mesh:
    """High-mount stop lamp inside the top of the backlight, in a shroud that only opens rearward.
    Its material (light_stop) is unlit: the game lights it under braking."""
    ys = np.linspace(-0.20, 0.20, 17)
    Pt, Nn = from_above(np.full_like(ys, -1.565), ys)
    tang = unit(np.cross(np.array([0.0, 1.0, 0.0]), Nn))          # up the glass, toward the roof
    back = -tang                                                    # down the glass = rearward
    path = Pt - Nn * 0.016
    V, faces = G.sweep(path + back * 0.002, G.rounded_rect(0.006, 0.008, 0.002, 2), normals=Nn)
    lamp = G.solid(V, faces, _m("light_stop"), 40)
    # shroud: a wider black body ahead of and around the lamp (hides it from the front and the sides)
    V, faces = G.sweep(path + tang * 0.012 - Nn * 0.004, G.rounded_rect(0.030, 0.022, 0.004, 2), normals=Nn)
    shroud = G.solid(V, faces, _m("plastic_black"), 40)
    return K.concat([lamp, shroud])


# ----------------------------------------------------------------------------- intakes
class _Q:
    """Minimal stand-in for form.Ctx so that a panels region can be evaluated in front view."""

    def __init__(self, ya, z, x=2.2, z2=0.555):
        self.ya = np.asarray(ya, dtype=np.float64)
        self.z = np.asarray(z, dtype=np.float64)
        self.x = np.full_like(self.ya, x)
        self.z2 = np.full_like(self.ya, z2)


def honeycomb(region, y_max, z0, z1, cell=0.019, bar=0.0026, depth=0.015, setback=0.030) -> K.Mesh:
    """Hexagonal mesh behind an intake: bars along the cell edges, following the nose surface."""
    R = cell / math.sqrt(3.0)
    A, B = [], []
    nk = int((z1 - z0) / (1.5 * R)) + 3
    nj = int(2 * y_max / cell) + 4
    ang = np.radians(30.0 + 60.0 * np.arange(4))
    hx = R * np.cos(ang)
    hz = R * np.sin(ang)
    for k in range(-1, nk):
        zc = z0 + 1.5 * R * k
        for j in range(-nj // 2, nj // 2 + 1):
            yc = (j + 0.5 * (k % 2)) * cell
            for e in range(3):
                A.append((yc + hx[e], zc + hz[e]))
                B.append((yc + hx[e + 1], zc + hz[e + 1]))
    A = np.array(A)
    B = np.array(B)
    mid = 0.5 * (A + B)
    keep = region(_Q(np.abs(mid[:, 0]), mid[:, 1])) < 0.006
    A, B = A[keep], B[keep]
    t = unit(B - A)
    nrm = np.stack([-t[:, 1], t[:, 0]], 1)
    h = bar / 2.0

    def surf(p2):
        x = FM.front(np.abs(p2[:, 0]), p2[:, 1], np.full(len(p2), 0.555)) - setback
        return np.stack([x, p2[:, 0], p2[:, 1]], 1)

    a1, b1, b2, a2 = surf(A + nrm * h), surf(B + nrm * h), surf(B - nrm * h), surf(A - nrm * h)
    back = np.array([depth, 0.0, 0.0])
    pinch = 0.35
    a1b, b1b = surf(A + nrm * h * pinch) - back, surf(B + nrm * h * pinch) - back
    a2b, b2b = surf(A - nrm * h * pinch) - back, surf(B - nrm * h * pinch) - back
    m = len(A)
    V = np.concatenate([a1, b1, b2, a2, a1b, b1b, b2b, a2b], 0)
    idx = np.arange(m)
    i_a1, i_b1, i_b2, i_a2, i_a1b, i_b1b, i_b2b, i_a2b = (idx + k * m for k in range(8))
    faces = []
    for i in range(m):
        faces.append((int(i_a2[i]), int(i_b2[i]), int(i_b1[i]), int(i_a1[i])))            # front, facing +x
        faces.append((int(i_a1[i]), int(i_b1[i]), int(i_b1b[i]), int(i_a1b[i])))          # +n wall
        faces.append((int(i_a2[i]), int(i_a2b[i]), int(i_b2b[i]), int(i_b2[i])))          # -n wall
    return G.shade(V, faces, _m("trim_black"), 30)


def _backing(ys, zs, setback, mat, mirror_both=False) -> K.Mesh:
    """Dark panel behind an opening, following the surface seen from the front."""
    Y, Zg = np.meshgrid(ys, zs, indexing="ij")
    Pt, _ = from_front(Y.reshape(-1), Zg.reshape(-1))
    V = Pt - np.array([setback, 0.0, 0.0])
    nz = len(zs)
    faces = [(i * nz + j, (i + 1) * nz + j, (i + 1) * nz + j + 1, i * nz + j + 1) for i in range(len(ys) - 1) for j in range(nz - 1)]
    m = G.facing(V, faces, (1.0, 0.0, 0.0), mat, 80)
    return G.both_sides(m) if mirror_both else m


def _blade(ys, z, setback, w, t, mat) -> K.Mesh:
    """Horizontal blade across an intake at height z (w deep, t thick), following the nose."""
    ys = np.asarray(ys, dtype=np.float64)
    Pt, _ = from_front(ys, np.full_like(ys, z))
    path = Pt - np.array([setback + w / 2.0, 0.0, 0.0])
    V, faces = G.sweep(path, G.rounded_rect(w, t, min(0.0018, t * 0.45), 2))
    return G.solid(V, faces, mat, 40)


def intake_inserts() -> K.Mesh:
    parts = []
    gl = _m("trim_black")
    # upper intake: three slim blades and a dark backing
    for z in (0.608, 0.628, 0.648):
        hw = P.UP_Y0 + (P.UP_Y1 - P.UP_Y0) * (z - P.UP_Z0) / (P.UP_Z1 - P.UP_Z0) + 0.012
        parts.append(_blade(np.linspace(-hw, hw, 33), z, 0.016, 0.016, 0.004, gl))
    parts.append(_backing(np.linspace(-0.40, 0.40, 21), np.linspace(P.UP_Z0 - 0.02, P.UP_Z1 + 0.02, 5), 0.046, _m("grille")))
    # centre intake of the lower mask: honeycomb
    parts.append(honeycomb(P.intake_centre, P.MASK_Y + 0.02, P.MASK_Z0 - 0.01, P.MASK_Z1 + 0.01))
    parts.append(_backing(np.linspace(-0.44, 0.44, 23), np.linspace(P.MASK_Z0 - 0.03, P.MASK_Z1 + 0.03, 7), 0.075, _m("grille")))
    # outer brake-duct intakes: one blade each, dark duct behind
    ys = np.linspace(0.475, 0.835, 19)
    for sgn in (1.0, -1.0):
        parts.append(_blade(sgn * ys, 0.385, 0.014, 0.022, 0.005, gl))
    parts.append(_backing(np.linspace(0.455, 0.850, 13), np.linspace(0.20, 0.54, 7), 0.060, _m("grille"), mirror_both=True))
    return K.concat(parts)


def gill_louvres() -> K.Mesh:
    """Three gloss-black blades standing in each fender gill pocket."""
    blades = []
    zs = np.linspace(0.640 - 0.040, 0.640 + 0.040, 7)
    for off in (-0.045, 0.0, 0.045):
        xs = 0.925 + off - 0.40 * (zs - 0.640)
        Pt, Nn = from_side(xs, zs)
        V, faces = G.sweep(Pt - Nn * 0.0075, G.rounded_rect(0.0045, 0.011, 0.0015, 2), normals=Nn)
        blades.append(G.solid(V, faces, _m("trim_black"), 40))
    return G.both_sides(K.concat(blades))


def plate_fittings(floor: K.Mesh) -> K.Mesh:
    """Satin-black plate plinth on the pocket floor and two plate lamps under its top wall."""
    parts = []
    hw, hh = P.PLATE_HW - 0.030, P.PLATE_HH - 0.022
    ys = np.linspace(-hw, hw, 15)
    zs = np.linspace(P.PLATE_ZC - hh, P.PLATE_ZC + hh, 5)
    x_floor = float(floor.V[:, 0].min()) if len(floor.V) else -2.45
    Y, Zg = np.meshgrid(ys, zs, indexing="ij")
    Pt, _ = from_rear(Y.reshape(-1), Zg.reshape(-1))
    depth = float(np.median(Pt[:, 0]) - x_floor)                    # pocket depth measured at the plinth
    V0 = Pt + np.array([abs(depth) - 0.0045, 0.0, 0.0])
    nz = len(zs)
    faces = [(i * nz + j, (i + 1) * nz + j, (i + 1) * nz + j + 1, i * nz + j + 1) for i in range(len(ys) - 1) for j in range(nz - 1)]
    face = G.facing(V0, faces, (-1.0, 0.0, 0.0), _m("plastic_black"), 80)
    rim = K.flange(K.Mesh(face.V, face.N, face.faces, np.zeros(len(face.V), dtype=np.int32), face.fmat),
                   {0: dict(r=0.0015, depth=0.004)})
    parts.append(rim)
    for y0 in (-0.11, 0.11):
        Pp, _ = from_rear([y0], P.PLATE_ZC + P.PLATE_HH - 0.004)
        c = Pp[0] + np.array([abs(depth) * 0.45, 0.0, -0.002])
        Vb, fb = G.box(c, (0.016, 0.034, 0.006))
        parts.append(G.shade(Vb, fb, _m("lamp_glass"), 30))
    return K.concat(parts)


def outlet_pods(wrap, cw) -> K.Mesh:
    """Gloss-black pod closing each rear corner outlet, with the red reflector set in it."""
    pod = K.clip(wrap, [(-1, lambda c: P.rear_outlet(c) - 0.004)], mat=_m("trim_black"), ctx=cw)
    pod = K.offset(K.symmetric(K.weld(pod)), 0.020, flip=False)
    zs = np.linspace(0.482, 0.612, 8)
    yc = P.OUTLET_Y - 0.05 * (zs - 0.55)
    Pt, Nn = from_rear(yc, zs)
    V, faces = G.sweep(Pt - Nn * 0.0165, G.rounded_rect(0.020, 0.005, 0.0015, 2), normals=Nn, up=(0.0, 1.0, 0.0))
    refl = G.solid(V, faces, _m("reflector_red"), 40)
    return K.concat([pod, G.both_sides(refl)])


# ----------------------------------------------------------------------------- lower aero
def _lower_points(dz: float = 0.022):
    """For every wrap rib: the surface point `dz` above the local floor, its outward plan direction,
    wrap coordinate and zone."""
    b, e, w, zone, rout = S.wrap_ribs()
    n = len(w)
    E3 = np.c_[e, np.zeros(n)]
    B3 = np.c_[b, np.zeros(n)]
    probe = B3 + rout[:, None] * E3 + np.array([0.0, 0.0, 0.46])
    t = S.first_hit(FM.f, probe, -E3, rout - 0.04, n=36)
    pr = probe - t[:, None] * E3
    z = F.floor_z(pr[:, 0], np.abs(pr[:, 1])) + dz
    O = B3 + rout[:, None] * E3 + z[:, None] * Z3[None, :]
    t = S.first_hit(FM.f, O, -E3, rout - 0.04, n=36)
    return O - np.nan_to_num(t)[:, None] * E3, E3, w, zone


def splitter() -> K.Mesh:
    """Carbon front splitter: 55 mm proud, 12 mm thick, its ends curling up ahead of the wheels."""
    Pt, E3, w, zone = _lower_points(0.020)
    x = Pt[:, 0]
    sel = np.nonzero((zone < 2) | ((zone == 2) & (x > F.XF + F.R_ARCH + 0.030)))[0]
    sel = sel[np.argsort(-w[sel])]                              # from the centreline round to the arch
    arc = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(Pt[sel], axis=0), axis=1))]
    end = arc[-1]
    rings = []
    for k, i in enumerate(sel):
        p, e = Pt[i], E3[i]
        s = sstep(end - 0.19, end - 0.01, arc[k])               # 0 .. 1 over the last 180 mm
        wd = 0.055 - 0.020 * sstep(end - 0.45, end, arc[k])
        room_x = (F.NOSE - 0.004 - p[0]) / max(float(e[0]), 0.05)
        room_y = (F.HALF_W - 0.004 - p[1]) / max(float(e[1]), 0.05)
        wd = max(0.010, min(wd, room_x - 0.006, room_y - 0.006))
        up = 0.060 * s * s
        sec = np.array([[-0.030, 0.006], [wd * 0.45, 0.006 + up * 0.25], [wd, 0.0045 + up], [wd + 0.006, -0.0005 + up],
                        [wd, -0.0055 + up], [wd * 0.45, -0.006 + up * 0.25], [-0.030, -0.006]])
        rings.append(p[None, :] + sec[:, :1] * e[None, :] + sec[:, 1:2] * Z3[None, :])
    V, faces = G.loft(rings, False, True)
    return K.symmetric(K.weld(G.solid(V, faces, _m("carbon"), 35)))


def sill_blades() -> K.Mesh:
    """Carbon sill blade between the arches: from the valley line back out and down to the floor edge."""
    x0 = F.XF - math.sqrt(F.R_ARCH ** 2 - (F.ZW - 0.20) ** 2) + 0.004
    x1 = F.XR + math.sqrt(F.R_ARCH ** 2 - (F.ZW - 0.20) ** 2) - 0.004
    xs = np.linspace(x0, x1, 90)
    zv = S.Z_VALLEY
    yv = FM.side(xs, np.full_like(xs, zv), F.Z2(xs), F.Z3(xs))
    yb = np.minimum(yv + 0.045, F.HALF_W - 0.0045)
    # the blade's ends tuck in toward the wheel arches
    tuck = 0.020 * (sstep(x0 - 0.10, x0, xs) + sstep(x1 + 0.10, x1, xs))
    yb = yb - tuck
    rings = []
    for x, a, b in zip(xs, yv, yb):
        sec = np.array([(a - 0.012, zv + 0.006), (a + 0.003, zv + 0.001), (b, 0.198), (b + 0.0015, 0.154), (b - 0.009, 0.138),
                        (a - 0.060, 0.132), (a - 0.060, 0.215)])
        rings.append(np.stack([np.full(len(sec), x), sec[:, 0], sec[:, 1]], 1))
    V, faces = G.loft(rings, True, True)
    return G.both_sides(G.solid(V, faces, _m("carbon"), 35))


FIN_Y = (0.12, 0.27)


def diffuser() -> K.Mesh:
    """Four fore-aft diffuser fins hanging from the rising floor, their tails standing under the
    valance, and a dark tunnel roof between the exhausts."""
    parts = []
    xs = np.r_[np.linspace(-2.06, -2.30, 9), np.linspace(-2.325, -2.425, 6)]
    for y0 in (FIN_Y[0], -FIN_Y[0], FIN_Y[1], -FIN_Y[1]):
        Pt, _ = from_below(xs, np.full_like(xs, y0))
        zt = Pt[:, 2] + 0.006
        h = 0.020 + 0.100 * sstep(-2.06, -2.33, xs)
        zb = zt - h
        rings = []
        for x, a, b in zip(xs, zt, zb):
            rings.append(np.array([[x, y0 - 0.003, b], [x, y0 + 0.003, b], [x, y0 + 0.003, a], [x, y0 - 0.003, a]]))
        V, faces = G.loft(rings, True, True)
        parts.append(G.solid(V, faces, _m("carbon"), 35))
    return K.concat(parts)


def exhaust_tips() -> K.Mesh:
    """Four double-wall tips: polished outer sleeve with a rolled lip, inner pipe 8 mm inside it,
    soot-black bore 250 mm deep, slash cut."""
    parts = []
    ro = P.EXHAUST_R
    slash = math.tan(math.radians(11.0))
    for y0 in P.EXHAUST_Y:
        Pt, _ = from_rear([y0], P.EXHAUST_Z)
        xs = float(Pt[0, 0])
        xt = max(xs - 0.085, F.TAIL + 0.045)                       # rearmost point of the lip
        prof_outer = [(ro - 0.0030, xt + 0.0035), (ro - 0.0012, xt + 0.0006), (ro, xt + 0.0030), (ro, xt + 0.150)]
        prof_inner = [(ro - 0.0030, xt + 0.110), (ro - 0.0030, xt + 0.0035)]
        ri = ro - 0.011
        prof_gap = [(ri, xt + 0.060), (ro - 0.0030, xt + 0.060)]
        prof_pipe = [(ri - 0.0020, xt + 0.024), (ri - 0.0006, xt + 0.0215), (ri, xt + 0.024), (ri, xt + 0.060)]
        prof_bore = [(ri - 0.0020, xt + 0.250), (ri - 0.0020, xt + 0.024)]
        prof_end = [(0.0, xt + 0.250), (ri - 0.0020, xt + 0.250)]
        for prof, mat, ang in ((prof_outer, "steel", 50), (prof_inner, "steel_dark", 50), (prof_gap, "soot", 50),
                               (prof_pipe, "steel", 50), (prof_bore, "soot", 50), (prof_end, "soot", 50)):
            V, faces, _ = G.revolve(prof, 36, axis="x")
            V = V.copy()
            V[:, 0] -= slash * V[:, 2] * np.clip((xt + 0.06 - V[:, 0]) / 0.06, 0.0, 1.0)      # top edge reaches further back
            parts.append(G.translate(G.shade(V, faces, _m(mat), ang), (0.0, y0, P.EXHAUST_Z)))
    return G.both_sides(K.concat(parts))


# ----------------------------------------------------------------------------- exterior fittings
def _mirror_ts(n_top=2.5, n_low=3.6, split=-0.34, groove=0.085, count=36):
    """Angles round the mirror section, with points placed exactly on both edges of the split line."""
    ts = list(2.0 * math.pi * np.arange(count) / count)
    for s in (split + groove / 2, split - groove / 2):
        a = math.asin(min(1.0, abs(s) ** (n_low / 2.0)))
        ts += [math.pi + a, 2.0 * math.pi - a]
    return np.array(sorted(set(round(t, 6) for t in ts)))


def _mirror_section(ts, a, b, b_low, n_top=2.5, n_low=3.6):
    c, s = np.cos(ts), np.sin(ts)
    up = s >= 0
    n = np.where(up, n_top, n_low)
    y = a * np.sign(c) * np.abs(c) ** (2.0 / n)
    z = np.where(up, b, b_low) * np.sign(s) * np.abs(s) ** (2.0 / n)
    return np.stack([y, z], 1)


def mirrors() -> K.Mesh:
    """Door mirrors: 225 x 140 x 118 mm housing with a crisp lower edge, painted cap over a gloss
    black lower shell (dark split line between), glass set 6 mm behind a bezel, on a blade arm."""
    parts = []
    x0 = 0.292                                        # rear face (glass side)
    cy, cz = 0.948, 1.052
    ts = _mirror_ts()
    split, groove = -0.34, 0.085
    stations = [(0.000, 0.1125, 0.072, 0.066), (0.010, 0.1150, 0.075, 0.068), (0.040, 0.1140, 0.075, 0.068), (0.068, 0.1020, 0.067, 0.060),
                (0.092, 0.0790, 0.052, 0.045), (0.108, 0.0500, 0.033, 0.028), (0.118, 0.0180, 0.012, 0.010)]
    rings = []
    for dx, a, b, bl in stations:
        sec = _mirror_section(ts, a, b, bl)
        sweep = -0.030 * (dx / 0.118) ** 2            # the nose of the housing sits further inboard
        rings.append(np.stack([np.full(len(sec), x0 + dx), cy + sweep + sec[:, 0], cz + sec[:, 1]], 1))
    V, faces = G.loft(rings, False, True)
    # material by height on the section (same split on every ring)
    zrel = _mirror_section(ts, 1.0, 1.0, 1.0)[:, 1]
    k = len(ts)
    fmat = []
    for f in faces:
        if len(f) != 4:
            fmat.append(_m("paint"))
            continue
        j = f[0] % k
        j2 = (j + 1) % k
        zm = 0.5 * (zrel[j] + zrel[j2])
        fmat.append(_m("paint") if zm > split + groove / 2 else (_m("underbody") if zm > split - groove / 2 else _m("trim_black")))
    parts.append(G.solid(V, faces, 0, 42, fmat=fmat))
    # rear face: bezel, inset wall, glass
    a, b, bl = stations[0][1:]
    r0 = _mirror_section(ts, a, b, bl)
    r1 = _mirror_section(ts, a - 0.006, b - 0.006, bl - 0.006)
    ring0 = np.stack([np.full(k, x0), cy + r0[:, 0], cz + r0[:, 1]], 1)
    ring1 = np.stack([np.full(k, x0 - 0.0005), cy + r1[:, 0], cz + r1[:, 1]], 1)
    ring2 = np.stack([np.full(k, x0 + 0.006), cy + r1[:, 0] * 0.985, cz + r1[:, 1] * 0.985], 1)
    V, faces = G.loft([ring0, ring1, ring2], False, False)
    parts.append(G.facing(V, faces, (-1.0, 0.0, 0.0), _m("trim_black"), 40))
    Vg = np.concatenate([ring2, ring2.mean(0, keepdims=True)], 0)
    fg = [(k, j, (j + 1) % k) for j in range(k)]
    parts.append(G.facing(Vg, fg, (-1.0, 0.0, 0.0), _m("mirror"), 80))
    # blade arm from the door shoulder to the underside of the housing
    foot, fn = from_side([0.352], 0.952)
    p0 = foot[0] - fn[0] * 0.004
    p1 = np.array([0.356, cy - 0.060, cz - 0.060])
    path = np.array([p0, p0 + (p1 - p0) * 0.45 + np.array([0.0, 0.004, -0.004]), p1])
    V, faces = G.sweep(path, G.superellipse(0.0075, 0.031, 2.3, 18), up=(1.0, 0.0, 0.0), scale=[1.45, 1.0, 0.92])
    parts.append(G.solid(V, faces, _m("trim_black"), 50))
    return G.both_sides(K.concat(parts))


def aerial() -> K.Mesh:
    """Shark-fin aerial on the roof."""
    x_rear, x_front = -1.335, -1.160
    rings = []
    for t in np.linspace(1.0, 0.0, 13):                  # rear -> front (loft travels +x)
        x = x_front + (x_rear - x_front) * t
        h = 0.060 * (t ** 0.75) * (1.0 - t ** 7) + 0.0015
        wdt = 0.019 * (math.sin(math.pi * min(1.0, t * 0.92 + 0.04)) ** 0.6) + 0.0025
        Pt, _ = from_above([x], 0.0)
        zb = float(Pt[0, 2]) - 0.003
        sec = G.superellipse(wdt, h, 2.3, 16)
        rings.append(np.stack([np.full(len(sec), x), sec[:, 0], zb + np.maximum(sec[:, 1], 0.0)], 1))
    V, faces = G.loft(rings, True, True)
    return G.shade(V, faces, _m("trim_black"), 60)


def sensors() -> K.Mesh:
    """Parking sensors: flush body-colour discs, drawn by the fine dark ring round each."""
    parts = []
    ang = np.linspace(0.0, 2.0 * math.pi, 25)[:-1]
    for getter, pts in ((from_front, [(0.200, 0.540), (0.455, 0.535)]), (from_rear, [(0.33, 0.515), (0.66, 0.515)])):
        for y, z in pts:
            Pt, Nn = getter([y], z)
            u, v, n = G.frame_from_normal(Nn[0])
            ring = []
            for r in (0.0086, 0.0094):
                ring.append(Pt[0][None, :] + n[None, :] * 0.0003 + r * (np.cos(ang)[:, None] * u[None, :] + np.sin(ang)[:, None] * v[None, :]))
            V = np.concatenate(ring, 0)
            k = len(ang)
            faces = [(j, (j + 1) % k, k + (j + 1) % k, k + j) for j in range(k)]
            parts.append(G.facing(V, faces, n, _m("underbody"), 80))
    return G.both_sides(K.concat(parts))


def wipers() -> K.Mesh:
    """Two slim wiper arms parked low on the windscreen, just above the cowl."""
    parts = []
    for (ya, yb) in ((0.47, -0.02), (-0.12, -0.56)):
        ys = np.linspace(ya, yb, 12)
        xs = 0.513 - 0.21 * ys * ys - 0.052
        Pt, Nn = from_above(xs, ys)
        V, faces = G.sweep(Pt + Nn * 0.005, G.rounded_rect(0.006, 0.008, 0.002, 2), normals=Nn)
        parts.append(G.shade(V, faces, _m("plastic_black"), 40))
        V, faces = G.sweep(Pt + Nn * 0.0115, G.rounded_rect(0.009, 0.0035, 0.0012, 2), normals=Nn)
        parts.append(G.shade(V, faces, _m("plastic_black"), 40))
    return K.concat(parts)


def fuel_flap() -> K.Mesh:
    """Shut line of the 140 mm filler flap on the right haunch (a fine dark groove on the skin)."""
    c = np.array([-1.745, 0.846])
    ang = np.linspace(0.0, 2.0 * math.pi, 57)[:-1]
    sq = G.superellipse(0.070, 0.070, 4.5, 56)
    xs = c[0] + sq[:, 0]
    zs = c[1] + sq[:, 1]
    Pt, Nn = from_side(xs, zs, sgn=-1.0)
    path = np.concatenate([Pt + Nn * 0.0003, (Pt + Nn * 0.0003)[:1]], 0)
    nrm = np.concatenate([Nn, Nn[:1]], 0)
    V, faces = G.sweep(path, G.rounded_rect(0.0034, 0.0006, 0.0002, 1), normals=nrm, cap=False)
    _ = ang
    return G.shade(V, faces, _m("underbody"), 40)
