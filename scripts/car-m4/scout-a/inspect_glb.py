"""
Scout A: measure a downloaded glb in Blender (read-only; nothing in the download is executed).

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car-m4/scout-a/inspect_glb.py -- \
        <model.glb> <report.json>

Writes a JSON report: triangle count, objects (name, parent, triangles, world bounding box, materials), materials
(PBR factors and textures read straight from the glb's JSON chunk), images, overall size, the car's proportions
against the real G82 M4 Competition, ground contact patches (wheelbase / track estimate), name-based part groups
(wheels, glass, interior, lights, badges) and a count of the triangles inside the cabin volume.
"""
import json
import os
import re
import struct
import sys

import bpy
import numpy as np

ARGS = sys.argv[sys.argv.index('--') + 1:]
GLB = os.path.abspath(ARGS[0])
OUT = os.path.abspath(ARGS[1])

REAL = {'length': 4.794, 'width': 1.887, 'width_mirrors': 2.081, 'height': 1.393, 'wheelbase': 2.857,
        'track_f': 1.617, 'track_r': 1.605}


def read_glb_json(path):
    with open(path, 'rb') as f:
        head = f.read(12)
        magic, version, total = struct.unpack('<4sII', head)
        if magic != b'glTF':
            return None
        clen, ctype = struct.unpack('<II', f.read(8))
        return json.loads(f.read(clen).decode('utf8'))


gltf = read_glb_json(GLB) or {}

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)

objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
recs = []
all_pts = []
tri_total = 0
for o in objs:
    me = o.data
    n = len(me.vertices)
    if n == 0:
        continue
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3).astype(np.float64)
    M = np.array(o.matrix_world, dtype=np.float64)
    w = co @ M[:3, :3].T + M[:3, 3]
    me.calc_loop_triangles()
    nt = len(me.loop_triangles)
    tri_total += nt
    mi = np.empty(nt, dtype=np.int32)
    me.loop_triangles.foreach_get('material_index', mi)
    tv = np.empty(nt * 3, dtype=np.int32)
    me.loop_triangles.foreach_get('vertices', tv)
    tv = tv.reshape(-1, 3)
    cent = w[tv].mean(axis=1) if nt else np.zeros((0, 3))
    mats = [s.material.name if s.material else None for s in o.material_slots]
    per_mat = {}
    for i, name in enumerate(mats):
        c = int((mi == i).sum())
        if c:
            per_mat[name or '(none)'] = c
    chain = []
    p = o.parent
    while p is not None:
        chain.append(p.name)
        p = p.parent
    recs.append({
        'name': o.name, 'mesh': me.name, 'parents': chain, 'tris': nt, 'verts': n,
        'min': w.min(axis=0).tolist(), 'max': w.max(axis=0).tolist(),
        'materials': per_mat,
        'uv_layers': len(me.uv_layers), 'has_colors': len(me.color_attributes) > 0,
        '_w': w, '_cent': cent,
    })

# ---- overall box, ignoring ground / backdrop planes and far-away strays -------------------------------------
def box(rs):
    mn = np.min([r['min'] for r in rs], axis=0)
    mx = np.max([r['max'] for r in rs], axis=0)
    return mn, mx


mn0, mx0 = box(recs)
size0 = mx0 - mn0
flagged = []
keep = []
for r in recs:
    d = np.array(r['max']) - np.array(r['min'])
    horiz = sorted([d[0], d[1]])
    plane_like = d[2] < 0.01 * max(horiz[1], 1e-9) and r['tris'] <= 64
    if plane_like:
        r['flag'] = 'plane'
        flagged.append(r['name'])
    else:
        keep.append(r)
mn, mx = box(keep) if keep else (mn0, mx0)
size = mx - mn
la = 0 if size[0] >= size[1] else 1          # length axis (horizontal)
wa = 1 - la
length, width, height = float(size[la]), float(size[wa]), float(size[2])
scale = REAL['length'] / length if length > 0 else 1.0
ctr = (mn + mx) / 2

# ---- ground contact patches -> wheelbase / track --------------------------------------------------------------
pts = np.concatenate([r['_w'] for r in keep]) if keep else np.zeros((0, 3))
low = pts[pts[:, 2] < mn[2] + 0.035 * height]
patches = {}
if len(low):
    for qa, an in ((1, 'p'), (-1, 'n')):
        for qb, bn in ((1, 'p'), (-1, 'n')):
            sel = low[((low[:, la] - ctr[la]) * qa > 0) & ((low[:, wa] - ctr[wa]) * qb > 0)]
            if len(sel) > 3:
                patches[an + bn] = {'n': int(len(sel)), 'along': float(sel[:, la].mean() - ctr[la]),
                                    'across': float(sel[:, wa].mean() - ctr[wa]),
                                    'along_min': float(sel[:, la].min() - ctr[la]), 'along_max': float(sel[:, la].max() - ctr[la])}
est = {}
if len(patches) == 4:
    wb = ((patches['pp']['along'] + patches['pn']['along']) - (patches['np']['along'] + patches['nn']['along'])) / 2
    tp = patches['pp']['across'] - patches['pn']['across']
    tn = patches['np']['across'] - patches['nn']['across']
    est = {'wheelbase': float(wb), 'track_pos_end': float(tp), 'track_neg_end': float(tn),
           'wheelbase_over_length': float(wb / length), 'real_wheelbase_over_length': REAL['wheelbase'] / REAL['length'],
           'overhang_pos_end': float(mx[la] - ctr[la] - (patches['pp']['along'] + patches['pn']['along']) / 2),
           'overhang_neg_end': float((patches['np']['along'] + patches['nn']['along']) / 2 - (mn[la] - ctr[la]))}

# ---- cabin volume triangle count ---------------------------------------------------------------------------------
cab = 0
cab_by = {}
for r in keep:
    c = r['_cent']
    if not len(c):
        continue
    a = (c[:, la] - ctr[la]) / (length / 2)
    b = (c[:, wa] - ctr[wa]) / (width / 2)
    h = (c[:, 2] - mn[2]) / height
    inside = (np.abs(a) < 0.30) & (np.abs(b) < 0.62) & (h > 0.30) & (h < 0.80)
    k = int(inside.sum())
    if k:
        cab += k
        cab_by[r['name']] = k

# ---- name groups ---------------------------------------------------------------------------------------------------
GROUPS = {
    'wheel': r'wheel|tire|tyre|rim|felge|rad\b|llanta|koleso|disk',
    'brake': r'brake|caliper|calliper|disc|rotor|brems',
    'glass': r'glass|window|windscreen|windshield|vidro|steklo|glas',
    'interior': r'interior|seat|steer|dash|cockpit|cabin|console|pedal|gauge|salon',
    'light': r'light|lamp|led|head|tail|drl|blinker|indicator|reflector',
    'badge': r'logo|badge|emblem|roundel|bmw|plate|licen|number|text|letter|decal|sticker',
    'body': r'body|paint|hood|bonnet|door|bumper|fender|trunk|roof|carpaint|kuzov',
    'grille': r'grill|kidney|mesh|radiator',
    'exhaust': r'exhaust|muffler|pipe',
    'mirror': r'mirror',
}
groups = {k: {'objects': [], 'materials': set(), 'tris': 0} for k in GROUPS}
for r in recs:
    names = ' '.join([r['name'], r['mesh']] + r['parents'])
    for k, pat in GROUPS.items():
        hit_o = re.search(pat, names, re.I)
        mat_hits = [m for m in r['materials'] if re.search(pat, m, re.I)]
        if hit_o:
            groups[k]['objects'].append(r['name'])
            groups[k]['tris'] += r['tris']
        elif mat_hits:
            groups[k]['tris'] += sum(r['materials'][m] for m in mat_hits)
        for m in mat_hits:
            groups[k]['materials'].add(m)
for k in groups:
    groups[k]['materials'] = sorted(groups[k]['materials'])
    groups[k]['n_objects'] = len(groups[k]['objects'])
    groups[k]['objects'] = groups[k]['objects'][:40]

# ---- materials straight from the glb -----------------------------------------------------------------------------
gm = []
for m in gltf.get('materials', []):
    pbr = m.get('pbrMetallicRoughness', {})
    ext = m.get('extensions', {})
    gm.append({
        'name': m.get('name'),
        'baseColor': pbr.get('baseColorFactor'),
        'metallic': pbr.get('metallicFactor', 1.0), 'roughness': pbr.get('roughnessFactor', 1.0),
        'baseColorTexture': 'baseColorTexture' in pbr, 'mrTexture': 'metallicRoughnessTexture' in pbr,
        'normalTexture': 'normalTexture' in m, 'occlusionTexture': 'occlusionTexture' in m,
        'emissiveTexture': 'emissiveTexture' in m, 'emissive': m.get('emissiveFactor'),
        'alphaMode': m.get('alphaMode', 'OPAQUE'), 'doubleSided': m.get('doubleSided', False),
        'extensions': sorted(ext.keys()),
    })
imgs = []
for im in bpy.data.images:
    if im.size[0] and im.size[1]:
        imgs.append({'name': im.name, 'w': im.size[0], 'h': im.size[1]})

for r in recs:
    r.pop('_w', None)
    r.pop('_cent', None)
recs.sort(key=lambda r: -r['tris'])

report = {
    'file': GLB, 'bytes': os.path.getsize(GLB),
    'asset': gltf.get('asset'), 'extensionsUsed': gltf.get('extensionsUsed', []),
    'gltf_counts': {k: len(gltf.get(k, [])) for k in ('nodes', 'meshes', 'materials', 'textures', 'images', 'animations', 'skins')},
    'triangles': tri_total, 'mesh_objects': len(recs), 'empties': len([o for o in bpy.context.scene.objects if o.type == 'EMPTY']),
    'flagged_planes': flagged,
    'bbox_min': mn.tolist(), 'bbox_max': mx.tolist(),
    'bbox_all_size': size0.tolist(),
    'length_axis': 'XY'[la], 'length': length, 'width': width, 'height': height,
    'scale_to_real_length': scale,
    'scaled': {'width': width * scale, 'height': height * scale,
               'wheelbase': est.get('wheelbase', 0) * scale if est else None,
               'track_pos_end': est.get('track_pos_end', 0) * scale if est else None,
               'track_neg_end': est.get('track_neg_end', 0) * scale if est else None,
               'overhang_pos_end': est.get('overhang_pos_end', 0) * scale if est else None,
               'overhang_neg_end': est.get('overhang_neg_end', 0) * scale if est else None},
    'ratios': {'L/W': length / width if width else None, 'L/H': length / height if height else None,
               'real_L/W': REAL['length'] / REAL['width'], 'real_L/W_mirrors': REAL['length'] / REAL['width_mirrors'],
               'real_L/H': REAL['length'] / REAL['height']},
    'contact_patches': patches, 'wheel_estimate': est,
    'cabin_tris': cab, 'cabin_top': sorted(cab_by.items(), key=lambda kv: -kv[1])[:15],
    'groups': groups,
    'materials': gm, 'images': imgs,
    'objects': recs,
}
os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, 'w') as f:
    json.dump(report, f, indent=1)
print('INSPECT_OK', OUT, 'tris', tri_total, 'objects', len(recs), 'L/W/H', round(length, 3), round(width, 3), round(height, 3))
