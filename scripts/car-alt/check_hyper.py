"""
Geometry checks of the exported hypercar glb, independent of the build script (it only reads the file).

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car-alt/check_hyper.py -- [glb] [--json out.json]

1. Contract: node names, parents, pivots, wheel size, eye and steering-wheel positions, no brand strings.
2. Weight: triangles, vertices, primitives (draw calls before the game merges them), bytes, per material.
3. Arch clearance: fixed bodywork against the true tyre shape over bump travel and steering lock.
4. Winding: rays from where the game's cameras can be; a first hit on the back of a single-sided material is a
   surface the game would not draw (a hole). Glass and lenses are looked through.
"""
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
GLB = os.path.abspath(ARGS[0]) if ARGS and not ARGS[0].startswith('--') else os.path.join(ROOT, 'public/assets/car/hyper/strada-hyper.glb')
OUT_JSON = ARGS[ARGS.index('--json') + 1] if '--json' in ARGS else None
WHEELBASE, TRACK, TYRE_R = 2.75, 1.70, 0.36
TYRE_SHOULDER = 0.016
LOCK_DEG = 25.8
REQUIRED = ['body', 'canopy_glass', 'cockpit', 'cockpit_camera', 'steering_wheel', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR',
            'brake_FL', 'brake_FR', 'brake_RL', 'brake_RR']
FORBIDDEN = ['bugatti', 'chiron', 'hordin_logo', 'ferrari', 'mclaren', 'porsche', 'lamborghini', 'aston', 'pagani', 'koenigsegg', 'strada ']

problems = []
result = {'glb': os.path.relpath(GLB, ROOT), 'bytes': os.path.getsize(GLB)}

# ---- file-level facts ------------------------------------------------------------------------------------
with open(GLB, 'rb') as f:
    raw = f.read()
jlen = int.from_bytes(raw[12:16], 'little')
gltf = json.loads(raw[20:20 + jlen].decode('utf8'))
text = json.dumps(gltf).lower()
for word in FORBIDDEN:
    if word in text.replace(json.dumps(gltf.get('asset', {})).lower(), ''):
        problems.append('forbidden string in the glb json: %s' % word)
result['asset'] = gltf.get('asset')
result['extensions_used'] = gltf.get('extensionsUsed', [])
result['extensions_required'] = gltf.get('extensionsRequired', [])
result['images'] = len(gltf.get('images', []))
result['primitives'] = sum(len(m['primitives']) for m in gltf['meshes'])
result['materials'] = {m['name']: {'double_sided': bool(m.get('doubleSided', False)), 'alpha': m.get('alphaMode', 'OPAQUE')} for m in gltf['materials']}
acc = gltf['accessors']
tri_by_mat = {}
vert_by_mat = {}
uv_prims = []
index_types = set()
node_of_mesh = {n['mesh']: n.get('name', '?') for n in gltf['nodes'] if 'mesh' in n}
prims_by_node = {}
for mi, m in enumerate(gltf['meshes']):
    for p in m['primitives']:
        name = gltf['materials'][p['material']]['name']
        tri_by_mat[name] = tri_by_mat.get(name, 0) + acc[p['indices']]['count'] // 3
        vert_by_mat[name] = vert_by_mat.get(name, 0) + acc[p['attributes']['POSITION']]['count']
        index_types.add(acc[p['indices']]['componentType'])
        prims_by_node.setdefault(node_of_mesh.get(mi, '?'), []).append(name)
        if 'TEXCOORD_0' in p['attributes']:
            uv_prims.append('%s/%s' % (node_of_mesh.get(mi, '?'), name))
        extra = [a for a in p['attributes'] if a not in ('POSITION', 'NORMAL', 'TEXCOORD_0')]
        if extra:
            problems.append('unexpected vertex attributes %s on %s' % (extra, name))
result['triangles'] = sum(tri_by_mat.values())
result['vertices'] = sum(vert_by_mat.values())
result['triangles_by_material'] = dict(sorted(tri_by_mat.items(), key=lambda kv: -kv[1]))
result['primitives_by_node'] = prims_by_node
result['texcoords_on'] = uv_prims
result['index_component_types'] = sorted(index_types)
if 5125 in index_types:
    problems.append('a primitive needs 32-bit indices (more than 65535 vertices)')
if result['images']:
    problems.append('the glb carries images')
if result['extensions_required']:
    problems.append('the glb requires extensions: %s' % result['extensions_required'])
cr = str(gltf.get('asset', {}).get('copyright', ''))
if 'Max Hordin' not in cr or 'CC BY 4.0' not in cr:
    problems.append('asset.copyright does not carry the credit')

# ---- scene -----------------------------------------------------------------------------------------------
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
objs = {o.name: o for o in bpy.data.objects}
for name in REQUIRED:
    if name not in objs:
        problems.append('missing node %s' % name)


def world_tris(o):
    me = o.data
    me.calc_loop_triangles()
    n = len(me.loop_triangles)
    tv = np.empty(n * 3, np.int32)
    me.loop_triangles.foreach_get('vertices', tv)
    tm = np.empty(n, np.int32)
    me.loop_triangles.foreach_get('material_index', tm)
    co = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get('co', co)
    M = np.array(o.matrix_world, dtype=np.float64)
    co = co.reshape(-1, 3).astype(np.float64) @ M[:3, :3].T + M[:3, 3]
    names = [s.material.name.split('.')[0] if s.material else '?' for s in o.material_slots]
    return co, tv.reshape(-1, 3), np.array([names[i] for i in tm.tolist()], dtype=object)


# Blender frame after import: +X forward, +Y left (= -Z of glTF), +Z up
def pos(name):
    return np.array(objs[name].matrix_world.translation)


contract = {}
if not problems:
    for key, sx, sy in (('FL', 1, 1), ('FR', 1, -1), ('RL', -1, 1), ('RR', -1, -1)):
        w = pos('wheel_' + key)
        expect = np.array([sx * WHEELBASE / 2, sy * TRACK / 2, TYRE_R])
        if np.abs(w - expect).max() > 1e-4:
            problems.append('wheel_%s is at %s, expected %s' % (key, np.round(w, 4), expect))
        b = pos('brake_' + key)
        if np.abs(b - w).max() > 1e-4:
            problems.append('brake_%s is not on its hub' % key)
        for n_ in ('wheel_' + key, 'brake_' + key):
            o = objs[n_]
            if o.parent is not None:
                problems.append('%s has a parent (%s)' % (n_, o.parent.name))
            if max(abs(a) for a in o.rotation_euler) > 1e-6 and o.rotation_mode != 'QUATERNION':
                problems.append('%s is rotated at rest' % n_)
        co, tv, mats = world_tris(objs['wheel_' + key])
        local = co - w
        rad = np.hypot(local[:, 0], local[:, 2])
        contract['wheel_' + key] = {'radius': round(float(rad.max()), 4), 'width': round(float(local[:, 1].max() - local[:, 1].min()), 4),
                                    'lateral_centre_offset': round(float(0.5 * (local[:, 1].max() + local[:, 1].min())), 4),
                                    'outer_face_from_centreline': round(float(np.abs(co[:, 1]).max()), 4)}
        if abs(rad.max() - TYRE_R) > 5e-4:
            problems.append('wheel_%s radius %.4f' % (key, rad.max()))
    eye = pos('cockpit_camera')
    hub = pos('steering_wheel')
    contract['cockpit_camera_gltf'] = [round(float(eye[0]), 4), round(float(eye[2]), 4), round(float(-eye[1]), 4)]
    contract['steering_wheel_gltf'] = [round(float(hub[0]), 4), round(float(hub[2]), 4), round(float(-hub[1]), 4)]
    if objs['steering_wheel'].parent is None or objs['steering_wheel'].parent.name != 'cockpit':
        problems.append('steering_wheel is not a child of cockpit')
    allco = np.concatenate([world_tris(o)[0] for o in objs.values() if o.type == 'MESH'])
    fixed_objs = [o for n_, o in objs.items() if o.type == 'MESH' and not n_.startswith(('wheel_', 'brake_'))]
    body_co = np.concatenate([world_tris(o)[0] for o in fixed_objs if o.name.split('.')[0] in ('body', 'grille', 'canopy_glass')])
    contract['length'] = round(float(allco[:, 0].max() - allco[:, 0].min()), 4)
    contract['width_with_mirrors'] = round(float(allco[:, 1].max() - allco[:, 1].min()), 4)
    contract['height'] = round(float(allco[:, 2].max()), 4)
    contract['lowest_point'] = round(float(allco[:, 2].min()), 4)
    contract['ground_clearance'] = round(float(body_co[:, 2].min()), 4)
    contract['front_overhang'] = round(float(allco[:, 0].max() - WHEELBASE / 2), 4)
    contract['rear_overhang'] = round(float(-WHEELBASE / 2 - allco[:, 0].min()), 4)
    contract['symmetry_offset'] = round(float(allco[:, 1].max() + allco[:, 1].min()), 4)
    # body width without the mirrors: widest point below the mirror height band
    low = body_co[body_co[:, 2] < 0.8]
    contract['body_width'] = round(float(low[:, 1].max() - low[:, 1].min()), 4)
    if abs(contract['lowest_point']) > 0.003:
        problems.append('the tyres do not rest on y = 0 (lowest point %.4f)' % contract['lowest_point'])
result['contract'] = contract


# ---- arch clearance ----------------------------------------------------------------------------------------
def swept_sd(P, centre, h, bump, angles, droop=0.06):
    X = P[:, 0] - centre[0]
    L = P[:, 1] - centre[1]
    Z = P[:, 2] - centre[2]
    az = Z - np.clip(Z, -droop, bump)
    best = np.full(len(P), 1e9)
    for a in angles:
        cd, sn = math.cos(a), math.sin(a)
        Xr = X * cd + L * sn
        Lr = -X * sn + L * cd
        qx = np.hypot(Xr, az) - (TYRE_R - TYRE_SHOULDER)
        qy = np.abs(Lr) - (h - TYRE_SHOULDER)
        best = np.minimum(best, np.minimum(np.maximum(qx, qy), 0.0) + np.hypot(np.maximum(qx, 0.0), np.maximum(qy, 0.0)) - TYRE_SHOULDER)
    return best


def lock(deg, n):
    return [math.radians(a) for a in np.linspace(-deg, deg, n)]


clearance = {}
if not problems:
    fixed = np.concatenate([world_tris(o)[0] for o in fixed_objs])
    tyres = {}
    for key in ('FL', 'FR', 'RL', 'RR'):
        co, tv, mats = world_tris(objs['wheel_' + key])
        t = co[np.unique(tv[mats == 'tyre'])]
        tyres[key] = (np.array([pos('wheel_' + key)[0], 0.5 * (t[:, 1].max() + t[:, 1].min()), TYRE_R]), 0.5 * (t[:, 1].max() - t[:, 1].min()))
    cases = [('rest', 0.0, [0.0], True), ('bump 30 mm', 0.030, [0.0], True), ('bump 60 mm', 0.060, [0.0], True), ('full lock', 0.0, lock(LOCK_DEG, 25), True),
             ('bump 35 mm, full lock', 0.035, lock(LOCK_DEG, 25), True), ('bump 48 mm, lock 17 deg', 0.048, lock(LOCK_DEG * 2 / 3, 17), True),
             ('bump 60 mm, lock 8.6 deg', 0.060, lock(LOCK_DEG / 3, 9), True),
             ('beyond the design: bump 60 mm, full lock', 0.060, lock(LOCK_DEG, 25), False), ('beyond the design: bump 85 mm', 0.085, [0.0], False)]
    for label, bump, angles, must in cases:
        d = np.full(len(fixed), 1e9)
        for key, (c, h) in tyres.items():
            near = (np.abs(fixed[:, 0] - c[0]) < 0.7) & (np.abs(fixed[:, 1] - c[1]) < 0.6)
            d[near] = np.minimum(d[near], swept_sd(fixed[near], c, h, bump, angles if key[0] == 'F' else [0.0]))
        inside = int((d < 0).sum())
        clearance[label] = {'vertices_inside_tyre': inside, 'closest_mm': round(float(d.min()) * 1000, 1)}
        if must and inside:
            problems.append('%d body vertices inside a tyre at "%s"' % (inside, label))
result['arch_clearance'] = clearance

# ---- winding: visible back faces of single-sided materials ---------------------------------------------------
winding = {}
if not problems:
    P_list, mat_list = [], []
    for o in objs.values():
        if o.type != 'MESH':
            continue
        co, tv, mats = world_tris(o)
        P_list.append(co[tv])
        mat_list.append(mats)
    P = np.concatenate(P_list)
    mats = np.concatenate(mat_list)
    solid = ~np.isin(mats, ['glass', 'lens'])
    single = np.array([not result['materials'].get(m, {}).get('double_sided', False) for m in mats.tolist()])
    Ps = P[solid]
    fn = np.cross(Ps[:, 1] - Ps[:, 0], Ps[:, 2] - Ps[:, 0])
    area = 0.5 * np.linalg.norm(fn, axis=1)
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-20)
    single_s = single[solid]
    mats_s = mats[solid]
    bvh = BVHTree.FromPolygons(Ps.reshape(-1, 3).tolist(), np.arange(len(Ps) * 3).reshape(-1, 3).tolist(), all_triangles=True)
    rng = np.random.default_rng(2026)
    cdf = np.cumsum(area)
    cdf /= cdf[-1]

    def ring(n, lo, hi, e0, e1, zmin=0.25):
        az = rng.random(n) * 2 * math.pi
        el = np.radians(e0 + rng.random(n) * (e1 - e0))
        dist = lo + rng.random(n) * (hi - lo)
        pts = np.column_stack([dist * np.cos(el) * np.cos(az), dist * np.cos(el) * np.sin(az), 0.5 + dist * np.sin(el)])
        pts[:, 2] = np.maximum(pts[:, 2], zmin)
        return pts

    eye_b = pos('cockpit_camera')
    views = {'outside': np.concatenate([ring(150, 6, 11, 0, 85), ring(110, 2.6, 4.5, -4, 45), ring(60, 3, 9, -1, 6)]),
             'driver seat': np.array([eye_b, eye_b + [0.0, 0.0, 0.03], eye_b + [0.03, 0.03, 0.0], eye_b + [-0.03, -0.03, -0.02]])}
    fnl = fn.tolist()
    for label, vps in views.items():
        per = 3000 if label == 'outside' else 40000
        hits = 0
        back = 0
        back_by = {}
        for vp in vps:
            idx = np.minimum(np.searchsorted(cdf, rng.random(per)), len(cdf) - 1)
            r1 = np.sqrt(rng.random(per))
            r2 = rng.random(per)
            T = Ps[idx]
            tgt = (1 - r1)[:, None] * T[:, 0] + (r1 * (1 - r2))[:, None] * T[:, 1] + (r1 * r2)[:, None] * T[:, 2]
            d = tgt - vp
            d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-12)
            o = tuple(float(x) for x in vp)
            for dx, dy, dz in d.tolist():
                h = bvh.ray_cast(o, (dx, dy, dz))
                i = h[2]
                if i is None:
                    continue
                hits += 1
                n = fnl[i]
                if dx * n[0] + dy * n[1] + dz * n[2] > 0 and single_s[i]:
                    # a reversed twin 0.2 mm behind draws this spot: only count it when nothing does
                    h2 = bvh.ray_cast((h[0][0] + dx * 1e-5, h[0][1] + dy * 1e-5, h[0][2] + dz * 1e-5), (dx, dy, dz), 0.0006)
                    if h2[2] is not None:
                        n2 = fnl[h2[2]]
                        if dx * n2[0] + dy * n2[1] + dz * n2[2] < 0:
                            continue
                    back += 1
                    back_by[mats_s[i]] = back_by.get(mats_s[i], 0) + 1
        winding[label] = {'rays_hit': hits, 'first_hit_is_an_undrawn_back_face': back, 'share': round(back / max(hits, 1), 6), 'by_material': back_by}
result['winding'] = winding
result['problems'] = problems
print(json.dumps(result, indent=1))
if OUT_JSON:
    with open(OUT_JSON, 'w') as f:
        json.dump(result, f, indent=1)
        f.write('\n')
print('CHECK', 'FAILED' if problems else 'OK', len(problems), 'problem(s)')
