"""Geometry helpers for the Strada car build (Blender 5.3, bpy + bmesh).

Blender frame used by every car script: +X forward, +Y left, +Z up, metres, ground at z = 0.
The glTF exporter (export_yup) maps it to the game's vehicle frame: +X forward, +Y up, +Z right.

Surfaces are built as lofted control cages (rings of points at stations along an axis),
then smoothed with Catmull-Clark subdivision, which gives clean, continuous reflections on
clear-coat paint. Booleans cut wheel arches, intakes and the cockpit opening afterwards.
"""
from __future__ import annotations

import math
from typing import Callable, Iterable, Sequence

import bmesh
import bpy
from mathutils import Matrix, Vector

Vec2 = tuple[float, float]
Vec3 = tuple[float, float, float]


# --------------------------------------------------------------------------------------
# 1D / 2D interpolation
# --------------------------------------------------------------------------------------
class Pchip:
    """Monotone cubic Hermite interpolation (Fritsch-Carlson): smooth, no overshoot."""

    def __init__(self, xs: Sequence[float], ys: Sequence[float]):
        pairs = sorted(zip(xs, ys))
        self.x = [p[0] for p in pairs]
        self.y = [p[1] for p in pairs]
        n = len(self.x)
        if n < 2:
            raise ValueError("Pchip needs at least two points")
        h = [self.x[i + 1] - self.x[i] for i in range(n - 1)]
        d = [(self.y[i + 1] - self.y[i]) / h[i] for i in range(n - 1)]
        m = [0.0] * n
        m[0] = d[0]
        m[-1] = d[-1]
        for i in range(1, n - 1):
            if d[i - 1] * d[i] <= 0.0:
                m[i] = 0.0
            else:
                w1 = 2.0 * h[i] + h[i - 1]
                w2 = h[i] + 2.0 * h[i - 1]
                m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
        self.h, self.m = h, m

    def __call__(self, x: float) -> float:
        xs, ys, m, h = self.x, self.y, self.m, self.h
        if x <= xs[0]:
            return ys[0]
        if x >= xs[-1]:
            return ys[-1]
        lo, hi = 0, len(xs) - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if xs[mid] <= x:
                lo = mid
            else:
                hi = mid
        t = (x - xs[lo]) / h[lo]
        t2, t3 = t * t, t * t * t
        return ((2 * t3 - 3 * t2 + 1) * ys[lo] + (t3 - 2 * t2 + t) * h[lo] * m[lo]
                + (-2 * t3 + 3 * t2) * ys[hi] + (t3 - t2) * h[lo] * m[hi])


def _cr_point(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: float, alpha: float = 0.5) -> Vec2:
    """Centripetal Catmull-Rom point between p1 and p2 (t in [0, 1])."""

    def knot(ti: float, a: Vec2, b: Vec2) -> float:
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        return ti + max(d, 1e-6) ** alpha

    t0 = 0.0
    t1 = knot(t0, p0, p1)
    t2 = knot(t1, p1, p2)
    t3 = knot(t2, p2, p3)
    tt = t1 + (t2 - t1) * t

    def lerp(a: Vec2, b: Vec2, ta: float, tb: float) -> Vec2:
        wa = (tb - tt) / (tb - ta)
        wb = (tt - ta) / (tb - ta)
        return (wa * a[0] + wb * b[0], wa * a[1] + wb * b[1])

    a1 = lerp(p0, p1, t0, t1)
    a2 = lerp(p1, p2, t1, t2)
    a3 = lerp(p2, p3, t2, t3)
    b1 = lerp(a1, a2, t0, t2)
    b2 = lerp(a2, a3, t1, t3)
    return lerp(b1, b2, t1, t2)


def sample_chain(ctrl: Sequence[Vec2], counts: Sequence[int], ghost_start: Vec2, ghost_end: Vec2) -> list[Vec2]:
    """Sample a Catmull-Rom chain through ctrl, `counts[i]` samples on segment i, last point included."""
    if len(counts) != len(ctrl) - 1:
        raise ValueError("counts must have len(ctrl) - 1 entries")
    pts = [ghost_start, *ctrl, ghost_end]
    out: list[Vec2] = []
    for s, n in enumerate(counts):
        for k in range(n):
            out.append(_cr_point(pts[s], pts[s + 1], pts[s + 2], pts[s + 3], k / n))
    out.append(tuple(ctrl[-1]))  # type: ignore[arg-type]
    return out


def symmetric_half_profile(ctrl: Sequence[Vec2], counts: Sequence[int]) -> list[Vec2]:
    """Half cross-section (u >= 0 lateral, v height) from bottom centre to top centre.

    Ghost points mirror the neighbours across u = 0, so the full ring is tangent-continuous
    across the symmetry plane.
    """
    g0 = (-ctrl[1][0], ctrl[1][1])
    g1 = (-ctrl[-2][0], ctrl[-2][1])
    return sample_chain(ctrl, counts, g0, g1)


def mirror_ring(x: float, half: Sequence[Vec2], y0: float = 0.0) -> list[Vec3]:
    """Full closed ring at station x from a half profile; +u goes to +Y (left)."""
    left = [(x, y0 + u, v) for (u, v) in half]
    right = [(x, y0 - u, v) for (u, v) in reversed(half[1:-1])]
    return left + right


def half_index(j: int, half_len: int) -> int:
    """Map a ring index of mirror_ring() back to its half-profile index."""
    s = half_len - 1
    return j if j <= s else 2 * s - j


def superellipse_ring(x: float, cy: float, cz: float, a: float, b_up: float, b_down: float,
                      n_up: float, n_down: float, npts: int, a_down: float | None = None) -> list[Vec3]:
    """Ring around (cy, cz) in the YZ plane, starting at the bottom and going through +Y first."""
    a_dn = a if a_down is None else a_down
    ring: list[Vec3] = []
    for k in range(npts):
        th = -math.pi / 2 + 2 * math.pi * k / npts
        c, s = math.cos(th), math.sin(th)
        if s >= 0:
            ex, b, aa = 2.0 / n_up, b_up, a
        else:
            ex, b, aa = 2.0 / n_down, b_down, a_dn
        y = cy + aa * math.copysign(abs(c) ** ex, c)
        z = cz + b * math.copysign(abs(s) ** ex, s)
        ring.append((x, y, z))
    return ring


def cosine_stations(x_start: float, x_end: float, n: int, power: float = 1.0) -> list[float]:
    """n stations between x_start and x_end, denser near both ends (good for rounded tips)."""
    out = []
    for i in range(n):
        t = i / (n - 1)
        t = 0.5 - 0.5 * math.cos(math.pi * t)
        if power != 1.0:
            t = t ** power
        out.append(x_start + (x_end - x_start) * t)
    return out


# --------------------------------------------------------------------------------------
# Loft
# --------------------------------------------------------------------------------------
class MeshData:
    """Accumulates vertices / faces / per-face material indices before creating a mesh."""

    def __init__(self) -> None:
        self.verts: list[Vec3] = []
        self.faces: list[tuple[int, ...]] = []
        self.mats: list[int] = []

    def add_vert(self, v: Iterable[float]) -> int:
        self.verts.append(tuple(v))  # type: ignore[arg-type]
        return len(self.verts) - 1

    def add_face(self, idx: Sequence[int], mat: int) -> None:
        self.faces.append(tuple(idx))
        self.mats.append(mat)

    def extend(self, other: "MeshData") -> None:
        off = len(self.verts)
        self.verts.extend(other.verts)
        for f, m in zip(other.faces, other.mats):
            self.faces.append(tuple(i + off for i in f))
            self.mats.append(m)


def loft(rings: Sequence[Sequence[Vec3]], mat_fn: Callable[[int, int], int],
         cap_start: Sequence[Vec2] | None = None, cap_end: Sequence[Vec2] | None = None,
         cap_mat_start: Callable[[int, int], int] | None = None,
         cap_mat_end: Callable[[int, int], int] | None = None,
         closed: bool = True) -> MeshData:
    """Quad loft through rings of equal length.

    cap_* is a list of (scale, offset) pairs: extra rings scaled toward the ring centroid and pushed
    `offset` metres outward along the loft axis, then closed by a centre vertex. (1.0, 0.0) is the
    end ring itself. A dome cap is e.g. [(cos a, d sin a) ...].
    """
    md = MeshData()
    n = len(rings[0])
    if any(len(r) != n for r in rings):
        raise ValueError("all rings need the same point count")

    def ring_ids(r: Sequence[Vec3]) -> list[int]:
        return [md.add_vert(p) for p in r]

    ids = [ring_ids(r) for r in rings]
    jmax = n if closed else n - 1
    for i in range(len(rings) - 1):
        a, b = ids[i], ids[i + 1]
        for j in range(jmax):
            j2 = (j + 1) % n
            md.add_face((a[j], a[j2], b[j2], b[j]), mat_fn(i, j))

    def build_cap(end_ids: list[int], ring: Sequence[Vec3], axis: Vector, profile: Sequence[Vec2],
                  cmat: Callable[[int, int], int], flip: bool) -> None:
        c = Vector((0.0, 0.0, 0.0))
        for p in ring:
            c += Vector(p)
        c /= len(ring)
        prev = end_ids
        for k, (scale, off) in enumerate(profile):
            pts = [c + (Vector(p) - c) * scale + axis * off for p in ring]
            cur = [md.add_vert(p) for p in pts]
            for j in range(jmax):
                j2 = (j + 1) % n
                quad = (prev[j], prev[j2], cur[j2], cur[j])
                md.add_face(quad[::-1] if flip else quad, cmat(k, j))
            prev = cur
        tip_off = profile[-1][1] if profile else 0.0
        tip = md.add_vert(c + axis * tip_off)
        for j in range(jmax):
            j2 = (j + 1) % n
            tri = (prev[j], prev[j2], tip)
            md.add_face(tri[::-1] if flip else tri, cmat(len(profile), j))

    def axis_of(r0: Sequence[Vec3], r1: Sequence[Vec3]) -> Vector:
        c0 = sum((Vector(p) for p in r0), Vector()) / len(r0)
        c1 = sum((Vector(p) for p in r1), Vector()) / len(r1)
        d = c1 - c0
        return d.normalized() if d.length > 1e-9 else Vector((1, 0, 0))

    if cap_start is not None:
        ax = -axis_of(rings[0], rings[1])
        build_cap(ids[0], rings[0], ax, cap_start, cap_mat_start or (lambda k, j: mat_fn(0, j)), True)
    if cap_end is not None:
        ax = axis_of(rings[-2], rings[-1])
        build_cap(ids[-1], rings[-1], ax, cap_end, cap_mat_end or (lambda k, j: mat_fn(len(rings) - 2, j)), False)
    return md


def dome(depth: float, steps: int = 4, squash: float = 1.0) -> list[Vec2]:
    """Cap profile for loft(): a quarter-ellipse dome of the given depth."""
    out = []
    for k in range(1, steps + 1):
        a = (math.pi / 2) * k / (steps + 1)
        out.append((math.cos(a) ** squash, depth * math.sin(a)))
    return out


def flat_cap(depth: float, edge: float = 0.5) -> list[Vec2]:
    """A nearly flat end face with a rounded edge (good for a cut-off tail)."""
    return [(0.97, depth * 0.45), (0.90, depth * 0.8), (0.78, depth), (0.55, depth), (0.3, depth)]


def revolve(profile: Sequence[Vec2], segments: int, mat_fn: Callable[[int, int], int],
            closed_profile: bool = False, angle0: float = 0.0, arc: float = 2 * math.pi,
            cap_ends: bool = False) -> MeshData:
    """Revolve (r, w) points around the Blender Y axis (w along Y). Full turn unless arc < 2*pi.

    For a partial arc of a closed profile, cap_ends closes both ends with n-gons.
    """
    md = MeshData()
    full = abs(arc - 2 * math.pi) < 1e-9
    nseg = segments if full else segments + 1
    np_ = len(profile)
    ids = []
    for s in range(nseg):
        a = angle0 + arc * s / segments
        ca, sa = math.cos(a), math.sin(a)
        ids.append([md.add_vert((r * ca, w, r * sa)) for (r, w) in profile])
    smax = segments if full else segments
    pmax = np_ if closed_profile else np_ - 1
    for s in range(smax):
        s2 = (s + 1) % nseg
        for k in range(pmax):
            k2 = (k + 1) % np_
            md.add_face((ids[s][k], ids[s][k2], ids[s2][k2], ids[s2][k]), mat_fn(s, k))
    if cap_ends and not full and closed_profile:
        md.add_face(tuple(reversed(ids[0])), mat_fn(0, 0))
        md.add_face(tuple(ids[-1]), mat_fn(segments - 1, 0))
    return md


def box(md: MeshData, center: Vec3, half: Vec3, mat: int) -> None:
    cx, cy, cz = center
    hx, hy, hz = half
    v = [md.add_vert((cx + sx * hx, cy + sy * hy, cz + sz * hz))
         for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
    # v index = ((sx>0)*4 + (sy>0)*2 + (sz>0))
    for f in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
        md.add_face(tuple(v[i] for i in f), mat)


# --------------------------------------------------------------------------------------
# Blender object helpers
# --------------------------------------------------------------------------------------
def collection(name: str) -> bpy.types.Collection:
    col = bpy.data.collections.get(name) or bpy.data.collections.new(name)
    if col.name not in bpy.context.scene.collection.children:
        bpy.context.scene.collection.children.link(col)
    return col


def make_object(name: str, md: MeshData, materials: Sequence[bpy.types.Material],
                col: bpy.types.Collection | None = None, recalc_normals: bool = True,
                origin: Vec3 | None = None) -> bpy.types.Object:
    verts = md.verts
    if origin is not None:
        ox, oy, oz = origin
        verts = [(x - ox, y - oy, z - oz) for (x, y, z) in verts]
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], md.faces)
    for m in materials:
        me.materials.append(m)
    me.polygons.foreach_set("material_index", md.mats)
    me.validate(clean_customdata=False)
    me.update()
    if recalc_normals:
        bm = bmesh.new()
        bm.from_mesh(me)
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(me)
        bm.free()
    obj = bpy.data.objects.new(name, me)
    (col or bpy.context.scene.collection).objects.link(obj)
    if origin is not None:
        obj.location = origin
    return obj


def apply_modifiers(obj: bpy.types.Object) -> None:
    """Bake the modifier stack into the mesh (works in background mode, no operator context)."""
    dg = bpy.context.evaluated_depsgraph_get()
    dg.update()
    ev = obj.evaluated_get(dg)
    me = bpy.data.meshes.new_from_object(ev, preserve_all_data_layers=True, depsgraph=dg)
    old = obj.data
    obj.modifiers.clear()
    obj.data = me
    if old.users == 0:
        bpy.data.meshes.remove(old)


def subdivide(obj: bpy.types.Object, levels: int = 2) -> None:
    m = obj.modifiers.new("subd", "SUBSURF")
    m.levels = levels
    m.render_levels = levels
    m.quality = 3
    apply_modifiers(obj)


def boolean(obj: bpy.types.Object, cutter: bpy.types.Object, op: str = "DIFFERENCE",
            solver: str = "EXACT", delete_cutter: bool = True) -> None:
    m = obj.modifiers.new("bool", "BOOLEAN")
    m.operation = op
    m.object = cutter
    m.solver = solver
    if hasattr(m, "material_mode"):
        m.material_mode = "TRANSFER"
    cutter.hide_render = True
    apply_modifiers(obj)
    if delete_cutter:
        me = cutter.data
        bpy.data.objects.remove(cutter, do_unlink=True)
        if me.users == 0:
            bpy.data.meshes.remove(me)


def shade(obj: bpy.types.Object, sharp_angle_deg: float | None = 35.0) -> None:
    me = obj.data
    me.shade_smooth()
    if sharp_angle_deg is not None:
        me.set_sharp_from_angle(angle=math.radians(sharp_angle_deg))


def join(objs: Sequence[bpy.types.Object], name: str) -> bpy.types.Object:
    objs = [o for o in objs if o is not None]
    active = objs[0]
    if len(objs) > 1:
        with bpy.context.temp_override(active_object=active, object=active,
                                       selected_objects=list(objs), selected_editable_objects=list(objs)):
            bpy.ops.object.join()
    active.name = name
    active.data.name = name
    return active


def delete_faces(obj: bpy.types.Object, pred: Callable[[Vector, int], bool]) -> None:
    """Delete faces where pred(face_center, material_index) is True."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    kill = [f for f in bm.faces if pred(f.calc_center_median(), f.material_index)]
    bmesh.ops.delete(bm, geom=kill, context="FACES")
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def set_face_material(obj: bpy.types.Object, pred: Callable[[Vector, Vector, int], bool], mat_index: int) -> None:
    """Assign mat_index where pred(center, normal, current_index)."""
    me = obj.data
    for p in me.polygons:
        if pred(p.center, p.normal, p.material_index):
            p.material_index = mat_index


def split_faces(obj: bpy.types.Object, pred: Callable[[Vector, int], bool], name: str) -> bpy.types.Object:
    """Move faces matching pred into a new object (same materials)."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    keep = [f for f in bm.faces if not pred(f.calc_center_median(), f.material_index)]
    bmesh.ops.delete(bm, geom=keep, context="FACES")
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for m in obj.data.materials:
        me.materials.append(m)
    new = bpy.data.objects.new(name, me)
    for c in obj.users_collection:
        c.objects.link(new)
    new.matrix_world = obj.matrix_world.copy()
    delete_faces(obj, pred)
    return new


def fill_holes(obj: bpy.types.Object, mat_index: int, pred: Callable[[Vector], bool] | None = None) -> None:
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    edges = [e for e in bm.edges if e.is_boundary and (pred is None or pred((e.verts[0].co + e.verts[1].co) / 2))]
    res = bmesh.ops.holes_fill(bm, edges=edges, sides=0)
    for f in res.get("faces", []):
        f.material_index = mat_index
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(obj.data)
    bm.free()


def material_boundary_polylines(obj: bpy.types.Object, ia: int, ib: int) -> list[list[Vector]]:
    """Chains of edges separating faces of material ia from faces of material ib."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.edges.ensure_lookup_table()
    sel = []
    for e in bm.edges:
        if len(e.link_faces) != 2:
            continue
        mats = {e.link_faces[0].material_index, e.link_faces[1].material_index}
        if mats == {ia, ib}:
            sel.append(e)
    adj: dict[int, list] = {}
    for e in sel:
        for v in e.verts:
            adj.setdefault(v.index, []).append(e)
    used = set()
    lines: list[list[Vector]] = []
    mw = obj.matrix_world
    for e0 in sel:
        if e0.index in used:
            continue
        used.add(e0.index)
        chain = [e0.verts[0], e0.verts[1]]
        # extend forward then backward
        for direction in (1, 0):
            while True:
                end = chain[-1] if direction == 1 else chain[0]
                nxt = None
                for e in adj.get(end.index, []):
                    if e.index not in used:
                        nxt = e
                        break
                if nxt is None:
                    break
                used.add(nxt.index)
                other = nxt.other_vert(end)
                if direction == 1:
                    chain.append(other)
                else:
                    chain.insert(0, other)
        lines.append([mw @ v.co.copy() for v in chain])
    bm.free()
    return lines


def tube_from_polyline(name: str, pts: Sequence[Vector], radius: float, material: bpy.types.Material,
                       col: bpy.types.Collection | None = None, resolution: int = 2,
                       profile_scale: Vec2 = (1.0, 1.0)) -> bpy.types.Object | None:
    if len(pts) < 2:
        return None
    cu = bpy.data.curves.new(name, type="CURVE")
    cu.dimensions = "3D"
    cu.bevel_depth = radius
    cu.bevel_resolution = resolution
    cu.use_fill_caps = True
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, p in enumerate(pts):
        sp.points[i].co = (p.x, p.y, p.z, 1.0)
    ob = bpy.data.objects.new(name + "_curve", cu)
    (col or bpy.context.scene.collection).objects.link(ob)
    if profile_scale != (1.0, 1.0):
        pass
    dg = bpy.context.evaluated_depsgraph_get()
    dg.update()
    me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg), depsgraph=dg)
    bpy.data.objects.remove(ob, do_unlink=True)
    bpy.data.curves.remove(cu)
    me.materials.append(material)
    obj = bpy.data.objects.new(name, me)
    (col or bpy.context.scene.collection).objects.link(obj)
    me.shade_smooth()
    return obj


def smooth_polyline(pts: Sequence[Vector], iterations: int = 2) -> list[Vector]:
    out = [p.copy() for p in pts]
    for _ in range(iterations):
        nxt = [out[0]]
        for i in range(1, len(out) - 1):
            nxt.append(out[i] * 0.5 + (out[i - 1] + out[i + 1]) * 0.25)
        nxt.append(out[-1])
        out = nxt
    return out


def mirror_object_data(obj: bpy.types.Object, axis: int = 1) -> None:
    """Mirror the mesh data across a local axis plane (keeps a positive-scale transform)."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    for v in bm.verts:
        co = v.co
        co[axis] = -co[axis]
    bmesh.ops.reverse_faces(bm, faces=list(bm.faces))
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def bounds(objs: Sequence[bpy.types.Object]) -> tuple[Vector, Vector]:
    lo = Vector((1e9, 1e9, 1e9))
    hi = Vector((-1e9, -1e9, -1e9))
    for o in objs:
        if o.type != "MESH":
            continue
        mw = o.matrix_world
        for v in o.data.vertices:
            w = mw @ v.co
            lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
            hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
    return lo, hi


def tri_count(objs: Sequence[bpy.types.Object]) -> int:
    n = 0
    for o in objs:
        if o.type == "MESH":
            for p in o.data.polygons:
                n += len(p.vertices) - 2
    return n


def frame_from_tangent(t: Vector, up_hint: Vector = Vector((0, 0, 1))) -> Matrix:
    """3x3 basis with x along t."""
    x = t.normalized()
    y = up_hint.cross(x)
    if y.length < 1e-6:
        y = Vector((0, 1, 0))
    y.normalize()
    z = x.cross(y)
    return Matrix((x, y, z)).transposed()
