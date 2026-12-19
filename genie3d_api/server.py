"""
server.py — Genie 3D FastAPI backend
Exposes:
  GET  /health
  POST /segment          → RGBA PNG + bbox JSON
  POST /generate         → { job_id }
  GET  /status/{job_id}  → SSE stream (text/event-stream)
  GET  /download/{job_id}→ GLB file stream
  POST /export           → converted STL / OBJ file
"""

import asyncio
import io
import json
import os
import sys

# Prevent PyTorch CUDA allocator fragmentation on 8 GB GPUs
os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"
import uuid
import time
from pathlib import Path
from typing import Optional, List
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse, JSONResponse

# ── Bootstrap Python path so hy3dgen resolves ────────────────────────────────

_root = Path(__file__).parent.parent
_config_path = _root / "config.json"

def _cfg() -> dict:
    if _config_path.exists():
        with open(_config_path, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}

CONFIG = _cfg()
from genie3d_api.runtime_paths import PACKAGED, OUTPUT, HUNYUAN_WEIGHTS
if PACKAGED:
    CONFIG = {'output_dir': str(OUTPUT), 'weights_path': str(HUNYUAN_WEIGHTS)}
HUNYUAN3D_PATH = CONFIG.get("hunyuan3d_path", str(_root / "Hunyuan3D"))
OUTPUT_DIR     = CONFIG.get("output_dir",     str(_root / "output"))
API_PORT       = int(CONFIG.get("api_port", 8765))
os.environ["HY3DGEN_MODELS"] = CONFIG.get("weights_path", str(_root / "Hunyuan3D-weights"))

if HUNYUAN3D_PATH not in sys.path:
    sys.path.insert(0, HUNYUAN3D_PATH)

os.makedirs(OUTPUT_DIR, exist_ok=True)

# ── App ───────────────────────────────────────────────────────────────────────

def begin_batch_recovery():
    from genie3d_api.batch_scheduler import get_manager
    import threading
    thread = threading.Thread(target=get_manager().recover_startup, daemon=True, name='batch-recovery')
    thread.start()
    return thread

async def stop_batches():
    from genie3d_api.batch_scheduler import get_manager
    await asyncio.to_thread(get_manager().close)

def begin_schedule_engine():
    from genie3d_api.schedule_engine import get_schedule_engine
    from genie3d_api.remote_sessions import remote_sessions
    remote_sessions.availability = generation_availability
    remote_sessions.recover_work()
    engine = get_schedule_engine()
    engine.dispatch_remote = remote_sessions.dispatch_due
    engine.start_background()

async def stop_schedules():
    from genie3d_api.schedule_engine import get_schedule_engine
    await asyncio.to_thread(get_schedule_engine().close)

async def stop_notifications():
    from genie3d_api.notifications_store import get_notification_store
    get_notification_store().close()

@asynccontextmanager
async def application_lifespan(_app):
    # Recovery hashes disk artifacts in its own thread; health remains available.
    begin_batch_recovery()
    begin_schedule_engine()
    try:
        yield
    finally:
        await stop_schedules()
        await stop_notifications()
        await stop_batches()

app = FastAPI(title="Genie 3D API", version="1.0.0", lifespan=application_lifespan)
from genie3d_api.materials.routes import router as material_reconstruction_router
app.include_router(material_reconstruction_router)
from genie3d_api.surfaces.routes import router as surface_router
app.include_router(surface_router)
from genie3d_api.cookie_cutter_routes import router as cookie_cutter_router
app.include_router(cookie_cutter_router)
from genie3d_api.model_downloads import router as model_downloads_router
app.include_router(model_downloads_router)
if PACKAGED:
    from genie3d_api.installer_setup import router as installer_setup_router
    app.include_router(installer_setup_router)
from genie3d_api.project_transfer import router as project_transfer_router
app.include_router(project_transfer_router)
from genie3d_api.project_library import router as project_library_router
app.include_router(project_library_router)
from genie3d_api.batch_routes import router as batch_router
app.include_router(batch_router)

from genie3d_api.companion_receiver import router as companion_router
app.include_router(companion_router)
from genie3d_api.notifications_routes import router as notifications_router
app.include_router(notifications_router)
from genie3d_api.schedule_routes import router as schedule_router
app.include_router(schedule_router)
from genie3d_api.remote_session_routes import router as remote_session_router
app.include_router(remote_session_router)

@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    import traceback
    trace = traceback.format_exc()
    print(f"[GLOBAL_EXCEPTION] {exc}\n{trace}", flush=True)
    try:
        with open(Path(OUTPUT_DIR) / 'global_crash.txt', "w", encoding="utf-8") as f:
            f.write(f"URL: {request.url}\nException: {exc}\n{trace}")
    except Exception:
        pass
    return JSONResponse(status_code=500, content={"detail": f"{type(exc).__name__}: {str(exc)}", "trace": trace})

# Boot status state
BOOT_PROGRESS = 0
BOOT_STATUS = "Starting API Server..."
BOOT_ERROR = None

def _background_preload():
    global BOOT_PROGRESS, BOOT_STATUS, BOOT_ERROR
    time.sleep(0.5) # Allow server to bind first
    
    try:
        from genie3d_api.orchestrator.model_orchestrator import get_orchestrator
        from genie3d_api.hardware_arbiter import arbiter
        try:
            # Wait only for in-process interactive generation, never for an
            # isolated batch worker subprocess (which runs in its own process
            # and must not freeze API boot status at 0%).
            while any(r.exclusive for r in arbiter.reservations()) or get_orchestrator().is_busy():
                time.sleep(1.0)
        except Exception:
            pass

        BOOT_STATUS = "Loading Segmentation Models..."
        BOOT_PROGRESS = 20
        try:
            import genie3d_api.sam2_segmentation
            BOOT_PROGRESS = 60
        except Exception as e:
            import sys, traceback
            print(f"Warning: SAM 2 preload failed on startup: {e}\n{traceback.format_exc()}", file=sys.stderr)
            
        BOOT_STATUS = "Loading Generation Runner..."
        BOOT_PROGRESS = 80
        try:
            import genie3d_api.gen_runner
        except Exception as e:
            pass
            
        BOOT_STATUS = "API Ready"
        BOOT_PROGRESS = 100
    except Exception as top_err:
        import sys, traceback
        BOOT_STATUS = "ERROR"
        BOOT_ERROR = f"{type(top_err).__name__}: {str(top_err)}"
        print(f"Critical Boot Failure: {top_err}\n{traceback.format_exc()}", file=sys.stderr)
    
_boot_started = False
_boot_lock = asyncio.Lock()
gpu_lifecycle_lock = asyncio.Lock()

def interactive_model_reservation():
    """Keep segmentation's model work inside the shared hardware boundary."""
    from genie3d_api.hardware_arbiter import arbiter
    owner = f'segmentation-{uuid.uuid4()}'
    if not arbiter.acquire_exclusive(owner):
        raise HTTPException(409, 'Another image, mesh or batch generation is using the hardware.')
    try:
        yield
    finally:
        arbiter.release(owner)

@app.post("/start_boot")
async def start_boot():
    global _boot_started
    if PACKAGED:
        from genie3d_api.installer_setup import setup_complete
        if not setup_complete():
            return {'status': 'setup_required'}
    async with _boot_lock:
        if not _boot_started:
            _boot_started = True
            import threading
            threading.Thread(target=_background_preload, daemon=True).start()
    return {"status": "started"}

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Health ────────────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    # A liveness probe must never import Torch/CUDA or initialize an engine.
    # Inspect only modules that application work has already initialized.
    state = "IDLE"
    diag_err = None
    try:
        orchestrator_module = sys.modules.get("genie3d_api.orchestrator.model_orchestrator")
        orchestrator = getattr(orchestrator_module, "_global_orchestrator", None)
        runner = sys.modules.get("genie3d_api.gen_runner")
        runner_busy = getattr(runner, "is_busy", None)
        if (orchestrator is not None and orchestrator.is_busy()) or (runner_busy and runner_busy()):
            state = "GENERATING"
    except Exception as e:
        state = "UNKNOWN"
        diag_err = str(e)

    response = {
        "status": "ok", 
        "app": "Genie 3D API", 
        "lifecycle_state": state
    }
    if diag_err:
        response["diagnostic_error"] = diag_err
    return response


@app.get("/boot_status")
async def boot_status():
    resp = {"progress": BOOT_PROGRESS, "status": BOOT_STATUS}
    if BOOT_ERROR:
        resp["error"] = BOOT_ERROR
    return resp


@app.get('/generation/availability')
def generation_availability():
    from genie3d_api.generation_availability import generation_availability as inspect_availability
    return inspect_availability(lifecycle_busy=gpu_lifecycle_lock.locked(),
                                submission_busy=_generate_route_lock.locked())


# ── Segment ───────────────────────────────────────────────────────────────────

@app.post("/segment", dependencies=[Depends(interactive_model_reservation)])
async def segment(
    image: UploadFile = File(...),
    mode: str = Form("auto"),              # "auto" | "manual"
    mask: Optional[UploadFile] = File(None),  # required when mode=="manual"
):
    """
    Auto or manual background removal.
    Returns multipart JSON + PNG image stream as base64 JSON body.
    """
    from genie3d_api.segmentation import remove_background, apply_manual_mask  # type: ignore

    img_bytes = await image.read()

    if mode == "manual" and mask is not None:
        mask_bytes = await mask.read()
        rgba_bytes, bbox = apply_manual_mask(img_bytes, mask_bytes)
    else:
        rgba_bytes, bbox = remove_background(img_bytes)

    # Pre-warm Hunyuan3D shapegen pipeline in background post-segmentation only on >= 12GB GPUs
    try:
        from genie3d_api.segmentation import get_hardware_profile
        hw = get_hardware_profile()
        if hw.get("vram_gb", 0.0) >= 12.0:
            from genie3d_api import gen_runner
            gen_runner.preload_pipeline_async()
    except Exception:
        pass

    import base64
    return JSONResponse({
        "bbox": bbox,
        "rgba_b64": base64.b64encode(rgba_bytes).decode(),
    })


# ── Segmentation Engines & Hardware Catalog ────────────────────────────────────

@app.get("/segmentation/engines")
def get_segmentation_engines():
    """Returns available segmentation engines catalog and detected hardware profile."""
    from genie3d_api.segmentation import list_engines, get_hardware_profile
    return {
        "hardware": get_hardware_profile(),
        "engines": list_engines(),
    }


# ── Progressive Tiered Segmentation Endpoints ─────────────────────────────────

@app.post("/segment/tier1_proposal", dependencies=[Depends(interactive_model_reservation)])
async def segment_tier1_proposal(
    image: UploadFile = File(...),
    target_size: int = Form(256),
    engine_preference: str = Form("rmbg_standard"),
):
    """
    Tier 1 Fast Salient Proposal (20-40 ms, Low VRAM):
    Downsamples proxy buffer, extracts salient contour candidates, scores them via:
      Score = AreaRatio * (1 - Dist(Center_box, Center_img) / MaxDist)
    and returns initial snapped crop box + coarse preview mask.
    """
    import io
    from PIL import Image, ImageOps
    from genie3d_api.segmentation import run_tier1_proposal

    img_bytes = await image.read()
    with Image.open(io.BytesIO(img_bytes)) as opened:
        pil_img = ImageOps.exif_transpose(opened).convert("RGB")

    try:
        result = run_tier1_proposal(
            pil_img,
            target_size=target_size,
            engine_preference=engine_preference,
        )
        return JSONResponse(result)
    finally:
        from genie3d_api.segmentation import unload_active_engine
        unload_active_engine()



@app.post("/segment/tier2_cropped", dependencies=[Depends(interactive_model_reservation)])
async def segment_tier2_cropped(
    image: UploadFile = File(...),
    bbox: str = Form("[]"),
    target_engine: str = Form("birefnet_general"),
    context_margin: float = Form(0.10),
    fill_cavities: bool = Form(True),
    max_hole_area: float = Form(50000.0),
    min_island_area: int = Form(2000),
    strip_shadows: bool = Form(True),
    smooth_boundaries: bool = Form(True),
):
    """
    Tier 2 Production Segmenter & Tier 3 Quality Gate:
    Crops native image strictly to Tier 1 BBox + 10% contextual margin.
    Executes BiRefNet General with:
      - Plinth Clipping Guard: Bottom edge collision -> +20% downward expansion & re-run.
      - Topological Discontinuity Gate: Multiple disconnected islands -> Hybrid SAM 2.1 Refiner.
      - Low-Contrast Fusion Gate: Edge contrast < threshold -> Depth Anything v2 cut.
    Composites final alpha matte back into native full-canvas dimensions.
    """
    import io
    import json
    from PIL import Image, ImageOps
    from genie3d_api.segmentation import run_tier2_and_3

    img_bytes = await image.read()
    with Image.open(io.BytesIO(img_bytes)) as opened:
        pil_img = ImageOps.exif_transpose(opened).convert("RGB")

    parsed_bbox = json.loads(bbox) if bbox and bbox != "[]" else [0, 0, pil_img.width, pil_img.height]
    if isinstance(parsed_bbox, dict):
        x1 = parsed_bbox.get("x", 0)
        y1 = parsed_bbox.get("y", 0)
        x2 = x1 + parsed_bbox.get("w", pil_img.width)
        y2 = y1 + parsed_bbox.get("h", pil_img.height)
        parsed_bbox = [x1, y1, x2, y2]

    try:
        result = run_tier2_and_3(
            pil_img,
            tier1_bbox=parsed_bbox,
            target_engine=target_engine,
            context_margin=context_margin,
            fill_cavities=fill_cavities,
            max_hole_area=max_hole_area,
            min_island_area=min_island_area,
            strip_shadows=strip_shadows,
            smooth_boundaries=smooth_boundaries,
        )
        return JSONResponse(result)
    finally:
        from genie3d_api.segmentation import unload_active_engine
        unload_active_engine()



@app.post("/pipeline/prewarm")
async def pipeline_prewarm():
    """
    Asynchronously pre-allocates downstream 3D mesh synthesis pipeline context
    (e.g., Hunyuan3D / TRELLIS) while user adjusts bounding box or evaluates preview.
    """
    from genie3d_api.orchestrator.model_orchestrator import get_orchestrator
    if get_orchestrator().is_busy():
        return JSONResponse({"status": "error", "message": "Pipeline busy, skipping prewarm"})
    try:
        from genie3d_api import gen_runner
        if gen_runner.is_busy():
            return JSONResponse({"status": "error", "message": "Pipeline busy, skipping prewarm"})
        gen_runner.preload_pipeline_async()
        return JSONResponse({"status": "ok", "message": "Downstream 3D pipeline pre-warm scheduled"})
    except Exception as e:
        return JSONResponse({"status": "error", "message": str(e)}, status_code=500)


@app.post("/pipeline/unload")
async def pipeline_unload():
    """
    Forces complete release of Hunyuan3D and T2I pipelines from VRAM.
    Frees GPU memory for WebGL canvas and ensures subsequent T2I or 3D jobs have maximum headroom.
    """
    if gpu_lifecycle_lock.locked():
        return JSONResponse({"status": "error", "message": "Pipeline busy, cannot unload"}, status_code=429)
    try:
        from genie3d_api import gen_runner
        if gen_runner.is_busy():
             return JSONResponse({"status": "error", "message": "Pipeline busy, cannot unload"}, status_code=429)
        from genie3d_api.orchestrator import get_orchestrator
        if get_orchestrator().is_busy():
             return JSONResponse({"status": "error", "message": "Pipeline busy, cannot unload"}, status_code=429)

        gen_runner.unload_pipeline()
        get_orchestrator().purge_gpu_memory()
        return JSONResponse({"status": "ok", "message": "All generative pipelines unloaded from VRAM"})
    except Exception as e:
        return JSONResponse({"status": "error", "message": str(e)}, status_code=500)


@app.post("/memory/clean")
async def clean_idle_memory():
    """Release only Genie's idle models. Never reset jobs or touch other processes."""
    from genie3d_api import gen_runner
    from genie3d_api.orchestrator import get_orchestrator
    import psutil
    import gc
    owner = f"memory-clean-{uuid.uuid4()}"
    if gpu_lifecycle_lock.locked() or _generate_route_lock.locked():
        raise HTTPException(409, "Finish generation before cleaning memory.")
    if not gen_runner.acquire_hardware_lock(owner):
        raise HTTPException(409, "Finish generation before cleaning memory.")
    # No await during cleanup: segmentation handlers also run on this event loop.
    # The hardware reservation additionally excludes background mesh/concept jobs.
    try:
        before = psutil.Process().memory_info().rss
        get_orchestrator().purge_gpu_memory()
        gc.collect()
        trimmed = False
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            psapi = ctypes.WinDLL("psapi", use_last_error=True)
            kernel.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.EmptyWorkingSet.argtypes = [wintypes.HANDLE]
            psapi.EmptyWorkingSet.restype = wintypes.BOOL
            trimmed = bool(psapi.EmptyWorkingSet(kernel.GetCurrentProcess()))
        after = psutil.Process().memory_info().rss
        return {"status": "ok", "released_bytes": max(0, before - after),
                "process_bytes": after, "working_set_trimmed": trimmed}
    finally:
        gen_runner.release_hardware_lock(owner)



# ── Segment SAM 2 / Multi-Engine ───────────────────────────────────────────────

@app.post("/segment_sam2", dependencies=[Depends(interactive_model_reservation)])
async def segment_sam2(
    image: UploadFile = File(...),
    mode: str = Form("auto"),                     # "auto" | "points"
    engine_id: str = Form("birefnet_general"),    # Segmentation engine ID
    extraction_mode: str = Form("whole-object"),  # "whole-object" | "multi-part"
    fill_cavities: bool = Form(True),
    strip_shadows: bool = Form(True),
    smooth_boundaries: bool = Form(True),
    min_island_area: int = Form(2000),
    max_hole_area: float = Form(50000.0),
    precache_interactive: bool = Form(False),
    box: str = Form("[]"),                        # [x1, y1, x2, y2]
    polygon: str = Form("[]"),                    # [[x1, y1], [x2, y2], ...]
    points: str = Form("[]"),                     # [[x,y],…]  (new callers)
    labels: str = Form("[]"),                     # [1,0,…]    (new callers)
    point_coords: str = Form("[]"),               # alias used by legacy magic-wand calls
    point_labels: str = Form("[]"),               # alias used by legacy magic-wand calls
):
    """
    Modular Segmentation Engine endpoint.
    mode="auto"   → Multi-Engine segmentation (BiRefNet, Grounded SAM 2.1, Depth-Guided, Studio Delta, etc.)
    mode="lasso"  → Localized ROI circle-to-select segmentation inside user drawn loop.
    mode="points" → Prompted segmentation using provided coordinates.

    Accepts both `points`/`labels` and the legacy `point_coords`/`point_labels`
    aliases so existing and new callers both work without changes.

    Returns JSON: { bbox, rgba_b64, fallback, error, engine_used }
    """
    img_bytes = await image.read()
    fallback_used = False
    error_msg = None
    engine_used = engine_id

    # Resolve field aliases: prefer non-empty value, fall back to alias
    resolved_points = points if points and points != "[]" else point_coords
    resolved_labels = labels if labels and labels != "[]" else point_labels

    try:
        try:
            if mode == "lasso" or (polygon and polygon != "[]") or (box and box != "[]"):
                from genie3d_api.segmentation import segment_with_lasso
                rgba_bytes, bbox = segment_with_lasso(
                    img_bytes,
                    polygon=polygon,
                    box=box,
                    engine_id=engine_id,
                    extraction_mode=extraction_mode,
                    fill_cavities=fill_cavities,
                    strip_shadows=strip_shadows,
                    smooth_boundaries=smooth_boundaries,
                    min_island_area=min_island_area,
                    max_hole_area=max_hole_area,
                )
                engine_used = f"lasso_{engine_id}"
            elif mode == "points":
                pts  = json.loads(resolved_points  or "[]")
                lbls = json.loads(resolved_labels  or "[]")
                if pts:
                    from genie3d_api.sam2_segmentation import segment_with_sam2_points
                    rgba_bytes, bbox = segment_with_sam2_points(img_bytes, pts, lbls)
                    engine_used = "sam2_points"
                else:
                    from genie3d_api.segmentation import remove_background
                    rgba_bytes, bbox = remove_background(
                        img_bytes,
                        engine_id=engine_id,
                        extraction_mode=extraction_mode,
                        fill_cavities=fill_cavities,
                        strip_shadows=strip_shadows,
                        smooth_boundaries=smooth_boundaries,
                        min_island_area=min_island_area,
                        max_hole_area=max_hole_area,
                    )
            else:
                # mode == "auto": Use selected engine via engine_registry with topology cleanup
                from genie3d_api.segmentation import remove_background
                rgba_bytes, bbox = remove_background(
                    img_bytes,
                    engine_id=engine_id,
                    extraction_mode=extraction_mode,
                    fill_cavities=fill_cavities,
                    strip_shadows=strip_shadows,
                    smooth_boundaries=smooth_boundaries,
                    min_island_area=min_island_area,
                    max_hole_area=max_hole_area,
                )
        except Exception as e:
            import traceback
            error_msg = f"Segmentation error with engine {engine_id}: {str(e)}\n{traceback.format_exc()}"
            print(error_msg, file=sys.stderr)

            # Fallback to studio delta or standard rembg
            from genie3d_api.segmentation import remove_background  # type: ignore
            rgba_bytes, bbox = remove_background(
                img_bytes,
                engine_id="studio_delta",
                fill_cavities=fill_cavities,
                strip_shadows=strip_shadows,
                smooth_boundaries=smooth_boundaries,
            )
            fallback_used = True
            engine_used = "studio_delta"

    finally:
        if not precache_interactive:
            from genie3d_api.segmentation import purge_all_segmentation_vram
            purge_all_segmentation_vram(force_all=True)

    # Pre-cache interactive session in background for immediate Smart Brush responsiveness
    if precache_interactive:
        try:
            from genie3d_api.segmentation import interactive_session_manager
            await asyncio.to_thread(interactive_session_manager.set_image, img_bytes, "default")
        except Exception:
            pass

    import base64
    multiple_objects_detected = bbox.get("multiple_objects", False) if isinstance(bbox, dict) else False
    object_count = bbox.get("object_count", 1) if isinstance(bbox, dict) else 1

    return JSONResponse({
        "bbox": bbox,
        "rgba_b64": base64.b64encode(rgba_bytes).decode(),
        "fallback": fallback_used,
        "error": error_msg,
        "engine_used": engine_used,
        "multiple_objects_detected": multiple_objects_detected,
        "object_count": object_count,
    })


# ── Interactive Prompt Segmentation (Smart Brush SAM 2.1) ──────────────────────

@app.post("/segment/interactive_session/init", dependencies=[Depends(interactive_model_reservation)])
async def init_interactive_session(
    image: UploadFile = File(...),
    session_id: str = Form("default"),
):
    """
    Initialize or refresh the cached SAM 2.1 image embedding for real-time
    smart-brush prompt decoding (<25ms latency).
    """
    from genie3d_api.segmentation import interactive_session_manager
    img_bytes = await image.read()
    info = await asyncio.to_thread(interactive_session_manager.set_image, img_bytes, session_id)
    return JSONResponse({"status": "ok", **info})


@app.post("/segment/interactive_prompt", dependencies=[Depends(interactive_model_reservation)])
async def segment_interactive_prompt(
    points: str = Form("[]"),                      # [[x, y], ...]
    labels: str = Form("[]"),                      # [1, 0, ...] (1=add, 0=subtract)
    bbox: Optional[str] = Form(None),              # [x1, y1, x2, y2]
    mode: str = Form("add"),                       # "add" | "subtract"
    session_id: str = Form("default"),
    image: Optional[UploadFile] = File(None),      # Auto-init if session missing
):
    """
    Decode interactive Smart Brush prompts against cached SAM 2.1 image embeddings.
    Returns binary mask PNG base64 and bounding box with morphological cleanup.
    """
    from genie3d_api.segmentation import interactive_session_manager
    import base64

    # If session is not initialized and image is provided, initialize on the fly
    if not interactive_session_manager.has_session(session_id) and image is not None:
        img_bytes = await image.read()
        await asyncio.to_thread(interactive_session_manager.set_image, img_bytes, session_id)

    pts = json.loads(points or "[]")
    lbls = json.loads(labels or "[]")
    bx = json.loads(bbox) if bbox and bbox != "null" and bbox != "[]" else None

    try:
        mask_png_bytes, bbox_dict = await asyncio.to_thread(
            interactive_session_manager.decode_prompt,
            points=pts,
            labels=lbls,
            bbox=bx,
            session_id=session_id,
            mode=mode,
        )
        return JSONResponse({
            "status": "ok",
            "mask_b64": base64.b64encode(mask_png_bytes).decode(),
            "bbox": bbox_dict,
            "mode": mode,
        })
    except Exception as e:
        import traceback
        traceback.print_exc()
        return JSONResponse({
            "status": "error",
            "error": str(e),
        }, status_code=500)


# ── Text to 2D Concept & Model Orchestration ─────────────────────────────────

@app.get("/models/preflight")
def models_preflight(active_model: Optional[str] = "flux2-klein-4b"):
    """
    Returns real-time VRAM/RAM hardware preflight statuses for all registered models.
    """
    from genie3d_api.orchestrator.preflight import get_all_preflight_statuses
    return JSONResponse(get_all_preflight_statuses(active_model_id=active_model or "flux2-klein-4b"))


@app.get("/text2image/progress/{request_id}")
async def text2image_progress(request_id: str):
    from genie3d_api.reference_progress import snapshot
    progress = snapshot(request_id)
    if progress is None:
        raise HTTPException(status_code=404, detail="Reference progress unavailable")
    return JSONResponse(progress, headers={"Cache-Control": "no-store"})


@app.post("/text2image")
async def text2image(
    prompt: str = Form(...),
    seed: Optional[int] = Form(None),
    model_id: Optional[str] = Form(None),
    view_mode: Optional[str] = Form("auto"),
    enable_view_optimizer: Optional[bool] = Form(True),
    progress_id: Optional[str] = Form(None, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$"),
):
    """
    Generate an isolated 2D concept from a text prompt with 3D reconstruction composition.
    Returns: { "image_b64": str, "seed": int, "prompt": str, "model_id": str, "view_plan": Optional[dict] }
    """
    from genie3d_api.concept_generator import generate_2d_concept
    from genie3d_api.reconstruction_planner.data_model import ViewMode
    import base64
    import traceback
    from genie3d_api.reference_progress import track, report

    try:
        view_mode = ViewMode((view_mode or "auto").strip().lower()).value
    except ValueError:
        raise HTTPException(status_code=422, detail="Unsupported reconstruction view")

    # Mesh jobs outlive their HTTP handlers. Check their process-wide hardware
    # reservation before accepting a reroll; the orchestrator acquires the same
    # reservation below to close the check/submit race.
    from genie3d_api import gen_runner
    if await asyncio.to_thread(gen_runner.is_busy):
        return JSONResponse(
            {"error": "Another image or mesh generation is still running."},
            status_code=409,
        )

    if gpu_lifecycle_lock.locked():
        print("[API] 429 Rejected: Generation already in progress", flush=True)
        return JSONResponse(
            {"error": "Generation already in progress"},
            status_code=429
        )

    async with gpu_lifecycle_lock:
        try:
            is_opt = True if enable_view_optimizer is None else enable_view_optimizer
            
            # Offload to thread to prevent Uvicorn event loop starvation
            with track(progress_id):
                res = await asyncio.to_thread(
                    generate_2d_concept,
                    prompt,
                    seed=seed,
                    model_id=model_id,
                    view_mode=view_mode or "auto",
                    enable_view_optimizer=is_opt,
                )
                report("transferring")
                image_b64 = base64.b64encode(res[0]).decode("utf-8")
                report("ready")
            
            png_bytes, used_seed = res[0], res[1]
            view_plan_dict = getattr(res, "view_plan", None)
            executed_model = getattr(res, "model_id", None) or (model_id or "flux2-klein-4b")
            return JSONResponse({
                "image_b64": image_b64,
                "seed": used_seed,
                "prompt": prompt,
                "model_id": executed_model,
                "view_plan": view_plan_dict,
            })
        except Exception as e:
            print(f"[API] text2image error: {e}\n{traceback.format_exc()}", file=sys.stderr)
            status_code = 409 if "generation is still running" in str(e).lower() else 500
            return JSONResponse(
                {"error": str(e), "trace": traceback.format_exc()},
                status_code=status_code
            )


# ── Generate ──────────────────────────────────────────────────────────────────

# Store pending / running jobs { job_id: GenerationJob }
_active_jobs: dict = {}
_generate_route_lock = asyncio.Lock()

@app.get("/hardware")
async def get_hardware_info():
    """Returns detected GPU VRAM and recommended hardware tier."""
    vram_gb = 0.0
    tier = "Low"
    gpu_name = ""
    try:
        import torch
        if torch.cuda.is_available():
            mem_bytes = torch.cuda.get_device_properties(0).total_memory
            vram_gb = mem_bytes / (1024 ** 3)
            gpu_name = torch.cuda.get_device_name(0)
            if vram_gb >= 15.0:
                tier = "High"
            elif vram_gb >= 11.0:
                tier = "Medium"
            else:
                tier = "Low"
    except Exception as e:
        print(f"Error detecting hardware: {e}")
        pass
    
    return {"vram_gb": vram_gb, "tier": tier, "gpu_name": gpu_name}


@app.get("/materials/capabilities")
async def materials_capabilities():
    """Returns availability and execution modes for Dual Material Intelligence providers."""
    from genie3d_api.materials import get_material_capabilities
    return get_material_capabilities()


def require_material_backends(advanced_pbr: bool, semantic_materials: bool):
    from genie3d_api.materials import require_trained_backends
    try:
        require_trained_backends(advanced_pbr=advanced_pbr, semantic_materials=semantic_materials)
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error


@app.post("/generate")
async def generate(
    image: Optional[UploadFile] = File(None),
    prompt: Optional[str] = Form(None),
    generate_texture: bool = Form(False),
    advanced_pbr: bool = Form(False),
    semantic_materials: bool = Form(False),
    cadfit: bool = Form(False),
    surface_finish: bool = Form(False),
    surface_finish_options: str = Form('{}'),
    steps: int = Form(30),
    guidance: float = Form(7.5),
    octree_res: int = Form(256),
    bas_relief: bool = Form(False),
    bas_relief_scale: float = Form(0.05),
    enhancement_mode: str = Form("depth_bas_relief"),
    integration_method: str = Form("wei_klette"),
    wk_lambda: float = Form(0.5),
    wk_mu: float = Form(0.5),
    mesh_upscale: bool = Form(True),
    mesh_upscale_level: int = Form(1),
    auto_displacement: bool = Form(True),
    model_version: str = Form("2.1"),
):
    """
    Accept a segmented RGBA PNG (or text prompt), kick off Hunyuan3D generation.
    Returns { job_id } immediately — poll /status/{job_id} for progress.
    """
    req_id = str(uuid.uuid4())[:6]
    print(f"[API][Req-{req_id}] Incoming /generate request (model_version={model_version})", flush=True)

    require_material_backends(advanced_pbr, semantic_materials)
    try:
        from genie3d_api.surfaces.finish import validate_request
        surface_options = validate_request(surface_finish, cadfit, json.loads(surface_finish_options))
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    from genie3d_api import gen_runner  # type: ignore

    async with _generate_route_lock:
        if gen_runner.is_busy():
            print(f"[API][Req-{req_id}] 429 Rejected: Generation already in progress", flush=True)
            return JSONResponse(
                {"error": "Generation already in progress"},
                status_code=429
            )

        if image is None and not prompt:
            raise HTTPException(status_code=400, detail="Either 'image' or 'prompt' must be provided.")

        # Strict hardware-aware pre-flight VRAM eviction: purge segmentation engines from GPU
        try:
            from genie3d_api.segmentation import purge_all_segmentation_vram
            purge_all_segmentation_vram()
        except Exception as e:
            print(f"[API][Req-{req_id}] Notice during segmentation VRAM purge: {e}")

        try:
            job_id = str(uuid.uuid4())[:8]
            input_path = None

            if image is not None:
                img_bytes = await image.read()
                input_path = os.path.join(OUTPUT_DIR, f"{job_id}_input.png")
                try:
                    from PIL import Image, ImageOps
                    with Image.open(io.BytesIO(img_bytes)) as opened:
                        normalized = ImageOps.exif_transpose(opened)
                        if normalized.mode not in ("RGB", "RGBA"):
                            normalized = normalized.convert("RGBA")
                        normalized.save(input_path, format="PNG")
                except Exception:
                    with open(input_path, "wb") as f:
                        f.write(img_bytes)

            job = gen_runner.submit_job(
                job_id,
                input_path=input_path,
                generate_texture=generate_texture, cadfit=cadfit,
                surface_finish=surface_finish, surface_finish_options=surface_options,
                advanced_pbr=advanced_pbr,
                semantic_materials=semantic_materials,
                steps=steps,
                guidance=guidance,
                octree_res=octree_res,
                bas_relief=bas_relief,
                bas_relief_scale=bas_relief_scale,
                enhancement_mode=enhancement_mode,
                integration_method=integration_method,
                wk_lambda=wk_lambda,
                wk_mu=wk_mu,
                mesh_upscale=mesh_upscale,
                mesh_upscale_level=mesh_upscale_level,
                auto_displacement=auto_displacement,
                prompt=prompt,
                model_version=model_version,
            )
            _active_jobs[job_id] = job
            print(f"[API][Req-{req_id}] Job {job_id} successfully queued", flush=True)
            return {"job_id": job_id}
        except RuntimeError as rexc:
            print(f"[API][Req-{req_id}] 429 Rejected: {rexc}", flush=True)
            return JSONResponse({"error": str(rexc)}, status_code=429)
        except Exception as e:
            import traceback
            print(f"[API][Req-{req_id}] 500 Error: {e}", flush=True)
            return JSONResponse({"error": traceback.format_exc()}, status_code=500)


@app.post("/reconstruct")
async def reconstruct(
    images: List[UploadFile] = File(...),
    source_images: Optional[List[UploadFile]] = File(None),
    input_kind: str = Form("photos"),
    views: str = Form("[]"),
    steps: int = Form(40, ge=10, le=75),
    guidance: float = Form(6.0, ge=1.0, le=10.0),
    octree_res: int = Form(256, ge=128, le=512),
    generate_texture: bool = Form(False),
    advanced_pbr: bool = Form(False),
    semantic_materials: bool = Form(False),
    cadfit: bool = Form(False),
    fusion25: bool = Form(False),
    surface_finish: bool = Form(False),
    surface_finish_options: str = Form('{}'),
    image_settings: str = Form("[]"),
    bas_relief: bool = Form(False),
    bas_relief_scale: float = Form(0.015, ge=0.002, le=0.05),
    enhancement_mode: str = Form("normal_transplant"),
    integration_method: str = Form("wei_klette"),
    wk_lambda: float = Form(0.5, ge=0, le=2),
    wk_mu: float = Form(0.5, ge=0, le=2),
    mesh_upscale: bool = Form(False),
    mesh_upscale_level: int = Form(1, ge=1, le=2),
    auto_displacement: bool = Form(True),
    model_id: str = Form("genie-fusion"),
    seed: int = Form(0, ge=0, le=2147483646),
    reconstruction_id: Optional[str] = Form(None),
    preferred_source_id: Optional[str] = Form(None, pattern=r'^[0-9a-f]{64}$'),
):
    require_material_backends(advanced_pbr, semantic_materials)
    from genie3d_api.reconstruction_router import ReconstructionInput, resolve_reconstruction
    try:
        from genie3d_api.surfaces.finish import validate_request
        surface_options = validate_request(surface_finish, cadfit, json.loads(surface_finish_options))
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    from genie3d_api.orchestrator.manifest_registry import get_manifest
    from genie3d_api.orchestrator.installation import inspect_installation
    from genie3d_api.orchestrator.preflight import check_memory_availability
    from genie3d_api.orchestrator import get_orchestrator
    from genie3d_api import gen_runner
    if source_images is not None and len(source_images) != len(images):
        raise HTTPException(422, "Each reviewed subject mask must have one matching source photo.")
    try:
        from genie3d_api.fusion_settings import validate_image_settings
        profiles = validate_image_settings(json.loads(image_settings), len(images))
        labels = json.loads(views)
        if not isinstance(labels, list) or any(not isinstance(label, str) for label in labels):
            raise ValueError("Views must be a list of camera labels.")
        route = resolve_reconstruction(ReconstructionInput(len(images), input_kind, tuple(labels)))
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error))
    if model_id not in ("da3-base", "genie-fusion"):
        raise HTTPException(422, "This reconstruction backend is not implemented. Select Genie Fusion.")
    if input_kind != "photos":
        raise HTTPException(422, "Use the single-image generation endpoint for one image.")
    if mesh_upscale or bas_relief:
        raise HTTPException(422, "Mesh upscale and bas-relief are not supported by photo reconstruction.")
    target_model_id = route.model_id
    manifest = get_manifest(target_model_id)
    if not manifest or not inspect_installation(manifest)["installed"]:
        raise HTTPException(409, f"{target_model_id} is not installed. Download its weights before reconstruction.")
    weights_path = getattr(gen_runner, "WEIGHTS_PATH", os.environ.get("HY3DGEN_MODELS", ""))
    if weights_path and not getattr(gen_runner, "is_mock", False):
        shape_dir = os.path.join(weights_path, "tencent", "Hunyuan3D-2.1", "hunyuan3d-dit-v2-1")
        if os.path.isdir(weights_path) and not all(os.path.isfile(os.path.join(shape_dir, name)) for name in ("config.yaml", "model.fp16.safetensors")):
            raise HTTPException(409, "Genie Fusion also requires the local Hunyuan3D 2.1 shape weights.")
    if generate_texture:
        from genie3d_api.fusion_capabilities import texture_requirements
        missing = texture_requirements()
        if missing:
            raise HTTPException(409, "Texture dependencies unavailable: " + ", ".join(missing))
    previous_state = None
    if reconstruction_id:
        try:
            previous_id = str(uuid.UUID(reconstruction_id))
        except ValueError:
            raise HTTPException(422, "Invalid reconstruction identity.")
        previous_state = str(Path(OUTPUT_DIR) / f"{previous_id}.reconstruction" / "state.json")
        if not Path(previous_state).is_file():
            raise HTTPException(404, "Previous reconstruction state is unavailable.")
    if gpu_lifecycle_lock.locked() or get_orchestrator().is_busy():
        raise HTTPException(409, "Another image or mesh generation is still running.")

    # Multi-image intake auto-segments every submitted view. Release those
    # engines before DA3 preflight so retained segmentation tensors neither
    # consume the generation budget nor cause a false low-memory rejection.
    try:
        from genie3d_api.segmentation import purge_all_segmentation_vram
        await asyncio.to_thread(purge_all_segmentation_vram)
    except Exception as error:
        print(f"[API] Notice during multi-image segmentation VRAM purge: {error}", flush=True)

    memory = check_memory_availability(manifest)
    if memory["status"] == "Unsupported":
        raise HTTPException(
            409,
            memory.get("status_message", "Unsupported GPU or model configuration for multi-photo reconstruction."),
        )

    async with _generate_route_lock:
        if await asyncio.to_thread(gen_runner.is_busy):
            raise HTTPException(409, "Another generation is still running.")
        job_id = str(uuid.uuid4())
        paths = []
        try:
            from PIL import Image, ImageOps
            def save_input(raw, path):
                with Image.open(io.BytesIO(raw)) as image:
                    if image.width * image.height > 32_000_000:
                        raise ValueError("Each source image must be at most 32 megapixels.")
                    normalized = ImageOps.exif_transpose(image).convert("RGBA")
                    # Preserve original pixels for local detail and photo projection.
                    # DA3/Hunyuan build their bounded processing inputs separately.
                    normalized.save(path)
            async def save_uploads(uploads, label):
                saved_paths = []
                for index, upload in enumerate(uploads):
                    raw = await upload.read(32 * 1024 * 1024 + 1)
                    if len(raw) > 32 * 1024 * 1024:
                        raise ValueError("Each image must be smaller than 32 MiB.")
                    path = os.path.join(OUTPUT_DIR, f"{job_id}_{label}_{index:02d}.png")
                    paths.append(path)
                    saved_paths.append(path)
                    await asyncio.to_thread(save_input, raw, path)
                return saved_paths

            mask_paths = await save_uploads(images, "mask")
            if source_images is None:
                source_paths = mask_paths
            else:
                source_paths = await save_uploads(source_images, "photo")
            primary = source_paths[0]
            job = gen_runner.submit_job(
                job_id, input_path=primary, model_version=target_model_id,
                photo_paths=source_paths, mask_paths=mask_paths, octree_res=octree_res,
                steps=steps, guidance=guidance, generate_texture=generate_texture, cadfit=cadfit,
                surface_finish=surface_finish, surface_finish_options=surface_options,
                mesh_upscale=mesh_upscale, mesh_upscale_level=mesh_upscale_level,
                seed=seed, previous_reconstruction_state=previous_state, preferred_source_id=preferred_source_id,
                fusion25=fusion25, image_settings=profiles,
                advanced_pbr=advanced_pbr, semantic_materials=semantic_materials,
            )
            _active_jobs[job_id] = job
            return {"job_id": job_id, "model_id": target_model_id, "pipeline": "fusion-2.5-surface-transfer-v1" if fusion25 else "fusion-evidence-v1",
                    "experimental": True, "reconstruction_id": job_id, "seed": seed, "input_kind": input_kind}
        except Exception as error:
            for path in paths:
                if os.path.isfile(path):
                    os.unlink(path)
            if isinstance(error, (ValueError, OSError)):
                raise HTTPException(422, str(error))
            if isinstance(error, RuntimeError) and "generation already in progress" in str(error).lower():
                raise HTTPException(409, "Another image or mesh generation is still running.")
            raise


@app.post("/jobs/{job_id}/cancel")
def cancel_generation(job_id: str):
    from genie3d_api import gen_runner
    job = gen_runner.get_job(job_id)
    if job is None:
        raise HTTPException(404, "Generation job not found")
    job.request_cancel()
    return {"job_id": job_id, "status": job.status, "done": job.done.is_set()}


@app.get('/jobs/{job_id}')
def generation_job_identity(job_id: str):
    """Reconnect probes never infer job termination from a broken SSE stream."""
    from genie3d_api import gen_runner
    job = gen_runner.get_job(job_id)
    if job is None:
        raise HTTPException(404, 'Generation job not found')
    return {'job_id': job_id, 'status': job.status, 'done': job.done.is_set()}


@app.post("/generate/reset")
async def reset_generation():
    """
    Forcefully clears any held hardware locks, terminates stale state,
    and purges GPU memory.
    """
    from genie3d_api import gen_runner
    res = gen_runner.force_reset_hardware(reason="Client requested /generate/reset")
    return JSONResponse(res)



# ── Status (SSE) ──────────────────────────────────────────────────────────────

@app.get("/status/{job_id}")
async def status(job_id: str):
    """
    Server-Sent Events stream.
    Each event is a JSON object:
      { "log": "...", "progress": 0.0–1.0, "done": false, "error": null }
    Final event has done=true.
    """
    from genie3d_api import gen_runner  # type: ignore

    job = gen_runner.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found.")

    async def event_stream():
        sent_log_idx = 0
        while True:
            # Emit any new log lines
            current_logs = job.logs[:]
            new_logs = current_logs[sent_log_idx:]
            for line in new_logs:
                payload = json.dumps({
                    "log": line,
                    "state": job.status,
                    "progress": job.progress,
                    "done": False,
                    "error": None,
                })
                yield f"data: {payload}\n\n"
            sent_log_idx = len(current_logs)

            if not new_logs and not job.done.is_set():
                yield "data: " + json.dumps({"log": "", "state": job.status, "progress": job.progress, "done": False, "error": None}) + "\n\n"

            if job.done.is_set():
                final = json.dumps({
                    "log": "",
                    "state": job.status,
                    "progress": job.progress,
                    "done": True,
                    "error": job.error,
                    "output_path": job.output_path,
                    "reconstruction": getattr(job, "reconstruction", None),
                    "material_report": getattr(job, "material_report", None),
                    "surface_report": getattr(job, "surface_report", None),
                })
                yield f"data: {final}\n\n"
                break

            await asyncio.sleep(0.25)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ── Download ──────────────────────────────────────────────────────────────────

@app.get("/download/{job_id}")
async def download(job_id: str):
    """Stream the finished GLB file."""
    from genie3d_api import gen_runner  # type: ignore

    job = gen_runner.get_job(job_id)
    if job is None:
        # Material-only rebuilding must survive an idle backend refresh. Old
        # in-memory job records are ephemeral; immutable saved assets are not.
        import re
        if re.fullmatch(r'[a-fA-F0-9-]{8,36}', job_id):
            saved = Path(OUTPUT_DIR) / f'{job_id}.glb'
            receipt = Path(OUTPUT_DIR) / f'{job_id}-materials' / 'job.json'
            if saved.is_file():
                if receipt.is_file() and json.loads(receipt.read_text(encoding='utf-8')).get('status') != 'COMPLETED':
                    raise HTTPException(409, 'Material result did not complete')
                return FileResponse(saved, media_type='model/gltf-binary', filename=f'genie3d_{job_id}.glb')
        raise HTTPException(status_code=404, detail='Saved result not found.')
    if not job.done.is_set():
        raise HTTPException(status_code=404, detail="Job not ready.")
    if job.error:
        raise HTTPException(status_code=500, detail=job.error)
    if not job.output_path or not os.path.exists(job.output_path):
        raise HTTPException(status_code=404, detail="Output file missing.")

    return FileResponse(
        job.output_path,
        media_type="model/gltf-binary",
        filename=f"genie3d_{job_id}.glb",
    )


# ── Export & Project Persistence ──────────────────────────────────────────────

def _reconstruction_folder(identity: str):
    try:
        identity = str(uuid.UUID(identity))
    except ValueError:
        raise HTTPException(422, "Invalid reconstruction identity")
    folder = Path(OUTPUT_DIR) / f"{identity}.reconstruction"
    if not (folder / "state.json").is_file():
        raise HTTPException(404, "Reconstruction unavailable")
    return folder


@app.get("/reconstruction/{identity}")
async def reconstruction_state(identity: str):
    import numpy as np
    folder = _reconstruction_folder(identity)
    document = json.loads((folder / "state.json").read_text(encoding="utf-8"))
    return {"reconstruction_id": identity, "experimental": True, "sources": document["sources"],
            "settings": document["settings"], "result": document.get("result", {}),
            "regional_fusion": document.get("regional_fusion", {}),
            "photo_detail": document.get("photo_detail", {}),
            "has_assembly_regions": (folder/'assembly-regions.glb').is_file(),
            "candidates": [dict(source_id=p['source_id'], path=p['path'], seed=p['seed'],
                                preview_transform=(np.asarray(document.get('canonical_transform', np.eye(4))) @ np.asarray(p['transform'])).tolist())
                           for p in document.get('priors', []) if p.get('transform') is not None],
            "status": document["status"], "canonical_transform": document.get('canonical_transform'),
            "parent_reconstruction_id": document.get('parent_reconstruction_id'),
            "cached_actions": ['assemble', 'use_candidate']}


@app.post('/reconstruction/{identity}/fuse')
async def refuse_reconstruction(identity: str, preferred_source_id: str = Form(...), generate_texture: bool = Form(False),
                               action: str = Form('assemble', pattern=r'^(assemble|use_candidate)$')):
    from genie3d_api import gen_runner
    from genie3d_api.orchestrator import get_orchestrator
    if gpu_lifecycle_lock.locked() or get_orchestrator().is_busy():
        raise HTTPException(409, 'Another generation is still running.')
    folder = _reconstruction_folder(identity)
    document = json.loads((folder/'state.json').read_text(encoding='utf-8'))
    if not any(p.get('source_id') == preferred_source_id and p.get('transform') is not None
               for p in document.get('priors', [])):
        raise HTTPException(422, 'Choose a registered candidate from this reconstruction')
    job_id = str(uuid.uuid4())
    try:
        gen_runner.submit_job(job_id, photo_paths=[str(folder/s['image']) for s in document['sources']],
            previous_reconstruction_state=str(folder/'state.json'), preferred_source_id=preferred_source_id,
            cached_fusion_only=True, cached_fusion_action=action, generate_texture=generate_texture)
    except RuntimeError as error:
        raise HTTPException(409, str(error))
    return dict(job_id=job_id, reconstruction_id=job_id, pipeline='fusion-evidence-v1',
                input_count=len(document['sources']), generate_texture=generate_texture)


@app.get("/reconstruction/{identity}/asset/{name}")
async def reconstruction_asset(identity: str, name: str):
    folder = _reconstruction_folder(identity)
    document = json.loads((folder / "state.json").read_text(encoding="utf-8"))
    allowed = {"support.glb", "geometry.glb", "result.glb", "printable.stl", "assembly-regions.glb"}
    if document.get('settings', {}).get('fusion_strategy', '').startswith('fusion-2.5'):
        allowed.update(('fusion25-report.json', 'fusion25-contributions.glb', 'fusion25-weights.npz'))
    if document.get('regional_fusion', {}).get('proposal_asset') == 'regional-proposal.glb':
        allowed.add('regional-proposal.glb')
    for source in document["sources"]:
        allowed.update((source["image"], source["mask"]))
    allowed.update(p['path'] for p in document.get('priors', []) if p.get('transform') is not None)
    if name not in allowed or Path(name).name != name or not (folder / name).is_file():
        raise HTTPException(404, "Reconstruction asset unavailable")
    media = "model/gltf-binary" if name.endswith(".glb") else "model/stl" if name.endswith(".stl") else "image/png"
    return FileResponse(folder / name, media_type=media)

@app.post("/project/check-collision")
async def check_project_collision_endpoint(
    folder: str = Form(...),
    name: str = Form(...),
    extension: str = Form("genie3d"),
):
    """Checks whether a project file already exists in folder and provides next available candidate."""
    clean_ext = extension.lstrip(".")
    base_file = f"{name}.{clean_ext}"
    target_path = os.path.join(folder, base_file)

    if not os.path.exists(target_path):
        return {
            "exists": False,
            "suggested_name": name,
            "path": target_path,
        }

    counter = 2
    while counter <= 999:
        candidate_name = f"{name} ({counter})"
        candidate_path = os.path.join(folder, f"{candidate_name}.{clean_ext}")
        if not os.path.exists(candidate_path):
            return {
                "exists": True,
                "suggested_name": candidate_name,
                "path": target_path,
            }
        counter += 1

    return {
        "exists": True,
        "suggested_name": f"{name} (new)",
        "path": target_path,
    }


@app.get("/project/format")
async def project_format_endpoint():
    from genie3d_api.project_service import CURRENT_FORMAT_VERSION, PROJECT_CAPABILITIES
    return {"format_version": CURRENT_FORMAT_VERSION, "capabilities": PROJECT_CAPABILITIES}


@app.post("/project/save")
async def save_project_endpoint(
    destination_path: str = Form(...),
    name: str = Form("robot_concept"),
    prompt: Optional[str] = Form(""),
    job_id: Optional[str] = Form(None),
    include_source: bool = Form(True),
    include_concepts: bool = Form(True),
    include_meshes: bool = Form(True),
    include_sculpt: bool = Form(True),
    source_image: Optional[UploadFile] = File(None),
    mask_image: Optional[UploadFile] = File(None),
    mesh_file: Optional[UploadFile] = File(None),
    concept_files: Optional[List[UploadFile]] = File(None),
    concept_mask_files: Optional[List[UploadFile]] = File(None),
    mesh_files: Optional[List[UploadFile]] = File(None),
    mesh_edit_files: Optional[List[UploadFile]] = File(None),
    mesh_preview_files: Optional[List[UploadFile]] = File(None),
    multi_files: Optional[List[UploadFile]] = File(None),
    multi_selection_files: Optional[List[UploadFile]] = File(None),
    cutter_files: Optional[List[UploadFile]] = File(None),
    project_state_json: Optional[str] = Form(None),
    sculpt_history_json: Optional[str] = Form(None),
):
    """Save a project as a .genie3d ZIP64 container with real assets."""
    from genie3d_api.project_service import ProjectService
    from genie3d_api import gen_runner

    mesh_path = None
    if job_id:
        job = gen_runner.get_job(job_id)
        if job and job.output_path and os.path.exists(job.output_path):
            mesh_path = job.output_path

    source_bytes = await source_image.read() if source_image else None
    mask_bytes = await mask_image.read() if mask_image else None
    mesh_bytes = await mesh_file.read() if mesh_file else None

    multi_bytes_list = None
    multi_filenames = None
    if multi_files:
        multi_bytes_list = []
        multi_filenames = []
        for mf in multi_files:
            b = await mf.read()
            multi_bytes_list.append(b)
            multi_filenames.append(mf.filename or "image.png")

    concept_bytes_list = None
    if concept_files:
        concept_bytes_list = []
        for cf in concept_files:
            b = await cf.read()
            concept_bytes_list.append(b)

    concept_masks = [await item.read() for item in concept_mask_files] if concept_mask_files else None
    meshes = [await item.read() for item in mesh_files] if mesh_files else None
    mesh_edits = [await item.read() for item in mesh_edit_files] if mesh_edit_files else None
    mesh_previews = [await item.read() for item in mesh_preview_files] if mesh_preview_files else None
    multi_selections = [await item.read() for item in multi_selection_files] if multi_selection_files else None
    cutter_images = [await item.read() for item in cutter_files] if cutter_files else None
    try:
        state = json.loads(project_state_json) if project_state_json else {}
        if not isinstance(state, dict):
            raise ValueError("Project metadata must be an object")
        for key, assets in (("concepts", concept_bytes_list), ("meshes", meshes)):
            metadata = state.get(key, [])
            if not isinstance(metadata, list) or any(not isinstance(item, dict) for item in metadata):
                raise ValueError(f"Invalid {key} metadata")
            if metadata and len(metadata) != len(assets or []):
                raise ValueError(f"{key} metadata and assets must match")
        if concept_masks is not None and len(concept_masks) != len(concept_bytes_list or []):
            raise ValueError("Concept masks and images must match")
        for assets in (mesh_edits, mesh_previews):
            if assets is not None and len(assets) != len(meshes or []):
                raise ValueError("Mesh edits/previews and originals must match")
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    state.update(name=name, prompt=prompt or "")

    reconstruction_dirs = []
    for entry in state.get("meshes", []):
        identity = (entry.get("generation") or {}).get("reconstruction_id")
        if identity:
            try:
                identity = str(uuid.UUID(identity))
            except (ValueError, TypeError):
                raise HTTPException(422, "Invalid mesh reconstruction identity")
            folder = Path(OUTPUT_DIR) / f"{identity}.reconstruction"
            if not (folder / "state.json").is_file():
                raise HTTPException(409, "Reconstruction state is missing; project was not overwritten.")
            if str(folder) not in reconstruction_dirs:
                reconstruction_dirs.append(str(folder))

    try:
        res = ProjectService.save_project(
            destination_path=destination_path,
            project_state=state,
            reconstruction_dirs=reconstruction_dirs,
            source_image_bytes=source_bytes,
            mask_image_bytes=mask_bytes,
            mesh_glb_path=mesh_path if not mesh_bytes else None,
            mesh_glb_bytes=mesh_bytes,
            concept_image_bytes_list=concept_bytes_list,
            concept_mask_bytes_list=concept_masks,
            mesh_bytes_list=meshes,
            mesh_edit_bytes_list=mesh_edits,
            mesh_preview_bytes_list=mesh_previews,
            sculpt_history_raw=sculpt_history_json,
            include_source=include_source,
            include_concepts=include_concepts,
            include_meshes=include_meshes,
            multi_image_bytes_list=multi_bytes_list,
            multi_image_filenames=multi_filenames,
            multi_selection_bytes_list=multi_selections,
            cutter_image_bytes_list=cutter_images,
        )
        try:
            from genie3d_api.project_library import _sync_project_pictures_to_library
            _sync_project_pictures_to_library(Path(destination_path))
        except Exception as e:
            print(f"[API] Media library sync notice: {e}")
        return res
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Save project failed: {e}")


@app.post("/project/load")
async def load_project_endpoint(file_path: str = Form(...)):
    """Inspect and load a .genie3d project container."""
    from genie3d_api.project_service import ProjectService
    try:
        return ProjectService.load_project(file_path)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Load project failed: {e}")


@app.post("/preview3d/impostor")
async def build_live_impostor_preview_3d(
    mesh: UploadFile = File(...),
    quality: str = Form("fast"),
    include_normals: bool = Form(True),
):
    """Bake a full-sphere octahedral impostor atlas (GOCT) for lightweight mobile preview sync."""
    from genie3d_api.preview_impostor import generate_impostor_preview

    raw = await mesh.read(512 * 1024 * 1024 + 1)
    if not raw:
        raise HTTPException(422, "Uploaded GLB is empty.")
    if len(raw) > 512 * 1024 * 1024:
        raise HTTPException(413, "Mesh upload exceeds 512 MiB.")
    try:
        res = await asyncio.to_thread(
            generate_impostor_preview,
            raw,
            quality=quality,
            include_normals=include_normals,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return Response(
        content=res["bytes"],
        media_type="application/x-genie-octa-atlas",
        headers={
            "X-Genie-Preview-Sha256": res["sha256"],
            "X-Genie-Preview-Triangles": str(res["triangles"]),
            "X-Genie-Preview-Size": str(res["size"]),
            "X-Genie-Preview-Grid-Size": str(res["gridSize"]),
            "X-Genie-Preview-Cell-Px": str(res["cellPx"]),
            "X-Genie-Preview-Has-Normals": "1" if res.get("hasNormals") else "0",
        },
    )


@app.post("/internal/hardware-stats")
async def ingest_internal_hardware_stats(request: Request):
    """Accept 1 Hz hardware monitor snapshots from the Tauri host."""
    from genie3d_api.telemetry_hub import telemetry_hub

    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, "Invalid JSON payload.")
    telemetry_hub.update_hardware_stats(body)
    return {"ok": True}


@app.post("/preview3d")
async def build_live_preview_3d(
    mesh: UploadFile = File(...),
    max_faces: int = Form(20000),
    max_edge_px: int = Form(1024),
):
    """Decimate and texture-compact a live viewport GLB for mobile preview sync."""
    from genie3d_api.preview_3d import generate_preview_3d

    raw = await mesh.read(512 * 1024 * 1024 + 1)
    if not raw:
        raise HTTPException(422, "Uploaded GLB is empty.")
    if len(raw) > 512 * 1024 * 1024:
        raise HTTPException(413, "Mesh upload exceeds 512 MiB.")
    try:
        res = await asyncio.to_thread(
            generate_preview_3d,
            raw,
            max_faces=max_faces,
            max_edge_px=max_edge_px,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return Response(
        content=res["bytes"],
        media_type="model/gltf-binary",
        headers={
            "X-Genie-Preview-Sha256": res["sha256"],
            "X-Genie-Preview-Triangles": str(res["triangles"]),
            "X-Genie-Preview-Size": str(res["size"]),
            "X-Genie-Preview-Max-Edge": str(res.get("maxEdgePx", max_edge_px)),
        },
    )


@app.post("/export/upload")
async def export_uploaded_mesh(
    mesh: UploadFile = File(...),
    format: str = Form("stl"),
    units: str = Form("mm"),
    repair: bool = Form(True),
    apply_transforms: bool = Form(True),
    auto_level: bool = Form(False),
    destination_path: str = Form(...),
):
    """Export the actual current/edited viewport GLB, then confirm the disk write."""
    import tempfile
    from genie3d_api.export_service import ExportService
    if format not in {"glb", "stl", "obj", "3mf", "ply"}:
        raise HTTPException(422, "Unsupported export format.")
    if units not in {"mm", "cm", "m", "in"}:
        raise HTTPException(422, "Unsupported export units.")
    if not os.path.isabs(destination_path):
        default_dir = os.path.join(os.path.expanduser("~"), "Documents", "Genie 3D", "Exports")
        clean_name = os.path.basename(destination_path.replace("/", os.sep).replace("\\", os.sep))
        if not clean_name or clean_name == "." or clean_name.lower().endswith(".genie3d"):
            clean_name = f"model.{format}"
        os.makedirs(default_dir, exist_ok=True)
        destination_path = os.path.join(default_dir, clean_name)
    with tempfile.TemporaryDirectory(prefix="genie-export-") as directory:
        source = os.path.join(directory, "current.glb")
        total = 0
        with open(source, "wb") as output:
            while chunk := await mesh.read(1024 * 1024):
                total += len(chunk)
                if total > 512 * 1024 * 1024:
                    raise HTTPException(413, "Mesh upload exceeds 512 MiB.")
                output.write(chunk)
        if not total:
            raise HTTPException(422, "The current mesh is empty.")
        try:
            return await asyncio.to_thread(
                ExportService.export_geometry, source, format, destination_path,
                units, apply_transforms, repair, auto_level,
            )
        except Exception as error:
            raise HTTPException(422, f"Export failed: {error}") from error


@app.post("/export")
async def export_mesh(
    job_id: str = Form(...),
    format: str = Form("stl"),   # "stl" | "obj" | "glb" | "3mf" | "ply"
    units: str = Form("mm"),
    repair: bool = Form(True),
    auto_level: bool = Form(False),
    destination_path: Optional[str] = Form(None),
):
    """Convert a completed job's GLB to the requested format and return the file."""
    from genie3d_api import gen_runner  # type: ignore
    from genie3d_api.export_service import ExportService

    job = gen_runner.get_job(job_id)
    if job is None or not job.done.is_set() or not job.output_path:
        raise HTTPException(status_code=404, detail="Job output not available.")

    fmt = format.lower()
    out_path = destination_path or os.path.join(OUTPUT_DIR, f"{job_id}_export.{fmt}")

    try:
        res = ExportService.export_geometry(
            input_mesh_path=job.output_path,
            output_format=fmt,
            destination_path=out_path,
            units=units,
            repair_mesh=repair,
            auto_level=auto_level,
        )

        media_types = {
            "glb": "model/gltf-binary",
            "stl": "model/stl",
            "obj": "text/plain",
            "3mf": "model/3mf",
            "ply": "application/octet-stream",
        }
        media = media_types.get(fmt, "application/octet-stream")

        return FileResponse(out_path, media_type=media, filename=f"genie3d_{job_id}.{fmt}")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Export failed: {e}")


# ── Entrypoint ────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    uvicorn.run("genie3d_api.server:app", host="127.0.0.1", port=API_PORT, reload=False)
