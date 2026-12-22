# Blender (headless): prepares the far-shore village from the photo-scanned harbour village.
#
#   Blender -b --factory-startup --disable-autoexec -P scripts/route/prep_village.py -- \
#       <in.glb> <out_dir> [--scale 30] [--sink 1.0] [--lod0 40000] [--lod1 9000]
#
# What it does, in the village's own frame (metres, Blender Z up; the TS side turns it into
# three.js Y up: x stays, y becomes -z):
#   1. joins the scan's eleven meshes, puts its sea at z = 0 and scales it to metres;
#   2. reads the scan from above on a grid: where it is land, where its own sea is, where it has
#      nothing (the scan simply stops: the town carries on inland there);
#   3. drops the scan's sea (our lake takes its place) and the triangles under it;
#   4. packs the four 1024 px colour maps into one 2048 px atlas and tones the baked midday sun
#      down (darker, lower contrast, a little less saturated) so the scan sits in our light;
#   5. reduces it to two levels of detail (about 40,000 and 9,000 triangles);
#   6. finds dark openings in the walls for the windows lit at dusk;
#   7. works out the ground our terrain must follow under and round the village.
# Writes <out_dir>/village-lod{0,1}.bin (+ .json: vertex and index counts), atlas.png, village.json
# (ground insert, lamps, footprint), previews/*.png.
import json
import math
import os
import random
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index("--") + 1:]
SRC, OUT = argv[0], argv[1]


def opt(name, default):
    if name in argv:
        return type(default)(argv[argv.index(name) + 1])
    return default


SCALE = opt("--scale", 30.0)        # metres per unit of the file
SINK = opt("--sink", 1.0)           # the scan's sea stands this far under our lake's surface
LOD0 = opt("--lod0", 40000)
LOD1 = opt("--lod1", 9000)
CELL = opt("--cell", 4.0)           # ground grid, metres
BAND = opt("--band", 48.0)          # how far our terrain takes to fall from a cut edge to its own level
SEA_CUT = 0.6                       # triangles wholly lower than this above the scan's sea are dropped
LAND = 0.9                          # top surface above this (metres over the scan's sea) is land
os.makedirs(OUT, exist_ok=True)
os.makedirs(os.path.join(OUT, "previews"), exist_ok=True)
random.seed(2611)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
for o in meshes:
    o.data.transform(o.matrix_world)
    o.parent = None
    o.matrix_world = Matrix.Identity(4)
for o in list(bpy.context.scene.objects):
    if o.type != "MESH":
        bpy.data.objects.remove(o)
bpy.ops.object.select_all(action="DESELECT")
for o in meshes:
    o.select_set(True)
bpy.context.view_layer.objects.active = meshes[0]
bpy.ops.object.join()
obj = bpy.context.view_layer.objects.active
obj.name = "village"
me = obj.data
images = []
for slot in obj.material_slots:
    img = None
    for n in slot.material.node_tree.nodes:
        if n.type == "TEX_IMAGE" and n.image is not None:
            img = n.image
    images.append(img)
print("[village] materials", [s.material.name for s in obj.material_slots], [i.name for i in images])

# ---------------------------------------------------------------------------- 1. sea level and scale
n = len(me.polygons)
nrm = np.empty(n * 3, dtype=np.float32); me.polygons.foreach_get("normal", nrm); nrm = nrm.reshape(-1, 3)
cen = np.empty(n * 3, dtype=np.float32); me.polygons.foreach_get("center", cen); cen = cen.reshape(-1, 3)
area = np.empty(n, dtype=np.float32); me.polygons.foreach_get("area", area)
zlo, zhi = float(cen[:, 2].min()), float(cen[:, 2].max())
flat = (nrm[:, 2] > 0.97) & (cen[:, 2] < zlo + 0.4 * (zhi - zlo))
hist, edges = np.histogram(cen[flat, 2], bins=400, weights=area[flat])
k = int(np.argmax(hist))
sea = float((edges[k] + edges[k + 1]) / 2)
print(f"[village] sea level in file units {sea:.4f}")
me.transform(Matrix.Translation((0, 0, -sea)))
me.transform(Matrix.Scale(SCALE, 4))

# centre on the land (raycast later re-measures it in metres)
co = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get("co", co); co = co.reshape(-1, 3)
landv = co[co[:, 2] > LAND * 3]
cx, cy = float((landv[:, 0].min() + landv[:, 0].max()) / 2), float((landv[:, 1].min() + landv[:, 1].max()) / 2)
me.transform(Matrix.Translation((-cx, -cy, 0)))
co[:, 0] -= cx; co[:, 1] -= cy
print(f"[village] centred on the land: shift {cx:.1f}, {cy:.1f} m; extent x {co[:,0].min():.1f}..{co[:,0].max():.1f} y {co[:,1].min():.1f}..{co[:,1].max():.1f} z {co[:,2].min():.1f}..{co[:,2].max():.1f}")


def bvh_of(o):
    dg = bpy.context.evaluated_depsgraph_get()
    return BVHTree.FromObject(o, dg)


def top_grid(tree, x0, y0, nx, ny, cell, faces=None):
    out = np.full((ny, nx), np.nan, dtype=np.float64)
    for j in range(ny):
        for i in range(nx):
            hit = tree.ray_cast(Vector((x0 + (i + 0.5) * cell, y0 + (j + 0.5) * cell, 500)), Vector((0, 0, -1)), 1000)
            if hit[0] is not None:
                out[j, i] = hit[0].z
                if faces is not None:
                    faces[j, i] = hit[2]
    return out


# ---------------------------------------------------------------------------- 2. the scan's own sea, by colour
# The scanned sea is not flat (waves, surf against the rocks): low triangles coloured like water
# (blue, teal, or the white of the surf) are sea whatever their height.
src_px = []
for img in images:
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    src_px.append(px.reshape(h, w, 4))
nf = len(me.polygons)
lt0 = np.empty(nf, dtype=np.int32); me.polygons.foreach_get("loop_total", lt0)
if not np.all(lt0 == 3):
    raise SystemExit("the scan is expected to be triangles")
fmat = np.empty(nf, dtype=np.int32); me.polygons.foreach_get("material_index", fmat)
luv0 = np.empty(len(me.loops) * 2, dtype=np.float32); me.uv_layers.active.data.foreach_get("uv", luv0)
fuv = luv0.reshape(-1, 3, 2).mean(axis=1)
lvi = np.empty(len(me.loops), dtype=np.int32); me.loops.foreach_get("vertex_index", lvi)
vco0 = np.empty(len(me.vertices) * 3, dtype=np.float32); me.vertices.foreach_get("co", vco0); vco0 = vco0.reshape(-1, 3)
fmaxz = vco0[lvi, 2].reshape(-1, 3).max(axis=1)
fcol = np.zeros((nf, 3), dtype=np.float32)
for m_, px in enumerate(src_px):
    sel = fmat == m_
    xs_ = np.clip((fuv[sel, 0] * px.shape[1]).astype(int), 0, px.shape[1] - 1)
    ys_ = np.clip((fuv[sel, 1] * px.shape[0]).astype(int), 0, px.shape[0] - 1)
    fcol[sel] = px[ys_, xs_, :3]
r_, g_, b_ = fcol[:, 0], fcol[:, 1], fcol[:, 2]
fv = vco0[lvi].reshape(-1, 3, 3)
fnz_ = np.cross(fv[:, 1] - fv[:, 0], fv[:, 2] - fv[:, 0])
fnz = fnz_[:, 2] / np.maximum(np.linalg.norm(fnz_, axis=1), 1e-12)
blue = (b_ > r_ + 0.04) & (b_ > g_ - 0.03)
# surf: bluish white (concrete and the quay are neutral or warm)
surf = (fcol.min(axis=1) > 0.5) & (fcol.max(axis=1) - fcol.min(axis=1) < 0.2) & (b_ > r_ + 0.015)
# the scanned sea is far from level: off the cliffs it lies 3 to 8 m above the harbour's water
water_face = (fmaxz < SEA_CUT) | ((fmaxz < 8.5) & blue & (fnz > 0.45)) | ((fmaxz < 7.0) & surf & (fnz > -0.2))
print(f"[village] faces read as water: {int(water_face.sum())} of {nf}")

# ---------------------------------------------------------------------------- what the scan is, seen from above
margin = BAND + 2 * CELL
gx0 = math.floor((co[:, 0].min() - margin) / CELL) * CELL
gy0 = math.floor((co[:, 1].min() - margin) / CELL) * CELL
gnx = int(math.ceil((co[:, 0].max() + margin - gx0) / CELL))
gny = int(math.ceil((co[:, 1].max() + margin - gy0) / CELL))
hit_face = np.full((gny, gnx), -1, dtype=np.int64)
full_top = top_grid(bvh_of(obj), gx0, gy0, gnx, gny, CELL, hit_face)
# 0 nothing (the scan stops), 1 the scan's sea, 2 land
wet = np.zeros((gny, gnx), dtype=bool)
ok = hit_face >= 0
wet[ok] = water_face[hit_face[ok]]
kind = np.where(np.isnan(full_top), 0, np.where((full_top > LAND) & ~wet, 2, 1)).astype(np.int8)
print(f"[village] ground grid {gnx} x {gny} at {CELL} m: land {(kind == 2).sum()} sea {(kind == 1).sum()} none {(kind == 0).sum()} cells")
# what the classification saw: the colour of the face under each cell, and its height
cimg = np.zeros((gny, gnx, 4), dtype=np.float32)
cimg[..., 3] = 1
cimg[ok, :3] = fcol[hit_face[ok]]
hdbg = np.zeros((gny, gnx, 4), dtype=np.float32)
hdbg[..., 3] = 1
hdbg[ok, 0] = np.clip(full_top[ok] / 6, 0, 1)
hdbg[ok, 2] = wet[ok]
for name_, arr in (("cells-colour", cimg), ("cells-height", hdbg)):
    im_ = bpy.data.images.new(name_, gnx, gny, alpha=False)
    im_.pixels.foreach_set(arr.ravel())
    im_.filepath_raw = os.path.join(OUT, "previews", f"{name_}.png")
    im_.file_format = "PNG"
    im_.save()
for i in range(0, gnx, 6):
    col = [j for j in range(gny) if kind[j, i] != 0]
    if col:
        j = col[0]
        f_ = hit_face[j, i]
        print(f"[village] lowest scan cell of column {i}: row {j} kind {kind[j, i]} top {full_top[j, i]:.2f} colour {np.round(fcol[f_], 2)} face max z {fmaxz[f_]:.2f}")

land = kind == 2
# cut edges: land beside a cell where the scan has nothing (the town went on there). Thin slivers
# of land (one cell wide) are no cut: an opening of the land mask leaves them out, so a lone high
# street at the scan's edge does not raise a cone of ground round it.


def neighbours8(mask, j, i):
    return [(j + dj, i + di) for dj in (-1, 0, 1) for di in (-1, 0, 1) if (dj or di) and 0 <= j + dj < gny and 0 <= i + di < gnx]


eroded = np.zeros_like(land)
for j in range(gny):
    for i in range(gnx):
        eroded[j, i] = land[j, i] and all(land[a, b] for a, b in neighbours8(land, j, i))
opened = np.zeros_like(land)
for j in range(gny):
    for i in range(gnx):
        opened[j, i] = land[j, i] and (eroded[j, i] or any(eroded[a, b] for a, b in neighbours8(land, j, i)))
cut = np.zeros_like(land)
for j in range(gny):
    for i in range(gnx):
        if opened[j, i] and any(kind[a, b] == 0 for a, b in neighbours8(land, j, i)):
            cut[j, i] = True
# the height a cut is met at: its own top, steadied along the cut (the median of the cut within 12 m)
cut_cells = np.argwhere(cut)
cut_h = {}
for j, i in cut_cells:
    near = [full_top[a, b] for a, b in cut_cells if abs(a - j) <= 3 and abs(b - i) <= 3 and not np.isnan(full_top[a, b])]
    cut_h[(j, i)] = float(np.median(near)) + 1.5
# outward from the cut edges through the cells the scan does not cover: the height to meet and the
# distance from it. A cell whose nearest scan cell is its sea (not a cut) gets nothing: the lake
# lies there.
INF = 1e9
dist = np.full((gny, gnx), INF)
src_h = np.full((gny, gnx), np.nan)
owner = np.full((gny, gnx), -1, dtype=np.int8)  # 1 cut, 0 the scan's sea / coast
for j in range(gny):
    for i in range(gnx):
        if kind[j, i] == 1 or (land[j, i] and not cut[j, i] and any(kind[a, b] != 2 for a, b in neighbours8(land, j, i))):
            dist[j, i] = 0; owner[j, i] = 0
        elif cut[j, i]:
            dist[j, i] = 0; owner[j, i] = 1; src_h[j, i] = cut_h[(j, i)]
# relaxation on the 8-neighbourhood (small grid: plain passes)
for _ in range(6):
    changed = False
    for order in (1, -1):
        js = range(gny) if order == 1 else range(gny - 1, -1, -1)
        for j in js:
            is_ = range(gnx) if order == 1 else range(gnx - 1, -1, -1)
            for i in is_:
                if kind[j, i] != 0:
                    continue
                for jj, ii in neighbours8(land, j, i):
                    d = dist[jj, ii] + CELL * (1.4142 if jj != j and ii != i else 1)
                    if d < dist[j, i] - 1e-6:
                        dist[j, i] = d; owner[j, i] = owner[jj, ii]; src_h[j, i] = src_h[jj, ii]; changed = True
    if not changed:
        break
print(f"[village] cut edges: {int(cut.sum())} cells; outside cells on the sea side {int(((kind == 0) & (owner == 0)).sum())}, beyond a cut {int(((kind == 0) & (owner == 1)).sum())}")

# ---------------------------------------------------------------------------- 3. drop the sea
bm = bmesh.new()
bm.from_mesh(me)
bm.faces.ensure_lookup_table()
drop = [bm.faces[i] for i in np.nonzero(water_face)[0]]
bmesh.ops.delete(bm, geom=drop, context="FACES")
# slivers where the scan stops (a lone street running out of the scan, its statue on the end): gone
sliver = land & ~opened & np.array([[any(kind[a, b] == 0 for a, b in neighbours8(land, j, i)) for i in range(gnx)] for j in range(gny)])
cut_off = []
for f in bm.faces:
    c = f.calc_center_median()
    i, j = int((c.x - gx0) / CELL), int((c.y - gy0) / CELL)
    if 0 <= i < gnx and 0 <= j < gny and sliver[j, i]:
        cut_off.append(f)
bmesh.ops.delete(bm, geom=cut_off, context="FACES")
print(f"[village] slivers at the scan's edge: {int(sliver.sum())} cells, {len(cut_off)} triangles dropped")
loose = [v for v in bm.verts if not v.link_faces]
bmesh.ops.delete(bm, geom=loose, context="VERTS")
# scraps of the sea and its surf left floating: small pieces low down
bm.verts.index_update()
bm.verts.ensure_lookup_table()
parent = list(range(len(bm.verts)))


def find(a):
    while parent[a] != a:
        parent[a] = parent[parent[a]]
        a = parent[a]
    return a


for e in bm.edges:
    a, b = find(e.verts[0].index), find(e.verts[1].index)
    if a != b:
        parent[a] = b
pieces = {}
for f in bm.faces:
    r0 = find(f.verts[0].index)
    p = pieces.setdefault(r0, [0, -1e9, []])
    p[0] += 1
    p[1] = max(p[1], max(v.co.z for v in f.verts))
    p[2].append(f)
scraps = [f for cnt, zmax, fs in pieces.values() if cnt < 400 and zmax < 12 for f in fs]
bmesh.ops.delete(bm, geom=scraps, context="FACES")
bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
print(f"[village] {len(pieces)} pieces; {len(scraps)} triangles of small low scraps dropped")
bmesh.ops.triangulate(bm, faces=bm.faces[:])
bm.to_mesh(me)
bm.free()
tris_after_sea = len(me.polygons)
print(f"[village] without the sea: {tris_after_sea} triangles")


def coastal(x, y):
    """Is this point at the sea side of the scan (its sea, or the outside next to it)?"""
    i, j = int((x - gx0) / CELL), int((y - gy0) / CELL)
    for dj in (-1, 0, 1):
        for di in (-1, 0, 1):
            jj, ii = j + dj, i + di
            if 0 <= jj < gny and 0 <= ii < gnx and (kind[jj, ii] == 1 or (kind[jj, ii] == 0 and owner[jj, ii] == 0)):
                return True
    return False

def add_skirt(o, zmax=7.5, bottom=-3.0, keep=None, material=0, uv_at=None):
    """Where the scan's sea was taken away the cliffs and quays end in the air (the scanned sea lay
    up to 8 m above the harbour's): their lower edges are carried straight down under our water."""
    bm = bmesh.new()
    bm.from_mesh(o.data)
    uvl = bm.loops.layers.uv.active
    bnd = [e for e in bm.edges if e.is_boundary and max(v.co.z for v in e.verts) < zmax and min(v.co.z for v in e.verts) > bottom + 0.2]
    if keep is not None:
        bnd = [e for e in bnd if keep((e.verts[0].co.x + e.verts[1].co.x) / 2, (e.verts[0].co.y + e.verts[1].co.y) / 2)]
    low = {}

    def down(v):
        if v not in low:
            low[v] = bm.verts.new((v.co.x, v.co.y, bottom))
        return low[v]

    made = []
    for e in bnd:
        f = e.link_faces[0]
        for lp in f.loops:
            if lp.edge == e:
                va, vb = lp.vert, lp.link_loop_next.vert
                ua, ub = lp[uvl].uv.copy(), lp.link_loop_next[uvl].uv.copy()
                break
        try:
            nf_ = bm.faces.new((vb, va, down(va), down(vb)))
        except ValueError:
            continue
        for lp, u in zip(nf_.loops, (ub, ua, ua, ub)):
            # one dark, wet-rock texel when given: a stretched edge texel streaks (white walls)
            lp[uvl].uv = u if uv_at is None else uv_at
        nf_.smooth = False
        nf_.material_index = material
        made.append(nf_)
    bmesh.ops.triangulate(bm, faces=made)
    bm.to_mesh(o.data)
    bm.free()
    return len(made)


# ---------------------------------------------------------------------------- 4. one atlas, toned
W = 2048
atlas = np.zeros((W, W, 4), dtype=np.float32)
offsets = []
for m, img in enumerate(images):
    qx, qy = m % 2, m // 2
    offsets.append((0.5 * qx, 0.5 * qy))
    if img is None:
        continue
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)
    if (w, h) != (1024, 1024):
        raise SystemExit(f"unexpected image size {w}x{h}")
    atlas[qy * 1024:(qy + 1) * 1024, qx * 1024:(qx + 1) * 1024] = px


def to_lin(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


GAIN, CONTRAST, SAT = opt("--gain", 1.0), opt("--contrast", 0.85), opt("--sat", 0.95)
lin = to_lin(atlas[..., :3])
lum = (lin @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32))[..., None]
mean = float(np.exp(np.log(np.maximum(lum, 1e-4)).mean()))
# contrast about the mean in log space: lifts the baked shadows, pulls the sunlit walls down
lum2 = mean * np.power(np.maximum(lum, 1e-4) / mean, CONTRAST)
lin = lin * (lum2 / np.maximum(lum, 1e-4))
lum2 = (lin @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32))[..., None]
lin = (lum2 + (lin - lum2) * SAT) * GAIN
atlas[..., :3] = to_srgb(lin)
atlas[..., 3] = 1
aimg = bpy.data.images.new("village-atlas", W, W, alpha=False)
aimg.pixels.foreach_set(atlas.ravel())
aimg.filepath_raw = os.path.join(OUT, "atlas.png")
aimg.file_format = "PNG"
aimg.save()
print(f"[village] atlas: mean luminance {mean:.3f} → toned (gain {GAIN}, contrast {CONTRAST}, saturation {SAT})")
atlas_lum = (to_lin(atlas[..., :3]) @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32))

uv = me.uv_layers.active.data
nl = len(me.loops)
uvs = np.empty(nl * 2, dtype=np.float32); uv.foreach_get("uv", uvs); uvs = uvs.reshape(-1, 2)
mi = np.empty(len(me.polygons), dtype=np.int32); me.polygons.foreach_get("material_index", mi)
ls = np.empty(len(me.polygons), dtype=np.int32); me.polygons.foreach_get("loop_start", ls)
lt = np.empty(len(me.polygons), dtype=np.int32); me.polygons.foreach_get("loop_total", lt)
loop_mat = np.repeat(mi, lt)
print(f"[village] uv range {uvs.min(axis=0)} .. {uvs.max(axis=0)}")
uvs = np.clip(uvs, 0, 1) * 0.5 + np.array(offsets, dtype=np.float32)[loop_mat]
uv.foreach_set("uv", uvs.ravel())
mat = bpy.data.materials.new("village")
mat.use_nodes = True
tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
tex.image = aimg
mat.node_tree.links.new(tex.outputs["Color"], mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
me.materials.clear()
me.materials.append(mat)
me.polygons.foreach_set("material_index", np.zeros(len(me.polygons), dtype=np.int32))
skirt_mat = bpy.data.materials.new("village-skirt")
me.materials.append(skirt_mat)
me.update()
# the skirt's colour: the darker quarter of the low cliffs and walls by the water
_n = len(me.polygons)
_nrm = np.empty(_n * 3, dtype=np.float32); me.polygons.foreach_get("normal", _nrm); _nrm = _nrm.reshape(-1, 3)
_cen = np.empty(_n * 3, dtype=np.float32); me.polygons.foreach_get("center", _cen); _cen = _cen.reshape(-1, 3)
_luv = np.empty(len(me.loops) * 2, dtype=np.float32); me.uv_layers.active.data.foreach_get("uv", _luv)
_fuv = _luv.reshape(-1, 3, 2).mean(axis=1)
_low = np.nonzero((np.abs(_nrm[:, 2]) < 0.5) & (_cen[:, 2] < 12) & (_cen[:, 2] > 1))[0]
_lum = atlas_lum[np.clip((_fuv[_low, 1] * W).astype(int), 0, W - 1), np.clip((_fuv[_low, 0] * W).astype(int), 0, W - 1)]
_pick = _low[np.argsort(_lum)[len(_lum) // 4]]
skirt_uv = Vector((float(_fuv[_pick, 0]), float(_fuv[_pick, 1])))
print(f"[village] skirt colour from a low cliff texel at uv {tuple(round(v, 4) for v in skirt_uv)}, luminance {float(np.sort(_lum)[len(_lum) // 4]):.3f}")
print(f"[village] skirt: {add_skirt(obj, keep=coastal, material=1, uv_at=skirt_uv)} coastal edges carried down under the water")

# ---------------------------------------------------------------------------- 5. levels of detail


def decimate(o, target):
    tris = len(o.data.polygons)
    if tris <= target:
        return tris
    mod = o.modifiers.new("decimate", "DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = target / tris
    mod.use_collapse_triangulate = True
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.modifier_apply(modifier=mod.name)
    return len(o.data.polygons)


print(f"[village] lod0: {decimate(obj, LOD0)} triangles")
bpy.ops.object.select_all(action="DESELECT")
obj.select_set(True)
bpy.context.view_layer.objects.active = obj
bpy.ops.object.shade_smooth_by_angle(angle=math.radians(40))
lod1 = obj.copy()
lod1.data = obj.data.copy()
lod1.name = "village-lod1"
bpy.context.scene.collection.objects.link(lod1)
print(f"[village] lod1: {decimate(lod1, LOD1)} triangles after collapsing")
# the collapse stops at the scan's many edges; nearly flat runs (the skirts, walls, roofs) are
# dissolved into larger faces within their own texture islands
_mod = lod1.modifiers.new("planar", "DECIMATE")
_mod.decimate_type = "DISSOLVE"
_mod.angle_limit = math.radians(7)
_mod.delimit = {"UV"}
bpy.context.view_layer.objects.active = lod1
bpy.ops.object.modifier_apply(modifier=_mod.name)
_bm = bmesh.new(); _bm.from_mesh(lod1.data); bmesh.ops.triangulate(_bm, faces=_bm.faces[:]); _bm.to_mesh(lod1.data); _bm.free()
print(f"[village] lod1: {len(lod1.data.polygons)} triangles after dissolving flat runs")




def export_raw(o, name):
    """Triangles with corner normals and uvs, as flat little-endian arrays (three.js axes)."""
    m = o.data
    m.calc_loop_triangles()
    nt = len(m.loop_triangles)
    tri_loops = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("loops", tri_loops)
    tri_verts = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("vertices", tri_verts)
    vco = np.empty(len(m.vertices) * 3, dtype=np.float32); m.vertices.foreach_get("co", vco); vco = vco.reshape(-1, 3)
    cn = np.empty(len(m.loops) * 3, dtype=np.float32)
    m.corner_normals.foreach_get("vector", cn)
    cn = cn.reshape(-1, 3)
    luv = np.empty(len(m.loops) * 2, dtype=np.float32); m.uv_layers.active.data.foreach_get("uv", luv); luv = luv.reshape(-1, 2)
    # one vertex per distinct (position, normal, uv)
    pos = vco[tri_verts]
    nor = cn[tri_loops]
    tuv = luv[tri_loops]
    key = np.concatenate([tri_verts[:, None].astype(np.float64), np.round(nor * 127), np.round(tuv * 65535)], axis=1)
    uniq, inverse = np.unique(key, axis=0, return_inverse=True)
    inverse = inverse.ravel()
    first = np.zeros(len(uniq), dtype=np.int64)
    first[inverse[::-1]] = np.arange(len(inverse))[::-1]
    P, N, T = pos[first], nor[first], tuv[first]
    # Blender (x, y, z) → three.js (x, z, -y); v flipped to the glTF / three.js convention
    P3 = np.stack([P[:, 0], P[:, 2], -P[:, 1]], axis=1).astype(np.float32)
    N3 = np.stack([N[:, 0], N[:, 2], -N[:, 1]], axis=1).astype(np.float32)
    T3 = np.stack([T[:, 0], 1 - T[:, 1]], axis=1).astype(np.float32)
    idx = inverse.astype(np.uint32)
    with open(os.path.join(OUT, f"{name}.bin"), "wb") as f:
        f.write(P3.tobytes()); f.write(N3.tobytes()); f.write(T3.tobytes()); f.write(idx.tobytes())
    meta = {"vertices": int(len(P3)), "triangles": int(nt), "order": ["position f32x3", "normal f32x3", "uv f32x2", "index u32"],
            "min": P3.min(axis=0).tolist(), "max": P3.max(axis=0).tolist()}
    with open(os.path.join(OUT, f"{name}.json"), "w") as f:
        json.dump(meta, f)
    print(f"[village] {name}: {meta['vertices']} vertices, {nt} triangles")
    return meta


# ---------------------------------------------------------------------------- 6. windows lit at dusk
m = obj.data
m.calc_loop_triangles()
nt = len(m.loop_triangles)
vco = np.empty(len(m.vertices) * 3, dtype=np.float32); m.vertices.foreach_get("co", vco); vco = vco.reshape(-1, 3)
tv = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("vertices", tv); tv = tv.reshape(-1, 3)
tl = np.empty(nt * 3, dtype=np.int32); m.loop_triangles.foreach_get("loops", tl); tl = tl.reshape(-1, 3)
luv = np.empty(len(m.loops) * 2, dtype=np.float32); m.uv_layers.active.data.foreach_get("uv", luv); luv = luv.reshape(-1, 2)
a, b, c = vco[tv[:, 0]], vco[tv[:, 1]], vco[tv[:, 2]]
fn = np.cross(b - a, c - a)
fa = np.linalg.norm(fn, axis=1) / 2
fn = fn / np.maximum(fa[:, None] * 2, 1e-9)
fz = (a[:, 2] + b[:, 2] + c[:, 2]) / 3
tmat = np.empty(nt, dtype=np.int32); m.loop_triangles.foreach_get("material_index", tmat)
wall = (np.abs(fn[:, 2]) < 0.3) & (fz > 3.0) & (fa > 0.5) & (tmat == 0)
walls = np.nonzero(wall)[0]
print(f"[village] walls: {len(walls)} triangles, {fa[walls].sum():.0f} m²")


def sample_lum(u, v):
    x = min(W - 1, max(0, int(u * W)))
    y = min(W - 1, max(0, int(v * W)))
    return float(atlas_lum[y, x])


cand = []
weights = fa[walls] / fa[walls].sum()
picks = np.random.default_rng(2611).choice(walls, size=9000, p=weights)
rng = np.random.default_rng(7)
for t in picks:
    r1, r2 = rng.random(), rng.random()
    if r1 + r2 > 1:
        r1, r2 = 1 - r1, 1 - r2
    p = a[t] + (b[t] - a[t]) * r1 + (c[t] - a[t]) * r2
    uv0, uv1, uv2 = luv[tl[t, 0]], luv[tl[t, 1]], luv[tl[t, 2]]
    q = uv0 + (uv1 - uv0) * r1 + (uv2 - uv0) * r2
    # the wall around the point: four samples a little way off in the texture
    l0 = sample_lum(q[0], q[1])
    ring = [sample_lum(q[0] + dx, q[1] + dy) for dx, dy in ((0.004, 0), (-0.004, 0), (0, 0.004), (0, -0.004))]
    wall_l = float(np.median(ring))
    if l0 < wall_l * 0.55 and wall_l > 0.03:
        cand.append((p, fn[t], l0 / max(wall_l, 1e-4)))
# keep them apart: at most one light per 2.6 m
kept = []
for p, nrm_, ratio in sorted(cand, key=lambda x: x[2]):
    if all(np.linalg.norm(p - q[0]) > 2.6 for q in kept):
        kept.append((p, nrm_, ratio))
lamps = []
for p, nrm_, ratio in kept:
    out = p + nrm_ * 0.18
    # three.js axes
    lamps.append([round(float(out[0]), 2), round(float(out[2]), 2), round(float(-out[1]), 2)])
print(f"[village] window lights: {len(cand)} dark spots on walls, {len(lamps)} kept")
for o_ in (obj, lod1):
    o_.data.polygons.foreach_set("material_index", np.zeros(len(o_.data.polygons), dtype=np.int32))
lod_meta = [export_raw(obj, "village-lod0"), export_raw(lod1, "village-lod1")]

# ---------------------------------------------------------------------------- 7. the ground under and round the village
top = top_grid(bvh_of(obj), gx0, gy0, gnx, gny, CELL)
# under the village: the lowest of the scan's surface within 12 m, less a margin, so our ground is
# never in front of a wall, a cliff or a quay. The scan's sea, and the outside on its sea side,
# count as under water; the outside beyond a cut is left out (the hill goes on there).
r = int(math.ceil(12.0 / CELL))
low = np.where(land & ~np.isnan(top), top, np.where(land, np.inf, np.where((kind == 1) | (owner == 0), -4.0, np.inf)))
floor = np.full((gny, gnx), np.nan)
for j in range(gny):
    for i in range(gnx):
        if not land[j, i]:
            continue
        v = low[max(0, j - r):j + r + 1, max(0, i - r):i + r + 1].min()
        if not np.isfinite(v):
            v = full_top[j, i]
        floor[j, i] = v - 1.0
# the insert our landform applies: target height and its weight (1 under the village)
target = np.full((gny, gnx), np.nan)
weight = np.zeros((gny, gnx))
for j in range(gny):
    for i in range(gnx):
        if land[j, i]:
            target[j, i] = floor[j, i]; weight[j, i] = 1
        elif kind[j, i] == 1:
            # the scan's own sea: our ground kept under the water, shelving off from the quays and
            # rocks so the lake's colour does not show the scan's outline
            near_land = min((math.hypot(a - j, b - i) for a in range(max(0, j - 6), min(gny, j + 7)) for b in range(max(0, i - 6), min(gnx, i + 7)) if land[a, b]), default=7.0) * CELL
            target[j, i] = -2.5 - 6.5 * min(1.0, max(0.0, near_land - 6) / 18); weight[j, i] = 1
        elif owner[j, i] == 1 and dist[j, i] < BAND:
            t = dist[j, i] / BAND
            target[j, i] = src_h[j, i]; weight[j, i] = 1 - t * t * (3 - 2 * t)


# the slope round the cut, smoothed (two passes of a 3 x 3 weighted mean over the band only)
for _ in range(2):
    t2 = target.copy()
    for j in range(gny):
        for i in range(gnx):
            if kind[j, i] != 0 or weight[j, i] <= 0:
                continue
            acc = wsum = 0.0
            for a in range(max(0, j - 1), min(gny, j + 2)):
                for b in range(max(0, i - 1), min(gnx, i + 2)):
                    if kind[a, b] == 0 and weight[a, b] > 0:
                        acc += target[a, b] * weight[a, b]; wsum += weight[a, b]
            t2[j, i] = acc / wsum
    target = t2


def b64(arr, dtype):
    import base64
    return base64.b64encode(np.ascontiguousarray(arr, dtype=dtype).tobytes()).decode("ascii")


# grid rows run along Blender +y; the TS side maps (x, y) → three.js (x, -y)
h_dm = np.where(np.isnan(target), 0, np.round(target * 10)).astype(np.int16)
w_b = np.round(weight * 255).astype(np.uint8)
footprint = {
    "land": int(land.sum()), "sea": int((kind == 1).sum()), "cut": int(cut.sum()),
    "x": [float(co[:, 0].min()), float(co[:, 0].max())], "y": [float(co[:, 1].min()), float(co[:, 1].max())],
}
village = {
    "source": os.path.basename(SRC), "scale": SCALE, "sink": SINK, "seaInFileUnits": sea,
    "note": "village frame: metres, x as three.js x, Blender y = three.js -z, height above the scan's sea; ground grid rows along +y (three.js -z)",
    "lods": lod_meta,
    "ground": {"x0": gx0, "y0": gy0, "cell": CELL, "nx": gnx, "ny": gny, "heightDm": b64(h_dm, "<i2"), "weight": b64(w_b, "u1")},
    "lamps": lamps,
    "footprint": footprint,
    "tone": {"gain": GAIN, "contrast": CONTRAST, "saturation": SAT},
}
with open(os.path.join(OUT, "village.json"), "w") as f:
    json.dump(village, f)
print(f"[village] ground insert: land {footprint['land']} sea {footprint['sea']} cut {footprint['cut']} cells; band {BAND} m")

# debug image of the ground insert
dbg = np.zeros((gny, gnx, 3), dtype=np.float32)
dbg[kind == 1] = (0.1, 0.2, 0.6)
dbg[land] = np.stack([np.clip(floor[land] / 45, 0, 1), np.full(land.sum(), 0.5), np.zeros(land.sum())], axis=1)
dbg[cut] = (1, 1, 0)
band = (kind == 0) & (weight > 0)
dbg[band] = np.stack([weight[band], weight[band] * 0.3, weight[band]], axis=1)
dimg = bpy.data.images.new("ground-debug", gnx, gny, alpha=False)
dimg.pixels.foreach_set(np.concatenate([dbg, np.ones((gny, gnx, 1), dtype=np.float32)], axis=2).ravel())
dimg.filepath_raw = os.path.join(OUT, "previews", "ground.png")
dimg.file_format = "PNG"
dimg.save()

# ---------------------------------------------------------------------------- previews
scene = bpy.context.scene
scene.render.engine = "BLENDER_WORKBENCH"
scene.display.shading.light = "FLAT"
scene.display.shading.color_type = "TEXTURE"
scene.render.resolution_x = 1600
scene.render.resolution_y = 1000
scene.world = bpy.data.worlds.new("w")
cam_data = bpy.data.cameras.new("cam")
cam_data.clip_end = 5000
cam = bpy.data.objects.new("cam", cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
for which, o in (("lod0", obj), ("lod1", lod1)):
    for o2 in (obj, lod1):
        o2.hide_render = o2 is not o
    for name, d, dist_m, lens in (("harbour", (0.3, 1, 0.35), 330, 50), ("cliffs", (-0.2, -1, 0.3), 330, 50), ("tip", (-1, 0.15, 0.3), 330, 50), ("far", (0.5, 1, 0.12), 1200, 135)):
        if which == "lod1" and name not in ("far", "harbour"):
            continue
        dv = Vector(d).normalized()
        cam.location = Vector((0, 0, 12)) + dv * dist_m
        cam_data.lens = lens
        cam.rotation_euler = (Vector((0, 0, 12)) - cam.location).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = os.path.join(OUT, "previews", f"{which}-{name}.png")
        bpy.ops.render.render(write_still=True)
print("[village] done")
