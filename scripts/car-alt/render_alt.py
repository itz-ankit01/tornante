"""
Renders the review stills of the alternative car FROM THE EXPORTED GLB (the file the game would load):

    docs/car/alt-front34.png   three-quarter front, framed like the reference photo
    docs/car/alt-side.png      side profile
    docs/car/alt-rear34.png    three-quarter rear
    docs/car/alt-detail.png    front wheel + headlight close-up

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup -P scripts/car-alt/render_alt.py -- \
        [--views front34,side,rear34,detail] [--samples 256] [--percent 100] [--prefix docs/car/alt-] [--cpu]

Cycles, 1600x900, >= 256 samples, OpenImageDenoise with albedo+normal guides, AgX. Lighting is the project's
CC0 forest HDRI (public/assets/hdri/autumn_forest_04_2k.hdr, low golden-hour sun) and the ground is the
project's CC0 asphalt (public/assets/textures/clean_asphalt). The glb's materials are matched BY NAME, like
the game does, and replaced with Cycles versions (flake paint under clear coat, 2x2 twill carbon, thin tinted
glass). Geometry is exactly what is in the glb.
"""
import math
import os
import sys

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


GLB = os.path.abspath(arg('--glb', os.path.join(ROOT, 'public/assets/car/alt/strada-car-alt.glb')))
PREFIX = arg('--prefix', os.path.join(ROOT, 'docs/car/alt-'))
VIEWS = arg('--views', 'front34,side,rear34,detail').split(',')
SAMPLES = int(arg('--samples', '256'))
PERCENT = int(arg('--percent', '100'))
USE_CPU = '--cpu' in ARGS
HDRI_2K = os.path.join(ROOT, 'public/assets/hdri/autumn_forest_04_2k.hdr')
HDRI_1K = os.path.join(ROOT, 'public/assets/hdri/autumn_forest_04_1k.hdr')
ASPHALT_DIFF = os.path.join(ROOT, 'public/assets/textures/clean_asphalt/clean_asphalt_diff_2k.webp')
ASPHALT_NR = os.path.join(ROOT, 'public/assets/textures/clean_asphalt/clean_asphalt_nr_2k.jpg')
EXPOSURE = float(arg('--exposure', '0.0'))

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=GLB)
scene = bpy.context.scene


# ----------------------------------------------------------------------------------------------------------
# node helpers
# ----------------------------------------------------------------------------------------------------------
def fresh(mat):
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    return nt, out


def principled(nt, out, **kw):
    b = nt.nodes.new('ShaderNodeBsdfPrincipled')
    for k, v in kw.items():
        b.inputs[k].default_value = v
    nt.links.new(b.outputs['BSDF'], out.inputs['Surface'])
    return b


def math_node(nt, op, a=None, b=None, c=None):
    n = nt.nodes.new('ShaderNodeMath')
    n.operation = op
    for i, v in enumerate((a, b, c)):
        if v is None:
            continue
        if isinstance(v, (int, float)):
            n.inputs[i].default_value = v
        else:
            nt.links.new(v, n.inputs[i])
    return n.outputs[0]


def twill_group():
    """2x2 twill: inputs U, V in tow units; outputs Height (tow bulge 0..1) and Warp (1 where the warp tow is on top)."""
    g = bpy.data.node_groups.new('twill2x2', 'ShaderNodeTree')
    g.interface.new_socket('U', in_out='INPUT', socket_type='NodeSocketFloat')
    g.interface.new_socket('V', in_out='INPUT', socket_type='NodeSocketFloat')
    g.interface.new_socket('Height', in_out='OUTPUT', socket_type='NodeSocketFloat')
    g.interface.new_socket('Warp', in_out='OUTPUT', socket_type='NodeSocketFloat')
    gi = g.nodes.new('NodeGroupInput')
    go = g.nodes.new('NodeGroupOutput')
    U, V = gi.outputs['U'], gi.outputs['V']
    cu = math_node(g, 'FLOOR', U)
    cv = math_node(g, 'FLOOR', V)
    fu = math_node(g, 'FRACT', U)
    fv = math_node(g, 'FRACT', V)
    m = math_node(g, 'FLOORED_MODULO', math_node(g, 'ADD', cu, cv), 4.0)
    warp = math_node(g, 'LESS_THAN', m, 2.0)
    inv = math_node(g, 'SUBTRACT', 1.0, warp)
    across = math_node(g, 'ADD', math_node(g, 'MULTIPLY', fv, warp), math_node(g, 'MULTIPLY', fu, inv))
    bulge = math_node(g, 'SINE', math_node(g, 'MULTIPLY', across, math.pi))
    g.links.new(bulge, go.inputs['Height'])
    g.links.new(warp, go.inputs['Warp'])
    return g


# ----------------------------------------------------------------------------------------------------------
# materials, matched by name
# ----------------------------------------------------------------------------------------------------------
def mat_paint(mat):
    nt, out = fresh(mat)
    b = principled(nt, out, **{'Metallic': 0.85, 'Roughness': 0.3, 'Coat Weight': 1.0, 'Coat Roughness': 0.025, 'Coat IOR': 1.5})
    tc = nt.nodes.new('ShaderNodeTexCoord')
    vor = nt.nodes.new('ShaderNodeTexVoronoi')
    vor.voronoi_dimensions = '3D'
    vor.inputs['Scale'].default_value = 2600.0
    nt.links.new(tc.outputs['Object'], vor.inputs['Vector'])
    # flake orientation: jitter the base-layer normal a little; the clear coat keeps the smooth normal
    geo = nt.nodes.new('ShaderNodeNewGeometry')
    sub = nt.nodes.new('ShaderNodeVectorMath')
    sub.operation = 'SUBTRACT'
    nt.links.new(vor.outputs['Color'], sub.inputs[0])
    sub.inputs[1].default_value = (0.5, 0.5, 0.5)
    sc = nt.nodes.new('ShaderNodeVectorMath')
    sc.operation = 'SCALE'
    nt.links.new(sub.outputs[0], sc.inputs[0])
    sc.inputs['Scale'].default_value = 0.22
    add = nt.nodes.new('ShaderNodeVectorMath')
    add.operation = 'ADD'
    nt.links.new(geo.outputs['Normal'], add.inputs[0])
    nt.links.new(sc.outputs[0], add.inputs[1])
    nrm = nt.nodes.new('ShaderNodeVectorMath')
    nrm.operation = 'NORMALIZE'
    nt.links.new(add.outputs[0], nrm.inputs[0])
    nt.links.new(nrm.outputs[0], b.inputs['Normal'])
    # deep racing green, flakes a touch lighter
    ramp = nt.nodes.new('ShaderNodeMix')
    ramp.data_type = 'RGBA'
    ramp.inputs['A'].default_value = (0.0022, 0.0235, 0.0130, 1.0)
    ramp.inputs['B'].default_value = (0.0048, 0.0410, 0.0230, 1.0)
    sep = nt.nodes.new('ShaderNodeSeparateColor')
    nt.links.new(vor.outputs['Color'], sep.inputs[0])
    nt.links.new(sep.outputs[0], ramp.inputs['Factor'])
    nt.links.new(ramp.outputs['Result'], b.inputs['Base Color'])


def mat_carbon(mat, tow=0.005):
    nt, out = fresh(mat)
    b = principled(nt, out, **{'Metallic': 0.0, 'Coat Weight': 1.0, 'Coat Roughness': 0.05, 'Coat IOR': 1.5})
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sepp = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(tc.outputs['Object'], sepp.inputs[0])
    geo = nt.nodes.new('ShaderNodeNewGeometry')
    sepn = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(geo.outputs['Normal'], sepn.inputs[0])
    ax, ay, az = (math_node(nt, 'ABSOLUTE', sepn.outputs[i]) for i in range(3))
    wx = math_node(nt, 'MULTIPLY', math_node(nt, 'GREATER_THAN', ax, ay), math_node(nt, 'GREATER_THAN', ax, az))
    wy = math_node(nt, 'MULTIPLY', math_node(nt, 'SUBTRACT', 1.0, wx), math_node(nt, 'GREATER_THAN', ay, az))
    wz = math_node(nt, 'SUBTRACT', math_node(nt, 'SUBTRACT', 1.0, wx), wy)
    grp = twill_group()
    k = 1.0 / tow
    px, py, pz = (math_node(nt, 'MULTIPLY', sepp.outputs[i], k) for i in range(3))
    heights, warps = [], []
    for (u, v, w) in ((py, pz, wx), (px, pz, wy), (px, py, wz)):
        gn = nt.nodes.new('ShaderNodeGroup')
        gn.node_tree = grp
        nt.links.new(u, gn.inputs['U'])
        nt.links.new(v, gn.inputs['V'])
        heights.append(math_node(nt, 'MULTIPLY', gn.outputs['Height'], w))
        warps.append(math_node(nt, 'MULTIPLY', gn.outputs['Warp'], w))
    height = math_node(nt, 'ADD', math_node(nt, 'ADD', heights[0], heights[1]), heights[2])
    warp = math_node(nt, 'ADD', math_node(nt, 'ADD', warps[0], warps[1]), warps[2])
    shade = math_node(nt, 'MULTIPLY', height, math_node(nt, 'ADD', math_node(nt, 'MULTIPLY', warp, 0.55), 0.45))
    col = nt.nodes.new('ShaderNodeMix')
    col.data_type = 'RGBA'
    col.inputs['A'].default_value = (0.004, 0.004, 0.005, 1.0)
    col.inputs['B'].default_value = (0.034, 0.035, 0.038, 1.0)
    nt.links.new(shade, col.inputs['Factor'])
    nt.links.new(col.outputs['Result'], b.inputs['Base Color'])
    rough = math_node(nt, 'SUBTRACT', 0.44, math_node(nt, 'MULTIPLY', warp, 0.16))
    nt.links.new(rough, b.inputs['Roughness'])
    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.5
    bump.inputs['Distance'].default_value = 0.00035
    nt.links.new(height, bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], b.inputs['Normal'])


def mat_thin_glass(mat, tint, roughness=0.0):
    """Single-surface glass: tinted straight-through transmission plus a Fresnel reflection (no refraction)."""
    nt, out = fresh(mat)
    tr = nt.nodes.new('ShaderNodeBsdfTransparent')
    tr.inputs['Color'].default_value = (*tint, 1.0)
    gl = nt.nodes.new('ShaderNodeBsdfGlossy')
    gl.inputs['Color'].default_value = (1.0, 1.0, 1.0, 1.0)
    gl.inputs['Roughness'].default_value = roughness
    fr = nt.nodes.new('ShaderNodeFresnel')
    fr.inputs['IOR'].default_value = 1.52
    # two glass faces reflect: roughly double the single-interface Fresnel term
    fac = math_node(nt, 'MINIMUM', math_node(nt, 'MULTIPLY', fr.outputs[0], 1.8), 1.0)
    mix = nt.nodes.new('ShaderNodeMixShader')
    nt.links.new(fac, mix.inputs['Fac'])
    nt.links.new(tr.outputs[0], mix.inputs[1])
    nt.links.new(gl.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs['Surface'])


def mat_simple(mat, base, metallic=0.0, roughness=0.5, coat=0.0, coat_rough=0.03, emission=None, strength=0.0, aniso=0.0):
    nt, out = fresh(mat)
    b = principled(nt, out, **{'Base Color': (*base, 1.0), 'Metallic': metallic, 'Roughness': roughness,
                               'Coat Weight': coat, 'Coat Roughness': coat_rough})
    if emission is not None:
        b.inputs['Emission Color'].default_value = (*emission, 1.0)
        b.inputs['Emission Strength'].default_value = strength
    if aniso:
        b.inputs['Anisotropic'].default_value = aniso
    return b


def mat_tyre(mat):
    nt, out = fresh(mat)
    b = principled(nt, out, **{'Base Color': (0.018, 0.018, 0.019, 1.0), 'Roughness': 0.88, 'Specular IOR Level': 0.22})
    tc = nt.nodes.new('ShaderNodeTexCoord')
    noise = nt.nodes.new('ShaderNodeTexNoise')
    noise.inputs['Scale'].default_value = 700.0
    noise.inputs['Detail'].default_value = 2.0
    nt.links.new(tc.outputs['Object'], noise.inputs['Vector'])
    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.12
    bump.inputs['Distance'].default_value = 0.0002
    nt.links.new(noise.outputs['Fac'], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], b.inputs['Normal'])


def mat_grille(mat):
    nt, out = fresh(mat)
    principled(nt, out, **{'Base Color': (0.004, 0.004, 0.0045, 1.0), 'Roughness': 0.72, 'Specular IOR Level': 0.2})


BUILDERS = {
    'paint': mat_paint,
    'carbon': mat_carbon,
    'glass': lambda m: mat_thin_glass(m, (0.17, 0.21, 0.19)),
    'lens': lambda m: mat_thin_glass(m, (0.9, 0.92, 0.93)),
    'tyre': mat_tyre,
    'wheel_gold': lambda m: mat_simple(m, (0.34, 0.225, 0.10), 1.0, 0.37, coat=0.25, coat_rough=0.12),
    'accent_bronze': lambda m: mat_simple(m, (0.34, 0.225, 0.10), 1.0, 0.38),
    'brake_disc': lambda m: mat_simple(m, (0.17, 0.17, 0.18), 1.0, 0.5, aniso=0.5),
    'caliper': lambda m: mat_simple(m, (0.012, 0.012, 0.013), 0.2, 0.32, coat=0.7, coat_rough=0.06),
    'trim_black': lambda m: mat_simple(m, (0.004, 0.004, 0.0045), 0.0, 0.28, coat=1.0, coat_rough=0.04),
    'matte_black': lambda m: mat_simple(m, (0.003, 0.003, 0.003), 0.0, 0.8),
    'grille': lambda m: mat_grille(m),
    'interior': lambda m: mat_simple(m, (0.012, 0.012, 0.013), 0.0, 0.85),
    'leather': lambda m: mat_simple(m, (0.095, 0.047, 0.027), 0.0, 0.6),
    'dark_chrome': lambda m: mat_simple(m, (0.3, 0.3, 0.31), 1.0, 0.14),
    'metal_satin': lambda m: mat_simple(m, (0.4, 0.4, 0.41), 1.0, 0.36),
    'exhaust': lambda m: mat_simple(m, (0.33, 0.3, 0.27), 1.0, 0.28),
    'mirror': lambda m: mat_simple(m, (0.92, 0.92, 0.92), 1.0, 0.02),
    'light_front': lambda m: mat_simple(m, (0.02, 0.02, 0.022), 0.0, 0.2, emission=(0.86, 0.93, 1.0), strength=30.0),
    'light_rear': lambda m: mat_simple(m, (0.03, 0.002, 0.002), 0.0, 0.25, emission=(1.0, 0.012, 0.006), strength=7.0),
}
seen = set()
for m in bpy.data.materials:
    key = m.name.split('.')[0]
    if key in BUILDERS:
        BUILDERS[key](m)
        seen.add(key)
    else:
        print('[render] material kept as imported:', m.name)
print('[render] materials rebuilt:', sorted(seen))

# ----------------------------------------------------------------------------------------------------------
# ground (CC0 asphalt from the project), world (CC0 forest HDRI from the project)
# ----------------------------------------------------------------------------------------------------------
bpy.ops.mesh.primitive_plane_add(size=700.0, location=(0, 0, 0))
ground = bpy.context.object
ground.name = 'ground'
gm = bpy.data.materials.new('ground_asphalt')
nt, out = fresh(gm)
gb = principled(nt, out, **{'Roughness': 0.75})
tc = nt.nodes.new('ShaderNodeTexCoord')
mp = nt.nodes.new('ShaderNodeMapping')
mp.inputs['Scale'].default_value = (1 / 2.6, 1 / 2.6, 1.0)
mp.inputs['Rotation'].default_value = (0, 0, math.radians(17))
nt.links.new(tc.outputs['Object'], mp.inputs['Vector'])
if os.path.exists(ASPHALT_DIFF) and os.path.exists(ASPHALT_NR):
    td = nt.nodes.new('ShaderNodeTexImage')
    td.image = bpy.data.images.load(ASPHALT_DIFF)
    nt.links.new(mp.outputs[0], td.inputs['Vector'])
    # large-scale variation so the tiling does not read
    big = nt.nodes.new('ShaderNodeTexNoise')
    big.inputs['Scale'].default_value = 0.35
    big.inputs['Detail'].default_value = 3.0
    nt.links.new(tc.outputs['Object'], big.inputs['Vector'])
    var = math_node(nt, 'ADD', math_node(nt, 'MULTIPLY', big.outputs['Fac'], 0.5), 0.6)
    mul = nt.nodes.new('ShaderNodeMix')
    mul.data_type = 'RGBA'
    mul.blend_type = 'MULTIPLY'
    mul.inputs['Factor'].default_value = 1.0
    nt.links.new(td.outputs['Color'], mul.inputs['A'])
    gray = nt.nodes.new('ShaderNodeCombineColor')
    for i in range(3):
        nt.links.new(var, gray.inputs[i])
    nt.links.new(gray.outputs[0], mul.inputs['B'])
    nt.links.new(mul.outputs['Result'], gb.inputs['Base Color'])
    tn = nt.nodes.new('ShaderNodeTexImage')
    tn.image = bpy.data.images.load(ASPHALT_NR)
    tn.image.colorspace_settings.name = 'Non-Color'
    nt.links.new(mp.outputs[0], tn.inputs['Vector'])
    sp = nt.nodes.new('ShaderNodeSeparateColor')
    nt.links.new(tn.outputs['Color'], sp.inputs[0])
    cmb = nt.nodes.new('ShaderNodeCombineColor')
    nt.links.new(sp.outputs[0], cmb.inputs[0])
    nt.links.new(sp.outputs[1], cmb.inputs[1])
    cmb.inputs[2].default_value = 1.0
    nm = nt.nodes.new('ShaderNodeNormalMap')
    nm.inputs['Strength'].default_value = 1.6
    nt.links.new(cmb.outputs[0], nm.inputs['Color'])
    nt.links.new(nm.outputs[0], gb.inputs['Normal'])
    nt.links.new(sp.outputs[2], gb.inputs['Roughness'])
else:
    gb.inputs['Base Color'].default_value = (0.045, 0.045, 0.047, 1.0)
# far away the tarmac gives way to the panorama's own (soft) forest floor instead of a ruled horizon line
gpos = nt.nodes.new('ShaderNodeNewGeometry')
gsep = nt.nodes.new('ShaderNodeSeparateXYZ')
nt.links.new(gpos.outputs['Position'], gsep.inputs[0])
gdist = math_node(nt, 'SQRT', math_node(nt, 'ADD', math_node(nt, 'POWER', gsep.outputs[0], 2.0), math_node(nt, 'POWER', gsep.outputs[1], 2.0)))
gfade = nt.nodes.new('ShaderNodeMapRange')
gfade.interpolation_type = 'SMOOTHSTEP'
gfade.inputs['From Min'].default_value = 26.0
gfade.inputs['From Max'].default_value = 90.0
nt.links.new(gdist, gfade.inputs['Value'])
gtr = nt.nodes.new('ShaderNodeBsdfTransparent')
gmix = nt.nodes.new('ShaderNodeMixShader')
nt.links.new(gfade.outputs['Result'], gmix.inputs['Fac'])
nt.links.new(gb.outputs['BSDF'], gmix.inputs[1])
nt.links.new(gtr.outputs[0], gmix.inputs[2])
nt.links.new(gmix.outputs[0], out.inputs['Surface'])
ground.data.materials.append(gm)

world = bpy.data.worlds.new('world')
scene.world = world
world.use_nodes = True
wn = world.node_tree
wn.nodes.clear()
wout = wn.nodes.new('ShaderNodeOutputWorld')
wtc = wn.nodes.new('ShaderNodeTexCoord')
wmap = wn.nodes.new('ShaderNodeMapping')
wn.links.new(wtc.outputs['Generated'], wmap.inputs['Vector'])
env = wn.nodes.new('ShaderNodeTexEnvironment')
env.image = bpy.data.images.load(HDRI_2K)
wn.links.new(wmap.outputs[0], env.inputs['Vector'])
bg_light = wn.nodes.new('ShaderNodeBackground')
bg_light.inputs['Strength'].default_value = 1.0
wn.links.new(env.outputs[0], bg_light.inputs['Color'])
# what the camera sees behind the car: the same panorama from its 1k version, cubic-filtered (soft, like a
# long lens throws the background out of focus)
env_bg = wn.nodes.new('ShaderNodeTexEnvironment')
env_bg.image = bpy.data.images.load(HDRI_1K if os.path.exists(HDRI_1K) else HDRI_2K)
env_bg.interpolation = 'Cubic'
wn.links.new(wmap.outputs[0], env_bg.inputs['Vector'])
bg_cam = wn.nodes.new('ShaderNodeBackground')
bg_cam.inputs['Strength'].default_value = 0.85
wn.links.new(env_bg.outputs[0], bg_cam.inputs['Color'])
lp = wn.nodes.new('ShaderNodeLightPath')
wmix = wn.nodes.new('ShaderNodeMixShader')
wn.links.new(lp.outputs['Is Camera Ray'], wmix.inputs['Fac'])
wn.links.new(bg_light.outputs[0], wmix.inputs[1])
wn.links.new(bg_cam.outputs[0], wmix.inputs[2])
wn.links.new(wmix.outputs[0], wout.inputs['Surface'])

# ----------------------------------------------------------------------------------------------------------
# render settings
# ----------------------------------------------------------------------------------------------------------
scene.render.engine = 'CYCLES'
cy = scene.cycles
if not USE_CPU:
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = d.type == 'METAL'
        cy.device = 'GPU'
    except Exception as e:  # pragma: no cover
        print('[render] GPU not available, using CPU:', e)
cy.samples = SAMPLES
cy.use_adaptive_sampling = False
cy.use_denoising = True
cy.denoiser = 'OPENIMAGEDENOISE'
cy.denoising_input_passes = 'RGB_ALBEDO_NORMAL'
try:
    cy.denoising_prefilter = 'ACCURATE'
except Exception:
    pass
cy.max_bounces = 8
cy.diffuse_bounces = 3
cy.glossy_bounces = 5
cy.transmission_bounces = 6
cy.transparent_max_bounces = 12
cy.caustics_reflective = False
cy.caustics_refractive = False
cy.sample_clamp_indirect = 8.0
scene.render.resolution_x = 1600
scene.render.resolution_y = 900
scene.render.resolution_percentage = PERCENT
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.view_settings.view_transform = 'AgX'
try:
    scene.view_settings.look = 'AgX - Medium High Contrast'
except Exception:
    pass
scene.view_settings.exposure = EXPOSURE

cam_data = bpy.data.cameras.new('cam')
cam = bpy.data.objects.new('cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
cam_data.sensor_width = 36.0
cam_data.dof.use_dof = True

# Blender scene axes after import: car forward = +X, car right = -Y, up = +Z.
# The panorama's sun sits at azimuth -36 deg (front-right of the car, 8 deg above the horizon) when the world
# is not rotated; a mapping rotation r moves it to -36 - r. Each still is its own photograph and turns the car
# to the light: `sun` is the sun's azimuth in degrees (0 = straight ahead of the car, -90 = its right side).
SHOTS = {
    # name: (camera position, target, lens mm, f-stop, sun azimuth)
    'front34': ((8.45, -6.55, 1.2), (0.12, 0.04, 0.55), 80.0, 4.0, -20.0),
    'side': ((0.0, -11.2, 1.2), (0.02, 0.0, 0.58), 80.0, 4.0, -58.0),
    'rear34': ((-8.3, -6.8, 1.25), (-0.12, 0.04, 0.55), 80.0, 4.0, -163.0),
    'detail': ((3.9, -3.3, 0.8), (1.55, -0.95, 0.42), 85.0, 5.6, -28.0),
}
SUN_AZ_OVERRIDE = arg('--sun', None)
for name in VIEWS:
    pos, tgt, lens, fstop, sun_az = SHOTS[name]
    if SUN_AZ_OVERRIDE is not None:
        sun_az = float(SUN_AZ_OVERRIDE)
    wmap.inputs['Rotation'].default_value = (0, 0, math.radians(-36.0 - sun_az))
    cam.location = pos
    d = Vector(tgt) - Vector(pos)
    cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.dof.focus_distance = d.length
    cam_data.dof.aperture_fstop = fstop
    scene.render.filepath = PREFIX + name + '.png'
    bpy.ops.render.render(write_still=True)
    print('[render] wrote', scene.render.filepath, 'sun azimuth', sun_az)
print('[render] done')
