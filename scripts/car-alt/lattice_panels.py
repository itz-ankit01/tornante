"""
Replaces a thin 3D lattice (a wire-mesh grille) by one smooth panel per lattice island.

Used by adapt_alt.py inside Blender (numpy + mathutils only). Method: fit a plane to the island, rasterise the
lattice onto it, close the lattice's holes (dilate, erode), grow the outline a little so the panel tucks under
the surrounding bodywork, trace the outline with marching squares, and triangulate outline + interior grid
points (constrained Delaunay). Heights come from the lattice itself, so the panel follows its curvature.
Texture coordinates are the plane coordinates in metres.
"""
import math
import numpy as np


def _dilate(mask, r):
    out = mask.copy()
    for _ in range(r):
        m = out.copy()
        m[1:, :] |= out[:-1, :]
        m[:-1, :] |= out[1:, :]
        m[:, 1:] |= out[:, :-1]
        m[:, :-1] |= out[:, 1:]
        # diagonals every other step make the structuring element rounder (octagon)
        if _ % 2 == 1:
            m[1:, 1:] |= out[:-1, :-1]
            m[:-1, :-1] |= out[1:, 1:]
            m[1:, :-1] |= out[:-1, 1:]
            m[:-1, 1:] |= out[1:, :-1]
        out = m
    return out


def _erode(mask, r):
    return ~_dilate(~mask, r)


def _blur(a, passes=2):
    a = a.astype(np.float64)
    for _ in range(passes):
        b = a.copy()
        b[1:, :] += a[:-1, :]
        b[:-1, :] += a[1:, :]
        b[1:-1, :] /= 3.0
        b[0, :] /= 2.0
        b[-1, :] /= 2.0
        c = b.copy()
        c[:, 1:] += b[:, :-1]
        c[:, :-1] += b[:, 1:]
        c[:, 1:-1] /= 3.0
        c[:, 0] /= 2.0
        c[:, -1] /= 2.0
        a = c
    return a


def _contours(f, level=0.5):
    """Marching squares on the scalar grid f[i, j] (i along u, j along v). Returns closed loops of (i, j) float points."""
    ni, nj = f.shape
    segs = {}

    def lerp(a, b, fa, fb):
        t = (level - fa) / (fb - fa)
        return (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))

    inside = f >= level
    for i in range(ni - 1):
        row = inside[i:i + 2]
        if not row.any() or row.all():
            continue
        for j in range(nj - 1):
            c = (inside[i, j], inside[i + 1, j], inside[i + 1, j + 1], inside[i, j + 1])
            code = c[0] | (c[1] << 1) | (c[2] << 2) | (c[3] << 3)
            if code == 0 or code == 15:
                continue
            P = ((i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1))
            F = (f[i, j], f[i + 1, j], f[i + 1, j + 1], f[i, j + 1])
            E = {}
            for e, (a, b) in enumerate(((0, 1), (1, 2), (2, 3), (3, 0))):
                if c[a] != c[b]:
                    E[e] = lerp(P[a], P[b], F[a], F[b])
            # segments keep the inside on their left
            table = {1: [(3, 0)], 2: [(0, 1)], 3: [(3, 1)], 4: [(1, 2)], 5: [(3, 0), (1, 2)], 6: [(0, 2)], 7: [(3, 2)],
                     8: [(2, 3)], 9: [(2, 0)], 10: [(0, 1), (2, 3)], 11: [(2, 1)], 12: [(1, 3)], 13: [(1, 0)], 14: [(0, 3)]}
            for a, b in table[code]:
                pa, pb = E[a], E[b]
                ka = (round(pa[0] * 4096), round(pa[1] * 4096))
                kb = (round(pb[0] * 4096), round(pb[1] * 4096))
                if ka != kb:
                    segs[ka] = (pa, kb)
    loops = []
    while segs:
        k0 = next(iter(segs))
        loop = []
        k = k0
        while k in segs:
            p, nk = segs.pop(k)
            loop.append(p)
            k = nk
        if k == k0 and len(loop) >= 3:
            loops.append(np.array(loop))
    return loops


def _simplify(loop, tol):
    """Douglas-Peucker on a closed loop."""
    n = len(loop)
    if n < 8:
        return loop
    # split at the two farthest-apart points
    a = 0
    b = int(np.argmax(np.linalg.norm(loop - loop[0], axis=1)))

    def dp(pts):
        if len(pts) < 3:
            return pts[:1]
        s, e = pts[0], pts[-1]
        d = e - s
        ln = np.linalg.norm(d)
        if ln < 1e-12:
            dist = np.linalg.norm(pts - s, axis=1)
        else:
            dist = np.abs((pts[:, 0] - s[0]) * d[1] - (pts[:, 1] - s[1]) * d[0]) / ln
        i = int(np.argmax(dist))
        if dist[i] > tol:
            return np.concatenate([dp(pts[:i + 1]), dp(pts[i:])])
        return pts[:1]

    first = dp(loop[a:b + 1])
    second = dp(np.concatenate([loop[b:], loop[:1]]))
    return np.concatenate([first, second])


def _area(loop):
    x, y = loop[:, 0], loop[:, 1]
    return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))


def _inside(poly, pts):
    x, y = pts[:, 0], pts[:, 1]
    inside = np.zeros(len(pts), bool)
    xj, yj = poly[-1]
    for xi, yi in poly:
        hit = ((yi > y) != (yj > y)) & (x < (xj - xi) * (y - yi) / (yj - yi + 1e-30) + xi)
        inside ^= hit
        xj, yj = xi, yi
    return inside


def _dist_to_poly(poly, pts):
    best = np.full(len(pts), 1e9)
    a = poly
    b = np.roll(poly, -1, axis=0)
    for s, e in zip(a, b):
        d = e - s
        t = np.clip(((pts - s) @ d) / max(float(d @ d), 1e-18), 0, 1)
        q = s + t[:, None] * d
        best = np.minimum(best, np.linalg.norm(pts - q, axis=1))
    return best


def lattice_panel(co, sample_pts, outward_hint, cell=0.004, close=0.022, grow=0.008, back=0.004, grid=0.03, up=(0.0, 0.0, 1.0), log=None):
    """co: lattice vertices (n,3); sample_pts: points on the lattice surface (vertices + face/edge samples).
    Returns (verts (m,3), tris (k,3), uv (m,2), normal) for a single smooth panel, or None."""
    from mathutils.geometry import delaunay_2d_cdt
    from mathutils import Vector
    c = co.mean(0)
    _, s, vt = np.linalg.svd(co - c, full_matrices=False)
    n = vt[2]
    upv = np.array(up, dtype=np.float64)
    if abs(float(n @ upv)) > 0.75:  # a deck: seen from above
        if float(n @ upv) < 0:
            n = -n
    elif float(n @ outward_hint) < 0:
        n = -n
    e1 = np.cross(upv, n)
    if np.linalg.norm(e1) < 0.3:  # a horizontal panel: rows run across the car
        e1 = np.cross(n, np.array([1.0, 0.0, 0.0]))
    e1 /= np.linalg.norm(e1)
    e2 = np.cross(n, e1)
    P = sample_pts - c
    u, v, w = P @ e1, P @ e2, P @ n
    pad = close + grow + 6 * cell
    u0, v0 = u.min() - pad, v.min() - pad
    ni = int(math.ceil((u.max() + pad - u0) / cell)) + 1
    nj = int(math.ceil((v.max() + pad - v0) / cell)) + 1
    iu = np.clip(np.round((u - u0) / cell).astype(int), 0, ni - 1)
    jv = np.clip(np.round((v - v0) / cell).astype(int), 0, nj - 1)
    occ = np.zeros((ni, nj), bool)
    occ[iu, jv] = True
    r = max(1, int(round(close / cell)))
    closed = _erode(_dilate(occ, r), r)
    closed = _dilate(closed, max(0, int(round(grow / cell))))
    field = _blur(closed, 2)
    loops = _contours(field, 0.5)
    # outer boundaries only: this marching-squares table walks them clockwise (negative area); holes come out positive
    loops = [lp[::-1] for lp in loops if _area(lp) < 0]
    if not loops:
        return None
    # height field: mean of the lattice per cell, filled and smoothed by normalised convolution
    hsum = np.zeros((ni, nj))
    hcnt = np.zeros((ni, nj))
    np.add.at(hsum, (iu, jv), w)
    np.add.at(hcnt, (iu, jv), 1.0)
    for _ in range(3 * r + 6):
        hs = _blur(hsum, 1)
        hc = _blur(hcnt, 1)
        keep = hcnt > 0
        hsum = np.where(keep, hsum, hs)
        hcnt = np.where(keep, hcnt, hc)
    hs = _blur(hsum, 3)
    hc = _blur(hcnt, 3)
    height = hs / np.maximum(hc, 1e-9)

    def sample_h(pi, pj):
        i0 = np.clip(np.floor(pi).astype(int), 0, ni - 2)
        j0 = np.clip(np.floor(pj).astype(int), 0, nj - 2)
        fi = np.clip(pi - i0, 0, 1)
        fj = np.clip(pj - j0, 0, 1)
        return (height[i0, j0] * (1 - fi) * (1 - fj) + height[i0 + 1, j0] * fi * (1 - fj)
                + height[i0, j0 + 1] * (1 - fi) * fj + height[i0 + 1, j0 + 1] * fi * fj)

    verts, tris, uvs = [], [], []
    for lp in sorted(loops, key=_area, reverse=True):
        if _area(lp) * cell * cell < 4e-4:  # ignore specks under 4 cm2
            continue
        lp = _simplify(lp, 0.0012 / cell)
        if len(lp) < 3:
            continue
        # interior points on a grid, away from the outline
        g = grid / cell
        lo, hi = lp.min(0), lp.max(0)
        gi = np.arange(lo[0] + g * 0.5, hi[0], g)
        gj = np.arange(lo[1] + g * 0.5, hi[1], g)
        if len(gi) and len(gj):
            G = np.array([(a, b) for a in gi for b in gj])
            G = G[_inside(lp, G)]
            if len(G):
                G = G[_dist_to_poly(lp, G) > 0.45 * g]
        else:
            G = np.zeros((0, 2))
        # densify long outline edges so that the panel follows the curvature along its border too
        dense = []
        for a, b in zip(lp, np.roll(lp, -1, axis=0)):
            k = max(1, int(math.ceil(np.linalg.norm(b - a) / (1.2 * g))))
            for t in range(k):
                dense.append(a + (b - a) * t / k)
        lp = np.array(dense)
        pts = np.concatenate([lp, G]) if len(G) else lp
        res = delaunay_2d_cdt([Vector((float(a), float(b))) for a, b in pts], [], [list(range(len(lp)))], 1, 1e-7)
        ov, _, of = res[0], res[1], res[2]
        ov = np.array([[q.x, q.y] for q in ov])
        base = len(verts)
        hh = sample_h(ov[:, 0], ov[:, 1]) - back
        uu = u0 + ov[:, 0] * cell
        vv = v0 + ov[:, 1] * cell
        for a, b, h in zip(uu, vv, hh):
            verts.append(c + a * e1 + b * e2 + h * n)
            uvs.append((a, b))
        for f in of:
            if len(f) < 3:
                continue
            for k in range(1, len(f) - 1):
                tris.append((base + f[0], base + f[k], base + f[k + 1]))
    if not tris:
        return None
    verts = np.array(verts)
    tris = np.array(tris, dtype=np.int64)
    # wind every triangle to face the outward normal
    fn = np.cross(verts[tris[:, 1]] - verts[tris[:, 0]], verts[tris[:, 2]] - verts[tris[:, 0]])
    flip = (fn @ n) < 0
    tris[flip] = tris[flip][:, [0, 2, 1]]
    return verts, tris, np.array(uvs), n
