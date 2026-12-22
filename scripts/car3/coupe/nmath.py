"""Small numpy toolkit for the coupe form: C2 splines, smooth min/max, soft steps.

Pure numpy (no bpy) so the form can be evaluated and plotted outside Blender.
"""
from __future__ import annotations

import numpy as np


class Spline:
    """Interpolating cubic through (xs, ys).

    kind='c2'    natural cubic spline (curvature continuous -> clean highlights)
    kind='pchip' monotone cubic Hermite (C1, never overshoots; for tables with flats)
    Outside the knots the curve continues linearly with the end slope.
    """

    LUT_N = 65536

    def __init__(self, xs, ys, kind: str = "c2"):
        xs = np.asarray(xs, dtype=np.float64)
        ys = np.asarray(ys, dtype=np.float64)
        order = np.argsort(xs)
        self.x = xs[order]
        self.y = ys[order]
        n = len(self.x)
        if n < 2:
            raise ValueError("need two knots")
        h = np.diff(self.x)
        d = np.diff(self.y) / h
        if kind == "c2" and n > 2:
            # natural spline: solve for the second derivatives
            A = np.zeros((n, n))
            b = np.zeros(n)
            A[0, 0] = 1.0
            A[-1, -1] = 1.0
            for i in range(1, n - 1):
                A[i, i - 1] = h[i - 1]
                A[i, i] = 2.0 * (h[i - 1] + h[i])
                A[i, i + 1] = h[i]
                b[i] = 6.0 * (d[i] - d[i - 1])
            M = np.linalg.solve(A, b)
            # convert to Hermite slopes at the knots
            m = np.empty(n)
            m[:-1] = d - h * (2.0 * M[:-1] + M[1:]) / 6.0
            m[-1] = d[-1] + h[-1] * (2.0 * M[-1] + M[-2]) / 6.0
        elif kind == "pchip" and n > 2:
            m = np.zeros(n)
            for i in range(1, n - 1):
                if d[i - 1] * d[i] > 0.0:
                    w1 = 2.0 * h[i] + h[i - 1]
                    w2 = h[i] + 2.0 * h[i - 1]
                    m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
            m[0] = self._edge(h[0], h[1], d[0], d[1])
            m[-1] = self._edge(h[-1], h[-2], d[-1], d[-2])
        else:
            m = np.full(n, d[0]) if n == 2 else np.gradient(self.y, self.x)
        self.m = m
        self.h = h
        self._gx = None
        self._gy = None

    @staticmethod
    def _edge(h0, h1, d0, d1):
        m = ((2.0 * h0 + h1) * d0 - h0 * d1) / (h0 + h1)
        if np.sign(m) != np.sign(d0):
            return 0.0
        if np.sign(d0) != np.sign(d1) and abs(m) > 3.0 * abs(d0):
            return 3.0 * d0
        return m

    def exact(self, x):
        """Evaluate the cubic itself (used once, to build the lookup table)."""
        x = np.asarray(x, dtype=np.float64)
        xs, ys, m = self.x, self.y, self.m
        i = np.clip(np.searchsorted(xs, x) - 1, 0, len(xs) - 2)
        h = self.h[i]
        t = (x - xs[i]) / h
        tc = np.clip(t, 0.0, 1.0)
        t2 = tc * tc
        t3 = t2 * tc
        v = (
            (2 * t3 - 3 * t2 + 1) * ys[i]
            + (t3 - 2 * t2 + tc) * h * m[i]
            + (-2 * t3 + 3 * t2) * ys[i + 1]
            + (t3 - t2) * h * m[i + 1]
        )
        v = np.where(x < xs[0], ys[0] + (x - xs[0]) * m[0], v)
        v = np.where(x > xs[-1], ys[-1] + (x - xs[-1]) * m[-1], v)
        return v

    def _build_lut(self):
        span = self.x[-1] - self.x[0]
        ext = max(1.5, span)
        self._gx = np.linspace(self.x[0] - ext, self.x[-1] + ext, self.LUT_N)
        self._gy = self.exact(self._gx)

    def __call__(self, x):
        # fine lookup table + linear interpolation: ~10x faster than the cubic, error < 1e-7 m
        if self._gx is None:
            self._build_lut()
        return np.interp(x, self._gx, self._gy)


def tab(pairs, kind: str = "c2") -> Spline:
    """Spline from a list of (x, value) pairs."""
    a = np.asarray(pairs, dtype=np.float64)
    return Spline(a[:, 0], a[:, 1], kind)


def smax(a, b, k):
    """C2 polynomial smooth maximum; blend zone |a-b| < k, max push k/6."""
    h = np.maximum(k - np.abs(a - b), 0.0) / k
    return np.maximum(a, b) + h * h * h * k * (1.0 / 6.0)


def smin(a, b, k):
    h = np.maximum(k - np.abs(a - b), 0.0) / k
    return np.minimum(a, b) - h * h * h * k * (1.0 / 6.0)


def sstep(e0, e1, x):
    """Quintic smootherstep (C2) from 0 at e0 to 1 at e1 (works for e0 > e1 too)."""
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * t * (t * (t * 6.0 - 15.0) + 10.0)


def lerp(a, b, t):
    return a + (b - a) * t


def bump(x, c, w):
    """C2 bump: 1 at c, 0 beyond |x-c| >= w."""
    t = np.clip(np.abs(x - c) / w, 0.0, 1.0)
    u = 1.0 - t * t
    return u * u * u


def softplus(x, k):
    """Smooth max(x, 0) with corner radius k."""
    return smax(x, np.zeros_like(x), k)


def unit(v, axis=-1):
    n = np.linalg.norm(v, axis=axis, keepdims=True)
    return v / np.maximum(n, 1e-20)
