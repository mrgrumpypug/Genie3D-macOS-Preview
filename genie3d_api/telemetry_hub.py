"""
telemetry_hub.py — Unified lightweight telemetry hub for Genie3D headless remote sessions.

Aggregates:
- Cached 1s host hardware metrics (injected Tauri NVML/RAM/CPU stats or psutil/torch fallback)
- Active gen_runner jobs + rolling ETA estimation
- Batch scheduler queue counts
- Per-device previewReady notifications
- Async pub/sub bus for SSE / WebRTC push streaming
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any, Dict, Optional, Set


class TelemetryHub:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._injected_hw: Optional[Dict[str, Any]] = None
        self._injected_hw_at: float = 0.0
        self._cached_hw: Optional[Dict[str, Any]] = None
        self._cached_hw_at: float = 0.0
        self._preview_ready: Dict[str, Dict[str, Any]] = {}
        self._job_start_times: Dict[str, float] = {}
        self._subscribers: Set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[Dict[str, Any]]]] = set()
        self._headless_host: bool = True

    def set_headless_host(self, headless: bool) -> None:
        with self._lock:
            self._headless_host = bool(headless)

    def update_hardware_stats(self, stats: Dict[str, Any]) -> None:
        """Accept 1 Hz hardware stats pushed from Tauri hardware_monitor.rs."""
        if not isinstance(stats, dict):
            return
        ram_used = stats.get("ramUsedBytes")
        ram_total = stats.get("ramTotalBytes")
        vram_used = stats.get("vramUsedBytes")
        vram_total = stats.get("vramTotalBytes")
        normalized: Dict[str, Any] = {
            "headless": self._headless_host,
            "cpuPct": round(float(stats.get("cpuUsagePercent", 0.0) or 0.0), 1),
            "ramUsedMb": int(ram_used // (1024 * 1024)) if isinstance(ram_used, (int, float)) and ram_used >= 0 else 0,
            "ramTotalMb": int(ram_total // (1024 * 1024)) if isinstance(ram_total, (int, float)) and ram_total > 0 else 0,
            "gpuPct": round(float(stats["gpuUsagePercent"]), 1) if isinstance(stats.get("gpuUsagePercent"), (int, float)) else None,
            "vramUsedMb": int(vram_used // (1024 * 1024)) if isinstance(vram_used, (int, float)) and vram_used >= 0 else None,
            "vramTotalMb": int(vram_total // (1024 * 1024)) if isinstance(vram_total, (int, float)) and vram_total > 0 else None,
            "gpuName": str(stats["gpuName"])[:48] if stats.get("gpuName") else None,
        }
        with self._lock:
            self._injected_hw = normalized
            self._injected_hw_at = time.monotonic()

    def _sample_host_hardware(self) -> Dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            if self._injected_hw is not None and (now - self._injected_hw_at) < 5.0:
                hw = dict(self._injected_hw)
                hw["headless"] = self._headless_host
                return hw
            if self._cached_hw is not None and (now - self._cached_hw_at) < 1.0:
                hw = dict(self._cached_hw)
                hw["headless"] = self._headless_host
                return hw

        cpu_pct = 0.0
        ram_used_mb = 0
        ram_total_mb = 0
        try:
            import psutil

            cpu_pct = round(float(psutil.cpu_percent(interval=None)), 1)
            vm = psutil.virtual_memory()
            ram_used_mb = int(vm.used // (1024 * 1024))
            ram_total_mb = int(vm.total // (1024 * 1024))
        except Exception:
            pass

        gpu_pct: Optional[float] = None
        vram_used_mb: Optional[int] = None
        vram_total_mb: Optional[int] = None
        gpu_name: Optional[str] = None
        try:
            import torch

            if torch.cuda.is_available():
                props = torch.cuda.get_device_properties(0)
                gpu_name = str(props.name)[:48]
                vram_total_mb = int(props.total_memory // (1024 * 1024))
                free_b, total_b = torch.cuda.mem_get_info(0)
                vram_used_mb = int(max(0, total_b - free_b) // (1024 * 1024))
        except Exception:
            pass

        sampled: Dict[str, Any] = {
            "headless": self._headless_host,
            "cpuPct": cpu_pct,
            "ramUsedMb": ram_used_mb,
            "ramTotalMb": ram_total_mb,
            "gpuPct": gpu_pct,
            "vramUsedMb": vram_used_mb,
            "vramTotalMb": vram_total_mb,
            "gpuName": gpu_name,
        }
        with self._lock:
            self._cached_hw = sampled
            self._cached_hw_at = now
        return dict(sampled)

    def _active_job_snapshot(self, job_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
        try:
            from genie3d_api import gen_runner

            job = gen_runner.get_job(job_id) if job_id else None
            if job is None:
                with gen_runner._jobs_lock:
                    candidates = list(gen_runner._jobs.values())
                if not candidates:
                    return None
                running = [j for j in candidates if not j.done.is_set()]
                job = running[-1] if running else candidates[-1]

            progress = float(max(0.0, min(1.0, getattr(job, "progress", 0.0) or 0.0)))
            done = bool(job.done.is_set())
            err = getattr(job, "error", None)
            cancelled = bool(getattr(job, "cancelled", False))
            if err:
                state = "cancelled" if cancelled or "cancel" in str(err).lower() else "failed"
            elif done:
                state = "completed"
            else:
                state = "running"

            logs = getattr(job, "logs", None) or []
            stage = str(logs[-1])[:120] if logs else ("Completed" if state == "completed" else "Running")
            total_steps = int(getattr(job, "steps", 0) or 0)
            step = int(round(progress * total_steps)) if total_steps > 0 else None

            now = time.monotonic()
            with self._lock:
                started = self._job_start_times.setdefault(job.job_id, now)
                if len(self._job_start_times) > 64:
                    oldest = next(iter(self._job_start_times))
                    self._job_start_times.pop(oldest, None)
            eta_sec: Optional[int] = None
            if state == "running" and 0.04 <= progress < 0.995:
                elapsed = max(0.5, now - started)
                eta_sec = max(1, int(round(elapsed * (1.0 - progress) / progress)))

            out: Dict[str, Any] = {
                "id": str(job.job_id),
                "state": state,
                "stage": stage,
                "progress": round(progress, 4),
            }
            if step is not None:
                out["step"] = step
            if total_steps > 0:
                out["totalSteps"] = total_steps
            if eta_sec is not None:
                out["etaSec"] = eta_sec
            if err:
                out["error"] = str(err)[:200]
            return out
        except Exception:
            return None

    def _queue_counts(self) -> Dict[str, int]:
        try:
            from genie3d_api.batch_scheduler import scheduler

            pending = 0
            running = 0
            active = getattr(scheduler, "_active_groups", None)
            if isinstance(active, dict):
                running = len(active)
            return {"pending": pending, "running": running}
        except Exception:
            return {"pending": 0, "running": 0}

    def notify_preview_ready(self, device_id: str, meta: Dict[str, Any]) -> None:
        entry = {
            "id": str(meta.get("id", "preview")),
            "sha256": str(meta.get("sha256", "")),
            "format": str(meta.get("format", "octa_atlas_v1")),
            "size": int(meta.get("size", 0)),
            "revision": int(meta.get("revision", 0)),
        }
        if meta.get("gridSize"):
            entry["gridSize"] = int(meta["gridSize"])
        if meta.get("hasNormals") is not None:
            entry["hasNormals"] = bool(meta["hasNormals"])
        with self._lock:
            self._preview_ready[device_id] = entry
        self.publish_event(
            {
                "topic": "preview_ready",
                "deviceId": device_id,
                "previewReady": entry,
            }
        )

    def clear_preview_ready(self, device_id: str) -> None:
        with self._lock:
            self._preview_ready.pop(device_id, None)

    def snapshot(
        self,
        device_id: str = "_global",
        *,
        workspace_rev: str = "",
        session_mode: str = "headless",
        job_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        with self._lock:
            preview_ready = self._preview_ready.get(device_id)
        out: Dict[str, Any] = {
            "ts": int(time.time() * 1000),
            "workspaceRev": workspace_rev,
            "sessionMode": session_mode,
            "host": self._sample_host_hardware(),
            "queue": self._queue_counts(),
        }
        job_snap = self._active_job_snapshot(job_id)
        if job_snap is not None:
            out["job"] = job_snap
        if preview_ready is not None:
            out["previewReady"] = dict(preview_ready)
        return out

    def subscribe(self) -> asyncio.Queue[Dict[str, Any]]:
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=32)
        with self._lock:
            self._subscribers.add((loop, q))
        return q

    def unsubscribe(self, q: asyncio.Queue[Dict[str, Any]]) -> None:
        with self._lock:
            self._subscribers = {(loop, sub) for (loop, sub) in self._subscribers if sub is not q}

    def publish_event(self, event: Dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            try:
                def _put(queue: asyncio.Queue[Dict[str, Any]] = q, item: Dict[str, Any] = event) -> None:
                    if queue.full():
                        try:
                            queue.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    try:
                        queue.put_nowait(item)
                    except asyncio.QueueFull:
                        pass

                loop.call_soon_threadsafe(_put)
            except Exception:
                pass


telemetry_hub = TelemetryHub()
