"""
Geometry helpers for adapt_m4.py: a "part" is plain numpy data (positions, normals, texture coordinates, triangles)
in the vehicle frame (+X forward, +Y left, +Z up, metres). Nothing here needs Blender.
"""
import math

import numpy as np


class Part:
    __slots__ = ('name', 'path', 'kmat', 'pos', 'nrm', 'uv', 'idx')

    def __init__(self, name, pos, nrm, uv, idx, path='', kmat=''):
        self.name = name
        self.path = path
        self.kmat = kmat
        self.pos = np.asarray(pos, np.float64)
        self.nrm = np.asarray(nrm, np.float64)
        self.uv = None if uv is None else np.asarray(uv, np.float64)
        self.idx = np.asarray(idx, np.int64).reshape(-1, 3)

    @property
    def tris(self):
        return len(self.idx)

    def copy(self, name=None):
        return Part(name or self.name, self.pos.copy(), self.nrm.copy(), None if self.uv is None else self.uv.copy(), self.idx.copy(), self.path, self.kmat)

    def bounds(self):
        return self.pos.min(0), self.pos.max(0)

    def centre(self):
        lo, hi = self.bounds()
        return (lo + hi) / 2


def concat(parts, name='merged'):
    parts = [p for p in parts if p is not None and p.tris > 0]
    if not parts:
        return None
    pos, nrm, uv, idx = [], [], [], []
    off = 0
    with_uv = all(p.uv is not None for p in parts)
    for p in parts:
        pos.append(p.pos)
        nrm.append(p.nrm)
        if with_uv:
            uv.append(p.uv)
        idx.append(p.idx + off)
        off += len(p.pos)
    return Part(name, np.concatenate(pos), np.concatenate(nrm), np.concatenate(uv) if with_uv else None, np.concatenate(idx), parts[0].path, parts[0].kmat)


def compact(part, face_mask=None, name=None):
    """The part restricted to the faces of face_mask, with unused vertices dropped."""
    idx = part.idx if face_mask is None else part.idx[face_mask]
    used = np.unique(idx)
    remap = np.full(len(part.pos), -1, np.int64)
    remap[used] = np.arange(len(used))
    return Part(name or part.name, part.pos[used], part.nrm[used], None if part.uv is None else part.uv[used], remap[idx], part.path, part.kmat)


def weld_ids(pos, tol=2e-5):
    """An id per vertex that is equal for vertices at the same place (to within tol)."""
    q = np.round(pos / tol).astype(np.int64)
    _, ids = np.unique(q, axis=0, return_inverse=True)
    return ids.ravel()


def face_components(part, tol=2e-5, join_distance=0.0):
    """Connected components of the triangles (vertices at the same place count as one). Returns a label per face."""
    ids = weld_ids(part.pos, tol)
    f = ids[part.idx]
    n = int(ids.max()) + 1 if len(ids) else 0
    parent = np.arange(n)

    def find(a):
        root = a
        while parent[root] != root:
            root = parent[root]
        while parent[a] != root:
            parent[a], a = root, parent[a]
        return root

    for a, b, c in f:
        ra, rb, rc = find(a), find(b), find(c)
        if ra != rb:
            parent[rb] = ra
        ra = find(a)
        if ra != rc:
            parent[rc] = ra
    roots = np.array([find(int(v)) for v in f[:, 0]])
    _, labels = np.unique(roots, return_inverse=True)
    labels = labels.ravel()
    if join_distance > 0:
        # merge components whose bounding boxes come within join_distance of each other
        k = int(labels.max()) + 1
        boxes = []
        for i in range(k):
            pts = part.pos[np.unique(part.idx[labels == i])]
            boxes.append((pts.min(0) - join_distance / 2, pts.max(0) + join_distance / 2))
        group = list(range(k))

        def gfind(a):
            while group[a] != a:
                a = group[a]
            return a

        for i in range(k):
            for j in range(i + 1, k):
                if np.all(boxes[i][0] <= boxes[j][1]) and np.all(boxes[j][0] <= boxes[i][1]):
                    gi, gj = gfind(i), gfind(j)
                    if gi != gj:
                        group[gj] = gi
        final = np.array([gfind(i) for i in range(k)])
        _, final = np.unique(final, return_inverse=True)
        labels = final.ravel()[labels]
    return labels


def split_components(part, join_distance=0.0):
    labels = face_components(part, join_distance=join_distance)
    return [compact(part, labels == i, f'{part.name}_{i}') for i in range(int(labels.max()) + 1)] if len(labels) else []


def transform(part, A, t):
    """p' = A p + t; normals by the inverse transpose. A is 3x3 (column-vector convention)."""
    A = np.asarray(A, np.float64)
    part.pos = part.pos @ A.T + np.asarray(t, np.float64)
    n = part.nrm @ np.linalg.inv(A)
    ln = np.linalg.norm(n, axis=1, keepdims=True)
    part.nrm = n / np.where(ln < 1e-12, 1.0, ln)
    if np.linalg.det(A) < 0:
        part.idx = part.idx[:, [0, 2, 1]]
    return part


def flip(part):
    part.idx = part.idx[:, [0, 2, 1]]
    part.nrm = -part.nrm
    return part


def smooth_normals(pos, idx, crease_deg=None, tol=2e-5):
    """Area-weighted vertex normals, shared by vertices at the same place. With crease_deg, a face only
    contributes to a vertex normal when it is within that angle of the vertex's own face (hard edges stay hard);
    the result is then per corner, so the function returns new arrays (pos, nrm, idx, source vertex per new vertex)."""
    ids = weld_ids(pos, tol)
    a, b, c = pos[idx[:, 0]], pos[idx[:, 1]], pos[idx[:, 2]]
    fn = np.cross(b - a, c - a)
    if crease_deg is None:
        acc = np.zeros((int(ids.max()) + 1, 3))
        for k in range(3):
            np.add.at(acc, ids[idx[:, k]], fn)
        n = acc[ids]
        ln = np.linalg.norm(n, axis=1, keepdims=True)
        return n / np.where(ln < 1e-20, 1.0, ln)
    raise NotImplementedError


def face_area(part):
    a, b, c = part.pos[part.idx[:, 0]], part.pos[part.idx[:, 1]], part.pos[part.idx[:, 2]]
    return 0.5 * np.linalg.norm(np.cross(b - a, c - a), axis=1)


def lathe(profile, segments, axis_origin=(0.0, 0.0, 0.0)):
    """Surface of revolution about the Y axis (the axle). profile: list of (y, r) from the inboard bead round the
    outside to the outboard bead; the surface faces away from the axis side the profile winds round. Returns a Part
    with smooth normals (hard where consecutive profile points are flagged by a repeated point)."""
    prof = np.asarray(profile, np.float64)
    m = len(prof)
    ang = np.linspace(0.0, 2 * math.pi, segments, endpoint=False)
    ca, sa = np.cos(ang), np.sin(ang)
    pos = np.zeros((m * segments, 3))
    for j in range(m):
        y, r = prof[j]
        pos[j * segments:(j + 1) * segments] = np.stack([r * ca, np.full(segments, y), r * sa], 1)
    idx = []
    for j in range(m - 1):
        if np.allclose(prof[j], prof[j + 1]):
            continue  # a repeated point: a hard edge, no faces between the two copies
        for s in range(segments):
            s2 = (s + 1) % segments
            a, b = j * segments + s, j * segments + s2
            c, d = (j + 1) * segments + s, (j + 1) * segments + s2
            idx.append((a, c, b))
            idx.append((b, c, d))
    idx = np.asarray(idx, np.int64)
    # analytic normals: perpendicular to the profile tangent, in the (radial, y) plane
    nrm = np.zeros_like(pos)
    for j in range(m):
        lo = j - 1 if j > 0 and not np.allclose(prof[j], prof[j - 1]) else j
        hi = j + 1 if j < m - 1 and not np.allclose(prof[j], prof[j + 1]) else j
        if lo == hi:
            lo, hi = max(0, j - 1), min(m - 1, j + 1)
        ty, tr = prof[hi][0] - prof[lo][0], prof[hi][1] - prof[lo][1]
        ny, nr = -tr, ty            # rotate the tangent by +90 degrees in the (y, r) plane
        ln = math.hypot(ny, nr) or 1.0
        ny, nr = ny / ln, nr / ln
        nrm[j * segments:(j + 1) * segments] = np.stack([nr * ca, np.full(segments, ny), nr * sa], 1)
    part = Part('lathe', pos + np.asarray(axis_origin), nrm, None, idx)
    # make the winding agree with the normals
    a, b, c = part.pos[idx[:, 0]], part.pos[idx[:, 1]], part.pos[idx[:, 2]]
    fn = np.cross(b - a, c - a)
    vn = part.nrm[idx[:, 0]] + part.nrm[idx[:, 1]] + part.nrm[idx[:, 2]]
    if float(np.einsum('ij,ij->i', fn, vn).sum()) < 0:
        part.idx = part.idx[:, [0, 2, 1]]
    return part


def tyre_profile(R, W, rim_r, rim_w, tread_w=None):
    """Half cross-section of a low-profile road tyre as (offset from the centre plane, radius) points, outboard
    side, from the bead up to the centre of the tread. R: outer radius, W: section width, rim_r: radius of the rim
    flange's edge, rim_w: width over the rim flanges."""
    tread_w = tread_w or 0.84 * W
    h = R - rim_r                     # visible sidewall height
    hw, tw, rw = W / 2, tread_w / 2, rim_w / 2
    pts = [
        (rw - 0.010, rim_r - 0.010),              # bead, hidden behind the flange
        (rw - 0.004, rim_r - 0.002),
        (rw + 0.001, rim_r + 0.004),              # rim protector: stands just proud of the flange
        (max(rw + 0.003, hw - 0.004), rim_r + 0.016),
        (hw - 0.001, rim_r + 0.30 * h),
        (hw, rim_r + 0.46 * h),                   # widest point
        (hw - 0.0015, rim_r + 0.62 * h),
        (hw - 0.006, rim_r + 0.76 * h),
    ]
    # shoulder: a quarter-ellipse from the upper sidewall round to the tread edge
    x0, r0 = hw - 0.006, rim_r + 0.76 * h
    x1, r1 = tw, R - 0.0035
    for k in range(1, 7):
        t = k / 7 * math.pi / 2
        pts.append((x1 + (x0 - x1) * math.cos(t), r0 + (r1 - r0) * math.sin(t)))
    pts.append((tw, R - 0.0035))
    # tread: a shallow crown
    for k in (0.75, 0.5, 0.25, 0.0):
        pts.append((tw * k, R - 0.0035 * k * k))
    return pts


def make_tyre(R, W, rim_r, rim_w, segments=96):
    half = tyre_profile(R, W, rim_r, rim_w)
    full = [(-x, r) for x, r in half] + [(x, r) for x, r in reversed(half[:-1])]   # inboard bead -> tread -> outboard bead
    part = lathe(full, segments)
    part.name = 'tyre'
    return part


def disc_ring(r_in, r_out, y, segments, facing):
    """A flat annulus at lateral position y, facing +y (facing=1) or -y, with texture coordinates in metres."""
    ang = np.linspace(0.0, 2 * math.pi, segments, endpoint=False)
    ca, sa = np.cos(ang), np.sin(ang)
    pos = np.concatenate([np.stack([r_in * ca, np.full(segments, y), r_in * sa], 1), np.stack([r_out * ca, np.full(segments, y), r_out * sa], 1)])
    nrm = np.tile([0.0, float(facing), 0.0], (2 * segments, 1))
    idx = []
    for s in range(segments):
        s2 = (s + 1) % segments
        a, b, c, d = s, s2, segments + s, segments + s2
        idx += [(a, c, b), (b, c, d)] if facing < 0 else [(a, b, c), (b, d, c)]
    part = Part('ring', pos, nrm, np.stack([pos[:, 0], pos[:, 2]], 1), np.asarray(idx))
    a, b, c = part.pos[part.idx[:, 0]], part.pos[part.idx[:, 1]], part.pos[part.idx[:, 2]]
    if float((np.cross(b - a, c - a)[:, 1]).sum()) * facing < 0:
        part.idx = part.idx[:, [0, 2, 1]]
    return part


def quad(centre, right, up, half_w, half_h, name='quad'):
    """A rectangle facing right x up, with texture coordinates 0..1 (u along right, v along up)."""
    c, r, u = np.asarray(centre, float), np.asarray(right, float), np.asarray(up, float)
    r, u = r / np.linalg.norm(r), u / np.linalg.norm(u)
    n = np.cross(r, u)
    pos = np.array([c - r * half_w - u * half_h, c + r * half_w - u * half_h, c + r * half_w + u * half_h, c - r * half_w + u * half_h])
    return Part(name, pos, np.tile(n, (4, 1)), np.array([[0, 0], [1, 0], [1, 1], [0, 1.0]]), np.array([[0, 1, 2], [0, 2, 3]]))


def polar_subdivide(part, axis=1, min_radius=0.01):
    """Every triangle becomes four. A new edge point takes the mean radius and the mean angle of its two ends about
    the part's axle (the local axis `axis` through the origin), so a coarse ring of revolution gets rounder instead
    of staying the same polygon with more triangles. Points near the axle are joined straight."""
    a, b = [i for i in range(3) if i != axis]
    pos, nrm, uv = [p for p in part.pos], [n for n in part.nrm], (None if part.uv is None else [t for t in part.uv])
    made = {}

    def mid(i, j):
        key = (i, j) if i < j else (j, i)
        if key in made:
            return made[key]
        pi_, pj = part.pos[i], part.pos[j]
        p = (pi_ + pj) / 2
        ri, rj = math.hypot(pi_[a], pi_[b]), math.hypot(pj[a], pj[b])
        if ri > min_radius and rj > min_radius:
            ai, aj = math.atan2(pi_[b], pi_[a]), math.atan2(pj[b], pj[a])
            ang = ai + ((aj - ai + math.pi) % (2 * math.pi) - math.pi) / 2
            r = (ri + rj) / 2
            p[a], p[b] = r * math.cos(ang), r * math.sin(ang)
        n = part.nrm[i] + part.nrm[j]
        ln = float(np.linalg.norm(n))
        pos.append(p)
        nrm.append(n / ln if ln > 1e-12 else part.nrm[i])
        if uv is not None:
            uv.append((part.uv[i] + part.uv[j]) / 2)
        made[key] = len(pos) - 1
        return made[key]

    idx = []
    for i, j, k in part.idx.tolist():
        ij, jk, ki = mid(i, j), mid(j, k), mid(k, i)
        idx += [(i, ij, ki), (ij, j, jk), (ki, jk, k), (ij, jk, ki)]
    return Part(part.name, np.array(pos), np.array(nrm), None if uv is None else np.array(uv), np.array(idx, np.int64), part.path, part.kmat)
