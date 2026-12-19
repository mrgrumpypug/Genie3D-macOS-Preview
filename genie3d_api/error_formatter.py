class ReconstructionQualityError(ValueError):
    """An intentional, safe-to-display reconstruction quality failure."""


class ReconstructionResourceError(RuntimeError):
    """Resource failure: never retry through a geometry-quality fallback."""


class ReconstructionWorkerCrash(RuntimeError):
    """Native process failure with safe display text for nested workers."""


def format_error(exc: Exception, raw_traceback: str) -> str:
    """
    Analyzes an exception and its full traceback to provide a professional,
    human-readable error message.
    """
    exc_str = str(exc)
    if isinstance(exc, (ReconstructionQualityError, ReconstructionResourceError, ReconstructionWorkerCrash)):
        return exc_str
    if getattr(exc, 'winerror', None) == 1455 or 'WinError 1455' in exc_str:
        return 'Windows ran out of committed memory (paging-file limit). Free memory before retrying. Completed reconstruction stages are preserved.'
    
    # 1. Check for OOM issues (VRAM)
    if "CUDA out of memory" in exc_str or "OutOfMemoryError" in raw_traceback:
        return "The process couldn't finish because you ran out of VRAM. Please clean up background processes and try again later."
    
    # Check specifically for the KeyError: 0 in custom_rasterizer (often caused by OOM or empty batches due to memory issues)
    if "custom_rasterizer.py" in raw_traceback and "KeyError: 0" in exc_str:
        return "The process couldn't finish because you ran out of VRAM during rasterization. Please clean up background processes or use a lower resolution and try again later."
    
    # 2. Check for File Not Found or missing weights
    if "FileNotFoundError" in raw_traceback and "Hunyuan3D-weights" in raw_traceback:
        return "The required AI models could not be found. Please ensure the weights are downloaded completely before generating."
    
    # 3. Check for out of RAM (System Memory)
    if "MemoryError" in raw_traceback:
        return "The system ran out of standard memory (RAM) while processing the mesh. Please close other applications and try again."
    
    # 4. Fallback generic professional message
    return f"An unexpected error occurred during the generation pipeline ({type(exc).__name__}). Please check the detailed system logs for more information."
