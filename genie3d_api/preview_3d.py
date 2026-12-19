"""
preview_3d.py — Compact GLB preview generator for Genie3D Companion.

Generates bounded, SHA-256-cached GLB previews (<= 20,000 triangles via
PyMeshLab quadric edge collapse + <= 1024px textures via Pillow/pygltflib)
staying within the 2.5 MiB target / 3.5 MiB (3,670,016 B) tunnel hard cap.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import numpy as np
from PIL import Image, ImageOps
import pygltflib
import pymeshlab
import trimesh

from genie3d_api.runtime_paths import OUTPUT

PREVIEW_TARGET_BYTES = 2_621_440  # 2.5 MiB
PREVIEW_MAX_BYTES = 3_670_016     # 3.5 MiB hard ceiling
DEFAULT_MAX_FACES = 20_000
DEFAULT_MAX_EDGE_PX = 1024
DEFAULT_CACHE_DIR = OUTPUT / "preview3d_cache"

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_LIGHTING_PRESETS = ("studio", "soft", "dramatic")
_MATERIAL_PRESETS = ("original", "clay", "matte", "gloss")


def default_preview_edit_state() -> Dict[str, Any]:
    return {
        "pitchDeg": 0.0,
        "yawDeg": 0.0,
        "rollDeg": 0.0,
        "autoLeveled": False,
        "textures": True,
        "wireframe": False,
        "spin": False,
        "lighting": "studio",
        "materialPreset": "original",
        "tintHex": None,
    }


def _clamp_deg(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if not np.isfinite(value):
        return 0.0
    return float(max(-360.0, min(360.0, float(value))))


def sanitize_preview_edit_state(raw: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    base = default_preview_edit_state()
    if not isinstance(raw, dict):
        return base
    lighting = raw.get("lighting")
    material = raw.get("materialPreset")
    tint = raw.get("tintHex")
    return {
        "pitchDeg": _clamp_deg(raw.get("pitchDeg")),
        "yawDeg": _clamp_deg(raw.get("yawDeg")),
        "rollDeg": _clamp_deg(raw.get("rollDeg")),
        "autoLeveled": bool(raw.get("autoLeveled")) if isinstance(raw.get("autoLeveled"), bool) else base["autoLeveled"],
        "textures": bool(raw.get("textures")) if isinstance(raw.get("textures"), bool) else base["textures"],
        "wireframe": bool(raw.get("wireframe")) if isinstance(raw.get("wireframe"), bool) else base["wireframe"],
        "spin": bool(raw.get("spin")) if isinstance(raw.get("spin"), bool) else base["spin"],
        "lighting": lighting if lighting in _LIGHTING_PRESETS else base["lighting"],
        "materialPreset": material if material in _MATERIAL_PRESETS else base["materialPreset"],
        "tintHex": tint if isinstance(tint, str) and _HEX_COLOR_RE.match(tint) else None,
    }


def _count_triangles_from_loaded(loaded: Union[trimesh.Trimesh, trimesh.Scene]) -> int:
    if isinstance(loaded, trimesh.Trimesh):
        return int(len(loaded.faces))
    if isinstance(loaded, trimesh.Scene):
        total = 0
        for geom in loaded.geometry.values():
            if isinstance(geom, trimesh.Trimesh):
                total += int(len(geom.faces))
        return total
    return 0


def _decimate_single_trimesh(mesh: trimesh.Trimesh, target_faces: int) -> trimesh.Trimesh:
    current_faces = int(len(mesh.faces))
    if current_faces <= target_faces or target_faces < 4:
        return mesh

    has_uv = (
        hasattr(mesh.visual, "uv")
        and getattr(mesh.visual, "uv", None) is not None
        and len(mesh.visual.uv) == len(mesh.vertices)
    )

    if has_uv:
        try:
            with tempfile.TemporaryDirectory(prefix="genie_preview_dec_") as tmpdir:
                in_obj = os.path.join(tmpdir, "in.obj")
                out_obj = os.path.join(tmpdir, "out.obj")
                mesh.export(in_obj)
                ms = pymeshlab.MeshSet()
                ms.load_new_mesh(in_obj)
                ms.meshing_decimation_quadric_edge_collapse_with_texture(
                    targetfacenum=int(target_faces),
                    preserveboundary=True,
                    preservenormal=True,
                    optimalplacement=True,
                    planarquadric=True,
                )
                ms.save_current_mesh(out_obj)
                dec = trimesh.load(out_obj, file_type="obj", force="mesh", process=False)
                if isinstance(dec, trimesh.Trimesh) and len(dec.faces) > 0:
                    orig_mat = getattr(mesh.visual, "material", None)
                    if orig_mat is not None and hasattr(dec.visual, "uv") and getattr(dec.visual, "uv", None) is not None:
                        dec.visual = trimesh.visual.TextureVisuals(
                            uv=dec.visual.uv,
                            material=orig_mat,
                        )
                    return dec
        except Exception:
            pass

    ms = pymeshlab.MeshSet()
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces, dtype=np.int32)
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=verts, face_matrix=faces))
    ms.meshing_decimation_quadric_edge_collapse(
        targetfacenum=int(target_faces),
        preservetopology=True,
        preserveboundary=True,
        preservenormal=True,
        optimalplacement=True,
        planarquadric=True,
        autoclean=False,
    )
    out_m = ms.current_mesh()
    out_mesh = trimesh.Trimesh(
        vertices=out_m.vertex_matrix(),
        faces=out_m.face_matrix(),
        process=False,
    )
    return out_mesh


def _decimate_loaded(loaded: Union[trimesh.Trimesh, trimesh.Scene], target_faces: int) -> Tuple[Union[trimesh.Trimesh, trimesh.Scene], int]:
    total_faces = _count_triangles_from_loaded(loaded)
    if total_faces <= target_faces:
        return loaded, total_faces

    if isinstance(loaded, trimesh.Trimesh):
        dec = _decimate_single_trimesh(loaded, target_faces)
        return dec, int(len(dec.faces))

    # Multi-geometry Scene: allocate face budget proportionally across meshes
    new_scene = loaded.copy()
    mesh_items = [(name, g) for name, g in new_scene.geometry.items() if isinstance(g, trimesh.Trimesh)]
    if not mesh_items:
        return new_scene, 0
    for name, geom in mesh_items:
        share = max(4, int(round(target_faces * (len(geom.faces) / max(1, total_faces)))))
        new_scene.geometry[name] = _decimate_single_trimesh(geom, share)
    return new_scene, _count_triangles_from_loaded(new_scene)


def _decode_gltf_image_bytes(
    gltf: pygltflib.GLTF2,
    img: pygltflib.Image,
    blob: bytes,
    image_index: int = 0,
) -> Optional[bytes]:
    if img.bufferView is not None:
        buffer_views = gltf.bufferViews or []
        if isinstance(img.bufferView, bool) or not isinstance(img.bufferView, int) or img.bufferView < 0 or img.bufferView >= len(buffer_views):
            raise ValueError(f"Embedded GLB image {image_index} references out-of-bounds bufferView.")
        bv = buffer_views[img.bufferView]
        start = int(bv.byteOffset or 0)
        length = int(bv.byteLength or 0)
        if start < 0 or length <= 0 or start + length > len(blob):
            raise ValueError(f"Embedded GLB image {image_index} bufferView is out of bounds.")
        return blob[start : start + length]
    if img.uri:
        if img.uri.startswith("data:"):
            import base64
            try:
                _, b64 = img.uri.split(",", 1)
                return base64.b64decode(b64, validate=True)
            except Exception as exc:
                raise ValueError(f"Embedded GLB image {image_index} data URI is invalid: {exc}") from exc
        return None
    raise ValueError(f"Embedded GLB image {image_index} has no bufferView or URI.")


def _repack_glb_textures(
    glb_bytes: bytes,
    max_edge_px: int,
    jpeg_quality: int,
    strip_heavy_extras: bool = False,
) -> Tuple[bytes, int]:
    gltf = pygltflib.GLTF2.load_from_bytes(glb_bytes)
    if strip_heavy_extras:
        for node in gltf.nodes or []:
            if isinstance(node.extras, dict) and "genie_surface" in node.extras:
                node.extras.pop("genie_surface", None)
        if isinstance(gltf.extras, dict) and "genie_surface" in gltf.extras:
            gltf.extras.pop("genie_surface", None)

    old_blob = gltf.binary_blob() or b""
    image_bv_indices = {
        img.bufferView for img in (gltf.images or []) if img.bufferView is not None
    }

    max_used_edge = 0
    if gltf.images:
        new_blob = bytearray()
        # Copy all non-image bufferViews first, aligned to 4 bytes
        for idx, bv in enumerate(gltf.bufferViews or []):
            if idx in image_bv_indices:
                continue
            start = int(bv.byteOffset or 0)
            length = int(bv.byteLength or 0)
            slice_bytes = old_blob[start : start + length]
            while len(new_blob) % 4 != 0:
                new_blob.append(0)
            bv.byteOffset = len(new_blob)
            bv.byteLength = len(slice_bytes)
            bv.buffer = 0
            new_blob.extend(slice_bytes)

        for idx, img in enumerate(gltf.images):
            raw_img = _decode_gltf_image_bytes(gltf, img, old_blob, image_index=idx)
            if not raw_img:
                continue
            with Image.open(io.BytesIO(raw_img)) as opened:
                opened.load()
                pil_img = ImageOps.exif_transpose(opened)
                if max(pil_img.size) > max_edge_px:
                    pil_img.thumbnail((max_edge_px, max_edge_px), Image.Resampling.LANCZOS)
                max_used_edge = max(max_used_edge, max(pil_img.size))

                has_alpha = (
                    pil_img.mode in ("RGBA", "LA", "PA")
                    and pil_img.getchannel("A").getextrema()[0] < 255
                )
                out_buf = io.BytesIO()
                if has_alpha:
                    # Core glTF 2.0 requires PNG or JPEG (never un-declared image/webp, which crashes GLTFKit2 on iOS).
                    pil_img.convert("RGBA").save(out_buf, format="PNG", optimize=True)
                    mime = "image/png"
                else:
                    pil_img.convert("RGB").save(out_buf, format="JPEG", quality=jpeg_quality, optimize=True)
                    mime = "image/jpeg"
                encoded = out_buf.getvalue()

            while len(new_blob) % 4 != 0:
                new_blob.append(0)
            new_offset = len(new_blob)
            new_blob.extend(encoded)

            if img.bufferView is not None and 0 <= img.bufferView < len(gltf.bufferViews):
                bv = gltf.bufferViews[img.bufferView]
                bv.buffer = 0
                bv.byteOffset = new_offset
                bv.byteLength = len(encoded)
            else:
                new_bv = pygltflib.BufferView(
                    buffer=0,
                    byteOffset=new_offset,
                    byteLength=len(encoded),
                )
                gltf.bufferViews.append(new_bv)
                img.bufferView = len(gltf.bufferViews) - 1
            img.uri = None
            img.mimeType = mime

        while len(new_blob) % 4 != 0:
            new_blob.append(0)
        if not gltf.buffers:
            gltf.buffers = [pygltflib.Buffer(byteLength=len(new_blob))]
        else:
            gltf.buffers[0].byteLength = len(new_blob)
            gltf.buffers[0].uri = None
            gltf.buffers = gltf.buffers[:1]
        gltf.set_binary_blob(bytes(new_blob))

    repacked = b"".join(gltf.save_to_bytes())
    return repacked, max_used_edge


def _glb_max_image_edge(glb_bytes: bytes) -> int:
    try:
        gltf = pygltflib.GLTF2.load_from_bytes(glb_bytes)
    except Exception as exc:
        raise ValueError(f"Invalid or corrupt GLB structure: {exc}") from exc
    if not gltf.images:
        return 0
    blob = gltf.binary_blob() or b""
    max_edge = 0
    for idx, img in enumerate(gltf.images):
        raw_img = _decode_gltf_image_bytes(gltf, img, blob, image_index=idx)
        if raw_img is None:
            continue
        if not raw_img:
            raise ValueError(f"Embedded GLB image {idx} is empty.")
        try:
            with Image.open(io.BytesIO(raw_img)) as pil_img:
                pil_img.load()
                max_edge = max(max_edge, max(pil_img.size))
        except Exception as exc:
            raise ValueError(f"Embedded GLB image {idx} is corrupt: {exc}") from exc
    return max_edge


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".preview3d_", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def generate_preview_3d(
    source_glb: Union[bytes, Path, str],
    *,
    max_faces: int = DEFAULT_MAX_FACES,
    max_edge_px: int = DEFAULT_MAX_EDGE_PX,
    cache_dir: Optional[Path] = None,
    preview_id: str = "preview",
    revision: int = 0,
    edit_state: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Generate (or return cached) compact GLB preview <= 2.5 MiB target / <= 3.5 MiB hard ceiling.
    """
    if isinstance(source_glb, (str, Path)):
        source_bytes = Path(source_glb).read_bytes()
    else:
        source_bytes = bytes(source_glb)

    if not source_bytes:
        raise ValueError("Source GLB is empty.")

    safe_max_faces = max(500, int(max_faces))
    safe_max_edge = max(64, int(max_edge_px))
    safe_revision = max(0, int(revision))
    safe_id = str(preview_id or "preview").strip()[:128] or "preview"
    sanitized_edit = sanitize_preview_edit_state(edit_state)

    src_sha256 = hashlib.sha256(source_bytes).hexdigest()
    target_cache_dir = Path(cache_dir) if cache_dir is not None else DEFAULT_CACHE_DIR
    cache_stem = f"{src_sha256}_{safe_max_faces}_{safe_max_edge}"
    glb_cache_path = target_cache_dir / f"{cache_stem}.glb"
    meta_cache_path = target_cache_dir / f"{cache_stem}.json"

    if glb_cache_path.is_file() and meta_cache_path.is_file():
        try:
            cached_meta = json.loads(meta_cache_path.read_text(encoding="utf-8"))
            cached_bytes = glb_cache_path.read_bytes()
            cached_sha = hashlib.sha256(cached_bytes).hexdigest()
            if (
                1 <= len(cached_bytes) <= PREVIEW_MAX_BYTES
                and cached_meta.get("sha256") == cached_sha
                and cached_meta.get("sourceSha256") == src_sha256
            ):
                result: Dict[str, Any] = {
                    "id": safe_id,
                    "revision": safe_revision,
                    "sha256": cached_sha,
                    "size": len(cached_bytes),
                    "triangles": int(cached_meta.get("triangles", 0)),
                    "format": "glb",
                    "editState": sanitized_edit,
                    "path": str(glb_cache_path),
                    "bytes": cached_bytes,
                    "sourceSha256": src_sha256,
                    "cached": True,
                }
                if cached_meta.get("maxEdgePx"):
                    result["maxEdgePx"] = int(cached_meta["maxEdgePx"])
                return result
        except Exception:
            pass

    try:
        loaded = trimesh.load(io.BytesIO(source_bytes), file_type="glb")
        orig_triangles = _count_triangles_from_loaded(loaded)
        if orig_triangles <= 0:
            raise ValueError("Source GLB contains no mesh triangles.")
        orig_max_edge = _glb_max_image_edge(source_bytes)

        ladder: List[Tuple[int, int, int, bool]] = [
            (safe_max_faces, safe_max_edge, 82, False),
            (min(safe_max_faces, 14_000), min(safe_max_edge, 768), 76, False),
            (min(safe_max_faces, 10_000), min(safe_max_edge, 512), 70, False),
            (min(safe_max_faces, 6_000), min(safe_max_edge, 384), 62, False),
            (min(safe_max_faces, 3_000), min(safe_max_edge, 256), 55, False),
            (min(safe_max_faces, 1_500), min(safe_max_edge, 128), 45, True),
        ]

        best_bytes: Optional[bytes] = None
        best_triangles = orig_triangles
        best_edge = orig_max_edge

        for step_idx, (face_cap, edge_px, jpg_q, strip_extras) in enumerate(ladder):
            if (
                step_idx == 0
                and orig_triangles <= face_cap
                and orig_max_edge <= edge_px
                and len(source_bytes) <= PREVIEW_TARGET_BYTES
            ):
                candidate_bytes = source_bytes
                tri_count = orig_triangles
                used_edge = orig_max_edge
            else:
                if orig_triangles > face_cap:
                    dec_loaded, tri_count = _decimate_loaded(loaded, face_cap)
                    raw_glb = dec_loaded.export(file_type="glb")
                else:
                    tri_count = orig_triangles
                    raw_glb = source_bytes
                candidate_bytes, used_edge = _repack_glb_textures(
                    raw_glb,
                    max_edge_px=edge_px,
                    jpeg_quality=jpg_q,
                    strip_heavy_extras=strip_extras,
                )

            if best_bytes is None or len(candidate_bytes) < len(best_bytes):
                best_bytes = candidate_bytes
                best_triangles = tri_count
                best_edge = used_edge

            if len(candidate_bytes) <= PREVIEW_TARGET_BYTES:
                best_bytes = candidate_bytes
                best_triangles = tri_count
                best_edge = used_edge
                break

        if best_bytes is None or len(best_bytes) == 0:
            raise ValueError("Generated 3D preview is empty.")

        if len(best_bytes) > PREVIEW_MAX_BYTES:
            best_bytes, best_edge = _repack_glb_textures(
                best_bytes,
                max_edge_px=128,
                jpeg_quality=40,
                strip_heavy_extras=True,
            )

        if len(best_bytes) > PREVIEW_MAX_BYTES:
            raise ValueError(
                f"Compressed 3D preview ({len(best_bytes)} B) exceeds hard limit ({PREVIEW_MAX_BYTES} B)."
            )

        # Verify the output GLB is reloadable by trimesh
        reloaded = trimesh.load(io.BytesIO(best_bytes), file_type="glb")
        reloaded_tris = _count_triangles_from_loaded(reloaded)
        if reloaded_tris <= 0:
            raise ValueError("Generated 3D preview contains no mesh triangles.")
        best_triangles = reloaded_tris
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"Invalid or corrupt GLB: {exc}") from exc

    out_sha256 = hashlib.sha256(best_bytes).hexdigest()
    meta_record = {
        "sha256": out_sha256,
        "sourceSha256": src_sha256,
        "size": len(best_bytes),
        "triangles": int(best_triangles),
        "format": "glb",
        "maxEdgePx": int(best_edge) if best_edge > 0 else safe_max_edge,
    }
    _atomic_write_bytes(glb_cache_path, best_bytes)
    _atomic_write_bytes(meta_cache_path, json.dumps(meta_record, indent=2).encode("utf-8"))

    out: Dict[str, Any] = {
        "id": safe_id,
        "revision": safe_revision,
        "sha256": out_sha256,
        "size": len(best_bytes),
        "triangles": int(best_triangles),
        "format": "glb",
        "editState": sanitized_edit,
        "path": str(glb_cache_path),
        "bytes": best_bytes,
        "sourceSha256": src_sha256,
        "cached": False,
    }
    if best_edge > 0:
        out["maxEdgePx"] = int(best_edge)
    return out
