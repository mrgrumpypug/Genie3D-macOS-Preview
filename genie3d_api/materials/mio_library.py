"""
mio_library.py — Physical PBR Material Property Library derived from MaterialSeg3D
(MIO.pkl / MIO++.pkl, commit 981d72eee2bc526b1c72fb37460445c59d25fd0e).

Maps MaterialSeg3D's physical (Roughness, Metallic) lookup values (originally stored
in 0..255 byte range in MIO.pkl / MIO++.pkl) into normalized glTF 2.0 PBR parameters
and named Blender/FBX material slot definitions for Genie3D's 9 semantic classes.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Tuple


@dataclass(frozen=True)
class SemanticMaterialSpec:
    semantic_class: str
    slot_name: str
    display_label: str
    mio_index: int
    roughness: float
    metallic: float
    opacity: float
    default_rgb: Tuple[int, int, int]
    specular_tint: float = 0.5

    @property
    def class_name(self) -> str:
        return self.semantic_class

    @property
    def fallback_rgb(self) -> Tuple[float, float, float]:
        return (
            self.default_rgb[0] / 255.0,
            self.default_rgb[1] / 255.0,
            self.default_rgb[2] / 255.0,
        )


# Verified upstream MIO.pkl / MIO++.pkl (Roughness_255, Metallic_255) tuples:
#   0: (255, 0)       -> R=1.00, M=0.00 (Background / Matte)
#   1: (51, 229.5)    -> R=0.20, M=0.90 (Bare / Polished Metal)
#   2: (51, 204)      -> R=0.20, M=0.80 (Painted Metal / Car Body)
#   3: (153, 0)       -> R=0.60, M=0.00 (Wood)
#   4: (0, 0)         -> R=0.00, M=0.00 (Glass / Glazing)
#   5: (153, 0)       -> R=0.60, M=0.00 (Plastic / Polymer)
#   6: (229.5, 0)     -> R=0.90, M=0.00 (Rubber / Tire)
#   7: (229.5, 0)     -> R=0.90, M=0.00 (Fabric / Textile)
#   8: (127.5, 0)     -> R=0.50, M=0.00 (Leather / Skin-like)
#  10: (178.5, 0)     -> R=0.70, M=0.00 (Organic / Fur / Foliage)
SEMANTIC_MATERIAL_SPECS: Dict[str, SemanticMaterialSpec] = {
    "metal": SemanticMaterialSpec(
        semantic_class="metal",
        slot_name="Mat_Metal",
        display_label="Metal",
        mio_index=1,
        roughness=round(51.0 / 255.0, 3),       # 0.200
        metallic=round(229.5 / 255.0, 3),       # 0.900
        opacity=1.0,
        default_rgb=(196, 202, 210),
        specular_tint=0.95,
    ),
    "painted_metal": SemanticMaterialSpec(
        semantic_class="painted_metal",
        slot_name="Mat_Painted_Metal",
        display_label="Painted Metal",
        mio_index=2,
        roughness=round(51.0 / 255.0, 3),       # 0.200
        metallic=round(204.0 / 255.0, 3),       # 0.800
        opacity=1.0,
        default_rgb=(190, 48, 48),
        specular_tint=0.85,
    ),
    "glass": SemanticMaterialSpec(
        semantic_class="glass",
        slot_name="Mat_Glass",
        display_label="Glass",
        mio_index=4,
        roughness=0.04,                         # Near-zero roughness for clear/tinted glazing
        metallic=0.0,
        opacity=0.45,
        default_rgb=(150, 205, 235),
        specular_tint=1.0,
    ),
    "rubber": SemanticMaterialSpec(
        semantic_class="rubber",
        slot_name="Mat_Rubber",
        display_label="Rubber",
        mio_index=6,
        roughness=round(229.5 / 255.0, 3),      # 0.900
        metallic=0.0,
        opacity=1.0,
        default_rgb=(36, 38, 42),
        specular_tint=0.12,
    ),
    "plastic": SemanticMaterialSpec(
        semantic_class="plastic",
        slot_name="Mat_Plastic",
        display_label="Plastic",
        mio_index=5,
        roughness=round(153.0 / 255.0, 3),      # 0.600
        metallic=0.0,
        opacity=1.0,
        default_rgb=(90, 96, 108),
        specular_tint=0.45,
    ),
    "wood": SemanticMaterialSpec(
        semantic_class="wood",
        slot_name="Mat_Wood",
        display_label="Wood",
        mio_index=3,
        roughness=round(153.0 / 255.0, 3),      # 0.600
        metallic=0.0,
        opacity=1.0,
        default_rgb=(142, 96, 56),
        specular_tint=0.30,
    ),
    "fabric": SemanticMaterialSpec(
        semantic_class="fabric",
        slot_name="Mat_Fabric",
        display_label="Fabric",
        mio_index=7,
        roughness=round(229.5 / 255.0, 3),      # 0.900
        metallic=0.0,
        opacity=1.0,
        default_rgb=(110, 118, 135),
        specular_tint=0.10,
    ),
    "skin": SemanticMaterialSpec(
        semantic_class="skin",
        slot_name="Mat_Skin",
        display_label="Skin",
        mio_index=8,
        roughness=0.58,
        metallic=0.0,
        opacity=1.0,
        default_rgb=(78, 58, 52),
        specular_tint=0.35,
    ),
    "fur": SemanticMaterialSpec(
        semantic_class="fur",
        slot_name="Mat_Fur",
        display_label="Fur / Hair",
        mio_index=10,
        roughness=0.86,
        metallic=0.0,
        opacity=1.0,
        default_rgb=(176, 128, 78),
        specular_tint=0.15,
    ),
    "unknown": SemanticMaterialSpec(
        semantic_class="unknown",
        slot_name="Mat_Unknown",
        display_label="Default Surface",
        mio_index=0,
        roughness=0.65,
        metallic=0.05,
        opacity=1.0,
        default_rgb=(156, 163, 175),
        specular_tint=0.30,
    ),
}

# Ordered list of semantic classes for integer label indexing (0..9)
SEMANTIC_CLASS_ORDER: Tuple[str, ...] = (
    "unknown",
    "metal",
    "painted_metal",
    "glass",
    "rubber",
    "plastic",
    "wood",
    "fabric",
    "skin",
    "fur",
)

CLASS_TO_ID: Dict[str, int] = {name: idx for idx, name in enumerate(SEMANTIC_CLASS_ORDER)}
ID_TO_CLASS: Dict[int, str] = {idx: name for idx, name in enumerate(SEMANTIC_CLASS_ORDER)}


def get_material_spec(semantic_class: str) -> SemanticMaterialSpec:
    return SEMANTIC_MATERIAL_SPECS.get(semantic_class, SEMANTIC_MATERIAL_SPECS["unknown"])


get_semantic_material_spec = get_material_spec
