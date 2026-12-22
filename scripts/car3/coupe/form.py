"""The coupe's master surface: one implicit function built from station curves.

Frame (Blender): +X forward, +Y left, +Z up, metres, origin on the ground at mid-wheelbase.
The body is  union(lower_body, greenhouse)  where each solid is a smooth intersection of
"view fields" authored from the station curves in DESIGN.md:

  lower body  = side W_b(x,z)  n  top H_b(x,y)  n  front F(y,z)  n  rear R(y,z)  n  floor
  greenhouse  = side glass W_g(x,z)  n  roof RF(x,y)  n  windscreen  n  backlight

Two feature lines run all the way round the car and are shared by the side, nose and tail fields
through the wrap parameter w(x, y) (the same parameter the WRAP sheet's ribs are laid out on, so a
mesh row sits exactly on each line):

  Z2(w)  tuck-under line: nose shelf -> front arch | light-catcher rising to the rear arch |
         bumper shelf round the tail. Below it the surface steps or tucks inward.
  Z3(w)  shoulder line: bonnet leading edge -> fender -> door shoulder crease -> haunch -> tail.

Every panel, glass pane and lamp lens is later cut from this one surface, so highlights
flow across shut lines exactly as they do on a real body. Pure numpy.
"""
from __future__ import annotations

import numpy as np

from .nmath import lerp, smax, smin, softplus, sstep, tab

# ----------------------------------------------------------------------------- hard points
WHEELBASE = 2.86
XF = WHEELBASE / 2.0          # front axle
XR = -WHEELBASE / 2.0         # rear axle
NOSE = XF + 0.85              # 2.280
TAIL = XR - 1.08              # -2.510
TRACK_F = 1.62
TRACK_R = 1.61
YWF = TRACK_F / 2.0
YWR = TRACK_R / 2.0
R_TYRE = 0.34
ZW = R_TYRE                   # wheel centre height
R_ARCH = 0.366                # arch opening radius (26 mm gap)
HALF_W = 0.945                # widest point (rear haunch)
HEIGHT = 1.39
TYRE_W = 0.265

# ----------------------------------------------------------------------------- wrap parameter
X_PVF = 1.88                  # front fan pivot / last X station
X_PVR = -1.90                 # rear fan pivot
Y_PV = 0.50
FAN_W = 0.60                  # wrap-parameter length given to a fan
BUT_W = 0.50                  # ... and to the buttock ribs
W_NOSE = X_PVF + FAN_W + BUT_W
W_TAIL = X_PVR - FAN_W - BUT_W
_HPI = np.pi / 2.0


def wrap_w(x, ya):
    """Wrap parameter of a point: x along the body side, then the angle round each plan pivot,
    then the buttock position across the nose / tail (continuous; see sheet.wrap_ribs)."""
    x = np.asarray(x, dtype=np.float64)
    ya = np.asarray(ya, dtype=np.float64)
    dy = np.maximum(ya - Y_PV, 1e-9)
    tf = np.arctan2(np.maximum(x - X_PVF, 0.0), dy)
    wf = np.where(ya > Y_PV, X_PVF + FAN_W * tf / _HPI, X_PVF + FAN_W + BUT_W * (1.0 - ya / Y_PV))
    tr = np.arctan2(np.maximum(X_PVR - x, 0.0), dy)
    wr = np.where(ya > Y_PV, X_PVR - FAN_W * tr / _HPI, X_PVR - FAN_W - BUT_W * (1.0 - ya / Y_PV))
    return np.where(x > X_PVF, wf, np.where(x < X_PVR, wr, x))


# tuck-under line and shoulder line, as heights over the wrap parameter
Z2 = tab([
    (2.98, 0.555), (2.48, 0.555), (2.30, 0.550), (2.05, 0.532), (1.88, 0.516), (1.76, 0.500),
    (1.45, 0.400), (1.12, 0.335), (0.90, 0.342), (0.50, 0.356), (0.00, 0.375), (-0.50, 0.415),
    (-0.90, 0.480), (-1.12, 0.540), (-1.40, 0.610), (-1.62, 0.655), (-1.90, 0.678), (-2.20, 0.695),
    (-2.50, 0.700), (-3.00, 0.700),
], "pchip")
Z3 = tab([
    (2.98, 0.745), (2.48, 0.745), (2.20, 0.738), (1.88, 0.730), (1.43, 0.742), (1.20, 0.753),
    (0.90, 0.768), (0.50, 0.785), (0.00, 0.800), (-0.50, 0.820), (-0.90, 0.840), (-1.20, 0.855),
    (-1.43, 0.866), (-1.70, 0.880), (-1.90, 0.890), (-2.20, 0.912), (-2.50, 0.930), (-3.00, 0.930),
], "pchip")
Z_SH = Z3                     # shoulder crease height along the body side (w = x there)
Z_LOW = Z2                    # light-catcher line between the arches
H_CREASE = 0.0035             # half height of a crisp crease's blend zone (the support rows sit here)

# ----------------------------------------------------------------------------- station curves
# lower-body top profile on the centreline, without the power dome (bonnet / cowl / belt / deck)
Z_B = tab([
    (2.30, 0.770), (2.15, 0.790), (2.00, 0.806), (1.78, 0.828), (1.43, 0.858), (1.08, 0.893),
    (0.73, 0.930), (0.48, 0.957), (0.20, 0.972), (-0.40, 0.990), (-1.00, 1.020), (-1.60, 1.058),
    (-2.05, 1.076), (-2.30, 1.079), (-2.42, 1.086), (-2.47, 1.094), (-2.56, 1.104),
])
# transverse fall of the lower-body top: z = Z_B - E_B * (|y|/0.9)^Q_B
E_B = tab([(2.30, 0.060), (2.10, 0.050), (1.75, 0.040), (1.43, 0.0324), (0.90, 0.030), (0.50, 0.030), (0.20, 0.018),
           (-0.60, 0.012), (-1.10, 0.022), (-1.43, 0.036), (-2.00, 0.056), (-2.50, 0.066)], "pchip")
Q_B = 2.0
# power dome: plateau half-width, height
DOME_Y = tab([(2.25, 0.270), (1.43, 0.300), (0.50, 0.340), (0.20, 0.350)])
DOME_H = tab([(2.24, 0.000), (2.10, 0.006), (1.75, 0.018), (1.30, 0.023), (0.80, 0.020), (0.48, 0.008), (0.32, 0.0)], "pchip")
DOME_WALL = 0.30              # slope of the dome's flank
# fender peak: a soft ridge on the bonnet side of the fender crown, from the A-pillar foot to the lamp
Y_PK = tab([(0.30, 0.850), (0.60, 0.832), (0.90, 0.810), (1.43, 0.760), (1.80, 0.722), (2.05, 0.680), (2.30, 0.610)])
R_PK = tab([(0.28, 0.000), (0.50, 0.005), (0.90, 0.020), (1.43, 0.030), (1.85, 0.028), (2.10, 0.016), (2.28, 0.004)], "pchip")
W_PK = 0.30                   # valley-to-peak distance
S_PK = 0.11                   # extra fall outboard of the peak (slope break that draws the peak line)

# body side: plan curve of the widest line and its height
Y_W = tab([
    (2.60, 0.780), (2.30, 0.845), (2.10, 0.884), (1.90, 0.916), (1.65, 0.937), (1.43, 0.943), (1.20, 0.938),
    (0.90, 0.917), (0.55, 0.896), (0.20, 0.890), (-0.30, 0.892), (-0.60, 0.902), (-0.90, 0.918), (-1.20, 0.936),
    (-1.50, 0.945), (-1.80, 0.9415), (-2.00, 0.932), (-2.20, 0.908), (-2.40, 0.868), (-2.60, 0.820),
])
Z_W = tab([(2.60, 0.560), (1.90, 0.640), (1.43, 0.700), (1.05, 0.745), (0.80, 0.773), (0.50, 0.785), (0.00, 0.800),
           (-0.50, 0.815), (-0.90, 0.820), (-1.43, 0.820), (-2.00, 0.810), (-2.60, 0.780)], "pchip")
C_UP = 0.20                   # barrel between the widest line and the shoulder line
# turn-under below the widest line
C_DN = tab([(2.60, 0.150), (1.90, 0.130), (1.43, 0.110), (1.05, 0.070), (0.60, 0.038), (-0.60, 0.038),
            (-1.05, 0.060), (-1.43, 0.090), (-1.80, 0.160), (-2.20, 0.240), (-2.60, 0.240)], "pchip")
# door hollow: concave waist between the light-catcher and the shoulder crease, dying into the haunch
D_H = tab([(1.45, 0.000), (1.25, 0.010), (1.06, 0.017), (0.60, 0.021), (0.00, 0.026), (-0.40, 0.031), (-0.70, 0.031),
           (-0.92, 0.020), (-1.08, 0.007), (-1.20, 0.000)], "pchip")
# lean of the surface above the shoulder line (dy/dz inward) and its curvature
S_U = tab([(2.60, 0.10), (1.43, 0.10), (1.05, 0.18), (0.70, 0.30), (0.30, 0.37), (-0.30, 0.37),
           (-0.80, 0.33), (-1.20, 0.22), (-1.43, 0.16), (-1.90, 0.16), (-2.60, 0.20)], "pchip")
C_U = tab([(2.60, 0.6), (1.43, 0.6), (0.70, 0.5), (0.00, 0.5), (-0.80, 0.7), (-1.43, 0.9), (-2.00, 0.9), (-2.60, 0.9)], "pchip")
# half height of the shoulder crease's blend zone: soft over the front wheel, crisp along the door,
# melting into the haunch
H_SH = tab([(2.60, 0.060), (1.43, 0.060), (1.10, 0.030), (0.85, 0.0035), (-0.62, 0.0035), (-0.95, 0.012),
            (-1.30, 0.045), (-2.60, 0.050)], "pchip")
# tuck-under below Z2 on the body side: slope of the undercut face and how far in it goes
S_1 = tab([(2.60, 1.20), (1.76, 1.20), (1.60, 0.80), (1.15, 0.45), (-1.15, 0.45), (-1.55, 0.80), (-1.66, 1.00), (-2.60, 1.00)], "pchip")
D_2 = tab([(2.60, 0.020), (1.95, 0.020), (1.78, 0.008), (1.45, 0.030), (1.12, 0.050), (0.00, 0.055), (-0.60, 0.050),
           (-1.12, 0.032), (-1.45, 0.020), (-1.62, 0.004), (-1.76, 0.012), (-1.95, 0.022), (-2.60, 0.026)], "pchip")
H_VALLEY = 0.020              # half height of the concave blend at the foot of the undercut

# crown radius between side and top (fender crown / belt / haunch / tail)
K_TOP = tab([(2.60, 0.085), (2.25, 0.085), (2.00, 0.095), (1.43, 0.120), (0.95, 0.075), (0.55, 0.040), (0.25, 0.036),
             (-0.50, 0.036), (-0.90, 0.075), (-1.43, 0.170), (-1.90, 0.150), (-2.30, 0.095), (-2.60, 0.070)], "pchip")
K_DUCK = 0.0055               # ducktail trailing-edge radius
K_PLAN_F = 0.12               # plan corner blend, front
K_PLAN_R = 0.10               # plan corner blend, rear

# front face. Centreline profile: the shelf prow at Z2 is the leading point; above it the face leans
# back (lamps, upper intake) into the bonnet's leading-edge roll; below it a short undercut, then
# the lower mask face tucking under to the splitter.
NOSE_TAN = 0.171              # lean of the upper face just above the shelf (dx/dz)
NOSE_CURV = 2.45              # ... and its curvature: 2.235 at z 0.66, 2.185 at z 0.72
NOSE_DZ = 0.20                # height above the shelf where that curve becomes a straight line
NOSE_UNDER = 1.20             # slope of the shelf's underside
X_NL = tab([(0.62, 2.262), (0.50, 2.257), (0.42, 2.252), (0.30, 2.240), (0.20, 2.222), (0.12, 2.203), (0.04, 2.180)])
A_F = tab([(0.10, 0.235), (0.30, 0.250), (0.55, 0.262), (0.70, 0.285), (0.85, 0.300)], "pchip")
C_F = tab([(0.10, 0.100), (0.30, 0.100), (0.55, 0.105), (0.70, 0.125), (0.85, 0.140)], "pchip")
PROW = 0.022                  # slight centre prow in plan
PROW_E = 0.07
# rear face, as "out" = -x on the centreline. Above the shelf crease at Z2: bumper top shelf, lamp
# band, undercut below the ducktail lip. Below it: a concave undercut (plate pocket), the lower
# bumper roll, then the tuck under to the valance and diffuser.
OUT_TU = tab([(0.66, 2.528), (0.70, 2.510), (0.74, 2.489), (0.78, 2.460), (0.82, 2.435), (0.87, 2.419), (0.93, 2.415),
              (0.98, 2.427), (1.02, 2.446), (1.05, 2.4530), (1.075, 2.4545), (1.10, 2.459), (1.16, 2.470)])
TAIL_UNDER = 1.00             # slope of the undercut below the shelf crease
TAIL_SHELF = 0.50             # slope of the bumper's top shelf where it reaches the crease
OUT_TL = tab([(0.74, 2.490), (0.66, 2.484), (0.60, 2.4825), (0.54, 2.490), (0.49, 2.5015), (0.445, 2.492), (0.40, 2.458),
              (0.36, 2.410), (0.30, 2.335), (0.24, 2.258), (0.16, 2.155), (0.08, 2.05)])
A_R = tab([(0.15, 0.150), (0.60, 0.175), (0.90, 0.185), (1.10, 0.190)], "pchip")
C_R = tab([(0.15, 0.230), (0.60, 0.220), (0.90, 0.215), (1.10, 0.215)], "pchip")
Y_PLAN = 0.93
# underside: flat floor, rising as a diffuser behind the rear axle; the rear corners are cut up
Z_FLOOR = tab([(2.32, 0.150), (2.20, 0.135), (2.00, 0.128), (1.00, 0.125), (-1.75, 0.125), (-2.00, 0.150),
               (-2.20, 0.205), (-2.33, 0.245), (-2.52, 0.300)], "pchip")
Z_CORNER = tab([(-1.60, 0.125), (-1.74, 0.200), (-1.86, 0.305), (-2.05, 0.335), (-2.60, 0.350)], "pchip")
Y_CORNER = (0.60, 0.76)       # the floor rises to Z_CORNER between these half widths

# greenhouse: glass base line in plan (continues forward as the bonnet shut line and rearward as
# the boot-lid shut line -> the inner shoulder loop "L4")
Y_GB = tab([
    (2.20, 0.570), (2.00, 0.640), (1.75, 0.682), (1.43, 0.710), (0.90, 0.752), (0.60, 0.785), (0.30, 0.818), (0.00, 0.829),
    (-0.40, 0.830), (-0.80, 0.815), (-1.20, 0.781), (-1.50, 0.745), (-1.80, 0.705), (-2.10, 0.668), (-2.45, 0.645),
])
T1 = 0.34                     # tumblehome at the belt (dy/dz)
T2 = 0.55                     # barrel of the side glass
Z_ROOF = tab([(0.40, 1.296), (0.05, 1.350), (-0.20, 1.377), (-0.50, 1.390), (-0.85, 1.386), (-1.20, 1.362),
              (-1.50, 1.322), (-1.80, 1.263), (-2.10, 1.185)])
E_ROOF = 0.030                # roof crown: z = Z_ROOF - E_ROOF*(|y|/0.6)^2.4
WS_RAKE = np.radians(30.0)    # windscreen from horizontal
WS_X0, WS_Z0 = 0.50, 0.975    # centreline touchdown on the cowl
WS_PLAN = 0.36                # plan sweep: x -= k*y^2
BL_RAKE = np.radians(20.5)    # backlight from horizontal
BL_X0, BL_Z0 = -1.45, 1.318
BL_PLAN = 0.25
K_RAIL = 0.050                # roof / side glass blend
K_AP = 0.065                  # windscreen / (side, roof) blend: A-pillar and header
K_CP = 0.095                  # backlight / (side, roof) blend: C-pillar and rear header
# fillet where the greenhouse meets the lower body
K_JOIN = tab([(0.90, 0.030), (0.50, 0.024), (0.15, 0.007), (-0.90, 0.007), (-1.25, 0.020), (-1.60, 0.055),
              (-1.95, 0.070), (-2.20, 0.050)], "pchip")

# seam line in plan: windscreen side edge -> roof seam -> backlight side edge (virtual on bonnet/deck)
Y_SEAM = tab([
    (2.10, 0.440), (1.43, 0.520), (0.90, 0.610), (0.55, 0.672), (0.40, 0.668), (0.10, 0.628), (-0.25, 0.598),
    (-0.60, 0.588), (-1.00, 0.578), (-1.35, 0.560), (-1.60, 0.552), (-1.85, 0.566), (-2.05, 0.590), (-2.45, 0.600),
])


def _rocker_amt(x):
    """1 between the arches, 0 at the bumpers; fades inside the arch zones."""
    return sstep(XF - 0.05, XF - 0.32, x) * sstep(XR + 0.05, XR + 0.32, x)


def floor_z(x, ya):
    """Underside height: Z_FLOOR on the centre, cut up behind the rear wheels."""
    zf = Z_FLOOR(x)
    return zf + np.maximum(Z_CORNER(x) - zf, 0.0) * sstep(Y_CORNER[0], Y_CORNER[1], ya)


class Form:
    """Evaluates the body's implicit function and its leaf fields (negative inside)."""

    # ---- lower body ----
    def main_side(self, x, z):
        """Barrel of the body side: widest at Z_W, turning under below it."""
        d = z - Z_W(x)
        return Y_W(x) - C_UP * np.square(np.maximum(d, 0.0)) - C_DN(x) * np.square(np.maximum(-d, 0.0))

    def side(self, x, z, z2=None, z3=None):
        """Body-side half width at height z (z2, z3: feature-line heights at the point)."""
        if z2 is None:
            z2 = Z2(x)
        if z3 is None:
            z3 = Z3(x)
        # concave waist between the light-catcher and the shoulder (zero value and slope on both lines)
        hh = np.maximum(0.5 * (z3 - z2), 0.02)
        t = np.clip((z - 0.5 * (z3 + z2)) / hh, -1.0, 1.0)
        main = self.main_side(x, z) - np.maximum(D_H(x), 0.0) * np.square(1.0 - t * t)
        ys = self.main_side(x, z3)
        dz = z - z3
        su = S_U(x)
        up = ys - su * dz - C_U(x) * np.square(np.maximum(dz, 0.0))
        w = smin(up, main, H_SH(x) * su)
        # tuck-under below z2: a crisp line, an undercut face, then a concave foot
        s1 = S_1(x)
        tuck = smin(s1 * (z2 - z), D_2(x), H_VALLEY * s1)
        return w - softplus(tuck, H_CREASE * s1)

    def top(self, x, ya):
        zb = Z_B(x)
        base = zb - E_B(x) * np.power(ya / 0.9, Q_B)
        # fender peak: rise from the bonnet valley to the peak line, then a slope break outboard
        ypk = Y_PK(x)
        rpk = np.maximum(R_PK(x), 0.0)
        u = np.clip((ya - (ypk - W_PK)) / W_PK, 0.0, 1.0)
        ridge = rpk * (u * u * u * (u * (u * 6.0 - 15.0) + 10.0))
        amt = np.clip(rpk / 0.012, 0.0, 1.0)
        base = base + ridge - amt * softplus(S_PK * (ya - ypk), 0.016 * S_PK)
        hd = DOME_H(x)
        yc = DOME_Y(x)
        plateau = zb + hd - 0.004 * np.square(ya / yc)
        wall = zb + hd - 0.004 - DOME_WALL * (ya - yc)
        dome = smin(plateau, wall, H_CREASE * DOME_WALL) - 0.05 * (1.0 - np.clip(hd / 0.004, 0.0, 1.0))
        return smax(base, dome, 0.012)

    def nose_x(self, z, z2):
        """Centreline nose profile: shelf prow at z2, lean-back above, undercut and lower face below."""
        dz = z - z2
        # the lean-back curve runs out into a straight line above the lamps, so that this face
        # never meets the rising bonnet a second time further back
        d1 = np.clip(dz, 0.0, NOSE_DZ)
        up = NOSE - NOSE_TAN * dz - NOSE_CURV * (d1 * d1 + 2.0 * NOSE_DZ * np.maximum(dz - NOSE_DZ, 0.0))
        under = NOSE + NOSE_UNDER * dz
        low = smax(under, X_NL(z), 0.016)
        return smin(up, low, H_CREASE * (NOSE_TAN + NOSE_UNDER))

    def front(self, ya, z, z2=None):
        if z2 is None:
            z2 = Z2(W_NOSE - BUT_W * np.clip(ya / Y_PV, 0.0, 1.0))
        prow = PROW * (np.sqrt(ya * ya + PROW_E * PROW_E) - PROW_E)
        return self.nose_x(z, z2) - A_F(z) * ya * ya - C_F(z) * np.power(ya / Y_PLAN, 6) - prow

    def front_dy(self, ya, z):
        return (-2.0 * A_F(z) * ya - 6.0 * C_F(z) / Y_PLAN * np.power(ya / Y_PLAN, 5)
                - PROW * ya / np.sqrt(ya * ya + PROW_E * PROW_E))

    def tail_out(self, z, z2):
        """Centreline tail profile as out = -x: shelf crease at z2, hollow and tuck below."""
        dz = z - z2
        # authored for a crease at 0.70; below the crease the shelf face is continued outward so
        # that the undercut / lower profile is the active (inner) one there
        up = np.where(dz < 0.0, -TAIL + TAIL_SHELF * (-dz), OUT_TU(z - (z2 - 0.70)))
        under = -TAIL + TAIL_UNDER * dz
        low = smax(under, OUT_TL(z), 0.020)
        return smin(up, low, H_CREASE * (TAIL_SHELF + TAIL_UNDER))

    def rear(self, ya, z, z2=None):
        if z2 is None:
            z2 = Z2(W_TAIL + BUT_W * np.clip(ya / Y_PV, 0.0, 1.0))
        return -self.tail_out(z, z2) + A_R(z) * ya * ya + C_R(z) * np.power(ya / Y_PLAN, 6)

    def rear_dy(self, ya, z):
        return 2.0 * A_R(z) * ya + 6.0 * C_R(z) / Y_PLAN * np.power(ya / Y_PLAN, 5)

    def k_top(self, x, ya):
        k = K_TOP(x)
        # crisp ducktail edge across the tail, round crown along the rear fenders
        edge = sstep(-2.20, -2.38, x) * sstep(0.80, 0.60, ya)
        return lerp(k, K_DUCK, edge)

    def lower(self, x, ya, z, w=None):
        if w is None:
            w = wrap_w(x, ya)
        z2 = Z2(w)
        z3 = Z3(w)
        a_side = ya - self.side(x, z, z2, z3)
        a_top = z - self.top(x, ya)
        a_front = (x - self.front(ya, z, z2)) / np.sqrt(1.0 + np.square(self.front_dy(ya, z)))
        a_rear = (self.rear(ya, z, z2) - x) / np.sqrt(1.0 + np.square(self.rear_dy(ya, z)))
        a = smax(a_side, a_front, K_PLAN_F)
        a = smax(a, a_rear, K_PLAN_R)
        a = smax(a, a_top, self.k_top(x, ya))
        a = smax(a, floor_z(x, ya) - z, 0.030)
        return a

    # ---- greenhouse ----
    def belt_z(self, x):
        """Shelf height at the glass base line."""
        return self.top(x, Y_GB(x))

    def gside(self, x, z):
        dz = z - self.belt_z(x)
        return Y_GB(x) - T1 * dz - T2 * dz * np.abs(dz)

    def roof(self, x, ya):
        return Z_ROOF(x) - E_ROOF * np.power(ya / 0.6, 2.4)

    def a_ws(self, x, ya, z):
        return ((x - WS_X0) + (z - WS_Z0) / np.tan(WS_RAKE) + WS_PLAN * ya * ya) * np.sin(WS_RAKE)

    def a_bl(self, x, ya, z):
        xs = BL_X0 - (BL_Z0 - z) / np.tan(BL_RAKE) + BL_PLAN * ya * ya
        return (xs - x) * np.sin(BL_RAKE)

    def g_side(self, x, ya, z):
        return (ya - self.gside(x, z)) * 0.93

    def g_roof(self, x, ya, z):
        return z - self.roof(x, ya)

    def green(self, x, ya, z):
        g = smax(self.g_side(x, ya, z), self.g_roof(x, ya, z), K_RAIL)
        g = smax(g, self.a_ws(x, ya, z), K_AP)
        g = smax(g, self.a_bl(x, ya, z), K_CP)
        # the greenhouse only exists above the shoulder: its base is buried 0.12 m inside the lower body
        g = smax(g, (Z_B(x) - 0.12) - z, 0.02)
        return g

    # ---- whole body ----
    def f(self, P):
        P = np.asarray(P, dtype=np.float64)
        x, y, z = P[..., 0], P[..., 1], P[..., 2]
        ya = np.abs(y)
        return smin(self.lower(x, ya, z), self.green(x, ya, z), K_JOIN(x))

    def f_lower(self, P):
        P = np.asarray(P, dtype=np.float64)
        return self.lower(P[..., 0], np.abs(P[..., 1]), P[..., 2])

    def f_green(self, P):
        P = np.asarray(P, dtype=np.float64)
        return self.green(P[..., 0], np.abs(P[..., 1]), P[..., 2])

    def grad(self, P, fn=None, h: float = 2e-4):
        fn = fn or self.f
        P = np.asarray(P, dtype=np.float64)
        g = np.empty_like(P)
        for a in range(3):
            d = np.zeros(3)
            d[a] = h
            g[..., a] = (fn(P + d) - fn(P - d)) / (2.0 * h)
        return g

    def normal(self, P, fn=None):
        g = self.grad(P, fn)
        n = np.linalg.norm(g, axis=-1, keepdims=True)
        return g / np.maximum(n, 1e-12)


FORM = Form()


class Ctx:
    """Lazily evaluated leaf fields at a set of points; clip regions are written against it."""

    def __init__(self, P):
        self.P = np.asarray(P, dtype=np.float64)
        self.x = self.P[..., 0]
        self.y = self.P[..., 1]
        self.z = self.P[..., 2]
        self.ya = np.abs(self.y)
        self._c = {}

    def _get(self, name):
        fm = FORM
        x, ya, z = self.x, self.ya, self.z
        if name == "w":
            return wrap_w(x, ya)
        if name == "z2":
            return Z2(self.w)
        if name == "z3":
            return Z3(self.w)
        if name == "a_side":
            return ya - fm.side(x, z, self.z2, self.z3)
        if name == "a_top":
            return z - fm.top(x, ya)
        if name == "a_front":
            return (x - fm.front(ya, z, self.z2)) / np.sqrt(1.0 + np.square(fm.front_dy(ya, z)))
        if name == "a_rear":
            return (fm.rear(ya, z, self.z2) - x) / np.sqrt(1.0 + np.square(fm.rear_dy(ya, z)))
        if name == "f_lower":
            return fm.lower(x, ya, z, self.w)
        if name == "f_green":
            return fm.green(x, ya, z)
        if name == "g_side":
            return fm.g_side(x, ya, z)
        if name == "g_roof":
            return fm.g_roof(x, ya, z)
        if name == "a_ws":
            return fm.a_ws(x, ya, z)
        if name == "a_bl":
            return fm.a_bl(x, ya, z)
        if name == "rf":
            return np.hypot(x - XF, z - ZW)
        if name == "rr":
            return np.hypot(x - XR, z - ZW)
        raise AttributeError(name)

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        c = self._c
        if name not in c:
            c[name] = self._get(name)
        return c[name]
