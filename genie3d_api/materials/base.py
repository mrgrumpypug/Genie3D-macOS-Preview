"""
base.py — Genie3D Dual Material Intelligence Provider Interface & Status Contract.

Defines truthful runtime states (`available`, `model_required`, `loading`,
`processing`, `unavailable`, `experimental`, `failed`) and the common base class
for optional postprocessing material providers operating on Hunyuan3D 2.1 meshes.
"""

from __future__ import annotations

from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Any, Callable, Dict, List, Optional
import trimesh


class MaterialProviderState(str, Enum):
    AVAILABLE = "available"
    MODEL_REQUIRED = "model_required"
    LOADING = "loading"
    PROCESSING = "processing"
    UNAVAILABLE = "unavailable"
    EXPERIMENTAL = "experimental"
    FAILED = "failed"


@dataclass
class MaterialProviderCapability:
    provider_id: str
    name: str
    state: MaterialProviderState
    experimental: bool
    execution_mode: str
    summary: str
    upstream_repo: str
    pinned_commit: str
    missing_requirements: List[str] = field(default_factory=list)
    vram_estimate_mb: int = 0
    ram_estimate_mb: int = 0
    learned_backend_ready: bool = False
    limitations: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        data = asdict(self)
        data["state"] = self.state.value
        data["available"] = self.state in (
            MaterialProviderState.AVAILABLE,
            MaterialProviderState.EXPERIMENTAL,
        )
        data["mode"] = self.execution_mode
        return data


@dataclass
class MaterialSlotSummary:
    slot_name: str
    semantic_class: str
    face_count: int
    vertex_count: int
    roughness: float
    metallic: float
    opacity: float = 1.0
    base_color_rgb: List[int] = field(default_factory=lambda: [180, 180, 180])


@dataclass
class MaterialProcessResult:
    provider_id: str
    succeeded: bool
    state: MaterialProviderState
    execution_mode: str
    mesh_or_scene: trimesh.Trimesh | trimesh.Scene
    message: str = ""
    slots: List[MaterialSlotSummary] = field(default_factory=list)
    maps_generated: List[str] = field(default_factory=list)
    diagnostics: Dict[str, Any] = field(default_factory=dict)

    @property
    def applied(self) -> bool:
        return self.succeeded

    @property
    def metadata(self) -> Dict[str, Any]:
        return self.diagnostics

    def to_dict(self) -> Dict[str, Any]:
        return self.to_report()

    def to_report(self) -> Dict[str, Any]:
        return {
            "provider_id": self.provider_id,
            "succeeded": self.succeeded,
            "applied": self.succeeded,
            "state": self.state.value,
            "execution_mode": self.execution_mode,
            "mode": self.execution_mode,
            "message": self.message,
            "slots": [asdict(s) for s in self.slots],
            "maps_generated": list(self.maps_generated),
            "diagnostics": dict(self.diagnostics),
            "metadata": dict(self.diagnostics),
        }


class BaseMaterialProvider:
    provider_id: str = "base"
    name: str = "Base Material Provider"

    def inspect_capability(self) -> MaterialProviderCapability:
        raise NotImplementedError

    def get_capability(self) -> MaterialProviderCapability:
        return self.inspect_capability()

    def process(
        self,
        mesh_or_scene: trimesh.Trimesh | trimesh.Scene,
        reference_image_path: Optional[str] = None,
        *,
        work_dir: Optional[str] = None,
        log: Callable[[str], None] = lambda _m: None,
        check_cancel: Callable[[], None] = lambda: None,
    ) -> MaterialProcessResult:
        raise NotImplementedError
