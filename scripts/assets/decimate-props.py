# Blender (headless) prop decimation for Strada's ground cover.
#   Blender -b -P scripts/assets/decimate-props.py -- <in.gltf> <out_dir> <target_triangles_per_mesh>
# Imports a Poly Haven glTF, collapses each mesh to about the target triangle count (UVs and
# normals kept), and exports glTF-separate geometry (+ placeholder textures that the asset
# script replaces). Node names, mesh names and material/image names are preserved.
import sys
import bpy

argv = sys.argv[sys.argv.index("--") + 1:]
src, out_dir, target = argv[0], argv[1], int(argv[2])

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)

for obj in list(bpy.context.scene.objects):
    if obj.type != "MESH":
        continue
    tris = sum(len(p.vertices) - 2 for p in obj.data.polygons)
    if tris <= target:
        continue
    mod = obj.modifiers.new("decimate", "DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = max(0.02, target / tris)
    mod.use_collapse_triangulate = True
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=mod.name)
    after = sum(len(p.vertices) - 2 for p in obj.data.polygons)
    print(f"[decimate] {obj.name}: {tris} -> {after}")

bpy.ops.export_scene.gltf(
    filepath=f"{out_dir}/decimated.gltf",
    export_format="GLTF_SEPARATE",
    export_texture_dir="textures",
    export_image_format="JPEG",
    export_yup=True,
    export_apply=True,
    export_normals=True,
    export_texcoords=True,
    export_materials="EXPORT",
)
print("[decimate] done")
