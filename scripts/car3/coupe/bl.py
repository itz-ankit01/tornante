"""Blender glue: numpy meshes -> objects with exact normals, small modelling helpers."""
from __future__ import annotations

import math

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

from .meshkit import Mesh


def reset_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for blk in (bpy.data.meshes, bpy.data.materials, bpy.data.images, bpy.data.cameras, bpy.data.lights):
        for item in list(blk):
            blk.remove(item)


def collection(name: str) -> bpy.types.Collection:
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def obj_from_mesh(name: str, m: Mesh, mats: list, col: bpy.types.Collection | None = None) -> bpy.types.Object:
    """Object from a numpy mesh; shading normals come from the master surface, not from the facets."""
    me = bpy.data.meshes.new(name)
    nv = len(m.V)
    me.vertices.add(nv)
    me.vertices.foreach_set("co", np.asarray(m.V, dtype=np.float32).reshape(-1))
    loops = np.fromiter((i for f in m.faces for i in f), dtype=np.int32)
    sizes = np.fromiter((len(f) for f in m.faces), dtype=np.int32, count=len(m.faces))
    starts = np.zeros(len(m.faces), dtype=np.int32)
    if len(sizes):
        starts[1:] = np.cumsum(sizes)[:-1]
    me.loops.add(len(loops))
    me.loops.foreach_set("vertex_index", loops)
    me.polygons.add(len(m.faces))
    me.polygons.foreach_set("loop_start", starts)
    me.polygons.foreach_set("loop_total", sizes)
    me.polygons.foreach_set("material_index", np.asarray(m.fmat, dtype=np.int32))
    me.polygons.foreach_set("use_smooth", np.ones(len(m.faces), dtype=bool))
    for mt in mats:
        me.materials.append(mt)
    me.update(calc_edges=True)
    me.validate(clean_customdata=False)
    if len(me.vertices) == nv:
        me.normals_split_custom_set_from_vertices(np.asarray(m.N, dtype=np.float32).tolist())
    else:
        print("WARN %s: validate() changed the vertex count, keeping computed normals" % name)
    ob = bpy.data.objects.new(name, me)
    (col or bpy.context.scene.collection).objects.link(ob)
    return ob


def obj_from_pydata(name: str, verts, faces, mats=None, col=None, smooth: bool = True) -> bpy.types.Object:
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(map(float, v)) for v in verts], [], [tuple(f) for f in faces])
    me.update()
    for p in me.polygons:
        p.use_smooth = smooth
    for mt in mats or []:
        me.materials.append(mt)
    ob = bpy.data.objects.new(name, me)
    (col or bpy.context.scene.collection).objects.link(ob)
    return ob


def activate(ob: bpy.types.Object) -> None:
    for o in bpy.context.view_layer.objects:
        o.select_set(False)
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob


def apply_modifiers(ob: bpy.types.Object) -> None:
    activate(ob)
    for mod in list(ob.modifiers):
        try:
            bpy.ops.object.modifier_apply(modifier=mod.name)
        except RuntimeError as exc:  # pragma: no cover - report and continue
            print("modifier", mod.name, "on", ob.name, "failed:", exc)
            ob.modifiers.remove(mod)


def subsurf(ob: bpy.types.Object, levels: int = 2, apply: bool = True) -> None:
    mod = ob.modifiers.new("subd", "SUBSURF")
    mod.levels = levels
    mod.render_levels = levels
    if apply:
        apply_modifiers(ob)


def bevel(ob: bpy.types.Object, width: float, segments: int = 2, angle_deg: float = 35.0, apply: bool = True) -> None:
    mod = ob.modifiers.new("bevel", "BEVEL")
    mod.width = width
    mod.segments = segments
    mod.limit_method = "ANGLE"
    mod.angle_limit = math.radians(angle_deg)
    mod.harden_normals = False
    if apply:
        apply_modifiers(ob)


def shade_auto(ob: bpy.types.Object, angle_deg: float = 35.0, weighted: bool = True) -> None:
    """Smooth shading split at hard edges, with face-area weighted normals."""
    me = ob.data
    for p in me.polygons:
        p.use_smooth = True
    activate(ob)
    try:
        bpy.ops.object.shade_auto_smooth(angle=math.radians(angle_deg))
    except Exception:
        try:
            bpy.ops.object.shade_smooth_by_angle(angle=math.radians(angle_deg))
        except Exception as exc:  # pragma: no cover
            print("auto smooth unavailable:", exc)
    if weighted:
        mod = ob.modifiers.new("wn", "WEIGHTED_NORMAL")
        mod.keep_sharp = True
        mod.weight = 60
    apply_modifiers(ob)


def join(objs, name: str) -> bpy.types.Object:
    objs = [o for o in objs if o is not None]
    if not objs:
        raise ValueError("nothing to join for " + name)
    if len(objs) == 1:
        objs[0].name = name
        objs[0].data.name = name
        return objs[0]
    for o in bpy.context.view_layer.objects:
        o.select_set(False)
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = name
    ob.data.name = name
    return ob


def duplicate(ob: bpy.types.Object, name: str, linked: bool = False) -> bpy.types.Object:
    cp = ob.copy()
    if not linked:
        cp.data = ob.data.copy()
        cp.data.name = name
    cp.name = name
    for col in ob.users_collection:
        col.objects.link(cp)
    return cp


def mirror_y_object(ob: bpy.types.Object, name: str) -> bpy.types.Object:
    """Mirrored copy across the car's centre plane (world Y -> -Y), winding fixed.
    Custom normals are not carried: shade the copy afterwards (shade_auto)."""
    cp = duplicate(ob, name)
    me = cp.data
    bm = bmesh.new()
    bm.from_mesh(me)
    mw = ob.matrix_world
    inv = mw.inverted()
    for v in bm.verts:
        w = mw @ v.co
        w.y = -w.y
        v.co = inv @ w
    bmesh.ops.reverse_faces(bm, faces=bm.faces[:])
    bm.to_mesh(me)
    bm.free()
    me.update()
    return cp


def set_parent(child: bpy.types.Object, parent: bpy.types.Object) -> None:
    child.parent = parent
    child.matrix_parent_inverse = parent.matrix_world.inverted()


def empty(name: str, loc=(0, 0, 0), col=None) -> bpy.types.Object:
    e = bpy.data.objects.new(name, None)
    e.empty_display_size = 0.1
    e.location = loc
    (col or bpy.context.scene.collection).objects.link(e)
    return e


def tri_count(objs) -> int:
    dg = bpy.context.evaluated_depsgraph_get()
    total = 0
    for o in objs:
        if o.type != "MESH":
            continue
        me = o.evaluated_get(dg).data
        total += sum(len(p.vertices) - 2 for p in me.polygons)
    return total


def look_at(ob: bpy.types.Object, target, up=(0, 0, 1)) -> None:
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
