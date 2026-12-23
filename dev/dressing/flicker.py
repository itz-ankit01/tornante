"""
Temporal stability of a still view: per-pixel standard deviation of luminance over the repeated
screenshots verge-shots.mjs --repeat N takes (the temporal filter keeps jittering the camera, so
anything that aliases changes between them). Prints the mean and 99th percentile in the lower
half of the frame (the road) and the upper half, and writes <name>-flicker.png (white = 8 levels).

    python3 dev/dressing/flicker.py test-results/verge/flicker/day-mid-640.png [...]
"""
import glob
import os
import sys

sys.path.append('/Users/lonewolf/Library/Python/3.14/lib/python/site-packages')
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

for first in sys.argv[1:]:
    files = [first] + sorted(glob.glob(first.replace('.png', '-r*.png')))
    if len(files) < 3:
        print(f'{first}: needs --repeat 3 or more ({len(files)} found)')
        continue
    stack = np.stack([np.asarray(Image.open(f).convert('L'), dtype=np.float32) for f in files])
    sd = stack.std(axis=0)
    h = sd.shape[0]
    low, up = sd[h // 2:], sd[: h // 2]
    print(f'{os.path.basename(first)}: {len(files)} frames · road half mean {low.mean():.2f} p99 {np.percentile(low, 99):.1f} · upper half mean {up.mean():.2f} p99 {np.percentile(up, 99):.1f} (levels of 255)')
    Image.fromarray(np.clip(sd / 8 * 255, 0, 255).astype(np.uint8)).save(first.replace('.png', '-flicker.png'))
