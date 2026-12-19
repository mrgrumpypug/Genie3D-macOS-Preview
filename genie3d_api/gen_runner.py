"""
gen_runner.py — Genie 3D
Clean extraction of the Hunyuan3D generation pipeline from the legacy Tkinter wrapper.
Runs shapegen (geometry only by default) or shapegen+texgen (with UV textures).
Path configuration is loaded from config.json, not hardcoded.
"""

import gc
import io
import os
import sys

# Prevent PyTorch CUDA allocator fragmentation on 8 GB GPUs
os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"
import json
import struct
import threading
import traceback
import re
import time
from pathlib import Path
from typing import Callable, Optional

from genie3d_api.system_logger import setup_logger, start_resource_monitor, start_execution_trace, stop_execution_trace
from genie3d_api.error_formatter import format_error
from genie3d_api.hardware_arbiter import arbiter
from genie3d_api.device_utils import best_torch_device, empty_device_cache, is_gpu_available


# ── Config loading ──────────────────────────────────────────────────────────

_CONFIG_PATH = Path(__file__).parent.parent / "config.json"

def _load_config() -> dict:
    if _CONFIG_PATH.exists():
        with open(_CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}

CONFIG = _load_config()
from genie3d_api.runtime_paths import PACKAGED, OUTPUT, HUNYUAN_WEIGHTS
if PACKAGED:
    CONFIG = {'output_dir': str(OUTPUT), 'weights_path': str(HUNYUAN_WEIGHTS)}

_root = Path(__file__).resolve().parent.parent
HUNYUAN3D_PATH = CONFIG.get("hunyuan3d_path", str(_root / "Hunyuan3D"))
WEIGHTS_PATH   = CONFIG.get("weights_path",   str(_root / "Hunyuan3D-weights"))
OUTPUT_DIR     = CONFIG.get("output_dir",     str(_root / "output"))
INFER_STEPS    = CONFIG.get("num_inference_steps", 30)
GUIDANCE       = CONFIG.get("guidance_scale", 7.5)

# Ensure Hunyuan3D is on the Python path
if HUNYUAN3D_PATH not in sys.path:
    sys.path.insert(0, HUNYUAN3D_PATH)

# Point the Hunyuan3D internal downloader at our local weights cache
os.environ["HY3DGEN_MODELS"] = WEIGHTS_PATH

# Ensure output dir exists
os.makedirs(OUTPUT_DIR, exist_ok=True)


# ── Generation worker ────────────────────────────────────────────────────────

class StdoutInterceptor:
    def __init__(self, job, original_stream, sys_logger):
        self.job = job
        self.original_stream = original_stream
        self.sys_logger = sys_logger
        self.buffer = ""
        self.pct_pattern = re.compile(r'(\d+)%')
        self.last_flush = time.time()

    def write(self, s):
        self.original_stream.write(s)
        self.original_stream.flush()
        
        # Log to file
        clean_s = s.strip()
        if clean_s:
            self.sys_logger.debug(f"[STDOUT] {clean_s}")

        # Ignore already-logged Genie3D lines if any sneak through
        if f"[Genie3D][{self.job.job_id}]" in s or "[Genie3D]" in s:
            return

        # Suppress internal PyTorch deprecation warnings from cluttering the UI log
        if "FutureWarning" in s or "sdp_kernel" in s or "torch.nn.attention.sdpa_kernel" in s or "self.gen = func" in s:
            return
            
        # Smooth progress parsing for Diffusion and Volume Decoding
        if "Diffusion" in s or "Volume" in s:
            match = self.pct_pattern.search(s)
            if match:
                pct = float(match.group(1)) / 100.0
                if "Diffusion" in s:
                    # Diffusion is ~ 25% to 75%
                    self.job.progress = 0.25 + (pct * 0.50)
                elif "Volume" in s:
                    # Volume decoding is ~ 75% to 80%
                    self.job.progress = 0.75 + (pct * 0.05)

        self.buffer += s
        
        # Flush frequently so the UI gets updates fast
        if time.time() - self.last_flush > 0.2:
            self.flush()

    def flush(self):
        self.original_stream.flush()
        if self.buffer:
            self.job.logs.append(self.buffer)
            self.buffer = ""
            self.last_flush = time.time()


# ── Global Pipeline Cache (Singleton) ───────────────────────────────────────

_cached_pipeline = None
_cached_model_version = None
_pipeline_lock = threading.Lock()

def get_pipeline(model_version: str = "2.1", log_fn: Optional[Callable[[str], None]] = None):
    """Thread-safe singleton getter for Hunyuan3DDiTFlowMatchingPipeline with dynamic model swapping."""
    global _cached_pipeline, _cached_model_version
    with _pipeline_lock:
        import torch
        if _cached_pipeline is not None and _cached_model_version == model_version:
            if log_fn:
                log_fn(f"Hunyuan3D {model_version} shapegen pipeline ready (warm cache).")
            return _cached_pipeline

        if _cached_pipeline is not None:
            if log_fn:
                log_fn(f"Switching Hunyuan3D model from {_cached_model_version} to {model_version}. Freeing VRAM…")
            del _cached_pipeline
            _cached_pipeline = None
            gc.collect()
            empty_device_cache()

        # Strict hardware-aware pre-flight VRAM reclamation: purge segmentation engines
        try:
            from genie3d_api.segmentation import purge_all_segmentation_vram
            purge_all_segmentation_vram()
        except Exception:
            pass

        device = best_torch_device()
        from hy3dgen.shapegen import Hunyuan3DDiTFlowMatchingPipeline  # type: ignore
        if str(model_version).strip() == "2.1":
            from genie3d_api.hunyuan_memory import load_hunyuan21
            pipeline = load_hunyuan21(WEIGHTS_PATH, device=device, log=log_fn or (lambda _: None))
        else:
            pipeline = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(
                "tencent/Hunyuan3D-2",
                subfolder="hunyuan3d-dit-v2-0",
                use_safetensors=True,
                device=device,
                dtype=torch.float16,
            )
        _cached_pipeline = pipeline
        _cached_model_version = model_version
        if log_fn:
            log_fn(f"Hunyuan3D {model_version} pipeline ready on {device}.")
        return _cached_pipeline

def preload_pipeline_async(model_version: str = "2.1"):
    """
    Dynamically preloads Hunyuan3D shapegen pipeline in the background:
    - High/Medium VRAM (>= 12 GB): Safe to pre-warm in background.
    - Low VRAM (<= 8.5 GB): Deferred to prevent CUDA allocator race conditions while SAM2 is active.
    """
    try:
        from genie3d_api.segmentation import get_hardware_profile
        hw = get_hardware_profile()
        if hw.get("vram_gb", 0.0) < 12.0:
            # On <= 8GB GPUs, do not compete for VRAM concurrently while interactive segmentation is running
            return
    except Exception:
        pass

    def _worker():
        owner = f'prewarm-{time.time_ns()}'
        if not acquire_hardware_lock(owner):
            return
        try:
            get_pipeline(model_version=model_version)
        except Exception as e:
            print(f"[Genie3D] Background pipeline preload notice: {e}", flush=True)
        finally:
            release_hardware_lock(owner)

    if _cached_pipeline is None or _cached_model_version != model_version:
        t = threading.Thread(target=_worker, daemon=True, name="hy3d-preload")
        t.start()


def unload_pipeline(*, release_allocator_cache: bool = True):
    """
    Thread-safe unloading of cached Hunyuan3D pipeline to free GPU VRAM.
    Releases live PyTorch tensors, clears CUDA cache, and invokes garbage collection.
    """
    global _cached_pipeline, _cached_model_version
    with _pipeline_lock:
        if _cached_pipeline is not None:
            print(f"[Genie3D] Unloading cached Hunyuan3D {_cached_model_version} shapegen pipeline from VRAM...", flush=True)
            del _cached_pipeline
            _cached_pipeline = None
            _cached_model_version = None
        if release_allocator_cache:
            gc.collect()
            empty_device_cache()



def release_mesh_model_owners():
    """Drop mesh/enhancement owners without re-entering the reference orchestrator."""
    unload_pipeline(release_allocator_cache=False)
    for module_name, release in (
        ("genie3d_api.normal_estimator", "unload_normal_estimator"),
        ("genie3d_api.frontal_bas_relief", "unload_depth_estimator"),
    ):
        module = sys.modules.get(module_name)
        if module is not None:
            getattr(module, release)()


def release_generation_models():
    """Release every idle model owner through one non-recursive cleanup pass."""
    try:
        from genie3d_api.orchestrator import get_orchestrator
        get_orchestrator().purge_gpu_memory()
    except Exception as error:
        # Keep job-finally cleanup useful during partial imports/startup without
        # recursively calling back into this function.
        print(f"[Genie3D] Reference cleanup unavailable; releasing mesh owners only: {error}", flush=True)
        release_mesh_model_owners()
        gc.collect()


_TEXTURE_MODEL_ID = "tencent/Hunyuan3D-2"
_TEXTURE_MODEL_SUBFOLDER = "hunyuan3d-paint-v2-0-turbo"
_LOW_MEMORY_TEXTURE_THRESHOLD_GIB = 12.0
_LOW_MEMORY_TEXTURE_RESOLUTION = 1024


def _install_custom_rasterizer_compatibility(rasterizer_module=None) -> bool:
    """Repair the Python nvdiffrast fallback shipped on newer Python builds.

    The fallback calls ``utils3d.torch.rasterize_triangle_faces`` as though it
    returned the legacy raw raster tensor. Current utils3d returns a mapping,
    which makes every texture job fail with ``KeyError: 0``. Native Tencent
    rasterizer builds are left untouched.
    """
    if rasterizer_module is None:
        try:
            import custom_rasterizer as rasterizer_module  # type: ignore
        except ImportError:
            return False
    if getattr(rasterizer_module, "_genie3d_nvdiffrast_compat", False):
        return True
    if hasattr(rasterizer_module, "custom_rasterizer_kernel"):
        return False
    if not all(hasattr(rasterizer_module, name) for name in ("dr", "get_glctx")):
        return False

    import torch

    def rasterize(pos, tri, resolution, clamp_depth=torch.zeros(0), use_depth_prior=0):
        del clamp_depth, use_depth_prior
        context = rasterizer_module.get_glctx(pos.device)
        rast_out, _ = rasterizer_module.dr.rasterize(
            context.nvd_ctx,
            pos.contiguous(),
            tri.to(device=pos.device, dtype=torch.int32).contiguous(),
            resolution=[int(resolution[0]), int(resolution[1])],
            grad_db=False,
        )
        pixels = rast_out[0]
        u = pixels[..., 0]
        v = pixels[..., 1]
        barycentric = torch.stack((1.0 - u - v, u, v), dim=-1)
        return pixels[..., 3].to(torch.int64), barycentric

    rasterizer_module.rasterize = rasterize
    rasterizer_module._genie3d_nvdiffrast_compat = True
    return True


def _configure_texture_pipeline(tex_pipeline, *, low_memory: bool, log_fn: Optional[Callable[[str], None]] = None):
    """Apply the bounded laptop profile after the vendor paint stack is loaded."""
    if not low_memory:
        if log_fn:
            log_fn("UV texture profile: full 2048 px atlas on GPU.")
        return tex_pipeline

    # This is the vendor-supported low-VRAM path. The two diffusion pipelines
    # are brought onto the GPU only while their individual modules execute.
    tex_pipeline.enable_model_cpu_offload()
    resolution = _LOW_MEMORY_TEXTURE_RESOLUTION
    tex_pipeline.config.render_size = resolution
    tex_pipeline.config.texture_size = resolution
    tex_pipeline.render.set_default_render_resolution(resolution)
    tex_pipeline.render.set_default_texture_resolution(resolution)
    if log_fn:
        log_fn(f"UV texture laptop profile: sequential CPU offload, {resolution} px atlas.")
    return tex_pipeline


def load_texture_pipeline(log_fn: Optional[Callable[[str], None]] = None, *, model_path=None):
    """Load Hunyuan Paint with a safe profile for sub-12 GiB CUDA devices."""
    import torch
    if not is_gpu_available():
        raise RuntimeError("UV texture painting currently requires a CUDA or Apple Silicon MPS GPU.")

    try:
        total_gib = (torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)) if torch.cuda.is_available() else 16.0
    except Exception:
        total_gib = 0.0
    low_memory = total_gib < _LOW_MEMORY_TEXTURE_THRESHOLD_GIB

    try:
        rasterizer_compat = _install_custom_rasterizer_compatibility()
        if rasterizer_compat and log_fn:
            log_fn("Enabled the nvdiffrast compatibility path for UV baking.")
        from hy3dgen.texgen import Hunyuan3DPaintPipeline  # type: ignore
        pipeline = Hunyuan3DPaintPipeline.from_pretrained(
            model_path or _TEXTURE_MODEL_ID,
            subfolder=_TEXTURE_MODEL_SUBFOLDER,
        )
        return _configure_texture_pipeline(pipeline, low_memory=low_memory, log_fn=log_fn)
    except Exception as exc:
        raise RuntimeError(
            "UV texture model could not be loaded. Ensure the Hunyuan3D-2 paint weights "
            "and texture-generation dependencies are installed, then retry."
        ) from exc


def _decode_glb_json(payload: bytes) -> dict:
    """Decode the JSON chunk of a GLB without importing a renderer."""
    handle = io.BytesIO(payload)
    header = handle.read(12)
    if len(header) != 12:
        raise ValueError("export is not a complete GLB file")
    magic, version, total_length = struct.unpack("<4sII", header)
    if magic != b"glTF" or version != 2:
        raise ValueError("export is not a glTF 2.0 binary file")
    if total_length != len(payload) or total_length < 20:
        raise ValueError("export has an invalid GLB length")
    while handle.tell() + 8 <= total_length:
        chunk_header = handle.read(8)
        if len(chunk_header) != 8:
            break
        chunk_length, chunk_type = struct.unpack("<II", chunk_header)
        chunk_data = handle.read(chunk_length)
        if len(chunk_data) != chunk_length:
            raise ValueError("export contains a truncated GLB chunk")
        if chunk_type == 0x4E4F534A:  # JSON
            return json.loads(chunk_data.rstrip(b"\x00 \t\r\n").decode("utf-8"))
    raise ValueError("export contains no GLB JSON chunk")


def _read_glb_json(path: str) -> dict:
    """Read the JSON chunk of a GLB from disk."""
    with open(path, "rb") as handle:
        return _decode_glb_json(handle.read())


def _summarize_textured_gltf(document: dict) -> dict[str, int]:
    """Require usable UVs plus an embedded base-color image in a glTF document."""
    materials = document.get("materials") or []
    textures = document.get("textures") or []
    images = document.get("images") or []
    textured_materials: set[int] = set()
    embedded_images: set[int] = set()

    for material_index, material in enumerate(materials):
        texture_ref = (material.get("pbrMetallicRoughness") or {}).get("baseColorTexture")
        if not isinstance(texture_ref, dict) or not isinstance(texture_ref.get("index"), int):
            continue
        texture_index = texture_ref["index"]
        if not 0 <= texture_index < len(textures):
            continue
        texture = textures[texture_index]
        source_index = texture.get("source")
        if source_index is None:
            source_index = (texture.get("extensions") or {}).get("KHR_texture_basisu", {}).get("source")
        if not isinstance(source_index, int) or not 0 <= source_index < len(images):
            continue
        image = images[source_index]
        uri = image.get("uri")
        if isinstance(image.get("bufferView"), int) or (isinstance(uri, str) and uri.startswith("data:")):
            textured_materials.add(material_index)
            embedded_images.add(source_index)

    uv_primitives = 0
    for mesh in document.get("meshes") or []:
        for primitive in mesh.get("primitives") or []:
            attributes = primitive.get("attributes") or {}
            if "TEXCOORD_0" in attributes and primitive.get("material") in textured_materials:
                uv_primitives += 1

    if not uv_primitives or not embedded_images:
        raise ValueError(
            "UV texture generation returned a GLB without usable UV coordinates and an embedded base-color image."
        )
    return {"uv_primitives": uv_primitives, "embedded_images": len(embedded_images)}


def validate_textured_glb(path: str) -> dict[str, int]:
    """Validate that an exported GLB contains a self-contained usable UV texture."""
    return _summarize_textured_gltf(_read_glb_json(path))


def format_image_for_hunyuan(
    image: "Image.Image",
    target_size: int = 512,
    target_ratio: float = 0.85,
    alpha_threshold: int = 40,
) -> "Image.Image":
    """
    Normalizes and frames an RGBA subject image for Hunyuan3D-2.1:
    1. Regularizes alpha mask: seals internal cavities/specular glares (ears, flowers)
       and eliminates soft table contact shadow smudges.
    2. Tight-crops to the subject bounding box, stripping unneeded margins.
    3. Rescales aspect-ratio preserving so max(w, h) = int(target_size * target_ratio).
    4. Eliminates LANCZOS anti-aliasing edge bleed (alpha < 64 -> 0) so no pale grey
       fringe exists at the bottom/perimeter when composited onto white.
    5. Centers subject onto a clean transparent RGBA square canvas (target_size x target_size)
       with guaranteed clear margin around the perimeter.
    """
    import numpy as np
    from PIL import Image
    from genie3d_api.segmentation import regularize_mask

    img = image.convert("RGBA")
    arr = np.array(img)
    clean_alpha = regularize_mask(arr[:, :, 3], min_alpha=alpha_threshold, max_hole_area=50000.0)
    clean_img = Image.merge("RGBA", (
        Image.fromarray(arr[:, :, 0]),
        Image.fromarray(arr[:, :, 1]),
        Image.fromarray(arr[:, :, 2]),
        Image.fromarray(clean_alpha)
    ))

    bbox = clean_img.getbbox()
    if bbox is None:
        return img.resize((target_size, target_size), Image.Resampling.LANCZOS)

    cropped = clean_img.crop(bbox)
    cw, ch = cropped.size

    max_dim = max(cw, ch)
    target_extent = int(target_size * target_ratio)
    scale = target_extent / max(max_dim, 1)
    new_w = max(1, int(round(cw * scale)))
    new_h = max(1, int(round(ch * scale)))

    resized = cropped.resize((new_w, new_h), Image.Resampling.LANCZOS)

    # Post-resize alpha clamping: strictly eliminate any anti-aliased halo/fringe
    # introduced by LANCZOS interpolation so coords = np.nonzero(mask) doesn't
    # leak into the clear margin:
    res_arr = np.array(resized)
    res_a = res_arr[:, :, 3]
    res_arr[:, :, 3] = np.where(res_a < 64, 0, res_a)
    resized_clean = Image.fromarray(res_arr)

    canvas = Image.new("RGBA", (target_size, target_size), (0, 0, 0, 0))
    offset_x = (target_size - new_w) // 2
    offset_y = (target_size - new_h) // 2
    canvas.paste(resized_clean, (offset_x, offset_y), resized_clean)
    return canvas


class GenerationJob:
    """
    Holds state for a single 2D→3D generation job.
    progress: 0.0–1.0
    logs: list of human-readable strings
    output_path: absolute path to the finished .glb (or None)
    error: exception string if failed
    done: set when finished (success or error)
    """

    def __init__(self, job_id: str, input_path: Optional[str] = None, generate_texture: bool = False, steps: int = 30, guidance: float = 7.5, octree_res: int = 256, bas_relief: bool = False, bas_relief_scale: float = 0.05, enhancement_mode: str = "depth_bas_relief", integration_method: str = "wei_klette", wk_lambda: float = 0.5, wk_mu: float = 0.5, mesh_upscale: bool = True, mesh_upscale_level: int = 1, auto_displacement: bool = True, prompt: Optional[str] = None, model_version: str = "2.1", photo_paths: Optional[list[str]] = None, mask_paths: Optional[list[str]] = None, seed: int = 0, previous_reconstruction_state: Optional[str] = None, preferred_source_id: Optional[str] = None, cached_fusion_only: bool = False, cadfit: bool = False, advanced_pbr: bool = False, semantic_materials: bool = False):
        self.job_id          = job_id
        self.input_path      = input_path
        self.prompt          = prompt
        self.model_version   = model_version
        self.photo_paths     = photo_paths
        self.mask_paths      = mask_paths
        self.seed = seed
        self.previous_reconstruction_state = previous_reconstruction_state
        self.preferred_source_id = preferred_source_id
        self.cached_fusion_only = cached_fusion_only
        self.cached_fusion_action = 'assemble'
        self.fusion25 = False
        self.image_settings = []
        self.reconstruction = None
        self.generate_texture = generate_texture
        self.cadfit = cadfit
        self.surface_finish = False
        self.surface_finish_options = {}
        self.surface_report = None
        self.advanced_pbr = advanced_pbr
        self.semantic_materials = semantic_materials
        self.material_report: Optional[dict] = None
        self.steps           = steps
        self.guidance        = guidance
        self.octree_res      = octree_res
        self.bas_relief      = bas_relief
        self.bas_relief_scale = bas_relief_scale
        self.enhancement_mode = enhancement_mode
        self.integration_method = integration_method
        self.wk_lambda       = wk_lambda
        self.wk_mu           = wk_mu
        self.mesh_upscale    = mesh_upscale
        self.mesh_upscale_level = mesh_upscale_level
        self.auto_displacement = auto_displacement
        self.progress: float = 0.0
        self.logs: list[str] = []
        self.output_path: Optional[str] = None
        self.error: Optional[str] = None
        self.done            = threading.Event()
        self.cancel_requested = threading.Event()
        self.status = "QUEUED"

    def request_cancel(self):
        if not self.done.is_set():
            self.status = "CANCELLING"
            self.cancel_requested.set()

    def _check_cancel(self, *_args):
        if self.cancel_requested.is_set():
            raise RuntimeError("Generation cancelled")

    def _log(self, msg: str):
        formatted = f"[Genie3D][{self.job_id}] {msg}\n"
        # Write directly to original stream so StdoutInterceptor does not capture and duplicate it
        try:
            if isinstance(sys.stdout, StdoutInterceptor):
                sys.stdout.original_stream.write(formatted)
                sys.stdout.original_stream.flush()
            else:
                sys.stdout.write(formatted)
                sys.stdout.flush()
        except UnicodeEncodeError:
            clean = formatted.encode("ascii", errors="replace").decode("ascii")
            if isinstance(sys.stdout, StdoutInterceptor):
                sys.stdout.original_stream.write(clean)
                sys.stdout.original_stream.flush()
            else:
                sys.stdout.write(clean)
                sys.stdout.flush()
        self.logs.append(msg + "\n")
        if len(self.logs) > 2000:
            self.logs = self.logs[-1500:]



    def run(self):
        """Execute the full pipeline in the calling thread."""
        sys_logger = setup_logger()
        start_resource_monitor(sys_logger)
        
        original_stdout = sys.stdout
        original_stderr = sys.stderr
        
        sys.stdout = StdoutInterceptor(self, original_stdout, sys_logger)
        sys.stderr = StdoutInterceptor(self, original_stderr, sys_logger)
        
        # Monkey-patch tqdm so it doesn't bypass our intercepted stderr by caching it on import
        try:
            import tqdm
            _original_tqdm_init = tqdm.tqdm.__init__
            def _patched_tqdm_init(self_obj, *args, **kwargs):
                if kwargs.get('file') is None:
                    kwargs['file'] = sys.stderr
                _original_tqdm_init(self_obj, *args, **kwargs)
            tqdm.tqdm.__init__ = _patched_tqdm_init
        except ImportError:
            pass

        # Suppress PyTorch internal deprecation warnings
        import warnings
        warnings.filterwarnings("ignore", category=FutureWarning)
        warnings.filterwarnings("ignore", message=".*sdp_kernel.*")

        try:
            import torch
            from PIL import Image

            self._check_cancel()
            self.status = "RUNNING"
            self._log("Initialising GPU…")
            self.progress = 0.05
            gc.collect()
            empty_device_cache()

            # Pre-flight host memory check
            try:
                import psutil
                vm = psutil.virtual_memory()
                avail_gb = vm.available / (1024 ** 3)
                self._log(f"Host hardware pre-flight: {avail_gb:.1f} GiB RAM available ({vm.percent}% physical RAM used).")
                if avail_gb < 1.5:
                    self._log("Notice: Low host RAM available. Purging caches...")
                    gc.collect()
            except Exception:
                pass

            if self.photo_paths:
                from genie3d_api.isolated_worker import run_isolated

                self._check_cancel()
                self._log("Releasing idle models before reconstruction…")
                release_generation_models()
                self._check_cancel()
                out_path = os.path.join(OUTPUT_DIR, f"{self.job_id}.glb")
                diagnostics = run_isolated(
                    ("genie3d_api.fusion_cached:refuse_saved" if self.cached_fusion_only else
                     "genie3d_api.fusion_25:run_engine" if self.fusion25 else "genie3d_api.fusion_pipeline:run_hybrid_reconstruction"),
                    args=([self.previous_reconstruction_state, out_path, self.preferred_source_id] if self.cached_fusion_only else [self.photo_paths, out_path]),
                    kwargs={"generate_texture": self.generate_texture and not self.semantic_materials, "action": self.cached_fusion_action,
                            "surface_finish": self.surface_finish, "surface_finish_options": self.surface_finish_options} if self.cached_fusion_only else {
                        "mask_paths": self.mask_paths,
                        "image_settings": self.image_settings,
                        "octree_res": self.octree_res,
                        "steps": self.steps,
                        "guidance": self.guidance,
                        "seed": self.seed,
                        "generate_texture": self.generate_texture and not self.semantic_materials,
                        "cadfit": self.cadfit,
                        "surface_finish": self.surface_finish,
                        "surface_finish_options": self.surface_finish_options,
                        "previous_state": self.previous_reconstruction_state,
                        "preferred_source_id": self.preferred_source_id,
                    },
                    log=self._log,
                    progress=lambda value: setattr(self, "progress", value),
                    check_cancel=self._check_cancel,
                )
                self.reconstruction = diagnostics
                self.surface_report = diagnostics.get('surface_finish')
                if (self.advanced_pbr or self.semantic_materials) and os.path.isfile(out_path):
                    try:
                        # Shape workers have exited; release any remaining host
                        # model owners before material admission, not only at job end.
                        release_generation_models()
                        gc.collect()
                        import trimesh  # type: ignore
                        from genie3d_api.materials import run_material_intelligence_pipeline
                        ref_img = (self.photo_paths[0] if self.photo_paths else self.input_path) or ""
                        calibrated_sources = None
                        if self.semantic_materials:
                            from pathlib import Path
                            from genie3d_api.materials.fusion_observations import prepare_fusion_observations
                            state_path = diagnostics.get('state_path') or str(Path(out_path).with_suffix('.reconstruction') / 'state.json')
                            calibrated_sources = prepare_fusion_observations(state_path,
                                Path(OUTPUT_DIR) / f'{self.job_id}-materials' / 'observations')
                        from genie3d_api.surfaces.document import load_mesh,capture_controls,retain_controls
                        loaded_obj = load_mesh(Path(out_path).read_bytes()) if (self.surface_report or {}).get('accepted') else trimesh.load(out_path)
                        surface_snapshot=capture_controls(loaded_obj)
                        processed_obj, self.material_report = run_material_intelligence_pipeline(
                            loaded_obj,
                            reference_image_path=ref_img,
                            advanced_pbr=self.advanced_pbr,
                            semantic_materials=self.semantic_materials,
                            work_dir=os.path.join(OUTPUT_DIR, f"{self.job_id}-materials"),
                            log=self._log,
                            check_cancel=self._check_cancel,
                            calibrated_sources=calibrated_sources,
                            progress=lambda value: setattr(self, 'progress', .93+.06*value),
                        )
                        retain_controls(surface_snapshot,processed_obj)
                        surface_snapshot=None
                        processed_obj.export(out_path)
                    except Exception as mat_err:
                        self._check_cancel()
                        # Camera/evidence preparation can fail before the shared
                        # provider creates a report. Surface that failure through
                        # the same completion contract as single-image materials.
                        self.material_report = {
                            'advanced_pbr_requested': self.advanced_pbr,
                            'semantic_materials_requested': self.semantic_materials,
                            **{key: {'applied': False, 'quality': 'failed', 'error': str(mat_err)}
                               for key, requested in (('advanced_pbr', self.advanced_pbr),
                                                      ('semantic_materials', self.semantic_materials)) if requested},
                        }
                        self._log(f"Warning: Material intelligence postprocess skipped ({mat_err}).")
                self.output_path = out_path
                self.progress = 1.0
                for warning in diagnostics.get("warnings", []):
                    self._log(warning)
                label = 'Genie Fusion accepted' if diagnostics.get('regional_fusion', {}).get('decision') == 'accepted' else 'Preserved surface ready'
                if (diagnostics.get('cadfit') or {}).get('accepted'):
                    label = 'CADFit surface ready'
                self._log(
                    label + ': ' +
                    f"{diagnostics['camera_count']} cameras, "
                    f"{diagnostics.get('mesh_vertices', 0)} vertices, "
                    f"printable derivative validated={diagnostics.get('printable_validated', False)}, "
                    f"{diagnostics.get('elapsed_seconds', 0.0):.2f}s."
                )
                return

            # ── Stage 0 (if prompt provided directly): Generate 2D concept & mask ──
            if not self.input_path and self.prompt:
                self._log(f"Generating 2D concept image with background isolation from prompt: '{self.prompt}'…")
                self.progress = 0.08
                try:
                    from genie3d_api.concept_generator import generate_2d_concept
                    png_bytes, seed = generate_2d_concept(self.prompt)
                    self._log(f"2D isolated concept generated (seed={seed}). Segmenting with SAM 2…")
                    self.progress = 0.15

                    from genie3d_api.sam2_segmentation import segment_with_sam2_auto
                    rgba_bytes, bbox = segment_with_sam2_auto(png_bytes)

                    self.input_path = os.path.join(OUTPUT_DIR, f"{self.job_id}_prompt_input.png")
                    with open(self.input_path, "wb") as f:
                        f.write(rgba_bytes)
                    self._log(f"Clean SAM2 RGBA concept prepared: {self.input_path} (bbox: {bbox})")
                except Exception as t2i_err:
                    raise RuntimeError(f"Reference preparation failed: {t2i_err}") from t2i_err

            # Reference generation/segmentation must finish before shape weights load.
            self._check_cancel()
            pipeline = get_pipeline(model_version=self.model_version, log_fn=self._log)
            self._check_cancel()
            self.progress = 0.2

            self._log(f"Loading input image: {self.input_path}")
            input_image = Image.open(self.input_path).convert("RGBA")
            self._log(f"Image loaded: {input_image.size} (RGBA)")

            # Check if input has active alpha mask
            has_alpha = False
            alpha_data = input_image.getchannel('A')
            extrema = alpha_data.getextrema()
            if extrema[0] < 255:
                has_alpha = True
                self._log("Direct mask injection: Using clean SAM2 alpha silhouette (bypassing internal rembg/BiRefNet).")

            # ── Boundary Formatting for Hunyuan3D ──────────────────────────
            # Clean contact shadow noise, tight-crop, and center onto 512x512 canvas (88% subject ratio)
            formatted_image = format_image_for_hunyuan(input_image, target_size=512, target_ratio=0.88, alpha_threshold=16)
            self._log(f"Intermediate handoff formatted: {input_image.size} -> {formatted_image.size} (centered, 88% subject ratio)")

            # Dump exact input images to disk for debugging and verification
            try:
                # 1. Raw image passed into generator
                input_image.save(os.path.join(OUTPUT_DIR, "_debug_hunyuan_raw.png"))

                # 2. Formatted RGBA image passed into Hunyuan3D pipeline
                formatted_image.save(os.path.join(OUTPUT_DIR, "_debug_hunyuan_in.png"))

                # 3. White background composite (exact visual input seen by DINOv2 encoder)
                composite_white = Image.new("RGB", formatted_image.size, (255, 255, 255))
                composite_white.paste(formatted_image, mask=formatted_image.split()[3])
                composite_white.save(os.path.join(OUTPUT_DIR, "_debug_hunyuan_in_composite.png"))

                self._log("Dumped debug images: _debug_hunyuan_raw.png, _debug_hunyuan_in.png, _debug_hunyuan_in_composite.png")
            except Exception as dbg_err:
                self._log(f"Notice: Failed saving debug images: {dbg_err}")

            self.progress = 0.25

            self._log(f"Running geometry flow-matching ({self.steps} steps, guidance {self.guidance}, octree {self.octree_res})…")
            mesh = pipeline(
                image=formatted_image,
                callback=self._check_cancel, callback_steps=1,
                num_inference_steps=self.steps,
                guidance_scale=self.guidance,
                octree_resolution=self.octree_res,
            )[0]
            self._check_cancel()
            self.progress = 0.75
            self._log("Shape generation complete.")

            # ── Stage 1b (optional): Frontal bas-relief enhancement ────────────
            if self.bas_relief and self.enhancement_mode == "depth_bas_relief":
                self._log("Running frontal bas-relief enhancement (DA3 depth)…")
                try:
                    import trimesh as _trimesh
                    from genie3d_api.frontal_bas_relief import apply_frontal_bas_relief, get_depth_estimator
                    # Load the mesh from the Hunyuan3D mesh object
                    # Hunyuan3D returns a trimesh-compatible object with .export()
                    # Export to bytes and reload as trimesh for guaranteed compatibility
                    _buf = io.BytesIO()
                    mesh.export(_buf, file_type="glb")
                    _buf.seek(0)
                    _tri_mesh = _trimesh.load(_buf, file_type="glb", force="mesh")
                    self._log(f"  Base mesh: {len(_tri_mesh.vertices)} verts, {len(_tri_mesh.faces)} faces")

                    _depth_est = get_depth_estimator()  # singleton, loads once
                    _tri_mesh  = apply_frontal_bas_relief(
                        _tri_mesh,
                        formatted_image,
                        depth_estimator=_depth_est,
                        extrusion_scale=self.bas_relief_scale,
                    )
                    self._log(f"  Enhanced mesh: {len(_tri_mesh.vertices)} verts, {len(_tri_mesh.faces)} faces")
                    # Replace the mesh object for downstream export / texgen
                    mesh = _tri_mesh
                except Exception as _br_exc:
                    self._log(f"  [WARN] Bas-relief failed (continuing without): {_br_exc}")
            # ── Stage 1c (optional): Normal-map micro-geometry transplant ──────
            if self.bas_relief and self.enhancement_mode == "normal_transplant":
                self._log("Running normal-map geometry transplant…")
                try:
                    import trimesh as _trimesh
                    from genie3d_api.normal_estimator import get_normal_estimator
                    from genie3d_api.geometry_transplant import SurfaceIntegrator, MeshTransplantEngine
                    
                    _buf = io.BytesIO()
                    mesh.export(_buf, file_type="glb")
                    _buf.seek(0)
                    _tri_mesh = _trimesh.load(_buf, file_type="glb", force="mesh")
                    self._log(f"  Base mesh: {len(_tri_mesh.vertices)} verts, {len(_tri_mesh.faces)} faces")
                    
                    normal_est = get_normal_estimator()
                    normal_map = normal_est.infer_normals(formatted_image.convert("RGB"))
                    
                    integrator = SurfaceIntegrator(normal_map, max_pq=4.0)
                    if self.integration_method == "frankot_chellappa":
                        Z = integrator.solve_frankot_chellappa()
                    elif self.integration_method == "wei_klette":
                        Z = integrator.solve_wei_klette(lam=self.wk_lambda, mu=self.wk_mu)
                    else:
                        Z = integrator.solve_poisson_dct()
                        
                    engine = MeshTransplantEngine(_tri_mesh)
                    
                    bbox = formatted_image.getbbox()
                    if bbox:
                        w, h = formatted_image.size
                        crop_box = (bbox[0]/w, bbox[1]/h, bbox[2]/w, bbox[3]/h)
                    else:
                        crop_box = (0.0, 0.0, 1.0, 1.0)
                        
                    _tri_mesh = engine.apply_transplant(
                        heightfield=Z,
                        crop_box_normalized=crop_box,
                        max_displacement=-1.0 if self.auto_displacement else self.bas_relief_scale,
                        feather_radius=35,
                        subdivide_iterations=self.mesh_upscale_level if self.mesh_upscale else 0
                    )
                    
                    self._log(f"  Enhanced mesh: {len(_tri_mesh.vertices)} verts, {len(_tri_mesh.faces)} faces")
                    mesh = _tri_mesh
                except Exception as _br_exc:
                    import traceback
                    self._log(f"  [WARN] Normal transplant failed: {_br_exc}\n{traceback.format_exc()}")
            self.progress = 0.78

            if self.cadfit:
                from genie3d_api.cadfit_finish import finish_mesh
                # Release shape and enhancement owners before the CPU CAD kernel.
                pipeline = None
                release_mesh_model_owners()
                gc.collect()
                empty_device_cache()
                mesh, self.cadfit_report = finish_mesh(mesh,
                    os.path.join(OUTPUT_DIR, f"{self.job_id}-cadfit"),
                    log=self._log, check_cancel=self._check_cancel)

            # ── Stage 2 (optional): Texture generation ─────────────────────
            if self.surface_finish:
                from genie3d_api.surfaces.finish import finish_mesh
                pipeline = None
                release_mesh_model_owners()
                gc.collect()
                empty_device_cache()
                mesh, self.surface_report = finish_mesh(mesh,
                    os.path.join(OUTPUT_DIR, f"{self.job_id}-surface"), self.surface_finish_options,
                    log=self._log, check_cancel=self._check_cancel)

            from genie3d_api.surfaces.document import capture_controls, retain_controls
            surface_snapshot=capture_controls(mesh)
            if self.generate_texture and not self.semantic_materials:
                # The shape cache and this local variable otherwise keep the
                # full DiT/VAE/conditioner stack alive while paint loads.
                # Releasing both owners is essential on laptop-class systems.
                self._log("Releasing shape pipeline before UV texture painting…")
                pipeline = None
                unload_pipeline()
                gc.collect()
                empty_device_cache()

                self._log("Loading Hunyuan3D UV texture pipeline…")
                tex_pipeline = load_texture_pipeline(log_fn=self._log)
                self._log("Running UV texture painting…")
                from genie3d_api.surfaces.document import paint_preserving_controls
                mesh,texture_error = paint_preserving_controls(mesh,tex_pipeline,image=formatted_image)
                if texture_error:
                    self.material_report={'texture_error':texture_error,'geometry_retained':True}
                    self._log('Texture failed; editable surface retained: '+texture_error)
                self.progress = 0.90
                if not texture_error:self._log("Texture generation complete.")
                tex_pipeline = None
                gc.collect()
                empty_device_cache()


            self._check_cancel()
            # ── Stage 3 (optional): Dual Material Intelligence ─────────────
            if self.advanced_pbr or self.semantic_materials:
                self._check_cancel()
                # The geometry pipeline is no longer needed. Its local owner
                # and cache must both go before a trained material child loads.
                pipeline = None
                release_mesh_model_owners()
                gc.collect()
                empty_device_cache()
                self.progress = 0.93
                from genie3d_api.materials import run_material_intelligence_pipeline
                ref_img_path = self.input_path or os.path.join(OUTPUT_DIR, "_debug_hunyuan_in.png")
                mesh, self.material_report = run_material_intelligence_pipeline(
                    mesh,
                    reference_image_path=ref_img_path,
                    advanced_pbr=self.advanced_pbr,
                    semantic_materials=self.semantic_materials,
                    work_dir=os.path.join(OUTPUT_DIR, f"{self.job_id}-materials"),
                    log=self._log,
                    check_cancel=self._check_cancel,
                    progress=lambda value: setattr(self, 'progress', .93+.06*value),
                )

            # ── Export ─────────────────────────────────────────────────────
            retain_controls(surface_snapshot,mesh)
            surface_snapshot=None
            out_path = os.path.join(OUTPUT_DIR, f"{self.job_id}.glb")
            self._log(f"Exporting mesh -> {out_path}")
            mesh.export(out_path)

            material_applied = bool((self.material_report or {}).get('semantic_materials', {}).get('applied'))
            if ((self.generate_texture and not self.semantic_materials) or material_applied) and not (self.material_report or {}).get('texture_error'):
                texture_summary = validate_textured_glb(out_path)
                self._log(
                    "UV texture verified: "
                    f"{texture_summary['uv_primitives']} textured primitive(s), "
                    f"{texture_summary['embedded_images']} embedded image(s)."
                )

            # Sanity-check
            try:
                import trimesh  # type: ignore
                t = trimesh.load(out_path, force="mesh")
                self._log(f"Mesh verified: {len(t.vertices)} vertices, {len(t.faces)} faces.")
            except Exception:
                pass

            self.output_path = out_path
            self.progress = 1.0
            self._log("[OK] Generation complete!")

        except torch.cuda.OutOfMemoryError as oom:
            import traceback
            raw_tb = traceback.format_exc()
            self.error = "GPU Out of Memory (CUDA OOM). Please lower octree resolution (e.g. to 192 or 256) or disable texture generation."
            sys_logger.error(f"[ERROR] CUDA OOM: {oom}\n{raw_tb}")
            self._log(f"[ERROR] Out of Memory: {self.error}")
            empty_device_cache()
        except (MemoryError, SystemError) as mem_err:
            import traceback
            raw_tb = traceback.format_exc()
            self.error = "System RAM Exhaustion (Host OOM). The system ran out of physical host memory during 3D generation. Please close other heavy background apps and retry."
            sys_logger.error(f"[ERROR] Host RAM OOM: {mem_err}\n{raw_tb}")
            self._log(f"[ERROR] Out of System Memory: {self.error}")
            try:
                gc.collect()
            except Exception:
                pass
        except Exception as exc:
            import traceback
            raw_tb = traceback.format_exc()
            self.error = format_error(exc, raw_tb)
            sys_logger.error(f"[ERROR] Generation failed: {exc}\n{raw_tb}")
            self._log(f"[ERROR] Error: {self.error}")
        finally:
            gc.collect()
            empty_device_cache()
            sys.stdout = original_stdout
            sys.stderr = original_stderr
            pipeline = None
            tex_pipeline = None

            # Model ownership ends with the job on every hardware tier. Drop
            # live owners before collecting allocator caches; do not retain idle
            # CPU-offloaded tensors merely because the GPU has spare capacity.
            try:
                release_generation_models()
            except Exception as e:
                print(f"[Genie3D] Post-generation unload error: {e}", flush=True)
            # Cached re-fusion borrows durable project assets, not upload temps.
            if not self.cached_fusion_only and (self.photo_paths or self.mask_paths):
                for path in dict.fromkeys((self.photo_paths or []) + (self.mask_paths or [])):
                    try:
                        if os.path.isfile(path):
                            os.unlink(path)
                    except OSError as error:
                        print(f"[Genie3D] Temporary photo cleanup notice: {error}", flush=True)
            self.status = "CANCELLED" if self.cancel_requested.is_set() else "FAILED" if self.error else "SUCCEEDED"
            if self.status == "CANCELLED":
                self.error = "Generation cancelled"
            elif self.status in ("SUCCEEDED", "FAILED"):
                from genie3d_api.notifications_store import emit_notification
                if self.status == "SUCCEEDED":
                    msg = (self.prompt or "").strip()[:160] or "Your 3D model finished generating."
                    emit_notification(
                        category="generation",
                        severity="success",
                        title="3D model ready",
                        message=msg,
                        dedupe_key=f"gen-done:{self.job_id}",
                    )
                else:
                    emit_notification(
                        category="generation",
                        severity="error",
                        title="3D generation failed",
                        message=str(self.error or "Generation failed.")[:240],
                        dedupe_key=f"gen-fail:{self.job_id}",
                    )
            release_hardware_lock(self.job_id)
            self.done.set()



# ── Public API & Self-Healing Lock Management ────────────────────────────────

_jobs: dict[str, GenerationJob] = {}
_jobs_lock = threading.Lock()
_hardware_state_lock = threading.RLock()
_current_active_job_id: Optional[str] = None
_active_worker_thread: Optional[threading.Thread] = None


def is_busy() -> bool:
    # A reservation is busy even before its worker starts. Never reclaim it on a poll.
    return arbiter.locked() or bool(_active_worker_thread and _active_worker_thread.is_alive())


def force_reset_hardware(reason: str = "manual reset") -> dict:
    """
    Forcefully releases the hardware lock, reaps lingering jobs,
    resets active thread references, and purges GPU memory.
    """
    global _current_active_job_id, _active_worker_thread
    print(f"[Genie3D] Hardware lock reset invoked: {reason}", flush=True)
    with _hardware_state_lock:
        if arbiter.locked() or (_active_worker_thread is not None and _active_worker_thread.is_alive()):
            job = get_job(_current_active_job_id) if _current_active_job_id else None
            if job is not None:
                job.request_cancel()
            return {"status": "cancelling", "reason": reason, "busy": True}
        # Idle cleanup is itself hardware work. Close the check/cleanup race
        # against both batch admission and a new interactive request.
        if not arbiter.acquire_exclusive('hardware-reset'):
            return {"status": "busy", "reason": reason, "busy": True}
        _current_active_job_id = None
        _active_worker_thread = None

    with _jobs_lock:
        for job in _jobs.values():
            if not job.done.is_set():
                job.error = f"Job cancelled / reset ({reason})"
                job.done.set()

    try:
        unload_pipeline()
        gc.collect()
        empty_device_cache()
    finally:
        arbiter.release('hardware-reset')

    return {"status": "ok", "reason": reason, "busy": False}


def acquire_hardware_lock(job_id: str) -> bool:
    """Attempt to acquire hardware lock non-blockingly, auto-clearing stale locks."""
    global _current_active_job_id, _active_worker_thread

    # Stale-owner metadata and arbiter admission form one transaction. Two
    # callers must not both observe a dead predecessor and reclaim a successor.
    with _hardware_state_lock:
        if _active_worker_thread is not None and not _active_worker_thread.is_alive():
            if _current_active_job_id:
                arbiter.release(_current_active_job_id)
            _current_active_job_id = None
            _active_worker_thread = None
        acquired = arbiter.acquire_exclusive(job_id)
        if acquired:
            _current_active_job_id = job_id
        return acquired


def release_hardware_lock(job_id: Optional[str] = None):
    """Only the owner may release a reservation; stale jobs cannot release a successor."""
    global _current_active_job_id, _active_worker_thread
    with _hardware_state_lock:
        if job_id is None or _current_active_job_id != job_id:
            return
        _current_active_job_id = None
        _active_worker_thread = None
        arbiter.release(job_id)


def submit_job(
    job_id: str,
    input_path: Optional[str] = None,
    generate_texture: bool = False,
    steps: int = 30,
    guidance: float = 7.5,
    octree_res: int = 256,
    bas_relief: bool = False,
    bas_relief_scale: float = 0.05,
    enhancement_mode: str = "depth_bas_relief",
    integration_method: str = "wei_klette",
    wk_lambda: float = 0.5,
    wk_mu: float = 0.5,
    mesh_upscale: bool = True,
    mesh_upscale_level: int = 1,
    auto_displacement: bool = True,
    prompt: Optional[str] = None,
    model_version: str = "2.1",
    photo_paths: Optional[list[str]] = None,
    mask_paths: Optional[list[str]] = None,
    seed: int = 0,
    previous_reconstruction_state: Optional[str] = None,
    preferred_source_id: Optional[str] = None,
    cached_fusion_only: bool = False,
    cached_fusion_action: str = 'assemble',
    cadfit: bool = False,
    surface_finish: bool = False,
    surface_finish_options: Optional[dict] = None,
    fusion25: bool = False,
    image_settings: Optional[list[dict]] = None,
    advanced_pbr: bool = False,
    semantic_materials: bool = False,
) -> GenerationJob:
    """Create and immediately start a generation job in a daemon thread after acquiring hardware lock."""
    global _active_worker_thread

    if advanced_pbr or semantic_materials:
        from genie3d_api.materials import require_trained_backends
        require_trained_backends(advanced_pbr=advanced_pbr, semantic_materials=semantic_materials)

    from genie3d_api.surfaces.finish import validate_request
    surface_options = validate_request(surface_finish, cadfit, surface_finish_options)

    # Auto-reap any stale lock state before attempting acquire
    if is_busy():
        raise RuntimeError("Generation already in progress on hardware")

    if not acquire_hardware_lock(job_id):
        raise RuntimeError("Generation already in progress on hardware")

    try:
        job = GenerationJob(
            job_id, input_path, generate_texture, steps, guidance, octree_res,
            bas_relief, bas_relief_scale, enhancement_mode, integration_method,
            wk_lambda, wk_mu, mesh_upscale, mesh_upscale_level, auto_displacement,
            cadfit=cadfit, prompt=prompt, model_version=model_version, photo_paths=photo_paths, mask_paths=mask_paths,
            seed=seed, previous_reconstruction_state=previous_reconstruction_state, preferred_source_id=preferred_source_id, cached_fusion_only=cached_fusion_only,
        )
        job.cached_fusion_action = cached_fusion_action
        job.fusion25 = fusion25
        job.image_settings = image_settings or []
        job.advanced_pbr = advanced_pbr
        job.semantic_materials = semantic_materials
        job.surface_finish = surface_finish
        job.surface_finish_options = surface_options
        with _jobs_lock:
            _jobs[job_id] = job
        t = threading.Thread(target=job.run, daemon=True, name=f"gen-{job_id}")
        _active_worker_thread = t
        t.start()
        return job
    except Exception as exc:
        release_hardware_lock(job_id)
        raise exc


def get_job(job_id: str) -> Optional[GenerationJob]:
    with _jobs_lock:
        return _jobs.get(job_id)


def cleanup_job(job_id: str):
    """Remove a completed job from the registry."""
    with _jobs_lock:
        _jobs.pop(job_id, None)

