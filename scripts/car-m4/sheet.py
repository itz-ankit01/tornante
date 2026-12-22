"""
Tiles PNG files into one sheet (rows x columns, in the order given), with Blender's image API only.

    Blender -b --factory-startup -P scripts/car-m4/sheet.py -- <out.png> <columns> <tile width> <tile height> <file> ...
"""
import os
import sys

import bpy
import numpy as np

a = sys.argv[sys.argv.index('--') + 1:]
out, cols, tw, th = a[0], int(a[1]), int(a[2]), int(a[3])
files = a[4:]
rows = (len(files) + cols - 1) // cols
sheet = np.zeros((rows * th, cols * tw, 4), np.float32)
sheet[..., 3] = 1
for i, f in enumerate(files):
    if f == '-':
        continue
    img = bpy.data.images.load(os.path.abspath(f))
    img.scale(tw, th)
    px = np.empty(tw * th * 4, np.float32)
    img.pixels.foreach_get(px)
    r, c = divmod(i, cols)
    sheet[(rows - 1 - r) * th:(rows - r) * th, c * tw:(c + 1) * tw] = px.reshape(th, tw, 4)
    bpy.data.images.remove(img)
o = bpy.data.images.new('sheet', cols * tw, rows * th, alpha=False)
o.pixels.foreach_set(sheet.ravel())
o.filepath_raw = os.path.abspath(out)
o.file_format = 'PNG'
o.save()
print('SHEET', o.filepath_raw)
