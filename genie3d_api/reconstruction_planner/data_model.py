"""
data_model.py — Reconstruction-Optimized 2D Proposal Stage Data Models.

Defines structured view plans, camera strategies, and geometric object categories.
Keeps 3D presentation parameters decoupled from backend prompt formatting.
"""

from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Optional, Tuple, List, Dict, Any


class ObjectClass(str, Enum):
    VEHICLE_ELONGATED = "vehicle_elongated"
    HUMANOID_ARTICULATED = "humanoid_articulated"
    QUADRUPED_CREATURE = "quadruped_creature"
    ROTATIONAL_SYMMETRIC = "rotational_symmetric"
    THIN_PLANAR = "thin_planar"
    FRONT_DOMINANT = "front_dominant"
    ORGANIC_SCULPTURAL = "organic_sculptural"
    GENERIC = "generic"


class ViewMode(str, Enum):
    AUTO = "auto"
    FRONT = "front"
    SIDE = "side"
    THREE_QUARTER = "three_quarter"
    FRONT_THREE_QUARTER = "front_three_quarter"
    REAR_THREE_QUARTER = "rear_three_quarter"
    REAR = "rear"
    TOP = "top"


@dataclass
class CameraAngle:
    yaw_deg: float
    pitch_deg: float
    roll_deg: float = 0.0
    yaw_range: Tuple[float, float] = (25.0, 35.0)
    pitch_range: Tuple[float, float] = (5.0, 10.0)


@dataclass
class ReconstructionViewPlan:
    """
    Structured camera and presentation strategy for generating 2D proposals
    specifically optimized for single-image 3D reconstruction quality.
    """
    orientation: str = "three_quarter"
    yaw_deg: float = 30.0
    pitch_deg: float = 7.0
    roll_deg: float = 0.0
    yaw_range: Tuple[float, float] = (25.0, 35.0)
    pitch_range: Tuple[float, float] = (5.0, 10.0)

    framing: str = "full_object"
    projection_style: str = "low_perspective"
    subject_scale: float = 0.78

    object_class: str = ObjectClass.GENERIC.value
    symmetry: str = "bilateral"

    preserve_silhouette: bool = True
    preserve_extremities: bool = True

    occlusion_priority: str = "low"
    perspective_strength: str = "minimal"

    lighting_style: str = "neutral_studio"
    background_style: str = "neutral_plain"

    confidence: float = 1.0
    user_override: Optional[str] = None
    requested_view: str = "auto"
    intent_source: str = "automatic"
    reasoning_tags: List[str] = field(default_factory=list)
    rationale: str = ""
    compilation: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        """Convert view plan to serializable dictionary."""
        d = asdict(self)
        # Ensure tuples convert cleanly to lists for JSON serialization
        d["yaw_range"] = list(self.yaw_range)
        d["pitch_range"] = list(self.pitch_range)
        return d

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "ReconstructionViewPlan":
        """Instantiate view plan from dictionary."""
        payload = dict(data)
        if "yaw_range" in payload and isinstance(payload["yaw_range"], list):
            payload["yaw_range"] = tuple(payload["yaw_range"])
        if "pitch_range" in payload and isinstance(payload["pitch_range"], list):
            payload["pitch_range"] = tuple(payload["pitch_range"])
        return cls(**payload)
