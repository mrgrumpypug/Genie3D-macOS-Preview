"""Concept generation delegates exclusively to the selected model adapter."""
from typing import Optional

class ConceptResult(tuple):
    """
    Tuple subclass behaving as (png_bytes, seed) for backward compatibility
    while exposing structured reconstruction view plan and model metadata.
    """
    def __new__(cls, png_bytes: bytes, seed: int, view_plan: Optional[dict] = None, model_id: str = ""):
        instance = super().__new__(cls, (png_bytes, seed))
        instance.png_bytes = png_bytes
        instance.seed = seed
        instance.view_plan = view_plan
        instance.model_id = model_id
        return instance


def generate_2d_concept(prompt: str, seed: Optional[int] = None,
                        model_id: Optional[str] = None, view_mode: Optional[str] = "auto",
                        enable_view_optimizer: bool = True) -> ConceptResult:
    from genie3d_api.orchestrator import get_orchestrator
    result = get_orchestrator().generate_reference_image(
        prompt=prompt, seed=seed, model_id=model_id or "flux2-klein-4b",
        view_mode=view_mode, enable_view_optimizer=enable_view_optimizer)
    return ConceptResult(result[0], result[1], view_plan=result.view_plan, model_id=result.model_id)

