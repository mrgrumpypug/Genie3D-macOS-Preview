"""
model_orchestrator.py — Model Orchestrator & Sequential GPU Lifecycle Manager
Manages single-occupant GPU execution:
load -> generate -> unload -> empty_cache -> canonical 3D reference adapter.
Implements automatic graceful degradation on CUDA OutOfMemoryError.
"""

import io
import gc
import os
import random
import threading
import uuid
from contextlib import contextmanager
from typing import Optional, Tuple
from PIL import Image
from genie3d_api.reference_progress import report as report_reference_progress

try:
    import torch
except ImportError:
    torch = None

from .manifest_registry import get_manifest, list_manifests, MODEL_TIERS
from .preflight import check_memory_availability
from .runtime_registry import require_reference_adapter
from .installation import inspect_installation
from .base_adapter import BaseRuntimeAdapter, RuntimeState

ISOLATION_TOKENS = "single object, centered, solid plain white background, neutral studio lighting"
NEGATIVE_PROMPT = (
    "multiple objects, cluttered background, scene, floor, ground, dark shadow, "
    "complex background, scenery, text, watermark, logo, frame, border, blurry, "
    "cropped, low quality, deformed, duplicate"
)


class ReferenceImageResult(tuple):
    """
    Tuple subclass behaving as (png_bytes, seed, model_id) for backward compatibility
    while exposing structured reconstruction view plan metadata.
    """
    def __new__(cls, png_bytes: bytes, seed: int, model_id: str, view_plan: Optional[dict] = None):
        instance = super().__new__(cls, (png_bytes, seed, model_id))
        instance.png_bytes = png_bytes
        instance.seed = seed
        instance.model_id = model_id
        instance.view_plan = view_plan
        return instance


class ModelOrchestrator:
    """Thread-safe orchestrator guaranteeing sequential GPU occupation and explicit lifecycle."""

    def __init__(self):
        self._lock = threading.RLock()
        self._active_model_id: Optional[str] = None
        self._active_adapter: Optional[BaseRuntimeAdapter] = None
        self._is_generating = False

    def is_busy(self) -> bool:
        return self._is_generating

    @contextmanager
    def _hardware_reservation(self):
        """Share the mesh runner's process-wide hardware reservation.

        The API's asyncio locks only serialize request handlers. Mesh generation
        continues in a worker thread after its handler returns, so reference
        generation must also participate in the runner's longer-lived lock.
        Otherwise a reroll can unload or allocate over an active Hunyuan pipeline.
        """
        from genie3d_api import gen_runner

        owner = f"reference-{uuid.uuid4()}"
        if not gen_runner.acquire_hardware_lock(owner):
            raise RuntimeError("Another image or mesh generation is still running.")
        try:
            yield
        finally:
            gen_runner.release_hardware_lock(owner)

    def purge_gpu_memory(self):
        """Forces complete cleanup of active pipelines, segmentation engines, and CUDA cache."""
        with self._lock:
            # 1. Unload active adapter if present
            if self._active_adapter is not None:
                self._active_adapter.purge()
                self._active_adapter = None
                self._active_model_id = None

            # 2. Reclaim Hunyuan3D and enhancement owners without calling back
            # into this orchestrator. The former release_generation_models path
            # could invoke purge_gpu_memory again after a caller already purged,
            # repeating native cleanup and working-set trimming.
            try:
                from genie3d_api.gen_runner import release_mesh_model_owners
                release_mesh_model_owners()
            except Exception as error:
                print(f"[ModelOrchestrator] Mesh-owner cleanup notice: {error}")

            # 3. Reclaim segmentation VRAM if any engine is resident
            try:
                from genie3d_api.segmentation import purge_all_segmentation_vram
                purge_all_segmentation_vram(force_all=True)
            except Exception:
                pass

            # 4. Explicit garbage collection & CUDA tensor release
            gc.collect()
            if torch is not None and torch.cuda.is_available():
                torch.cuda.empty_cache()

    def _get_or_load_adapter_for_model(self, model_id: str, manifest: dict) -> BaseRuntimeAdapter:
        """
        Retrieves existing adapter or loads a new one, applying manifest directives.
        """
        adapter_id = require_reference_adapter(manifest)
        
        # If the currently loaded model is exactly what we need and is healthy/recoverable, use it.
        if self._active_adapter and self._active_model_id == model_id:
            if self._active_adapter.state in (RuntimeState.READY, RuntimeState.RESTART_REQUIRED):
                if self._active_adapter.state == RuntimeState.RESTART_REQUIRED:
                    print(f"[ModelOrchestrator] Active adapter for {model_id} requires restart. Reloading...")
                    self._active_adapter.purge()
                    self._active_adapter.load()
                return self._active_adapter

        # Otherwise purge everything and load fresh
        self.purge_gpu_memory()

        if adapter_id in ("flux2-klein-gguf", "flux2-klein"):
            from .diffusers_adapter import DiffusersAdapter
            adapter = DiffusersAdapter(model_id, manifest)
        elif adapter_id == "sdcpp":
            from .sdcpp_adapter import SdcppAdapter
            adapter = SdcppAdapter(model_id, manifest)
        else:
            raise ValueError(f"No runtime adapter implemented for adapter_id: {adapter_id}")

        try:
            adapter.load()
        except Exception:
            # A partially initialized adapter is not registered as active, so it
            # must clean up its own members before the exception escapes.
            adapter.purge()
            raise
        self._active_adapter = adapter
        self._active_model_id = model_id
        return adapter

    def generate_reference_image(
        self,
        prompt: str,
        seed: Optional[int] = None,
        model_id: Optional[str] = "flux2-klein-4b",
        view_mode: Optional[str] = "auto",
        enable_view_optimizer: bool = True,
    ) -> ReferenceImageResult:
        with self._hardware_reservation(), self._lock:
            self._is_generating = True
            try:
                report_reference_progress("preparing")
                clean_prompt = prompt.strip()
                if seed is None or seed < 0:
                    seed = random.randint(100000, 999999999)

                target_model_id = model_id or "flux2-klein-4b"
                target_manifest = get_manifest(target_model_id)
                if not target_manifest:
                    raise ValueError(f"Unknown model: {target_model_id}")
                require_reference_adapter(target_manifest)

                view_plan_dict = None
                planner = None
                plan = None
                if enable_view_optimizer:
                    try:
                        from genie3d_api.reconstruction_planner import get_reconstruction_planner
                        planner = get_reconstruction_planner()
                        plan = planner.plan_view(clean_prompt, user_view_override=view_mode)
                        view_plan_dict = plan.to_dict()
                    except Exception as plan_err:
                        raise ValueError(f"Could not compile the requested view: {plan_err}") from plan_err

                candidate_models = [target_model_id]
                out_img_bytes = None
                last_failure = None
                executed_model_id = target_model_id

                for candidate in candidate_models:
                    manifest = get_manifest(candidate)
                    if not manifest:
                        raise ValueError(f"Model no longer installed or unknown: {candidate}")

                    max_retries = 1
                    for attempt in range(max_retries + 1):
                        try:
                            print(f"[ModelOrchestrator] Attempting reference generation with '{candidate}' (seed={seed}, attempt={attempt+1})...")
                            adapter = self._get_or_load_adapter_for_model(candidate, manifest)

                            if plan is not None and planner is not None:
                                full_prompt, candidate_negative = planner.adapt_prompt(
                                    plan, clean_prompt, candidate, manifest=manifest
                                )
                            else:
                                full_prompt = f"{clean_prompt}, {ISOLATION_TOKENS}"
                                candidate_negative = NEGATIVE_PROMPT if manifest["capabilities"].get("negative_prompt") else None

                            steps = manifest.get("default_parameters", {}).get("steps", 4)
                            guidance = manifest.get("default_parameters", {}).get("guidance_scale", 4.0)

                            request_params = {
                                "prompt": full_prompt,
                                "seed": seed,
                                "steps": steps,
                                "guidance_scale": guidance,
                                "width": 512,
                                "height": 512,
                            }
                            if candidate_negative and manifest["capabilities"].get("negative_prompt"):
                                request_params["negative_prompt"] = candidate_negative

                            if view_plan_dict is not None:
                                view_plan_dict["compilation"] = {
                                    "schema_version": 1,
                                    "requested_model_id": target_model_id,
                                    "executed_model_id": candidate,
                                    "positive_prompt": full_prompt,
                                    "negative_prompt": request_params.get("negative_prompt"),
                                    "seed": seed,
                                    "steps": steps,
                                    "guidance_scale": guidance,
                                    "width": 512,
                                    "height": 512,
                                }

                            report_reference_progress("generating")
                            out_img_bytes = adapter.generate(request_params)
                            executed_model_id = candidate
                            print(f"[ModelOrchestrator] Generation succeeded using model: '{candidate}'.")
                            break # Success, break retry loop

                        except Exception as gen_err:
                            last_failure = str(gen_err)
                            print(f"[ModelOrchestrator] Generation error with '{candidate}' on attempt {attempt+1}: {gen_err}")
                            if attempt < max_retries and "process died" in last_failure.lower():
                                print("[ModelOrchestrator] Recoverable death detected, retrying...")
                                if self._active_adapter:
                                    self._active_adapter.purge()
                                    self._active_adapter = None
                                    self._active_model_id = None
                                continue
                            else:
                                print(f"[ModelOrchestrator] Execution failed permanently with '{candidate}'. Releasing resources.")
                                if self._active_adapter:
                                    self._active_adapter.purge()
                                    self._active_adapter = None
                                    self._active_model_id = None
                                break # Fail candidate, try next candidate (if any)

                    if out_img_bytes is not None:
                        break # Found a successful candidate

                # Always unload if handoff says so
                report_reference_progress("releasing")
                manifest = get_manifest(executed_model_id)
                if out_img_bytes is not None and manifest and manifest.get("handoff", {}).get("unload_after_generation", True):
                    self.purge_gpu_memory()

                if out_img_bytes is not None:
                    report_reference_progress("background")
                    # Strip background into transparent alpha for Hunyuan3D / SAM2
                    print("[ModelOrchestrator] Applying canonical 3D reference adapter (rembg)...")
                    out_img = Image.open(io.BytesIO(out_img_bytes))
                    if out_img.mode != "RGB":
                        out_img = out_img.convert("RGB")

                    try:
                        from rembg import remove as remove_bg
                        out_rgba = remove_bg(out_img)
                    except Exception as rembg_err:
                        print(f"[ModelOrchestrator] rembg notice ({rembg_err}), using RGB converted to RGBA")
                        out_rgba = out_img.convert("RGBA")

                    buf = io.BytesIO()
                    out_rgba.save(buf, format="PNG")
                    return ReferenceImageResult(buf.getvalue(), seed, executed_model_id, view_plan=view_plan_dict)

                raise RuntimeError(f"Generation failed for {target_model_id}: {last_failure or 'No output image was produced.'}")
            finally:
                self._is_generating = False

    def generate_cookie_lineart(self, image: Image.Image, seed: int = 42, description: str = "") -> bytes:
        """Reference-aware line art, without the 3D background-removal adapter."""
        model_id = "flux2-klein-4b"
        if not isinstance(description, str) or len(description) > 2000:
            raise ValueError("Keep the subject description within 2000 characters.")
        manifest = get_manifest(model_id)
        if not manifest or not manifest.get("capabilities", {}).get("image_editing"):
            raise ValueError("The installed cookie drawing model does not support image editing.")
        with self._hardware_reservation(), self._lock:
            self._is_generating = True
            try:
                adapter = self._get_or_load_adapter_for_model(model_id, manifest)
                return adapter.generate({
                    "image": image, "seed": seed, "width": 512, "height": 512,
                    "steps": 4, "guidance_scale": 4.0,
                    "prompt": (
                        "Transform the subject in this reference into a simple cartoon cookie stamp drawing. "
                        "Preserve its pose, proportions and recognisable character. Pure white background. "
                        "Only smooth bold thin black outlines of uniform width. One continuous closed outer "
                        "silhouette. Inside it draw the essential eyes, nose, mouth, ears, folds and limbs "
                        "as clear widely spaced simple black contour lines. All body areas remain white. "
                        "No black filled areas, shading, texture, fur, colour, shadows, text or border. "
                        "Clean minimal colouring book line drawing, centred with generous white margins. "
                        + (f"Subject description: {description.strip()}" if description.strip() else "")
                    ),
                })
            finally:
                # Release actual owners even on failed inference, before releasing
                # admission. No tensors or pipelines escape into the design record.
                try:
                    self.purge_gpu_memory()
                finally:
                    self._is_generating = False

    def cancel_generation(self):
        """Cancels the active generation if supported by the adapter."""
        with self._lock:
            if self._active_adapter and self._is_generating:
                print("[ModelOrchestrator] Forwarding cancellation request to adapter...")
                self._active_adapter.cancel()


_global_orchestrator = None
_orchestrator_lock = threading.Lock()


def get_orchestrator() -> ModelOrchestrator:
    """Singleton getter for the ModelOrchestrator."""
    global _global_orchestrator
    with _orchestrator_lock:
        if _global_orchestrator is None:
            _global_orchestrator = ModelOrchestrator()
        return _global_orchestrator
