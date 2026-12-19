"""Route single images and unordered photo sets to their mesh pipelines."""
from dataclasses import dataclass
from typing import Literal

@dataclass(frozen=True)
class ReconstructionInput:
    count: int
    kind: Literal['single', 'photos']
    views: tuple[str, ...] = ()

@dataclass(frozen=True)
class ReconstructionRoute:
    model_id: str
    capability: str


def resolve_reconstruction(inputs: ReconstructionInput, override: str | None = None) -> ReconstructionRoute:
    if inputs.count < 1:
        raise ValueError('Add at least one image.')
    if inputs.kind == 'photos':
        if not 2 <= inputs.count <= 20:
            raise ValueError('Use two to twenty overlapping photographs.')
        if inputs.views:
            raise ValueError('Unordered photographs must not include camera labels.')
        route = ReconstructionRoute('da3-base', 'unordered_photos_to_mesh')
    elif inputs.kind == 'single' and inputs.count == 1 and not inputs.views:
        route = ReconstructionRoute('hunyuan3d-2.1', 'single_image_to_mesh')
    else:
        raise ValueError('Multiple images must use the unordered photo pipeline.')
    if override and override != route.model_id:
        raise ValueError('The selected model does not support this input type.')
    return route
