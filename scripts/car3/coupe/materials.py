"""Materials. The NAMES are the contract with the game (it swaps each for its own node material);
the Cycles node graphs make the stills look like real paint, carbon, rubber and glass.
flatten_for_gltf() rewires everything to plain PBR factors just before the glb is written.
"""
from __future__ import annotations

import math

import bpy

PAINT = (0.004, 0.045, 0.025, 1.0)          # deep metallic green (linear)
BRONZE = (0.330, 0.212, 0.098, 1.0)         # satin bronze-gold (linear), deliberately not yellow

# plain factors used for the glb (and as the starting point of every Cycles material)
SPEC = {
    # name:            base colour,                  metal, rough, extras
    "paint":        dict(base=PAINT, metallic=0.85, roughness=0.30, coat=1.0, coat_rough=0.03),
    "carbon":       dict(base=(0.010, 0.0105, 0.012, 1), metallic=0.0, roughness=0.40, coat=1.0, coat_rough=0.05),
    "glass":        dict(base=(0.020, 0.026, 0.025, 1), metallic=0.0, roughness=0.03, alpha=0.48),
    "wheel_gold":   dict(base=BRONZE, metallic=1.0, roughness=0.36, coat=0.25, coat_rough=0.18),
    "tyre":         dict(base=(0.014, 0.014, 0.015, 1), metallic=0.0, roughness=0.85),
    "light_front":  dict(base=(0.85, 0.88, 0.92, 1), metallic=0.0, roughness=0.2, emit=(0.86, 0.93, 1.0), emit_strength=22.0),
    "light_rear":   dict(base=(0.30, 0.004, 0.004, 1), metallic=0.0, roughness=0.25, emit=(1.0, 0.020, 0.008), emit_strength=7.0),
    "interior":     dict(base=(0.030, 0.030, 0.032, 1), metallic=0.0, roughness=0.78),
    "trim_black":   dict(base=(0.004, 0.004, 0.005, 1), metallic=0.0, roughness=0.22, coat=1.0, coat_rough=0.04),
    "brake_disc":   dict(base=(0.50, 0.50, 0.51, 1), metallic=1.0, roughness=0.32),
    "caliper":      dict(base=(0.720, 0.430, 0.020, 1), metallic=0.0, roughness=0.30, coat=1.0, coat_rough=0.05),
    # extras (kept by the game as loaded)
    "mirror":       dict(base=(0.90, 0.90, 0.90, 1), metallic=1.0, roughness=0.02),
    "screen":       dict(base=(0.004, 0.006, 0.006, 1), metallic=0.0, roughness=0.08, emit=(0.10, 0.32, 0.30), emit_strength=0.10),
    "lamp_lens":    dict(base=(0.90, 0.93, 0.95, 1), metallic=0.0, roughness=0.02, alpha=0.16),
    "lamp_chrome":  dict(base=(0.86, 0.87, 0.88, 1), metallic=1.0, roughness=0.10),
    "lamp_dark":    dict(base=(0.012, 0.012, 0.014, 1), metallic=0.5, roughness=0.35),
    "plastic_black": dict(base=(0.012, 0.012, 0.013, 1), metallic=0.0, roughness=0.62),
    "grille":       dict(base=(0.006, 0.006, 0.007, 1), metallic=0.0, roughness=0.45),
    "steel":        dict(base=(0.60, 0.58, 0.55, 1), metallic=1.0, roughness=0.16),
    "alu":          dict(base=(0.70, 0.71, 0.73, 1), metallic=1.0, roughness=0.30),
    "leather":      dict(base=(0.235, 0.098, 0.040, 1), metallic=0.0, roughness=0.52),
    "reflector_red": dict(base=(0.42, 0.008, 0.008, 1), metallic=0.0, roughness=0.18, coat=1.0, coat_rough=0.03),
    "underbody":    dict(base=(0.006, 0.006, 0.006, 1), metallic=0.0, roughness=0.9),
    "red_glass":    dict(base=(0.22, 0.003, 0.004, 1), metallic=0.0, roughness=0.05, coat=1.0, coat_rough=0.02),
    "lens_smoke":   dict(base=(0.030, 0.006, 0.006, 1), metallic=0.0, roughness=0.03, alpha=0.55),
}
ORDER = list(SPEC.keys())


def idx(name: str) -> int:
    return ORDER.index(name)


class NT:
    """Tiny helper to write node graphs as expressions."""

    def __init__(self, mat: bpy.types.Material):
        self.mat = mat
        self.nt = mat.node_tree
        self.bsdf = next(n for n in self.nt.nodes if n.type == "BSDF_PRINCIPLED")

    def new(self, kind: str, **props):
        n = self.nt.nodes.new(kind)
        for k, v in props.items():
            setattr(n, k, v)
        return n

    def _feed(self, sock, val):
        if val is None:
            return
        if hasattr(val, "is_output") or isinstance(val, bpy.types.NodeSocket):
            self.nt.links.new(val, sock)
        else:
            sock.default_value = val

    def math(self, op: str, a, b=None, c=None, clamp: bool = False):
        n = self.new("ShaderNodeMath", operation=op, use_clamp=clamp)
        self._feed(n.inputs[0], a)
        self._feed(n.inputs[1], b)
        self._feed(n.inputs[2], c)
        return n.outputs[0]

    def vmath(self, op: str, a, b=None, scale=None):
        n = self.new("ShaderNodeVectorMath", operation=op)
        self._feed(n.inputs[0], a)
        if b is not None:
            self._feed(n.inputs[1], b)
        if scale is not None:
            self._feed(n.inputs["Scale"], scale)
        return n.outputs["Value"] if op in ("LENGTH", "DOT_PRODUCT") else n.outputs["Vector"]

    def mixf(self, fac, a, b):
        n = self.new("ShaderNodeMix", data_type="FLOAT")
        self._feed(n.inputs["Factor"], fac)
        self._feed(n.inputs["A"], a)
        self._feed(n.inputs["B"], b)
        return n.outputs["Result"]

    def mixc(self, fac, a, b):
        n = self.new("ShaderNodeMix", data_type="RGBA")
        self._feed(n.inputs[0], fac)
        self._feed(n.inputs[6], a)
        self._feed(n.inputs[7], b)
        return n.outputs[2]

    def sep(self, vec):
        n = self.new("ShaderNodeSeparateXYZ")
        self.nt.links.new(vec, n.inputs[0])
        return n.outputs[0], n.outputs[1], n.outputs[2]

    def comb(self, x, y, z):
        n = self.new("ShaderNodeCombineXYZ")
        self._feed(n.inputs[0], x)
        self._feed(n.inputs[1], y)
        self._feed(n.inputs[2], z)
        return n.outputs[0]

    def set(self, name: str, val):
        self._feed(self.bsdf.inputs[name], val)


def _base(name: str) -> bpy.types.Material:
    spec = SPEC[name]
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    b = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(b.outputs[0], out.inputs[0])
    b.inputs["Base Color"].default_value = spec["base"]
    b.inputs["Metallic"].default_value = spec.get("metallic", 0.0)
    b.inputs["Roughness"].default_value = spec.get("roughness", 0.5)
    b.inputs["Coat Weight"].default_value = spec.get("coat", 0.0)
    b.inputs["Coat Roughness"].default_value = spec.get("coat_rough", 0.03)
    if "emit" in spec:
        b.inputs["Emission Color"].default_value = (*spec["emit"], 1.0)
        b.inputs["Emission Strength"].default_value = spec["emit_strength"]
    mat.diffuse_color = spec["base"]
    mat.roughness = spec.get("roughness", 0.5)
    mat.metallic = spec.get("metallic", 0.0)
    return mat


def _paint(mat):
    g = NT(mat)
    g.set("Metallic", 1.0)
    g.set("Roughness", 0.30)
    g.set("Coat Weight", 1.0)
    g.set("Coat Roughness", 0.025)
    g.set("Coat IOR", 1.5)
    tc = g.new("ShaderNodeTexCoord")
    geo = g.new("ShaderNodeNewGeometry")
    # metallic flakes: every 0.35 mm cell tilts the base-layer normal a little; the clear coat stays smooth
    vor = g.new("ShaderNodeTexVoronoi", voronoi_dimensions="3D", feature="F1")
    vor.inputs["Scale"].default_value = 2800.0
    g.nt.links.new(tc.outputs["Object"], vor.inputs["Vector"])
    rnd = g.vmath("SUBTRACT", vor.outputs["Color"], (0.5, 0.5, 0.5))
    tilt = g.vmath("SCALE", rnd, scale=0.34)
    nrm = g.vmath("NORMALIZE", g.vmath("ADD", geo.outputs["Normal"], tilt))
    g.set("Normal", nrm)
    g.set("Coat Normal", geo.outputs["Normal"])
    # colour travel: slightly lighter, yellower green toward the highlight flop
    lw = g.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.35
    col = g.mixc(lw.outputs["Facing"], (0.0065, 0.060, 0.030, 1.0), (0.0030, 0.034, 0.022, 1.0))
    g.set("Base Color", col)


def _carbon(mat, tow: float = 0.0030):
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    px, py, pz = g.sep(tc.outputs["Object"])
    nx, ny, nz = g.sep(tc.outputs["Normal"])
    ax, ay, az = g.math("ABSOLUTE", nx), g.math("ABSOLUTE", ny), g.math("ABSOLUTE", nz)
    sel_z = g.math("GREATER_THAN", az, g.math("MAXIMUM", ax, ay))
    sel_x = g.math("MULTIPLY", g.math("SUBTRACT", 1.0, sel_z), g.math("GREATER_THAN", ax, ay))
    u = g.mixf(sel_x, px, py)
    v = g.mixf(sel_z, pz, py)
    U = g.math("DIVIDE", u, tow)
    V = g.math("DIVIDE", v, tow)
    i = g.math("FLOOR", U)
    j = g.math("FLOOR", V)
    fu = g.math("FRACT", U)
    fv = g.math("FRACT", V)
    k = g.math("FLOORED_MODULO", g.math("ADD", i, j), 4.0)
    warp = g.math("LESS_THAN", k, 2.0)
    across = g.mixf(warp, fu, fv)
    bulge = g.math("SINE", g.math("MULTIPLY", across, math.pi))
    tone = g.mixf(warp, 0.62, 1.0)
    shade = g.math("MULTIPLY", tone, g.math("ADD", 0.50, g.math("MULTIPLY", bulge, 0.50)))
    col = g.mixc(shade, (0.0022, 0.0024, 0.0028, 1.0), (0.030, 0.031, 0.034, 1.0))
    g.set("Base Color", col)
    g.set("Roughness", g.mixf(warp, 0.46, 0.32))
    g.set("Metallic", 0.0)
    g.set("Specular IOR Level", 0.22)       # the fibres only glint; the gloss comes from the clear coat
    bump = g.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.55
    bump.inputs["Distance"].default_value = 0.00025
    g.nt.links.new(bulge, bump.inputs["Height"])
    g.set("Normal", bump.outputs["Normal"])
    geo = g.new("ShaderNodeNewGeometry")
    g.set("Coat Normal", geo.outputs["Normal"])
    g.set("Coat Weight", 1.0)
    g.set("Coat Roughness", 0.04)


def _glass(mat):
    g = NT(mat)
    g.set("Base Color", (0.58, 0.62, 0.61, 1.0))     # per interface; two interfaces -> ~36 % transmission
    g.set("Transmission Weight", 1.0)
    g.set("Roughness", 0.0)
    g.set("IOR", 1.5)
    g.set("Alpha", 1.0)


def _lens(mat):
    g = NT(mat)
    g.set("Base Color", (0.97, 0.98, 0.99, 1.0))
    g.set("Transmission Weight", 1.0)
    g.set("Roughness", 0.0)
    g.set("IOR", 1.49)


def _tyre(mat):
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    noise = g.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 900.0
    noise.inputs["Detail"].default_value = 3.0
    g.nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    bump = g.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.25
    bump.inputs["Distance"].default_value = 0.0002
    g.nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    g.set("Normal", bump.outputs["Normal"])
    g.set("Roughness", g.mixf(noise.outputs["Fac"], 0.78, 0.90))
    g.set("Specular IOR Level", 0.28)


def _disc(mat):
    g = NT(mat)
    g.set("Anisotropic", 0.6)
    tc = g.new("ShaderNodeTexCoord")
    x, y, z = g.sep(tc.outputs["Object"])
    r = g.math("SQRT", g.math("ADD", g.math("MULTIPLY", x, x), g.math("MULTIPLY", z, z)))
    rings = g.math("SINE", g.math("MULTIPLY", r, 5200.0))
    g.set("Roughness", g.math("ADD", 0.30, g.math("MULTIPLY", rings, 0.06)))
    tang = g.new("ShaderNodeTangent", direction_type="RADIAL", axis="Y")
    g.set("Tangent", tang.outputs["Tangent"])


def _leather(mat):
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    vor = g.new("ShaderNodeTexVoronoi", voronoi_dimensions="3D", feature="DISTANCE_TO_EDGE")
    vor.inputs["Scale"].default_value = 520.0
    g.nt.links.new(tc.outputs["Object"], vor.inputs["Vector"])
    bump = g.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.18
    bump.inputs["Distance"].default_value = 0.0004
    g.nt.links.new(vor.outputs["Distance"], bump.inputs["Height"])
    g.set("Normal", bump.outputs["Normal"])
    g.set("Sheen Weight", 0.25)


def _plastic(mat, scale=1400.0, strength=0.12):
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    noise = g.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    g.nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    bump = g.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = strength
    bump.inputs["Distance"].default_value = 0.0002
    g.nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    g.set("Normal", bump.outputs["Normal"])


def _wheel(mat):
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    noise = g.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 2600.0
    g.nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    g.set("Roughness", g.mixf(noise.outputs["Fac"], 0.30, 0.42))


def _grille(mat, cell: float = 0.011):
    """Diamond wire mesh for the intake backings: dark holes, slightly lighter wires."""
    g = NT(mat)
    tc = g.new("ShaderNodeTexCoord")
    px, py, pz = g.sep(tc.outputs["Object"])
    k = math.pi / cell
    # a horizontal axis that works on both the transverse faces (y) and the corner faces (x)
    h = g.math("ADD", py, g.math("MULTIPLY", px, 0.6))
    u = g.math("MULTIPLY", g.math("ADD", h, pz), k)
    v = g.math("MULTIPLY", g.math("SUBTRACT", h, pz), k)
    wire = g.math("MAXIMUM", g.math("ABSOLUTE", g.math("COSINE", u)), g.math("ABSOLUTE", g.math("COSINE", v)))
    mask = g.math("GREATER_THAN", wire, 0.90)
    g.set("Base Color", g.mixc(mask, (0.0012, 0.0012, 0.0014, 1.0), (0.030, 0.030, 0.033, 1.0)))
    g.set("Metallic", g.mixf(mask, 0.0, 0.6))
    g.set("Roughness", g.mixf(mask, 0.9, 0.38))
    bump = g.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.8
    bump.inputs["Distance"].default_value = 0.0015
    g.nt.links.new(wire, bump.inputs["Height"])
    g.set("Normal", bump.outputs["Normal"])


def build() -> dict:
    mats = {name: _base(name) for name in ORDER}
    _paint(mats["paint"])
    _carbon(mats["carbon"])
    _glass(mats["glass"])
    _lens(mats["lamp_lens"])
    _tyre(mats["tyre"])
    _disc(mats["brake_disc"])
    _leather(mats["leather"])
    _plastic(mats["plastic_black"])
    _plastic(mats["interior"], 900.0, 0.10)
    _plastic(mats["underbody"], 600.0, 0.2)
    _wheel(mats["wheel_gold"])
    _grille(mats["grille"])
    g = NT(mats["red_glass"])
    g.set("Transmission Weight", 0.6)
    g.set("Base Color", (0.75, 0.01, 0.012, 1.0))
    g = NT(mats["lens_smoke"])
    g.set("Transmission Weight", 1.0)
    g.set("Base Color", (0.62, 0.30, 0.30, 1.0))      # dark red-smoked cover
    g.set("Roughness", 0.0)
    g.set("IOR", 1.49)
    return mats


def mat_list(mats: dict) -> list:
    return [mats[n] for n in ORDER]


def flatten_for_gltf(mats: dict) -> None:
    """Replace every node graph with plain Principled factors so the glb carries honest PBR values."""
    for name, mat in mats.items():
        spec = SPEC[name]
        _base(name)
        b = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        if "alpha" in spec:
            b.inputs["Alpha"].default_value = spec["alpha"]
            try:
                mat.surface_render_method = "BLENDED"
            except Exception:
                pass
            try:
                mat.blend_method = "BLEND"
            except Exception:
                pass
        mat.use_backface_culling = name not in ("glass", "lamp_lens", "lens_smoke", "underbody", "grille", "interior")
