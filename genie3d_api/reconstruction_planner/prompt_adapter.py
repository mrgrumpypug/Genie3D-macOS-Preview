"""
prompt_adapter.py — Model-Agnostic Prompt Composition Adapters.

Translates a ReconstructionViewPlan into model-specific positive and negative prompts.
Supports distinct formatting for generic models (with dedicated negative prompt) and FLUX.2 klein
(with embedded positive guidance when negative prompt is disabled).
"""

from typing import Optional, Tuple, Dict, Any
from .data_model import ReconstructionViewPlan, ObjectClass


class BaseReconstructionPromptAdapter:
    """Base prompt adapter providing semantic reconstruction phrasing."""

    def build_camera_phrase(self, plan: ReconstructionViewPlan) -> str:
        """Constructs camera angle and projection phrase from the plan."""
        if plan.orientation == "top":
            return "overhead top-down view, centered camera"
        if plan.orientation == "front":
            return "straight-on direct frontal view, eye-level camera, orthographic perspective"
        elif plan.orientation == "side":
            return "direct side profile view, eye-level camera, orthographic perspective"
        elif plan.orientation == "rear":
            return "direct rear back view, eye-level camera, orthographic perspective"
        elif plan.user_override == "rear_three_quarter":
            return f"controlled rear three-quarter view, approximately {int(plan.yaw_deg)} degrees yaw and {int(plan.pitch_deg)} degrees elevation"
        else:
            return f"controlled front three-quarter view, approximately {int(plan.yaw_deg)} degrees from frontal orientation and {int(plan.pitch_deg)} degrees elevated"

    def build_feature_visibility_phrase(self, plan: ReconstructionViewPlan) -> str:
        """Adds class-specific visibility constraints to minimize self-occlusion."""
        cls = plan.object_class
        if plan.user_override and plan.orientation != "three_quarter":
            return "complete object visible from the requested camera direction, uncropped silhouette and extremities"
        if cls == ObjectClass.VEHICLE_ELONGATED.value:
            return "full vehicle visible, all wheels on visible side clearly readable, length and width both visible, uncropped hood and trunk"
        elif cls == ObjectClass.HUMANOID_ARTICULATED.value:
            return "full body visible, clear separation between arms and legs, readable silhouette, no limbs hidden behind torso"
        elif cls == ObjectClass.QUADRUPED_CREATURE.value:
            return "all four limbs visible and distinguishable, head not obscuring torso, tail and ears uncropped"
        elif cls == ObjectClass.ROTATIONAL_SYMMETRIC.value:
            return "complete vertical silhouette, rim and opening depth visible, perfectly centered"
        elif cls == ObjectClass.THIN_PLANAR.value:
            return "three-quarter angle exposing physical thickness, depth and bezels visible, not completely flat"
        elif cls == ObjectClass.FRONT_DOMINANT.value:
            return "frontal features fully readable with slight three-quarter tilt showing depth and surface relief"
        elif cls == ObjectClass.ORGANIC_SCULPTURAL.value:
            return "all major protrusions and contours visible, depth cues communicated through form"
        return "complete object visible, clear silhouette, uncropped extremities"

    def build_lighting_background_phrase(self, plan: ReconstructionViewPlan) -> str:
        """Studio lighting and neutral background tokens."""
        return "neutral diffuse studio lighting, soft key and fill light, readable geometric shading without heavy cast shadows, solid plain white studio background, clean high-contrast subject separation"

    def build_negative_prompt(self, plan: ReconstructionViewPlan) -> str:
        """Constructs context-aware negative prompt."""
        negatives = [
            "cluttered background", "complex scene", "floor texture", "ground plane", "shadow on ground",
            "multiple objects", "group", "cropped object", "partial object", "cut off extremities",
            "cut off wheels", "cut off feet", "cut off hands", "frame", "border",
            "extreme wide angle", "fisheye lens", "macro lens distortion", "dramatic Dutch angle",
            "dramatic hero perspective", "motion blur", "depth of field blur", "bokeh",
            "harsh black shadows", "silhouette lighting", "overexposed", "underexposed",
            "text", "watermark", "logo", "blurry", "deformed", "duplicate"
        ]

        # Context-aware camera exclusion: only forbid views that conflict with the chosen plan
        if plan.orientation == "top":
            negatives.extend(["eye-level view", "underside view"])
        elif plan.orientation == "front":
            negatives.extend(["side view", "rear view", "back view", "extreme perspective"])
        elif plan.orientation == "side":
            negatives.extend(["front view", "direct front", "rear view"])
        else:
            # For 3/4 view, disallow flat front and flat side views
            negatives.extend(["direct front view", "flat front view", "direct side profile"])

        return ", ".join(negatives)

    def adapt(
        self,
        plan: ReconstructionViewPlan,
        user_prompt: str,
        manifest: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, Optional[str]]:
        """Default adaptation: returns (full_positive_prompt, negative_prompt)."""
        clean_user = user_prompt.strip().rstrip(",.")
        camera_phrase = self.build_camera_phrase(plan)
        visibility_phrase = self.build_feature_visibility_phrase(plan)
        lighting_phrase = self.build_lighting_background_phrase(plan)

        composition_phrase = (
            f"{camera_phrase}, natural product photography composition, minimal perspective distortion, "
            f"{visibility_phrase}, {lighting_phrase}"
        )

        full_positive = f"{clean_user}, {composition_phrase}"
        negative = self.build_negative_prompt(plan)

        # Check if model supports negative prompts
        if manifest and not manifest.get("capabilities", {}).get("negative_prompt", True):
            negative = None

        return full_positive, negative


class FluxPromptAdapter(BaseReconstructionPromptAdapter):
    """
    Optimized prompt phrasing for FLUX.2 klein models.
    FLUX models typically run distilled with guidance_scale=4.0 and no negative prompt.
    Crucial negative constraints are woven directly into natural language positive tokens.
    """

    def adapt(
        self,
        plan: ReconstructionViewPlan,
        user_prompt: str,
        manifest: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, Optional[str]]:
        clean_user = user_prompt.strip().rstrip(",.")
        camera_phrase = self.build_camera_phrase(plan)
        visibility_phrase = self.build_feature_visibility_phrase(plan)

        full_positive = (
            f"A clean technical product photograph of {clean_user}. "
            f"Viewed from a {camera_phrase}, centered in frame with safe margins. "
            f"Minimal perspective distortion with natural 85mm proportions. "
            f"{visibility_phrase}. No cropping, entire object is completely visible. "
            f"Even neutral studio illumination with soft diffuse shadows, on a solid plain white background."
        )

        # If manifest explicitly enabled negative prompt, provide it; otherwise None
        supports_neg = manifest.get("capabilities", {}).get("negative_prompt", False) if manifest else False
        negative = self.build_negative_prompt(plan) if supports_neg else None

        return full_positive, negative


def get_prompt_adapter(model_id: str) -> BaseReconstructionPromptAdapter:
    """Factory returning the appropriate model adapter."""
    mid = model_id.lower()
    if "flux" in mid or "klein" in mid:
        return FluxPromptAdapter()
    return BaseReconstructionPromptAdapter()
