"""Small solid-modelling helpers for the detail parts (numpy only): lofts, revolves, sweeps,
boxes, and an angle-based smooth-shading pass that produces per-vertex normals with hard edges
split - the same thing Blender's 'shade auto smooth' does, but directly into meshkit.Mesh.
"""
from __future__ import annotations

import math

import numpy as np

from .meshkit import Mesh, concat
from .nmath import unit


def face_normals(V, faces):
    N = np.zeros((len(faces), 3))
    for fi, f in enumerate(faces):
        p = V[list(f)]
        q = np.roll(p, -1, axis=0)
        N[fi] = np.array([
            np.sum((p[:, 1] - q[:, 1]) * (p[:, 2] + q[:, 2])),
            np.sum((p[:, 2] - q[:, 2]) * (p[:, 0] + q[:, 0])),
            np.sum((p[:, 0] - q[:, 0]) * (p[:, 1] + q[:, 1])),
        ])
    return N       # length = 2 * area


def shade(V, faces, mat=0, angle: float = 38.0, fmat=None) -> Mesh:
    """Per-vertex normals: faces round a vertex are grouped when their normals are within `angle`
    of each other; each group gets its own copy of the vertex (hard edge) and an area-weighted normal."""
    V = np.asarray(V, dtype=np.float64)
    faces = [tuple(int(i) for i in f) for f in faces]
    FN = face_normals(V, faces)
    FU = unit(FN)
    cos_t = math.cos(math.radians(angle))
    inc = [[] for _ in range(len(V))]
    for fi, f in enumerate(faces):
        for ci, vi in enumerate(f):
            inc[vi].append((fi, ci))
    newV = []
    newN = []
    out_faces = [list(f) for f in faces]
    for vi, lst in enumerate(inc):
        if not lst:
            continue
        groups = []          # each: [sum_normal, [(fi, ci), ...]]
        for fi, ci in lst:
            placed = False
            for g in groups:
                if float(np.dot(unit(g[0]), FU[fi])) >= cos_t:
                    g[0] = g[0] + FN[fi]
                    g[1].append((fi, ci))
                    placed = True
                    break
            if not placed:
                groups.append([FN[fi].copy(), [(fi, ci)]])
        for g in groups:
            idx = len(newV)
            newV.append(V[vi])
            newN.append(unit(g[0]))
            for fi, ci in g[1]:
                out_faces[fi][ci] = idx
    fm = list(fmat) if fmat is not None else [mat] * len(faces)
    return Mesh(np.array(newV), np.array(newN), [tuple(f) for f in out_faces], None, fm)


def superellipse(a: float, b: float, n: float = 2.0, count: int = 24, phase: float = 0.0):
    t = phase + 2.0 * math.pi * np.arange(count) / count
    c, s = np.cos(t), np.sin(t)
    e = 2.0 / n
    return np.stack([a * np.sign(c) * np.abs(c) ** e, b * np.sign(s) * np.abs(s) ** e], 1)


def rounded_rect(w: float, h: float, r: float, seg: int = 3):
    """CCW outline of a w x h rectangle with corner radius r, centred on the origin."""
    r = min(r, w / 2 - 1e-6, h / 2 - 1e-6)
    pts = []
    for cx, cy, a0 in ((w / 2 - r, h / 2 - r, 0.0), (-w / 2 + r, h / 2 - r, 90.0), (-w / 2 + r, -h / 2 + r, 180.0), (w / 2 - r, -h / 2 + r, 270.0)):
        for k in range(seg + 1):
            a = math.radians(a0 + 90.0 * k / seg)
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return np.array(pts)


def place(pts2d, center, u, v):
    """2D outline -> 3D ring: center + x*u + y*v (travel direction of a loft through it is u x v)."""
    pts2d = np.asarray(pts2d, dtype=np.float64)
    return np.asarray(center, dtype=np.float64)[None, :] + pts2d[:, :1] * np.asarray(u)[None, :] + pts2d[:, 1:2] * np.asarray(v)[None, :]


def loft(rings, cap0: bool = True, cap1: bool = True, closed: bool = True):
    """Skin through rings of equal point count (each CCW seen from the end of the loft).
    Returns V, faces with outward normals."""
    k = len(rings[0])
    V = np.concatenate([np.asarray(r, dtype=np.float64) for r in rings], 0)
    faces = []
    lim = k if closed else k - 1
    for i in range(len(rings) - 1):
        a, b = i * k, (i + 1) * k
        for j in range(lim):
            j2 = (j + 1) % k
            faces.append((a + j, a + j2, b + j2, b + j))
    if cap0 and closed:
        faces.append(tuple(range(k - 1, -1, -1)))
    if cap1 and closed:
        base = (len(rings) - 1) * k
        faces.append(tuple(range(base, base + k)))
    return V, faces


def revolve(profile, segs: int = 48, axis: str = "y", closed_profile: bool = False, arc=(0.0, 360.0)):
    """Revolve a (radius, axial) polyline. Faces point outward when the polyline runs clockwise in
    the (axial -> right, radius -> up) half-plane, i.e. up the low-axial side, along +axial at the
    outer radius, and back down. Returns V, faces, and the profile index of each face."""
    prof = np.asarray(profile, dtype=np.float64)
    n = len(prof)
    full = abs(arc[1] - arc[0]) >= 359.999
    na = segs if full else segs + 1
    ang = np.radians(arc[0] + (arc[1] - arc[0]) * np.arange(na) / segs)
    V = np.zeros((na, n, 3))
    ca, sa = np.cos(ang)[:, None], np.sin(ang)[:, None]
    r, y = prof[None, :, 0], prof[None, :, 1]
    if axis == "y":
        V[:, :, 0] = r * ca
        V[:, :, 1] = y
        V[:, :, 2] = r * sa
    elif axis == "x":
        V[:, :, 0] = y
        V[:, :, 1] = r * ca
        V[:, :, 2] = r * sa
    else:
        V[:, :, 0] = r * ca
        V[:, :, 1] = r * sa
        V[:, :, 2] = y
    faces = []
    pidx = []
    last = n if closed_profile else n - 1
    for k in range(segs):
        k2 = (k + 1) % na
        for i in range(last):
            i2 = (i + 1) % n
            if axis == "y":
                faces.append((k * n + i, k * n + i2, k2 * n + i2, k2 * n + i))
            else:
                faces.append((k * n + i, k2 * n + i, k2 * n + i2, k * n + i2))
            pidx.append(i)
    return V.reshape(-1, 3), faces, pidx


def box(center, size, rot=None):
    c = np.asarray(center, dtype=np.float64)
    h = np.asarray(size, dtype=np.float64) / 2.0
    corners = np.array([[sx, sy, sz] for sz in (-1, 1) for sy in (-1, 1) for sx in (-1, 1)], dtype=np.float64) * h
    if rot is not None:
        corners = corners @ np.asarray(rot, dtype=np.float64).T
    V = corners + c
    faces = [(0, 2, 3, 1), (4, 5, 7, 6), (0, 1, 5, 4), (2, 6, 7, 3), (0, 4, 6, 2), (1, 3, 7, 5)]
    return V, faces


def sweep(path, section, up=(0.0, 0.0, 1.0), cap: bool = True, normals=None, scale=None):
    """Sweep a 2D section (CCW, x = 'side', y = 'up') along a 3D polyline.
    `normals` (per path point) replaces the fixed up vector to make the section follow a surface."""
    path = np.asarray(path, dtype=np.float64)
    n = len(path)
    tang = np.zeros_like(path)
    tang[1:-1] = path[2:] - path[:-2]
    tang[0] = path[1] - path[0]
    tang[-1] = path[-1] - path[-2]
    tang = unit(tang)
    rings = []
    for i in range(n):
        upv = np.asarray(up if normals is None else normals[i], dtype=np.float64)
        side = unit(np.cross(upv, tang[i]))
        upo = unit(np.cross(tang[i], side))
        sec = np.asarray(section, dtype=np.float64) * (1.0 if scale is None else scale[i])
        # travel direction = side x upo = tang
        rings.append(place(sec, path[i], side, upo))
    return loft(rings, cap, cap)


def tube(path, radius, sides: int = 10, cap: bool = True, up=(0.0, 0.0, 1.0)):
    sec = superellipse(radius, radius, 2.0, sides)
    return sweep(path, sec, up, cap)


def transform(m: Mesh, M4) -> Mesh:
    M4 = np.asarray(M4, dtype=np.float64)
    R = M4[:3, :3]
    V = m.V @ R.T + M4[:3, 3]
    N = unit(m.N @ np.linalg.inv(R))          # inverse-transpose applied to row vectors
    faces = m.faces
    if np.linalg.det(R) < 0:
        faces = [tuple(reversed(f)) for f in faces]
    return Mesh(V, N, list(faces), m.cls.copy(), list(m.fmat))


def translate(m: Mesh, d) -> Mesh:
    return Mesh(m.V + np.asarray(d, dtype=np.float64), m.N.copy(), list(m.faces), m.cls.copy(), list(m.fmat))


def rot_x(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]], dtype=np.float64)


def rot_y(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=np.float64)


def rot_z(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]], dtype=np.float64)


def mat4(R=None, t=(0, 0, 0)):
    M = np.eye(4)
    if R is not None:
        M[:3, :3] = R
    M[:3, 3] = t
    return M


def mirror_y(m: Mesh) -> Mesh:
    s = np.array([1.0, -1.0, 1.0])
    return Mesh(m.V * s, m.N * s, [tuple(reversed(f)) for f in m.faces], m.cls.copy(), list(m.fmat))


def both_sides(m: Mesh) -> Mesh:
    return concat([m, mirror_y(m)])


def frame_from_normal(n, hint=(0.0, 0.0, 1.0)):
    """Orthonormal frame (u, v, n) with v as close as possible to `hint`."""
    n = unit(np.asarray(n, dtype=np.float64))
    u = np.cross(np.asarray(hint, dtype=np.float64), n)
    if np.linalg.norm(u) < 1e-6:
        u = np.cross(np.array([1.0, 0.0, 0.0]), n)
    u = unit(u)
    v = np.cross(n, u)
    return u, v, n


def signed_volume(V, faces) -> float:
    V = np.asarray(V, dtype=np.float64)
    c = V.mean(0)
    vol = 0.0
    for f in faces:
        p0 = V[f[0]] - c
        for k in range(1, len(f) - 1):
            vol += float(np.dot(p0, np.cross(V[f[k]] - c, V[f[k + 1]] - c)))
    return vol / 6.0


def solid(V, faces, mat=0, angle: float = 38.0, fmat=None) -> Mesh:
    """shade() for a closed solid whose winding is not known: faces are turned outward first."""
    faces = [tuple(int(i) for i in f) for f in faces]
    if signed_volume(V, faces) < 0.0:
        faces = [tuple(reversed(f)) for f in faces]
    return shade(V, faces, mat, angle, fmat)


def facing(V, faces, direction, mat=0, angle: float = 38.0, fmat=None) -> Mesh:
    """shade() for an open sheet: faces are turned so that their mean normal points along `direction`."""
    V = np.asarray(V, dtype=np.float64)
    faces = [tuple(int(i) for i in f) for f in faces]
    n = face_normals(V, faces).sum(0)
    if float(np.dot(n, np.asarray(direction, dtype=np.float64))) < 0.0:
        faces = [tuple(reversed(f)) for f in faces]
    return shade(V, faces, mat, angle, fmat)


def polyline_resample(P, n: int):
    """n points evenly spaced by arc length along a polyline."""
    P = np.asarray(P, dtype=np.float64)
    d = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))]
    t = np.linspace(0.0, d[-1], n)
    return np.stack([np.interp(t, d, P[:, k]) for k in range(P.shape[1])], 1)
