"""Read-only capability checks: installed files are necessary, not proof of runtime quality."""
import importlib.util
from pathlib import Path


def texture_model_root():
    from genie3d_api.gen_runner import WEIGHTS_PATH, _TEXTURE_MODEL_ID, _TEXTURE_MODEL_SUBFOLDER
    root = Path(WEIGHTS_PATH)/_TEXTURE_MODEL_ID
    if not (root/_TEXTURE_MODEL_SUBFOLDER).is_dir():
        try:
            from huggingface_hub import snapshot_download
            root = Path(snapshot_download(_TEXTURE_MODEL_ID, local_files_only=True,
                allow_patterns=[f"{_TEXTURE_MODEL_SUBFOLDER}/*", "hunyuan3d-delight-v2-0/*"]))
        except Exception:
            raise RuntimeError("Local Hunyuan paint/delight weights are unavailable")
    return root


def texture_requirements():
    from genie3d_api.gen_runner import _TEXTURE_MODEL_SUBFOLDER
    missing = [name for name in ("xatlas", "diffusers", "nvdiffrast") if importlib.util.find_spec(name) is None]
    try:
        root = texture_model_root()
    except RuntimeError:
        return missing+["local Hunyuan paint/delight weights"]
    for component in (_TEXTURE_MODEL_SUBFOLDER, "hunyuan3d-delight-v2-0"):
        folder = root/component
        if not folder.is_dir() or not any(folder.rglob("*.safetensors")):
            missing.append(component)
    return missing


def alternative_provider_status():
    modules = ("romatch", "pycolmap", "moge")
    missing = [name for name in modules if importlib.util.find_spec(name) is None]
    return {"provider": "roma-colmap-moge3", "experimental": True,
            "available": not missing, "missing_packages": missing,
            "promotion": "requires Windows, license, memory and benchmark verification"}
