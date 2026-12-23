"""Before/after boards beside the owner's screenshots (nature lane, round 4).

  python3 scripts/flora/board.py BEFORE_DIR AFTER_DIR OUT_DIR

Each board: the owner's screenshot of that kind of view (browser chrome cropped off), our capture
before, our capture after, with labels. Boards with the owner's images go under
test-results/look/boards/ only (they are git-ignored references).
"""
import os
import sys
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REF = os.path.join(ROOT, 'reference images', 'game-ref')
before, after, out = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out, exist_ok=True)

# view of ours -> the owner's screenshot of the same kind of view
BOARDS = [
    ('wood-deep-chase', 'game-02.jpg'), ('wood-deep-drive', 'game-02.jpg'), ('wood-deep-bonnet', 'game-02.jpg'), ('wood-deep-roadside', 'game-01.jpg'),
    ('wood-chase', 'game-02.jpg'), ('wood-drive', 'game-02.jpg'), ('wood-bonnet', 'game-02.jpg'), ('wood-roadside', 'game-01.jpg'),
    ('meadow-chase', 'game-01.jpg'), ('meadow-drive', 'game-01.jpg'), ('meadow-bonnet', 'game-01.jpg'), ('meadow-roadside', 'game-01.jpg'),
    ('cutting-chase', 'menu-01.jpg'), ('cutting-roadside', 'menu-01.jpg'), ('hairpins-chase', 'menu-01.jpg'),
    ('conifers-chase', 'game-01.jpg'), ('conifers-drive', 'game-01.jpg'), ('conifers-bonnet', 'game-01.jpg'),
    ('lakeside-chase', 'game-07.jpg'), ('air-hills', 'game-07.jpg'), ('in-wood', 'game-02.jpg'),
]
W = 960


def ref_image(name):
    im = Image.open(os.path.join(REF, name)).convert('RGB')
    # the owner's screenshots carry 12.5 % of browser chrome at the top
    top = int(im.height * 0.125)
    return im.crop((0, top, im.width, im.height))


def fit(im):
    return im.resize((W, int(W * im.height / im.width)), Image.LANCZOS)


made = 0
for mood in ('day', 'dusk'):
    for view, ref in BOARDS:
        a, b = os.path.join(before, f'{mood}-{view}.png'), os.path.join(after, f'{mood}-{view}.png')
        if not (os.path.exists(a) and os.path.exists(b)):
            continue
        tiles = [(f"owner's {ref}", fit(ref_image(ref))), (f'before: {mood} {view}', fit(Image.open(a).convert('RGB'))), (f'after: {mood} {view}', fit(Image.open(b).convert('RGB')))]
        h = max(t.height for _, t in tiles)
        board = Image.new('RGB', (W * 3, h + 28), (20, 20, 20))
        d = ImageDraw.Draw(board)
        for i, (label, t) in enumerate(tiles):
            board.paste(t, (i * W, 28))
            d.text((i * W + 8, 8), label, fill=(255, 255, 255))
        board.save(os.path.join(out, f'{mood}-{view}.jpg'), quality=88)
        made += 1
print(f'{made} boards in {out}')
