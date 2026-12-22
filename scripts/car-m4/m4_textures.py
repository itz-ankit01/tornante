"""
Texture helpers for adapt_m4.py (Blender's image API for reading and writing, numpy for the rest).

Arrays are (height, width, 4) float32 with row 0 at the BOTTOM (Blender's order) and hold the values as stored in
the file (display-referred sRGB for colour textures), not linear light.
"""
import math
import os

import bpy
import numpy as np


def load(path):
    img = bpy.data.images.load(os.path.abspath(path))
    img.alpha_mode = 'CHANNEL_PACKED'            # straight values: RGB is kept where alpha is 0
    img.colorspace_settings.name = 'Non-Color'
    w, h = img.size
    if w == 0 or h == 0:
        bpy.data.images.remove(img)
        raise RuntimeError('cannot read ' + path)
    px = np.empty(w * h * 4, np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    return px.reshape(h, w, 4)


def save(path, arr, fmt=None, quality=90):
    """Writes an 8-bit PNG (with alpha when the array has any) or JPEG, chosen by extension unless fmt is given."""
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fmt = fmt or ('JPEG' if path.lower().endswith(('.jpg', '.jpeg')) else 'PNG')
    arr = np.clip(np.asarray(arr, np.float32), 0.0, 1.0)
    h, w = arr.shape[:2]
    if arr.shape[2] == 3:
        arr = np.concatenate([arr, np.ones((h, w, 1), np.float32)], 2)
    has_alpha = fmt == 'PNG' and float(arr[..., 3].min()) < 0.999
    img = bpy.data.images.new('m4_tex_out', w, h, alpha=has_alpha)
    img.alpha_mode = 'STRAIGHT'
    img.colorspace_settings.name = 'sRGB'
    img.pixels.foreach_set(np.ascontiguousarray(arr).ravel())
    img.filepath_raw = path
    img.file_format = fmt
    scene = bpy.context.scene
    st = scene.render.image_settings
    old = (st.file_format, st.color_mode, st.quality, st.compression)
    st.file_format = fmt
    st.color_mode = 'RGBA' if has_alpha else 'RGB'
    st.quality = quality
    st.compression = 100
    try:
        img.save(filepath=path, quality=quality)
    except TypeError:
        img.save()
    st.file_format, st.color_mode, st.quality, st.compression = old
    bpy.data.images.remove(img)
    return path


def grey(arr):
    g = arr[..., :3].mean(axis=2, keepdims=True)
    return np.concatenate([g, g, g, arr[..., 3:4]], 2)


def opaque(arr):
    out = arr.copy()
    out[..., 3] = 1.0
    return out


def _axis_weights(n_in, n_out):
    """Catmull-Rom taps (4 per output sample) for resampling one axis, with clamped edges."""
    x = (np.arange(n_out) + 0.5) * n_in / n_out - 0.5
    i = np.floor(x).astype(np.int64)
    t = (x - i).astype(np.float32)
    w = np.stack([
        -0.5 * t + t * t - 0.5 * t ** 3,
        1.0 - 2.5 * t * t + 1.5 * t ** 3,
        0.5 * t + 2.0 * t * t - 1.5 * t ** 3,
        -0.5 * t * t + 0.5 * t ** 3,
    ], 1)
    idx = np.clip(np.stack([i - 1, i, i + 1, i + 2], 1), 0, n_in - 1)
    return idx, w


def _area(arr, w, h):
    """Box-filter reduction by whole factors."""
    H, W = arr.shape[:2]
    fy, fx = H // h, W // w
    return arr[:h * fy, :w * fx].reshape(h, fy, w, fx, arr.shape[2]).mean(axis=(1, 3))


def resize(arr, w, h):
    """Area average when shrinking by whole factors, bicubic otherwise."""
    H, W = arr.shape[:2]
    if (W, H) == (w, h):
        return arr
    if w <= W and h <= H and W % w == 0 and H % h == 0:
        return _area(arr, w, h)
    if w < W or h < H:
        # shrink in whole steps first so the cubic taps do not alias
        fx, fy = max(1, W // w), max(1, H // h)
        if fx > 1 or fy > 1:
            arr = _area(arr, W // fx, H // fy)
            H, W = arr.shape[:2]
    ix, wx = _axis_weights(W, w)
    iy, wy = _axis_weights(H, h)
    tmp = np.zeros((H, w, arr.shape[2]), np.float32)
    for k in range(4):
        tmp += arr[:, ix[:, k]] * wx[None, :, k, None]
    out = np.zeros((h, w, arr.shape[2]), np.float32)
    for k in range(4):
        out += tmp[iy[:, k]] * wy[:, k, None, None]
    return out


def fit(arr, max_side):
    h, w = arr.shape[:2]
    s = max(w, h)
    if s <= max_side:
        return arr
    k = max_side / s
    return resize(arr, max(1, int(round(w * k))), max(1, int(round(h * k))))


def blur(arr, sigma):
    """Separable Gaussian blur (edges clamped)."""
    if sigma <= 0:
        return arr
    r = max(1, int(math.ceil(sigma * 2.5)))
    x = np.arange(-r, r + 1, dtype=np.float32)
    k = np.exp(-0.5 * (x / sigma) ** 2)
    k /= k.sum()
    h, w = arr.shape[:2]
    pad = np.pad(arr, ((0, 0), (r, r), (0, 0)), mode='edge')
    tmp = np.zeros_like(arr)
    for i, kv in enumerate(k):
        tmp += pad[:, i:i + w] * kv
    pad = np.pad(tmp, ((r, r), (0, 0), (0, 0)), mode='edge')
    out = np.zeros_like(arr)
    for i, kv in enumerate(k):
        out += pad[i:i + h] * kv
    return out


def _smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def palette_of(arr, k=12, iterations=12, seed=5):
    """k representative colours of the opaque pixels (plain k-means on RGB)."""
    px = arr[..., :3][arr[..., 3] > 0.6].reshape(-1, 3).astype(np.float32)
    if len(px) == 0:
        px = arr[..., :3].reshape(-1, 3).astype(np.float32)
    rng = np.random.default_rng(seed)
    sample = px[rng.choice(len(px), size=min(len(px), 60000), replace=False)]
    # start from well separated colours (farthest-point seeding)
    centres = [sample[0]]
    d = np.linalg.norm(sample - centres[0], axis=1)
    for _ in range(k - 1):
        centres.append(sample[int(np.argmax(d))])
        d = np.minimum(d, np.linalg.norm(sample - centres[-1], axis=1))
    c = np.array(centres, np.float32)
    for _ in range(iterations):
        dist = ((sample[:, None, :] - c[None, :, :]) ** 2).sum(2)
        lab = dist.argmin(1)
        for j in range(k):
            sel = sample[lab == j]
            if len(sel):
                c[j] = sel.mean(0)
    return c


def upscale_flat_art(arr, factor, k=12, edge=0.16, soften=0.7):
    """Enlarges flat-colour artwork (logos, lettering) and makes its edges crisp again: after a bicubic
    enlargement every pixel is pulled towards the nearer of its two closest palette colours, and the alpha
    channel is steepened the same way, so a blurred edge becomes a thin anti-aliased one."""
    h, w = arr.shape[:2]
    pal = palette_of(arr, k=k)
    up = blur(resize(arr, w * factor, h * factor), soften * factor)   # takes the block noise out of the contours
    out = np.empty_like(up)
    rows = max(1, 400000 // up.shape[1])
    for y0 in range(0, up.shape[0], rows):
        blk = up[y0:y0 + rows, :, :3]
        d = np.sqrt(((blk[:, :, None, :] - pal[None, None, :, :]) ** 2).sum(3))
        order = np.argsort(d, axis=2)
        i1, i2 = order[..., 0], order[..., 1]
        d1 = np.take_along_axis(d, i1[..., None], 2)[..., 0]
        d2 = np.take_along_axis(d, i2[..., None], 2)[..., 0]
        u = d2 / np.maximum(d1 + d2, 1e-6)                  # 1 at the nearest colour, 0.5 halfway to the second
        t = _smoothstep(0.5 - edge, 0.5 + edge, u)[..., None]
        out[y0:y0 + rows, :, :3] = pal[i2] * (1.0 - t) + pal[i1] * t
    out[..., 3] = _smoothstep(0.5 - edge, 0.5 + edge, up[..., 3])
    return out


def find_font():
    for p in ('/System/Library/Fonts/Supplemental/DIN Condensed Bold.ttf', '/System/Library/Fonts/Supplemental/Arial Narrow Bold.ttf',
              '/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/Library/Fonts/Arial Bold.ttf'):
        if os.path.exists(p):
            return p
    return None


def render_plate(path, text='TORNANTE', size=(2048, 512)):
    """Draws our own number plate (white sheet, black rim line, black lettering) with a flat Workbench render of
    text and rectangles in the current (empty) scene, so the artwork is made here and is sharp at any size.
    The objects are removed again afterwards."""
    from mathutils import Vector
    scene = bpy.context.scene
    made = []

    def mat(name, rgb):
        m = bpy.data.materials.new(name)
        m.diffuse_color = (*rgb, 1.0)
        return m

    white, black = mat('plate_sheet_ink', (0.86, 0.86, 0.84)), mat('plate_text_ink', (0.012, 0.012, 0.014))
    W, H = 4.0, 1.0                                   # the texture's 4:1 frame

    def rect(x0, y0, x1, y1, z, m):
        me = bpy.data.meshes.new('plate_rect')
        me.from_pydata([(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)], [], [(0, 1, 2, 3)])
        ob = bpy.data.objects.new('plate_rect', me)
        me.materials.append(m)
        scene.collection.objects.link(ob)
        made.append(ob)

    rect(-W / 2, -H / 2, W / 2, H / 2, 0.0, black)                         # rim
    b = 0.035
    rect(-W / 2 + b, -H / 2 + b, W / 2 - b, H / 2 - b, 0.001, white)        # sheet
    l = 0.085
    t = 0.014
    rect(-W / 2 + l, -H / 2 + l, W / 2 - l, -H / 2 + l + t, 0.002, black)   # inner line
    rect(-W / 2 + l, H / 2 - l - t, W / 2 - l, H / 2 - l, 0.002, black)
    rect(-W / 2 + l, -H / 2 + l, -W / 2 + l + t, H / 2 - l, 0.002, black)
    rect(W / 2 - l - t, -H / 2 + l, W / 2 - l, H / 2 - l, 0.002, black)
    cu = bpy.data.curves.new('plate_text', 'FONT')
    cu.body = text
    font = find_font()
    if font:
        cu.font = bpy.data.fonts.load(font)
    cu.align_x = 'CENTER'
    cu.align_y = 'CENTER'
    cu.size = 0.80
    cu.space_character = 1.16
    ob = bpy.data.objects.new('plate_text', cu)
    scene.collection.objects.link(ob)
    made.append(ob)
    ob.data.materials.append(black)
    ob.location = (0.0, 0.0, 0.003)
    bpy.context.view_layer.update()
    # fit the lettering into the sheet
    dims = ob.dimensions
    k = min((W - 2 * l) * 0.86 / max(dims.x, 1e-6), (H - 2 * l) * 0.74 / max(dims.y, 1e-6))
    ob.scale = (k, k, 1.0)
    bpy.context.view_layer.update()
    # centre it by its real bounds (font metrics leave the text off-centre vertically)
    bb = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
    cx = (min(v.x for v in bb) + max(v.x for v in bb)) / 2
    cy = (min(v.y for v in bb) + max(v.y for v in bb)) / 2
    ob.location = (-cx, -cy, 0.003)
    cam_d = bpy.data.cameras.new('plate_cam')
    cam_d.type = 'ORTHO'
    cam_d.ortho_scale = W
    cam = bpy.data.objects.new('plate_cam', cam_d)
    scene.collection.objects.link(cam)
    made.append(cam)
    cam.location = (0, 0, 2)
    old_cam = scene.camera
    scene.camera = cam
    keep = (scene.render.engine, scene.render.resolution_x, scene.render.resolution_y, scene.view_settings.view_transform, scene.render.filepath)
    scene.render.engine = 'BLENDER_WORKBENCH'
    sh = scene.display.shading
    sh.light = 'FLAT'
    sh.color_type = 'MATERIAL'
    sh.show_shadows = False
    sh.show_cavity = False
    sh.show_object_outline = False
    scene.display.render_aa = '32'
    scene.view_settings.view_transform = 'Standard'
    scene.render.dither_intensity = 0.0
    scene.render.resolution_x, scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.filepath = os.path.abspath(path)
    bpy.ops.render.render(write_still=True)
    scene.render.engine, scene.render.resolution_x, scene.render.resolution_y, scene.view_settings.view_transform, scene.render.filepath = keep
    scene.camera = old_cam
    for o in made:
        bpy.data.objects.remove(o, do_unlink=True)
    return os.path.abspath(path)


def _flat_render(path, size, objects, transparent=False, ortho_scale=2.0):
    """Renders the given objects of the current scene from above with flat colours, then removes them."""
    scene = bpy.context.scene
    cam_d = bpy.data.cameras.new('flat_cam')
    cam_d.type = 'ORTHO'
    cam_d.ortho_scale = ortho_scale
    cam = bpy.data.objects.new('flat_cam', cam_d)
    scene.collection.objects.link(cam)
    cam.location = (0, 0, 5)
    old_cam = scene.camera
    scene.camera = cam
    keep = (scene.render.engine, scene.render.resolution_x, scene.render.resolution_y, scene.view_settings.view_transform,
            scene.render.filepath, scene.render.film_transparent)
    scene.render.engine = 'BLENDER_WORKBENCH'
    sh = scene.display.shading
    sh.light = 'FLAT'
    sh.color_type = 'MATERIAL'
    sh.show_shadows = False
    sh.show_cavity = False
    sh.show_object_outline = False
    scene.display.render_aa = '32'
    scene.view_settings.view_transform = 'Standard'
    scene.render.dither_intensity = 0.0
    scene.render.resolution_x, scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = transparent
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA' if transparent else 'RGB'
    scene.render.filepath = os.path.abspath(path)
    bpy.ops.render.render(write_still=True)
    (scene.render.engine, scene.render.resolution_x, scene.render.resolution_y, scene.view_settings.view_transform,
     scene.render.filepath, scene.render.film_transparent) = keep
    scene.camera = old_cam
    for o in list(objects) + [cam]:
        bpy.data.objects.remove(o, do_unlink=True)
    return os.path.abspath(path)


def render_roundel(path, size=1024):
    """The round blue-and-white emblem as flat artwork: silver rim, black ring with the three letters, silver
    inner ring, blue and white quarters. The disc touches the edges of the texture; outside it is transparent."""
    from mathutils import Vector
    scene = bpy.context.scene
    made = []

    def mat(name, rgb):
        m = bpy.data.materials.new(name)
        m.diffuse_color = (*rgb, 1.0)
        return m

    silver, black = mat('roundel_silver', (0.60, 0.61, 0.62)), mat('roundel_black', (0.006, 0.006, 0.007))
    blue, white = mat('roundel_blue', (0.0, 0.133, 0.434)), mat('roundel_white', (0.88, 0.88, 0.88))

    def sector(r, a0, a1, z, m, seg=128):
        n = max(3, int(seg * abs(a1 - a0) / (2 * math.pi)))
        full = abs(abs(a1 - a0) - 2 * math.pi) < 1e-6
        verts = [(0.0, 0.0, z)] + [(r * math.cos(a0 + (a1 - a0) * i / n), r * math.sin(a0 + (a1 - a0) * i / n), z) for i in range(n + (0 if full else 1))]
        faces = [(0, 1 + i, 1 + (i + 1) % (len(verts) - 1)) for i in range(n if full else n)]
        me = bpy.data.meshes.new('roundel_part')
        me.from_pydata(verts, [], faces)
        ob = bpy.data.objects.new('roundel_part', me)
        me.materials.append(m)
        scene.collection.objects.link(ob)
        made.append(ob)

    tau = 2 * math.pi
    sector(1.0, 0, tau, 0.000, silver)
    sector(0.955, 0, tau, 0.001, black)
    sector(0.600, 0, tau, 0.002, silver)
    sector(0.562, 0, tau, 0.003, white)
    sector(0.562, math.pi / 2, math.pi, 0.004, blue)          # upper left
    sector(0.562, -math.pi / 2, 0, 0.004, blue)               # lower right
    font = None
    for p in ('/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/Library/Fonts/Arial Bold.ttf', '/System/Library/Fonts/Helvetica.ttc'):
        if os.path.exists(p):
            font = bpy.data.fonts.load(p)
            break
    for letter, deg in (('B', 42.0), ('M', 0.0), ('W', -42.0)):
        cu = bpy.data.curves.new('roundel_letter', 'FONT')
        cu.body = letter
        if font:
            cu.font = font
        cu.align_x = 'CENTER'
        cu.align_y = 'CENTER'
        cu.size = 0.36
        ob = bpy.data.objects.new('roundel_letter', cu)
        scene.collection.objects.link(ob)
        made.append(ob)
        ob.data.materials.append(silver)
        bpy.context.view_layer.update()
        bb = [Vector(c) for c in ob.bound_box]
        cx = (min(v.x for v in bb) + max(v.x for v in bb)) / 2
        cy = (min(v.y for v in bb) + max(v.y for v in bb)) / 2
        hgt = max(v.y for v in bb) - min(v.y for v in bb)
        k = 0.245 / max(hgt, 1e-6)                           # cap height on the ring
        a = math.radians(deg)
        # the letter stands on the ring, its foot towards the centre
        ob.scale = (k, k, 1.0)
        ob.rotation_euler = (0.0, 0.0, a)
        rc = 0.775
        centre = Vector((-math.sin(a) * rc, math.cos(a) * rc, 0.005))
        local = Vector((cx * k, cy * k, 0.0))
        local.rotate(__import__('mathutils').Euler((0, 0, a)))
        ob.location = centre - local
    return _flat_render(path, (size, size), made, transparent=True, ortho_scale=2.0)
