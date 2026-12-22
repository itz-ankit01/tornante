"""Quick station-curve check of the form, no Blender needed (pure numpy).

  python3 scripts/car3/plot_form.py [out_dir]

Writes form-views.png (side view with buttock lines, plan view with waterlines) and
form-sections.png (half sections at the stations, nose and tail profiles, enlarged) so the
silhouette and the section shapes can be judged before any meshing, and prints the hard numbers.
"""
from __future__ import annotations

import os
import struct
import sys
import zlib

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402

from coupe import form as F  # noqa: E402

COLS = [(240, 240, 240), (120, 200, 255), (120, 255, 160), (255, 200, 90), (255, 120, 120), (200, 140, 255), (150, 150, 150),
        (255, 255, 120), (120, 255, 255)]


def write_png(path: str, img: np.ndarray) -> None:
    img = np.clip(img, 0, 255).astype(np.uint8)
    h, w, _ = img.shape
    raw = b"".join(b"\x00" + img[r].tobytes() for r in range(h))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    with open(path, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n")
        fh.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        fh.write(chunk(b"IDAT", zlib.compress(raw, 6)))
        fh.write(chunk(b"IEND", b""))


def contour(vals: np.ndarray) -> np.ndarray:
    s = vals < 0.0
    e = np.zeros_like(s)
    e[:-1, :] |= s[:-1, :] != s[1:, :]
    e[:, :-1] |= s[:, :-1] != s[:, 1:]
    return e


def panel(u0, u1, v0, v1, ppm):
    w = int(round((u1 - u0) * ppm))
    h = int(round((v1 - v0) * ppm))
    uu = u0 + (np.arange(w) + 0.5) / ppm
    vv = v1 - (np.arange(h) + 0.5) / ppm
    U, V = np.meshgrid(uu, vv)
    img = np.full((h, w, 3), 18.0)
    return U, V, img


def grid(img, U, V, step, ppm, color=(42, 42, 42)):
    for arr in (U, V):
        m = np.abs(arr / step - np.round(arr / step)) * step < 0.5 / ppm
        img[m] = color


def circle(img, U, V, cu, cv, r, color, ppm):
    d = np.abs(np.hypot(U - cu, V - cv) - r)
    img[d < 0.6 / ppm] = color


def stack(images, pad=10, horizontal=False):
    if horizontal:
        h = max(im.shape[0] for im in images)
        w = sum(im.shape[1] for im in images) + pad * (len(images) - 1)
        canvas = np.full((h, w, 3), 40.0)
        x = 0
        for im in images:
            canvas[: im.shape[0], x:x + im.shape[1]] = im
            x += im.shape[1] + pad
        return canvas
    h = sum(im.shape[0] for im in images) + pad * (len(images) - 1)
    w = max(im.shape[1] for im in images)
    canvas = np.full((h, w, 3), 40.0)
    y = 0
    for im in images:
        canvas[y:y + im.shape[0], : im.shape[1]] = im
        y += im.shape[0] + pad
    return canvas


def main() -> None:
    out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "out")
    os.makedirs(out_dir, exist_ok=True)
    fm = F.FORM

    # ---- side view: buttock lines ----
    ppm = 300.0
    U, V, side = panel(-2.7, 2.5, -0.05, 1.5, ppm)
    grid(side, U, V, 0.5, ppm)
    for k, yv in enumerate([0.0, 0.30, 0.60, 0.80, 0.90]):
        P = np.stack([U, np.full_like(U, yv), V], -1)
        side[contour(fm.f(P))] = COLS[k]
    for xw in (F.XF, F.XR):
        circle(side, U, V, xw, F.ZW, F.R_TYRE, (90, 90, 90), ppm)
        circle(side, U, V, xw, F.ZW, F.R_ARCH, (200, 80, 80), ppm)
    side[np.abs(V) < 0.6 / ppm] = (80, 80, 80)
    # feature lines on the body side
    xs = np.linspace(F.X_PVR, F.X_PVF, 400)
    for tabz, col in ((F.Z2, (255, 90, 200)), (F.Z3, (255, 160, 60))):
        zz = tabz(xs)
        for x, z in zip(xs, zz):
            j = int((x + 2.7) * ppm)
            i = int((1.5 - z) * ppm)
            if 0 <= i < side.shape[0] and 0 <= j < side.shape[1]:
                side[i, j] = col

    # ---- plan view: waterlines ----
    U, V, plan = panel(-2.7, 2.5, 0.0, 1.05, ppm)
    grid(plan, U, V, 0.5, ppm)
    for k, zv in enumerate([0.50, 0.30, 0.70, 0.82, 1.00, 1.20, 1.33, 0.60, 0.20]):
        P = np.stack([U, V, np.full_like(U, zv)], -1)
        plan[contour(fm.f(P))] = COLS[k]
    write_png(os.path.join(out_dir, "form-views.png"), stack([side, plan]))

    # ---- half sections, enlarged ----
    ppm = 520.0
    secs = []
    for xv in (2.10, 1.90, F.XF, 0.90, 0.30, -0.30, -0.80, F.XR, -1.90, -2.20):
        U, V, im = panel(0.0, 1.02, 0.0, 1.45, ppm)
        grid(im, U, V, 0.1, ppm)
        P = np.stack([np.full_like(U, xv), U, V], -1)
        im[contour(fm.f(P))] = COLS[0]
        w = F.wrap_w(np.array([xv]), np.array([0.9]))
        for tabz, col in ((F.Z2, (255, 90, 200)), (F.Z3, (255, 160, 60))):
            zl = float(tabz(w)[0])
            im[(np.abs(V - zl) < 0.5 / ppm) & (U > 0.93)] = col
        if abs(xv - F.XF) < 1e-6 or abs(xv - F.XR) < 1e-6:
            yw = F.YWF if xv > 0 else F.YWR
            m = (np.abs(U - yw) < F.TYRE_W / 2) & (V > 0) & (V < 2 * F.R_TYRE)
            im[m & ((np.abs(np.abs(U - yw) - F.TYRE_W / 2) < 0.6 / ppm) | (np.abs(V - 2 * F.R_TYRE) < 0.6 / ppm))] = (110, 110, 110)
        secs.append(im)
    row1 = stack(secs[:5], horizontal=True)
    row2 = stack(secs[5:], horizontal=True)
    # nose and tail centreline profiles + buttock 0.45 and 0.70
    profs = []
    for (u0, u1) in ((1.75, 2.35), (-2.60, -2.00)):
        U, V, im = panel(u0, u1, 0.0, 1.2, ppm)
        grid(im, U, V, 0.1, ppm)
        for k, yv in enumerate([0.0, 0.45, 0.70, 0.85]):
            P = np.stack([U, np.full_like(U, yv), V], -1)
            im[contour(fm.f(P))] = COLS[k]
        profs.append(im)
    write_png(os.path.join(out_dir, "form-sections.png"), stack([row1, row2]))
    write_png(os.path.join(out_dir, "form-ends.png"), stack(profs, horizontal=True))

    # ---- numbers ----
    xs = np.linspace(-2.6, 2.4, 2001)
    zs = np.linspace(0.0, 1.5, 601)
    X, Z = np.meshgrid(xs, zs)
    inside = fm.f(np.stack([X, np.zeros_like(X), Z], -1)) < 0
    cols_any = inside.any(0)
    print("length  %.3f  (nose %.3f tail %.3f)" % (xs[cols_any].max() - xs[cols_any].min(), xs[cols_any].max(), xs[cols_any].min()))
    print("height  %.3f" % zs[inside.any(1)].max())
    ys = np.linspace(0.0, 1.05, 841)
    best = 0.0
    xs2 = np.linspace(-2.6, 2.4, 501)
    for zv in (0.25, 0.45, 0.60, 0.72, 0.78, 0.82, 0.86, 0.90):
        X, Y = np.meshgrid(xs2, ys)
        ins = fm.f(np.stack([X, Y, np.full_like(X, zv)], -1)) < 0
        if ins.any():
            best = max(best, ys[ins.any(1)].max())
    print("half width %.4f -> width %.3f" % (best, 2 * best))

    def half_w(x, z):
        yy = np.linspace(0.3, 1.1, 3201)
        v = fm.f(np.stack([np.full_like(yy, x), yy, np.full_like(yy, z)], -1))
        i = np.nonzero(v < 0)[0]
        return float(yy[i.max()]) if len(i) else float("nan")

    def top_z(x, y):
        zz = np.linspace(0.5, 1.5, 4001)
        v = fm.f(np.stack([np.full_like(zz, x), np.full_like(zz, y), zz], -1))
        i = np.nonzero(v < 0)[0]
        return float(zz[i.max()]) if len(i) else float("nan")

    def end_x(y, z, sgn):
        xx = np.linspace(1.2, 2.5, 5201) if sgn > 0 else np.linspace(-2.7, -1.5, 4801)
        v = fm.f(np.stack([xx, np.full_like(xx, y), np.full_like(xx, z)], -1))
        i = np.nonzero(v < 0)[0]
        if not len(i):
            return float("nan")
        return float(xx[i.max()] if sgn > 0 else xx[i.min()])

    print("door x=0     y(z): " + "  ".join("%.2f:%.3f" % (z, half_w(0.0, z)) for z in (0.16, 0.20, 0.26, 0.30, 0.36, 0.45, 0.55, 0.65, 0.75, 0.80, 0.85, 0.90, 0.95)))
    print("door x=-0.6  y(z): " + "  ".join("%.2f:%.3f" % (z, half_w(-0.6, z)) for z in (0.26, 0.36, 0.45, 0.55, 0.65, 0.75, 0.82, 0.90, 0.95)))
    print("haunch -1.43 y(z): " + "  ".join("%.2f:%.3f" % (z, half_w(-1.43, z)) for z in (0.72, 0.78, 0.82, 0.86, 0.90, 0.94, 0.98, 1.02)))
    print("fender +1.43 y(z): " + "  ".join("%.2f:%.3f" % (z, half_w(1.43, z)) for z in (0.72, 0.76, 0.80, 0.84)))
    print("bonnet +1.43 z(y): " + "  ".join("%.2f:%.3f" % (y, top_z(1.43, y)) for y in (0.0, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.76, 0.8, 0.85, 0.9)))
    print("nose  y=0  x(z): " + "  ".join("%.2f:%.3f" % (z, end_x(0.0, z, 1)) for z in (0.16, 0.20, 0.30, 0.48, 0.53, 0.555, 0.60, 0.66, 0.72, 0.76)))
    print("nose z=.50 x(y): " + "  ".join("%.2f:%.3f" % (y, end_x(y, 0.50, 1)) for y in (0.0, 0.2, 0.4, 0.6, 0.7, 0.8, 0.9)))
    print("tail  y=0  x(z): " + "  ".join("%.2f:%.3f" % (z, end_x(0.0, z, -1)) for z in (0.28, 0.36, 0.44, 0.49, 0.54, 0.60, 0.66, 0.70, 0.74, 0.80, 0.87, 0.93, 1.00, 1.06)))
    print("tail z=.58 x(y): " + "  ".join("%.2f:%.3f" % (y, end_x(y, 0.58, -1)) for y in (0.0, 0.2, 0.4, 0.6, 0.7, 0.8, 0.9)))
    print("wrote", out_dir)


if __name__ == "__main__":
    main()
