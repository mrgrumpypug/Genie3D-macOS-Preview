"""
preflight.py — Real-time VRAM/RAM Pre-Flight Memory Checks & Categorization
Evaluates active OS/GPU resource pressure before pipeline loading.
"""

from pathlib import Path
from typing import Dict, List, Optional
import time
import psutil

try:
    import torch
except ImportError:
    torch = None

from .manifest_registry import list_manifests, MODEL_TIERS, get_manifest
from .installation import inspect_installation
from .runtime_registry import inspect_runtime

_WORKSPACE_ROOT = Path(__file__).resolve().parent.parent.parent


def get_system_memory_snapshot() -> dict:
    """Captures instant VRAM and system RAM snapshots."""
    vram_total_mb = 0.0
    vram_free_mb = 0.0
    device_name = "CPU"

    if torch is not None and torch.cuda.is_available():
        try:
            device_name = torch.cuda.get_device_name(0)
            free_bytes, total_bytes = torch.cuda.mem_get_info()
            vram_total_mb = round(total_bytes / (1024 * 1024), 1)
            vram_free_mb = round(free_bytes / (1024 * 1024), 1)
        except Exception as e:
            print(f"[PreFlight] Error reading CUDA mem_get_info: {e}")

    vm = psutil.virtual_memory()
    ram_total_mb = round(vm.total / (1024 * 1024), 1)
    ram_free_mb = round(vm.available / (1024 * 1024), 1)

    return {
        "device_name": device_name,
        "vram_total_mb": vram_total_mb,
        "vram_free_mb": vram_free_mb,
        "ram_total_mb": ram_total_mb,
        "ram_free_mb": ram_free_mb,
    }


def check_memory_availability(manifest: dict, memory_snapshot: Optional[dict] = None) -> dict:
    """
    Evaluates dynamic recommendation state for a specific model manifest:
    1. Comfortable: Measured peak leaves > 500-750MB VRAM headroom.
    2. Tight: Expected to run, but prompts user to close GPU-heavy apps if allocation fails.
    3. Offloaded: Supports CPU/system-RAM execution; OS paging is allowed.
    4. Unsupported: GPU/adapter support is insufficient. Host RAM is telemetry.
    """
    snap = memory_snapshot or get_system_memory_snapshot()
    hw_profile = manifest.get("hardware_profile", {})

    tested_vram = float(hw_profile.get("tested_vram_mb", hw_profile.get("estimated_vram_mb", 4000)))
    cpu_offload = hw_profile.get("cpu_offload", "none")

    vram_free = snap["vram_free_mb"]
    ram_free = snap["ram_free_mb"]
    vram_total = snap["vram_total_mb"]

    vram_headroom = vram_free - tested_vram

    unavailable = manifest.get("availability", {}).get("state") == "UNAVAILABLE"
    if unavailable:
        return {
            "status": "Unsupported",
            "status_message": manifest.get("availability", {}).get("reason", "Model adapter is unavailable."),
            "headroom_vram_mb": round(vram_headroom, 1),
            "free_vram_mb": vram_free, "free_ram_mb": ram_free,
        }

    # If no CUDA GPU is detected or VRAM is 0
    if vram_total <= 0:
        return {
            "status": "Offloaded",
            "status_message": "Running on CPU / System RAM (slow).",
            "headroom_vram_mb": 0.0,
            "free_vram_mb": 0.0,
            "free_ram_mb": ram_free,
        }

    # 1. Comfortable: measured peak leaves > 600MB VRAM headroom (spec: > 500-750MB)
    if vram_headroom >= 600:
        status = "Comfortable"
        status_message = f"Comfortable (+{int(vram_headroom)}MB VRAM headroom)."

    # 2. Tight: Expected to run on this GPU, but free VRAM is close to boundary
    elif vram_headroom >= -500 or (vram_total >= (tested_vram * 0.95) and vram_free >= (tested_vram * 0.8)):
        status = "Tight"
        status_message = "Tight headroom. Close background GPU apps if allocation fails."

    # 3. Offloaded: VRAM is insufficient and the model supports selective offload.
    elif cpu_offload in ["selective", "sequential", "model"]:
        status = "Offloaded"
        status_message = "Runs using system RAM offloading (reduced speed)."

    # 4. Unsupported: no supported GPU/offload strategy.
    else:
        status = "Unsupported"
        status_message = "Insufficient GPU capacity and no supported offload strategy."

    return {
        "status": status,
        "status_message": status_message,
        "headroom_vram_mb": round(vram_headroom, 1),
        "free_vram_mb": vram_free,
        "free_ram_mb": ram_free,
    }


def wait_for_memory_availability(
    manifest: dict,
    *,
    timeout_seconds: float = 2.0,
    poll_interval_seconds: float = 0.2,
) -> dict:
    """Compatibility entry point: host-RAM snapshots never delay admission."""
    return check_memory_availability(manifest)


def get_all_preflight_statuses(active_model_id: str = "flux2-klein-4b") -> dict:
    """
    Returns enriched manifest catalog with live pre-flight recommendations
    for UI rendering in DropZone.
    """
    snap = get_system_memory_snapshot()
    manifests = list_manifests()
    results = []

    for m in manifests:
        mid = m.get("model", {}).get("id", "")
        tier_info = MODEL_TIERS.get(mid, {
            "name": mid,
            "tier": "Standard",
            "description": "",
        })

        analysis = check_memory_availability(m, memory_snapshot=snap)
        hw = m.get("hardware_profile", {})
        installation = inspect_installation(m)
        runtime = inspect_runtime(m)
        if not runtime['adapter_available']:
            analysis['status'] = 'Unsupported'
            analysis['status_message'] = runtime['runtime_reason']

        results.append({
            "id": mid,
            **runtime,
            "name": tier_info["name"],
            "tier": tier_info["tier"],
            "description": tier_info["description"],
            "status": analysis["status"],
            "status_message": analysis["status_message"],
            "tested_vram_mb": hw.get("tested_vram_mb", 0),
            "tested_ram_mb": hw.get("tested_ram_mb", 0),
            "free_vram_mb": snap["vram_free_mb"],
            "free_ram_mb": snap["ram_free_mb"],
            "headroom_vram_mb": analysis["headroom_vram_mb"],
            "is_installed": installation["installed"],
            "installation_state": installation["state"],
            "missing_files": installation["missing"],
            "manifest": m,
        })

    return {
        "models": results,
        "active_model_id": active_model_id,
        "device_name": snap["device_name"],
        "total_vram_mb": snap["vram_total_mb"],
        "free_vram_mb": snap["vram_free_mb"],
        "total_ram_mb": snap["ram_total_mb"],
        "free_ram_mb": snap["ram_free_mb"],
    }
