"""Flora preparation (Blender, headless): turns source models into the game's levels of detail.

  Blender -b --factory-startup --disable-autoexec -P scripts/flora/prepare.py -- job.json

For each species in the job:
  * near and middle levels: taken from the source's own LOD objects where they exist, otherwise
    reduced here (collapse decimation for wood and rock, card pruning with area compensation for
    foliage so crowns keep their coverage);
  * pivot at the base, real-world scale, Y up, -Z forward (three.js);
  * per-vertex data for shading and wind (crown occlusion, sway weight, phase, flutter);
  * a quantised GLB (KHR_mesh_quantization) with one primitive per material slot and level;
  * impostor passes rendered from the full-detail source: colour+alpha, normal, depth
    (N views around the vertical axis in one orthographic render each);
  * a JSON record: size, collider radius, triangles, material slots and their source images.

Nothing here is specific to one asset; the job file (written by flora-build.mjs) names objects.
"""
import json
import math
import os
import re
import struct
import sys
import time

import bpy
import numpy as np
from mathutils import Matrix

ARGV = sys.argv[sys.argv.index('--') + 1:]
JOB = json.load(open(ARGV[0]))
OUT = JOB['out']
os.makedirs(OUT, exist_ok=True)


def log(*a):
    print('[prep]', *a, flush=True)


# ----------------------------------------------------------------------------- source loading

def open_source(path):
    if path.endswith('.blend'):
        bpy.ops.wm.open_mainfile(filepath=path, use_scripts=False)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=path)


def find_objects(spec):
    """spec: list of exact names or '/regex/' patterns; '*' = every mesh object."""
    out = []
    for s in spec or []:
        if s == '*':
            out += [o for o in bpy.data.objects if o.type == 'MESH']
        elif len(s) > 2 and s[0] == '/' and s[-1] == '/':
            rx = re.compile(s[1:-1])
            out += [o for o in bpy.data.objects if o.type == 'MESH' and rx.search(o.name)]
        else:
            o = bpy.data.objects.get(s)
            if o is None:
                raise RuntimeError(f'object not found: {s}')
            out.append(o)
    seen, uniq = set(), []
    for o in out:
        if o.name not in seen:
            seen.add(o.name)
            uniq.append(o)
    return uniq


# ----------------------------------------------------------------------------- materials

_FIRST = ('Color', 'Base Color', 'A', 'Color1', 'Image', 'Shader', 'BSDF', 'Surface')
_LAST = ('Factor', 'Fac', 'Alpha', 'Strength', 'Scale', 'Distance', 'Midlevel')


def _inputs_in_order(node):
    linked = [s for s in node.inputs if s.is_linked]
    return sorted(linked, key=lambda s: 0 if s.name in _FIRST else 2 if s.name in _LAST else 1)


def _group_output(tree):
    outs = [n for n in tree.nodes if n.type == 'GROUP_OUTPUT']
    return next((n for n in outs if getattr(n, 'is_active_output', False)), outs[0] if outs else None)


def _match(sockets, ref):
    return next((x for x in sockets if x.identifier == ref.identifier), None) or next((x for x in sockets if x.name == ref.name), None)


def _images(socket, depth=0, out=None, stack=()):
    """Image texture nodes feeding a socket, nearest and most colour-like first. Follows node
    groups in both directions (`stack` holds the group nodes we are inside of)."""
    out = [] if out is None else out
    if socket is None or not socket.is_linked or depth > 24:
        return out
    link = socket.links[0]
    node = link.from_node
    if node.type == 'TEX_IMAGE':
        if node.image is not None and node not in out:
            out.append(node)
        return out
    if node.type == 'GROUP' and node.node_tree is not None:
        go = _group_output(node.node_tree)
        inner = _match(go.inputs, link.from_socket) if go is not None else None
        if inner is not None:
            _images(inner, depth + 1, out, stack + (node,))
        return out
    if node.type == 'GROUP_INPUT':
        if stack:
            outer = _match(stack[-1].inputs, link.from_socket)
            if outer is not None:
                _images(outer, depth + 1, out, stack[:-1])
        return out
    for s in _inputs_in_order(node):
        _images(s, depth + 1, out, stack)
    return out


def _find_bsdf(tree, stack=(), depth=0):
    """The Principled BSDF of a material, looking inside node groups: (node, group stack)."""
    for n in tree.nodes:
        if n.type == 'BSDF_PRINCIPLED':
            return n, stack
    if depth < 4:
        for n in tree.nodes:
            if n.type == 'GROUP' and n.node_tree is not None:
                r = _find_bsdf(n.node_tree, stack + (n,), depth + 1)
                if r[0] is not None:
                    return r
    return None, stack


def _all_trees(tree, depth=0):
    yield tree
    if depth < 4:
        for n in tree.nodes:
            if n.type == 'GROUP' and n.node_tree is not None:
                yield from _all_trees(n.node_tree, depth + 1)


def _pick(nodes, srgb):
    """First image node whose colour space matches the role (sRGB for colour, data otherwise)."""
    for n in nodes:
        is_srgb = n.image.colorspace_settings.name.lower().startswith('srgb')
        if is_srgb == srgb:
            return n
    return nodes[0] if nodes else None


def _uv_source(tex_node):
    """Where an image node gets its coordinates: (attribute name or None, [sx, sy, tx, ty, rot])."""
    xform = [1.0, 1.0, 0.0, 0.0, 0.0]
    attr = None
    sock = tex_node.inputs.get('Vector')
    hops = 0
    while sock is not None and sock.is_linked and hops < 10:
        n = sock.links[0].from_node
        hops += 1
        if n.type == 'MAPPING':
            sc, loc, rot = n.inputs['Scale'].default_value, n.inputs['Location'].default_value, n.inputs['Rotation'].default_value
            xform = [xform[0] * sc[0], xform[1] * sc[1], xform[2] + loc[0], xform[3] + loc[1], xform[4] + rot[2]]
            sock = n.inputs.get('Vector')
        elif n.type == 'REROUTE':
            sock = n.inputs[0]
        elif n.type == 'ATTRIBUTE':
            attr = n.attribute_name
            break
        elif n.type == 'UVMAP':
            attr = n.uv_map or None
            break
        else:
            break
    return attr, xform


def describe_material(mat):
    """Finds the colour / alpha / normal / roughness images of a material and whether it is cut out."""
    info = {'name': mat.name if mat else '-', 'color': None, 'alpha': None, 'normal': None, 'rough': None, 'cutout': False,
            'alphaFromColor': False, 'baseColor': [0.5, 0.5, 0.5], 'roughness': 0.8, 'uvAttr': None, 'uvXform': [1.0, 1.0, 0.0, 0.0, 0.0]}
    if mat is None or mat.node_tree is None:
        return info
    bsdf, stack = _find_bsdf(mat.node_tree)
    if bsdf is None:
        return info
    base = bsdf.inputs.get('Base Color')
    info['baseColor'] = [float(c) for c in base.default_value[:3]]
    info['roughness'] = float(bsdf.inputs['Roughness'].default_value)
    n = _pick(_images(base, stack=stack), True)
    if n is not None:
        info['color'] = n.image
        info['uvAttr'], info['uvXform'] = _uv_source(n)
    # alpha: the Principled alpha input, or a transparent mix driven by a texture
    alpha_nodes = _images(bsdf.inputs.get('Alpha'), stack=stack)
    if not alpha_nodes:
        for tree in _all_trees(mat.node_tree):
            for mix in (x for x in tree.nodes if x.type == 'MIX_SHADER'):
                feeds_transparent = any(s.is_linked and s.links[0].from_node.type == 'BSDF_TRANSPARENT' for s in mix.inputs[1:])
                if feeds_transparent:
                    alpha_nodes = _images(mix.inputs[0], stack=stack if tree != mat.node_tree else ())
                    if alpha_nodes:
                        break
            if alpha_nodes:
                break
    if alpha_nodes:
        info['cutout'] = True
        named = [x for x in alpha_nodes if re.search(r'alpha|opacity|mask', x.image.name, re.I)]
        an = (named or alpha_nodes)[0]
        if info['color'] is not None and an.image == info['color']:
            info['alphaFromColor'] = True
        else:
            info['alpha'] = an.image
    nn = _pick(_images(bsdf.inputs.get('Normal'), stack=stack), False)
    if nn is not None:
        info['normal'] = nn.image
    rn = _pick(_images(bsdf.inputs.get('Roughness'), stack=stack), False)
    if rn is not None:
        info['rough'] = rn.image
    return info


def image_ref(img, species_id, slot, role, exported):
    """A reference to an image: the file stem for files on disk, or a PNG exported from a packed image."""
    if img is None:
        return None
    path = bpy.path.abspath(img.filepath) if img.filepath else ''
    if path and os.path.exists(path) and img.packed_file is None:
        return {'file': path}
    key = img.name
    if key in exported:
        return exported[key]
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', os.path.splitext(img.name)[0])[:60]
    out = os.path.join(OUT, f'{species_id}.src.{safe}.png')
    try:
        scene = bpy.context.scene
        old = scene.render.image_settings.file_format
        img2 = img.copy()
        img2.filepath_raw = out
        img2.file_format = 'PNG'
        img2.save()
        bpy.data.images.remove(img2)
        scene.render.image_settings.file_format = old
        exported[key] = {'file': out, 'size': [int(img.size[0]), int(img.size[1])]}
    except Exception as e:  # noqa: BLE001
        log('could not export image', img.name, e)
        exported[key] = None
    return exported[key]


# ----------------------------------------------------------------------------- geometry extraction

def corner_arrays(obj, deps, uv_attr=None):
    """Per-corner arrays of an evaluated object in world space: positions, normals, uvs, material index per triangle."""
    ev = obj.evaluated_get(deps)
    me = ev.to_mesh()
    me.calc_loop_triangles()
    nt = len(me.loop_triangles)
    if nt == 0:
        ev.to_mesh_clear()
        return None
    tri_loops = np.empty(nt * 3, dtype=np.int32)
    me.loop_triangles.foreach_get('loops', tri_loops)
    tri_mat = np.empty(nt, dtype=np.int32)
    me.loop_triangles.foreach_get('material_index', tri_mat)
    loop_vert = np.empty(len(me.loops), dtype=np.int32)
    me.loops.foreach_get('vertex_index', loop_vert)
    co = np.empty(len(me.vertices) * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    try:
        nrm = np.empty(len(me.loops) * 3, dtype=np.float32)
        me.corner_normals.foreach_get('vector', nrm)
    except Exception:  # noqa: BLE001
        nrm = np.empty(len(me.loops) * 3, dtype=np.float32)
        me.loops.foreach_get('normal', nrm)
    nrm = nrm.reshape(-1, 3)
    uv = None
    if uv_attr and uv_attr in me.uv_layers:
        uv = np.empty(len(me.loops) * 2, dtype=np.float32)
        me.uv_layers[uv_attr].data.foreach_get('uv', uv)
        uv = uv.reshape(-1, 2)
    elif me.uv_layers.active is not None and not uv_attr:
        uv = np.empty(len(me.loops) * 2, dtype=np.float32)
        me.uv_layers.active.data.foreach_get('uv', uv)
        uv = uv.reshape(-1, 2)
    if uv is None:
        cands = [a for a in me.attributes if a.domain == 'CORNER' and a.data_type in ('FLOAT2', 'FLOAT_VECTOR') and not a.name.startswith('.')]
        cands.sort(key=lambda a: 0 if a.name == uv_attr else 1 if a.name.lower().startswith('uv') else 2)
        if cands:
            a = cands[0]
            w = 2 if a.data_type == 'FLOAT2' else 3
            buf = np.empty(len(me.loops) * w, dtype=np.float32)
            a.data.foreach_get('vector', buf)
            uv = buf.reshape(-1, w)[:, :2].copy()
        elif me.uv_layers.active is not None:
            uv = np.empty(len(me.loops) * 2, dtype=np.float32)
            me.uv_layers.active.data.foreach_get('uv', uv)
            uv = uv.reshape(-1, 2)
        else:
            uv = np.zeros((len(me.loops), 2), dtype=np.float32)
    M = np.array(obj.matrix_world, dtype=np.float64)
    P = co[loop_vert[tri_loops]].astype(np.float64) @ M[:3, :3].T + M[:3, 3]
    Nm = np.linalg.inv(M[:3, :3]).T
    N = nrm[tri_loops].astype(np.float64) @ Nm.T
    N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
    if np.linalg.det(M[:3, :3]) < 0:  # mirrored object: keep the winding consistent
        P = P.reshape(-1, 3, 3)[:, ::-1].reshape(-1, 3)
        N = N.reshape(-1, 3, 3)[:, ::-1].reshape(-1, 3)
        tl = tri_loops.reshape(-1, 3)[:, ::-1].reshape(-1)
    else:
        tl = tri_loops
    UV = uv[tl]
    mats = [s.material for s in obj.material_slots] or [None]
    ev.to_mesh_clear()
    return {'P': P.astype(np.float32), 'N': N.astype(np.float32), 'UV': UV.astype(np.float32), 'tri_mat': tri_mat, 'mats': mats}


def gather(objs, deps):
    """Joins objects into corner arrays with a global material list."""
    mats, parts = [], []
    for o in objs:
        uv_attr = next((describe_material(sl.material)['uvAttr'] for sl in o.material_slots if sl.material is not None and describe_material(sl.material)['uvAttr']), None)
        a = corner_arrays(o, deps, uv_attr)
        if a is None:
            continue
        # texture mapping nodes (tiling) are folded into the coordinates per material
        for mi, m in enumerate(a['mats']):
            sx, sy, tx, ty, rot = describe_material(m)['uvXform'] if m is not None else (1, 1, 0, 0, 0)
            if (sx, sy, tx, ty, rot) == (1, 1, 0, 0, 0):
                continue
            sel = np.repeat(a['tri_mat'] == mi, 3)
            u, v = a['UV'][sel, 0] * sx, a['UV'][sel, 1] * sy
            c, sn = math.cos(rot), math.sin(rot)
            a['UV'][sel, 0] = u * c - v * sn + tx
            a['UV'][sel, 1] = u * sn + v * c + ty
        remap = []
        for m in a['mats']:
            if m not in mats:
                mats.append(m)
            remap.append(mats.index(m))
        remap = np.array(remap, dtype=np.int32)
        a['tri_mat'] = remap[np.clip(a['tri_mat'], 0, len(remap) - 1)]
        parts.append(a)
    if not parts:
        raise RuntimeError('no geometry in ' + ', '.join(o.name for o in objs))
    return {
        'P': np.concatenate([p['P'] for p in parts]),
        'N': np.concatenate([p['N'] for p in parts]),
        'UV': np.concatenate([p['UV'] for p in parts]),
        'tri_mat': np.concatenate([p['tri_mat'] for p in parts]),
        'mats': mats,
    }


def tri_areas(P):
    t = P.reshape(-1, 3, 3)
    return 0.5 * np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)


def islands(P, tol=1e-4):
    """Connected components of triangles sharing (welded) vertices. Returns a label per triangle."""
    q = np.round(P / tol).astype(np.int64)
    _, vid = np.unique(q, axis=0, return_inverse=True)
    vid = vid.reshape(-1, 3)
    parent = np.arange(int(vid.max()) + 1, dtype=np.int64)

    def find(x):
        root = x
        while parent[root] != root:
            root = parent[root]
        while parent[x] != root:
            parent[x], x = root, parent[x]
        return root

    for a, b, c in vid.tolist():
        ra, rb, rc = find(a), find(b), find(c)
        if rb != ra:
            parent[rb] = ra
        if rc != ra:
            parent[find(c)] = ra
    roots = np.array([find(int(v)) for v in vid[:, 0]], dtype=np.int64)
    _, lab = np.unique(roots, return_inverse=True)
    return lab


def prune_cards(arr, mask_tris, keep_fraction, rng, max_scale=2.4):
    """Removes whole foliage cards at random (largest kept preferentially) and enlarges the rest so
    the summed card area, hence crown coverage, stays the same."""
    if keep_fraction >= 0.999:
        return arr
    P = arr['P']
    idx = np.nonzero(mask_tris)[0]
    if idx.size == 0:
        return arr
    sub = P.reshape(-1, 3, 3)[idx].reshape(-1, 3)
    lab = islands(sub)
    n_isl = int(lab.max()) + 1
    area = np.bincount(lab, weights=tri_areas(sub), minlength=n_isl)
    tris_per = np.bincount(lab, minlength=n_isl)
    target = max(1, int(idx.size * keep_fraction))
    # keep with probability proportional to area: big cards carry the silhouette
    order = np.argsort(-(area * (0.35 + rng.random(n_isl))))
    keep = np.zeros(n_isl, dtype=bool)
    total = 0
    for i in order:
        if total >= target:
            break
        keep[i] = True
        total += int(tris_per[i])
    kept_area = float(area[keep].sum())
    scale = min(max_scale, math.sqrt(float(area.sum()) / max(kept_area, 1e-9)))
    tri_keep = keep[lab]
    # scale each kept island about its centroid
    corner_lab = np.repeat(lab, 3)
    cent = np.zeros((n_isl, 3))
    for k in range(3):
        cent[:, k] = np.bincount(corner_lab, weights=sub[:, k], minlength=n_isl)
    cent /= np.maximum(np.bincount(corner_lab, minlength=n_isl), 1)[:, None]
    sub2 = (cent[corner_lab] + (sub - cent[corner_lab]) * scale).astype(np.float32)
    all_keep = np.ones(P.shape[0] // 3, dtype=bool)
    all_keep[idx] = tri_keep
    P2 = P.copy().reshape(-1, 3, 3)
    P2[idx] = sub2.reshape(-1, 3, 3)
    ck = np.repeat(all_keep, 3)
    return {'P': P2.reshape(-1, 3)[ck], 'N': arr['N'][ck], 'UV': arr['UV'][ck], 'tri_mat': arr['tri_mat'][all_keep], 'mats': arr['mats']}


def decimate_part(arr, mask_tris, ratio):
    """Collapse-decimates the masked triangles (wood, rock) through a temporary Blender mesh."""
    if ratio >= 0.98:
        return arr
    idx = np.nonzero(mask_tris)[0]
    if idx.size < 64:
        return arr
    P = arr['P'].reshape(-1, 3, 3)[idx].reshape(-1, 3)
    UV = arr['UV'].reshape(-1, 3, 2)[idx].reshape(-1, 2)
    tm = arr['tri_mat'][idx]
    q = np.round(P / 1e-5).astype(np.int64)
    uq, inv = np.unique(q, axis=0, return_inverse=True)
    verts = np.zeros((uq.shape[0], 3), dtype=np.float64)
    verts[inv] = P
    faces = inv.reshape(-1, 3)
    good = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])
    faces, tm_g = faces[good], tm[good]
    UVg = UV.reshape(-1, 3, 2)[good].reshape(-1, 2)
    me = bpy.data.meshes.new('tmp_dec')
    me.from_pydata(verts.tolist(), [], faces.tolist())
    me.update()
    if len(me.polygons) != len(faces):  # from_pydata dropped degenerate faces: give up on decimation
        bpy.data.meshes.remove(me)
        return arr
    uvl = me.uv_layers.new(name='UVMap')
    uvl.data.foreach_set('uv', UVg.astype(np.float32).reshape(-1))
    me.polygons.foreach_set('material_index', tm_g.astype(np.int32))
    me.polygons.foreach_set('use_smooth', np.ones(len(me.polygons), dtype=bool))
    for _ in range(int(tm_g.max()) + 1):
        me.materials.append(None)
    ob = bpy.data.objects.new('tmp_dec', me)
    bpy.context.scene.collection.objects.link(ob)
    mod = ob.modifiers.new('dec', 'DECIMATE')
    mod.decimate_type = 'COLLAPSE'
    mod.ratio = max(0.01, ratio)
    mod.use_collapse_triangulate = True
    deps = bpy.context.evaluated_depsgraph_get()
    deps.update()
    a = corner_arrays(ob, deps)
    bpy.data.objects.remove(ob)
    bpy.data.meshes.remove(me)
    if a is None:
        return arr
    keep = ~mask_tris
    ck = np.repeat(keep, 3)
    return {
        'P': np.concatenate([arr['P'][ck], a['P']]),
        'N': np.concatenate([arr['N'][ck], a['N']]),
        'UV': np.concatenate([arr['UV'][ck], a['UV']]),
        'tri_mat': np.concatenate([arr['tri_mat'][keep], a['tri_mat']]),
        'mats': arr['mats'],
    }


def reduce_wood(arr, mask_tris, target, min_ratio=0.3):
    """Wood and rock: separate pieces are dropped smallest first (twigs go, the trunk and limbs
    stay) until a moderate collapse reaches the target; then the rest is collapsed."""
    idx = np.nonzero(mask_tris)[0]
    n = int(idx.size)
    if n <= target * 1.05 or n < 64:
        return arr
    sub = arr['P'].reshape(-1, 3, 3)[idx].reshape(-1, 3)
    lab = islands(sub)
    n_isl = int(lab.max()) + 1
    out = arr
    kept = n
    if n_isl > 1:
        area = np.bincount(lab, weights=tri_areas(sub), minlength=n_isl)
        tris_per = np.bincount(lab, minlength=n_isl)
        # the piece that reaches the ground and the largest piece (the trunk) always stay
        keep = np.zeros(n_isl, dtype=bool)
        keep[int(lab[int(np.argmin(sub[:, 2])) // 3])] = True
        keep[int(np.argmax(area))] = True
        total = int(tris_per[keep].sum())
        budget = target / min_ratio
        for i in np.argsort(-area):
            if keep[i]:
                continue
            if total + int(tris_per[i]) > budget:
                continue
            keep[i] = True
            total += int(tris_per[i])
        all_keep = np.ones(arr['tri_mat'].shape[0], dtype=bool)
        all_keep[idx] = keep[lab]
        ck = np.repeat(all_keep, 3)
        out = {'P': arr['P'][ck], 'N': arr['N'][ck], 'UV': arr['UV'][ck], 'tri_mat': arr['tri_mat'][all_keep], 'mats': arr['mats']}
        mask_tris = mask_tris[all_keep]
        kept = total
    if kept > target * 1.05:
        out = decimate_part(out, mask_tris, target / kept)
    return out


def reduce_to(arr, cutout_mat, target_tris, rng, wood_share=0.4):
    """Brings a level down to about `target_tris`: wood/rock by dropping twigs and collapsing,
    foliage by simplifying and pruning cards."""
    n = arr['tri_mat'].shape[0]
    if n <= target_tris * 1.08:
        return arr
    is_cut = cutout_mat[arr['tri_mat']]
    n_cut, n_op = int(is_cut.sum()), int((~is_cut).sum())
    if n_cut == 0:
        return reduce_wood(arr, ~is_cut, target_tris, min_ratio=0.02)
    if n_op == 0:
        return reduce_foliage(arr, cutout_mat, target_tris, rng)
    # wood gets at most `wood_share` of the budget (but no more than it has)
    op_target = min(n_op, int(target_tris * wood_share))
    cut_target = max(1, target_tris - op_target)
    if cut_target > n_cut:
        cut_target, op_target = n_cut, min(n_op, target_tris - n_cut)
    out = arr
    if op_target < n_op * 0.98:
        out = reduce_wood(out, ~cutout_mat[out['tri_mat']], op_target)
    if cut_target < n_cut * 0.98:
        out = reduce_foliage(out, cutout_mat, cut_target, rng)
    m = cutout_mat[out['tri_mat']]
    log(f"    reduce: wood {n_op} → {int((~m).sum())} (target {op_target}), foliage {n_cut} → {int(m.sum())} (target {cut_target})")
    return out


def reduce_foliage(arr, cutout_mat, cut_target, rng):
    """Cards are first simplified (they keep their outline down to about half their triangles),
    then whole cards are removed and the rest enlarged to keep the crown's coverage."""
    mask = cutout_mat[arr['tri_mat']]
    n_cut = int(mask.sum())
    keep = cut_target / max(n_cut, 1)
    out = arr
    if keep < 0.7:
        out = decimate_part(out, mask, max(0.5, keep / 0.7))
        mask = cutout_mat[out['tri_mat']]
        keep = cut_target / max(int(mask.sum()), 1)
    if keep < 0.98:
        out = prune_cards(out, mask, keep, rng)
    return out


# ----------------------------------------------------------------------------- clumps

def build_clump(spec, names, deps):
    """Gathers several small plants into one patch: a layout of scanned plants, nothing generated.

    The same seed gives the same layout, so another level (other object names, same order) lines up.
    """
    rng = np.random.default_rng(int(spec.get('seed', 1)))
    count, radius = int(spec['count']), float(spec['radius'])
    lo, hi = spec.get('scale', [1.0, 1.0])
    sources = []
    for nm in names:
        a = gather(find_objects([nm]), deps)
        P = a['P'].astype(np.float64)
        zmin = P[:, 2].min()
        h = max(P[:, 2].max() - zmin, 1e-6)
        low = P[P[:, 2] < zmin + 0.15 * h]
        c = low[:, :2].mean(axis=0) if low.shape[0] >= 3 else P[:, :2].mean(axis=0)
        a['P'] = (P - np.array([c[0], c[1], zmin])).astype(np.float32)
        sources.append(a)
    pts = []
    min_sep = radius * 1.5 / math.sqrt(count)
    tries = 0
    while len(pts) < count and tries < 4000:
        tries += 1
        r, th = radius * math.sqrt(rng.random()), rng.random() * math.tau
        p = (r * math.cos(th), r * math.sin(th))
        if all((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 > min_sep ** 2 for q in pts) or tries > 2000:
            pts.append(p)
    mats, parts = [], []
    for i, (x, y) in enumerate(pts):
        a = sources[i % len(sources)]
        yaw, sc = rng.random() * math.tau, lo + (hi - lo) * rng.random()
        c, sn = math.cos(yaw), math.sin(yaw)
        R = np.array([[c, -sn, 0], [sn, c, 0], [0, 0, 1]])
        P = (a['P'].astype(np.float64) * sc) @ R.T + np.array([x, y, 0.0])
        N = a['N'].astype(np.float64) @ R.T
        remap = []
        for m in a['mats']:
            if m not in mats:
                mats.append(m)
            remap.append(mats.index(m))
        parts.append({'P': P.astype(np.float32), 'N': N.astype(np.float32), 'UV': a['UV'], 'tri_mat': np.array(remap, dtype=np.int32)[a['tri_mat']]})
    return {
        'P': np.concatenate([p['P'] for p in parts]), 'N': np.concatenate([p['N'] for p in parts]),
        'UV': np.concatenate([p['UV'] for p in parts]), 'tri_mat': np.concatenate([p['tri_mat'] for p in parts]), 'mats': mats,
    }


# ----------------------------------------------------------------------------- canonical frame

def to_three(v):
    """Blender (x, y, z up) → three.js (x, y up, z): (x, z, -y)."""
    return np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1)


def base_frame(arr, cutout_mat, kind, sp):
    """World-space pivot (Blender axes) at the base of the plant or rock, and the uniform scale."""
    P = arr['P']
    zmin, zmax = float(P[:, 2].min()), float(P[:, 2].max())
    h = max(zmax - zmin, 1e-6)
    is_cut = np.repeat(cutout_mat[arr['tri_mat']], 3)
    solid = P[~is_cut] if (~is_cut).any() else P
    if kind in ('rock', 'cliff', 'log') or sp.get('frame') == 'bbox':
        cx, cy = (P[:, 0].min() + P[:, 0].max()) / 2, (P[:, 1].min() + P[:, 1].max()) / 2
        z0 = zmin
    else:
        sz0 = float(solid[:, 2].min())
        band = solid[solid[:, 2] < sz0 + max(0.03 * h, 1e-4)]
        if kind in ('plant', 'grass') or band.shape[0] < 3:
            lowest = P[P[:, 2] < zmin + 0.12 * h]
            band = lowest if lowest.shape[0] >= 3 else P
            sz0 = zmin
        cx, cy = float(band[:, 0].mean()), float(band[:, 1].mean())
        z0 = sz0
    scale = float(sp.get('scale', 1.0))
    if sp.get('height'):
        scale = float(sp['height']) / h
    return np.array([cx, cy, z0], dtype=np.float64), scale


def apply_frame(arr, pivot, scale, sink, yaw=0.0):
    P = (arr['P'].astype(np.float64) - pivot) * scale
    N = arr['N'].astype(np.float64)
    if yaw:
        c, s = math.cos(yaw), math.sin(yaw)
        R = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])
        P, N = P @ R.T, N @ R.T
    P[:, 2] -= sink
    return {'P': to_three(P).astype(np.float32), 'N': to_three(N).astype(np.float32), 'UV': arr['UV'], 'tri_mat': arr['tri_mat'], 'mats': arr['mats']}


# ----------------------------------------------------------------------------- per-vertex extras

def radial_profile(P, slices=12):
    """Maximum horizontal radius of the points in `slices` height bands (three.js axes, pivot at 0)."""
    h = max(float(P[:, 1].max()), 1e-6)
    r = np.hypot(P[:, 0], P[:, 2])
    band = np.clip((P[:, 1] / h * slices).astype(np.int32), 0, slices - 1)
    prof = np.zeros(slices)
    for i in range(slices):
        m = band == i
        prof[i] = np.percentile(r[m], 97) if m.any() else 0.0
    # fill gaps so interpolation never divides by zero
    mx = max(float(prof.max()), 1e-3)
    prof = np.maximum(prof, 0.08 * mx)
    return h, prof


def vertex_extras(arr, cutout_mat, profile, kind, rng):
    """(occlusion, sway weight, phase, flutter) per corner, 0..1."""
    P = arr['P']
    h, prof = profile
    n = P.shape[0]
    slices = prof.shape[0]
    y = np.clip(P[:, 1] / h, 0, 1)
    f = np.clip(y * slices - 0.5, 0, slices - 1)
    i0 = np.floor(f).astype(np.int32)
    i1 = np.minimum(i0 + 1, slices - 1)
    R = prof[i0] * (1 - (f - i0)) + prof[i1] * (f - i0)
    r = np.hypot(P[:, 0], P[:, 2])
    rel = np.clip(r / np.maximum(R, 1e-4), 0, 1.2)
    is_cut = np.repeat(cutout_mat[arr['tri_mat']], 3)
    if kind in ('rock', 'cliff', 'log'):
        occ = np.clip(0.55 + 0.45 * y / 0.35, 0, 1)  # contact darkening near the ground
        sway = np.zeros(n)
        flutter = np.zeros(n)
    elif kind in ('plant', 'grass'):
        occ = np.clip(0.45 + 0.55 * np.maximum(y * 1.6, rel * 0.8), 0, 1)
        sway = np.clip(y, 0, 1) ** 1.3
        flutter = np.where(is_cut, np.clip(y * 1.2, 0, 1), 0.3 * y)
    else:
        # deep inside the crown is dark; the outer shell and the top are open to the sky
        shell = np.clip((rel - 0.25) / 0.65, 0, 1)
        top = np.clip((y - 0.55) / 0.45, 0, 1)
        occ = np.clip(0.30 + 0.70 * np.maximum(shell, top * 0.9), 0, 1)
        occ = np.where(is_cut, occ, np.clip(0.55 + 0.45 * shell, 0, 1))
        sway = np.clip(r / max(float(prof.max()), 1e-3), 0, 1)
        flutter = np.where(is_cut, 1.0, 0.0)
    # one phase per small neighbourhood so a card or a branch moves as one piece
    cell = max(0.35, 0.06 * h)
    key = (np.floor(P[:, 0] / cell) * 73856093 + np.floor(P[:, 1] / cell) * 19349663 + np.floor(P[:, 2] / cell) * 83492791).astype(np.int64)
    phase = ((key * 2654435761) % 1024) / 1023.0
    return np.stack([occ, sway, phase, flutter], axis=1).astype(np.float32)


# ----------------------------------------------------------------------------- GLB writing

def build_level(arr, extras, slot_of_mat, n_slots, order=None):
    """Indexed, de-duplicated vertex data grouped by slot.

    `order` (optional): a key per triangle; triangles are written in descending key order, so what
    is likely to be in front (the crown's outer shell, the tops of ground cover) is drawn first and
    hides the rest before it is shaded.
    """
    groups = []
    for slot in range(n_slots):
        tri = np.nonzero(slot_of_mat[arr['tri_mat']] == slot)[0]
        if tri.size == 0:
            continue
        if order is not None:
            tri = tri[np.argsort(-order[tri], kind='stable')]
        c = (tri[:, None] * 3 + np.arange(3)[None, :]).reshape(-1)
        P, N, UV, X = arr['P'][c], arr['N'][c], arr['UV'][c], extras[c]
        groups.append({'slot': slot, 'P': P, 'N': N, 'UV': UV, 'X': X})
    return groups


def quantise_group(g, pmin, psize, cutout):
    """Quantises a group's corners and merges identical vertices. Returns typed arrays + uv transform.

    Fewer significant bits than the storage type holds (14-bit positions, 7-bit normals, 5-bit
    shading data): the meshopt codec then packs the zero bits away.
    """
    P = np.clip((g['P'] - pmin) / psize, 0, 1)
    pq = (np.round(P * 16383).astype(np.uint16) << 2)
    nq = (np.clip(np.round(g['N'] * 63), -63, 63).astype(np.int8) * 2).astype(np.int8)
    uv = g['UV'].astype(np.float64).copy()  # v up, as in Blender: textures are loaded bottom-up
    if cutout:
        # whole-tile offsets carry no information on atlas cards: bring each card (connected piece)
        # back to the first tile, as one piece so its vertices stay shared
        lab = islands(g['P'])
        n_isl = int(lab.max()) + 1
        corner_lab = np.repeat(lab, 3)
        lo = np.full((n_isl, 2), np.inf)
        np.minimum.at(lo, corner_lab, uv)
        uv -= np.floor(lo + 1e-6)[corner_lab]
    umin = np.floor(uv.min(axis=0) * 64) / 64
    usize = np.maximum(uv.max(axis=0) - umin, 1e-6)
    ubits = 13 if cutout else 16
    umax = (1 << ubits) - 1
    uq = (np.round(np.clip((uv - umin) / usize, 0, 1) * umax).astype(np.uint16) << (16 - ubits))
    xq = (np.round(np.clip(g['X'], 0, 1) * 31).astype(np.uint8) << 3)
    rec = np.zeros(pq.shape[0], dtype=[('p', np.uint16, 3), ('n', np.int8, 3), ('u', np.uint16, 2), ('x', np.uint8, 4)])
    rec['p'], rec['n'], rec['u'], rec['x'] = pq, nq, uq, xq
    uniq, inv = np.unique(rec, return_inverse=True)
    # stored values are read as value / 65535 (255 for the shading data): fold the bit shifts into the transforms
    return {'slot': g['slot'], 'p': uniq['p'], 'n': uniq['n'], 'u': uniq['u'], 'x': uniq['x'], 'index': inv.astype(np.uint32),
            'uv': [float(umin[0]), float(umin[1]), float(usize[0]) * 65535.0 / (umax << (16 - ubits)), float(usize[1]) * 65535.0 / (umax << (16 - ubits))]}


# a 14-bit position p is stored as p << 2 and read as (p << 2) / 65535
POS_SCALE = 65535.0 / (16383 * 4)


def write_glb(path, levels, slots, pmin, psize):
    """levels: {name: [quantised groups]}. One node per level, one primitive per slot."""
    bin_parts, views, accessors, meshes, nodes = [], [], [], [], []
    offset = 0

    def add_view(data, stride=None, target=None):
        nonlocal offset
        b = data.tobytes()
        pad = (-len(b)) % 4
        bin_parts.append(b + b'\0' * pad)
        v = {'buffer': 0, 'byteOffset': offset, 'byteLength': len(b)}
        if stride:
            v['byteStride'] = stride
        if target:
            v['target'] = target
        views.append(v)
        offset += len(b) + pad
        return len(views) - 1

    def add_accessor(view, comp, count, typ, normalized=False, minmax=None):
        a = {'bufferView': view, 'componentType': comp, 'count': int(count), 'type': typ}
        if normalized:
            a['normalized'] = True
        if minmax:
            a['min'], a['max'] = minmax
        accessors.append(a)
        return len(accessors) - 1

    materials = [{'name': s['name'], 'doubleSided': bool(s['cutout']), 'alphaMode': 'MASK' if s['cutout'] else 'OPAQUE'} for s in slots]
    for lname, groups in levels.items():
        prims = []
        for g in groups:
            n = g['p'].shape[0]
            p4 = np.zeros((n, 4), dtype=np.uint16)
            p4[:, :3] = g['p']
            n4 = np.zeros((n, 4), dtype=np.int8)
            n4[:, :3] = g['n']
            vp = add_view(p4, 8, 34962)
            vn = add_view(n4, 4, 34962)
            vu = add_view(np.ascontiguousarray(g['u']), 4, 34962)
            vx = add_view(np.ascontiguousarray(g['x']), 4, 34962)
            idx = g['index'].astype(np.uint16) if n <= 65535 else g['index'].astype(np.uint32)
            vi = add_view(idx, None, 34963)
            pm = g['p'].min(axis=0).tolist(), g['p'].max(axis=0).tolist()
            prims.append({
                'attributes': {
                    'POSITION': add_accessor(vp, 5123, n, 'VEC3', True, ([m / 65535 for m in pm[0]], [m / 65535 for m in pm[1]])),
                    'NORMAL': add_accessor(vn, 5120, n, 'VEC3', True),
                    'TEXCOORD_0': add_accessor(vu, 5123, n, 'VEC2', True),
                    '_FLORA': add_accessor(vx, 5121, n, 'VEC4', True),
                },
                'indices': add_accessor(vi, 5123 if n <= 65535 else 5125, idx.shape[0], 'SCALAR'),
                'material': g['slot'],
                'extras': {'uv': g['uv']},
            })
        meshes.append({'name': lname, 'primitives': prims})
        nodes.append({'name': lname, 'mesh': len(meshes) - 1, 'translation': [float(x) for x in pmin], 'scale': [float(x) * POS_SCALE for x in psize]})
    gltf = {
        'asset': {'version': '2.0', 'generator': 'strada flora prepare.py'},
        'extensionsUsed': ['KHR_mesh_quantization'],
        'extensionsRequired': ['KHR_mesh_quantization'],
        'scene': 0,
        'scenes': [{'nodes': list(range(len(nodes)))}],
        'nodes': nodes,
        'meshes': meshes,
        'materials': materials,
        'accessors': accessors,
        'bufferViews': views,
        'buffers': [{'byteLength': offset}],
    }
    js = json.dumps(gltf, separators=(',', ':')).encode()
    js += b' ' * ((-len(js)) % 4)
    binary = b''.join(bin_parts)
    with open(path, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(js) + 8 + len(binary)))
        f.write(struct.pack('<I4s', len(js), b'JSON'))
        f.write(js)
        f.write(struct.pack('<I4s', len(binary), b'BIN\0'))
        f.write(binary)
    return 12 + 8 + len(js) + 8 + len(binary)


# ----------------------------------------------------------------------------- impostor baking

def set_engine(scene):
    for name in ('BLENDER_EEVEE', 'BLENDER_EEVEE_NEXT'):
        try:
            scene.render.engine = name
            return name
        except Exception:  # noqa: BLE001
            continue
    raise RuntimeError('no EEVEE engine')


def _const_dot(nt, vec_socket, row):
    d = nt.nodes.new('ShaderNodeVectorMath')
    d.operation = 'DOT_PRODUCT'
    d.inputs[1].default_value = row
    nt.links.new(vec_socket, d.inputs[0])
    return d.outputs['Value']


def _rotate_const(nt, vec_socket, m3):
    """m3 (3 rows) · vector, with constant rows."""
    comb = nt.nodes.new('ShaderNodeCombineXYZ')
    for i, name in enumerate(('X', 'Y', 'Z')):
        nt.links.new(_const_dot(nt, vec_socket, tuple(m3[i])), comb.inputs[name])
    return comb.outputs[0]


def pass_material(info, mode, crown, cache, view=None):
    """An emission-only material for one bake pass: 'color', 'normal' or 'depth'.

    `view` (normal pass only): {'inv': 3x3 world→canonical rotation, 'offset': tile centre in world}.
    """
    key = (info['key'], mode, view['index'] if (view and mode == 'normal') else -1)
    if key in cache:
        return cache[key]
    m = bpy.data.materials.new(f'bake_{mode}_{len(cache)}')
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    emit = nt.nodes.new('ShaderNodeEmission')
    alpha_socket = None
    uv_socket = None
    if info.get('uvAttr'):
        at = nt.nodes.new('ShaderNodeAttribute')
        at.attribute_name = info['uvAttr']
        uv_socket = at.outputs['Vector']
    sx, sy, tx, ty, rot = info.get('uvXform', [1, 1, 0, 0, 0])

    def image_node(img, mapped):
        t = nt.nodes.new('ShaderNodeTexImage')
        t.image = img
        src = uv_socket
        if mapped and (sx, sy, tx, ty, rot) != (1, 1, 0, 0, 0):
            if src is None:
                tcn = nt.nodes.new('ShaderNodeTexCoord')
                src = tcn.outputs['UV']
            mp = nt.nodes.new('ShaderNodeMapping')
            mp.inputs['Scale'].default_value = (sx, sy, 1)
            mp.inputs['Location'].default_value = (tx, ty, 0)
            mp.inputs['Rotation'].default_value = (0, 0, rot)
            nt.links.new(src, mp.inputs['Vector'])
            src = mp.outputs['Vector']
        if src is not None:
            nt.links.new(src, t.inputs['Vector'])
        return t

    if info['cutout']:
        a_img = info['alpha'] or (info['color'] if info['alphaFromColor'] else None)
        if a_img is not None:
            ta = image_node(a_img, True)
            alpha_socket = ta.outputs['Alpha'] if (info['alpha'] is None) else ta.outputs['Color']
    if mode == 'color':
        # albedo × the same crown occlusion the mesh levels are shaded with ('fx'.r, see vertex_extras)
        at = nt.nodes.new('ShaderNodeAttribute')
        at.attribute_name = 'fx'
        sep = nt.nodes.new('ShaderNodeSeparateColor')
        nt.links.new(at.outputs['Color'], sep.inputs[0])
        shade = nt.nodes.new('ShaderNodeMath')
        shade.operation = 'MULTIPLY_ADD'
        shade.inputs[1].default_value = 0.55 if info['cutout'] else 0.5
        shade.inputs[2].default_value = 0.45 if info['cutout'] else 0.5
        nt.links.new(sep.outputs[0], shade.inputs[0])
        mul = nt.nodes.new('ShaderNodeVectorMath')
        mul.operation = 'SCALE'
        nt.links.new(shade.outputs[0], mul.inputs['Scale'])
        if info['color'] is not None:
            tc = image_node(info['color'], True)
            nt.links.new(tc.outputs['Color'], mul.inputs[0])
        else:
            mul.inputs[0].default_value = info['baseColor']
        nt.links.new(mul.outputs[0], emit.inputs['Color'])
    elif mode == 'normal':
        geo = nt.nodes.new('ShaderNodeNewGeometry')
        # face the camera: flip back faces
        flip = nt.nodes.new('ShaderNodeVectorMath')
        flip.operation = 'SCALE'
        sign = nt.nodes.new('ShaderNodeMapRange')
        sign.inputs['From Min'].default_value, sign.inputs['From Max'].default_value = 0, 1
        sign.inputs['To Min'].default_value, sign.inputs['To Max'].default_value = 1, -1
        nt.links.new(geo.outputs['Backfacing'], sign.inputs['Value'])
        nt.links.new(geo.outputs['Normal'], flip.inputs[0])
        nt.links.new(sign.outputs['Result'], flip.inputs['Scale'])
        vec = _rotate_const(nt, flip.outputs[0], view['inv'])  # canonical space (Blender axes)
        if info['cutout'] and crown is not None:
            # foliage: bend toward the crown's outward direction (soft volume, as at run time)
            sub = nt.nodes.new('ShaderNodeVectorMath')
            sub.operation = 'SUBTRACT'
            sub.inputs[1].default_value = view['offset']
            nt.links.new(geo.outputs['Position'], sub.inputs[0])
            p_can = _rotate_const(nt, sub.outputs[0], view['inv'])
            rel = nt.nodes.new('ShaderNodeVectorMath')
            rel.operation = 'SUBTRACT'
            rel.inputs[1].default_value = crown['rel_center']
            nt.links.new(p_can, rel.inputs[0])
            div = nt.nodes.new('ShaderNodeVectorMath')
            div.operation = 'DIVIDE'
            div.inputs[1].default_value = crown['radii']
            nt.links.new(rel.outputs[0], div.inputs[0])
            nrm = nt.nodes.new('ShaderNodeVectorMath')
            nrm.operation = 'NORMALIZE'
            nt.links.new(div.outputs[0], nrm.inputs[0])
            mix = nt.nodes.new('ShaderNodeMix')
            mix.data_type = 'VECTOR'
            mix.inputs['Factor'].default_value = 0.6
            nt.links.new(vec, mix.inputs['A'])
            nt.links.new(nrm.outputs[0], mix.inputs['B'])
            n2 = nt.nodes.new('ShaderNodeVectorMath')
            n2.operation = 'NORMALIZE'
            nt.links.new(mix.outputs['Result'], n2.inputs[0])
            vec = n2.outputs[0]
        # Blender axes (x, y, z) → three.js (x, z, -y), packed to 0..1
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        nt.links.new(vec, sep.inputs[0])
        neg = nt.nodes.new('ShaderNodeMath')
        neg.operation = 'MULTIPLY'
        neg.inputs[1].default_value = -1
        nt.links.new(sep.outputs['Y'], neg.inputs[0])
        comb = nt.nodes.new('ShaderNodeCombineXYZ')
        nt.links.new(sep.outputs['X'], comb.inputs['X'])
        nt.links.new(sep.outputs['Z'], comb.inputs['Y'])
        nt.links.new(neg.outputs[0], comb.inputs['Z'])
        pack = nt.nodes.new('ShaderNodeVectorMath')
        pack.operation = 'MULTIPLY_ADD'
        pack.inputs[1].default_value = (0.5, 0.5, 0.5)
        pack.inputs[2].default_value = (0.5, 0.5, 0.5)
        nt.links.new(comb.outputs[0], pack.inputs[0])
        nt.links.new(pack.outputs[0], emit.inputs['Color'])
    else:  # depth: distance toward the camera from the plane through the tile centre, in units of the tile half-width
        geo = nt.nodes.new('ShaderNodeNewGeometry')
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        nt.links.new(geo.outputs['Position'], sep.inputs[0])
        mr = nt.nodes.new('ShaderNodeMapRange')
        mr.inputs['From Min'].default_value = crown['depth_half']
        mr.inputs['From Max'].default_value = -crown['depth_half']
        mr.inputs['To Min'].default_value, mr.inputs['To Max'].default_value = 0, 1
        nt.links.new(sep.outputs['Y'], mr.inputs['Value'])
        nt.links.new(mr.outputs['Result'], emit.inputs['Color'])
    if alpha_socket is not None:
        tr = nt.nodes.new('ShaderNodeBsdfTransparent')
        mix = nt.nodes.new('ShaderNodeMixShader')
        nt.links.new(alpha_socket, mix.inputs[0])
        nt.links.new(tr.outputs[0], mix.inputs[1])
        nt.links.new(emit.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], out.inputs['Surface'])
        for attr, v in (('surface_render_method', 'DITHERED'), ('blend_method', 'HASHED')):
            try:
                setattr(m, attr, v)
            except Exception:  # noqa: BLE001
                pass
    else:
        nt.links.new(emit.outputs[0], out.inputs['Surface'])
    m.use_backface_culling = False
    cache[key] = m
    return m


def choose_grid(views, aspect):
    """(cols, rows) of the atlas so a tile's height/width is close to the subject's."""
    best = None
    for cols in range(1, views + 1):
        if views % cols:
            continue
        rows = views // cols
        tile_aspect = cols / rows  # square atlas: tile h/w = cols/rows
        err = abs(math.log(tile_aspect / aspect))
        if best is None or err < best[0]:
            best = (err, cols, rows)
    return best[1], best[2]


def bake_mesh(name, arr, X, slot_of_mat, n_slots):
    """A Blender mesh of a prepared level (three.js axes → Blender), with UVs, slots and the 'fx' data."""
    P, N = arr['P'].astype(np.float64), arr['N'].astype(np.float64)
    Pb = np.stack([P[:, 0], -P[:, 2], P[:, 1]], axis=1)
    Nb = np.stack([N[:, 0], -N[:, 2], N[:, 1]], axis=1)
    n = Pb.shape[0]
    me = bpy.data.meshes.new(name)
    me.from_pydata(Pb.tolist(), [], np.arange(n, dtype=np.int64).reshape(-1, 3).tolist())
    uvl = me.uv_layers.new(name='UVMap')
    uvl.data.foreach_set('uv', arr['UV'].astype(np.float32).reshape(-1))
    me.polygons.foreach_set('material_index', slot_of_mat[arr['tri_mat']].astype(np.int32))
    me.polygons.foreach_set('use_smooth', np.ones(len(me.polygons), dtype=bool))
    ca = me.color_attributes.new('fx', 'FLOAT_COLOR', 'POINT')
    ca.data.foreach_set('color', X.astype(np.float32).reshape(-1))
    for _ in range(n_slots):
        me.materials.append(None)
    me.update()
    try:
        me.normals_split_custom_set(Nb.tolist())
    except Exception as e:  # noqa: BLE001
        log('  custom normals not set:', e)
    return me


def bake_impostor(sp, arr, X, slot_of_mat, slot_infos, dims, imp=None, arc=2 * math.pi, passes=('color', 'normal', 'depth'), suffix=''):
    """Renders colour, normal and depth atlases of a prepared level (canonical frame, three.js axes).

    One orthographic render per pass: every view is a rotated instance of the same mesh on a grid.
    `arc` is the range of azimuths the views cover (2π for impostors, π for two-sided cards).
    """
    imp = imp if imp is not None else (sp.get('impostor') or {})
    views = int(imp.get('views', 12))
    size = int(imp.get('size', 2048))
    elev = math.radians(float(imp.get('elevation', 10)))
    H, R, sink = dims['height'], dims['radius'], dims['sink']
    # card: width 2R, height covers the subject seen from `elev`
    card_w = 2 * R * 1.04
    card_h = (H * math.cos(elev) + 2 * R * math.sin(elev)) * 1.04
    cols, rows = choose_grid(views, card_h / card_w)
    tile_w, tile_h = size // cols, size // rows
    # fit the card in the tile keeping its aspect
    fit = min(tile_w / card_w, tile_h / card_h)
    world_per_px = 1.0 / fit
    tile_world_w, tile_world_h = tile_w * world_per_px, tile_h * world_per_px

    scene = bpy.data.scenes.new('bake')
    bpy.context.window.scene = scene
    engine = set_engine(scene)
    scene.render.resolution_x, scene.render.resolution_y = size, size
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.image_settings.color_depth = '8'
    scene.render.dither_intensity = 0
    scene.render.filter_size = 1.2
    for attr, v in (('use_gtao', False), ('use_shadows', False), ('use_raytracing', False), ('use_bloom', False)):
        try:
            setattr(scene.eevee, attr, v)
        except Exception:  # noqa: BLE001
            pass
    world = bpy.data.worlds.new('bake_world')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0, 0, 0, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 0
    scene.world = world

    # the subject spans z in [-sink, H - sink] in Blender axes; its centre goes to the tile centre
    centre_z = H / 2 - sink
    crown = {'rel_center': (0.0, 0.0, dims['crown_center'] - centre_z), 'radii': (max(dims['crown_rx'], 1e-3), max(dims['crown_rx'], 1e-3), max(dims['crown_ry'], 1e-3)), 'depth_half': R * 1.04}

    cam_data = bpy.data.cameras.new('bake_cam')
    cam_data.type = 'ORTHO'
    cam_data.ortho_scale = max(cols * tile_world_w, rows * tile_world_h)
    cam_data.clip_start, cam_data.clip_end = 0.1, 4 * R + 200
    cam = bpy.data.objects.new('bake_cam', cam_data)
    scene.collection.objects.link(cam)
    cam.location = (0, -(2 * R + 50), 0)
    cam.rotation_euler = (math.pi / 2, 0, 0)
    scene.camera = cam

    me = bake_mesh(f"bake_{sp['id']}", arr, X, slot_of_mat, len(slot_infos))
    made = []
    mat_cache = {}
    for v in range(views):
        col, row = v % cols, v // cols
        tx = (col + 0.5 - cols / 2) * tile_world_w
        tz = (rows / 2 - row - 0.5) * tile_world_h
        az = arc * v / views
        view_rot = Matrix.Rotation(-elev, 4, 'X') @ Matrix.Rotation(az, 4, 'Z')
        inv = view_rot.to_3x3().inverted()
        view = {'index': v, 'inv': [tuple(inv[i]) for i in range(3)], 'offset': (tx, 0.0, tz)}
        d = bpy.data.objects.new(f'bake_{v}', me)
        d.matrix_world = Matrix.Translation((tx, 0, tz)) @ view_rot @ Matrix.Translation((0, 0, -centre_z))
        scene.collection.objects.link(d)
        made.append((d, view))
    results = {}
    tmpdir = os.path.join(OUT, '_bake')
    os.makedirs(tmpdir, exist_ok=True)
    samples = int(imp.get('samples', 24))
    for mode in passes:
        scene.view_settings.view_transform = 'Standard' if mode == 'color' else 'Raw'
        try:
            scene.eevee.taa_render_samples = samples if mode == 'color' else max(8, samples // 2)
        except Exception:  # noqa: BLE001
            pass
        try:
            scene.view_settings.look = 'None'
        except Exception:  # noqa: BLE001
            pass
        scene.view_settings.exposure, scene.view_settings.gamma = 0, 1
        for d, view in made:
            for i, info in enumerate(slot_infos):
                d.material_slots[i].link = 'OBJECT'
                d.material_slots[i].material = pass_material(info, mode, crown, mat_cache, view)
        path = os.path.join(tmpdir, f"{sp['id']}.{suffix}{mode}.png")
        scene.render.filepath = path
        t0 = time.time()
        bpy.ops.render.render(write_still=True, scene=scene.name)
        log(f"  bake {mode}: {time.time() - t0:.1f}s ({engine}, {size}px, {views} views {cols}x{rows})")
        results[mode] = path
    for d, _ in made:
        bpy.data.objects.remove(d)
    bpy.data.meshes.remove(me)
    bpy.data.objects.remove(cam)
    bpy.data.scenes.remove(scene)
    return {
        'views': views, 'cols': cols, 'rows': rows, 'size': size, 'elevationDeg': math.degrees(elev), 'arc': arc,
        'tileWorld': [tile_world_w, tile_world_h], 'card': [card_w, card_h], 'centerY': centre_z, 'depthHalf': R * 1.04,
        'files': results,
    }


def card_geometry(b, segments=2):
    """Crossed, two-sided quads showing the baked side views of a plant (three.js axes).

    Returns (P, N, UV, X) per corner. View k was baked looking at the plant from azimuth k·arc/views,
    so its quad stands in the vertical plane across that direction.
    """
    views, cols, rows = b['views'], b['cols'], b['rows']
    tw, th = b['tileWorld']
    cw, ch = b['card']
    P, N, UV, X = [], [], [], []
    y_bot, y_top = b['centerY'] - ch / 2, b['centerY'] + ch / 2
    for v in range(views):
        az = b['arc'] * v / views
        right = np.array([math.cos(az), 0.0, math.sin(az)])
        col, row = v % cols, v // cols
        u0, u1 = (col + 0.5 - 0.5 * cw / tw) / cols, (col + 0.5 + 0.5 * cw / tw) / cols
        v_top, v_bot = 1 - (row + 0.5 - 0.5 * ch / th) / rows, 1 - (row + 0.5 + 0.5 * ch / th) / rows
        for sgm in range(segments):
            f0, f1 = sgm / segments, (sgm + 1) / segments
            ya, yb = y_bot + (y_top - y_bot) * f0, y_bot + (y_top - y_bot) * f1
            va, vb = v_bot + (v_top - v_bot) * f0, v_bot + (v_top - v_bot) * f1
            quad = [(-cw / 2, ya, u0, va, f0), (cw / 2, ya, u1, va, f0), (cw / 2, yb, u1, vb, f1), (-cw / 2, yb, u0, vb, f1)]
            for i in (0, 1, 2, 0, 2, 3):
                x, y, uu, vv, f = quad[i]
                P.append(right * x + np.array([0.0, y, 0.0]))
                N.append([0.0, 1.0, 0.0])
                UV.append([uu, vv])
                # occlusion is in the picture; sway and flutter grow with height; one phase per card
                X.append([1.0, f ** 1.3, (v + 0.5) / views, 0.6 * f])
    return np.array(P, dtype=np.float32), np.array(N, dtype=np.float32), np.array(UV, dtype=np.float32), np.array(X, dtype=np.float32)


def opaque_texel(info):
    """UV of a fully opaque texel of a cut-out material's alpha, or None. Wood triangles of the
    shadow level point there, so one draw with the foliage texture casts the whole plant's shadow."""
    img = info['alpha'] or info['color']
    if img is None or img.size[0] == 0:
        return None
    w, h = int(img.size[0]), int(img.size[1])
    try:
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
    except Exception as e:  # noqa: BLE001
        log('  alpha not readable:', e)
        return None
    a = px.reshape(h, w, 4)[:, :, 0 if info['alpha'] is not None else 3]
    n = 64
    bh, bw = h // n, w // n
    if bh < 1 or bw < 1:
        return None
    blocks = a[:bh * n, :bw * n].reshape(n, bh, n, bw).min(axis=(1, 3))
    best = np.unravel_index(int(np.argmax(blocks)), blocks.shape)
    if blocks[best] < 0.9:
        return None
    return [float((best[1] + 0.5) / n), float((best[0] + 0.5) / n)]


# ----------------------------------------------------------------------------- one species

def prepare_species(sp):
    t0 = time.time()
    kind = sp['kind']
    rng = np.random.default_rng(abs(hash(sp['id'])) % (2 ** 32))
    deps = bpy.context.evaluated_depsgraph_get()
    clump = sp.get('clump')
    hi_objs = find_objects(sp.get('hi'))
    near_objs = find_objects(sp.get('near')) or hi_objs
    mid_objs = find_objects(sp.get('mid'))
    if not near_objs and not clump:
        raise RuntimeError('no near objects')

    near = build_clump(clump, clump['objects'], deps) if clump else gather(near_objs, deps)
    mats = near['mats']
    infos = [describe_material(m) for m in mats]
    for i, m in enumerate(mats):
        infos[i]['mat'] = m
    force_cut = sp.get('cutout')  # optional regex of material names to treat as cut-out
    for inf in infos:
        if force_cut and re.search(force_cut, inf['name']):
            inf['cutout'] = True
            if inf['alpha'] is None and inf['color'] is not None:
                inf['alphaFromColor'] = True
        if sp.get('opaque') and re.search(sp['opaque'], inf['name']):
            inf['cutout'] = False
    drop = sp.get('drop')
    cutout_mat = np.array([inf['cutout'] for inf in infos], dtype=bool)

    def filter_drop(arr):
        if not drop:
            return arr
        keep_mat = np.array([re.search(drop, describe_material(m)['name']) is None for m in arr['mats']], dtype=bool)
        kt = keep_mat[arr['tri_mat']]
        ck = np.repeat(kt, 3)
        return {'P': arr['P'][ck], 'N': arr['N'][ck], 'UV': arr['UV'][ck], 'tri_mat': arr['tri_mat'][kt], 'mats': arr['mats']}

    def align(arr):
        """Re-expresses another level's material indices in the near level's material list."""
        remap = []
        for m in arr['mats']:
            if m in mats:
                remap.append(mats.index(m))
            else:
                mats.append(m)
                inf = describe_material(m)
                inf['mat'] = m
                if force_cut and re.search(force_cut, inf['name']):
                    inf['cutout'] = True
                infos.append(inf)
                remap.append(len(mats) - 1)
        arr['tri_mat'] = np.array(remap, dtype=np.int32)[arr['tri_mat']]
        arr['mats'] = mats
        return arr

    near = filter_drop(near)
    if kind == 'cliff' and 'yawDeg' not in sp:
        # scanned rock faces are open shells: turn the piece so its face looks along +Z (three.js)
        t = near['P'].astype(np.float64).reshape(-1, 3, 3)
        nrm = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]).sum(axis=0)
        sp = {**sp, 'yawDeg': math.degrees(-math.pi / 2 - math.atan2(nrm[1], nrm[0]))}
    pivot, scale = base_frame(near, cutout_mat, kind, sp)
    h_raw = float(near['P'][:, 2].max() - near['P'][:, 2].min())
    sink = float(sp.get('sink', 0.0)) if 'sink' in sp else {'tree': 0.06, 'sapling': 0.03, 'shrub': 0.03, 'rock': 0.10 * h_raw * scale, 'cliff': 0.0, 'log': 0.04 * h_raw * scale}.get(kind, 0.0)
    yaw = math.radians(float(sp.get('yawDeg', 0.0)))

    near_tris_src = near['tri_mat'].shape[0]
    near_target = int(sp.get('nearTris', 10 ** 9))
    near_r = reduce_to(near, cutout_mat, near_target, rng, wood_share=float(sp.get('woodShare', 0.4)))
    if clump and clump.get('mid'):
        mid = align(build_clump(clump, clump['mid'], deps))
        cutout_mat = np.array([inf['cutout'] for inf in infos], dtype=bool)
    elif mid_objs:
        mid = align(filter_drop(gather(mid_objs, deps)))
        cutout_mat = np.array([inf['cutout'] for inf in infos], dtype=bool)
    else:
        mid = near_r
    mid_target = int(sp.get('midTris', max(200, near_r['tri_mat'].shape[0] // 4)))
    mid_r = reduce_to(mid, cutout_mat, mid_target, rng, wood_share=float(sp.get('midWoodShare', 0.3)))

    near_c = apply_frame(near_r, pivot, scale, sink, yaw)
    mid_c = apply_frame(mid_r, pivot, scale, sink, yaw)

    # dimensions from the near level (three.js axes, pivot at origin)
    P = near_c['P']
    height = float(P[:, 1].max())
    radius = float(np.percentile(np.hypot(P[:, 0], P[:, 2]), 99.5))
    is_cut_c = np.repeat(cutout_mat[near_c['tri_mat']], 3)
    fol = P[is_cut_c] if is_cut_c.any() else P
    crown_lo, crown_hi = float(np.percentile(fol[:, 1], 2)), float(fol[:, 1].max())
    crown_center = (crown_lo + crown_hi) / 2
    crown_ry = max((crown_hi - crown_lo) / 2, 1e-3)
    crown_rx = max(float(np.percentile(np.hypot(fol[:, 0], fol[:, 2]), 97)), 1e-3)
    solid = P[~is_cut_c] if (~is_cut_c).any() else P
    if kind in ('tree', 'sapling'):
        band = solid[(solid[:, 1] > min(0.6, 0.05 * height)) & (solid[:, 1] < min(1.5, 0.12 * height))]
        if band.shape[0] < 6:
            band = solid[solid[:, 1] < 0.15 * height]
        collider = float(np.percentile(np.hypot(band[:, 0] - band[:, 0].mean(), band[:, 2] - band[:, 2].mean()), 90)) if band.shape[0] else 0.1
    elif kind in ('rock', 'cliff', 'log'):
        collider = float(np.percentile(np.hypot(P[:, 0], P[:, 2]), 80))
    else:
        collider = 0.0

    profile = radial_profile(P)
    x_near = vertex_extras(near_c, cutout_mat, profile, kind, rng)
    x_mid = vertex_extras(mid_c, cutout_mat, profile, kind, rng)

    # slots: merge materials that use the same images
    exported = {}
    slot_keys, slots, slot_of_mat = [], [], np.zeros(len(infos), dtype=np.int32)
    used = set(np.unique(near_c['tri_mat']).tolist()) | set(np.unique(mid_c['tri_mat']).tolist())
    if sp.get('cards'):
        used |= set(np.unique(near['tri_mat']).tolist())
    for i, inf in enumerate(infos):
        if i not in used:
            continue
        key = (inf['color'].name if inf['color'] else None, inf['alpha'].name if inf['alpha'] else None, inf['cutout'])
        if key in slot_keys:
            slot_of_mat[i] = slot_keys.index(key)
            continue
        slot_keys.append(key)
        slot_of_mat[i] = len(slots)
        n = len(slots)
        slots.append({
            'name': ('leaf' if inf['cutout'] else 'wood') + str(n),
            'source': inf['name'],
            'cutout': bool(inf['cutout']),
            'alphaFromColor': bool(inf['alphaFromColor']),
            'baseColor': inf['baseColor'],
            'roughness': inf['roughness'],
            'images': {
                'color': image_ref(inf['color'], sp['id'], n, 'color', exported),
                'alpha': image_ref(inf['alpha'], sp['id'], n, 'alpha', exported),
                'normal': image_ref(inf['normal'], sp['id'], n, 'normal', exported),
                'rough': image_ref(inf['rough'], sp['id'], n, 'rough', exported),
            },
        })

    def slot_infos_now():
        out = []
        for n in range(len(slots)):
            inf = next(infos[i] for i in range(len(infos)) if i in used and slot_of_mat[i] == n)
            out.append({**inf, 'key': f"{sp['id']}:{n}", 'uvAttr': None, 'uvXform': [1.0, 1.0, 0.0, 0.0, 0.0]})
        return out

    dims = {'height': height + sink, 'radius': radius, 'sink': sink, 'crown_center': crown_center, 'crown_rx': crown_rx, 'crown_ry': crown_ry}
    cards = sp.get('cards')
    card_record = None
    if cards:
        # the far level of small plants: crossed cards showing side views of the full plant
        src_c = apply_frame(near if cards.get('dense', True) else near_r, pivot, scale, sink, yaw)
        x_src = vertex_extras(src_c, cutout_mat, profile, kind, rng)
        bake = bake_impostor(sp, src_c, x_src, slot_of_mat, slot_infos_now(), dims,
                             imp={'views': int(cards.get('views', 3)), 'size': int(cards.get('size', 1024)), 'elevation': float(cards.get('elevation', 8)), 'samples': 32},
                             arc=math.pi, passes=('color',), suffix='cards.')
        cP, cN, cUV, cX = card_geometry(bake, int(cards.get('segments', 2)))
        card_slot = {'name': 'card', 'source': 'cards', 'cutout': True, 'alphaFromColor': True, 'baseColor': [0.2, 0.3, 0.1], 'roughness': 0.7,
                     'images': {'color': {'file': bake['files']['color']}, 'alpha': None, 'normal': None, 'rough': None}}
        card_arr = {'P': cP, 'N': cN, 'UV': cUV, 'tri_mat': np.full(cP.shape[0] // 3, len(infos), dtype=np.int32), 'mats': mats}
        if cards.get('only'):
            slots = [card_slot]
            slot_of_mat = np.append(np.zeros(len(infos), dtype=np.int32), 0)
            near_c, x_near = card_arr, cX
        else:
            slots.append(card_slot)
            slot_of_mat = np.append(slot_of_mat, len(slots) - 1)
        mid_c, x_mid = card_arr, cX
        card_record = {'views': bake['views'], 'only': bool(cards.get('only'))}

    # shadow level: a very light stand-in drawn only into the shadow maps, as ONE draw: its wood
    # triangles sample an opaque texel of the foliage texture
    shadow_c = x_shadow = None
    if kind in ('tree', 'sapling') and not cards and sp.get('shadowTris', 1) != 0:
        cut_slots = [n for n in range(len(slots)) if slots[n]['cutout']]
        if cut_slots:
            tri_slot_mid = slot_of_mat[mid_r['tri_mat']]
            main_slot = max(cut_slots, key=lambda n: int((tri_slot_mid == n).sum()))
            main_info = next(infos[i] for i in range(len(infos)) if i in used and slot_of_mat[i] == main_slot)
            uv0 = opaque_texel(main_info)
            if uv0 is not None:
                target = int(sp.get('shadowTris', max(160, mid_r['tri_mat'].shape[0] // 4)))
                sh = reduce_to(mid_r, cutout_mat, target, rng, wood_share=0.2)
                sh_c = apply_frame(sh, pivot, scale, sink, yaw)
                keep = cutout_mat[sh_c['tri_mat']] == False  # noqa: E712  (wood)
                other_cut = cutout_mat[sh_c['tri_mat']] & (slot_of_mat[sh_c['tri_mat']] != main_slot)
                # foliage of other slots is dropped; wood moves onto the opaque texel
                drop_t = other_cut
                ck = np.repeat(~drop_t, 3)
                UV = sh_c['UV'][ck].copy()
                wood_c = np.repeat(keep[~drop_t], 3)
                UV[wood_c] = uv0
                main_mat = next(i for i in range(len(infos)) if i in used and slot_of_mat[i] == main_slot)
                shadow_c = {'P': sh_c['P'][ck], 'N': sh_c['N'][ck], 'UV': UV, 'tri_mat': np.full(int((~drop_t).sum()), main_mat, dtype=np.int32), 'mats': mats}
                x_shadow = vertex_extras(shadow_c, np.ones(len(cutout_mat), dtype=bool), profile, kind, rng)

    allP = np.concatenate([near_c['P'], mid_c['P']] + ([shadow_c['P']] if shadow_c is not None else []))
    pmin = allP.min(axis=0) - 1e-4
    psize = np.maximum(allP.max(axis=0) - pmin + 1e-4, 1e-4)
    levels = {}
    stats = {}
    def draw_order(arr):
        """Outer shell first for crowns, tops first for ground cover; solids keep their order."""
        c = arr['P'].reshape(-1, 3, 3).mean(axis=1)
        if kind in ('plant', 'grass'):
            return c[:, 1]
        if kind in ('tree', 'sapling', 'shrub'):
            return np.hypot(c[:, 0] / max(crown_rx, 1e-3), c[:, 2] / max(crown_rx, 1e-3)) + np.abs(c[:, 1] - crown_center) / max(crown_ry, 1e-3) * 0.6
        return None

    for lname, arr, X in (('near', near_c, x_near), ('mid', mid_c, x_mid)) + ((('shadow', shadow_c, x_shadow),) if shadow_c is not None else ()):
        groups = [quantise_group(g, pmin, psize, bool(slots[g['slot']]['cutout'])) for g in build_level(arr, X, slot_of_mat, len(slots), draw_order(arr))]
        levels[lname] = groups
        stats[lname] = {'triangles': int(sum(g['index'].shape[0] for g in groups) // 3), 'vertices': int(sum(g['p'].shape[0] for g in groups)),
                        'groups': [{'slot': g['slot'], 'triangles': int(g['index'].shape[0] // 3), 'uv': g['uv']} for g in groups]}
    glb = os.path.join(OUT, f"{sp['id']}.glb")
    glb_bytes = write_glb(glb, levels, slots, pmin, psize)

    record = {
        'id': sp['id'], 'kind': kind, 'tags': sp.get('tags', []),
        'height': round(height, 3), 'radius': round(radius, 3), 'colliderRadius': round(collider, 3),
        'triangles': stats['near']['triangles'],
        'levels': stats,
        'sourceTriangles': int(near_tris_src),
        'crown': {'centerY': round(crown_center, 3), 'radiusY': round(crown_ry, 3), 'radiusXZ': round(crown_rx, 3)},
        'bounds': {'min': [round(float(x), 5) for x in pmin], 'max': [round(float(x), 5) for x in (pmin + psize * POS_SCALE)]},
        'slots': slots,
        'glb': os.path.basename(glb), 'glbBytes': glb_bytes, 'look': sp.get('look'), 'src': sp.get('src'),
        'scale': scale,
    }

    if card_record:
        record['cards'] = card_record
    if sp.get('impostor') is not None and sp.get('impostor') is not False:
        record['impostor'] = bake_impostor(sp, near_c, x_near, slot_of_mat, slot_infos_now(), dims)

    json.dump(record, open(os.path.join(OUT, f"{sp['id']}.json"), 'w'), indent=1)
    log(f"{sp['id']}: near {stats['near']['triangles']} (src {near_tris_src}) mid {stats['mid']['triangles']}{' shadow ' + str(stats['shadow']['triangles']) if 'shadow' in stats else ''} tris, h {height:.2f} r {radius:.2f} m, "
        f"{len(slots)} slots, glb {glb_bytes / 1024:.0f} kB, {time.time() - t0:.1f}s")
    return record


def main():
    open_source(JOB['source'])
    done, failed = [], []
    for sp in JOB['species']:
        try:
            done.append(prepare_species(sp)['id'])
        except Exception as e:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            failed.append((sp['id'], str(e)))
            log('FAILED', sp['id'], e)
    log('done', done, 'failed', failed)
    json.dump({'done': done, 'failed': failed}, open(os.path.join(OUT, f"_job_{JOB.get('name', 'job')}.json"), 'w'))


main()
