"""Body-in-white: cut every panel, pane, lens and trim strip out of the two master sheets."""
from __future__ import annotations

import math

import numpy as np

from . import form as F
from . import materials as M
from . import meshkit as K
from . import panels as P
from .sheet import Sheet


def coarse(sheet: Sheet, si: int = 3) -> Sheet:
    """Every si-th rib and a reduced set of rows (anchor rows are always kept)."""
    ni, nj = sheet.shape
    ii = sorted(set(list(range(0, ni, si)) + [ni - 1]))
    v = sheet.v
    jj = [j for j in range(nj) if abs(v[j] - round(v[j])) < 1e-9 or abs((v[j] * 3.0) - round(v[j] * 3.0)) < 0.26]
    jj = sorted(set(jj + [0, nj - 1]))
    return Sheet(sheet.name + "_coarse", sheet.P[np.ix_(ii, jj)], sheet.N[np.ix_(ii, jj)], sheet.v[jj], sheet.w[ii])


def recolor(m: K.Mesh, mat: str) -> K.Mesh:
    return K.Mesh(m.V, m.N, list(m.faces), m.cls, [M.idx(mat)] * len(m.faces))


class BodyBuilder:
    def __init__(self, wrap: Sheet, top: Sheet):
        self.wrap = wrap
        self.top = top
        self.cw = F.Ctx(wrap.P)
        self.ct = F.Ctx(top.P)
        self.parts: dict[str, K.Mesh] = {}
        self.glass: dict[str, K.Mesh] = {}        # glazing (canopy_glass node)
        self.skins: dict[str, K.Mesh] = {}        # outer skins kept for later detailing (lamps, intakes)

    # -- helpers --
    def cut(self, which: str, terms, mat: str, classifier=None) -> K.Mesh:
        sh, ctx = (self.wrap, self.cw) if which == "wrap" else (self.top, self.ct)
        return K.clip(sh, terms, mat=M.idx(mat), ctx=ctx, classifier=classifier)

    def finish(self, pieces, profiles=None, flange_mat=None) -> K.Mesh:
        m = K.symmetric(K.weld(K.concat(pieces)))
        if not len(m.V):
            return m
        prof = P.PROFILES if profiles is None else profiles
        return K.flange(m, prof, mat=None if flange_mat is None else M.idx(flange_mat))

    def add(self, name: str, mesh: K.Mesh) -> None:
        if len(mesh.V) and mesh.faces:
            self.parts[name] = K.compact(mesh)
        else:
            print("  panel %s is empty" % name)

    def pane(self, name: str, which: str, terms, classifier=None) -> K.Mesh:
        """Glazing as one skin (the game's glass is drawn double sided, so one layer per pane)."""
        outer = K.symmetric(K.weld(self.cut(which, terms, "glass", classifier)))
        if not len(outer.V):
            print("  pane %s is empty" % name)
            return outer
        self.glass[name] = K.compact(outer)
        self.skins[name] = outer
        return outer

    def lens(self, name: str, which: str, terms, mat: str, thick: float = 0.003, classifier=None) -> K.Mesh:
        """Lamp lens with thickness: outer skin, edge, inner skin. Returns the outer skin."""
        outer = K.symmetric(K.weld(self.cut(which, terms, mat, classifier)))
        if not len(outer.V):
            print("  lens %s is empty" % name)
            return outer
        prof = dict(r=0.0004, depth=thick)
        edge = K.flange(outer, {k: prof for k in (P.GLASS, P.LAMP, P.SEAL, P.LAMP_TOP, P.LAMP_LOW)})
        inner = K.offset(outer, thick + 0.0004)
        self.add(name, K.concat([edge, inner]))
        self.skins[name] = outer
        return outer

    # -- the car --
    def build(self) -> dict:
        Pn = P
        frame_terms = Pn.R_frame_wrap() + Pn.R_frame_top()

        # painted panels
        self.add("bonnet", self.finish([self.cut("top", Pn.R_bonnet(), "paint")]))
        self.add("front_bumper", self.finish([self.cut("wrap", Pn.R_front_bumper(), "paint")]))
        self.add("fender", self.finish([self.cut("wrap", Pn.R_fender(), "paint")]))
        self.add("door", self.finish([self.cut("wrap", Pn.R_door(), "paint")]))
        self.add("rear_bumper", self.finish([self.cut("wrap", Pn.R_rear_bumper(), "paint")]))
        self.add("bootlid", self.finish([self.cut("top", Pn.R_bootlid_top(), "paint"), self.cut("wrap", Pn.R_bootlid_tail(), "paint")]))
        self.add("frame", self.finish([self.cut("wrap", frame_terms, "paint"), self.cut("top", frame_terms, "paint")]))
        self.add("sill", self.finish([self.cut("wrap", Pn.R_sill(), "plastic_black")]))

        # door handle: a paddle standing 2 mm proud in a dark finger recess
        paddle = K.symmetric(K.weld(self.cut("wrap", Pn.R_handle(), "paint")))
        paddle = K.offset(paddle, -0.002, flip=False)
        self.add("handle", K.flange(paddle, {Pn.SHUT: dict(r=0.0010, depth=0.0045)}))
        hole = K.symmetric(K.weld(self.cut("wrap", [(-1, lambda c: Pn.handle(c, 0.0052))], "underbody")))
        self.add("handle_recess", K.offset(hole, 0.014, flip=False))

        # formed pockets in body colour: plate recess and fender gills (walls come from the flange)
        d = Pn.PROFILES[Pn.POCKET]
        inset = d["r"] + d["depth"] * math.sin(d["draft"])
        floor = K.symmetric(K.weld(self.cut("wrap", [(-1, lambda c: Pn.plate_pocket(c) + inset)], "paint")))
        self.skins["plate_floor"] = K.offset(floor, d["r"] + d["depth"] * math.cos(d["draft"]), flip=False)
        self.add("plate_floor", self.skins["plate_floor"])
        d = Pn.PROFILES[Pn.GILL]
        inset = d["r"] + d["depth"] * math.sin(d["draft"])
        floor = K.symmetric(K.weld(self.cut("wrap", [(-1, lambda c: Pn.gill(c) + inset)], "paint")))
        self.add("gill_floor", K.offset(floor, d["r"] + d["depth"] * math.cos(d["draft"]), flip=False))

        # carbon
        self.add("roof", self.finish([self.cut("top", [(Pn.SHUT, Pn.roof_panel)], "carbon")]))
        self.add("valance", self.finish([self.cut("wrap", Pn.R_valance(), "carbon")]))

        # glazing
        half = Pn.PILLAR_W / 2.0

        def sg_class(c):
            k = Pn.side_glass_class(c)
            return np.where(np.abs(np.abs(Pn.pillar_s(c)) - half) < 0.004, Pn.SEAL, k)

        ws = self.pane("glass_windscreen", "top", [(Pn.GLASS, Pn.windscreen)])
        bk = self.pane("glass_backlight", "top", [(Pn.GLASS, Pn.backlight)])
        gd = self.pane("glass_door", "top", [(Pn.GLASS, Pn.side_glass), (Pn.SEAL, lambda c: Pn.pillar_s(c) + half + 0.002)], classifier=sg_class)
        gq = self.pane("glass_quarter", "top", [(Pn.GLASS, Pn.side_glass), (Pn.SEAL, lambda c: half + 0.002 - Pn.pillar_s(c))], classifier=sg_class)
        # gloss-black B-pillar cover, flush with the glass
        gp = K.symmetric(K.weld(self.cut("top", [(Pn.GLASS, Pn.side_glass), (Pn.SEAL, lambda c: np.abs(Pn.pillar_s(c)) - (half - 0.002))],
                                         "trim_black", classifier=sg_class)))
        self.add("pillar_b", K.flange(gp, {k: dict(r=0.0004, depth=0.004) for k in (Pn.GLASS, Pn.GLASS_BOTTOM, Pn.SEAL)}))

        # black trim grown from the pane edges: window finisher, waist finisher, seals; cowl
        rub = M.idx("plastic_black")
        gloss = M.idx("trim_black")
        trims = []
        for pm in (gd, gp, gq):
            trims.append(K.ribbon(pm, [Pn.GLASS], [0.0010, 0.0045, 0.0095, Pn.DLO_W], gloss, cls_out=Pn.TRIM))
            trims.append(K.ribbon(pm, [Pn.GLASS_BOTTOM], [0.0010, 0.3, 0.65, 1.0], gloss, stop=Pn.seal_stop, max_len=0.030))
        for pm in (gd, gq):
            trims.append(K.ribbon(pm, [Pn.SEAL], [0.0004, 0.0018], rub))
        for pm in (ws, bk):
            trims.append(K.ribbon(pm, [Pn.GLASS], [0.0008, 0.0042], rub))
        self.add("window_trim", K.flange(K.concat(trims), {Pn.TRIM: dict(r=0.0015, depth=0.004)}))
        self.add("cowl", self.finish([self.cut("top", [(Pn.TRIM, Pn.cowl)], "plastic_black")]))
        # ceramic frit: black border printed on the inside of the glass
        frit = []
        for pm, wd in ((ws, 0.040), (bk, 0.036), (gd, 0.014), (gq, 0.014)):
            band = K.ribbon(pm, [Pn.GLASS, Pn.GLASS_BOTTOM, Pn.SEAL], [-0.0004, -wd * 0.34, -wd * 0.67, -wd], gloss)
            frit.append(K.offset(band, 0.0022, flip=False))
        self.add("frit", K.concat(frit))

        # lamp lenses (flush with the body)
        self.lens("lens_front", "wrap", Pn.R_lamp_front(), "lamp_lens", 0.003, classifier=Pn.lamp_front_class)
        self.lens("lens_rear_in", "wrap", Pn.R_lamp_rear_inner(), "lens_red", 0.003)
        self.lens("lens_rear_out", "wrap", Pn.R_lamp_rear_outer(), "lens_red", 0.003)
        return self.parts
