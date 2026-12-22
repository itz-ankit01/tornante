"""Cutting panels out of sheets (marching squares in sheet space), welding, mirroring and
giving every cut edge a rounded return flange. Pure numpy / Python.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from . import form as F
from .nmath import unit
from .sheet import Sheet, project

FM = F.FORM


@dataclass
class Mesh:
    V: np.ndarray                                   # (n, 3)
    N: np.ndarray                                   # (n, 3) shading normals
    faces: list = field(default_factory=list)       # tuples of vertex indices (CCW seen from outside)
    cls: np.ndarray | None = None                   # (n,) boundary class of cut vertices, -1 elsewhere
    fmat: list | None = None                        # material slot per face

    def __post_init__(self):
        if self.cls is None:
            self.cls = np.full(len(self.V), -1, dtype=np.int32)
        if self.fmat is None:
            self.fmat = [0] * len(self.faces)

    def copy(self) -> "Mesh":
        return Mesh(self.V.copy(), self.N.copy(), list(self.faces), self.cls.copy(), list(self.fmat))

    @property
    def tris(self) -> int:
        return sum(len(f) - 2 for f in self.faces)


def empty() -> Mesh:
    return Mesh(np.zeros((0, 3)), np.zeros((0, 3)), [])


def concat(meshes) -> Mesh:
    meshes = [m for m in meshes if m is not None and len(m.V)]
    if not meshes:
        return empty()
    V, N, C, faces, fmat = [], [], [], [], []
    off = 0
    for m in meshes:
        V.append(m.V)
        N.append(m.N)
        C.append(m.cls)
        faces.extend(tuple(i + off for i in f) for f in m.faces)
        fmat.extend(m.fmat)
        off += len(m.V)
    return Mesh(np.concatenate(V), np.concatenate(N), faces, np.concatenate(C), fmat)


def weld(m: Mesh, tol: float = 2e-5) -> Mesh:
    """Merge coincident vertices (keeps the highest boundary class) and drop collapsed faces."""
    if not len(m.V):
        return m
    key = np.round(m.V / tol).astype(np.int64)
    _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    inv = inv.reshape(-1)
    V = m.V[first]
    N = m.N[first]
    cls = np.full(len(first), -1, dtype=np.int32)
    np.maximum.at(cls, inv, m.cls)
    faces, fmat = [], []
    for f, mt in zip(m.faces, m.fmat):
        g = []
        for i in f:
            j = int(inv[i])
            if not g or g[-1] != j:
                g.append(j)
        if len(g) > 1 and g[0] == g[-1]:
            g.pop()
        if len(g) >= 3 and len(set(g)) == len(g):
            faces.append(tuple(g))
            fmat.append(mt)
    return Mesh(V, N, faces, cls, fmat)


def mirror_y(m: Mesh) -> Mesh:
    s = np.array([1.0, -1.0, 1.0])
    return Mesh(m.V * s, m.N * s, [tuple(reversed(f)) for f in m.faces], m.cls.copy(), list(m.fmat))


def symmetric(m: Mesh) -> Mesh:
    """Left half + mirrored right half, welded on the centre plane."""
    return weld(concat([m, mirror_y(m)]))


def compact(m: Mesh) -> Mesh:
    used = np.zeros(len(m.V), dtype=bool)
    for f in m.faces:
        used[list(f)] = True
    idx = np.cumsum(used) - 1
    return Mesh(m.V[used], m.N[used], [tuple(int(idx[i]) for i in f) for f in m.faces], m.cls[used], list(m.fmat))


# ----------------------------------------------------------------------------- clipping
def clip(sheet: Sheet, terms, mat: int = 0, refine: int = 2, ctx=None, classifier=None) -> Mesh:
    """Keep the part of the sheet where every term is negative.

    terms: list of (class_id, fn) with fn(ctx) -> array, ctx being form.Ctx at the points.
    Cut vertices are refined onto the cut curve and pulled back onto the master surface; the
    class of the dominant term is stored on each cut vertex and later selects its flange.
    """
    P, Nn = sheet.P, sheet.N
    ni, nj = sheet.shape
    ctx = ctx or F.Ctx(P)
    vals = np.stack([np.broadcast_to(np.asarray(t[1](ctx), dtype=np.float64), (ni, nj)) for t in terms], 0)
    g = vals.max(0)
    inside = g < 0.0
    if not inside.any():
        return empty()
    vid = -np.ones((ni, nj), dtype=np.int64)
    V = []
    Nv = []
    C = []

    def grid_vertex(i, j):
        if vid[i, j] < 0:
            vid[i, j] = len(V)
            V.append(P[i, j])
            Nv.append(Nn[i, j])
            C.append(-1)
        return int(vid[i, j])

    # crossings on grid edges
    def crossings(ia, ja, ib, jb):
        """Cut vertices on the grid edges (ia,ja)->(ib,jb); returns their vertex ids."""
        Pa, Pb = P[ia, ja], P[ib, jb]
        ga, gb = g[ia, ja], g[ib, jb]
        t = ga / (ga - gb)
        cur = None
        for it in range(refine + 1):
            Q = project(Pa + t[:, None] * (Pb - Pa), iters=2)
            cq = F.Ctx(Q)
            cur = np.stack([np.broadcast_to(np.asarray(term[1](cq), dtype=np.float64), t.shape) for term in terms], 0)
            if it == refine:
                break
            gq = cur.max(0)
            # secant step against the endpoint of opposite sign
            use_a = (gq > 0) != (ga > 0)
            t0 = np.where(use_a, 0.0, 1.0)
            g0 = np.where(use_a, ga, gb)
            den = gq - g0
            den = np.where(np.abs(den) < 1e-15, 1e-15, den)
            t = np.clip(t - gq * (t - t0) / den, 0.0, 1.0)
        Nq = FM.normal(Q)
        dom = np.argmax(cur, 0)
        kls = [int(terms[int(d)][0]) for d in dom]
        if classifier is not None:
            kls = [int(k) for k in np.broadcast_to(classifier(cq), t.shape)]
        ids = np.arange(len(V), len(V) + len(t))
        for q, nq, k in zip(Q, Nq, kls):
            V.append(q)
            Nv.append(nq)
            C.append(k)
        return ids

    hi, hj = np.nonzero(inside[:-1, :] != inside[1:, :])          # edge (i,j)-(i+1,j)
    vi, vj = np.nonzero(inside[:, :-1] != inside[:, 1:])          # edge (i,j)-(i,j+1)
    hmap = {}
    vmap = {}
    if len(hi):
        ids = crossings(hi, hj, hi + 1, hj)
        hmap = {(int(a), int(b)): int(c) for a, b, c in zip(hi, hj, ids)}
    if len(vi):
        ids = crossings(vi, vj, vi, vj + 1)
        vmap = {(int(a), int(b)): int(c) for a, b, c in zip(vi, vj, ids)}

    faces = []
    cnt = (inside[:-1, :-1].astype(np.int8) + inside[1:, :-1] + inside[1:, 1:] + inside[:-1, 1:])
    fi, fj = np.nonzero(cnt == 4)
    for i, j in zip(fi.tolist(), fj.tolist()):
        faces.append((grid_vertex(i, j), grid_vertex(i + 1, j), grid_vertex(i + 1, j + 1), grid_vertex(i, j + 1)))
    pi, pj = np.nonzero((cnt > 0) & (cnt < 4))
    for i, j in zip(pi.tolist(), pj.tolist()):
        corners = ((i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1))
        ekeys = (("h", i, j), ("v", i + 1, j), ("h", i, j + 1), ("v", i, j))
        poly = []
        for k in range(4):
            a = corners[k]
            b = corners[(k + 1) % 4]
            if inside[a]:
                poly.append(grid_vertex(*a))
            if inside[a] != inside[b]:
                kind, ei, ej = ekeys[k]
                poly.append(hmap[(ei, ej)] if kind == "h" else vmap[(ei, ej)])
        if len(poly) >= 3:
            faces.append(tuple(poly))
    return Mesh(np.array(V), np.array(Nv), faces, np.array(C, dtype=np.int32), [mat] * len(faces))


def whole(sheet: Sheet, mat: int = 0) -> Mesh:
    """The whole sheet as a mesh (no cutting)."""
    ni, nj = sheet.shape
    idx = np.arange(ni * nj).reshape(ni, nj)
    faces = []
    for i in range(ni - 1):
        for j in range(nj - 1):
            faces.append((int(idx[i, j]), int(idx[i + 1, j]), int(idx[i + 1, j + 1]), int(idx[i, j + 1])))
    return Mesh(sheet.P.reshape(-1, 3).copy(), sheet.N.reshape(-1, 3).copy(), faces)


# ----------------------------------------------------------------------------- flanges
def boundary_edges(m: Mesh):
    """Directed boundary edges (a, b): the face lies to the left of a->b seen from outside."""
    seen = set()
    for f in m.faces:
        n = len(f)
        for k in range(n):
            seen.add((f[k], f[(k + 1) % n]))
    return [(a, b) for (a, b) in seen if (b, a) not in seen]


def flange(m: Mesh, profiles: dict, mat: int | None = None, default=None) -> Mesh:
    """Add a hemmed return flange along every boundary whose vertices have a profile.

    profiles: class_id -> dict with
        r      hem size: the edge is rolled over r (one facet, shading normals do the rounding)
        bend   how far the hem's outer normal leans into the gap (1 = 45 degrees)
        ret    depth of the return wall that keeps the panel's own material (painted edge)
        depth  depth of the wall below that (wall_mat: the dark gap, tunnel or liner)
        dir    wall direction (default: straight in, against the surface normal)
        draft  wall draft angle in radians (the wall leans into the opening: pockets, recesses)
        mat / wall_mat   material slots (index or name); mat defaults to the owning face's
    `default` is the profile of boundary vertices without a class (sheet edges); None = leave open.
    """
    be = boundary_edges(m)
    if not be:
        return m
    from . import materials as _M

    def slot(v):
        return _M.idx(v) if isinstance(v, str) else v

    nxt = {}
    prv = {}
    for a, b in be:
        nxt.setdefault(a, b)
        prv.setdefault(b, a)
    base = len(m.V)
    ring = {}
    newV, newN = [], []
    for v in nxt.keys() | prv.keys():
        prof = profiles.get(int(m.cls[v]), default)
        if prof is None:
            continue
        n = m.N[v]
        cs = []
        if v in prv:
            d = m.V[v] - m.V[prv[v]]
            cs.append(unit(np.cross(d, n)))
        if v in nxt:
            d = m.V[nxt[v]] - m.V[v]
            cs.append(unit(np.cross(d, n)))
        c = unit(np.sum(cs, 0))
        scale = 1.0 / max(float(np.dot(c, cs[0])), 0.55)
        r = prof.get("r", 0.001)
        ret = prof.get("ret", 0.0)
        depth = prof.get("depth", 0.010)
        wall = -n if prof.get("dir") is None else unit(np.asarray(prof["dir"], dtype=np.float64))
        draft = prof.get("draft", 0.0)
        if draft:
            wall = unit(wall * np.cos(draft) + c * np.sin(draft))
        nw = unit(c - float(np.dot(c, wall)) * wall)
        pts = [m.V[v] + c * (scale * r) - n * r]
        nrm = [unit(n + c * prof.get("bend", 1.0))]
        if ret > 0.0:
            pts.append(pts[-1] + wall * ret)
            nrm.append(nw)
        if depth > 0.0:
            pts.append(pts[-1] + wall * depth)
            nrm.append(nw)
        i0 = base + len(newV)
        newV.extend(pts)
        newN.extend(nrm)
        pm = slot(prof.get("mat", mat))
        wm = slot(prof.get("wall_mat", pm))
        # strip materials: hem, [return], wall
        mats = [pm] + ([pm] if ret > 0.0 else []) + ([wm] if depth > 0.0 else [])
        ring[v] = (list(range(i0, i0 + len(pts))), mats)
    if not ring:
        return m
    faces = list(m.faces)
    fmat = list(m.fmat)
    owner = {}
    for fi, f in enumerate(m.faces):
        k = len(f)
        for j in range(k):
            owner[(f[j], f[(j + 1) % k])] = fi
    for a, b in be:
        ra, rb = ring.get(a), ring.get(b)
        fm = m.fmat[owner[(a, b)]]
        if ra and rb and len(ra[0]) == len(rb[0]):
            ia, ib = [a] + ra[0], [b] + rb[0]
            for k in range(len(ra[0])):
                mt = ra[1][k] if ra[1][k] is not None else fm
                faces.append((ib[k], ia[k], ia[k + 1], ib[k + 1]))
                fmat.append(mt)
        elif ra or rb:
            # the flange ends here (or changes profile): close each side with a fan
            if ra:
                ia = [a] + ra[0]
                for k in range(len(ra[0])):
                    faces.append((b, ia[k], ia[k + 1]))
                    fmat.append(ra[1][k] if ra[1][k] is not None else fm)
            if rb:
                ib = [b] + rb[0]
                for k in range(len(rb[0])):
                    faces.append((a, ib[k + 1], ib[k]))
                    fmat.append(rb[1][k] if rb[1][k] is not None else fm)
    V = np.concatenate([m.V, np.array(newV)])
    Nn = np.concatenate([m.N, np.array(newN)])
    C = np.concatenate([m.cls, np.full(len(newV), -1, dtype=np.int32)])
    return Mesh(V, Nn, faces, C, fmat)


def offset(m: Mesh, d: float, flip: bool = True) -> Mesh:
    """Copy of the mesh pushed along -normal by d (inner skin); winding flipped so it faces inward."""
    faces = [tuple(reversed(f)) for f in m.faces] if flip else list(m.faces)
    return Mesh(m.V - m.N * d, -m.N if flip else m.N.copy(), faces, m.cls.copy(), list(m.fmat))


def ribbon(m: Mesh, classes, widths, mat: int, stop=None, end_gap: float = 0.001, max_len: float = 0.07,
           cls_out: int = -1) -> Mesh:
    """A strip that continues the master surface outward from the boundary vertices of the given
    classes (window surrounds, rubber seals). `widths` are distances from the edge for each ring.
    With `stop(ctx)` the strip instead runs until that function turns positive (ring distances
    are then `widths` taken as fractions 0..1 of the free length)."""
    classes = set(classes)
    be = [(a, b) for (a, b) in boundary_edges(m) if int(m.cls[a]) in classes and int(m.cls[b]) in classes]
    if not be:
        return empty()
    nxt, prv = {}, {}
    for a, b in be:
        nxt.setdefault(a, b)
        prv.setdefault(b, a)
    vs = sorted(nxt.keys() | prv.keys())
    idx = {v: i for i, v in enumerate(vs)}
    base = m.V[vs]
    nrm = m.N[vs]
    con = np.zeros_like(base)
    for i, v in enumerate(vs):
        cs = []
        if v in prv:
            cs.append(unit(np.cross(m.V[v] - m.V[prv[v]], nrm[i])))
        if v in nxt:
            cs.append(unit(np.cross(m.V[nxt[v]] - m.V[v], nrm[i])))
        c = unit(np.sum(cs, 0))
        con[i] = c / max(float(np.dot(c, cs[0])), 0.6)
    widths = np.asarray(widths, dtype=np.float64)
    if stop is not None:
        ds = np.linspace(0.002, max_len, 24)
        pts = project(base[:, None, :] + ds[None, :, None] * con[:, None, :], iters=3)
        sv = stop(F.Ctx(pts))
        hit = sv > 0
        first = np.where(hit.any(1), np.argmax(hit, 1), len(ds) - 1)
        r = np.arange(len(vs))
        i0 = np.maximum(first - 1, 0)
        s0, s1 = sv[r, i0], sv[r, first]
        frac = np.where((s1 - s0) > 1e-12, -s0 / (s1 - s0), 1.0)
        length = np.where(first > 0, ds[i0] + np.clip(frac, 0.0, 1.0) * (ds[first] - ds[i0]), ds[0])
        length = np.maximum(length - end_gap, 0.003)
        dist = widths[0] + (length[:, None] - widths[0]) * np.clip((widths[None, :] - widths[0]) / max(widths[-1] - widths[0], 1e-9), 0.0, 1.0)
    else:
        dist = np.broadcast_to(widths[None, :], (len(vs), len(widths)))
    nr = dist.shape[1]
    P = project(base[:, None, :] + dist[:, :, None] * con[:, None, :], iters=3)
    Nn = FM.normal(P)
    V = P.reshape(-1, 3)
    faces = []
    inward = float(widths[-1]) < float(widths[0])
    for a, b in be:
        ia, ib = idx[a], idx[b]
        for k in range(nr - 1):
            q = (ia * nr + k, ia * nr + k + 1, ib * nr + k + 1, ib * nr + k)
            faces.append(tuple(reversed(q)) if inward else q)
    cls = np.full(len(V), -1, dtype=np.int32)
    cls.reshape(len(vs), nr)[:, -1] = cls_out
    return Mesh(V, Nn.reshape(-1, 3), faces, cls, [mat] * len(faces))
