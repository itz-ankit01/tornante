"""
Builds the player's car, the BMW M4 Competition (G82), from a downloaded model and exports
public/assets/car/m4/strada-m4.glb in the game's car contract.

Source model: the Assetto Corsa car folder "as_bmw_m4_g82_manual" (model bmw_m4_g82.kn5; ui_car.json: name
M4_G82_TND, author Aaron_Kingston). Fetch it first with scripts/car-m4/fetch-m4.mjs (it goes to work/car-m4/src/).
Only the .kn5 model is read out of the archive; nothing in it is run.

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec -P scripts/car-m4/adapt_m4.py
    options after "--":  --src <zip or kn5>  --out <glb>  --report <json>  --blend <file>  --no-textures

What it does (the measurements and the full part list go to scripts/car-m4/m4-report.json):
  * frame and size: +X forward, +Y up, +Z right, metres, origin on the ground under mid-wheelbase; one uniform
    scale so that the wheelbase is 2.857 m
  * nodes of the contract: body, canopy_glass, cockpit (with steering_wheel on the model's own column axis),
    cockpit_camera, wheel_FL/FR/RL/RR and brake_FL/FR/RL/RR (pivots at the wheel centres, axles along Z)
  * wheels: rims scaled to the real 19 inch (front) and 20 inch (rear) sizes, brake discs with their calipers to
    400 mm and 380 mm, new tyres
    generated in the real sizes (275/35 R19, 285/30 R20), tracks set so the tyres sit just inside the arch lips,
    and the arch edges eased out of the volume the tyres sweep over the suspension's bump travel
  * removed: the engine under the bonnet, the low-detail cockpit, the inner glass shell, the unlit twins of the
    lamp and screen meshes, parts the simulator draws at run time
  * lamps as separate parts (running lights, beams, tail, brake, indicators, reverse), brand marks on badge_ and
    logo_ parts (the round emblem redrawn sharply, the lettering enlarged and re-edged), our own number plate
    (TORNANTE) on plate_ parts, a small screen in the cluster for the game's live instruments
  * materials renamed to the game's library names; the model's shading maps and artwork converted and embedded
"""
import json
import math
import os
import re
import sys
import zipfile

import bpy
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import m4_textures as T  # noqa: E402
from kn5_reader import path_of, read_kn5  # noqa: E402
from m4_geometry import Part, compact, concat, face_components, make_tyre, polar_subdivide, quad, split_components, transform  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


SRC = os.path.abspath(arg('--src', os.path.join(ROOT, 'work/car-m4/src/as_bmw_m4_g82_manual.zip')))
KN5_IN_ZIP = 'as_bmw_m4_g82_manual/bmw_m4_g82.kn5'
WORK = os.path.join(ROOT, 'work/car-m4/adapt')
TEX_SRC = os.path.join(WORK, 'tex-src')           # textures as they are in the model file
TEX_OUT = os.path.join(WORK, 'tex')               # converted textures that go into the glb
OUT = os.path.abspath(arg('--out', os.path.join(ROOT, 'public/assets/car/m4/strada-m4.glb')))
REPORT = os.path.abspath(arg('--report', os.path.join(HERE, 'm4-report.json')))
SAVE_BLEND = arg('--blend')
WITH_TEXTURES = '--no-textures' not in ARGS

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# ----------------------------------------------------------------------------------------------------------
# the real car (BMW M4 Competition coupe, G82)
# ----------------------------------------------------------------------------------------------------------
REAL = {'length': 4.794, 'width': 1.887, 'height': 1.393, 'wheelbase': 2.857, 'track_front': 1.617, 'track_rear': 1.605}
WHEELBASE = REAL['wheelbase']
INCH = 0.0254
FLANGE = 0.0173          # height of a J rim flange above the bead seat
RIM_LIP = 0.0125         # width of one rim flange


def tyre_size(width_mm, aspect, rim_in, rim_width_in, section_m):
    return {
        'label': f'{width_mm}/{aspect} R{rim_in}', 'radius': round((rim_in * INCH + 2 * width_mm * aspect / 100000.0) / 2, 5), 'section': section_m,
        'rim_flange_radius': (rim_in * INCH + 2 * FLANGE) / 2, 'rim_width': rim_width_in * INCH + 2 * RIM_LIP, 'rim_in': rim_in, 'rim_width_in': rim_width_in,
    }


# section widths as the tyre maker gives them for these sizes on the car's rim widths
TYRES = {'F': tyre_size(275, 35, 19, 9.5, 0.277), 'R': tyre_size(285, 30, 20, 10.5, 0.293)}
BRAKE_DISC = {'F': 0.400, 'R': 0.380}     # disc diameters of the M carbon-ceramic brakes (the ones with gold calipers)
ARCH_INSET = 0.004       # the tyre's sidewall stands this far inside the widest point of its arch lip
TYRE_SEGMENTS = 96
# the game's suspension (src/car/tuning.ts CHASSIS_DEFAULTS): bump travel from ride height, steering lock
BUMP_TRAVEL = 0.085
STEER_LOCK_DEG = 33.0

log_lines = []


def log(*a):
    s = ' '.join(str(x) for x in a)
    print('[m4]', s)
    log_lines.append(s)


def srgb(c):
    """sRGB hex string or 0..1 triple -> linear triple."""
    if isinstance(c, str):
        c = c.lstrip('#')
        c = tuple(int(c[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    return tuple(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)


# ----------------------------------------------------------------------------------------------------------
# 1. read the model
# ----------------------------------------------------------------------------------------------------------
os.makedirs(WORK, exist_ok=True)
if SRC.lower().endswith('.zip'):
    kn5_path = os.path.join(WORK, 'src', 'bmw_m4_g82.kn5')
    with zipfile.ZipFile(SRC) as z:
        info = z.getinfo(KN5_IN_ZIP)
        if not os.path.exists(kn5_path) or os.path.getsize(kn5_path) != info.file_size:
            os.makedirs(os.path.dirname(kn5_path), exist_ok=True)
            with z.open(info) as fi, open(kn5_path, 'wb') as fo:
                while True:
                    chunk = fi.read(1 << 22)
                    if not chunk:
                        break
                    fo.write(chunk)
else:
    kn5_path = SRC
kn = read_kn5(kn5_path)
NODES = kn['nodes']
log('source', os.path.relpath(SRC, ROOT), 'kn5 version', kn['version'], 'nodes', len(NODES), 'materials', len(kn['materials']), 'textures', len(kn['textures']))

os.makedirs(TEX_SRC, exist_ok=True)
TEX_FILE = {}
for t in kn['textures']:
    name = os.path.basename(t['name'].replace('\\', '/'))
    p = os.path.join(TEX_SRC, name)
    if not os.path.exists(p) or os.path.getsize(p) != len(t['data']):
        with open(p, 'wb') as f:
            f.write(t['data'])
    TEX_FILE[name] = p

# file axes (+X left, +Y up, +Z forward) -> vehicle frame (+X forward, +Y left, +Z up): a pure rotation
AXES = np.array([[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])


def veh(p):
    return np.asarray(p, np.float64) @ AXES.T


PREFIX = 'FBX: model.fbx/'
raw_parts = []     # every drawn mesh of the file, in the vehicle frame, unscaled
dummies = {}       # node path -> (origin, axes rows)
src_tris = 0
node_active = []
for i, nd in enumerate(NODES):
    node_active.append((True if nd['parent'] < 0 else node_active[nd['parent']]) and nd['active'])
    p = path_of(NODES, i)
    p = p[len(PREFIX):] if p.startswith(PREFIX) else p
    W = nd['world']
    if nd['type'] == 1:
        dummies.setdefault(p, (veh(W[3, :3]), veh(W[:3, :3])))
        continue
    src_tris += len(nd['idx']) // 3
    if not node_active[i] or not nd.get('renderable', True) or len(nd['idx']) < 3:
        continue
    pos = veh((np.c_[nd['pos'].astype(np.float64), np.ones(len(nd['pos']))] @ W)[:, :3])
    A = W[:3, :3]
    nrm = veh(nd['nrm'].astype(np.float64) @ np.linalg.inv(A).T)
    ln = np.linalg.norm(nrm, axis=1, keepdims=True)
    nrm = nrm / np.where(ln < 1e-12, 1.0, ln)
    idx = nd['idx'].astype(np.int64)[: (len(nd['idx']) // 3) * 3].reshape(-1, 3)
    # the winding follows the authored normals
    fn = np.cross(pos[idx[:, 1]] - pos[idx[:, 0]], pos[idx[:, 2]] - pos[idx[:, 0]])
    vn = nrm[idx[:, 0]] + nrm[idx[:, 1]] + nrm[idx[:, 2]]
    if float(np.einsum('ij,ij->i', fn, vn).sum()) < 0:
        idx = idx[:, [0, 2, 1]]
    uv = nd['uv'].astype(np.float64).copy()
    uv[:, 1] = 1.0 - uv[:, 1]
    km = kn['materials'][nd['material']]['name'] if 0 <= nd['material'] < len(kn['materials']) else ''
    raw_parts.append(Part(nd['name'], pos, nrm, uv, idx, path=p, kmat=km))
log('source triangles', src_tris, '; drawn meshes', len(raw_parts), 'with', sum(p.tris for p in raw_parts), 'triangles')


def find(path_re, kmat_re=None):
    pr = re.compile(path_re)
    kr = re.compile(kmat_re) if kmat_re else None
    return [p for p in raw_parts if pr.search(p.path) and (kr is None or kr.search(p.kmat))]


# ----------------------------------------------------------------------------------------------------------
# 2. frame, scale, wheel measurements
# ----------------------------------------------------------------------------------------------------------
KID = {'FL': 'LF', 'FR': 'RF', 'RL': 'LR', 'RR': 'RR'}     # game wheel id -> the file's
hub_raw = {g: dummies['WHEEL_' + k][0] for g, k in KID.items()}
wheelbase_raw = float((hub_raw['FL'][0] + hub_raw['FR'][0] - hub_raw['RL'][0] - hub_raw['RR'][0]) / 2)
S = WHEELBASE / wheelbase_raw
X0 = float((hub_raw['FL'][0] + hub_raw['FR'][0] + hub_raw['RL'][0] + hub_raw['RR'][0]) / 4)
Y0 = float(sum(h[1] for h in hub_raw.values()) / 4)
# the body keeps its height above the hubs; the hubs go to the real tyre radii, so the body moves by the mean difference
LIFT = float(np.mean([TYRES['F']['radius'] - S * (hub_raw['FL'][2] + hub_raw['FR'][2]) / 2, TYRES['R']['radius'] - S * (hub_raw['RL'][2] + hub_raw['RR'][2]) / 2]))
log('wheelbase in the file', round(wheelbase_raw, 5), 'scale', round(S, 6), 'mid-wheelbase x', round(X0, 5), 'centreline y', round(Y0, 5), 'body lift', round(LIFT, 5))


def to_car(p):
    """file position (vehicle axes) -> the car frame of the game, in Blender's axes (+X forward, +Y left, +Z up)."""
    return (np.asarray(p, np.float64) - np.array([X0, Y0, 0.0])) * S + np.array([0.0, 0.0, LIFT])


def car_part(p, name=None):
    q = p.copy(name)
    q.pos = to_car(q.pos)
    return q


# arch lips: the widest point of the painted body over each wheel
paint_raw = concat(find(r'^Paint\.001/'))
arch = {}
for g in ('FL', 'FR', 'RL', 'RR'):
    h = hub_raw[g]
    side = 1.0 if h[1] > 0 else -1.0
    P = paint_raw.pos
    d = np.hypot(P[:, 0] - h[0], P[:, 2] - h[2])
    ang = np.degrees(np.arctan2(P[:, 2] - h[2], P[:, 0] - h[0]))
    sel = (d > 0.33) & (d < 0.47) & (P[:, 1] * side > 0.6) & (ang > 35) & (ang < 145)
    lip_y = float((P[sel, 1] * side).max())
    edge = sel & (P[:, 1] * side > lip_y - 0.012)
    arch[g] = {'lip_y': (lip_y - Y0 * side) * S, 'lip_radius': float(d[edge].min()) * S}
lip_f = min(arch['FL']['lip_y'], arch['FR']['lip_y'])
lip_r = min(arch['RL']['lip_y'], arch['RR']['lip_y'])
TRACK = {'F': 2 * (lip_f - ARCH_INSET - TYRES['F']['section'] / 2), 'R': 2 * (lip_r - ARCH_INSET - TYRES['R']['section'] / 2)}
log('arch lips (half width, m): front', round(lip_f, 4), 'rear', round(lip_r, 4), '-> tracks', round(TRACK['F'], 4), round(TRACK['R'], 4),
    '(real', REAL['track_front'], REAL['track_rear'], ')')

# ----------------------------------------------------------------------------------------------------------
# 3. the output: nodes, meshes per (node, material)
# ----------------------------------------------------------------------------------------------------------
OUT_NODES = {}     # name -> {'parent': name or None, 'location': (x, y, z) in the parent's frame, 'meshes': {matkey: [Part]}, 'kind': 'empty'}
USED = []          # (source path, source material, node, matkey, triangles) for the report


def node(name, parent=None, location=(0.0, 0.0, 0.0)):
    if name not in OUT_NODES:
        OUT_NODES[name] = {'parent': parent, 'location': tuple(float(v) for v in location), 'meshes': {}}
    return OUT_NODES[name]


def world_location(name):
    loc = np.zeros(3)
    while name is not None:
        loc += np.array(OUT_NODES[name]['location'])
        name = OUT_NODES[name]['parent']
    return loc


def put(node_name, matkey, part, src=None):
    """Adds a part (already in car coordinates) to a node; it is stored in the node's own frame."""
    if part is None or part.tris == 0:
        return
    q = part.copy()
    q.pos = q.pos - world_location(node_name)
    OUT_NODES[node_name]['meshes'].setdefault(matkey, []).append(q)
    s = src or part
    USED.append((s.path, s.kmat, node_name, matkey, part.tris))


for n_ in ('body', 'canopy_glass', 'cockpit'):
    node(n_)

# --- rules for everything that is not a wheel ---------------------------------------------------------------
DROP = 'drop'
CABIN_BY_MATERIAL = {
    'intplastic': 'cabin_plastic', 'intplasticsteer': 'cabin_plastic', 'intplastic2': 'cabin_plastic2',
    'intmetal': 'cabin_metal', 'intmetal.001': 'plastic_black',
    'leathertop': 'cabin_leather_top', 'leatherseat1': 'cabin_leather_seat1', 'leatherseat2': 'cabin_leather_colour',
    'leatherseat3': 'cabin_leather_seat3', 'CSR2_Grille6': 'cabin_leather_perf', 'leathrs': 'cabin_leather_arm',
    'roofint': 'cabin_headliner', 'floor.001': 'cabin_floor', 'carpet': 'cabin_carpet', 'CSR2_Colouredb': 'plastic_black',
    'CSR2_Interior': 'cabin_buttons', 'interior': 'cabin_buttons', 'interior_diff': 'cabin_buttons', 'interior_s': 'cabin_buttons_s',
    'CSR2_InteriorA_Zone2': 'cabin_stitch', 'int_seams__paint_2_': 'cabin_seams', '3erg20_stitchm': 'cabin_seams',
    'CSR2_Carbon1': 'carbon', 'CSR2_Carbon1.001': 'carbon', 'carbon1': 'carbon',
    '3erg20_black8': 'plastic_black', 'dinghyblack': 'plastic_black', 'mat_m3_g80.025': 'plastic_black',
    '3erg20_white205': 'chrome', 'chrome.001': 'chrome',
    'mat_m3_g80.046': 'cabin_symbols', 'mat_m3_g80.016': 'cabin_symbols',
    'mat_m3_g80.002': 'reflector_red', '3erg20_red': 'reflector_red', '3erg20_ambient': 'plastic_black',
    'ekran': 'screen_idrive',
    'CSR2_Grille2': 'grille_speaker_a', 'CSR2_Grille3': 'grille_speaker_b', 'CSR2_Grille4': 'grille_speaker_c',
}
RULES = [
    # never drawn by the game, or never seen
    (r'^COCKPIT_LR/', DROP), (r'^Engine_SUB0/', DROP), (r'^Gball', DROP), (r'^GlassInside/', DROP),
    (r'^taillights/', DROP),                   # the unlit twin of taillightson
    (r'^indicator_[lr]f/', DROP),              # strips over the headlamps; the light guides themselves indicate
    (r'^platelight/', DROP),
    (r'/cluster_warning/', DROP), (r'/leds/', DROP), (r'/InteriorEmissive_SUB0/', DROP), (r'/ekran2/', DROP),
    (r'/steeringwheel10/', DROP),              # airbag lettering, black on black
    (r'^(WHEEL|DISC|SUSP)_', 'wheel'),
    # body
    (r'^Paint\.001/', ('body', 'paint')), (r'^Coloured/', ('body', 'trim_black')),
    (r'^spo/', ('body', 'carbon')), (r'^Carbon2\.001/', ('body', 'carbon')), (r'^bumper_r01\.001/', ('body', 'carbon')),
    (r'^Base/', ('body', 'matte_black')), (r'^musk11/', ('body', 'plastic_black')), (r'^Coloured_004/', ('body', 'matte_black')),
    (r'^Grille1/', ('body', 'grille_lower')), (r'^Grille7/', ('body', 'grille_radiator')), (r'^Grille5/', ('body', 'matte_black')),
    (r'^exhaust/misc_a/', ('body', 'matte_black')), (r'^exhaust/misc_a01/', ('body', 'dark_chrome')),
    (r'^exhaust/misc_a02/', ('body', 'exhaust')), (r'^exhaust/misc_a03/', ('body', 'grille_exhaust')),
    (r'^Light_001_001_001/', ('body', 'lamp_housing')),
    (r'^Badge/', 'badges'),
    (r'^taillightson/', ('body', 'light_rear')), (r'^brakelights/', ('body', 'light_brake')), (r'^brakelight_m/', ('body', 'light_brake')),
    (r'^reverselights/', ('body', 'light_reverse')), (r'^indicator_(lr|rr|lm|rm)/', ('body', 'light_indicator')),
    (r'^(ind_lf|ind_rf|onled)/', ('body', 'light_front')), (r'^(onfarust|onfaralt)/', ('body', 'light_front_beam')),
    (r'^ayna/', 'mirrors'), (r'^wipersm4/', ('body', 'plastic_black')),
    (r'^numplateplint01/.*/numplate-2$', ('plate_front', 'plate')), (r'^numplateplint01/.*/numplate-3$', ('plate_front', 'plate_frame')),
    (r'^numplateplint/.*/numplate_001_001$', ('plate_rear', 'plate')), (r'^numplateplint/.*/numplate-1$', ('plate_rear', 'plate_frame')),
    (r'^Glass/Glass_SUB[12]/', ('canopy_glass', 'glass')), (r'^Glass/Glass_SUB3/', ('body', 'lens_red')), (r'^Glass/Glass_SUB0/', ('body', 'lens')),
    # cabin
    (r'/intemissiveon/', 'screens'),
    (r'/steeringwheel14/', 'logo_steering'), (r'/steeringwheel12/', 'badge_steering'), (r'/misc_c31\.001/', 'badge_console'),
    (r'^COCKPIT_HR/Interior_SUB1(\.001)?/', 'cabin_atlas'),      # switch artwork; it also holds the M colours on the seat backs
    (r'^COCKPIT_HR/STEER_HR/', 'steering'), (r'^(COCKPIT_HR|Interior)/', 'cabin'),
]
RULES = [(re.compile(r), t) for r, t in RULES]


def rule_for(part):
    for rx, target in RULES:
        if rx.search(part.path):
            return target
    return None


# --- steering wheel and the driver's eye ----------------------------------------------------------------------
steer_o, steer_axes = dummies['COCKPIT_HR/STEER_HR']
steer_pivot = to_car(steer_o)
col = steer_axes[2] / np.linalg.norm(steer_axes[2])      # the node's own Z: the column, pointing into the dashboard
steer_axis_driver = -col if col[0] > 0 else col          # pointing at the driver
node('steering_wheel', 'cockpit', steer_pivot)
log('steering wheel pivot', np.round(steer_pivot, 4), 'column axis towards the driver', np.round(steer_axis_driver, 4),
    'rake', round(math.degrees(math.atan2(steer_axis_driver[2], -steer_axis_driver[0])), 2), 'deg')

node('plate_front', 'body')
node('plate_rear', 'body')

unmatched = []
special = {}
for p in raw_parts:
    target = rule_for(p)
    if target is None:
        unmatched.append(p)
        continue
    if target == DROP:
        USED.append((p.path, p.kmat, '-', 'removed', p.tris))
        continue
    if isinstance(target, tuple):
        put(target[0], target[1], car_part(p), p)
    elif target in ('cabin', 'steering'):
        key = CABIN_BY_MATERIAL.get(p.kmat)
        if key is None:
            unmatched.append(p)
            continue
        put('steering_wheel' if target == 'steering' else 'cockpit', key, car_part(p), p)
    else:
        special.setdefault(target, []).append(p)
if unmatched:
    log('WARNING: parts without a rule:', [(p.path, p.kmat, p.tris) for p in unmatched])

# --- the painted shell: what the model's own shading map calls hidden is not paint -------------------------------------
# The body mesh carries its inner structure too (door jambs, the returns of every panel edge, the backs of the
# bumpers), a good third of its triangles. The simulator blacks them out with the baked shading map; a renderer
# that lights the paint by the sun shows them as bright lines in every shut line. They become matt black here:
# faces the map shows as black, and the narrow strips at panel edges that it shows as mostly shaded.
HIDDEN_BLACK = (0.05, 0.10)      # shading at the face centre and at its lightest corner: hidden whatever its size
HIDDEN_EDGE = (0.25, 0.60)       # the same for strips narrower than HIDDEN_EDGE_WIDTH (panel-edge returns)
HIDDEN_EDGE_WIDTH = 0.007
shade_map = T.load(TEX_FILE['bodyao.dds'])[..., :3].mean(2)


def shading_at(uv):
    f = uv - np.floor(uv)
    hh, ww = shade_map.shape
    return shade_map[np.clip((f[:, 1] * hh).astype(int), 0, hh - 1), np.clip((f[:, 0] * ww).astype(int), 0, ww - 1)]


hidden_report = {'paint_triangles_before': 0, 'moved_to_matte_black': 0, 'of_them_edge_strips': 0}
visible_paint = []
moved_from = {}
for q in OUT_NODES['body']['meshes'].get('paint', []):
    tri_uv = q.uv[q.idx]
    centre = shading_at(tri_uv.mean(1))
    lightest = np.stack([shading_at(tri_uv[:, k_]) for k_ in range(3)], 1).max(1)
    a_, b_, c_ = q.pos[q.idx[:, 0]], q.pos[q.idx[:, 1]], q.pos[q.idx[:, 2]]
    area2 = np.linalg.norm(np.cross(b_ - a_, c_ - a_), axis=1)
    longest = np.maximum(np.maximum(np.linalg.norm(b_ - a_, axis=1), np.linalg.norm(c_ - b_, axis=1)), np.linalg.norm(a_ - c_, axis=1))
    width = area2 / np.maximum(longest, 1e-9)
    black = (centre < HIDDEN_BLACK[0]) & (lightest < HIDDEN_BLACK[1])
    strip = ~black & (centre < HIDDEN_EDGE[0]) & (lightest < HIDDEN_EDGE[1]) & (width < HIDDEN_EDGE_WIDTH)
    hidden = black | strip
    hidden_report['paint_triangles_before'] += q.tris
    hidden_report['moved_to_matte_black'] += int(hidden.sum())
    hidden_report['of_them_edge_strips'] += int(strip.sum())
    if hidden.any():
        inner = compact(q, hidden)
        OUT_NODES['body']['meshes'].setdefault('matte_black', []).append(inner)
        USED.append((q.path, q.kmat + ' (hidden by its shading map)', 'body', 'matte_black', inner.tris))
        moved_from[q.path] = moved_from.get(q.path, 0) + inner.tris
    if (~hidden).any():
        visible_paint.append(compact(q, ~hidden))
OUT_NODES['body']['meshes']['paint'] = visible_paint
USED[:] = [(a, b, c, d, e - moved_from.get(a, 0)) if (c, d) == ('body', 'paint') else (a, b, c, d, e) for a, b, c, d, e in USED]
log('painted shell:', json.dumps(hidden_report))

# --- brand marks on the body: one named part per emblem ---------------------------------------------------------
def art_box(image, uvlo, uvhi):
    """The opaque artwork inside a texture rectangle (texture coordinates may sit in any repeat of the image)."""
    ih, iw = image.shape[:2]
    base = np.floor(uvlo + 1e-6)
    lo, hi = uvlo - base, uvhi - base
    x0, x1 = max(0, int(math.floor(lo[0] * iw))), min(iw, int(math.ceil(hi[0] * iw)))
    y0, y1 = max(0, int(math.floor(lo[1] * ih))), min(ih, int(math.ceil(hi[1] * ih)))
    ys, xs = np.nonzero(image[y0:y1, x0:x1, 3] > 0.5)
    if len(xs) == 0:
        return uvlo, uvhi
    return base + np.array([(x0 + xs.min()) / iw, (y0 + ys.min()) / ih]), base + np.array([(x0 + xs.max() + 1) / iw, (y0 + ys.max() + 1) / ih])


def to_roundel_uv(part, lo, hi):
    """Texture coordinates of an emblem disc -> the drawn roundel, whose disc touches the edges of its texture."""
    c = (lo + hi) / 2
    r = float(max(hi - lo)) / 2
    part.uv = (part.uv - c) / (2 * r) + 0.5
    return part


badge_report = []
if 'badges' in special:
    atlas = T.load(TEX_FILE['Badge_diff.dds'])
    for bp in special['badges']:
        for comp in split_components(bp, join_distance=0.02):
            c = to_car(comp.centre())
            lo, hi = comp.bounds()
            sz = (hi - lo) * S
            uvlo, uvhi = comp.uv.min(0), comp.uv.max(0)
            is_round = abs(c[1]) < 0.08 and abs(sz[1] - max(sz[0], sz[2])) < 0.02 and 0.05 < sz[1] < 0.12
            if is_round:
                name = 'logo_roundel_front' if c[0] > 0 else 'logo_roundel_rear'
                q = to_roundel_uv(car_part(comp, name), *art_box(atlas, uvlo, uvhi))
                matkey = 'logo_roundel'
            else:
                if max(sz) > 0.3:
                    name = 'badge_sill_L' if c[1] > 0 else 'badge_sill_R'      # lettered sill finishers
                elif abs(c[1]) > 0.6:
                    name = 'badge_m_gill_L' if c[1] > 0 else 'badge_m_gill_R'
                elif c[0] > 0:
                    name = 'badge_m4_grille'
                else:
                    name = 'badge_m4_boot'
                q = car_part(comp, name)
                matkey = 'badge_m'
            k = 2
            base = name
            while name in OUT_NODES:
                name = f'{base}_{k}'
                k += 1
            node(name, 'body')
            put(name, matkey, q, bp)
            badge_report.append({'part': name, 'centre': [round(float(v), 3) for v in c], 'size': [round(float(v), 3) for v in sz], 'triangles': comp.tris})
    log('exterior emblems:', [(b['part'], b['centre'], b['size']) for b in badge_report])

# --- mirror glass: door mirrors on the body, the inside mirror in the cabin -------------------------------------
for mp in special.get('mirrors', []):
    for comp in split_components(mp, join_distance=0.01):
        inside = abs(comp.centre()[1]) < 0.4
        put('cockpit' if inside else 'body', 'mirror', car_part(comp), mp)

# --- cabin emblems ---------------------------------------------------------------------------------------------
for key, name, matkey in (('logo_steering', 'logo_roundel_steering', 'logo_roundel'), ('badge_steering', 'badge_m_steering', 'badge_m_small'),
                          ('badge_console', 'badge_m_console', 'badge_m_stripes')):
    for sp in special.get(key, []):
        q = car_part(sp, name)
        if matkey == 'logo_roundel':
            q = to_roundel_uv(q, *art_box(T.load(TEX_FILE['3erg20_logo1.dds']), q.uv.min(0), q.uv.max(0)))
        elif matkey == 'badge_m_stripes':
            q.uv = (q.uv - np.floor(q.uv.min(0) + 1e-6)) / np.array([0.4, 1.0])    # the artwork is the left 40 % of its texture
        parent = 'steering_wheel' if 'STEER_HR' in sp.path else 'cockpit'
        node(name, parent)
        put(name, matkey, q, sp)

# --- the M colours on the two front seat backs: marks of their own; the rest of those meshes is switchgear -------------
for sp in special.get('cabin_atlas', []):
    rest = []
    for comp in split_components(sp, join_distance=0.004):
        c = to_car(comp.centre())
        span = comp.uv.max(0) - comp.uv.min(0)
        on_seat_back = -0.75 < c[0] < -0.35 and 0.25 < abs(c[1]) < 0.5 and 0.9 < c[2] < 1.1
        if on_seat_back and comp.tris > 8 and span[0] < 0.2 and span[1] < 0.03:
            name = 'badge_m_seat_L' if c[1] > 0 else 'badge_m_seat_R'
            node(name, 'cockpit')
            put(name, 'badge_m_seat', car_part(comp, name), sp)
            badge_report.append({'part': name, 'centre': [round(float(v), 3) for v in c], 'size': [round(float(v), 3) for v in (comp.bounds()[1] - comp.bounds()[0]) * S], 'triangles': comp.tris})
        else:
            rest.append(comp)
    if rest:
        put('cockpit', CABIN_BY_MATERIAL[sp.kmat], car_part(concat(rest)), sp)

# --- lit panels: instrument cluster, climate display, lit switches ------------------------------------------------
cluster_o = to_car(dummies['COCKPIT_HR/DISPLAY_DATA'][0])
live_frame = None
for sp in special.get('screens', []):
    comps = split_components(sp, join_distance=0.004)
    dists = [float(np.linalg.norm(to_car(c.centre()) - cluster_o)) for c in comps]
    ci = int(np.argmin(dists))
    for i, comp in enumerate(comps):
        q = car_part(comp)
        put('cockpit', 'screen_cluster' if i == ci else 'screen_panel', q, sp)
        if i == ci:
            # the cluster's face: centre, normal towards the driver, right and up along the face
            a, b_, c_ = q.pos[q.idx[:, 0]], q.pos[q.idx[:, 1]], q.pos[q.idx[:, 2]]
            fnn = np.cross(b_ - a, c_ - a)
            nrm_ = fnn.sum(0)
            nrm_ /= np.linalg.norm(nrm_)
            right = np.cross(np.array([0.0, 0.0, 1.0]), nrm_)
            right /= np.linalg.norm(right)
            up = np.cross(nrm_, right)
            lo, hi = q.bounds()
            live_frame = {'centre': (lo + hi) / 2, 'normal': nrm_, 'right': right, 'up': up,
                          'half_w': float(np.ptp(q.pos @ right) / 2), 'half_h': float(np.ptp(q.pos @ up) / 2)}
    log('lit panels:', len(comps), 'pieces; the cluster is', comps[ci].tris, 'triangles,', round(dists[ci], 3), 'm from the display node')

# ----------------------------------------------------------------------------------------------------------
# 4. wheels and brakes: real sizes, new tyres, hub pivots
# ----------------------------------------------------------------------------------------------------------
def put_local(node_name, matkey, part, src):
    """Adds a part that is already in the node's own frame."""
    if part is None or part.tris == 0:
        return
    OUT_NODES[node_name]['meshes'].setdefault(matkey, []).append(part)
    USED.append((src.path, src.kmat, node_name, matkey, part.tris))


wheel_atlas_roundel = None
wheel_report = {}
tyre_half_width = {}
for ax_ in ('F', 'R'):
    ty_ = TYRES[ax_]
    probe = make_tyre(ty_['radius'], ty_['section'], ty_['rim_flange_radius'], ty_['rim_width'], 8)
    tyre_half_width[ax_] = float(np.abs(probe.pos[:, 1]).max())
    # the tyre's widest point (the rim protector on the rear, the sidewall on the front) sits inside the arch lip
    TRACK[ax_] = 2 * ((lip_f if ax_ == 'F' else lip_r) - ARCH_INSET - tyre_half_width[ax_])
log('tyre half widths', {k: round(v, 4) for k, v in tyre_half_width.items()}, '-> tracks', {k: round(v, 4) for k, v in TRACK.items()})

for g in ('FL', 'FR', 'RL', 'RR'):
    k = KID[g]
    ax_ = 'F' if g[0] == 'F' else 'R'
    side = 1.0 if g[1] == 'L' else -1.0
    ty_ = TYRES[ax_]
    h = hub_raw[g]
    parts = [p for p in special.get('wheel', []) if re.match(rf'^(WHEEL|DISC|SUSP)_{k}/', p.path)]
    tyre_src = [p for p in parts if p.kmat == 'CSR2_Wheel1A_Tire'][0]
    yc = float(tyre_src.pos[:, 1].min() + tyre_src.pos[:, 1].max()) / 2
    C = np.array([h[0], yc, h[2]])
    rimP = np.concatenate([p.pos for p in parts if p.kmat in ('rim1', 'rim2')])
    rim_r_src = float(np.hypot(rimP[:, 0] - C[0], rimP[:, 2] - C[2]).max()) * S
    rim_w_src = float(np.ptp(rimP[:, 1])) * S
    tyre_r_src = float(np.hypot(tyre_src.pos[:, 0] - C[0], tyre_src.pos[:, 2] - C[2]).max()) * S
    k_r = ty_['rim_flange_radius'] / rim_r_src
    k_a = ty_['rim_width'] / rim_w_src
    A = np.diag([S * k_r, S * k_a, S * k_r])
    # the brakes: in the file the disc turns about a pivot of its own (the DISC_ node), about 12 mm above the
    # wheel's. Here the disc is centred on the axle, the caliper comes along with it, and both are scaled so that
    # the disc's outboard face has the real diameter
    discP = np.concatenate([p.pos for p in parts if p.kmat == 'disc'])
    disc_pivot = dummies['DISC_' + k][0]
    C_brake = np.array([disc_pivot[0], yc, disc_pivot[2]])
    face = discP[side * discP[:, 1] > (side * discP[:, 1]).max() - 0.001]
    disc_r_src = float(np.hypot(face[:, 0] - C_brake[0], face[:, 2] - C_brake[2]).max()) * S
    k_b = (BRAKE_DISC[ax_] / 2) / disc_r_src
    B = np.diag([S * k_b, S * k_a, S * k_b])
    BRAKE_PARTS = ('disc', 'CSR2_Calliper_Color', 'CSR2_Calliper_Textured', 'CSR2_CalliperBadge')
    centre = np.array([WHEELBASE / 2 if ax_ == 'F' else -WHEELBASE / 2, side * TRACK[ax_] / 2, ty_['radius']])
    wn, bn = 'wheel_' + g, 'brake_' + g
    node(wn, None, centre)
    node(bn, None, centre)
    disc_r = 0.0
    for p in parts:
        if p is tyre_src:
            USED.append((p.path, p.kmat, wn, 'replaced by a generated tyre', p.tris))
            continue
        q = p.copy()
        q.pos = q.pos - (C_brake if p.kmat in BRAKE_PARTS else C)
        transform(q, B if p.kmat in BRAKE_PARTS else A, (0.0, 0.0, 0.0))
        if p.kmat == 'rim1':
            put_local(wn, 'wheel', q, p)
        elif p.kmat == 'rim2':
            put_local(wn, 'wheel_face', q, p)
        elif p.kmat == 'disc':
            q = polar_subdivide(q)        # 30 sides outboard and 15 inboard in the file: twice as many, on the same circles
            out_face = side * q.pos[:, 1] > (side * q.pos[:, 1]).max() - 0.001
            disc_r = max(disc_r, float(np.hypot(q.pos[out_face, 0], q.pos[out_face, 2]).max()))
            put_local(wn, 'disc', q, p)
        elif p.kmat == 'CSR2_Calliper_Color':
            put_local(bn, 'caliper', q, p)
        elif p.kmat == 'CSR2_Calliper_Textured':
            put_local(bn, 'plastic_black', q, p)
        elif p.kmat == 'CSR2_CalliperBadge':
            name = 'badge_caliper_' + g
            node(name, bn)
            q.uv = q.uv - np.floor(q.uv.min(0) + 1e-6)
            put_local(name, 'badge_caliper', q, p)
        elif p.kmat == 'CSR2_Wheel1A_Rim' and '/rim' in p.path:
            # the centre cap: its face carries the round emblem, a small tab carries the M mark, the rest is wheel
            fc = q.uv[q.idx].mean(1)
            fc = fc - np.floor(fc)
            cap = (fc[:, 0] < 0.33) & (fc[:, 1] < 0.33)
            tab = (fc[:, 0] < 0.33) & (fc[:, 1] > 0.78)
            if cap.any():
                cq = compact(q, cap)
                fnn = np.cross(cq.pos[cq.idx[:, 1]] - cq.pos[cq.idx[:, 0]], cq.pos[cq.idx[:, 2]] - cq.pos[cq.idx[:, 0]])
                flat = np.abs(fnn[:, 1]) > 0.9 * np.linalg.norm(fnn, axis=1)
                fuv = cq.uv[cq.idx[flat if flat.any() else slice(None)]].reshape(-1, 2)
                name = 'logo_wheel_cap_' + g
                node(name, wn)
                put_local(name, 'logo_roundel', to_roundel_uv(cq, fuv.min(0), fuv.max(0)), p)
            if tab.any():
                tq = compact(q, tab)
                tq.uv = (tq.uv - np.floor(tq.uv.min(0) + 1e-6) - np.array([0.0, 0.8])) / np.array([0.3, 0.2])
                name = 'badge_wheel_m_' + g
                node(name, wn)
                put_local(name, 'badge_wheel_m', tq, p)
            rest = ~(cap | tab)
            if rest.any():
                put_local(wn, 'wheel', compact(q, rest), p)
        elif p.kmat == 'CSR2_Wheel1A_Rim':
            put_local(wn, 'wheel', q, p)                    # valve stem
        else:
            log('WARNING: wheel part without a rule', p.path, p.kmat)
    tyre = make_tyre(ty_['radius'], ty_['section'], ty_['rim_flange_radius'], ty_['rim_width'], TYRE_SEGMENTS)
    tyre.path, tyre.kmat = 'generated', 'tyre ' + ty_['label']
    put_local(wn, 'tyre', tyre, tyre)
    wheel_report[g] = {
        'centre': [round(float(v), 4) for v in centre], 'tyre': ty_['label'], 'tyre_radius': ty_['radius'], 'tyre_section_width': ty_['section'],
        'tyre_radius_in_source': round(tyre_r_src, 4), 'rim_flange_radius': round(ty_['rim_flange_radius'], 4), 'rim_flange_radius_in_source': round(rim_r_src, 4),
        'rim_width': round(ty_['rim_width'], 4), 'rim_width_in_source': round(rim_w_src, 4), 'radial_scale': round(k_r, 4), 'axial_scale': round(k_a, 4),
        'brake_disc_diameter': round(2 * disc_r, 4), 'brake_disc_diameter_in_source': round(2 * disc_r_src, 4), 'brake_scale': round(k_b, 4),
        'disc_centre_above_hub_in_source': round(float(C_brake[2] - C[2]) * S, 4), 'hub_in_source': [round(float(v), 4) for v in to_car(h)],
        'moved_outboard': round(float(abs(centre[1]) - abs((yc - Y0) * S)), 4), 'arch_lip_half_width': round(arch[g]['lip_y'], 4),
        'arch_lip_radius': round(arch[g]['lip_radius'], 4), 'gap_tyre_to_arch_lip': round(arch[g]['lip_radius'] - ty_['radius'] + (centre[2] - (to_car(h)[2])), 4),
    }
log('wheels', json.dumps(wheel_report))

# ----------------------------------------------------------------------------------------------------------
# 4b. room for the wheels: the body is kept out of the volume each tyre sweeps over the suspension's bump travel
# ----------------------------------------------------------------------------------------------------------
def tyre_envelope(ax_):
    """The tyre's outline from the generated profile: outer radius by distance from the centre plane, and the
    half width by radius."""
    ty_ = TYRES[ax_]
    probe = make_tyre(ty_['radius'], ty_['section'], ty_['rim_flange_radius'], ty_['rim_width'], 4)
    a = np.abs(probe.pos[:, 1])
    r = np.hypot(probe.pos[:, 0], probe.pos[:, 2])
    a_grid = np.linspace(0.0, a.max(), 120)
    rad = np.array([r[a >= g_ - 1e-9].max() for g_ in a_grid])
    r_grid = np.linspace(0.0, r.max(), 240)
    half = np.array([a[r >= g_ - 1e-9].max() for g_ in r_grid])
    return {'a': a_grid, 'radius_at': rad, 'r': r_grid, 'half_width_at': half, 'R': float(r.max()), 'hw': float(a.max())}


ENVELOPE = {ax_: tyre_envelope(ax_) for ax_ in ('F', 'R')}
ARCH_MARGIN = 0.003        # clearance kept between the swept tyre and the bodywork
ARCH_MAX_MOVE = 0.030      # no vertex is moved further than this; what would need more is reported instead


def swept_depth(q, env, bump, margin=0.0):
    """For points q in a wheel's frame (centre at ride height): how far each is inside the solid the tyre sweeps
    when the wheel rises by 0..bump. Returns (inside mask, lateral room needed, radial room needed, radial unit vector)."""
    a = np.abs(q[:, 1])
    dz = q[:, 2] - np.clip(q[:, 2], 0.0, bump)
    r = np.hypot(q[:, 0], dz)
    outer = np.interp(a - margin, env['a'], env['radius_at'], left=env['R'], right=-1.0) + margin
    half = np.interp(r - margin, env['r'], env['half_width_at'], left=env['hw'], right=-1.0) + margin
    inside = (r < outer) & (a < half)
    rr = np.maximum(r, 1e-9)
    radial = np.stack([q[:, 0] / rr, np.zeros(len(q)), dz / rr], 1)
    return inside, half - a, outer - r, radial


relief_report = {}
SHELL_KEYS = ('paint', 'trim_black', 'carbon', 'matte_black', 'plastic_black')
for g in ('FL', 'FR', 'RL', 'RR'):
    env = ENVELOPE['F' if g[0] == 'F' else 'R']
    c = np.array(OUT_NODES['wheel_' + g]['location'])
    moved, furthest, left_over = 0, 0.0, 0
    for key in SHELL_KEYS:
        for q in OUT_NODES['body']['meshes'].get(key, []):
            near = np.nonzero((np.abs(q.pos[:, 0] - c[0]) < 0.5) & (np.abs(q.pos[:, 1] - c[1]) < 0.3) & (np.abs(q.pos[:, 2] - c[2]) < 0.6))[0]
            if len(near) == 0:
                continue
            p = q.pos[near] - c
            inside, d_lat, d_rad, radial = swept_depth(p, env, BUMP_TRAVEL, ARCH_MARGIN)
            if not inside.any():
                continue
            sel = near[inside]
            dl, dr, rad = d_lat[inside], d_rad[inside], radial[inside]
            outward = np.sign(p[inside, 1])                    # away from the wheel's centre plane, on the vertex's own side
            lateral = dl <= dr
            step = np.where(lateral, dl, dr)
            ok = step <= ARCH_MAX_MOVE
            move = np.where(lateral[:, None], np.stack([np.zeros(len(dl)), outward * dl, np.zeros(len(dl))], 1), rad * dr[:, None])
            q.pos[sel[ok]] += move[ok]
            moved += int(ok.sum())
            left_over += int((~ok).sum())
            if ok.any():
                furthest = max(furthest, float(step[ok].max()))
    relief_report[g] = {'vertices_moved': moved, 'furthest_mm': round(furthest * 1000, 1), 'not_moved_beyond_limit': left_over}
log('arch relief (bump travel', BUMP_TRAVEL, 'm, margin', ARCH_MARGIN, 'm):', json.dumps(relief_report))

# ----------------------------------------------------------------------------------------------------------
# 5. the driver's eye and the live instrument screen
# ----------------------------------------------------------------------------------------------------------
cabin_all = concat([q for m_ in OUT_NODES['cockpit']['meshes'].values() for q in m_])
seat_keys = ('cabin_leather_seat1', 'cabin_leather_colour', 'cabin_leather_seat3', 'cabin_leather_perf')
seat = concat([q for k_ in seat_keys for q in OUT_NODES['cockpit']['meshes'].get(k_, [])])
EYE_Z = 1.125
drv_y = float(steer_pivot[1])
sel = (np.abs(seat.pos[:, 1] - drv_y) < 0.07) & (np.abs(seat.pos[:, 2] - EYE_Z) < 0.05) & (seat.pos[:, 0] < 0.0) & (seat.pos[:, 0] > -0.9)
headrest_x = float(seat.pos[sel, 0].max()) if sel.any() else -0.5
seat_top = float(seat.pos[(np.abs(seat.pos[:, 1] - drv_y) < 0.12) & (seat.pos[:, 0] > -0.9) & (seat.pos[:, 0] < 0.0), 2].max())
eye = np.array([headrest_x + 0.19, drv_y, EYE_Z])
roof_above = cabin_all.pos[(np.abs(cabin_all.pos[:, 0] - eye[0]) < 0.12) & (np.abs(cabin_all.pos[:, 1] - eye[1]) < 0.12) & (cabin_all.pos[:, 2] > eye[2]), 2]
log('driver: headrest face x', round(headrest_x, 3), 'seat top z', round(seat_top, 3), 'eye', np.round(eye, 3),
    'steering hub ahead by', round(float(steer_pivot[0] - eye[0]), 3), 'headliner above the eye at', round(float(roof_above.min()), 3) if len(roof_above) else None)

if live_frame is not None:
    cl = concat(OUT_NODES['cockpit']['meshes']['screen_cluster'])
    r_, u_, n_ = live_frame['right'], live_frame['up'], live_frame['normal']
    co = np.stack([cl.pos @ r_, cl.pos @ u_, np.ones(len(cl.pos))], 1)
    uvw = cl.uv - np.floor(cl.uv.min(0) + 1e-6)
    M, *_ = np.linalg.lstsq(co, uvw, rcond=None)           # uv = [r, t, 1] @ M
    target_uv = np.array([0.466, 0.871])                   # the empty middle of the dial artwork
    rt = np.linalg.solve(M[:2].T, target_uv - M[2])
    du_dr = float(M[0, 0])
    half_w = 0.105 / abs(du_dr)                            # a fifth of the artwork's width
    half_h = half_w / 2.5
    near = np.argsort(np.hypot(co[:, 0] - rt[0], co[:, 1] - rt[1]))[:6]
    depth = float((cl.pos[near] @ n_).max()) + 0.0015
    centre_q = r_ * rt[0] + u_ * rt[1] + n_ * depth
    live = quad(centre_q, r_, u_, half_w, half_h, 'screen_live')
    live.path, live.kmat = 'generated', 'live instrument screen'
    put('cockpit', 'screen_live', live, live)
    log('live screen: centre', np.round(centre_q, 4), 'size', round(2 * half_w, 4), 'x', round(2 * half_h, 4), 'faces', np.round(n_, 3), 'u grows to the right:', du_dr > 0)

node('cockpit_camera', None, eye)

# ----------------------------------------------------------------------------------------------------------
# 6. textures: convert what the model has, draw what is ours
# ----------------------------------------------------------------------------------------------------------
TEX = {}   # key -> file


def tex(key, build, ext='jpg', quality=90):
    path = os.path.join(TEX_OUT, f'{key}.{ext}')
    if WITH_TEXTURES:
        arr = build()
        if isinstance(arr, str):
            if os.path.abspath(arr) != path:
                T.save(path, T.load(arr), quality=quality)
        else:
            T.save(path, arr, quality=quality)
    TEX[key] = path
    return path


def src(name):
    return T.load(TEX_FILE[name])


def shade(name, size, gamma=1.0):
    """A baked shading map of the model (grey, in the colour channels; its alpha is a mask the sim uses)."""
    a = T.opaque(T.grey(T.resize(src(name), size, size)))
    if gamma != 1.0:
        a[..., :3] = np.power(np.clip(a[..., :3], 0.0, 1.0), gamma)
    return a


def crop(arr, u0, v0, u1, v1):
    h, w = arr.shape[:2]
    return arr[int(round(v0 * h)):int(round(v1 * h)), int(round(u0 * w)):int(round(u1 * w))]


if WITH_TEXTURES:
    os.makedirs(TEX_OUT, exist_ok=True)
# shading maps (occlusion on the gloss materials outside, base colour inside the cabin)
tex('body_ao', lambda: shade('bodyao.dds', 1024))
tex('trim_ao', lambda: shade('blackskin.dds', 1024))
tex('rim_ao', lambda: shade('skinrim.dds', 1024))
tex('caliper_ao', lambda: shade('skincaliper.dds', 512))
tex('cabin_plastic', lambda: shade('plastic_skin.dds', 1024))
tex('cabin_plastic2', lambda: shade('plastic_skin2.dds', 512))
tex('cabin_leather_top', lambda: shade('leatherskin.dds', 1024))
tex('cabin_leather_seat1', lambda: shade('leatherskin3.dds', 512))
tex('cabin_leather_colour', lambda: shade('leatherskin2.dds', 1024))
tex('cabin_leather_seat3', lambda: shade('leatherskin5.dds', 512))
tex('cabin_leather_perf', lambda: shade('leatherskin4.dds', 512))
tex('cabin_headliner', lambda: shade('alcntskin.dds', 512))
tex('cabin_floor', lambda: shade('alcntskin2.dds', 512))
tex('cabin_carpet', lambda: shade('carpetskin.dds', 256))
tex('cabin_metal', lambda: shade('metalskin.dds', 1024))
# artwork
tex('disc', lambda: T.opaque(src('brakedisc.dds')), quality=92)
tex('disc_n', lambda: T.opaque(src('brakediscnm.dds')), quality=93)
tex('lamp', lambda: T.opaque(src('Light_diff.png')), quality=92)
tex('tail_glow', lambda: T.opaque(src('BMW_M4Coupe_2021_LightA_Emissive.png')), quality=92)
tex('grille_lower', lambda: src('Grille1_diff.png'), ext='png')
tex('grille_radiator', lambda: T.opaque(src('Grille7_diff.png')), ext='png')
tex('grille_exhaust', lambda: T.opaque(T.resize(src('grilleexh.dds'), 256, 256)))
tex('grille_speaker_a', lambda: T.opaque(src('Grille2_diff.png')), ext='png')
tex('grille_speaker_b', lambda: T.opaque(src('Grille3_diff.png')), ext='png')
tex('grille_speaker_c', lambda: T.opaque(src('Grille4_diff.png')), ext='png')


def buttons():
    ao, diff = src('Interior_ao.dds'), src('Interior_diff.dds')
    out = diff.copy()
    out[..., :3] = diff[..., :3] * ao[..., :3]
    return T.opaque(out)


tex('cabin_buttons', buttons, quality=95)
tex('cabin_buttons_s', lambda: src('Interior_s.dds'), ext='png')
tex('cabin_symbols', lambda: T.opaque(src('3erg20_symbols.dds')), quality=93)


STITCH_CREAM = (0.86, 0.80, 0.66)   # contrast stitching on the seats and doors (sRGB values)


def stitches():
    """The seam artwork; its yellow thread (made for a blue cabin) becomes a pale cream that suits the brown leather."""
    a = src('cuciture.dds').copy()
    r, g, b_ = a[..., 0], a[..., 1], a[..., 2]
    yellow = (r > 0.35) & (g > 0.30) & (b_ < 0.6 * np.minimum(r, g))
    if yellow.any():
        level = np.maximum(r, g)[yellow]
        level = level / float(level.max())
        for ch, v in enumerate(STITCH_CREAM):
            a[..., ch][yellow] = v * level
    return a


tex('cabin_stitch', stitches, ext='png')
tex('cabin_seams', lambda: src('int_seams.dds'), ext='png')
tex('screens', lambda: T.opaque(T.resize(src('Interior_emissive.png'), 1024, 1024)), quality=92)
tex('screen_idrive', lambda: T.opaque(src('screenback.png')), quality=92)
# brand marks: the lettering enlarged and re-edged, the round emblem drawn
tex('badges', lambda: T.resize(T.upscale_flat_art(src('Badge_diff.dds'), 4), 1024, 1024), ext='png')
tex('badge_caliper', lambda: T.upscale_flat_art(src('CalliperBadge_diff.png'), 2, k=6), ext='png')
tex('badge_m_small', lambda: T.upscale_flat_art(src('3erg20_logo2_alpha1.dds'), 2, k=6), ext='png')
tex('badge_m_stripes', lambda: T.opaque(T.resize(crop(src('m4.dds'), 0.0, 0.0, 0.4, 1.0), 256, 148)), ext='png')
tex('badge_wheel_m', lambda: T.opaque(T.upscale_flat_art(crop(src('Wheel1A_diff.png'), 0.0, 0.8, 0.3, 1.0), 2, k=6)), ext='png')
if WITH_TEXTURES:
    drawn = os.path.join(WORK, 'drawn')
    os.makedirs(drawn, exist_ok=True)
    T.render_roundel(os.path.join(drawn, 'roundel.png'), 1024)
    T.render_plate(os.path.join(drawn, 'plate.png'), 'TORNANTE', (2048, 512))
tex('logo_roundel', lambda: T.resize(T.load(os.path.join(WORK, 'drawn', 'roundel.png')), 512, 512), ext='png')
tex('plate', lambda: T.opaque(T.load(os.path.join(WORK, 'drawn', 'plate.png'))), quality=93)

# ----------------------------------------------------------------------------------------------------------
# 7. materials: the game's library names (a numbered suffix marks a second material of the same library name;
#    the game strips it), with the model's maps where they carry the design
# ----------------------------------------------------------------------------------------------------------
PAINT_HEX = '#0b5f45'          # deep metallic green (the game's default paint colour)
LEATHER_HEX = '#8a4a27'        # saddle-brown leather for the seat faces and door inserts
CALIPER_HEX = '#b8892b'        # gold calipers
BLACK_LEATHER = 0.040
WHITE = (1.0, 1.0, 1.0)


def grey_(v):
    return (v, v, v)


def mat(name, base, rough=0.5, metal=0.0, coat=0.0, **kw):
    d = {'name': name, 'base': tuple(base), 'rough': rough, 'metal': metal, 'coat': coat}
    d.update(kw)
    return d


MATERIALS = {
    # --- body
    'paint': mat('paint', srgb(PAINT_HEX), 0.28, 0.9, 1.0, ao='body_ao'),
    'trim_black': mat('trim_black', grey_(0.004), 0.25, 0.0, 1.0, ao='trim_ao'),
    'carbon': mat('carbon', grey_(0.012), 0.35, 0.0, 1.0),
    'matte_black': mat('matte_black', grey_(0.004), 0.85),
    'plastic_black': mat('plastic_black', grey_(0.008), 0.6),
    'dark_chrome': mat('dark_chrome', grey_(0.12), 0.16, 1.0),
    'exhaust': mat('exhaust', grey_(0.30), 0.32, 1.0),
    'mirror': mat('mirror', grey_(0.9), 0.02, 1.0),
    'glass': mat('glass', grey_(0.02), 0.02, alpha='blend', opacity=0.32, two_sided=True),
    'lens': mat('lens', grey_(0.9), 0.03, alpha='blend', opacity=0.12),
    'lens_red': mat('lens_red', (0.45, 0.01, 0.01), 0.03, alpha='blend', opacity=0.5),
    'grille_lower': mat('grille', WHITE, 0.6, map='grille_lower', alpha='mask'),
    'grille_radiator': mat('grille.001', WHITE, 0.6, map='grille_radiator'),
    'grille_exhaust': mat('grille.002', WHITE, 0.6, map='grille_exhaust'),
    'lamp_housing': mat('dark_chrome.001', WHITE, 0.25, 1.0, map='lamp'),
    'light_front': mat('light_front', (0.75, 0.78, 0.82), 0.25, emit=(0.86, 0.93, 1.0), emit_strength=4.0),
    'light_front_beam': mat('light_front_beam', (0.75, 0.78, 0.82), 0.1),
    'light_rear': mat('light_rear', (0.30, 0.012, 0.012), 0.25, emit_map='tail_glow', emit_strength=2.0),
    'light_brake': mat('light_brake', (0.30, 0.012, 0.012), 0.25),
    'light_indicator': mat('light_indicator', (0.55, 0.20, 0.02), 0.25),
    'light_reverse': mat('light_reverse', (0.75, 0.78, 0.82), 0.25),
    'logo_roundel': mat('logo_roundel', WHITE, 0.25, map='logo_roundel', alpha='mask'),
    'badge_m': mat('badge_m', WHITE, 0.25, map='badges', alpha='mask'),
    'plate': mat('plate_tornante', WHITE, 0.45, map='plate'),
    'plate_frame': mat('plastic_black', grey_(0.008), 0.6),
    # --- wheels and brakes
    'tyre': mat('tyre', grey_(0.012), 0.85),
    'wheel': mat('wheel_m_double_spoke', grey_(0.020), 0.30, 1.0, 0.7, ao='rim_ao'),
    'wheel_face': mat('wheel_m_double_spoke_face', grey_(0.020), 0.30, 1.0, 0.7, ao='rim_ao'),
    'disc': mat('brake_disc', WHITE, 0.45, 1.0, map='disc', normal='disc_n'),
    'caliper': mat('caliper', srgb(CALIPER_HEX), 0.35, 0.25, 0.8, ao='caliper_ao'),
    'badge_caliper': mat('badge_caliper', WHITE, 0.3, map='badge_caliper', alpha='mask'),
    'badge_wheel_m': mat('badge_wheel_m', WHITE, 0.3, map='badge_wheel_m'),
    # --- cabin: the baked shading maps are the base colour here (the game lights the cabin itself)
    'cabin_plastic': mat('plastic_black.001', grey_(0.050), 0.6, map='cabin_plastic'),
    'cabin_plastic2': mat('plastic_black.002', grey_(0.040), 0.6, map='cabin_plastic2'),
    'cabin_buttons': mat('plastic_black.003', WHITE, 0.55, map='cabin_buttons'),
    'cabin_buttons_s': mat('plastic_black.004', WHITE, 0.55, map='cabin_buttons_s', alpha='mask'),
    'cabin_symbols': mat('plastic_black.005', WHITE, 0.55, map='cabin_symbols'),
    'cabin_leather_top': mat('leather', grey_(BLACK_LEATHER), 0.58, map='cabin_leather_top'),
    'cabin_leather_seat1': mat('leather.001', grey_(BLACK_LEATHER), 0.58, map='cabin_leather_seat1'),
    'cabin_leather_colour': mat('leather.002', srgb(LEATHER_HEX), 0.58, map='cabin_leather_colour'),
    'cabin_leather_seat3': mat('leather.003', grey_(BLACK_LEATHER), 0.58, map='cabin_leather_seat3'),
    'cabin_leather_perf': mat('leather.004', grey_(BLACK_LEATHER), 0.62, map='cabin_leather_perf'),
    'cabin_leather_arm': mat('leather.005', grey_(BLACK_LEATHER), 0.58, map='cabin_metal'),
    'cabin_stitch': mat('leather.006', WHITE, 0.7, map='cabin_stitch', alpha='mask'),
    'cabin_seams': mat('leather.007', WHITE, 0.7, map='cabin_seams', alpha='mask'),
    'cabin_headliner': mat('interior', grey_(0.060), 0.9, map='cabin_headliner'),
    'cabin_floor': mat('interior.001', grey_(0.035), 0.9, map='cabin_floor'),
    'cabin_carpet': mat('interior.002', grey_(0.035), 0.9, map='cabin_carpet'),
    'cabin_metal': mat('metal_satin', grey_(0.55), 0.38, 1.0, map='cabin_metal'),
    'chrome': mat('chrome', grey_(0.8), 0.12, 1.0),
    'reflector_red': mat('reflector_red', (0.42, 0.012, 0.012), 0.25, 0.0, 1.0),
    'screen_cluster': mat('screen', grey_(0.002), 0.16, emit_map='screens', emit_strength=1.0),
    'screen_panel': mat('screen.001', grey_(0.002), 0.16, emit_map='screens', emit_strength=1.0),
    'screen_idrive': mat('screen.002', grey_(0.002), 0.16, emit_map='screen_idrive', emit_strength=1.0),
    'screen_live': mat('screen.003', grey_(0.002), 0.16),
    'grille_speaker_a': mat('grille.003', WHITE, 0.6, map='grille_speaker_a'),
    'grille_speaker_b': mat('grille.004', WHITE, 0.6, map='grille_speaker_b'),
    'grille_speaker_c': mat('grille.005', WHITE, 0.6, map='grille_speaker_c'),
    'badge_m_small': mat('badge_m.001', WHITE, 0.3, map='badge_m_small', alpha='mask'),
    'badge_m_stripes': mat('badge_m.002', WHITE, 0.3, map='badge_m_stripes'),
    'badge_m_seat': mat('badge_m.003', WHITE, 0.3, map='cabin_buttons'),
}

from io_scene_gltf2.blender.com.material_helpers import create_settings_group, get_gltf_node_name  # noqa: E402

GLTF_GROUP = bpy.data.node_groups.get(get_gltf_node_name()) or create_settings_group(get_gltf_node_name())
IMAGES = {}


def image(key, colour=True):
    k = (key, colour)
    if k not in IMAGES:
        img = bpy.data.images.load(TEX[key])
        img.name = 'm4_' + key
        img.colorspace_settings.name = 'sRGB' if colour else 'Non-Color'
        img.alpha_mode = 'CHANNEL_PACKED'
        IMAGES[k] = img
    return IMAGES[k]


def textured(spec):
    return WITH_TEXTURES and any(spec.get(k) for k in ('map', 'ao', 'normal', 'emit_map'))


BL_MATERIALS = {}


def bl_material(key):
    if key in BL_MATERIALS:
        return BL_MATERIALS[key]
    spec = MATERIALS[key]
    same = [k for k, m_ in BL_MATERIALS.items() if MATERIALS[k]['name'] == spec['name']]
    if same:                      # two keys, one material (the plate frame is ordinary black plastic)
        BL_MATERIALS[key] = BL_MATERIALS[same[0]]
        return BL_MATERIALS[key]
    m = bpy.data.materials.new(spec['name'])
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes.get('Principled BSDF')
    b.inputs['Base Color'].default_value = (*spec['base'], 1.0)
    b.inputs['Metallic'].default_value = spec['metal']
    b.inputs['Roughness'].default_value = spec['rough']
    b.inputs['Coat Weight'].default_value = spec['coat']
    b.inputs['Coat Roughness'].default_value = 0.03
    alpha = spec.get('alpha')
    if WITH_TEXTURES and spec.get('map'):
        tn = nt.nodes.new('ShaderNodeTexImage')
        tn.image = image(spec['map'])
        if tuple(spec['base']) != WHITE:
            mix = nt.nodes.new('ShaderNodeMix')
            mix.data_type = 'RGBA'
            mix.blend_type = 'MULTIPLY'
            mix.inputs[0].default_value = 1.0
            nt.links.new(tn.outputs['Color'], mix.inputs[6])
            mix.inputs[7].default_value = (*spec['base'], 1.0)
            nt.links.new(mix.outputs[2], b.inputs['Base Color'])
        else:
            nt.links.new(tn.outputs['Color'], b.inputs['Base Color'])
        if alpha == 'mask':
            rnd = nt.nodes.new('ShaderNodeMath')
            rnd.operation = 'ROUND'
            nt.links.new(tn.outputs['Alpha'], rnd.inputs[0])
            nt.links.new(rnd.outputs[0], b.inputs['Alpha'])
    if alpha == 'blend':
        b.inputs['Alpha'].default_value = spec.get('opacity', 0.5)
    if WITH_TEXTURES and spec.get('ao'):
        an = nt.nodes.new('ShaderNodeTexImage')
        an.image = image(spec['ao'], colour=False)
        sep = nt.nodes.new('ShaderNodeSeparateColor')
        grp = nt.nodes.new('ShaderNodeGroup')
        grp.node_tree = GLTF_GROUP
        nt.links.new(an.outputs['Color'], sep.inputs[0])
        nt.links.new(sep.outputs[0], grp.inputs['Occlusion'])
    if WITH_TEXTURES and spec.get('normal'):
        nn = nt.nodes.new('ShaderNodeTexImage')
        nn.image = image(spec['normal'], colour=False)
        nm = nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(nn.outputs['Color'], nm.inputs['Color'])
        nt.links.new(nm.outputs['Normal'], b.inputs['Normal'])
    if WITH_TEXTURES and spec.get('emit_map'):
        en = nt.nodes.new('ShaderNodeTexImage')
        en.image = image(spec['emit_map'])
        nt.links.new(en.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = spec.get('emit_strength', 1.0)
    elif spec.get('emit'):
        b.inputs['Emission Color'].default_value = (*spec['emit'], 1.0)
        b.inputs['Emission Strength'].default_value = spec.get('emit_strength', 1.0)
    m.use_backface_culling = not spec.get('two_sided', False)
    m.surface_render_method = 'BLENDED' if alpha == 'blend' else 'DITHERED'
    BL_MATERIALS[key] = m
    return m


# ----------------------------------------------------------------------------------------------------------
# 8. build the scene: one empty per node, one mesh per material under it
# ----------------------------------------------------------------------------------------------------------
BL_NODES = {}
tri_table = {}
vert_total = 0


def bl_node(name):
    if name in BL_NODES:
        return BL_NODES[name]
    info = OUT_NODES[name]
    ob = bpy.data.objects.new(name, None)
    ob.empty_display_size = 0.05
    scene.collection.objects.link(ob)
    if info['parent'] is not None:
        ob.parent = bl_node(info['parent'])
    ob.location = info['location']
    BL_NODES[name] = ob
    return ob


def bl_mesh(name, part, material, keep_uv):
    me = bpy.data.meshes.new(name)
    idx = part.idx.astype(np.int32)
    me.vertices.add(len(part.pos))
    me.vertices.foreach_set('co', part.pos.astype(np.float32).ravel())
    me.loops.add(idx.size)
    me.loops.foreach_set('vertex_index', idx.ravel())
    me.polygons.add(len(idx))
    me.polygons.foreach_set('loop_start', np.arange(0, idx.size, 3, dtype=np.int32))
    me.polygons.foreach_set('loop_total', np.full(len(idx), 3, dtype=np.int32))
    if keep_uv and part.uv is not None:
        layer = me.uv_layers.new(name='UVMap')
        layer.data.foreach_set('uv', part.uv.astype(np.float32)[idx.ravel()].ravel())
    me.update()
    nv = len(me.vertices)
    me.validate(clean_customdata=False)
    if len(me.vertices) == nv and len(me.polygons) > 0:
        me.polygons.foreach_set('use_smooth', np.ones(len(me.polygons), dtype=bool))
        me.normals_split_custom_set_from_vertices(part.nrm.astype(np.float32).tolist())
    else:
        log('WARNING: mesh', name, 'lost vertices in validation; authored normals dropped')
    me.materials.append(material)
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    return ob


def simplify(ob, ratio, smooth_deg=40.0):
    """For a plain part that the source tessellates far more finely than its shape needs (the plate holders):
    weld it, collapse edges down to `ratio` of its triangles and give it normals from its own shape."""
    import bmesh
    me = ob.data
    before = len(me.polygons)
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=2e-5)
    bm.to_mesh(me)
    bm.free()
    if me.attributes.get('custom_normal') is not None:
        me.attributes.remove(me.attributes['custom_normal'])
    mod = ob.modifiers.new('collapse', 'DECIMATE')
    mod.decimate_type = 'COLLAPSE'
    mod.ratio = ratio
    mod.use_collapse_triangulate = True
    bpy.context.view_layer.update()
    lean = bpy.data.meshes.new_from_object(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    ob.modifiers.remove(mod)
    ob.data = lean
    lean.name = me.name
    bpy.data.meshes.remove(me)
    lean.polygons.foreach_set('use_smooth', np.ones(len(lean.polygons), dtype=bool))
    lean.set_sharp_from_angle(angle=math.radians(smooth_deg))
    lean.update()
    return before, len(lean.polygons)


SIMPLIFY = {('plate_front', 'plate_frame'): 0.14, ('plate_rear', 'plate_frame'): 0.14}
ORDER = ['body', 'canopy_glass', 'cockpit', 'cockpit_camera', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR', 'brake_FL', 'brake_FR', 'brake_RL', 'brake_RR']
for name in ORDER + [n for n in OUT_NODES if n not in ORDER]:
    info = OUT_NODES[name]
    parent = bl_node(name)
    for key, parts in info['meshes'].items():
        merged = concat(parts, f'{name}__{key}')
        if merged is None:
            continue
        spec = MATERIALS[key]
        ob = bl_mesh(f'{name}__{key}', merged, bl_material(key), textured(spec))
        ob.parent = parent
        n_tris = merged.tris
        if (name, key) in SIMPLIFY:
            was, n_tris = simplify(ob, SIMPLIFY[(name, key)])
            log('simplified', ob.name, was, '->', n_tris, 'triangles')
        tri_table.setdefault(name, {})[spec['name']] = tri_table.setdefault(name, {}).get(spec['name'], 0) + n_tris
        vert_total += len(ob.data.vertices)
BL_NODES['cockpit_camera'].rotation_euler = (0.0, 0.0, -math.pi / 2)   # glTF: local -Z looks along +X (forward)
bpy.context.view_layer.update()
tri_total = sum(sum(v.values()) for v in tri_table.values())
log('triangles', tri_total, 'vertices', vert_total, 'meshes', sum(len(v) for v in tri_table.values()), 'materials', len(set(m.name for m in BL_MATERIALS.values())))

# ----------------------------------------------------------------------------------------------------------
# 9. measurements and checks
# ----------------------------------------------------------------------------------------------------------
def node_points(names=None, keys=None, exclude=()):
    pts = []
    for name, info in OUT_NODES.items():
        root = name
        while OUT_NODES[root]['parent'] is not None:
            root = OUT_NODES[root]['parent']
        if names is not None and root not in names:
            continue
        if root in exclude:
            continue
        loc = world_location(name)
        for key, parts in info['meshes'].items():
            if keys is not None and key not in keys:
                continue
            for q in parts:
                pts.append(q.pos + loc)
    return np.concatenate(pts) if pts else np.zeros((0, 3))


everything = node_points()
shell = node_points(names=('body', 'canopy_glass'))
paint_pts = node_points(names=('body',), keys=('paint',))
fixed = node_points(names=('body', 'canopy_glass', 'cockpit'))
mn, mx = everything.min(0), everything.max(0)
smn, smx = shell.min(0), shell.max(0)
pmn, pmx = paint_pts.min(0), paint_pts.max(0)
dims = {
    'length': round(float(smx[0] - smn[0]), 4), 'width_body': round(float(pmx[1] - pmn[1]), 4), 'width_with_mirrors': round(float(smx[1] - smn[1]), 4),
    'height': round(float(smx[2]), 4), 'wheelbase': WHEELBASE, 'track_front': round(TRACK['F'], 4), 'track_rear': round(TRACK['R'], 4),
    'front_overhang': round(float(smx[0] - WHEELBASE / 2), 4), 'rear_overhang': round(float(-WHEELBASE / 2 - smn[0]), 4),
    'ground_clearance': round(float(fixed[:, 2].min()), 4), 'lowest_point': round(float(mn[2]), 4), 'lateral_centre': round(float((smx[1] + smn[1]) / 2), 4),
}
deviation = {k: {'model': dims[m_], 'real': REAL[k], 'difference_mm': round((dims[m_] - REAL[k]) * 1000, 1), 'percent': round((dims[m_] / REAL[k] - 1) * 100, 2)}
             for k, m_ in (('length', 'length'), ('width', 'width_body'), ('height', 'height'), ('wheelbase', 'wheelbase'), ('track_front', 'track_front'), ('track_rear', 'track_rear'))}
log('dimensions', json.dumps(dims))
log('against the real car', json.dumps(deviation))


def penetration(points, g, bump=0.0, steer_deg=0.0):
    """How far points of the fixed body reach into a wheel that has moved up by `bump` and steered by `steer_deg`
    (the wheel is taken as a solid of revolution with the tyre's outline). Returns (count, deepest m)."""
    env = ENVELOPE['F' if g[0] == 'F' else 'R']
    c = np.array(OUT_NODES['wheel_' + g]['location']) + np.array([0.0, 0.0, bump])
    q = points - c
    q = q[(np.abs(q[:, 0]) < 0.45) & (np.abs(q[:, 1]) < 0.45) & (np.abs(q[:, 2]) < 0.45)]
    if len(q) == 0:
        return 0, 0.0
    if steer_deg:
        a_ = math.radians(steer_deg)
        ca, sa = math.cos(a_), math.sin(a_)
        q = np.stack([q[:, 0] * ca + q[:, 1] * sa, -q[:, 0] * sa + q[:, 1] * ca, q[:, 2]], 1)   # into the wheel's own frame
    inside, d_lat, d_rad, _ = swept_depth(q, env, 0.0)
    depth = np.minimum(d_lat, d_rad)
    return int(inside.sum()), float(depth[inside].max()) if inside.any() else 0.0


visible_shell = node_points(names=('body',), keys=('paint', 'trim_black', 'carbon', 'plastic_black', 'lamp_housing', 'lens', 'lens_red'))
liners = node_points(names=('body',), keys=('matte_black',))
clearance = {}
for label, bump, steer in (('ride height', 0.0, 0.0), ('bump 30 mm', 0.030, 0.0), ('bump 60 mm', 0.060, 0.0), (f'full bump {int(BUMP_TRAVEL * 1000)} mm', BUMP_TRAVEL, 0.0),
                           (f'full lock {STEER_LOCK_DEG:g} deg', 0.0, STEER_LOCK_DEG), (f'full lock {STEER_LOCK_DEG:g} deg, bump 40 mm', 0.040, STEER_LOCK_DEG),
                           (f'full lock {STEER_LOCK_DEG:g} deg, full bump', BUMP_TRAVEL, STEER_LOCK_DEG)):
    row = {}
    for g in ('FL', 'FR', 'RL', 'RR'):
        angles = (steer, -steer) if steer and g[0] == 'F' else (0.0,)
        if steer and g[0] == 'R':
            continue
        vs = [penetration(visible_shell, g, bump, a_) for a_ in angles]
        ls = [penetration(liners, g, bump, a_) for a_ in angles]
        row[g] = {'outer_body_vertices_inside': max(v[0] for v in vs), 'outer_body_deepest_mm': round(max(v[1] for v in vs) * 1000, 1),
                  'liner_vertices_inside': max(v[0] for v in ls), 'liner_deepest_mm': round(max(v[1] for v in ls) * 1000, 1)}
    clearance[label] = row
log('wheel clearance', json.dumps(clearance))

# ----------------------------------------------------------------------------------------------------------
# 10. export
# ----------------------------------------------------------------------------------------------------------
if SAVE_BLEND:
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(SAVE_BLEND))

COPYRIGHT = 'Source model: M4_G82_TND by Aaron_Kingston (https://archive.org/details/as_bmw_m4_g82_manual_20260504), adapted; see SOURCE.md next to this file.'
props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
kw = dict(filepath=OUT, export_format='GLB', use_selection=False, export_yup=True, export_apply=False,
          export_texcoords=True, export_normals=True, export_tangents=False, export_materials='EXPORT',
          export_cameras=False, export_lights=False, export_animations=False, export_extras=False,
          export_copyright=COPYRIGHT, export_vertex_color='NONE', export_attributes=False,
          export_skins=False, export_morph=False, export_image_format='AUTO' if WITH_TEXTURES else 'NONE')
kw = {k: v for k, v in kw.items() if k in props}
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(**kw)
glb_bytes = os.path.getsize(OUT)

with open(OUT, 'rb') as f:
    blob = f.read()
jlen = int.from_bytes(blob[12:16], 'little')
gltf = json.loads(blob[20:20 + jlen].decode('utf8'))
image_bytes = sum(gltf['bufferViews'][im['bufferView']]['byteLength'] for im in gltf.get('images', []) if 'bufferView' in im)
gl_materials = sorted(m_['name'] for m_ in gltf['materials'])
log('exported', os.path.relpath(OUT, ROOT), glb_bytes, 'bytes; images', len(gltf.get('images', [])), image_bytes, 'bytes; geometry', glb_bytes - image_bytes - jlen,
    'bytes; extensions', gltf.get('extensionsUsed'), gltf.get('extensionsRequired'))

# ----------------------------------------------------------------------------------------------------------
# 11. spec, provenance, report
# ----------------------------------------------------------------------------------------------------------
def gl(v):
    """Blender car coordinates (+X forward, +Y left, +Z up) -> the game's (+X forward, +Y up, +Z right)."""
    return [round(float(v[0]), 4), round(float(v[2]), 4), round(float(-v[1]), 4)]


tyre_r_mean = round((TYRES['F']['radius'] + TYRES['R']['radius']) / 2, 5)
wheel_centres = {g: gl(OUT_NODES['wheel_' + g]['location']) for g in ('FL', 'FR', 'RL', 'RR')}
WEIGHT_FRONT = 0.52
spec = {
    'id': 'bmw-m4-competition',
    'name': 'BMW M4 Competition',
    'asset': 'assets/car/m4/strada-m4.glb',
    'frame': '+X forward, +Y up, +Z right, metres; origin on the ground at mid-wheelbase on the centreline',
    'lengthM': dims['length'], 'widthM': dims['width_body'], 'widthWithMirrorsM': dims['width_with_mirrors'], 'heightM': dims['height'],
    'wheelbaseM': WHEELBASE, 'trackFrontM': dims['track_front'], 'trackRearM': dims['track_rear'],
    'frontOverhangM': dims['front_overhang'], 'rearOverhangM': dims['rear_overhang'], 'groundClearanceM': dims['ground_clearance'],
    'tyreRadiusM': tyre_r_mean, 'tyreRadiusFrontM': TYRES['F']['radius'], 'tyreRadiusRearM': TYRES['R']['radius'],
    'tyres': {'front': '275/35 R19', 'rear': '285/30 R20'},
    'wheelCentres': wheel_centres,
    'massKg': 1725, 'cgHeightM': 0.48, 'weightFront': WEIGHT_FRONT, 'cgXM': round(-WHEELBASE / 2 + WEIGHT_FRONT * WHEELBASE, 4),
    'drivetrain': 'RWD', 'powerKw': 375, 'torqueNm': 650, 'redlineRpm': 7200, 'idleRpm': 750,
    'gearRatios': [5.0, 3.2, 2.143, 1.72, 1.314, 1.0, 0.822, 0.64], 'reverseRatio': 3.478, 'finalDrive': 3.154, 'topSpeedKmh': 290,
    'cockpitCamera': gl(eye),
    'steeringWheel': {'node': 'steering_wheel', 'pivot': gl(steer_pivot), 'axis': [round(float(steer_axis_driver[0]), 4), round(float(steer_axis_driver[2]), 4), round(float(-steer_axis_driver[1]), 4)]},
    'nodes': {'body': 'body', 'glass': 'canopy_glass', 'cockpit': 'cockpit', 'camera': 'cockpit_camera',
              'wheels': ['wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR'], 'brakes': ['brake_FL', 'brake_FR', 'brake_RL', 'brake_RR']},
    'badges': sorted(n for n in OUT_NODES if n.startswith(('badge_', 'logo_', 'plate_'))),
    'materials': gl_materials,
    'triangles': tri_total,
    'glbBytes': glb_bytes,
}
spec_path = os.path.join(os.path.dirname(OUT), 'spec.json')
if os.path.basename(OUT) == 'strada-m4.glb':
    with open(spec_path, 'w') as f:
        json.dump(spec, f, indent=2)
        f.write('\n')
    with open(os.path.join(os.path.dirname(OUT), 'SOURCE.md'), 'w') as f:
        f.write(f"""# BMW M4 Competition: source of the model

| | |
|---|---|
| Title | M4_G82_TND (Assetto Corsa car folder `as_bmw_m4_g82_manual`, model `bmw_m4_g82.kn5`) |
| Author | Aaron_Kingston (as written in the folder's `ui/ui_car.json`, version 1.0.2) |
| Source | https://archive.org/details/as_bmw_m4_g82_manual_20260504 |
| File | https://archive.org/download/as_bmw_m4_g82_manual_20260504/as_bmw_m4_g82_manual.zip (sha256 `1511d0b98eb8686fae6a28d608188925617b8921f5ce95d15b576bfed4aa2bf8`) |
| Licence tag as found | none stated |

## Changes

Made by `scripts/car-m4/adapt_m4.py` (fetch the archive with `scripts/car-m4/fetch-m4.mjs` first):

- Converted from the simulator's `.kn5` format to glTF; turned into the game's frame (+X forward, +Y up, +Z right, origin on the ground under mid-wheelbase) and scaled by {S:.4f} so the wheelbase is {WHEELBASE} m.
- Regrouped into the game's nodes: `body`, `canopy_glass`, `cockpit` with `steering_wheel`, `cockpit_camera`, `wheel_FL/FR/RL/RR`, `brake_FL/FR/RL/RR`.
- Wheels scaled to the real 19 inch front and 20 inch rear sizes; brake discs centred on the axles (they sat about 12 mm above them) and scaled with their calipers to 400 mm front and 380 mm rear; the tyres replaced by generated ones in the real sizes (275/35 R19, 285/30 R20); tracks set to {dims['track_front']:.3f} m front and {dims['track_rear']:.3f} m rear.
- The edges of the wheel arches and their liners eased outwards (by at most {max(r_['furthest_mm'] for r_ in relief_report.values()):.0f} mm) where the tyres would touch them at full suspension travel.
- The inner faces of the painted body (door jambs, the returns of the panel edges, the backs of the bumpers: the faces the model's own shading map blacks out) given a matt black material instead of paint, so the shut lines read dark.
- Removed: the engine under the bonnet, the low-detail cockpit and steering wheel, the inner glass shell, the unlit twins of the tail lamps and of the lit instrument panels, the warning-lamp and gauge overlays the simulator draws at run time, and the airbag lettering.
- Number plates: the original registration replaced by our own plate (TORNANTE), front and rear.
- Brand marks moved to their own parts (`logo_*`, `badge_*`); the round emblem redrawn as sharp artwork and the lettering artwork enlarged and re-edged.
- The two number-plate holders reduced to about a seventh of their triangles.
- A small screen added in the instrument cluster for the game's live speed and gear display.
- Materials renamed to the game's library names; the model's shading maps and artwork converted to JPEG and PNG and embedded; the paint set to a deep metallic green, the seat leather to brown with cream stitching in place of yellow, the calipers to gold.
""")

report = {
    'source': {'title': 'M4_G82_TND (Assetto Corsa car folder as_bmw_m4_g82_manual, model bmw_m4_g82.kn5)', 'author': 'Aaron_Kingston',
               'page': 'https://archive.org/details/as_bmw_m4_g82_manual_20260504', 'licence_tag': 'none stated', 'triangles': src_tris},
    'frame': 'glTF: +X forward, +Y up, +Z right, metres, origin on the ground under mid-wheelbase',
    'scale': round(S, 6), 'body_lift': round(LIFT, 5),
    'dimensions': dims, 'against_the_real_car': deviation, 'wheels': wheel_report, 'arch_relief': relief_report, 'wheel_clearance': clearance,
    'cockpit_camera_gltf': gl(eye), 'steering_wheel': spec['steeringWheel'],
    'painted_shell': hidden_report, 'emblems': badge_report, 'triangles': tri_table, 'triangles_total': tri_total, 'vertices_total': vert_total,
    'glb_bytes': glb_bytes, 'image_bytes': image_bytes, 'images': len(gltf.get('images', [])),
    'materials': {MATERIALS[k]['name']: {'key': k, 'maps': {m_: MATERIALS[k][m_] for m_ in ('map', 'ao', 'normal', 'emit_map') if MATERIALS[k].get(m_)},
                                         'alpha': MATERIALS[k].get('alpha')} for k in MATERIALS if MATERIALS[k]['name'] in gl_materials},
    'parts': [{'source': a, 'source_material': b_, 'node': c_, 'material': MATERIALS[d]['name'] if d in MATERIALS else d, 'triangles': e} for a, b_, c_, d, e in USED],
    'log': log_lines,
}
with open(REPORT, 'w') as f:
    json.dump(report, f, indent=1)
    f.write('\n')
log('report', os.path.relpath(REPORT, ROOT))
