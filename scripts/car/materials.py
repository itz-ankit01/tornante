"""Blender materials for the Strada car.

The material NAMES are the contract with src/car/model.ts, which replaces each one with a
three.js node material (TSL). The Blender node setups exist so the Cycles previews look like the
game will, and so a generic glTF viewer still shows sensible PBR factors.
"""
from __future__ import annotations

import bpy

# Linear-space colours.
RACING_GREEN = (0.0040, 0.0400, 0.0230, 1.0)
GOLD = (0.62, 0.40, 0.13, 1.0)

ORDER = [
    "paint", "carbon", "trim_black", "wheel_gold", "light_front", "light_rear", "glass",
    "interior", "tyre", "brake_disc", "caliper", "mirror", "screen",
]


def _principled(mat: bpy.types.Material) -> bpy.types.Node:
    nt = mat.node_tree
    for n in nt.nodes:
        if n.type == "BSDF_PRINCIPLED":
            return n
    raise RuntimeError("no principled node")


def _set(node: bpy.types.Node, **values) -> None:
    for key, val in values.items():
        name = key.replace("_", " ")
        sock = node.inputs.get(name)
        if sock is None:
            raise KeyError(f"Principled BSDF has no input {name!r}")
        sock.default_value = val


def _new(name: str) -> tuple[bpy.types.Material, bpy.types.Node]:
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    if hasattr(mat, "use_nodes") and not mat.use_nodes:
        mat.use_nodes = True
    return mat, _principled(mat)


def _bump(mat: bpy.types.Material, height_socket, strength: float, distance: float, target: str = "Normal"):
    nt = mat.node_tree
    p = _principled(mat)
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = strength
    bump.inputs["Distance"].default_value = distance
    nt.links.new(height_socket, bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], p.inputs[target])
    return bump


def build_materials() -> dict[str, bpy.types.Material]:
    mats: dict[str, bpy.types.Material] = {}

    # --- paint: deep racing green, metallic base under a glossy clear coat with flakes ---
    m, p = _new("paint")
    _set(p, Base_Color=RACING_GREEN, Metallic=0.65, Roughness=0.34, Coat_Weight=1.0,
         Coat_Roughness=0.025, Coat_IOR=1.5)
    nt = m.node_tree
    tc = nt.nodes.new("ShaderNodeTexCoord")
    vor = nt.nodes.new("ShaderNodeTexVoronoi")
    vor.inputs["Scale"].default_value = 1800.0
    nt.links.new(tc.outputs["Object"], vor.inputs["Vector"])
    _bump(m, vor.outputs["Distance"], 0.18, 0.0004)
    mats["paint"] = m

    # --- carbon: dark 2x2 twill under clear coat (object-space checker approximates the weave) ---
    m, p = _new("carbon")
    _set(p, Base_Color=(0.012, 0.013, 0.015, 1.0), Metallic=0.0, Roughness=0.42, Coat_Weight=1.0,
         Coat_Roughness=0.04)
    nt = m.node_tree
    tc = nt.nodes.new("ShaderNodeTexCoord")
    chk = nt.nodes.new("ShaderNodeTexChecker")
    chk.inputs["Scale"].default_value = 260.0
    chk.inputs["Color1"].default_value = (0.006, 0.0065, 0.0075, 1.0)
    chk.inputs["Color2"].default_value = (0.018, 0.019, 0.021, 1.0)
    nt.links.new(tc.outputs["Object"], chk.inputs["Vector"])
    nt.links.new(chk.outputs["Color"], p.inputs["Base Color"])
    _bump(m, chk.outputs["Fac"], 0.08, 0.0008)
    mats["carbon"] = m

    m, p = _new("trim_black")
    _set(p, Base_Color=(0.004, 0.004, 0.005, 1.0), Metallic=0.0, Roughness=0.3, Coat_Weight=1.0,
         Coat_Roughness=0.03)
    mats["trim_black"] = m

    m, p = _new("wheel_gold")
    _set(p, Base_Color=GOLD, Metallic=1.0, Roughness=0.24, Coat_Weight=0.5, Coat_Roughness=0.06)
    mats["wheel_gold"] = m

    m, p = _new("light_front")
    _set(p, Base_Color=(0.8, 0.85, 0.9, 1.0), Roughness=0.1, Emission_Color=(0.85, 0.92, 1.0, 1.0),
         Emission_Strength=25.0)
    mats["light_front"] = m

    m, p = _new("light_rear")
    _set(p, Base_Color=(0.25, 0.0, 0.0, 1.0), Roughness=0.15, Emission_Color=(1.0, 0.012, 0.004, 1.0),
         Emission_Strength=5.0)
    mats["light_rear"] = m

    m, p = _new("glass")
    _set(p, Base_Color=(0.32, 0.38, 0.36, 1.0), Metallic=0.0, Roughness=0.0, IOR=1.5,
         Transmission_Weight=1.0)
    if p.inputs.get("Thin Wall") is not None:
        p.inputs["Thin Wall"].default_value = True
    mats["glass"] = m

    m, p = _new("interior")
    _set(p, Base_Color=(0.022, 0.022, 0.024, 1.0), Roughness=0.85, Sheen_Weight=0.4, Sheen_Roughness=0.4)
    mats["interior"] = m

    m, p = _new("tyre")
    _set(p, Base_Color=(0.014, 0.014, 0.015, 1.0), Roughness=0.9, Specular_IOR_Level=0.18)
    mats["tyre"] = m

    m, p = _new("brake_disc")
    _set(p, Base_Color=(0.30, 0.30, 0.31, 1.0), Metallic=1.0, Roughness=0.42)
    mats["brake_disc"] = m

    m, p = _new("caliper")
    _set(p, Base_Color=(0.015, 0.015, 0.016, 1.0), Metallic=0.3, Roughness=0.3, Coat_Weight=0.6,
         Coat_Roughness=0.08)
    mats["caliper"] = m

    m, p = _new("mirror")
    _set(p, Base_Color=(0.9, 0.9, 0.9, 1.0), Metallic=1.0, Roughness=0.02)
    mats["mirror"] = m

    m, p = _new("screen")
    _set(p, Base_Color=(0.01, 0.02, 0.015, 1.0), Roughness=0.08, Emission_Color=(0.35, 0.95, 0.65, 1.0),
         Emission_Strength=1.5)
    mats["screen"] = m

    return mats


def material_list(mats: dict[str, bpy.types.Material]) -> list[bpy.types.Material]:
    return [mats[n] for n in ORDER]


def idx(name: str) -> int:
    return ORDER.index(name)
