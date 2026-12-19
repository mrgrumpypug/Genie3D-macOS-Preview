"""Semantic Materials v2: reconstruct appearance rather than recoloring class slots."""
from __future__ import annotations

from .base import BaseMaterialProvider, MaterialProcessResult, MaterialProviderCapability, MaterialProviderState


class ReconstructionProvider(BaseMaterialProvider):
    provider_id = 'reference_material_reconstruction'

    def get_capability(self):
        from .supermat_runtime import inspect_installation, SOURCE_REVISION
        installed = inspect_installation() is not None
        return MaterialProviderCapability(provider_id=self.provider_id, name='Semantic Materials',
            state=MaterialProviderState.EXPERIMENTAL if installed else MaterialProviderState.MODEL_REQUIRED,
            experimental=True, execution_mode='reference_reconstruction',
            summary=('AI-assisted semantic material classification, clean PBR reconstruction and 3D material topology rebuilding; proposals remain editable.'
                     if installed else 'Install the pinned SuperMat reconstruction backend.'),
            upstream_repo='https://github.com/hyj542682306/SuperMat', pinned_commit=SOURCE_REVISION,
            missing_requirements=[] if installed else ['Pinned SuperMat source, weights, base and owned runtime'],
            ram_estimate_mb=3072, vram_estimate_mb=4096, learned_backend_ready=installed,
            limitations=['Single-view hidden surfaces are generated proposals',
                         'Silhouette fitting does not prove interior feature alignment',
                         'Optional 3D topology rebuilding refines material boundaries and micro-relief while keeping UV correspondence'])

    inspect_capability = get_capability

    def process(self, mesh_or_scene, reference_image_path, work_dir, log=None, check_cancel=None,
                calibrated_sources=None, progress=None, rebuild_topology: bool = True):
        from .reconstruction import reconstruct
        result, report = reconstruct(mesh_or_scene, reference_image_path, work_dir,
            log=log or (lambda _m: None), check_cancel=check_cancel or (lambda: None),
            calibrated_sources=calibrated_sources, progress=progress or (lambda _v: None),
            rebuild_topology=rebuild_topology)
        maps = ['albedo', 'metallicRoughness']
        if getattr(getattr(result.visual, 'material', None), 'normalTexture', None) is not None:
            maps.append('normal')
        return MaterialProcessResult(provider_id=self.provider_id, succeeded=True,
            state=MaterialProviderState.EXPERIMENTAL, execution_mode='reference_reconstruction',
            mesh_or_scene=result, maps_generated=maps, diagnostics=report,
            message='Reconstructed semantic material proposal ready for review; appearance regions and topology are editable.')
