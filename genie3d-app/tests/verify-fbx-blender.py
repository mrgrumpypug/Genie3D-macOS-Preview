"""Optional DCC acceptance: run with Blender --background --python-exit-code 1 --python this_file."""
import json
from pathlib import Path

import bpy

source = Path(__file__).resolve().parents[1] / "src-tauri/target/native-fbx-test/output.fbx"
bpy.ops.wm.read_factory_settings(use_empty=True)
assert bpy.ops.import_scene.fbx(filepath=str(source)) == {"FINISHED"}
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
assert len(meshes) == 2
assert sum(len(o.data.polygons) for o in meshes) == 2
assert all(len(o.data.uv_layers) == 1 for o in meshes)
assert all(o.data.has_custom_normals for o in meshes)
assert any(len(o.data.color_attributes) == 1 for o in meshes)
for obj in meshes:
    # Centimeter file units must convert back into the original meter-sized placement.
    obj.data.update()
    bpy.context.view_layer.update()
    assert all(abs(a - b) < 1e-5 for a, b in zip(sorted(obj.dimensions), [0, 1, 2])), obj.dimensions[:]
images = list({node.image for obj in meshes for material in obj.data.materials for node in material.node_tree.nodes if node.type == "TEX_IMAGE" and node.image is not None})
assert images
for image in images:
    # Blender can instantiate separate images for color and alpha from one embedded PNG.
    assert image.size[:] == (1, 1), (image.name, image.size[:])
    assert all(abs(a - b) < 1e-5 for a, b in zip(image.pixels[:], [1, 0, 0, 1]))
materials = [obj.data.materials[0] for obj in meshes]
principled = [next(n for n in material.node_tree.nodes if n.type == "BSDF_PRINCIPLED") for material in materials]
def linear(channel):
    channel /= 255
    return channel / 12.92 if channel < 0.04045 else ((channel + 0.055) / 1.055) ** 2.4
expected = [linear(c) for c in [0x89, 0xAB, 0xCF]]
assert any(all(abs(a - b) < 1e-5 for a, b in zip(node.inputs["Base Color"].default_value[:3], expected)) for node in principled)
assert any(abs(node.inputs["Alpha"].default_value - 0.7) < 1e-5 for node in principled)
print("GENIE_FBX_BLENDER_PASS", json.dumps({"meshes": len(meshes), "triangles": 2, "image_size": list(images[0].size)}))
