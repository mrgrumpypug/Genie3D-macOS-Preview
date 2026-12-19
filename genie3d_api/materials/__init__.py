"""Dual Material Intelligence subsystem for Genie3D.

Exposes:
- `SupraTexMaterialProvider` (Toggle A: Advanced PBR)
- `ReconstructionProvider` (Toggle B: Semantic Materials; legacy classifier stays explicit)
- `get_material_capabilities()` for `/materials/capabilities`
- `run_material_intelligence_pipeline(...)` for `gen_runner.py`
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional, Tuple
from pathlib import Path
import os
import tempfile
import time
import trimesh

from .base import (
    BaseMaterialProvider,
    MaterialProcessResult,
    MaterialProviderCapability,
    MaterialProviderState,
    MaterialSlotSummary,
)
from .material_seg3d_provider import MaterialSeg3DProvider
from .reconstruction_provider import ReconstructionProvider
from .mio_library import SEMANTIC_CLASS_ORDER, SEMANTIC_MATERIAL_SPECS, get_semantic_material_spec
from .supra_tex_provider import SupraTexMaterialProvider

_SUPRA_PROVIDER: Optional[SupraTexMaterialProvider] = None
_MATSEG_PROVIDER: Optional[BaseMaterialProvider] = None


def get_supra_tex_provider() -> SupraTexMaterialProvider:
    global _SUPRA_PROVIDER
    if _SUPRA_PROVIDER is None:
        _SUPRA_PROVIDER = SupraTexMaterialProvider()
    return _SUPRA_PROVIDER


def get_material_seg3d_provider() -> BaseMaterialProvider:
    global _MATSEG_PROVIDER
    if _MATSEG_PROVIDER is None:
        _MATSEG_PROVIDER = ReconstructionProvider()
    return _MATSEG_PROVIDER


def get_material_capabilities() -> Dict[str, Any]:
    """Return runtime availability and capabilities for both material intelligence providers."""
    supra_cap = get_supra_tex_provider().get_capability()
    matseg_cap = get_material_seg3d_provider().get_capability()
    return {
        "advanced_pbr": supra_cap.to_dict(),
        "semantic_materials": matseg_cap.to_dict(),
    }


def require_trained_backends(*, advanced_pbr=False, semantic_materials=False):
    """Reject unavailable requested stages before spending time on geometry."""
    # Reconstruction already estimates full PBR. Do not require or run a second
    # unqualified PBR provider merely because an older project persisted both flags.
    reconstructing = semantic_materials and get_material_seg3d_provider().provider_id == 'reference_material_reconstruction'
    for requested, factory in ((advanced_pbr and not reconstructing, get_supra_tex_provider),
                               (semantic_materials, get_material_seg3d_provider)):
        if requested:
            capability = factory().get_capability()
            if not capability.learned_backend_ready:
                raise RuntimeError(f'{capability.name}: {capability.summary}')


def run_material_intelligence_pipeline(
    mesh_or_scene: trimesh.Trimesh | trimesh.Scene,
    reference_image_path: str,
    advanced_pbr: bool = False,
    semantic_materials: bool = False,
    work_dir: str = "",
    log: Optional[Callable[[str], None]] = None,
    check_cancel: Optional[Callable[[], None]] = None,
    calibrated_sources: Optional[list] = None,
    progress: Optional[Callable[[float], None]] = None,
) -> Tuple[trimesh.Trimesh | trimesh.Scene, Dict[str, Any]]:
    """Reconstruct editable appearance/PBR with a recoverable geometry checkpoint.

    Semantic Materials owns the complete reconstruction stage, including PBR when
    both old flags are selected. Advanced PBR alone retains its separately gated
    SUPRA provider. Explicit legacy classifier fixtures remain supported.
    """
    def _log(msg: str) -> None:
        if log is not None:
            log(msg)

    report: Dict[str, Any] = {
        "advanced_pbr_requested": bool(advanced_pbr),
        "semantic_materials_requested": bool(semantic_materials),
        "advanced_pbr": None,
        "semantic_materials": None,
    }

    current_obj: trimesh.Trimesh | trimesh.Scene = mesh_or_scene

    if (advanced_pbr or semantic_materials) and work_dir:
        # Preserve completed geometry before optional native/material work. The
        # fresh checkpoint is atomic; never overwrite a previous run's result.
        root = Path(work_dir)
        root.mkdir(parents=True, exist_ok=True)
        checkpoint = root / 'before-materials.glb'
        if not checkpoint.exists():
            if check_cancel:
                check_cancel()
            descriptor, temporary = tempfile.mkstemp(prefix='geometry-', suffix='.glb', dir=root)
            os.close(descriptor)
            try:
                current_obj.export(temporary, file_type='glb')
                # link publishes without replacing another writer's checkpoint.
                os.link(temporary, checkpoint)
            finally:
                Path(temporary).unlink(missing_ok=True)
            _log(f"[Materials] Geometry checkpoint saved: {checkpoint.name}.")

    started = time.monotonic()

    reconstructing = semantic_materials and get_material_seg3d_provider().provider_id == 'reference_material_reconstruction'
    if advanced_pbr and not reconstructing:
        if check_cancel:
            check_cancel()
        try:
            provider = get_supra_tex_provider()
            res = provider.process(
                current_obj,
                reference_image_path=reference_image_path,
                work_dir=work_dir,
                log=_log,
                check_cancel=check_cancel or (lambda: None),
            )
            if res.applied and res.mesh_or_scene is not None:
                current_obj = res.mesh_or_scene
            report["advanced_pbr"] = res.to_dict()
        except Exception as exc:
            if check_cancel:
                check_cancel()  # Never swallow the caller's cancellation as a material fallback.
            _log(f"Warning: Advanced PBR failed ({exc}); preserving existing mesh/texture.")
            report["advanced_pbr"] = {
                "provider_id": "supra_tex",
                "applied": False,
                "error": str(exc),
            }

    if semantic_materials:
        if check_cancel:
            check_cancel()
        try:
            provider = get_material_seg3d_provider()
            if reconstructing:
                from genie3d_api.segmentation import purge_all_segmentation_vram
                purge_all_segmentation_vram()
            res = provider.process(
                current_obj,
                reference_image_path=reference_image_path,
                work_dir=work_dir,
                log=_log,
                check_cancel=check_cancel or (lambda: None),
                **({'calibrated_sources': calibrated_sources, 'progress': progress} if reconstructing else {}),
            )
            if res.applied and res.mesh_or_scene is not None:
                current_obj = res.mesh_or_scene
            report["semantic_materials"] = res.to_dict()
        except Exception as exc:
            if check_cancel:
                check_cancel()
            _log(f"Warning: Semantic Materials failed ({exc}); preserving existing mesh/texture.")
            report["semantic_materials"] = {
                "provider_id": "reference_material_reconstruction" if reconstructing else "material_seg3d",
                "applied": False,
                "quality": "failed",
                "error": str(exc),
            }

    if reconstructing and advanced_pbr:
        semantic = report['semantic_materials'] or {}
        applied = bool(semantic.get('applied'))
        report['advanced_pbr'] = {'applied': applied, 'execution_mode': 'shared_reconstruction',
            'message': 'PBR estimated by the shared reconstruction stage.' if applied else 'Shared reconstruction did not complete.',
            **({'error': semantic['error']} if 'error' in semantic else {})}
    report['elapsed_seconds'] = round(time.monotonic() - started, 3)
    return current_obj, report


__all__ = [
    "BaseMaterialProvider",
    "MaterialProcessResult",
    "MaterialProviderCapability",
    "MaterialProviderState",
    "MaterialSlotSummary",
    "SupraTexMaterialProvider",
    "MaterialSeg3DProvider",
    "SEMANTIC_CLASS_ORDER",
    "SEMANTIC_MATERIAL_SPECS",
    "get_semantic_material_spec",
    "get_supra_tex_provider",
    "get_material_seg3d_provider",
    "get_material_capabilities",
    "run_material_intelligence_pipeline",
]
