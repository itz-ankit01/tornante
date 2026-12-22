"""
Scout B: inspect one downloaded car model and render a quick contact sheet of it, exactly as downloaded
(its own materials, no clean-up), so candidates can be compared by eye.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec \
        -P scripts/car-m4/scout-b/inspect_model.py -- --in work/car-m4/<slug>/<file> [--out work/car-m4/<slug>] \
        [--samples 40] [--no-render] [--tile 960x540]

Writes <out>/inspect.json (triangles, objects, materials, size, wheels, keyword hits, hierarchy) and
<out>/sheet.png (four three-quarter views in Cycles, a side view and a roof-off plan view in Workbench).
Nothing in the download is executed: .blend files are read with auto-exec off and only their objects are appended.
"""
import json
import math
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


SRC = os.path.abspath(arg('--in'))
OUT = os.path.abspath(arg('--out', os.path.dirname(SRC)))
SAMPLES = int(arg('--samples', '40'))
TILE = tuple(int(v) for v in arg('--tile', '960x540').split('x'))
RENDER = '--no-render' not in ARGS
SHEET = arg('--sheet', 'sheet.png')
REAL = {'length': 4.794, 'width': 1.887, 'height': 1.393, 'wheelbase': 2.857, 'track_f': 1.617, 'track_r': 1.605,
        'tyre_f': 0.675, 'tyre_r': 0.679, 'width_mirrors': 2.081}

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
ext = os.path.splitext(SRC)[1].lower()
if ext in ('.glb', '.gltf'):
    bpy.ops.import_scene.gltf(filepath=SRC)
elif ext == '.fbx':
    bpy.ops.import_scene.fbx(filepath=SRC)
elif ext == '.obj':
    bpy.ops.wm.obj_import(filepath=SRC)
elif ext in ('.usd', '.usdz', '.usdc', '.usda'):
    bpy.ops.wm.usd_import(filepath=SRC)
elif ext == '.blend':
    with bpy.data.libraries.load(SRC, link=False) as (src, dst):
        dst.objects = list(src.objects)
    for o in dst.objects:
        if o is not None:
            scene.collection.objects.link(o)
elif ext == '.kn5':
    # Assetto Corsa car: build the node tree as empties (pivots kept) with world-baked meshes parented under them.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from kn5_reader import read_kn5
    kn = read_kn5(SRC)
    tex_dir = os.path.join(OUT, '_kn5_textures')
    os.makedirs(tex_dir, exist_ok=True)
    tex_path = {}
    for t in kn['textures']:
        tp = os.path.join(tex_dir, os.path.basename(t['name'].replace('\\', '/')))
        if not os.path.exists(tp):
            with open(tp, 'wb') as f:
                f.write(t['data'])
        tex_path[t['name']] = tp
    kn_mats = []
    for km in kn['materials']:
        m = bpy.data.materials.new(km['name'])
        m.use_nodes = True
        b = m.node_tree.nodes.get('Principled BSDF')
        d = km['props'].get('ksDiffuse', 0.6)
        b.inputs['Base Color'].default_value = (d, d, d, 1)
        b.inputs['Roughness'].default_value = 0.35
        m['kn5_shader'] = km['shader']
        m['kn5_textures'] = json.dumps(km['textures'])
        tx = km['textures'].get('txDiffuse')
        glassy = 'glass' in km['name'].lower() or 'window' in km['name'].lower() or 'windscreen' in km['shader'].lower()
        if tx in tex_path:
            try:
                img = bpy.data.images.load(tex_path[tx], check_existing=True)
                tn = m.node_tree.nodes.new('ShaderNodeTexImage')
                tn.image = img
                m.node_tree.links.new(tn.outputs['Color'], b.inputs['Base Color'])
                if (km['alpha_blend'] or km['alpha_tested']) and not glassy:
                    m.node_tree.links.new(tn.outputs['Alpha'], b.inputs['Alpha'])
                    m.surface_render_method = 'BLENDED' if km['alpha_blend'] else 'DITHERED'
            except RuntimeError as e:
                print('texture not loaded:', tx, str(e)[:80])
        if glassy:
            b.inputs['Alpha'].default_value = 0.35
            b.inputs['Roughness'].default_value = 0.02
            m.surface_render_method = 'BLENDED'
        if 'carpaint' in km['name'].lower() or 'car_paint' in km['name'].lower() or km['shader'].lower().startswith('kspermultimap_damage') or 'damage_dirt' in km['shader'].lower():
            b.inputs['Metallic'].default_value = 0.6
            b.inputs['Roughness'].default_value = 0.25
            b.inputs['Coat Weight'].default_value = 1.0
        kn_mats.append(m)
    SWAP = np.array([[1, 0, 0, 0], [0, 0, -1, 0], [0, 1, 0, 0], [0, 0, 0, 1]], dtype=np.float64)   # Y-up -> Z-up (a rotation: the file's data is right-handed)
    objs = []
    skipped_lr = 0
    for i, nd in enumerate(kn['nodes']):
        par = objs[nd['parent']] if nd['parent'] >= 0 else None
        Wb = (SWAP @ nd['world'].T @ SWAP.T)                                 # column-vector world matrix in Blender axes
        if nd['type'] == 1:
            o = bpy.data.objects.new(nd['name'], None)
            o.empty_display_size = 0.05
            scene.collection.objects.link(o)
            o.matrix_world = Matrix(Wb.tolist())
            o['kn5_active'] = nd['active']
        else:
            me = bpy.data.meshes.new(nd['name'])
            pos = np.c_[nd['pos'].astype(np.float64), np.ones(len(nd['pos']))] @ nd['world']
            pos = np.c_[pos[:, 0], -pos[:, 2], pos[:, 1]]
            nrm = nd['nrm'].astype(np.float64) @ nd['world'][:3, :3]
            nrm = np.c_[nrm[:, 0], -nrm[:, 2], nrm[:, 1]]
            ln = np.linalg.norm(nrm, axis=1, keepdims=True)
            nrm = nrm / np.where(ln == 0, 1, ln)
            idx = nd['idx'].astype(np.int32)[: (len(nd['idx']) // 3) * 3]
            nt_ = len(idx) // 3
            me.vertices.add(len(pos))
            me.vertices.foreach_set('co', pos.astype(np.float32).ravel())
            me.loops.add(len(idx))
            me.loops.foreach_set('vertex_index', idx)
            me.polygons.add(nt_)
            me.polygons.foreach_set('loop_start', np.arange(0, len(idx), 3, dtype=np.int32))
            me.polygons.foreach_set('loop_total', np.full(nt_, 3, dtype=np.int32))
            uv = me.uv_layers.new(name='UVMap')
            uvs = nd['uv'].astype(np.float32)[idx].copy()
            uvs[:, 1] = 1.0 - uvs[:, 1]
            uv.data.foreach_set('uv', uvs.ravel())
            me.update()
            me.validate(clean_customdata=False)
            if len(me.vertices) == len(nrm):
                me.polygons.foreach_set('use_smooth', np.ones(len(me.polygons), dtype=bool))
                me.normals_split_custom_set_from_vertices(nrm.astype(np.float32).tolist())
            if 0 <= nd['material'] < len(kn_mats):
                me.materials.append(kn_mats[nd['material']])
            o = bpy.data.objects.new(nd['name'], me)
            scene.collection.objects.link(o)
            o['kn5_visible'] = nd.get('visible', True)
            o['kn5_transparent'] = nd.get('transparent', False)
        if par is not None:
            o.parent = par
            o.matrix_parent_inverse = par.matrix_world.inverted()
        objs.append(o)
    bpy.context.view_layer.update()
    # the low-resolution cockpit and steering wheel duplicate the detailed ones: hide them, and whatever the game keeps inactive
    for i, nd in enumerate(kn['nodes']):
        chain_names = []
        j = i
        while j >= 0:
            chain_names.append(kn['nodes'][j])
            j = kn['nodes'][j]['parent']
        if any(c['name'].upper().endswith('_LR') and c['name'].upper().startswith(('COCKPIT', 'STEER')) for c in chain_names) or any(not c['active'] for c in chain_names) \
                or (nd['type'] != 1 and not nd.get('renderable', True)):
            if objs[i].type == 'MESH':
                objs[i].hide_render = True
                skipped_lr += 1
    print(f"kn5: version {kn['version']}, {len(kn['nodes'])} nodes, {len(kn['materials'])} materials, {len(kn['textures'])} textures; hidden duplicate/inactive meshes: {skipped_lr}")
else:
    raise SystemExit(f'unsupported format {ext}')

if arg('--export-glb'):
    for o in scene.objects:
        o.hide_viewport = o.hide_render
    bpy.ops.export_scene.gltf(filepath=os.path.abspath(arg('--export-glb')), export_format='GLB', use_visible=True, export_apply=False,
                              export_image_format='AUTO', export_extras=True, export_yup=True)
    for o in scene.objects:
        o.hide_viewport = False
    print('EXPORTED', os.path.abspath(arg('--export-glb')), os.path.getsize(os.path.abspath(arg('--export-glb'))))

# drop cameras and lights the file brought along
for o in list(scene.objects):
    if o.type in ('CAMERA', 'LIGHT'):
        bpy.data.objects.remove(o, do_unlink=True)

bpy.context.view_layer.update()
deps = bpy.context.evaluated_depsgraph_get()
meshes = [o for o in scene.objects if o.type == 'MESH' and not o.hide_render]


def chain(o):
    names = []
    while o is not None:
        names.append(o.name)
        o = o.parent
    return names


# ----------------------------------------------------------------------------------------------------------
# geometry: triangles, world-space points, per-material membership
# ----------------------------------------------------------------------------------------------------------
TYRE_RE = re.compile(r'tire|tyre|rubber|pneu|reifen|gomma', re.I)
WHEEL_OBJ_RE = re.compile(r'tire|tyre|wheel|rim(?![a-z])|felge|rad(?![a-z])', re.I)
records = []   # one per mesh object: name, world points, triangles, materials, tyre points
for o in meshes:
    eo = o.evaluated_get(deps)
    me = eo.to_mesh()
    if me is None or len(me.vertices) == 0:
        continue
    n = len(me.vertices)
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(n, 3)
    M = np.array(o.matrix_world, dtype=np.float64)
    w = co @ M[:3, :3].T + M[:3, 3]
    me.calc_loop_triangles()
    tris = len(me.loop_triangles)
    mat_names = [s_.material.name if s_.material else '(none)' for s_ in o.material_slots]
    rec = {'obj': o, 'name': o.name, 'w': w, 'lo': w.min(axis=0), 'hi': w.max(axis=0), 'tris': tris, 'materials': mat_names, 'tyre': None,
           'wheel_named': any(WHEEL_OBJ_RE.search(nm) for nm in chain(o))}
    tyre_slots = [i for i, nm in enumerate(mat_names) if TYRE_RE.search(nm)]
    if tyre_slots and len(me.polygons):
        npoly = len(me.polygons)
        mi = np.empty(npoly, dtype=np.int32)
        ls = np.empty(npoly, dtype=np.int32)
        lt = np.empty(npoly, dtype=np.int32)
        me.polygons.foreach_get('material_index', mi)
        me.polygons.foreach_get('loop_start', ls)
        me.polygons.foreach_get('loop_total', lt)
        lv = np.empty(len(me.loops), dtype=np.int32)
        me.loops.foreach_get('vertex_index', lv)
        sel = np.isin(mi, tyre_slots)
        if sel.any():
            idx = np.concatenate([lv[s_:s_ + t_] for s_, t_ in zip(ls[sel], lt[sel])]) if sel.sum() < 400000 else lv
            rec['tyre'] = w[np.unique(idx)]
    records.append(rec)
    eo.to_mesh_clear()

# drop stray scene dressing (a sky dome, a backdrop, a floor) that dwarfs the car
junk = []
for _ in range(6):
    if len(records) < 3:
        break
    diag = [float(np.linalg.norm(r['hi'] - r['lo'])) for r in records]
    k = int(np.argmax(diag))
    rest = [r for i, r in enumerate(records) if i != k]
    lo_r = np.min([r['lo'] for r in rest], axis=0)
    hi_r = np.max([r['hi'] for r in rest], axis=0)
    lo_a = np.minimum(lo_r, records[k]['lo'])
    hi_a = np.maximum(hi_r, records[k]['hi'])
    if np.linalg.norm(hi_a - lo_a) > 1.6 * np.linalg.norm(hi_r - lo_r) and records[k]['tris'] < 0.2 * sum(r['tris'] for r in rest):
        junk.append(records[k]['name'])
        records[k]['obj'].hide_render = True
        records = rest
    else:
        break
# drop stray bits parked far from the car (helper markers, spare proxies)
if len(records) > 3:
    allw = np.concatenate([r['w'] for r in records])
    lo_p = np.percentile(allw, 0.3, axis=0)
    hi_p = np.percentile(allw, 99.7, axis=0)
    pad = (hi_p - lo_p) * 0.25
    kept = []
    for r in records:
        cc = (r['lo'] + r['hi']) / 2
        if np.all(cc > lo_p - pad) and np.all(cc < hi_p + pad):
            kept.append(r)
        else:
            junk.append(r['name'])
            r['obj'].hide_render = True
    records = kept
    del allw
if junk:
    print('dropped as scene dressing or strays:', junk[:20], f'({len(junk)} objects)')

total_tris = sum(r['tris'] for r in records)
mins = np.min([r['lo'] for r in records], axis=0)
maxs = np.max([r['hi'] for r in records], axis=0)
obj_rows = [{'name': r['name'], 'tris': r['tris'], 'materials': r['materials'], 'min': [round(float(v), 4) for v in r['lo']],
             'max': [round(float(v), 4) for v in r['hi']], 'parent_chain': chain(r['obj'].parent)[:4]} for r in records]
tyre_pts = [(r['tyre'], r['name']) for r in records if r['tyre'] is not None]
wheel_pts = [(r['w'], r['name']) for r in records if r['wheel_named']]
boxes = [(r['name'], r['lo'], r['hi'], r['tris']) for r in records]
meshes = [r['obj'] for r in records]

size = maxs - mins
centre = (maxs + mins) / 2
long_axis = 0 if size[0] >= size[1] else 1
lat_axis = 1 - long_axis
length, width, height = float(size[long_axis]), float(size[lat_axis]), float(size[2])


def wheel_report(groups, label):
    """Split candidate wheel geometry into four corners and measure it."""
    if not groups:
        return None
    pts = np.concatenate([g[0] for g in groups])
    # keep only geometry low enough to be a wheel (drops spare tyres, steering wheel rims named 'wheel', etc.)
    low = pts[pts[:, 2] < mins[2] + 0.62 * height]
    if len(low) < 16:
        return None
    lc = (low[:, long_axis].min() + low[:, long_axis].max()) / 2
    wc = (low[:, lat_axis].min() + low[:, lat_axis].max()) / 2
    corners = {}
    for sl in (-1, 1):
        for sw in (-1, 1):
            m = ((low[:, long_axis] - lc) * sl > 0) & ((low[:, lat_axis] - wc) * sw > 0)
            c = low[m]
            if len(c) < 8:
                return {'source': label, 'error': 'not four corners'}
            # robust extent: wheels only, so trim outliers
            lo = np.percentile(c, 0.5, axis=0)
            hi = np.percentile(c, 99.5, axis=0)
            corners[(sl, sw)] = {'centre': ((lo + hi) / 2).tolist(), 'diameter_long': float(hi[long_axis] - lo[long_axis]),
                                 'diameter_up': float(hi[2] - lo[2]), 'width': float(hi[lat_axis] - lo[lat_axis]), 'points': int(len(c))}
    ends = {}
    for sl in (-1, 1):
        a, b = corners[(sl, -1)], corners[(sl, 1)]
        ends[sl] = {'long': (a['centre'][long_axis] + b['centre'][long_axis]) / 2, 'track': abs(a['centre'][lat_axis] - b['centre'][lat_axis]),
                    'tyre_diameter': (a['diameter_up'] + b['diameter_up']) / 2, 'tyre_width': (a['width'] + b['width']) / 2,
                    'hub_height': (a['centre'][2] + b['centre'][2]) / 2 - float(mins[2])}
    wheelbase = abs(ends[1]['long'] - ends[-1]['long'])
    # which objects feed which corner
    sharing = {}
    for g_pts, g_name in groups:
        g_low = g_pts[g_pts[:, 2] < mins[2] + 0.62 * height]
        hit = set()
        for sl in (-1, 1):
            for sw in (-1, 1):
                if (((g_low[:, long_axis] - lc) * sl > 0) & ((g_low[:, lat_axis] - wc) * sw > 0)).sum() > 8:
                    hit.add((sl, sw))
        sharing[g_name] = len(hit)
    merged = sorted(n for n, k in sharing.items() if k > 1)
    return {'source': label, 'wheelbase': wheelbase, 'end_minus': ends[-1], 'end_plus': ends[1],
            'objects': len(sharing), 'objects_spanning_corners': merged[:12],
            'separate_per_corner': len(merged) == 0}


def tyres_by_shape():
    """Tyres as separate objects: round in side view, narrow, standing on the ground, about 14 % of the car's length across."""
    cands = []
    for name, lo, hi, tris in boxes:
        e = hi - lo
        el, ew, eu = float(e[long_axis]), float(e[lat_axis]), float(e[2])
        if eu <= 0 or el <= 0:
            continue
        if abs(el - eu) / max(el, eu) > 0.08 or ew > 0.62 * eu:
            continue
        if not (0.105 < eu / length < 0.19) or lo[2] > mins[2] + 0.04 * height:
            continue
        cands.append({'name': name, 'centre': ((lo + hi) / 2), 'dia': (el + eu) / 2, 'width': ew, 'tris': tris})
    if len(cands) < 4:
        return None
    lc = (min(c_['centre'][long_axis] for c_ in cands) + max(c_['centre'][long_axis] for c_ in cands)) / 2
    wc = (min(c_['centre'][lat_axis] for c_ in cands) + max(c_['centre'][lat_axis] for c_ in cands)) / 2
    corners = {}
    for c_ in cands:
        key = (1 if c_['centre'][long_axis] > lc else -1, 1 if c_['centre'][lat_axis] > wc else -1)
        if key not in corners or c_['dia'] > corners[key]['dia']:
            corners[key] = c_
    if len(corners) != 4:
        return None
    ends = {}
    assemblies = {}
    for key, t in corners.items():
        inside = []
        for name, lo, hi, tris in boxes:
            cc = (lo + hi) / 2
            if abs(cc[long_axis] - t['centre'][long_axis]) < 0.2 * t['dia'] and abs(cc[2] - t['centre'][2]) < 0.2 * t['dia'] \
                    and abs(cc[lat_axis] - t['centre'][lat_axis]) < 0.9 * t['dia'] and (hi[2] - lo[2]) < 1.05 * t['dia']:
                inside.append(name)
        assemblies[f'{key[0]:+d}{key[1]:+d}'] = {'tyre': t['name'], 'objects': len(inside), 'sample': inside[:10]}
    for sl in (-1, 1):
        a, b = corners[(sl, -1)], corners[(sl, 1)]
        ends[sl] = {'long': float(a['centre'][long_axis] + b['centre'][long_axis]) / 2, 'track': float(abs(a['centre'][lat_axis] - b['centre'][lat_axis])),
                    'tyre_diameter': (a['dia'] + b['dia']) / 2, 'tyre_width': (a['width'] + b['width']) / 2,
                    'hub_height': float(a['centre'][2] + b['centre'][2]) / 2 - float(mins[2])}
    return {'source': 'tyre-shaped objects', 'wheelbase': abs(ends[1]['long'] - ends[-1]['long']), 'end_minus': ends[-1], 'end_plus': ends[1],
            'objects': sum(v['objects'] for v in assemblies.values()), 'objects_spanning_corners': [], 'separate_per_corner': True,
            'assemblies': assemblies, 'mid_long': float(lc)}


wheels = tyres_by_shape() or wheel_report(tyre_pts, 'tyre-named materials') or wheel_report(wheel_pts, 'wheel-named objects')
unit_scale = None
if wheels and 'wheelbase' in wheels and wheels['wheelbase'] > 0:
    unit_scale = REAL['wheelbase'] / wheels['wheelbase']

# ----------------------------------------------------------------------------------------------------------
# keyword census and hierarchy
# ----------------------------------------------------------------------------------------------------------
KEYS = {
    'glass': r'glass|window|windshield|windscreen|vidrio|verre|stuklo|glas(?![a-z])',
    'interior': r'interior|cockpit|cabin|dash|seat|console|carpet|alcantara|leather|upholst',
    'steering': r'steer|volante|lenkrad',
    'lights': r'light|lamp|led(?![a-z])|drl|beam|taillight|headl|emiss',
    'badges': r'badge|logo|emblem|roundel|brand|decal|letter',
    'brakes': r'brake|calip|callip|disc|rotor',
    'plate': r'plate|licen',
    'exhaust': r'exhaust|muffler|tailpipe',
    'mirror': r'mirror',
    'engine': r'engine|motor(?!sport)',
    'wheels': r'wheel|tire|tyre|rim(?![a-z])',
    'doors': r'door|trunk|hood|bonnet|boot(?![a-z])',
}
census = {}
all_obj_names = [o.name for o in scene.objects]
all_mat_names = sorted({s.material.name for o in meshes for s in o.material_slots if s.material})
for k, rx in KEYS.items():
    r = re.compile(rx, re.I)
    objs = [n for n in all_obj_names if r.search(n)]
    mats = [n for n in all_mat_names if r.search(n)]
    census[k] = {'objects': len(objs), 'materials': len(mats), 'object_sample': objs[:10], 'material_sample': mats[:10]}

mat_rows = []
for m in bpy.data.materials:
    if m.name not in all_mat_names:
        continue
    row = {'name': m.name, 'blend': getattr(m, 'surface_render_method', ''), 'backface_culling': bool(m.use_backface_culling)}
    if m.node_tree:
        for nd in m.node_tree.nodes:
            if nd.type == 'BSDF_PRINCIPLED':
                bc = nd.inputs['Base Color']
                row['base'] = 'texture' if bc.is_linked else [round(float(v), 3) for v in bc.default_value[:3]]
                row['metal'] = 'tex' if nd.inputs['Metallic'].is_linked else round(float(nd.inputs['Metallic'].default_value), 2)
                row['rough'] = 'tex' if nd.inputs['Roughness'].is_linked else round(float(nd.inputs['Roughness'].default_value), 2)
                a = nd.inputs['Alpha']
                row['alpha'] = 'tex' if a.is_linked else round(float(a.default_value), 2)
                tw = nd.inputs.get('Transmission Weight')
                if tw is not None:
                    row['transmission'] = 'tex' if tw.is_linked else round(float(tw.default_value), 2)
                break
    mat_rows.append(row)


def tree(o, depth, lines, limit):
    if len(lines) >= limit:
        return
    kids = list(o.children)
    lines.append(f"{'  ' * depth}{o.name} [{o.type}{', ' + str(len(kids)) + ' children' if kids else ''}]")
    if depth < 3:
        for c in kids[:14]:
            tree(c, depth + 1, lines, limit)
        if len(kids) > 14:
            lines.append(f"{'  ' * (depth + 1)}... {len(kids) - 14} more")


hier = []
for r in [o for o in scene.objects if o.parent is None][:40]:
    tree(r, 0, hier, 160)

images = [{'name': i.name, 'size': list(i.size)} for i in bpy.data.images if i.size[0] > 0]
report = {
    'file': SRC, 'bytes': os.path.getsize(SRC), 'triangles': total_tris, 'mesh_objects': len(meshes), 'objects': len(all_obj_names),
    'materials': len(all_mat_names), 'images': len(images), 'max_image': max([max(i['size']) for i in images], default=0),
    'bbox_min': [float(v) for v in mins], 'bbox_max': [float(v) for v in maxs],
    'long_axis': 'XY'[long_axis], 'raw_length': length, 'raw_width': width, 'raw_height': height,
    'ratio_length_width': length / width if width else None, 'ratio_length_height': length / height if height else None,
    'real_ratio_length_width_mirrors': REAL['length'] / REAL['width_mirrors'], 'real_ratio_length_width_body': REAL['length'] / REAL['width'],
    'real_ratio_length_height': REAL['length'] / REAL['height'],
    'wheels': wheels, 'scale_to_real_wheelbase': unit_scale,
    'scaled_dims': None if unit_scale is None else {'length': length * unit_scale, 'width': width * unit_scale, 'height': height * unit_scale},
    'census': census, 'material_rows': mat_rows, 'hierarchy': hier, 'images_list': images[:80],
    'largest_objects': sorted(obj_rows, key=lambda r: -r['tris'])[:40],
    'animations': len(bpy.data.actions), 'dropped_scene_dressing': junk,
}
os.makedirs(OUT, exist_ok=True)
with open(os.path.join(OUT, 'inspect.json'), 'w') as f:
    json.dump(report, f, indent=1)

print('=' * 100)
print(f"FILE {os.path.relpath(SRC)}  {report['bytes'] / 1e6:.1f} MB")
print(f"triangles {total_tris}  mesh objects {len(meshes)}  materials {len(all_mat_names)}  images {len(images)} (max {report['max_image']} px)  actions {report['animations']}")
print(f"bbox raw L {length:.3f}  W {width:.3f}  H {height:.3f}  (long axis {report['long_axis']})   L/W {length / width:.3f} (real {REAL['length'] / REAL['width_mirrors']:.3f} with mirrors, {REAL['length'] / REAL['width']:.3f} body)   L/H {length / height:.3f} (real {REAL['length'] / REAL['height']:.3f})")
if wheels and 'wheelbase' in wheels:
    a, b = wheels['end_minus'], wheels['end_plus']
    print(f"wheels via {wheels['source']}: wheelbase {wheels['wheelbase']:.3f}  wheelbase/length {wheels['wheelbase'] / length:.3f} (real {REAL['wheelbase'] / REAL['length']:.3f})")
    print(f"   end-: track {a['track']:.3f} tyre dia {a['tyre_diameter']:.3f} width {a['tyre_width']:.3f} hub h {a['hub_height']:.3f}   end+: track {b['track']:.3f} tyre dia {b['tyre_diameter']:.3f} width {b['tyre_width']:.3f} hub h {b['hub_height']:.3f}")
    print(f"   separate per corner: {wheels['separate_per_corner']}  ({wheels['objects']} objects; spanning corners: {wheels['objects_spanning_corners'][:5]})")
    if wheels.get('assemblies'):
        for k_, v_ in wheels['assemblies'].items():
            print(f"   corner {k_}: tyre '{v_['tyre']}', {v_['objects']} objects in the wheel: {v_['sample'][:6]}")
    oh_minus = min(a['long'], b['long']) - float(mins[long_axis]) - 0  # axle to the low end of the box
    oh_plus = float(maxs[long_axis]) - max(a['long'], b['long'])
    print(f"   overhang at the low-coordinate end {oh_minus:.3f}, at the high-coordinate end {oh_plus:.3f} (the real car: front 0.87 m, rear 1.07 m)")
    s = unit_scale
    print(f"   scaled to the real wheelbase (x{s:.4f}): L {length * s:.3f} (4.794)  W {width * s:.3f} (1.887 body / 2.081 mirrors)  H {height * s:.3f} (1.393)  tyre dia {a['tyre_diameter'] * s:.3f}/{b['tyre_diameter'] * s:.3f} (0.675 f / 0.679 r)  track {a['track'] * s:.3f}/{b['track'] * s:.3f} (1.617 f / 1.605 r, centre to centre)")
else:
    print(f'wheels: not identified by name ({wheels})')
for k, v in census.items():
    print(f"   {k:9s} objects {v['objects']:4d}  materials {v['materials']:3d}  {(v['object_sample'][:4] + v['material_sample'][:4])}")
print('hierarchy:')
for line in hier[:45]:
    print('   ' + line)

if not RENDER:
    raise SystemExit(0)

# ----------------------------------------------------------------------------------------------------------
# quick contact sheet
# ----------------------------------------------------------------------------------------------------------
c = Vector([float(v) for v in centre])
ground_z = float(mins[2])
radius = float(np.linalg.norm(size) / 2)
long_dir = Vector((1, 0, 0)) if long_axis == 0 else Vector((0, 1, 0))
lat_dir = Vector((0, 1, 0)) if long_axis == 0 else Vector((-1, 0, 0))

# ground
bpy.ops.mesh.primitive_plane_add(size=radius * 60, location=(c.x, c.y, ground_z - 0.0005 * radius))
ground = bpy.context.active_object
gm = bpy.data.materials.new('scout_ground')
gm.use_nodes = True
gb = gm.node_tree.nodes.get('Principled BSDF')
gb.inputs['Base Color'].default_value = (0.19, 0.19, 0.2, 1)
gb.inputs['Roughness'].default_value = 0.55
ground.data.materials.append(gm)

# world: Blender's bundled studio light
world = bpy.data.worlds.new('scout_world')
scene.world = world
world.use_nodes = True
nt = world.node_tree
nt.nodes.clear()
env = nt.nodes.new('ShaderNodeTexEnvironment')
res = os.path.join(bpy.utils.resource_path('LOCAL'), 'datafiles', 'studiolights', 'world', arg('--light', 'city.exr'))
env.image = bpy.data.images.load(res)
bg = nt.nodes.new('ShaderNodeBackground')
bg.inputs['Strength'].default_value = float(arg('--strength', '1.0'))
wo = nt.nodes.new('ShaderNodeOutputWorld')
nt.links.new(env.outputs['Color'], bg.inputs['Color'])
nt.links.new(bg.outputs['Background'], wo.inputs['Surface'])

cam_data = bpy.data.cameras.new('scout_cam')
cam = bpy.data.objects.new('scout_cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
scene.render.resolution_x, scene.render.resolution_y = TILE
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'


def look_at(obj, eye, target):
    d = (target - eye).normalized()
    obj.location = eye
    obj.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()


def cycles_setup():
    scene.render.engine = 'CYCLES'
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = True
        scene.cycles.device = 'CPU' if '--cpu' in ARGS else 'GPU'
    except Exception as e:  # CPU fallback
        print('GPU not available:', e)
    scene.cycles.samples = SAMPLES
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 8
    scene.cycles.transparent_max_bounces = 16
    scene.render.film_transparent = False


tiles = []
if '--no-cycles' not in ARGS and '--closeups-only' not in ARGS:
    cycles_setup()
    cam_data.type = 'PERSP'
    cam_data.lens = 55
    cam_data.sensor_width = 36
    fov = 2 * math.atan(18 / 55)
    dist = radius / math.sin(fov / 2) * 0.98
    cam_data.clip_start = dist * 0.01
    cam_data.clip_end = dist * 20
    for i, az in enumerate((35, 145, 215, 325)):
        a = math.radians(az)
        el = math.radians(11)
        eye = c + (long_dir * math.cos(a) + lat_dir * math.sin(a)) * dist * math.cos(el) + Vector((0, 0, 1)) * (dist * math.sin(el))
        look_at(cam, eye, c - Vector((0, 0, 0.06 * height)))
        p = os.path.join(OUT, f'_tile_{i}.png')
        scene.render.filepath = p
        try:
            bpy.ops.render.render(write_still=True)
        except RuntimeError as e:   # the GPU is shared with other jobs: finish on the CPU
            print('GPU render failed, falling back to CPU:', str(e)[:160])
            scene.cycles.device = 'CPU'
            scene.cycles.samples = max(16, SAMPLES // 2)
            bpy.ops.render.render(write_still=True)
        tiles.append(p)

# optional larger views of a shortlisted model: front three-quarter, driver's seat, front wheel and headlight
if '--closeups' in ARGS and wheels and 'wheelbase' in wheels:
    cycles_setup()
    scene.cycles.samples = SAMPLES
    a_, b_ = wheels['end_minus'], wheels['end_plus']
    oh_lo = min(a_['long'], b_['long']) - float(mins[long_axis])
    oh_hi = float(maxs[long_axis]) - max(a_['long'], b_['long'])
    fsign = 1.0 if oh_hi < oh_lo else -1.0            # the front overhang of an M4 is the shorter one
    if arg('--front'):
        fsign = 1.0 if arg('--front') == '+' else -1.0
    fwd = long_dir * fsign
    left = Vector((0, 0, 1)).cross(fwd)
    front_axle = max(a_['long'], b_['long']) if fsign > 0 else min(a_['long'], b_['long'])
    m_ = 1.0 / unit_scale                               # model units per metre
    mid_lat = float(centre[lat_axis])

    def point(along_from_front_axle, to_left, up):
        """A point given in metres: behind (+) the front axle, left of the centreline, above the ground."""
        base = Vector((0.0, 0.0, 0.0))
        base[long_axis] = front_axle
        base[lat_axis] = mid_lat
        base.z = ground_z
        return base - fwd * (along_from_front_axle * m_) + left * (to_left * m_) + Vector((0, 0, 1)) * (up * m_)

    scene.render.resolution_x, scene.render.resolution_y = (int(v) for v in arg('--close-size', '1280x720').split('x'))
    cam_data.type = 'PERSP'
    cam_data.sensor_width = 36
    shots = []
    # front three-quarter, car filling the frame
    cam_data.lens = 70
    cam_data.clip_start = 0.05 * m_
    cam_data.clip_end = 500 * m_
    look_at(cam, point(-4.9, 3.6, 1.25), point(1.35, 0.0, 0.62))
    shots.append(('front34', 0.0))
    # driver's seat (left-hand drive), eye point about 1.5 m behind the front axle
    side = float(arg('--drive-side', '1'))
    eye = point(1.62, 0.37 * side, 1.07)
    shots.append(('cockpit', 1.6))
    # front wheel and headlight
    shots.append(('detail', 0.0))
    # rear three-quarter
    shots.append(('rear34', 0.0))
    wanted = arg('--shots', 'front34,cockpit,detail,rear34').split(',')
    for name, exposure in shots:
        if name not in wanted:
            continue
        if name == 'cockpit':
            cam_data.lens = 17
            cam_data.clip_start = 0.02 * m_
            look_at(cam, eye, point(0.2, 0.30 * side, 0.93))
        elif name == 'front34':
            cam_data.lens = 52
            cam_data.clip_start = 0.05 * m_
            look_at(cam, point(-4.9, 3.6, 1.25), point(1.50, 0.0, 0.60))
        elif name == 'detail':
            cam_data.lens = 60
            cam_data.clip_start = 0.05 * m_
            look_at(cam, point(-1.9, 2.3, 0.75), point(-0.1, 0.72, 0.48))
        elif name == 'rear34':
            cam_data.lens = 52
            look_at(cam, point(7.6, -3.4, 1.3), point(1.45, 0.0, 0.60))
        scene.view_settings.exposure = exposure
        pth = os.path.join(OUT, f'close_{name}.png')
        scene.render.filepath = pth
        try:
            bpy.ops.render.render(write_still=True)
        except RuntimeError as e:
            print('GPU render failed, falling back to CPU:', str(e)[:160])
            scene.cycles.device = 'CPU'
            bpy.ops.render.render(write_still=True)
        print('CLOSEUP', pth)
    scene.view_settings.exposure = 0.0
    scene.render.resolution_x, scene.render.resolution_y = TILE
    if '--closeups-only' in ARGS:
        raise SystemExit(0)

# Workbench: side elevation (back-face culling on, so inverted faces show as holes) and roof-off plan
scene.render.engine = 'BLENDER_WORKBENCH'
sh = scene.display.shading
sh.light = 'STUDIO'
sh.color_type = 'TEXTURE'
sh.show_cavity = True
sh.cavity_type = 'BOTH'
sh.show_shadows = False
sh.show_specular_highlight = True
scene.display.render_aa = '8'
ground.hide_render = True
cam_data.type = 'ORTHO'
aspect = TILE[0] / TILE[1]
# side
sh.show_backface_culling = True
cam_data.ortho_scale = max(length * 1.06, height * 1.3 * aspect)
cam_data.clip_start = 0.001 * radius
cam_data.clip_end = radius * 40
look_at(cam, c + lat_dir * radius * 6, c)
p = os.path.join(OUT, '_tile_side.png')
scene.render.filepath = p
bpy.ops.render.render(write_still=True)
tiles.append(p)
# plan with the roof clipped away
sh.show_backface_culling = False
cam_data.ortho_scale = max(length * 1.06, width * 1.15 * aspect)
cut_z = ground_z + 0.70 * height
eye_z = float(maxs[2]) + radius
cam.location = (c.x, c.y, eye_z)
cam.rotation_euler = (0, 0, 0 if long_axis == 0 else math.pi / 2)
cam_data.clip_start = eye_z - cut_z
p = os.path.join(OUT, '_tile_plan.png')
scene.render.filepath = p
bpy.ops.render.render(write_still=True)
tiles.append(p)

# compose the sheet (3 columns)
cols = 3
rows = math.ceil(len(tiles) / cols)
sheet = np.zeros((rows * TILE[1], cols * TILE[0], 4), dtype=np.float32)
sheet[..., 3] = 1.0
for i, p in enumerate(tiles):
    img = bpy.data.images.load(p)
    w_, h_ = img.size
    px = np.empty(w_ * h_ * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h_, w_, 4)
    r_, c_ = divmod(i, cols)
    y0 = (rows - 1 - r_) * TILE[1]
    sheet[y0:y0 + h_, c_ * TILE[0]:c_ * TILE[0] + w_] = px
    bpy.data.images.remove(img)
out_img = bpy.data.images.new('sheet', cols * TILE[0], rows * TILE[1], alpha=False)
out_img.pixels.foreach_set(sheet.ravel())
out_img.filepath_raw = os.path.join(OUT, SHEET)
out_img.file_format = 'PNG'
out_img.save()
for p in tiles:
    os.remove(p)
print('SHEET', os.path.join(OUT, SHEET))
