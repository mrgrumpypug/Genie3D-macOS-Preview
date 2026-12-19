"""Process-wide reservations shared by interactive generation and batch workers.

Only the API owns this arbiter. Disposable workers have their own interpreter
and CUDA context; their admission/reservation stays in the owning API until exit.
"""
from __future__ import annotations

import threading
import csv
import os
import subprocess
import sys
from dataclasses import dataclass


@dataclass(frozen=True)
class Reservation:
    owner: str
    device: str | None = None
    ram_mb: float = 0
    vram_mb: float = 0
    exclusive: bool = False


class HardwareArbiter:
    def __init__(self):
        self._lock = threading.RLock()
        self._owners: dict[str, Reservation] = {}

    def locked(self) -> bool:
        with self._lock:
            return bool(self._owners)

    def acquire_exclusive(self, owner: str) -> bool:
        with self._lock:
            if self._owners:
                return False
            self._owners[owner] = Reservation(owner, exclusive=True)
            return True

    def acquire_batch(self, owner: str, device: str, ram_mb: float, vram_mb: float,
                      snapshot: dict, *, max_workers: int,
                      sole_vram_mb: float | None = None) -> tuple[bool, str]:
        with self._lock:
            if any(r.exclusive for r in self._owners.values()):
                return False, 'Waiting for interactive generation to finish.'
            if owner in self._owners or len(self._owners) >= max_workers:
                return False, 'Worker limit reached.'
            gpu = next((d for d in snapshot.get('devices', []) if d['id'] == device), None)
            if gpu is None:
                return False, 'A CUDA GPU is required for batch generation.'
            # GPU reservations remain explicit; host-RAM envelopes are telemetry,
            # never a guessed free-memory floor (RAM_POLICY.md).
            # When this GPU has no active reservations (sole occupant / tandem),
            # admit offload-capable workloads using their sole-worker floor while
            # still reserving the full peak vram_mb so concurrent workers cannot
            # oversubscribe the same device.
            reserved_vram = sum(r.vram_mb for r in self._owners.values() if r.device == device)
            required_vram = vram_mb if reserved_vram > 0 or sole_vram_mb is None else min(vram_mb, sole_vram_mb)
            if gpu['free_mb'] - reserved_vram < required_vram + 512:
                return False, 'Waiting for free GPU memory (512 MiB safety reserve).'
            self._owners[owner] = Reservation(owner, device, ram_mb, vram_mb)
            return True, ''

    def release(self, owner: str) -> None:
        with self._lock:
            self._owners.pop(owner, None)

    def reservations(self) -> list[Reservation]:
        with self._lock:
            return list(self._owners.values())


arbiter = HardwareArbiter()


def _torch_devices(torch) -> list[dict]:
    devices = []
    for index in range(torch.cuda.device_count()):
        free, total = torch.cuda.mem_get_info(index)
        visible = os.environ.get('CUDA_VISIBLE_DEVICES', '').split(',')
        token = visible[index].strip() if index < len(visible) and visible[index].strip() else str(index)
        devices.append({'id': token, 'name': torch.cuda.get_device_name(index),
                        'free_mb': free / 1024**2, 'total_mb': total / 1024**2})
    return devices


def memory_snapshot() -> dict:
    """Read live GPU capacity without importing Torch or creating a CUDA context."""
    import psutil
    devices = []
    torch = sys.modules.get('torch')
    cuda = getattr(torch, 'cuda', None) if torch is not None else None
    try:
        if cuda is not None and getattr(cuda, 'is_initialized', lambda: False)():
            devices = _torch_devices(torch)
        else:
            output = subprocess.run(['nvidia-smi', '--query-gpu=index,uuid,name,memory.free,memory.total',
                                     '--format=csv,noheader,nounits'], capture_output=True, text=True,
                                    timeout=4, check=True,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
            visible = [value.strip() for value in os.environ.get('CUDA_VISIBLE_DEVICES', '').split(',') if value.strip()]
            for row in csv.reader(output.splitlines()):
                index, identity, name, free, total = (value.strip() for value in row)
                if visible and not any(value == index or identity.startswith(value) for value in visible):
                    continue
                devices.append({'id': identity, 'name': name, 'free_mb': float(free), 'total_mb': float(total)})
    except Exception:
        if cuda is not None:
            try:
                if cuda.is_available():
                    devices = _torch_devices(torch)
            except Exception:
                pass
    memory = psutil.virtual_memory()
    if not devices and sys.platform == 'darwin':
        mps = getattr(getattr(torch, 'backends', None), 'mps', None) if torch is not None else None
        if (mps is not None and mps.is_available()) or os.uname().machine == 'arm64':
            devices.append({
                'id': 'mps',
                'name': 'Apple Silicon Metal (MPS)',
                'free_mb': memory.available / 1024**2,
                'total_mb': memory.total / 1024**2,
            })
    return {'ram_free_mb': memory.available / 1024**2, 'ram_total_mb': memory.total / 1024**2, 'devices': devices}
