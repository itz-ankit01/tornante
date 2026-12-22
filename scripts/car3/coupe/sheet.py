"""Structured samplings ("sheets") of the master surface.

Two sheets cover the whole body and share one row in the mid section so they can be welded:

  WRAP  ribs all the way round the car (front buttock planes -> front corner fan -> X stations
        -> rear corner fan -> rear buttock planes); rows climb from the underside to the inner
        shoulder loop L4:   A0 underside, A1 sill valley, A2 lower crease, A3 shoulder crease,
        A4 crown apex (45 deg normal), A5 on L4 (bonnet shut line / glass base / boot shut line)
  TOP   X stations (boundary fitted to the bonnet leading edge and the ducktail edge); rows run
        from L4 inward:      A5, A6 seam line (windscreen edge / roof seam / backlight edge),
        A7 dome crease line, A8 centreline

Rows sit exactly on the character lines, with two tight support rows beside each crease, so
creases are resolved as real small-radius edges. Pure numpy.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from . import form as F
from .nmath import lerp, sstep, tab, unit

FM = F.FORM
Z3 = np.array([0.0, 0.0, 1.0])

# the rib layout (pivots, fan and buttock lengths) lives in form.py: the body's feature lines are
# authored over the same wrap parameter, so rows A2 and A3 lie exactly on them
X_PVF, X_PVR, Y_PV, FAN_W, BUT_W = F.X_PVF, F.X_PVR, F.Y_PV, F.FAN_W, F.BUT_W


# ----------------------------------------------------------------------------- ray tools
def _illinois(g, lo, hi, flo, fhi, iters):
    lo = lo.copy()
    hi = hi.copy()
    flo = flo.copy()
    fhi = fhi.copy()
    side = np.zeros(len(lo), dtype=np.int8)
    t = 0.5 * (lo + hi)
    for _ in range(iters):
        den = fhi - flo
        den = np.where(np.abs(den) < 1e-300, 1e-300, den)
        t = (lo * fhi - hi * flo) / den
        t = np.clip(t, np.minimum(lo, hi), np.maximum(lo, hi))
        ft = g(t)
        same_lo = (ft > 0) == (flo > 0)
        fhi = np.where(same_lo & (side == 1), fhi * 0.5, fhi)
        flo = np.where(~same_lo & (side == -1), flo * 0.5, flo)
        lo = np.where(same_lo, t, lo)
        flo = np.where(same_lo, ft, flo)
        hi = np.where(~same_lo, t, hi)
        fhi = np.where(~same_lo, ft, fhi)
        side = np.where(same_lo, 1, -1).astype(np.int8)
    return t


def first_hit(fn, O, D, tmax, n: int = 24, iters: int = 9, sign: float = 1.0):
    """Smallest t in [0, tmax] where sign*fn goes from > 0 to <= 0 along O + t*D (nan if none)."""
    O = np.asarray(O, dtype=np.float64)
    D = np.asarray(D, dtype=np.float64)
    N = O.shape[0]
    tmax = np.broadcast_to(np.asarray(tmax, dtype=np.float64), (N,))
    fr = np.linspace(0.0, 1.0, n + 1)
    ts = tmax[:, None] * fr[None, :]
    Fv = sign * fn(O[:, None, :] + ts[:, :, None] * D[:, None, :])
    chg = (Fv[:, :-1] > 0) & (Fv[:, 1:] <= 0)
    has = chg.any(1)
    idx = np.argmax(chg, 1)
    r = np.arange(N)
    t = _illinois(lambda tt: sign * fn(O + tt[:, None] * D), ts[r, idx], ts[r, idx + 1], Fv[r, idx], Fv[r, idx + 1], iters)
    t = np.where(has, t, np.nan)
    return t


def nearest_root(fn, Q, D, tmin: float, tmax: float, n: int = 16, iters: int = 9):
    """Root of fn along Q + t*D closest to t = 0 within [tmin, tmax] (nan if none)."""
    Q = np.asarray(Q, dtype=np.float64)
    D = np.asarray(D, dtype=np.float64)
    N = Q.shape[0]
    ts = np.linspace(tmin, tmax, n + 1)
    Fv = fn(Q[:, None, :] + ts[None, :, None] * D[:, None, :])
    chg = (Fv[:, :-1] > 0) != (Fv[:, 1:] > 0)
    mid = 0.5 * (ts[:-1] + ts[1:])
    cost = np.where(chg, np.abs(mid)[None, :], np.inf)
    idx = np.argmin(cost, 1)
    has = chg.any(1)
    r = np.arange(N)
    t = _illinois(lambda tt: fn(Q + tt[:, None] * D), ts[idx], ts[idx + 1], Fv[r, idx], Fv[r, idx + 1], iters)
    return np.where(has, t, np.nan)


def project(P, fn=None, iters: int = 3):
    """Pull points onto fn = 0 along the gradient (Newton)."""
    fn = fn or FM.f
    P = np.array(P, dtype=np.float64)
    for _ in range(iters):
        g = FM.grad(P, fn)
        gg = np.sum(g * g, -1)
        P = P - (fn(P) / np.maximum(gg, 1e-12))[..., None] * g
    return P


# ----------------------------------------------------------------------------- sheets
@dataclass
class Sheet:
    name: str
    P: np.ndarray                 # (ni, nj, 3)
    N: np.ndarray                 # (ni, nj, 3)
    v: np.ndarray                 # (nj,) row coordinate (anchors at integers)
    w: np.ndarray                 # (ni,) rib / station coordinate
    extra: dict = field(default_factory=dict)

    @property
    def shape(self):
        return self.P.shape[:2]

    def grid(self, name: str) -> np.ndarray:
        ni, nj = self.shape
        if name == "v":
            return np.broadcast_to(self.v[None, :], (ni, nj))
        if name == "w":
            return np.broadcast_to(self.w[:, None], (ni, nj))
        if name == "i":
            return np.broadcast_to(np.arange(ni, dtype=np.float64)[:, None], (ni, nj))
        return self.extra[name]


def _fracs(L, n: int, sharp0: bool, sharp1: bool, d: float = F.H_CREASE, d2: float = 0.012):
    """Row fractions along a piece of chord length L (per rib): n uniform rows plus two support
    rows next to each sharp anchor (at the edge of the crease's blend zone, and 12 mm out).
    Returns (n_rib, m) and the row-coordinate offsets (m,)."""
    base = (np.arange(n) + 1.0) / (n + 1.0)
    cols = []
    vs = []
    Ls = np.maximum(L, 1e-6)
    if sharp0:
        cols.append(np.minimum(d / Ls, 0.3 * base[0]))
        vs.append(0.04)
        cols.append(np.minimum(d2 / Ls, 0.65 * base[0]))
        vs.append(0.10)
    for b in base:
        cols.append(np.full_like(L, b))
        vs.append(b)
    if sharp1:
        cols.append(1.0 - np.minimum(d2 / Ls, 0.65 * base[0]))
        vs.append(0.90)
        cols.append(1.0 - np.minimum(d / Ls, 0.3 * base[0]))
        vs.append(0.96)
    return np.stack(cols, 1), np.array(vs)


def _chord_rows(fn, Pa, Pb, E3, fr, tmin=-0.10, tmax=0.22):
    """Rows between two anchors: points on the chord pushed onto the surface along the chord's
    in-plane normal (plane spanned by the rib direction E3 and Z)."""
    c = Pb - Pa
    crho = np.sum(c * E3, 1)
    cz = c[:, 2]
    nrm = cz[:, None] * E3 - crho[:, None] * Z3[None, :]
    nrm = unit(nrm)
    rows = []
    for k in range(fr.shape[1]):
        Q = Pa + fr[:, k:k + 1] * c
        t = nearest_root(fn, Q, nrm, tmin, tmax, n=16)
        bad = np.isnan(t)
        if bad.any():
            t = np.where(bad, 0.0, t)
        rows.append(Q + t[:, None] * nrm)
    return rows


# row A1 over the wrap parameter: foot of the nose's lower face, the sill valley (the black sill
# blade starts here), the tail's tuck. Rows A2 and A3 are form.Z2 and form.Z3.
_ZA1 = tab([(2.98, 0.215), (2.48, 0.215), (2.10, 0.230), (1.88, 0.240), (1.30, 0.258), (-1.30, 0.258),
            (-1.90, 0.270), (-2.50, 0.360), (-3.00, 0.360)], "pchip")
Z_VALLEY = 0.258

# bonnet leading edge (plan) = front closure of L4: on the nose's roll, just above the lamps
X_BONNET = 2.132


def x_l4f(ya):
    return X_BONNET - 0.325 * ya * ya - F.PROW * (np.sqrt(ya * ya + F.PROW_E * F.PROW_E) - F.PROW_E)


def ell4_front(P):
    """< 0 inside the inner shoulder loop at the front (the bonnet)."""
    x = P[..., 0]
    ya = np.abs(P[..., 1])
    a = ya - F.Y_GB(x)
    b = x - x_l4f(ya)
    k = 0.10
    h = np.maximum(k - np.abs(a - b), 0.0) / k
    return np.maximum(a, b) + h * h * h * k / 6.0


def ell4_rear(P):
    return np.abs(P[..., 1]) - F.Y_GB(P[..., 0])


def wrap_ribs(dx: float = 0.02, n_fan: int = 30, n_but: int = 26):
    b, e, w, zone, rout = [], [], [], [], []
    # front buttock planes: y = 0 .. Y_PV
    for y in np.linspace(0.0, Y_PV, n_but + 1)[:-1]:
        b.append((X_PVF, y)); e.append((1.0, 0.0)); zone.append(0); rout.append(0.62)
        w.append(X_PVF + FAN_W + BUT_W * (1.0 - y / Y_PV))
    for th in np.linspace(np.pi / 2, 0.0, n_fan + 1):
        b.append((X_PVF, Y_PV)); e.append((np.sin(th), np.cos(th))); zone.append(1); rout.append(0.80)
        w.append(X_PVF + FAN_W * th / (np.pi / 2))
    nx = int(round((X_PVF - X_PVR) / dx))
    for x in np.linspace(X_PVF, X_PVR, nx + 1)[1:-1]:
        b.append((x, 0.0)); e.append((0.0, 1.0)); zone.append(2); rout.append(1.20)
        w.append(x)
    for th in np.linspace(0.0, np.pi / 2, n_fan + 1):
        b.append((X_PVR, Y_PV)); e.append((-np.sin(th), np.cos(th))); zone.append(3); rout.append(0.85)
        w.append(X_PVR - FAN_W * th / (np.pi / 2))
    for y in np.linspace(Y_PV, 0.0, n_but + 1)[1:]:
        b.append((X_PVR, y)); e.append((-1.0, 0.0)); zone.append(4); rout.append(0.75)
        w.append(X_PVR - FAN_W - BUT_W * (1.0 - y / Y_PV))
    return (np.array(b), np.array(e), np.array(w), np.array(zone), np.array(rout))


def _ray_pt(fn, C, E3, a):
    """Surface point seen from C along the ray at angle a above the outward horizontal."""
    D = np.cos(a)[:, None] * E3 + np.sin(a)[:, None] * Z3[None, :]
    t = first_hit(fn, C, D, 0.9, n=30, sign=-1.0)
    t = np.where(np.isnan(t), 0.0, t)
    return C + t[:, None] * D


def _crown_side(P):
    """> 0 where a lower-body point belongs to the perimeter (side / nose / tail), < 0 on the top."""
    c = F.Ctx(P)
    return np.maximum.reduce([c.a_side, c.a_front, c.a_rear]) - c.a_top


def _crown_apex(fn, C, E3, hi=None, iters: int = 18):
    """Crown apex of the section seen from C: the point where the perimeter field and the top
    field are equal (the bisector of their blend; on the ducktail this is the lip edge itself).
    Searched between the outward horizontal and the angle `hi` (default straight up).
    Returns the points and their ray angles."""
    n = C.shape[0]
    lo = np.full(n, 0.02)
    hi = np.full(n, np.pi / 2 - 0.02) if hi is None else np.maximum(np.asarray(hi, dtype=np.float64), 0.04)
    a = 0.5 * (lo + hi)
    for _ in range(iters):
        a = 0.5 * (lo + hi)
        g = _crown_side(_ray_pt(fn, C, E3, a))
        lo = np.where(g > 0, a, lo)
        hi = np.where(g <= 0, a, hi)
    a = 0.5 * (lo + hi)
    return _ray_pt(fn, C, E3, a), a


def build_wrap(dx: float = 0.02, n_fan: int = 30, n_but: int = 26, rows=(4, 6, 14, 7, 8)) -> Sheet:
    fn = FM.f
    b, e, w, zone, rout = wrap_ribs(dx, n_fan, n_but)
    n = len(w)
    E3 = np.c_[e, np.zeros(n)]
    B3 = np.c_[b, np.zeros(n)]
    xz = b[:, 0]                       # station x (meaningful in the X zone)
    inx = zone == 2

    def side_pt(z):
        O = B3 + rout[:, None] * E3 + z[:, None] * Z3[None, :]
        t = first_hit(fn, O, -E3, rout - 0.04, n=36)
        if np.isnan(t).any():
            raise RuntimeError("wrap: side ray missed at z=%s ribs %s" % (z[np.isnan(t)][:4], np.nonzero(np.isnan(t))[0][:8]))
        return O - t[:, None] * E3

    # the underside rises at both ends (splitter, diffuser, cut-up rear corners): find the local floor first
    probe = side_pt(np.full(n, 0.46))
    z_s0 = F.floor_z(probe[:, 0], np.abs(probe[:, 1])) + 0.045
    za1 = _ZA1(w)
    za1 = np.maximum(za1, z_s0 + 0.035)
    za2 = np.maximum(F.Z2(w), za1 + 0.04)
    za3 = F.Z3(w)

    A1 = side_pt(za1)
    A2 = side_pt(za2)
    A3 = side_pt(za3)
    # A0: underside, 60 mm inboard of the lower side
    S0 = side_pt(z_s0)
    rho0 = np.sum((S0 - B3) * E3, 1) - 0.06
    O = B3 + rho0[:, None] * E3 + np.array([0.0, 0.0, -0.03])
    t = first_hit(fn, O, np.broadcast_to(Z3, (n, 3)), 0.6, n=20)
    if np.isnan(t).any():
        raise RuntimeError("wrap: underside ray missed")
    A0 = O + t[:, None] * Z3[None, :]

    # A5: where the rib crosses the inner shoulder loop L4 (plan), dropped onto the surface from above
    rho3 = np.sum((A3 - B3) * E3, 1)
    rho5 = np.full(n, np.nan)
    front = zone <= 1
    rear = zone >= 3
    if front.any():
        tt = first_hit(ell4_front, B3[front], E3[front], 0.9, n=60, sign=-1.0)
        rho5[front] = tt
    if rear.any():
        tt = first_hit(ell4_rear, B3[rear], E3[rear], rho3[rear] - 0.02, n=60, sign=-1.0)
        rho5[rear] = tt
    rho5[inx] = F.Y_GB(xz[inx])
    degenerate = np.isnan(rho5)
    # A5 dropped onto the surface from above; A4 seen from a centre C at A3's height, 30 mm inside
    O = B3 + np.where(degenerate, rho3 - 0.05, rho5)[:, None] * E3 + np.array([0.0, 0.0, 1.7])
    t = first_hit(fn, O, np.broadcast_to(-Z3, (n, 3)), 1.6, n=64)
    A5 = O - np.where(np.isnan(t), 0.0, t)[:, None] * Z3[None, :]
    C_rho = np.where(degenerate, rho3 - 0.12, np.minimum(np.nan_to_num(rho5, nan=9.0) - 0.002, rho3 - 0.03))
    C = B3 + C_rho[:, None] * E3 + za3[:, None] * Z3[None, :]
    a5 = np.arctan2(A5[:, 2] - C[:, 2], np.sum((A5 - C) * E3, 1))
    a5 = np.where(degenerate, np.pi / 2 - 0.02, np.clip(a5, 0.06, np.pi / 2 - 0.02))
    A4, a4 = _crown_apex(fn, C, E3, hi=a5)
    # where L4 lies ahead of the apex (the bonnet's leading edge on the nose's roll) row A4 is simply
    # a row part-way between A3 and A5
    a4b = np.where(degenerate, a4, np.minimum(a4, 0.6 * a5))
    moved = a4b < a4 - 1e-6
    if moved.any():
        A4[moved] = _ray_pt(fn, C[moved], E3[moved], a4b[moved])
    A5 = np.where(degenerate[:, None], A4, A5)

    anchors = [A0, A1, A2, A3, A4, A5]
    sharp = [False, False, True, True, False, False]
    rows_P = [A0]
    vs = [0.0]
    for k in range(5):
        Pa, Pb = anchors[k], anchors[k + 1]
        L = np.linalg.norm(Pb - Pa, axis=1)
        fr, voff = _fracs(L, rows[k], sharp[k], sharp[k + 1])
        pts = _chord_rows(fn, Pa, Pb, E3, fr)
        if k == 4:
            for q in pts:
                q[degenerate] = A4[degenerate]
        rows_P.extend(pts)
        vs.extend(list(k + voff))
        rows_P.append(Pb)
        vs.append(k + 1.0)
    P = np.stack(rows_P, 1)
    N = FM.normal(P)
    sh = Sheet("wrap", P, N, np.array(vs), w)
    sh.extra["zone"] = np.broadcast_to(zone[:, None].astype(np.float64), P.shape[:2])
    sh.extra["degenerate"] = degenerate
    sh.extra["x_station"] = xz
    return sh


def _edge_x(ya):
    """Approximate plan position of the ducktail trailing edge."""
    ya = np.asarray(ya, dtype=np.float64)
    return FM.rear(ya, np.full_like(ya, 1.085), np.full_like(ya, 0.70))


def top_stations(dx: float = 0.02):
    """Station coordinates u: the X-zone values match the WRAP sheet exactly."""
    nx = int(round((X_PVF - X_PVR) / dx))
    mid = np.linspace(X_PVF, X_PVR, nx + 1)[1:-1]
    u_front_last = x_l4f(0.0) + 0.006
    nf = max(2, int(round((u_front_last - X_PVF) / dx)))
    front = np.linspace(u_front_last, X_PVF, nf + 1)
    u_rear_last = _edge_x(0.0)
    back = [X_PVR]
    u = X_PVR - dx
    while u > u_rear_last + 0.045:
        back.append(u)
        u -= dx
    back += [u_rear_last + 0.030, u_rear_last + 0.012, u_rear_last]
    return np.concatenate([front, mid, np.array(back)])


def top_x(u, ya):
    """Boundary-fitted station map: lines of constant u bend to follow the bonnet leading edge
    and the ducktail edge; identity in the X zone."""
    wf = sstep(X_PVF, x_l4f(0.0) - 0.03, u)
    wr = sstep(X_PVR, _edge_x(0.0) + 0.06, u)
    return u + wf * (x_l4f(ya) - x_l4f(0.0)) + wr * (_edge_x(ya) - _edge_x(0.0))


def build_top(wrap: Sheet, dx: float = 0.02, rows=(12, 7, 6)) -> Sheet:
    fn = FM.f
    u = top_stations(dx)
    n = len(u)
    EY = np.broadcast_to(np.array([0.0, 1.0, 0.0]), (n, 3))

    def drop(x, y):
        O = np.stack([x, y, np.full_like(x, 1.7)], 1)
        t = first_hit(fn, O, np.broadcast_to(-Z3, (len(x), 3)), 1.62, n=64)
        if np.isnan(t).any():
            bad = np.nonzero(np.isnan(t))[0]
            raise RuntimeError("top: drop ray missed at x=%s y=%s" % (x[bad][:4], y[bad][:4]))
        return O - t[:, None] * Z3[None, :]

    def at_line(yfun):
        x = u.copy()
        y = yfun(x)
        for _ in range(4):
            x = top_x(u, y)
            y = yfun(x)
        return x, y

    x5, y5 = at_line(F.Y_GB)
    A5 = drop(x5, y5)
    # reuse the WRAP anchors where the stations coincide so the two sheets weld exactly
    wz = wrap.extra["x_station"]
    wzone = wrap.extra["zone"][:, 0]
    wi = {round(float(x), 6): i for i, x in enumerate(wz) if wzone[i] == 2}
    shared = np.zeros(n, dtype=bool)
    for i, uu in enumerate(u):
        j = wi.get(round(float(uu), 6))
        if j is not None:
            A5[i] = wrap.P[j, -1]
            shared[i] = True
    x6, y6 = at_line(F.Y_SEAM)
    A6 = drop(x6, y6)
    x7, y7 = at_line(lambda x: np.minimum(F.DOME_Y(x), 0.36))
    A7 = drop(x7, y7)
    A8 = drop(top_x(u, 0.0), np.zeros(n))

    rows_P = [A5]
    vs = [5.0]
    L = np.linalg.norm(A6 - A5, axis=1)
    fr, voff = _fracs(L, rows[0], False, False)
    rows_P.extend(_chord_rows(fn, A5, A6, EY, fr, tmin=-0.12, tmax=0.25))
    vs.extend(list(5 + voff))
    rows_P.append(A6)
    vs.append(6.0)
    # rows by plan position between the seam line, the dome crease line and the centreline
    for k, (ya, yb, sharp_b) in enumerate(((y6, y7, True), (y7, np.zeros(n), False))):
        fr, voff = _fracs(np.abs(yb - ya) + 1e-9, rows[1 + k], k == 1, sharp_b)
        for c in range(fr.shape[1]):
            y = ya + fr[:, c] * (yb - ya)
            rows_P.append(drop(top_x(u, y), y))
            vs.append(6 + k + voff[c])
        rows_P.append(A7 if k == 0 else A8)
        vs.append(7.0 + k)
    P = np.stack(rows_P, 1)

    # last station: exactly on the ducktail edge (crown apex in each buttock plane)
    yl = P[-1, :, 1]
    EX = np.broadcast_to(np.array([-1.0, 0.0, 0.0]), (len(yl), 3))
    C = np.stack([_edge_x(yl) + 0.11, yl, np.full_like(yl, 0.93)], 1)
    P[-1] = _crown_apex(fn, C, EX)[0]
    for back, off in ((2, 0.012), (3, 0.030)):
        xb = P[-1, :, 0] + off
        P[-back] = drop(xb, yl)
    N = FM.normal(P)
    sh = Sheet("top", P, N, np.array(vs), u)
    sh.extra["shared"] = shared
    return sh
