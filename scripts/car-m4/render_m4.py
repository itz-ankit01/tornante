"""
Step 5 (PROOF): offline Cycles renders of the exported car (the glb the game loads, not the working scene).

    tools/blender/Blender.app/Contents/MacOS/Blender -b --factory-startup --disable-autoexec -P scripts/car-m4/render_m4.py -- \
        [--glb public/assets/car/m4/strada-m4.glb] [--set neutral|evening] [--views front34,rear34,side,wheel,cockpit,chase] \
        [--out docs/car] [--prefix m4] [--samples 160] [--size 1920x1080] [--paint '#0b5f45'] [--cpu] [--skip-existing]

Light sets (2k HDRIs from Poly Haven; a missing one is fetched into work/car-m4/hdri/ with curl):
  neutral   kloofendal_overcast_puresky: an even overcast sky; lamps at their daytime level
  evening   the_sky_is_on_fire: a sunset sky; dipped beam and tail lights on
  day, studio: two more for looking at the paint (not part of the proof set)

The glb's own materials are used (colours, maps, emission); only what Cycles needs is added: real glass instead of
alpha blending, lamp levels for the light set, a weave on the carbon and the game's default paint colour.
"""
import math
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default


GLB = os.path.abspath(arg('--glb', os.path.join(ROOT, 'public/assets/car/m4/strada-m4.glb')))
SET = arg('--set', 'neutral')
OUT = os.path.abspath(arg('--out', os.path.join(ROOT, 'docs/car')))
PREFIX = arg('--prefix', 'm4')
SAMPLES = int(arg('--samples', '160'))
SIZE = tuple(int(v) for v in arg('--size', '1920x1080').split('x'))
VIEWS = arg('--views', 'front34,rear34,side,wheel,cockpit').split(',')
PAINT = arg('--paint', '#0b5f45')
HDRI = {'neutral': 'kloofendal_overcast_puresky_2k.hdr', 'evening': 'the_sky_is_on_fire_2k.hdr', 'day': 'kloofendal_48d_partly_cloudy_puresky_2k.hdr', 'studio': 'studio_small_09_2k.hdr'}[SET]
HDRI_DIR = os.path.join(ROOT, 'work/car-m4/hdri')
if not os.path.exists(os.path.join(HDRI_DIR, HDRI)):
    import subprocess
    os.makedirs(HDRI_DIR, exist_ok=True)
    subprocess.run(['curl', '-fsSL', '-A', 'asset-fetch/1.0', '-o', os.path.join(HDRI_DIR, HDRI), f'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/2k/{HDRI}'], check=True)


def srgb(c):
    c = c.lstrip('#')
    v = [int(c[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    return tuple(x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in v)


bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
bpy.ops.import_scene.gltf(filepath=GLB)
objs = {o.name: o for o in scene.objects}
for need in ('body', 'cockpit_camera', 'wheel_FL', 'wheel_FR', 'wheel_RL', 'wheel_RR'):
    if need not in objs:
        raise SystemExit(f'{GLB} has no node "{need}"')
eye = Vector(objs['cockpit_camera'].matrix_world.translation)
evening = SET == 'evening'


def library_name(name):
    n = re.sub(r'\.\d+$', '', name.strip().lower())
    for prefix in ('light_front_beam', 'light_front', 'light_rear', 'light_brake', 'light_indicator', 'light_reverse', 'lens_red', 'glass', 'screen', 'paint'):
        if n == prefix or n.startswith(prefix + '_'):
            return prefix
    return n


def principled(m):
    return next((n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None) if m.node_tree else None


def glass(m, tint, rough=0.0):
    """Thin glazing: what is behind shows through tinted and unbent, the surface mirrors by Fresnel."""
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    tr = nt.nodes.new('ShaderNodeBsdfTransparent')
    tr.inputs['Color'].default_value = (*tint, 1)
    gl = nt.nodes.new('ShaderNodeBsdfGlossy')
    gl.inputs['Roughness'].default_value = rough
    # Schlick's weight from the facing ratio, the same from both sides (a Fresnel node would mirror from inside)
    lw = nt.nodes.new('ShaderNodeLayerWeight')
    lw.inputs['Blend'].default_value = 0.5
    pw = nt.nodes.new('ShaderNodeMath')
    pw.operation = 'POWER'
    pw.inputs[1].default_value = 5.0
    fr = nt.nodes.new('ShaderNodeMath')
    fr.operation = 'MULTIPLY_ADD'
    fr.inputs[1].default_value = 0.95
    fr.inputs[2].default_value = 0.05
    nt.links.new(lw.outputs['Facing'], pw.inputs[0])
    nt.links.new(pw.outputs[0], fr.inputs[0])
    mix = nt.nodes.new('ShaderNodeMixShader')
    nt.links.new(fr.outputs[0], mix.inputs[0])
    nt.links.new(tr.outputs[0], mix.inputs[1])
    nt.links.new(gl.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs['Surface'])


def emit(m, colour, strength):
    b = principled(m)
    if b is None:
        return
    if not b.inputs['Emission Color'].is_linked:
        b.inputs['Emission Color'].default_value = (*colour, 1)
    b.inputs['Emission Strength'].default_value = strength


WHITE, RED, AMBER = (0.86, 0.93, 1.0), (1.0, 0.02, 0.0), (1.0, 0.36, 0.02)
LAMP_TEST = '--lamp-test' in ARGS
LAMP_TEST_COLOURS = {'light_front': (1, 1, 1), 'light_front_beam': (0, 1, 1), 'light_rear': (1, 0, 0), 'light_brake': (1, 0, 1),
                     'light_indicator': (1, 0.45, 0), 'light_reverse': (0, 1, 0)}
for m in bpy.data.materials:
    if not m.node_tree:
        continue
    lib = library_name(m.name)
    b = principled(m)
    if lib == 'paint' and b is not None:
        b.inputs['Base Color'].default_value = (*srgb(PAINT), 1)
        b.inputs['Metallic'].default_value = 0.7
        b.inputs['Roughness'].default_value = 0.30
        b.inputs['Coat Weight'].default_value = 1.0
        b.inputs['Coat Roughness'].default_value = 0.025
        # fine metallic flakes: a sub-millimetre cell noise tilts the base coat's normal a little
        nt = m.node_tree
        tc = nt.nodes.new('ShaderNodeTexCoord')
        vor = nt.nodes.new('ShaderNodeTexVoronoi')
        vor.inputs['Scale'].default_value = 1400.0
        bump = nt.nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = 0.06
        bump.inputs['Distance'].default_value = 0.0002
        nt.links.new(tc.outputs['Object'], vor.inputs['Vector'])
        nt.links.new(vor.outputs['Color'], bump.inputs['Height'])
        nt.links.new(bump.outputs['Normal'], b.inputs['Normal'])
    elif lib == 'glass':
        glass(m, (0.62, 0.66, 0.64))
    elif lib == 'lens':
        glass(m, (0.96, 0.96, 0.96))
    elif lib == 'lens_red':
        glass(m, (0.85, 0.06, 0.05), 0.02)
    elif lib == 'carbon' and b is not None:
        nt = m.node_tree
        tc = nt.nodes.new('ShaderNodeTexCoord')
        mp = nt.nodes.new('ShaderNodeMapping')
        mp.inputs['Rotation'].default_value = (0.0, 0.0, math.radians(45))
        mp.inputs['Scale'].default_value = (230.0, 230.0, 230.0)
        chk = nt.nodes.new('ShaderNodeTexChecker')
        chk.inputs['Color1'].default_value = (0.008, 0.008, 0.009, 1)
        chk.inputs['Color2'].default_value = (0.022, 0.022, 0.024, 1)
        chk.inputs['Scale'].default_value = 1.0
        nt.links.new(tc.outputs['Object'], mp.inputs['Vector'])
        nt.links.new(mp.outputs['Vector'], chk.inputs['Vector'])
        nt.links.new(chk.outputs['Color'], b.inputs['Base Color'])
        b.inputs['Roughness'].default_value = 0.32
        b.inputs['Coat Weight'].default_value = 1.0
        b.inputs['Coat Roughness'].default_value = 0.04
    elif LAMP_TEST and lib in LAMP_TEST_COLOURS:
        # every lamp function in a colour of its own, to check which part is which
        b.inputs['Emission Color'].default_value = (*LAMP_TEST_COLOURS[lib], 1)
        for link in list(b.inputs['Emission Color'].links):
            m.node_tree.links.remove(link)
        b.inputs['Emission Strength'].default_value = 6.0
    elif lib == 'light_front':
        emit(m, WHITE, 10.0 if evening else 2.0)
    elif lib == 'light_front_beam':
        emit(m, WHITE, 28.0 if evening else 0.0)
    elif lib == 'light_rear':
        emit(m, RED, 12.0 if evening else 5.0)
    elif lib in ('light_brake', 'light_indicator', 'light_reverse'):
        emit(m, RED, 0.0)
    elif lib == 'screen':
        if b is not None and b.inputs['Emission Color'].is_linked:     # a screen without artwork is the live one: dark here
            b.inputs['Emission Strength'].default_value = 2.2 if evening else 1.4
    elif lib == 'tyre' and b is not None:
        b.inputs['Base Color'].default_value = (0.012, 0.012, 0.013, 1)
        b.inputs['Roughness'].default_value = 0.78

# --- ground and world ---------------------------------------------------------------------------------------------
bpy.ops.mesh.primitive_plane_add(size=600, location=(0, 0, -0.0005))
ground = bpy.context.active_object
gm = bpy.data.materials.new('proof_ground')
gm.use_nodes = True
gb = gm.node_tree.nodes.get('Principled BSDF')
gb.inputs['Base Color'].default_value = (0.045, 0.045, 0.048, 1) if evening else (0.17, 0.17, 0.175, 1)
gb.inputs['Roughness'].default_value = 0.22 if evening else 0.42      # the evening set stands on a wet road
ground.data.materials.append(gm)

world = bpy.data.worlds.new('proof_world')
scene.world = world
world.use_nodes = True
nt = world.node_tree
nt.nodes.clear()
tc = nt.nodes.new('ShaderNodeTexCoord')
mp = nt.nodes.new('ShaderNodeMapping')
mp.inputs['Rotation'].default_value = (0, 0, math.radians(float(arg('--rot', '200' if evening else '70'))))
env = nt.nodes.new('ShaderNodeTexEnvironment')
env.image = bpy.data.images.load(os.path.join(HDRI_DIR, HDRI))
bg = nt.nodes.new('ShaderNodeBackground')
bg.inputs['Strength'].default_value = float(arg('--strength', '1.2' if evening else '1.0'))
wo = nt.nodes.new('ShaderNodeOutputWorld')
nt.links.new(tc.outputs['Generated'], mp.inputs['Vector'])
nt.links.new(mp.outputs['Vector'], env.inputs['Vector'])
nt.links.new(env.outputs['Color'], bg.inputs['Color'])
nt.links.new(bg.outputs['Background'], wo.inputs['Surface'])

cam_data = bpy.data.cameras.new('proof_cam')
cam = bpy.data.objects.new('proof_cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
cam_data.sensor_width = 36


def look(eye_, target, lens, clip=0.05):
    eye_, target = Vector(eye_), Vector(target)
    cam.location = eye_
    cam.rotation_euler = (target - eye_).normalized().to_track_quat('-Z', 'Y').to_euler()
    cam_data.lens = lens
    cam_data.clip_start = clip
    cam_data.clip_end = 3000


scene.render.engine = 'CYCLES'
try:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'METAL'
    prefs.get_devices()
    for d in prefs.devices:
        d.use = True
    scene.cycles.device = 'CPU' if '--cpu' in ARGS else 'GPU'
except Exception as e:  # pragma: no cover
    print('GPU not available:', e)
scene.cycles.samples = SAMPLES
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = 0.012
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 10
scene.cycles.transparent_max_bounces = 32
scene.cycles.glossy_bounces = 6
scene.render.resolution_x, scene.render.resolution_y = SIZE
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'

# camera positions in the car frame: +X forward, +Y left, +Z up, metres from the ground under mid-wheelbase
SHOTS = {
    'front34': dict(eye=(5.45, 3.25, 1.25), target=(0.30, 0.0, 0.62), lens=50),
    'rear34': dict(eye=(-5.65, -3.25, 1.38), target=(-0.30, 0.0, 0.62), lens=50),
    'side': dict(eye=(0.0, 13.5, 0.95), target=(0.0, 0.0, 0.66), lens=85),
    'wheel': dict(eye=(3.30, 2.40, 0.74), target=(1.30, 0.62, 0.45), lens=60),
    'rearwheel': dict(eye=(-3.40, 2.30, 0.74), target=(-1.35, 0.62, 0.48), lens=60),
    'chase': dict(eye=(-6.6, 0.0, 2.05), target=(0.4, 0.0, 0.85), lens=30),
    'front': dict(eye=(7.2, 0.0, 1.0), target=(0.0, 0.0, 0.66), lens=60),
    'rear': dict(eye=(-7.4, 0.0, 1.05), target=(0.0, 0.0, 0.70), lens=60),
    'nose': dict(eye=(3.6, 0.9, 0.95), target=(2.1, 0.1, 0.60), lens=55),
    'tail': dict(eye=(-3.9, -1.0, 1.05), target=(-2.2, -0.1, 0.72), lens=55),
    # the driver's view: the game's cockpit camera (70 degrees vertical field of view), looking straight ahead
    'cockpit': dict(eye=tuple(eye), target=tuple(eye + Vector((1.0, 0.0, -0.06))), lens=14.46, clip=0.03, exposure=1.6 if not evening else 2.4),
    'cabin': dict(eye=tuple(eye + Vector((-0.12, -0.30, 0.02))), target=tuple(eye + Vector((0.9, 0.12, -0.30))), lens=16, clip=0.03, exposure=1.8 if not evening else 2.6),
}
os.makedirs(OUT, exist_ok=True)
for name in VIEWS:
    shot = SHOTS[name]
    look(shot['eye'], shot['target'], shot['lens'], shot.get('clip', 0.05))
    scene.view_settings.exposure = shot.get('exposure', float(arg('--exposure', '0.3' if evening else '0.0')))
    path = os.path.join(OUT, f'{PREFIX}-{SET}-{name}.png')
    scene.render.filepath = path
    if '--skip-existing' in ARGS and os.path.exists(path) and os.path.getsize(path) > 0:
        print('KEPT', path, flush=True)
        continue
    # the GPU is shared with other jobs: when it has no memory to spare, wait and try again; the processor is
    # the last resort for this one picture only (it is many times slower)
    import time
    started = time.time()
    device = 'CPU' if '--cpu' in ARGS else 'GPU'
    for attempt in range(4):
        scene.cycles.device = device if attempt < 3 else 'CPU'
        try:
            bpy.ops.render.render(write_still=True)
            break
        except RuntimeError as e:
            print(f'render on the {scene.cycles.device} failed (attempt {attempt + 1}):', str(e)[:160], flush=True)
            if attempt == 3:
                raise
            time.sleep(20)
    print('RENDERED', path, 'on the', scene.cycles.device, 'in', round(time.time() - started), 's', flush=True)
