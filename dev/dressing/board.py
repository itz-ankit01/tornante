"""
Comparison boards for the verge lane: the owner's screenshot of the same kind of view (when one
is given) beside our capture before and after, one board per view.

    python3 dev/dressing/board.py --before test-results/verge/before --after test-results/verge/after

Boards that contain the owner's screenshots are written only under test-results/look/boards/
(git-ignored); the screenshots are read into memory, never copied.
"""
import argparse
import os
import sys

sys.path.append('/Users/lonewolf/Library/Python/3.14/lib/python/site-packages')
from PIL import Image, ImageDraw, ImageFont  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
REF = os.path.join(ROOT, 'reference images', 'game-ref')
BOARDS = os.path.join(ROOT, 'test-results', 'look', 'boards')

# name -> (our capture, owner's screenshot or None, crop box of the screenshot without the browser bar)
VIEWS = [
    ('chase-wood-day', 'day-chase-drive-1150.png', 'game-02.jpg'),
    ('chase-lake-day', 'day-chase-drive-520.png', 'game-06.jpg'),
    ('chase-fir-day', 'day-chase-drive-4700.png', 'game-01.jpg'),
    ('bonnet-lake-day', 'day-bonnet-640.png', 'game-07.jpg'),
    ('bonnet-cut-day', 'day-bonnet-2150.png', 'menu-01.jpg'),
    ('low-rail-day', 'day-low-640R.png', 'game-02.jpg'),
    ('low-kerb-day', 'day-low-3760R.png', 'menu-01.jpg'),
    ('low-channel-day', 'day-low-2160L.png', 'menu-01.jpg'),
    ('surface-wood-day', 'day-surface-1150.png', None),
    ('mid-lake-day', 'day-mid-640.png', None),
    ('mid-fir-day', 'day-mid-4700.png', None),
    ('chase-lake-dusk', 'dusk-chase-drive-520.png', 'game-00.jpg'),
    ('chase-wood-dusk', 'dusk-chase-drive-1150.png', 'game-00.jpg'),
    ('bonnet-lake-dusk', 'dusk-bonnet-640.png', 'game-00.jpg'),
    ('low-rail-dusk', 'dusk-low-640R.png', None),
    ('low-kerb-dusk', 'dusk-low-3760R.png', None),
]
# the owner's screenshots carry 196 px of browser chrome at the top
CHROME_TOP = 196
W = 1000


def font(size: int):
    for f in ('/System/Library/Fonts/Supplemental/Arial.ttf', '/System/Library/Fonts/Helvetica.ttc'):
        if os.path.exists(f):
            return ImageFont.truetype(f, size)
    return ImageFont.load_default()


def fit(im: Image.Image) -> Image.Image:
    h = round(im.height * W / im.width)
    return im.resize((W, h), Image.Resampling.LANCZOS)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--before', required=True)
    ap.add_argument('--after', required=True)
    ap.add_argument('--out', default=os.path.join(BOARDS, 'verge-r4'))
    a = ap.parse_args()
    out = os.path.abspath(a.out)
    if not out.startswith(BOARDS + os.sep):
        raise SystemExit(f'boards with the owner\'s screenshots go under {BOARDS} only')
    os.makedirs(out, exist_ok=True)
    f = font(26)
    made = []
    for name, cap, ref in VIEWS:
        b, af = os.path.join(a.before, cap), os.path.join(a.after, cap)
        if not os.path.exists(af):
            continue
        panels = []
        if ref:
            r = Image.open(os.path.join(REF, ref)).convert('RGB')
            r = r.crop((0, CHROME_TOP, r.width, r.height))
            panels.append((f"owner's screenshot ({ref})", fit(r)))
        if os.path.exists(b):
            panels.append(('before', fit(Image.open(b).convert('RGB'))))
        panels.append(('after', fit(Image.open(af).convert('RGB'))))
        cap_h = 40
        height = max(p.height for _, p in panels) + cap_h
        board = Image.new('RGB', (W * len(panels), height), (18, 18, 18))
        d = ImageDraw.Draw(board)
        for i, (label, im) in enumerate(panels):
            board.paste(im, (i * W, cap_h))
            d.text((i * W + 12, 6), label if label.startswith('owner') else f'{label} · {cap}', fill=(235, 235, 235), font=f)
        path = os.path.join(out, f'{name}.png')
        board.save(path)
        made.append(path)
    print('\n'.join(made))


if __name__ == '__main__':
    main()
