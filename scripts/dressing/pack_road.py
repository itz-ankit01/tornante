"""
Packs the road and verge textures of the verge lane from sources already on disk.

    python3 -I scripts/dressing/pack_road.py            (from the strada folder)

Sources (downloaded by the asset scout into work/assets-src/, archives extracted into their own
folders under tools/cache/verge-src/):
  asphalt_track       (Poly Haven, CC0)  -> the road's close detail layer
  aerial_asphalt_01   (Poly Haven, CC0)  -> the road's 30 m stains, scuffs and seams
  RoadLines007        (ambientCG, CC0)   -> worn, chipped paint
  Gravel040           (ambientCG, CC0)   -> the kit's gravel: shoulders and the verge strip

Writes:
  public/assets/dressing/road/road_detail_nr_{1k,2k}.jpg   R,G = normal XY (OpenGL), B = albedo grain (mean 0.5)
  public/assets/dressing/road/road_macro_{512,1k}.jpg      R = tone (mean 0.5), G = roughness (mean 0.5), B = broad tone (mean 0.5)
  public/assets/dressing/road/road_lines_opacity_{32,64}.png  R = a worn edge line, G = a worn dash, B = another edge line (64 px crops)
  public/assets/dressing/textures/gravel_040/gravel_040_{diff,nor,aoh}_{1k,2k}  in the kit's packed format
"""
import json
import os
import subprocess
import sys
import zipfile

sys.path.append('/Users/lonewolf/Library/Python/3.14/lib/python/site-packages')
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
SRC = os.path.join(ROOT, 'work', 'assets-src')
CACHE = os.path.join(ROOT, 'tools', 'cache', 'verge-src')
ROAD = os.path.join(ROOT, 'public', 'assets', 'dressing', 'road')
KIT = os.path.join(ROOT, 'public', 'assets', 'dressing', 'textures')


def extract(zip_path: str) -> str:
    """Each archive into its own folder (created empty the first time)."""
    name = os.path.splitext(os.path.basename(zip_path))[0]
    out = os.path.join(CACHE, name)
    if not os.path.isdir(out):
        os.makedirs(out)
        with zipfile.ZipFile(zip_path) as z:
            for m in z.namelist():
                if m.endswith('/') or os.path.isabs(m) or '..' in m.split('/'):
                    continue
                if not m.lower().endswith(('.jpg', '.png')):
                    continue
                target = os.path.join(out, os.path.basename(m))
                with z.open(m) as src, open(target, 'wb') as dst:
                    dst.write(src.read())
    return out


def load(path: str) -> np.ndarray:
    return np.asarray(Image.open(path).convert('RGB'), dtype=np.float32) / 255.0


def lum(rgb: np.ndarray) -> np.ndarray:
    return rgb[..., 0] * 0.2126 + rgb[..., 1] * 0.7152 + rgb[..., 2] * 0.0722


def blur_wrap(a: np.ndarray, sigma: float) -> np.ndarray:
    """Gaussian blur of a tileable map (FFT, so it wraps)."""
    h, w = a.shape
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.fftfreq(w)[None, :]
    g = np.exp(-2 * (np.pi ** 2) * (sigma ** 2) * (fx ** 2 + fy ** 2))
    return np.real(np.fft.ifft2(np.fft.fft2(a) * g)).astype(np.float32)


def normalise(a: np.ndarray, std: float) -> np.ndarray:
    s = float(a.std()) or 1.0
    return np.clip((a - float(a.mean())) / s * std + 0.5, 0, 1)


def resize(a: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    """Area-averaged resize of a float map (h, w[, c]) to (w, h)."""
    chans = [a] if a.ndim == 2 else [a[..., i] for i in range(a.shape[2])]
    out = [np.asarray(Image.fromarray(c.astype(np.float32), mode='F').resize(size, Image.Resampling.BOX), dtype=np.float32) for c in chans]
    return out[0] if a.ndim == 2 else np.stack(out, axis=-1)


def save_jpg(rgb: np.ndarray, path: str, quality: int = 92) -> int:
    Image.fromarray((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8), 'RGB').save(path, quality=quality, subsampling=0, optimize=True)
    return os.path.getsize(path)


def save_png(rgb: np.ndarray, path: str) -> int:
    Image.fromarray((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8), 'RGB').save(path, optimize=True)
    return os.path.getsize(path)


def save_webp(rgb: np.ndarray, path: str, quality: int) -> int:
    tmp = path + '.png'
    Image.fromarray((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8), 'RGB').save(tmp)
    subprocess.run(['cwebp', '-quiet', '-q', str(quality), '-m', '6', '-sharp_yuv', '-mt', tmp, '-o', path], check=True)
    os.remove(tmp)
    return os.path.getsize(path)


def main() -> None:
    os.makedirs(ROAD, exist_ok=True)
    report: dict[str, dict] = {}

    # ---- road detail: the fine aggregate of asphalt_track, its grain high-passed so it adds no blotches
    base = os.path.join(SRC, 'mat-asphalt-base')
    diff = load(os.path.join(base, 'asphalt_track_diff_2k.jpg'))
    nor = load(os.path.join(base, 'asphalt_track_nor_gl_2k.jpg'))
    grain = lum(diff)
    grain = grain - blur_wrap(grain, 48)
    detail = np.stack([nor[..., 0], nor[..., 1], normalise(grain, 0.16)], axis=-1)
    for res, size in (('1k', 1024), ('2k', 2048)):
        a = detail if size == 2048 else resize(detail, (size, size))
        p = os.path.join(ROAD, f'road_detail_nr_{res}.jpg')
        report[f'road_detail_nr_{res}'] = {'bytes': save_jpg(a, p, 92), 'size': size}

    # ---- road macro: the drone scan's stains, tyre scuffs and seams (tone), its roughness, and a broad tone
    macro_src = os.path.join(SRC, 'mat-asphalt-macro')
    mdiff = load(os.path.join(macro_src, 'aerial_asphalt_01_diff_2k.jpg'))
    marm = load(os.path.join(macro_src, 'aerial_asphalt_01_arm_2k.jpg'))
    tone = lum(mdiff)
    macro = np.stack([normalise(tone, 0.14), normalise(marm[..., 1], 0.14), normalise(blur_wrap(tone, 40), 0.14)], axis=-1)
    for res, size in (('512', 512), ('1k', 1024)):
        a = resize(macro, (size, size))
        p = os.path.join(ROAD, f'road_macro_{res}.jpg')
        report[f'road_macro_{res}'] = {'bytes': save_jpg(a, p, 90), 'size': size}

    # ---- worn paint: 64 px columns centred on the scan's three lines
    lines_dir = extract(os.path.join(SRC, 'mat-road-lines', 'RoadLines007_2K-JPG.zip'))
    op = np.asarray(Image.open(os.path.join(lines_dir, 'RoadLines007_2K-JPG_Opacity.jpg')).convert('L'), dtype=np.float32) / 255.0
    h, w = op.shape
    prof = op.mean(axis=0)
    runs, start = [], None
    for x, v in enumerate(prof):
        if v > 40 / 255 and start is None:
            start = x
        if v <= 40 / 255 and start is not None:
            runs.append((start, x))
            start = None
    if len(runs) != 3:
        raise SystemExit(f'RoadLines007: expected three lines, found {runs}')
    cols = []
    centres = []
    for a, b in runs:
        c = (a + b) / 2
        x0 = int(round(c - 32))
        cols.append(op[:, x0:x0 + 64])
        centres.append({'centre_px': c - x0, 'width_px': b - a})
    lines = np.stack(cols, axis=-1)
    for res, size in (('32', (32, 1024)), ('64', (64, 2048))):
        a = lines if size[0] == 64 else resize(lines, size)
        p = os.path.join(ROAD, f'road_lines_opacity_{res}.png')
        report[f'road_lines_opacity_{res}'] = {'bytes': save_png(a, p), 'size': list(size)}
    report['road_lines_columns'] = {'runs': runs, 'crops': centres, 'scan_size': [w, h]}

    # ---- Gravel040 in the kit's packed format
    gdir = extract(os.path.join(SRC, 'mat-gravel', 'Gravel040_2K-JPG.zip'))
    g = lambda k: load(os.path.join(gdir, f'Gravel040_2K-JPG_{k}.jpg'))  # noqa: E731
    gdiff, gnor, grough, gao = g('Color'), g('NormalGL'), g('Roughness'), g('AmbientOcclusion')
    gdisp = g('Displacement')
    out = os.path.join(KIT, 'gravel_040')
    os.makedirs(out, exist_ok=True)
    packed_nor = np.stack([gnor[..., 0], gnor[..., 1], grough[..., 0]], axis=-1)
    packed_aoh = np.stack([gao[..., 0], gdisp[..., 0], gdisp[..., 0]], axis=-1)
    for res, size in (('1k', 1024), ('2k', 2048)):
        d = gdiff if size == 2048 else resize(gdiff, (size, size))
        n = packed_nor if size == 2048 else resize(packed_nor, (size, size))
        ah = resize(packed_aoh, (size // 2, size // 2))
        report[f'gravel_040_diff_{res}'] = {'bytes': save_webp(d, os.path.join(out, f'gravel_040_diff_{res}.webp'), 82 if res == '1k' else 84), 'size': size}
        report[f'gravel_040_nor_{res}'] = {'bytes': save_jpg(n, os.path.join(out, f'gravel_040_nor_{res}.jpg'), 88), 'size': size}
        report[f'gravel_040_aoh_{res}'] = {'bytes': save_jpg(ah, os.path.join(out, f'gravel_040_aoh_{res}.jpg'), 86), 'size': size // 2}

    with open(os.path.join(CACHE, 'pack-report.json'), 'w') as f:
        json.dump(report, f, indent=1)
    print(json.dumps(report, indent=1))


if __name__ == '__main__':
    main()
