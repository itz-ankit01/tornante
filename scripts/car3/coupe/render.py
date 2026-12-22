"""Cycles stills: HDRI world, colour-matched asphalt ground, long-lens cameras with depth of field."""
from __future__ import annotations

import json
import math
import os

import bpy
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
HDRI = os.path.join(os.path.dirname(HERE), "hdri", "derelict_airfield_01_4k.hdr")
HDRI_INFO = os.path.join(os.path.dirname(HERE), "hdri", "derelict_airfield_01.json")
ASPHALT_DIFF = os.path.join(ROOT, "public", "assets", "textures", "clean_asphalt", "clean_asphalt_diff_2k.webp")
ASPHALT_NR = os.path.join(ROOT, "public", "assets", "textures", "clean_asphalt", "clean_asphalt_nr_2k.jpg")

# camera, target, lens (mm), f-stop, direction TO the sun as an azimuth from +X toward +Y (degrees)
VIEWS = {
    "front34": dict(cam=(8.75, 6.75, 1.20), tgt=(0.20, 0.00, 0.60), lens=80, fstop=5.6, sun=68.0, focus=(1.6, 0.7, 0.6)),
    "side":    dict(cam=(-0.10, 13.60, 1.05), tgt=(-0.10, 0.00, 0.64), lens=85, fstop=5.6, sun=48.0, focus=(0.0, 0.9, 0.6)),
    "rear34":  dict(cam=(-9.05, 6.55, 1.25), tgt=(-0.25, 0.00, 0.62), lens=80, fstop=5.6, sun=122.0, focus=(-1.7, 0.7, 0.6)),
    "detail":  dict(cam=(4.10, 3.05, 0.80), tgt=(1.74, 0.76, 0.50), lens=70, fstop=6.3, sun=72.0, focus=(1.9, 0.85, 0.55)),
    "top":     dict(cam=(0.0, 0.0, 14.0), tgt=(0.0, 0.0, 0.0), lens=85, fstop=8.0, sun=60.0, focus=(0.0, 0.0, 1.0), up="x"),
    "front":   dict(cam=(13.0, 0.0, 1.05), tgt=(0.0, 0.0, 0.66), lens=85, fstop=5.6, sun=55.0, focus=(2.2, 0.0, 0.6)),
    "rear":    dict(cam=(-13.2, 0.0, 1.10), tgt=(0.0, 0.0, 0.68), lens=85, fstop=5.6, sun=125.0, focus=(-2.4, 0.0, 0.7)),
    "fpv":     dict(cam=None, tgt=None, lens=22, fstop=8.0, sun=40.0, focus=(6.0, 0.0, 1.0)),
}


def analyse_hdri(path: str = HDRI, info_path: str = HDRI_INFO) -> dict:
    """Sun direction, upper-hemisphere irradiance and mean ground radiance of the HDRI (cached)."""
    if os.path.exists(info_path) and os.path.getmtime(info_path) >= os.path.getmtime(path):
        with open(info_path) as fh:
            return json.load(fh)
    img = bpy.data.images.load(path, check_existing=False)
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)[:, :, :3].astype(np.float64)      # row 0 = bottom (v = 0)
    lum = px @ np.array([0.2126, 0.7152, 0.0722])
    v = (np.arange(h) + 0.5) / h
    u = (np.arange(w) + 0.5) / w
    el = (v - 0.5) * math.pi
    az = (u - 0.5) * 2.0 * math.pi
    # sun: luminance-weighted centroid of the brightest pixels
    thr = np.quantile(lum, 0.99995)
    ys, xs = np.nonzero(lum >= thr)
    wts = lum[ys, xs]
    sun_el = float(np.sum(el[ys] * wts) / np.sum(wts))
    sx = np.sum(np.cos(az[xs]) * wts)
    sy = np.sum(np.sin(az[xs]) * wts)
    sun_az_img = float(math.atan2(sy, sx))
    # calibrated with a pole-shadow render: image azimuth a (0 at the centre column, + to the right)
    # is the world direction (cos a, -sin a) when the Mapping rotation is zero
    sun_az_native = -math.degrees(sun_az_img)
    dom = math.pi / h * (2.0 * math.pi / w) * np.cos(el)       # solid angle per pixel row
    up = el > 0
    E = np.sum(px[up] * (dom[up] * np.sin(el[up]))[:, None, None], axis=(0, 1))
    band = (el < math.radians(-8)) & (el > math.radians(-32))
    Lg = np.mean(px[band], axis=(0, 1))
    # sun disc energy (for the real-time directional light): pixels within 3 degrees of the sun
    cosang = (np.sin(el)[:, None] * math.sin(sun_el) + np.cos(el)[:, None] * math.cos(sun_el) * np.cos(az[None, :] - sun_az_img))
    near = cosang > math.cos(math.radians(4.0))
    E_sun = np.sum(px * (dom[:, None, None]) * near[:, :, None], axis=(0, 1)) * math.sin(sun_el)
    info = dict(
        sun_az_native_deg=sun_az_native,
        sun_el_deg=math.degrees(sun_el),
        irradiance_up=[float(x) for x in E],
        irradiance_sun=[float(x) for x in E_sun],
        ground_radiance=[float(x) for x in Lg],
        ground_albedo=[float(x) for x in np.clip(math.pi * Lg / np.maximum(E, 1e-6), 0.0, 0.9)],
        size=[int(w), int(h)],
    )
    bpy.data.images.remove(img)
    with open(info_path, "w") as fh:
        json.dump(info, fh, indent=1)
    return info


def setup_cycles(samples: int = 256, res=(1600, 900), denoise: bool = True, gpu: bool = True) -> None:
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    cy = sc.cycles
    if gpu:
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            prefs.compute_device_type = "METAL"
            prefs.get_devices()
            for d in prefs.devices:
                d.use = d.type == "METAL"
            cy.device = "GPU"
        except Exception as exc:  # pragma: no cover
            print("GPU setup failed, using CPU:", exc)
            cy.device = "CPU"
    cy.samples = samples
    # finals (>= 256) take every sample on every pixel; drafts may stop early where converged
    cy.use_adaptive_sampling = samples < 256
    cy.adaptive_threshold = 0.012
    cy.adaptive_min_samples = min(64, samples)
    cy.max_bounces = 10
    cy.diffuse_bounces = 4
    cy.glossy_bounces = 6
    cy.transmission_bounces = 10
    cy.transparent_max_bounces = 10
    cy.caustics_reflective = False
    cy.caustics_refractive = False
    cy.sample_clamp_indirect = 8.0
    cy.use_denoising = denoise
    if denoise:
        cy.denoiser = "OPENIMAGEDENOISE"
        cy.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        try:
            cy.denoising_prefilter = "ACCURATE"
        except Exception:
            pass
    sc.render.resolution_x, sc.render.resolution_y = res
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGB"
    sc.render.image_settings.compression = 60
    sc.render.film_transparent = False
    sc.render.use_persistent_data = True
    vs = sc.view_settings
    vs.view_transform = "AgX"
    try:
        vs.look = "AgX - Medium High Contrast"
    except Exception:
        try:
            vs.look = "Medium High Contrast"
        except Exception:
            pass
    vs.exposure = 0.0
    vs.gamma = 1.0


def setup_world(strength: float = 1.0) -> bpy.types.Node:
    sc = bpy.context.scene
    world = bpy.data.worlds.get("coupe_world") or bpy.data.worlds.new("coupe_world")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    mp.name = "env_map"
    env = nt.nodes.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(HDRI, check_existing=True)
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.name = "env_bg"
    bg.inputs["Strength"].default_value = strength
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(tc.outputs["Generated"], mp.inputs["Vector"])
    nt.links.new(mp.outputs["Vector"], env.inputs["Vector"])
    nt.links.new(env.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    return mp


GROUND_ALBEDO = (0.036, 0.034, 0.031)
SUN_STRENGTH = 5.0          # extra key light on the HDRI's (hazy) sun, W/m2
SUN_COLOR = (1.0, 0.86, 0.70)
SUN_ANGLE_DEG = 2.5


def aim_sun(sun_az_deg: float, sun_el_deg: float | None = None) -> None:
    """Rotate the HDRI so its sun sits at the given world azimuth (direction TO the sun) and put
    a soft sun lamp on the same bearing to firm up the key light and the contact shadow."""
    info = analyse_hdri()
    mp = bpy.context.scene.world.node_tree.nodes.get("env_map")
    if mp is not None:
        mp.inputs["Rotation"].default_value[2] = math.radians(info["sun_az_native_deg"] - sun_az_deg)
    el = math.radians(info["sun_el_deg"] + 4.0 if sun_el_deg is None else sun_el_deg)
    az = math.radians(sun_az_deg)
    sun = bpy.data.objects.get("key_sun")
    if sun is None:
        ld = bpy.data.lights.new("key_sun", "SUN")
        sun = bpy.data.objects.new("key_sun", ld)
        bpy.context.scene.collection.objects.link(sun)
    sun.data.energy = SUN_STRENGTH
    sun.data.color = SUN_COLOR
    sun.data.angle = math.radians(SUN_ANGLE_DEG)
    d = Vector((math.cos(az) * math.cos(el), math.sin(az) * math.cos(el), math.sin(el)))
    sun.location = d * 30.0
    sun.rotation_euler = (-d).to_track_quat("-Z", "Y").to_euler()


def make_ground(radius: float = 170.0) -> bpy.types.Object:
    info = analyse_hdri()
    me = bpy.data.meshes.new("ground")
    segs = 96
    rings = [0.0, 6.0, 14.0, 30.0, 60.0, 110.0, radius]
    verts = [(0.0, 0.0, 0.0)]
    faces = []
    for r in rings[1:]:
        for k in range(segs):
            a = 2 * math.pi * k / segs
            verts.append((r * math.cos(a), r * math.sin(a), 0.0))
    for k in range(segs):
        faces.append((0, 1 + k, 1 + (k + 1) % segs))
    for ri in range(len(rings) - 2):
        a0 = 1 + ri * segs
        b0 = a0 + segs
        for k in range(segs):
            k2 = (k + 1) % segs
            faces.append((a0 + k, b0 + k, b0 + k2, a0 + k2))
    me.from_pydata(verts, [], faces)
    me.update()
    ob = bpy.data.objects.new("ground", me)
    bpy.context.scene.collection.objects.link(ob)

    mat = bpy.data.materials.new("ground_asphalt")
    mat.use_nodes = True
    nt = mat.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = (1 / 2.6, 1 / 2.6, 1.0)
    mp.inputs["Rotation"].default_value[2] = math.radians(17.0)
    nt.links.new(tc.outputs["Object"], mp.inputs["Vector"])
    diff = nt.nodes.new("ShaderNodeTexImage")
    diff.image = bpy.data.images.load(ASPHALT_DIFF, check_existing=True)
    nr = nt.nodes.new("ShaderNodeTexImage")
    nr.image = bpy.data.images.load(ASPHALT_NR, check_existing=True)
    nr.image.colorspace_settings.name = "Non-Color"
    nt.links.new(mp.outputs["Vector"], diff.inputs["Vector"])
    nt.links.new(mp.outputs["Vector"], nr.inputs["Vector"])
    # tint the tile so the plane's albedo matches what the HDRI's own asphalt must have had
    w, h = diff.image.size
    px = np.empty(w * h * 4, dtype=np.float32)
    diff.image.pixels.foreach_get(px)
    enc = px.reshape(-1, 4)[:, :3].astype(np.float64)          # sRGB-encoded bytes / 255
    lin = np.where(enc <= 0.04045, enc / 12.92, ((enc + 0.055) / 1.055) ** 2.4)
    mean = lin.mean(0)
    # dark, freshly laid asphalt, a touch warm (the HDRI's own aged tarmac is lighter: it takes over
    # beyond the fade-out distance)
    target = np.array(GROUND_ALBEDO)
    tint = np.clip(target / np.maximum(mean, 1e-4), 0.05, 4.0)
    print("ground: texture mean (linear) %s -> tint %s" % (np.round(mean, 4), np.round(tint, 3)))
    mul = nt.nodes.new("ShaderNodeMix")
    mul.data_type = "RGBA"
    mul.blend_type = "MULTIPLY"
    mul.inputs[0].default_value = 1.0
    nt.links.new(diff.outputs["Color"], mul.inputs[6])
    mul.inputs[7].default_value = (float(tint[0]), float(tint[1]), float(tint[2]), 1.0)
    # large-scale tonal variation hides the tiling
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 0.11
    noise.inputs["Detail"].default_value = 5.0
    nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    var = nt.nodes.new("ShaderNodeMapRange")
    var.inputs["From Min"].default_value = 0.3
    var.inputs["From Max"].default_value = 0.7
    var.inputs["To Min"].default_value = 0.82
    var.inputs["To Max"].default_value = 1.12
    nt.links.new(noise.outputs["Fac"], var.inputs["Value"])
    mul2 = nt.nodes.new("ShaderNodeMix")
    mul2.data_type = "RGBA"
    mul2.blend_type = "MULTIPLY"
    mul2.inputs[0].default_value = 1.0
    nt.links.new(mul.outputs[2], mul2.inputs[6])
    nt.links.new(var.outputs["Result"], mul2.inputs[7])
    # metre-scale patchiness: wear, old repairs, dust
    patch = nt.nodes.new("ShaderNodeTexNoise")
    patch.inputs["Scale"].default_value = 1.7
    patch.inputs["Detail"].default_value = 7.0
    patch.inputs["Roughness"].default_value = 0.62
    nt.links.new(tc.outputs["Object"], patch.inputs["Vector"])
    pvar = nt.nodes.new("ShaderNodeMapRange")
    pvar.inputs["From Min"].default_value = 0.32
    pvar.inputs["From Max"].default_value = 0.68
    pvar.inputs["To Min"].default_value = 0.84
    pvar.inputs["To Max"].default_value = 1.16
    nt.links.new(patch.outputs["Fac"], pvar.inputs["Value"])
    mul3 = nt.nodes.new("ShaderNodeMix")
    mul3.data_type = "RGBA"
    mul3.blend_type = "MULTIPLY"
    mul3.inputs[0].default_value = 1.0
    nt.links.new(mul2.outputs[2], mul3.inputs[6])
    nt.links.new(pvar.outputs["Result"], mul3.inputs[7])
    nt.links.new(mul3.outputs[2], bsdf.inputs["Base Color"])
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(nr.outputs["Color"], sep.inputs["Color"])
    comb = nt.nodes.new("ShaderNodeCombineColor")
    nt.links.new(sep.outputs[0], comb.inputs[0])
    nt.links.new(sep.outputs[1], comb.inputs[1])
    comb.inputs[2].default_value = 1.0
    nm = nt.nodes.new("ShaderNodeNormalMap")
    nm.space = "OBJECT"
    nm.inputs["Strength"].default_value = 0.8
    nt.links.new(comb.outputs["Color"], nm.inputs["Color"])
    # object-space map on a flat +Z plane: swizzle is identity for x/y, z up
    nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(sep.outputs[2], bsdf.inputs["Roughness"])
    # fade into the HDRI's own ground far from the car
    sx = nt.nodes.new("ShaderNodeVectorMath")
    sx.operation = "LENGTH"
    nt.links.new(tc.outputs["Object"], sx.inputs[0])
    fade = nt.nodes.new("ShaderNodeMapRange")
    fade.interpolation_type = "SMOOTHERSTEP"
    fade.inputs["From Min"].default_value = 45.0
    fade.inputs["From Max"].default_value = radius * 0.96
    nt.links.new(sx.outputs["Value"], fade.inputs["Value"])
    tr = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix = nt.nodes.new("ShaderNodeMixShader")
    nt.links.new(fade.outputs["Result"], mix.inputs[0])
    nt.links.new(bsdf.outputs[0], mix.inputs[1])
    nt.links.new(tr.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs["Surface"])
    me.materials.append(mat)
    return ob


def set_camera(view: str, eye=None) -> bpy.types.Object:
    sc = bpy.context.scene
    spec = VIEWS[view]
    cam = bpy.data.objects.get("render_cam")
    if cam is None:
        cam = bpy.data.objects.new("render_cam", bpy.data.cameras.new("render_cam"))
        sc.collection.objects.link(cam)
    sc.camera = cam
    cam.data.sensor_width = 36.0
    cam.data.lens = spec["lens"]
    cam.data.clip_start = 0.05
    cam.data.clip_end = 2000.0
    if view == "fpv" and eye is not None:
        cam.location = eye
        tgt = Vector(eye) + Vector((10.0, -0.6, -0.9))
    else:
        cam.location = spec["cam"]
        tgt = Vector(spec["tgt"])
    d = tgt - cam.location
    up = "Y"
    q = d.to_track_quat("-Z", up)
    cam.rotation_euler = q.to_euler()
    if spec.get("up") == "x":
        # top view: nose to the right of the frame
        cam.rotation_euler = (0.0, 0.0, 0.0)
    cam.data.dof.use_dof = True
    cam.data.dof.aperture_fstop = spec["fstop"]
    cam.data.dof.focus_distance = (Vector(spec["focus"]) - cam.location).length
    return cam


def render_view(view: str, path: str, eye=None, exposure: float = 0.0) -> None:
    sc = bpy.context.scene
    set_camera(view, eye)
    aim_sun(VIEWS[view]["sun"])
    sc.view_settings.exposure = exposure
    sc.render.filepath = path
    import time
    for attempt in range(5):
        try:
            bpy.ops.render.render(write_still=True)
            return
        except RuntimeError as exc:
            # the GPU is shared with other jobs on this machine: wait, retry, then fall back to CPU
            print("render attempt %d failed: %s" % (attempt + 1, str(exc).splitlines()[0][:160]))
            time.sleep(15.0 + 10.0 * attempt)
            if attempt >= 2:
                sc.cycles.device = "CPU"
                print("falling back to CPU rendering")
    raise RuntimeError("render failed after retries: " + view)


# ----------------------------------------------------------------------------- surfacing checks
def setup_zebra(stripes: int = 44, axis: str = "x") -> None:
    """Light-tunnel world: black and white tubes running the length of the car (stripes by the
    angle round the X axis). On a mirror body they must flow in clean S-curves, never as parallel
    verticals, and must not break across shut lines."""
    sc = bpy.context.scene
    world = bpy.data.worlds.get("zebra_world") or bpy.data.worlds.new("zebra_world")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["Generated"], sep.inputs[0])
    at = nt.nodes.new("ShaderNodeMath")
    at.operation = "ARCTAN2"
    nt.links.new(sep.outputs[2], at.inputs[0])
    nt.links.new(sep.outputs[1 if axis == "x" else 0], at.inputs[1])     # tubes along X, or across the car (Y)
    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    mul.inputs[1].default_value = stripes / (2.0 * math.pi)
    nt.links.new(at.outputs[0], mul.inputs[0])
    fr = nt.nodes.new("ShaderNodeMath")
    fr.operation = "FRACT"
    nt.links.new(mul.outputs[0], fr.inputs[0])
    gt = nt.nodes.new("ShaderNodeMath")
    gt.operation = "GREATER_THAN"
    gt.inputs[1].default_value = 0.5
    nt.links.new(fr.outputs[0], gt.inputs[0])
    mr = nt.nodes.new("ShaderNodeMapRange")
    mr.inputs["To Min"].default_value = 0.03
    mr.inputs["To Max"].default_value = 1.0
    nt.links.new(gt.outputs[0], mr.inputs["Value"])
    bg = nt.nodes.new("ShaderNodeBackground")
    nt.links.new(mr.outputs["Result"], bg.inputs["Strength"])
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])


def override_material(kind: str):
    """Material override on every mesh except the ground, for form checks: 'mirror' (zebra) or 'clay'."""
    mat = bpy.data.materials.get("check_" + kind) or bpy.data.materials.new("check_" + kind)
    mat.use_nodes = True
    b = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    if kind == "mirror":
        b.inputs["Base Color"].default_value = (0.9, 0.9, 0.9, 1.0)
        b.inputs["Metallic"].default_value = 1.0
        b.inputs["Roughness"].default_value = 0.02
    else:
        b.inputs["Base Color"].default_value = (0.115, 0.110, 0.105, 1.0)
        b.inputs["Metallic"].default_value = 0.0
        b.inputs["Roughness"].default_value = 0.36
        b.inputs["Coat Weight"].default_value = 1.0
        b.inputs["Coat Roughness"].default_value = 0.10
    for ob in bpy.data.objects:
        if ob.type != "MESH" or ob.name == "ground":
            continue
        for slot in ob.material_slots:
            slot.material = mat
        if not ob.material_slots:
            ob.data.materials.append(mat)
    return mat
