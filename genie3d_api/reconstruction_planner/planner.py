"""
planner.py — ReconstructionViewPlanner orchestrator.

Transforms a user prompt and optional UI camera preferences into a structured
ReconstructionViewPlan and adapts it for the target generative model.
"""

from typing import Optional, Tuple, Dict, Any
from .data_model import ReconstructionViewPlan, ObjectClass, ViewMode
from .config import RECONSTRUCTION_VIEW_CONFIG
from .classifier import parse_explicit_view_intent, classify_geometric_category
from .prompt_adapter import get_prompt_adapter


class ReconstructionViewPlanner:
    """
    Automatic planner determining optimal presentation and camera viewpoint
    for single-image 3D reconstruction.
    """

    def plan_view(
        self,
        prompt: str,
        user_view_override: Optional[str] = None,
    ) -> ReconstructionViewPlan:
        """
        Determines the optimal 3D reconstruction view plan for the given prompt.
        Preserves explicit user camera instructions over automatic recommendations.
        """
        clean_prompt = prompt.strip()
        requested_view = (user_view_override or "auto").strip().lower()
        if requested_view in ("", "none"):
            requested_view = "auto"
        ViewMode(requested_view)  # Reject unsupported selections instead of silently using 3/4.

        # Step 1: Detect explicit user camera intent from UI or prompt text
        detected_override = None
        if requested_view != "auto":
            detected_override = requested_view
        else:
            detected_override = parse_explicit_view_intent(clean_prompt)

        # Step 2: Classify geometric category
        obj_class, confidence, class_tags = classify_geometric_category(clean_prompt)
        cfg = RECONSTRUCTION_VIEW_CONFIG.get(obj_class.value, RECONSTRUCTION_VIEW_CONFIG[ObjectClass.GENERIC.value])

        yaw_range = cfg["preferred_yaw"]
        pitch_range = cfg["preferred_pitch"]
        yaw_deg = cfg["default_yaw"]
        pitch_deg = cfg["default_pitch"]
        orientation = "three_quarter"
        rationale = cfg["rationale"]
        reasoning_tags = list(cfg["reasoning_tags"]) + class_tags

        # Step 3: Handle explicit user camera overrides (Rule: user intent ALWAYS wins)
        if detected_override:
            reasoning_tags.append(f"user_override_{detected_override}")
            if detected_override == "front":
                yaw_deg = 0.0
                pitch_deg = 0.0
                yaw_range = (0.0, 5.0)
                pitch_range = (0.0, 5.0)
                orientation = "front"
                rationale = "User explicitly specified front view; automatic 3/4 recommendation overridden."
            elif detected_override == "side":
                yaw_deg = 90.0
                pitch_deg = 0.0
                yaw_range = (85.0, 95.0)
                pitch_range = (0.0, 5.0)
                orientation = "side"
                rationale = "User explicitly specified side view; automatic 3/4 recommendation overridden."
            elif detected_override in ("three_quarter", "front_three_quarter"):
                orientation = "three_quarter"
                yaw_deg = 45.0
                pitch_deg = 7.0
                yaw_range = (40.0, 50.0)
                pitch_range = (5.0, 10.0)
                rationale = "User explicitly requested three-quarter view; automatic near-frontal category angles are overridden."
            elif detected_override == "rear_three_quarter":
                yaw_deg = 145.0
                pitch_deg = 7.0
                yaw_range = (135.0, 155.0)
                pitch_range = (5.0, 10.0)
                orientation = "rear_three_quarter"
                rationale = "User explicitly specified rear three-quarter view."
            elif detected_override == "rear":
                yaw_deg = 180.0
                pitch_deg = 0.0
                yaw_range = (175.0, 185.0)
                pitch_range = (0.0, 5.0)
                orientation = "rear"
                rationale = "User explicitly specified rear view."
            elif detected_override == "top":
                yaw_deg = 0.0
                pitch_deg = 85.0
                yaw_range = (0.0, 5.0)
                pitch_range = (80.0, 90.0)
                orientation = "top"
                rationale = "User explicitly specified top-down view."

        return ReconstructionViewPlan(
            orientation=orientation,
            yaw_deg=yaw_deg,
            pitch_deg=pitch_deg,
            roll_deg=0.0,
            yaw_range=yaw_range,
            pitch_range=pitch_range,
            framing=cfg["framing"],
            projection_style=cfg["projection_style"],
            subject_scale=cfg["subject_scale"],
            object_class=obj_class.value,
            symmetry=cfg["symmetry"],
            preserve_silhouette=cfg["preserve_silhouette"],
            preserve_extremities=cfg["preserve_extremities"],
            occlusion_priority=cfg["occlusion_priority"],
            perspective_strength=cfg["perspective_strength"],
            lighting_style=cfg["lighting_style"],
            background_style=cfg["background_style"],
            confidence=confidence,
            user_override=detected_override,
            requested_view=requested_view,
            intent_source="picker" if requested_view != "auto" else "prompt" if detected_override else "automatic",
            reasoning_tags=reasoning_tags,
            rationale=rationale,
        )

    def adapt_prompt(
        self,
        plan: ReconstructionViewPlan,
        user_prompt: str,
        model_id: str,
        manifest: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, Optional[str]]:
        """
        Translates the given ReconstructionViewPlan into the model's preferred prompt structure.
        Returns: (positive_prompt, negative_prompt)
        """
        adapter = get_prompt_adapter(model_id)
        return adapter.adapt(plan, user_prompt, manifest)


_global_planner = None


def get_reconstruction_planner() -> ReconstructionViewPlanner:
    """Singleton getter for ReconstructionViewPlanner."""
    global _global_planner
    if _global_planner is None:
        _global_planner = ReconstructionViewPlanner()
    return _global_planner
