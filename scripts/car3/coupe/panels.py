"""Shut lines, glass outlines, lamp and intake openings: every panel is a region of the master
surface, written as "all of these functions are negative" against form.Ctx leaf fields.

A region is a list of terms (edge_class, fn(ctx)); the edge class picks the flange that the cut
edge receives (panel gap, arch lip, glass rebate, intake duct, lamp rebate, pocket).
"""
from __future__ import annotations

import math

import numpy as np

from . import form as F
from .nmath import smax, tab
from .sheet import Z_VALLEY, ell4_front, ell4_rear

# edge classes
(SHUT, ARCH, GLASS, OPEN, LAMP, TRIM, FRAME_GLASS, GILL, OPEN_REAR, POCKET, GLASS_BOTTOM, SEAL, LAMP_TOP, LAMP_LOW,
 DUCT, OUTLET, HANDLE, SILL, PILLAR) = range(19)

HG = 0.0025            # half panel gap incl. the edge hem: 3.8 mm between the gap walls
GAP = 2.0 * HG
GLASS_GAP = 0.0045

# ---- shut-line geometry ----------------------------------------------------------------------
DOOR_BOTTOM = 0.266
PIV_F = (1.60, 0.35)           # plan pivot of the front wrap angle
PIV_R = (-1.75, 0.35)          # plan pivot of the rear wrap angle
R_WRAP = 0.65                  # metres per radian of wrap angle (to keep region functions metric)
PHI_LAMP_IN = math.radians(5.5)
PHI_LAMP_TIP = math.radians(57.0)
LID_Z = 0.808                  # boot lid / lamps over the rear bumper


def x_fd(z):                   # fender / door shut line (x as a function of height)
    return 0.635 - 0.05 * (z - 0.3)


def x_dq(z):                   # door / quarter shut line
    return -0.56 - 0.08 * (z - 0.25)


def phi_f(c):                  # wrap angle round the front corner: 0 = straight ahead of the pivot
    return np.arctan2(c.ya - PIV_F[1], c.x - PIV_F[0])


def phi_r(c):                  # wrap angle round the rear corner: 0 = straight behind the pivot
    return np.arctan2(c.ya - PIV_R[1], -(c.x - PIV_R[0]))


def plane_f(c, phi):           # > 0 behind the radial plane at wrap angle phi (front)
    return -math.sin(phi) * (c.x - PIV_F[0]) + math.cos(phi) * (c.ya - PIV_F[1])


def plane_r(c, phi):           # > 0 ahead of the radial plane at wrap angle phi (rear)
    return math.sin(phi) * (c.x - PIV_R[0]) + math.cos(phi) * (c.ya - PIV_R[1])


# bumper / fender split: from the lamp's lower outer corner down to the arch at 10 o'clock
BF_P0 = (1.965, 0.705)         # (x, z) at the lamp
BF_P1 = (1.700, 0.587)         # on the arch opening
BF_S = (BF_P0[1] - BF_P1[1]) / (BF_P0[0] - BF_P1[0])


def bf_line(c):                # < 0 below the split
    return ((c.z - BF_P1[1]) - BF_S * (c.x - BF_P1[0])) / math.hypot(1.0, BF_S)


# quarter / rear bumper split: from the tail lamp's lower front corner to the arch at 2 o'clock
QB_P0 = (-2.085, LID_Z)
QB_P1 = (-1.640, 0.640)
QB_S = (QB_P0[1] - QB_P1[1]) / (QB_P0[0] - QB_P1[0])


def qb_line(c):                # < 0 below the split
    return ((c.z - QB_P1[1]) - QB_S * (c.x - QB_P1[0])) / math.hypot(1.0, QB_S)


def arches(c):                 # > 0 inside either wheel opening
    return np.maximum(F.R_ARCH - c.rf, F.R_ARCH - c.rr)


def d_st(c):                   # > 0 on the body side, < 0 on the top / shelf, 0 on the crown apex
    return c.a_side - c.a_top


def l4f(c):
    return ell4_front(c.P)


def l4r(c):
    return ell4_rear(c.P)


def top_dom(c):                # < 0 where the lower body's top surface is the active face
    return np.maximum(c.a_side, c.a_front) - c.a_top


def outside_bonnet(c, gap):
    """< 0 for skin that is clear of the bonnet's outline (in plan) by `gap`; the underside, which
    passes below the bonnet, is always clear."""
    return np.where(c.z < 0.50, -1.0, gap - l4f(c))


def sm(k, *vals):
    """Smooth max of several arrays (rounded corners of a region)."""
    out = vals[0]
    for v in vals[1:]:
        out = smax(out, v, k)
    return out


# ---- lamp outlines ---------------------------------------------------------------------------
# headlamp: lower and upper edge heights over the wrap angle (radians); 97 mm tall beside the upper
# intake, tapering to a point on the fender flank at 57 degrees
_LAMP_LO = tab([(-0.2, 0.640), (0.10, 0.640), (0.35, 0.650), (0.60, 0.668), (0.85, 0.695), (0.995, 0.722), (1.3, 0.770)], "pchip")
_LAMP_HI = tab([(-0.2, 0.737), (0.10, 0.737), (0.45, 0.742), (0.75, 0.747), (0.90, 0.742), (0.995, 0.722), (1.3, 0.660)], "pchip")
LAMP_SLANT = 0.35              # the inner end leans: its top corner reaches furthest inboard


def lamp_front(c):
    """< 0 inside the headlamp lens outline."""
    ph = phi_f(c)
    inner = (PHI_LAMP_IN - ph) * R_WRAP + LAMP_SLANT * (0.737 - c.z)
    g = sm(0.014, _LAMP_LO(ph) - c.z, c.z - _LAMP_HI(ph), inner)
    return np.where(c.x > 1.78, g, 1.0)


def lamp_front_mid(ph):
    return 0.5 * (_LAMP_LO(ph) + _LAMP_HI(ph))


def lamp_front_class(c):
    """Upper / lower edge of the lens (the upper edge carries the light guide)."""
    ph = phi_f(c)
    return np.where(c.z > lamp_front_mid(ph), LAMP_TOP, LAMP_LOW)


# tail lamp: flat lower edge on the bumper line, upper edge rising outboard, wrapping the corner to a
# point on the haunch's flank; 70 mm tall inboard, 112 mm outboard
PHI_TAIL_IN = math.radians(1.0)
PHI_TAIL_TIP = math.radians(60.0)
_TAIL_LO = tab([(-0.3, 0.8125), (0.95, 0.8125), (1.047, 0.826), (1.3, 0.90)], "pchip")
_TAIL_HI = tab([(-0.3, 0.880), (0.02, 0.882), (0.30, 0.905), (0.55, 0.922), (0.78, 0.918), (0.93, 0.888), (1.047, 0.826), (1.3, 0.70)], "pchip")


def lamp_rear(c):
    """< 0 inside a tail-lamp lens outline."""
    ph = phi_r(c)
    g = sm(0.012, _TAIL_LO(ph) - c.z, c.z - _TAIL_HI(ph), (PHI_TAIL_IN - ph) * R_WRAP)
    return np.where(c.x < -1.85, g, 1.0)


def lamp_rear_mid(ph):
    return 0.5 * (_TAIL_LO(ph) + _TAIL_HI(ph))


# ---- front openings --------------------------------------------------------------------------
UP_Z0, UP_Z1 = 0.588, 0.668    # upper intake: one wide low trapezoid between the lamps
UP_Y0, UP_Y1 = 0.330, 0.372    # half width at the bottom / top edge


def intake_upper(c):
    side = c.ya - (UP_Y0 + (UP_Y1 - UP_Y0) * (c.z - UP_Z0) / (UP_Z1 - UP_Z0))
    g = sm(0.014, UP_Z0 - c.z, c.z - UP_Z1, side * 0.9)
    return np.where(c.x > 1.9, g, 1.0)


MASK_Z0, MASK_Z1 = 0.212, 0.506      # centre intake of the lower mask
MASK_Y = 0.400
STRUT = 0.095                        # body-colour struts between the three openings


def mask_side(z):
    """Half width of the centre intake at height z (a shallow hexagon)."""
    return MASK_Y - 0.22 * np.abs(z - 0.385)


def intake_centre(c):
    g = sm(0.030, MASK_Z0 - c.z, c.z - MASK_Z1, (c.ya - mask_side(c.z)) * 0.97)
    return np.where(c.x > 1.9, g, 1.0)


def intake_outer(c):
    """Brake-duct intake under the shelf at each corner: tall inboard, tapering outboard."""
    inner = (mask_side(c.z) + STRUT) - c.ya
    top = c.z - (c.z2 - 0.040)
    bottom = (0.232 + 0.42 * np.maximum(c.ya - 0.56, 0.0)) - c.z
    outer = c.ya - 0.815
    g = sm(0.022, inner * 0.97, top, bottom * 0.93, outer)
    return np.where(c.x > 1.85, g, 1.0)


def front_ducts(c):
    """< 0 inside any front opening."""
    return np.minimum(np.minimum(intake_upper(c), intake_centre(c)), intake_outer(c))


def gill(c):
    """Side gill behind the front arch: a slim pocket leaning with the arch."""
    xs = c.x + 0.40 * (c.z - 0.640)
    g = sm(0.012, np.abs(xs - 0.925) - 0.082, np.abs(c.z - 0.640) - 0.050)
    return np.where((c.ya > 0.6) & (c.x > 0.6) & (c.x < 1.25), g, 1.0)


# ---- rear openings ---------------------------------------------------------------------------
OUTLET_Y = 0.800


def rear_outlet(c):
    """Slim vertical outlet at each rear corner, under the bumper shelf (it holds the reflector)."""
    yc = OUTLET_Y - 0.05 * (c.z - 0.55)
    g = sm(0.012, np.abs(c.ya - yc) - 0.024, 0.452 - c.z, c.z - (c.z2 - 0.050))
    return np.where(c.x < -2.0, g, 1.0)


PLATE_HW, PLATE_ZC, PLATE_HH = 0.270, 0.595, 0.065


def plate_pocket(c):
    g = sm(0.014, c.ya - PLATE_HW, np.abs(c.z - PLATE_ZC) - PLATE_HH)
    return np.where(c.x < -2.2, g, 1.0)


EXHAUST_Y = (0.415, 0.535)
EXHAUST_Z = 0.330
EXHAUST_R = 0.050


def exhaust_holes(c):
    g = np.minimum(np.hypot(c.ya - EXHAUST_Y[0], c.z - EXHAUST_Z), np.hypot(c.ya - EXHAUST_Y[1], c.z - EXHAUST_Z)) - (EXHAUST_R + 0.011)
    return np.where(c.x < -2.1, g, 1.0)


VALANCE_Z, VALANCE_Y = 0.468, 0.760


def valance(c):
    """Carbon valance: lower centre of the tail (exhausts, diffuser), inside a body-colour frame."""
    g = sm(0.045, c.z - VALANCE_Z, c.ya - VALANCE_Y)
    return np.where(c.x < -2.0, g, 1.0)


HANDLE_X, HANDLE_L, HANDLE_H = -0.385, 0.190, 0.028


def handle_z(x):
    return F.Z3(x) + 0.038


def handle(c, grow=0.0):
    """Flush door handle paddle, on the shoulder just above the crease."""
    g = sm(0.008, np.abs(c.x - HANDLE_X) - (HANDLE_L / 2 + grow), np.abs(c.z - handle_z(c.x)) - (HANDLE_H / 2 + grow))
    return np.where((c.ya > 0.6) & (np.abs(c.x - HANDLE_X) < 0.2), g, 1.0)


# ---- glazing ---------------------------------------------------------------------------------
# Pane edges are measured in metres along the surface from the blend between two greenhouse faces:
# (leaf difference) / (rate of that difference per metre of arc).
def ws_top(c):                 # + on the windscreen side of the header
    return (c.a_ws - c.g_roof) / 0.44


def ws_side(c):                # + on the windscreen side of the A-pillar
    return (c.a_ws - c.g_side) / 1.25


def bl_top(c):                 # + on the backlight side of the rear header
    return (c.a_bl - c.g_roof) / 0.24


def bl_side(c):                # + on the backlight side of the C-pillar
    return (c.a_bl - c.g_side) / 1.20


def rail(c):                   # + on the side-glass side of the cant rail
    return c.g_side - c.g_roof


def windscreen(c):
    return sm(0.035, 0.006 - ws_top(c), 0.034 - ws_side(c), 0.017 - c.f_lower / 0.38)


def backlight(c):
    return sm(0.035, 0.006 - bl_top(c), 0.030 - bl_side(c), 0.026 - c.f_lower / 0.37)


SG_TOP, SG_FRONT, SG_BOTTOM = 0.030, 0.060, 0.010
QG_TIP_X = -1.150              # the quarter glass ends in a rounded tip at the belt
QG_RAKE = math.radians(57.0)   # its trailing edge leans forward by this angle from the horizontal
QG_TIP_Z = float(F.FORM.belt_z(np.array([QG_TIP_X]))[0])


def sg_trail(c):               # > 0 behind the quarter glass's trailing edge
    return ((QG_TIP_X + (c.z - QG_TIP_Z) / math.tan(QG_RAKE)) - c.x) * math.sin(QG_RAKE)


def side_glass(c, grow=0.0):
    """The whole side window opening (door glass + B-pillar cover + quarter glass)."""
    return sm(0.040, SG_TOP - grow - rail(c), SG_FRONT - grow + ws_side(c), sg_trail(c) - grow, SG_BOTTOM - c.f_lower / 0.94)


def side_glass_class(c):
    """Edge class of a cut vertex on the side glass: its bottom edge carries the waist finisher."""
    bottom = SG_BOTTOM - c.f_lower / 0.94
    others = np.maximum.reduce([SG_TOP - rail(c), SG_FRONT + ws_side(c), sg_trail(c)])
    return np.where(bottom > others, GLASS_BOTTOM, GLASS)


PILLAR_X, PILLAR_W = -0.648, 0.070


def pillar_s(c):               # signed distance behind the B-pillar cover's centre line
    return (PILLAR_X - 0.05 * (c.z - 1.0)) - c.x


def roof_panel(c):
    return sm(0.03, rail(c) + 0.046, ws_top(c) + 0.003, bl_top(c) + 0.003, 0.05 - c.f_lower)


def _shelf_side(c):
    """> 0 once a lower-body point has passed over the belt crown onto the body side."""
    return np.where(c.f_lower < 0.003, d_st(c) - 0.004, -1.0)


SEAL_OUT = 0.005               # how far the waist finisher runs out onto the shelf from the glass plane


def base_seal(c):
    """Waist-finisher zone: the glass plane below the pane and the first millimetres of shelf."""
    return np.maximum.reduce([c.g_side - SEAL_OUT, _shelf_side(c), c.f_lower / 0.94 - (SG_BOTTOM - 0.002),
                              (SG_FRONT - 0.012) + ws_side(c), sg_trail(c) - 0.012])


def seal_stop(c):
    """> 0 where a strip marching down from the pane must end (1 mm inside the zone edge)."""
    return np.maximum(c.g_side - SEAL_OUT, _shelf_side(c)) + 0.001


DLO_W = 0.0135                 # gloss-black finisher round the side window opening


def dlo_trim(c):
    """Zone of the window finisher: the side-glass outline grown by its width (not downward)."""
    g = DLO_W + 0.0015
    return sm(0.040, SG_TOP - g - rail(c), SG_FRONT - g + ws_side(c), sg_trail(c) - g, SG_BOTTOM - 0.004 - c.f_lower / 0.94)


COWL_W = 0.015                # bonnet trailing edge to the windscreen plane (measured normal to the glass)


def cowl(c):
    """Black cowl panel: from the bonnet's trailing edge up to the windscreen's lower edge."""
    return np.maximum.reduce([c.a_ws - COWL_W, -0.004 - c.a_ws, l4f(c) + HG, c.f_lower - 0.0045, 0.2 - c.x])


X_FT = 0.405                   # the fender's top runs back along the bonnet edge to the A-pillar foot


def fender_rear(c):
    """< 0 on the fender side of the fender / door split (side: x_fd; top strip: back to X_FT)."""
    a = HG - (c.x - x_fd(c.z))
    b = np.maximum(HG - (c.x - X_FT), d_st(c) - (0.006 - GAP))
    return np.minimum(a, b)


# ---- body panels -----------------------------------------------------------------------------
def R_bonnet():
    return [(SHUT, lambda c: l4f(c) + HG), (SHUT, lambda c: COWL_W + HG - c.a_ws)]


def lid_tail(c):
    """< 0 on the boot lid's part of the tail face: between its side shut lines, above the bumper."""
    return np.maximum(l4r(c), LID_Z - c.z)


def R_bootlid_top():
    return [(SHUT, lambda c: l4r(c) + HG), (SHUT, lambda c: 0.012 - c.a_bl), (SHUT, lambda c: c.x + 1.9)]


def R_bootlid_tail():
    return [(SHUT, lambda c: lid_tail(c) + HG), (SHUT, lambda c: c.x + 2.2), (LAMP, lambda c: GLASS_GAP - lamp_rear(c))]


def front_bumper_zone(c):      # < 0 on the bumper cover side of the bumper / fender split
    return np.minimum(bf_line(c), plane_f(c, PHI_LAMP_TIP))


def rear_bumper_zone(c):       # < 0 on the rear bumper side of the quarter / bumper split
    return np.maximum(qb_line(c), c.z - LID_Z)     # below the lamps and lid, and below the diagonal to the arch


def R_front_bumper():
    return [
        (SHUT, lambda c: front_bumper_zone(c) + HG),
        (SHUT, lambda c: outside_bonnet(c, HG)),
        (SHUT, lambda c: 1.60 - c.x),
        (ARCH, arches),
        (LAMP, lambda c: GLASS_GAP - lamp_front(c)),
        (DUCT, lambda c: -front_ducts(c)),
    ]


def R_fender():
    return [
        (SHUT, lambda c: HG - front_bumper_zone(c)),
        (SHUT, fender_rear),
        (SHUT, lambda c: outside_bonnet(c, HG)),
        (ARCH, arches),
        (LAMP, lambda c: GLASS_GAP - lamp_front(c)),
        (GILL, lambda c: -gill(c)),
        (SILL, lambda c: Z_VALLEY - c.z),
    ]


def door_top(c):
    """Door upper edge: the waist finisher along the glass; ahead of the A-pillar foot the belt crown."""
    top = np.maximum(0.0035 - base_seal(c), np.where(c.x > X_FT - HG, 0.006 - d_st(c), -1.0))
    return np.maximum(top, c.f_lower - 0.006)      # the door is lower-body skin only


def door_outline(c):
    """Front, rear and bottom edges of the door with 28 mm corner radii."""
    return sm(0.028, (c.x - x_fd(c.z)) + HG, HG - (c.x - x_dq(c.z)), DOOR_BOTTOM + HG - c.z)


def R_door():
    return [
        (SHUT, door_outline),
        (TRIM, door_top),
        (HANDLE, lambda c: -handle(c, 0.004)),
    ]


def R_handle():
    return [(SHUT, handle)]


def R_rear_bumper():
    return [
        (SHUT, lambda c: rear_bumper_zone(c) + HG),
        (SHUT, lambda c: c.x + 1.60),
        (ARCH, arches),
        (LAMP, lambda c: GLASS_GAP - lamp_rear(c)),
        (SHUT, lambda c: GAP - valance(c)),
        (POCKET, lambda c: -plate_pocket(c)),
        (OUTLET, lambda c: -rear_outlet(c)),
    ]


def R_valance():
    return [(SHUT, valance), (OPEN_REAR, lambda c: -exhaust_holes(c)), (ARCH, arches)]


def R_lamp_front():
    return [(LAMP, lamp_front), (LAMP, lambda c: outside_bonnet(c, GLASS_GAP)), (LAMP, lambda c: 1.78 - c.x)]


def R_lamp_rear_inner():       # the part carried by the boot lid
    return [(LAMP, lamp_rear), (LAMP, lambda c: c.x + 1.85), (SEAL, lambda c: l4r(c) + HG)]


def R_lamp_rear_outer():       # the part on the body
    return [(LAMP, lamp_rear), (LAMP, lambda c: c.x + 1.85), (SEAL, lambda c: HG - l4r(c))]


def invert(fn, gap, cls):
    return (cls, lambda c, fn=fn, gap=gap: gap - fn(c))


def region_max(region):
    def g(c):
        return np.maximum.reduce([np.broadcast_to(np.asarray(fn(c), dtype=np.float64), c.x.shape) for _, fn in region])
    return g


def rocker(c):
    """> 0 between the wheel arches (where the black sill takes over below the valley line)."""
    return np.minimum(c.x - (F.XR + 0.20), (F.XF - 0.20) - c.x)


def sill(c):
    """< 0 on the black sill: the skin below the valley line between the arches."""
    return np.maximum(c.z - Z_VALLEY, -rocker(c))


def R_sill():
    return [(SILL, sill), (ARCH, arches)]


def R_frame_wrap():
    """Body side frame on the WRAP sheet: rear quarters, tail corners, the strips no other panel owns."""
    return [
        invert(region_max(R_front_bumper()[:3]), GAP, SHUT),
        invert(region_max(R_fender()[:3]), GAP, SHUT),
        invert(region_max(R_door()[:2]), GAP, SHUT),
        invert(region_max(R_rear_bumper()[:2]), GAP, SHUT),
        invert(region_max(R_bootlid_tail()[:2]), GAP, SHUT),
        invert(lamp_rear, GLASS_GAP, LAMP),
        invert(valance, GAP, SHUT),
        invert(base_seal, 0.0035, TRIM),
        invert(sill, 0.0, SILL),
        (ARCH, arches),
    ]


def R_frame_top():
    """Pillars, cant rails, header and deck strips on the TOP sheet."""
    return [
        invert(region_max(R_bonnet()), GAP, SHUT),
        invert(region_max(R_bootlid_top()), GAP, SHUT),
        invert(windscreen, GLASS_GAP, FRAME_GLASS),
        invert(backlight, GLASS_GAP, FRAME_GLASS),
        invert(dlo_trim, 0.0030, TRIM),
        invert(roof_panel, 0.0060, SHUT),
        invert(base_seal, 0.0035, TRIM),
        invert(cowl, 0.0035, TRIM),
    ]


# flange profiles per edge class
PROFILES = {
    SHUT: dict(r=0.0006, bend=0.55, ret=0.0016, depth=0.014, wall_mat="underbody"),   # tight hem, painted edge, dark gap
    HANDLE: dict(r=0.0006, bend=0.55, ret=0.0012, depth=0.014, wall_mat="underbody"),
    ARCH: dict(r=0.0025, ret=0.009, depth=0.034, wall_mat="plastic_black"),          # rolled lip, then the liner
    SILL: dict(r=0.0006, bend=0.55, ret=0.0, depth=0.006, wall_mat="underbody"),
    GLASS: dict(r=0.0, depth=0.0045),
    GLASS_BOTTOM: dict(r=0.0, depth=0.0045),
    OPEN: dict(r=0.0015, depth=0.008),
    DUCT: dict(r=0.0070, ret=0.006, depth=0.050, dir=(-1.0, 0.0, 0.0), wall_mat="trim_black"),   # lip rolled inward
    OUTLET: dict(r=0.0040, ret=0.003, depth=0.048, dir=(1.0, 0.0, 0.0), wall_mat="trim_black"),
    GILL: dict(r=0.0030, depth=0.0135, draft=math.radians(24.0)),
    OPEN_REAR: dict(r=0.0030, depth=0.050, dir=(1.0, 0.0, 0.0), mat="plastic_black"),
    POCKET: dict(r=0.0040, depth=0.030, dir=(1.0, 0.0, 0.0), draft=math.radians(20.0)),
    LAMP: dict(r=0.0008, bend=0.55, depth=0.010),
    LAMP_TOP: dict(r=0.0008, bend=0.55, depth=0.010),
    LAMP_LOW: dict(r=0.0008, bend=0.55, depth=0.010),
    SEAL: dict(r=0.0006, bend=0.55, depth=0.010),
    TRIM: dict(r=0.0008, depth=0.006),
    FRAME_GLASS: dict(r=0.0010, depth=0.009),
}
