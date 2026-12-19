"""Cross-platform PyTorch accelerator selection (CUDA -> MPS -> CPU)."""
from __future__ import annotations


def best_torch_device() -> str:
    """Return 'cuda', 'mps', or 'cpu' based on available PyTorch backends."""
    try:
        import torch
    except Exception:
        return "cpu"
    try:
        if torch.cuda.is_available():
            return "cuda"
    except Exception:
        pass
    try:
        mps = getattr(torch.backends, "mps", None)
        if mps is not None and mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def is_gpu_available() -> bool:
    """Return True when either CUDA or Apple Silicon MPS is available."""
    return best_torch_device() in ("cuda", "mps")


def empty_device_cache() -> None:
    """Release allocator caches for the active GPU backend without failing."""
    try:
        import torch
    except Exception:
        return
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            if hasattr(torch.cuda, "ipc_collect"):
                torch.cuda.ipc_collect()
            return
    except Exception:
        pass
    try:
        mps = getattr(torch.backends, "mps", None)
        if mps is not None and mps.is_available():
            torch_mps = getattr(torch, "mps", None)
            if torch_mps is not None and hasattr(torch_mps, "empty_cache"):
                torch_mps.empty_cache()
    except Exception:
        pass
