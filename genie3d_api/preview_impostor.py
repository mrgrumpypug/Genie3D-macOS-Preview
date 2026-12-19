"""
preview_impostor.py — Adaptive Full-Sphere Octahedral Impostor Atlas ("Fake 3D") Baker.

Renders a full-resolution GLB into a compact, SHA-256-cached GOCT container
(`octa_atlas_v1`) holding:
1. WebP Albedo + Alpha atlas (8x8 = 64 views or 10x10 = 100 views at 256px/cell)
2. WebP World-Space Normal + Mask atlas (128px/cell) for live mobile shader relighting

Typical payload: ~180-420 KiB (8-15x smaller than decimated GLB) with zero
mobile triangle/GLTFKit2/SceneKit memory overhead.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import struct
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import numpy as np
from PIL import Image
import trimesh

from genie3d_api.preview_3d import sanitize_preview_edit_state
from genie3d_api.runtime_paths import OUTPUT

GOCT_MAGIC = b"GOCT"
GOCT_VERSION = 1
DEFAULT_IMPOSTOR_CACHE_DIR = OUTPUT / "preview_impostor_cache"

QUALITY_PROFILES: Dict[str, Dict[str, int]] = {
    "fast": {
        "grid_size": 8,
        "albedo_cell_px": 256,
        "normal_cell_px": 128,
        "albedo_webp_q": 78,
        "normal_webp_q": 72,
        "max_bytes": 1_048_576,
    },
    "studio": {
        "grid_size": 10,
        "albedo_cell_px": 256,
        "normal_cell_px": 128,
        "albedo_webp_q": 82,
        "normal_webp_q": 76,
        "max_bytes": 1_572_864,
    },
}


def oct_decode(u: float, v: float) -> np.ndarray:
    """Decode full-sphere octahedral UV in [-1, 1]^2 to Y-up unit vector (x, y, z)."""
    y = 1.0 - abs(u) - abs(v)
    if y < 0.0:
        u_wrap = (1.0 - abs(v)) * (1.0 if u >= 0.0 else -1.0)
        v_wrap = (1.0 - abs(u)) * (1.0 if v >= 0.0 else -1.0)
        u, v = u_wrap, v_wrap
    vec = np.array([u, y, v], dtype=np.float32)
    norm = float(np.linalg.norm(vec))
    return vec / max(norm, 1e-8)


def oct_encode(vec: np.ndarray) -> Tuple[float, float]:
    """Encode Y-up 3D direction vector to full-sphere octahedral UV in [-1, 1]^2."""
    x, y, z = float(vec[0]), float(vec[1]), float(vec[2])
    denom = abs(x) + abs(y) + abs(z)
    if denom < 1e-8:
        return 0.0, 0.0
    u = x / denom
    v = z / denom
    if y < 0.0:
        u_wrap = (1.0 - abs(v)) * (1.0 if u >= 0.0 else -1.0)
        v_wrap = (1.0 - abs(u)) * (1.0 if v >= 0.0 else -1.0)
        u, v = u_wrap, v_wrap
    return float(max(-1.0, min(1.0, u))), float(max(-1.0, min(1.0, v)))


def _ortho_look_at(eye: np.ndarray, target: np.ndarray, half_extent: float = 1.12) -> np.ndarray:
    """Column-major 4x4 orthographic view-projection matrix (OpenGL NDC [-1, 1])."""
    forward = target - eye
    f_norm = float(np.linalg.norm(forward))
    if f_norm < 1e-8:
        forward = np.array([0.0, 0.0, -1.0], dtype=np.float32)
    else:
        forward = forward / f_norm

    up_ref = np.array([0.0, 0.0, -1.0], dtype=np.float32) if abs(float(forward[1])) > 0.985 else np.array([0.0, 1.0, 0.0], dtype=np.float32)
    right = np.cross(forward, up_ref)
    r_norm = float(np.linalg.norm(right))
    if r_norm < 1e-8:
        right = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    else:
        right = right / r_norm
    up = np.cross(right, forward)

    view = np.eye(4, dtype=np.float32)
    view[0, :3] = right
    view[1, :3] = up
    view[2, :3] = -forward
    view[0, 3] = -float(np.dot(right, eye))
    view[1, 3] = -float(np.dot(up, eye))
    view[2, 3] = float(np.dot(forward, eye))

    proj = np.eye(4, dtype=np.float32)
    proj[0, 0] = 1.0 / half_extent
    proj[1, 1] = 1.0 / half_extent
    near_z, far_z = 0.05, 6.0
    proj[2, 2] = -2.0 / (far_z - near_z)
    proj[2, 3] = -(far_z + near_z) / (far_z - near_z)

    return (proj @ view).astype(np.float32)


def _extract_mesh_parts(loaded: Union[trimesh.Trimesh, trimesh.Scene]) -> Tuple[List[Dict[str, Any]], np.ndarray, float, int]:
    """Flatten trimesh Scene/Mesh into normalized renderable parts (center at origin, radius=1)."""
    if isinstance(loaded, trimesh.Trimesh):
        scene = trimesh.Scene([loaded])
    elif isinstance(loaded, trimesh.Scene):
        scene = loaded
    else:
        raise ValueError("Unsupported GLB scene object.")

    raw_parts: List[Dict[str, Any]] = []
    all_verts: List[np.ndarray] = []
    total_tris = 0

    for node_name in scene.graph.nodes_geometry:
        transform, geom_name = scene.graph[node_name]
        geom = scene.geometry.get(geom_name)
        if not isinstance(geom, trimesh.Trimesh) or len(geom.faces) == 0:
            continue

        verts = np.asarray(geom.vertices, dtype=np.float32)
        faces = np.asarray(geom.faces, dtype=np.int32)
        total_tris += int(len(faces))

        if transform is not None:
            rot = np.asarray(transform[:3, :3], dtype=np.float32)
            trans = np.asarray(transform[:3, 3], dtype=np.float32)
            verts = verts @ rot.T + trans
            normals = np.asarray(geom.vertex_normals, dtype=np.float32)
            if len(normals) == len(verts):
                try:
                    inv_t = np.linalg.inv(rot).T
                    normals = normals @ inv_t.T
                except np.linalg.LinAlgError:
                    normals = normals @ rot.T
            else:
                normals = np.zeros_like(verts)
        else:
            normals = np.asarray(geom.vertex_normals, dtype=np.float32)
            if len(normals) != len(verts):
                normals = np.zeros_like(verts)

        norms_len = np.linalg.norm(normals, axis=1, keepdims=True)
        normals = np.divide(normals, np.maximum(norms_len, 1e-6))

        uv = None
        tex_rgba: Optional[np.ndarray] = None
        base_color = np.array([0.78, 0.80, 0.84, 1.0], dtype=np.float32)
        vert_colors: Optional[np.ndarray] = None

        visual = getattr(geom, "visual", None)
        if visual is not None:
            mat = getattr(visual, "material", None)
            if mat is not None:
                bcf = getattr(mat, "baseColorFactor", None)
                if bcf is not None and len(bcf) >= 3:
                    arr = np.asarray(bcf, dtype=np.float32)
                    if arr.max() > 1.0:
                        arr = arr / 255.0
                    base_color[: len(arr)] = arr[:4]
                bct = getattr(mat, "baseColorTexture", None)
                if bct is not None:
                    try:
                        pil_tex = bct.convert("RGBA") if hasattr(bct, "convert") else Image.fromarray(np.asarray(bct)).convert("RGBA")
                        if max(pil_tex.size) > 1024:
                            pil_tex.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                        tex_rgba = np.asarray(pil_tex, dtype=np.uint8)
                    except Exception:
                        tex_rgba = None

            uv_raw = getattr(visual, "uv", None)
            if uv_raw is not None and len(uv_raw) == len(verts):
                uv = np.asarray(uv_raw, dtype=np.float32)

            if tex_rgba is None and getattr(visual, "kind", None) == "vertex":
                vc = np.asarray(getattr(visual, "vertex_colors", []), dtype=np.float32)
                if len(vc) == len(verts) and vc.shape[1] >= 3:
                    if vc.max() > 1.0:
                        vc = vc / 255.0
                    if vc.shape[1] == 3:
                        vc = np.column_stack([vc, np.ones(len(vc), dtype=np.float32)])
                    vert_colors = vc[:, :4]

        if uv is None:
            uv = np.zeros((len(verts), 2), dtype=np.float32)
        if vert_colors is None:
            vert_colors = np.tile(base_color, (len(verts), 1)).astype(np.float32)

        all_verts.append(verts)
        raw_parts.append(
            {
                "verts": verts,
                "faces": faces,
                "normals": normals,
                "uv": uv,
                "colors": vert_colors,
                "tex": tex_rgba,
            }
        )

    if not raw_parts or total_tris <= 0:
        raise ValueError("Source GLB contains no mesh triangles.")

    stacked = np.vstack(all_verts)
    bmin = stacked.min(axis=0)
    bmax = stacked.max(axis=0)
    center = ((bmin + bmax) * 0.5).astype(np.float32)
    radius = float(np.linalg.norm(stacked - center, axis=1).max())
    scale = 1.0 / max(radius, 1e-4)

    for part in raw_parts:
        part["verts"] = ((part["verts"] - center) * scale).astype(np.float32)

    return raw_parts, center, radius, total_tris


def _bake_moderngl(
    parts: List[Dict[str, Any]],
    grid_size: int,
    albedo_cell_px: int,
    normal_cell_px: int,
) -> Tuple[Image.Image, Image.Image]:
    import moderngl

    ctx = moderngl.create_standalone_context()
    vaos: List[Any] = []
    buffers: List[Any] = []
    textures: List[Any] = []
    fbo_albedo = None
    fbo_normal = None
    prog = None

    try:
        ctx.enable(moderngl.DEPTH_TEST)
        prog = ctx.program(
            vertex_shader="""
            #version 330
            uniform mat4 u_mvp;
            in vec3 in_pos;
            in vec3 in_normal;
            in vec2 in_uv;
            in vec4 in_color;
            out vec3 v_normal;
            out vec2 v_uv;
            out vec4 v_color;
            void main() {
                gl_Position = u_mvp * vec4(in_pos, 1.0);
                v_normal = in_normal;
                v_uv = in_uv;
                v_color = in_color;
            }
            """,
            fragment_shader="""
            #version 330
            uniform sampler2D u_tex;
            uniform int u_has_tex;
            uniform int u_pass; // 0 = albedo, 1 = world normal
            in vec3 v_normal;
            in vec2 v_uv;
            in vec4 v_color;
            out vec4 fragColor;
            void main() {
                vec3 n = normalize(v_normal);
                if (u_pass == 1) {
                    fragColor = vec4(n * 0.5 + 0.5, 1.0);
                    return;
                }
                vec4 base = v_color;
                if (u_has_tex == 1) {
                    vec4 texel = texture(u_tex, vec2(v_uv.x, 1.0 - v_uv.y));
                    base = vec4(texel.rgb * v_color.rgb, texel.a * v_color.a);
                }
                if (base.a < 0.05) discard;
                // Gentle neutral hemi ambient so flat unlit textures retain subtle shape depth
                float hemi = 0.88 + 0.12 * n.y;
                fragColor = vec4(clamp(base.rgb * hemi, 0.0, 1.0), base.a);
            }
            """,
        )

        # Fallback 1x1 white texture
        white_tex = ctx.texture((1, 1), 4, data=b"\xff\xff\xff\xff")
        textures.append(white_tex)

        for part in parts:
            idx = part["faces"].astype(np.int32).tobytes()
            interleaved = np.hstack(
                [
                    part["verts"],
                    part["normals"],
                    part["uv"],
                    part["colors"],
                ]
            ).astype(np.float32)
            vbo = ctx.buffer(interleaved.tobytes())
            ibo = ctx.buffer(idx)
            buffers.extend([vbo, ibo])
            vao = ctx.vertex_array(
                prog,
                [(vbo, "3f 3f 2f 4f", "in_pos", "in_normal", "in_uv", "in_color")],
                index_buffer=ibo,
            )
            tex = white_tex
            has_tex = 0
            if part["tex"] is not None:
                h, w = part["tex"].shape[:2]
                tex = ctx.texture((w, h), 4, data=part["tex"].tobytes())
                tex.filter = (moderngl.LINEAR_MIPMAP_LINEAR, moderngl.LINEAR)
                tex.build_mipmaps()
                textures.append(tex)
                has_tex = 1
            vaos.append((vao, tex, has_tex))

        albedo_atlas_px = grid_size * albedo_cell_px
        normal_atlas_px = grid_size * normal_cell_px

        color_tex_a = ctx.texture((albedo_atlas_px, albedo_atlas_px), 4)
        depth_a = ctx.depth_renderbuffer((albedo_atlas_px, albedo_atlas_px))
        fbo_albedo = ctx.framebuffer(color_attachments=[color_tex_a], depth_attachment=depth_a)
        textures.append(color_tex_a)

        color_tex_n = ctx.texture((normal_atlas_px, normal_atlas_px), 4)
        depth_n = ctx.depth_renderbuffer((normal_atlas_px, normal_atlas_px))
        fbo_normal = ctx.framebuffer(color_attachments=[color_tex_n], depth_attachment=depth_n)
        textures.append(color_tex_n)

        origin = np.zeros(3, dtype=np.float32)

        def _render_atlas(fbo: Any, cell_px: int, pass_mode: int) -> Image.Image:
            fbo.use()
            ctx.clear(0.0, 0.0, 0.0, 0.0)
            prog["u_pass"].value = pass_mode
            for row in range(grid_size):
                v = (row / max(1, grid_size - 1)) * 2.0 - 1.0
                for col in range(grid_size):
                    u = (col / max(1, grid_size - 1)) * 2.0 - 1.0
                    view_dir = oct_decode(u, v)
                    mvp = _ortho_look_at(view_dir * 2.5, origin, half_extent=1.10)
                    ctx.viewport = (col * cell_px, row * cell_px, cell_px, cell_px)
                    prog["u_mvp"].write(mvp.T.tobytes())
                    for vao, tex, has_tex in vaos:
                        tex.use(location=0)
                        prog["u_tex"].value = 0
                        prog["u_has_tex"].value = has_tex
                        vao.render()
            raw = fbo.read(components=4)
            img = Image.frombytes("RGBA", (grid_size * cell_px, grid_size * cell_px), raw)
            return img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)

        albedo_img = _render_atlas(fbo_albedo, albedo_cell_px, 0)
        normal_img = _render_atlas(fbo_normal, normal_cell_px, 1)
        return albedo_img, normal_img
    finally:
        for vao, _, _ in vaos:
            try:
                vao.release()
            except Exception:
                pass
        for buf in buffers:
            try:
                buf.release()
            except Exception:
                pass
        for tex in textures:
            try:
                tex.release()
            except Exception:
                pass
        for fbo in (fbo_albedo, fbo_normal):
            if fbo is not None:
                try:
                    fbo.release()
                except Exception:
                    pass
        if prog is not None:
            try:
                prog.release()
            except Exception:
                pass
        try:
            ctx.release()
        except Exception:
            pass


def _bake_software_fallback(
    parts: List[Dict[str, Any]],
    grid_size: int,
    albedo_cell_px: int,
    normal_cell_px: int,
) -> Tuple[Image.Image, Image.Image]:
    """Deterministic numpy point-splat fallback if standalone OpenGL is unavailable."""
    albedo_atlas = Image.new("RGBA", (grid_size * albedo_cell_px, grid_size * albedo_cell_px), (0, 0, 0, 0))
    normal_atlas = Image.new("RGBA", (grid_size * normal_cell_px, grid_size * normal_cell_px), (0, 0, 0, 0))

    pts_list = []
    nrm_list = []
    col_list = []
    for part in parts:
        faces = part["faces"]
        verts = part["verts"]
        normals = part["normals"]
        colors = part["colors"]
        centroids = verts[faces].mean(axis=1)
        fnorms = normals[faces].mean(axis=1)
        fn_len = np.linalg.norm(fnorms, axis=1, keepdims=True)
        fnorms = np.divide(fnorms, np.maximum(fn_len, 1e-6))
        fcols = colors[faces].mean(axis=1)
        pts_list.append(centroids)
        nrm_list.append(fnorms)
        col_list.append(fcols)

    pts = np.vstack(pts_list)
    nrms = np.vstack(nrm_list)
    cols = np.vstack(col_list)
    if len(pts) > 25_000:
        stride = max(1, len(pts) // 25_000)
        pts = pts[::stride]
        nrms = nrms[::stride]
        cols = cols[::stride]

    origin = np.zeros(3, dtype=np.float32)
    ones = np.ones((len(pts), 1), dtype=np.float32)
    pts_h = np.hstack([pts, ones])

    for row in range(grid_size):
        v = (row / max(1, grid_size - 1)) * 2.0 - 1.0
        for col in range(grid_size):
            u = (col / max(1, grid_size - 1)) * 2.0 - 1.0
            view_dir = oct_decode(u, v)
            mvp = _ortho_look_at(view_dir * 2.5, origin, half_extent=1.10)
            ndc = pts_h @ mvp.T
            order = np.argsort(-ndc[:, 2])  # back-to-front

            def _splat(cell_px: int, is_normal: bool) -> Image.Image:
                buf = np.zeros((cell_px, cell_px, 4), dtype=np.uint8)
                px = np.clip(((ndc[order, 0] * 0.5 + 0.5) * (cell_px - 1)).astype(np.int32), 1, cell_px - 2)
                py = np.clip(((1.0 - (ndc[order, 1] * 0.5 + 0.5)) * (cell_px - 1)).astype(np.int32), 1, cell_px - 2)
                if is_normal:
                    rgb = np.clip((nrms[order] * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8)
                else:
                    rgb = np.clip(cols[order, :3] * 255.0, 0, 255).astype(np.uint8)
                rgba = np.column_stack([rgb, np.full(len(order), 255, dtype=np.uint8)])
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        buf[py + dy, px + dx] = rgba
                return Image.fromarray(buf, mode="RGBA")

            a_tile = _splat(albedo_cell_px, False)
            n_tile = _splat(normal_cell_px, True)
            # Note: Image row 0 is top, GL row 0 was bottom-flipped above; keep consistent flip:
            y_a = (grid_size - 1 - row) * albedo_cell_px
            y_n = (grid_size - 1 - row) * normal_cell_px
            albedo_atlas.paste(a_tile, (col * albedo_cell_px, y_a))
            normal_atlas.paste(n_tile, (col * normal_cell_px, y_n))

    return albedo_atlas, normal_atlas


def _encode_webp(img: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="WEBP", quality=int(quality), method=4)
    return buf.getvalue()


def _pack_goct(
    *,
    grid_size: int,
    cell_px: int,
    normal_cell_px: int,
    albedo_webp: bytes,
    normal_webp: Optional[bytes],
    orig_triangles: int,
    center: np.ndarray,
    radius: float,
) -> bytes:
    albedo_offset = 0
    normal_offset = len(albedo_webp)
    header_obj: Dict[str, Any] = {
        "gridSize": int(grid_size),
        "cellPx": int(cell_px),
        "normalCellPx": int(normal_cell_px) if normal_webp else 0,
        "mapping": "oct_full_sphere",
        "albedoOffset": albedo_offset,
        "albedoBytes": len(albedo_webp),
        "albedoMime": "image/webp",
        "hasNormals": bool(normal_webp),
        "normalOffset": normal_offset if normal_webp else 0,
        "normalBytes": len(normal_webp) if normal_webp else 0,
        "normalMime": "image/webp" if normal_webp else None,
        "origTriangles": int(orig_triangles),
        "bounds": {
            "center": [round(float(c), 5) for c in center],
            "radius": round(float(radius), 5),
        },
    }
    header_json = json.dumps(header_obj, separators=(",", ":")).encode("utf-8")
    prefix = struct.pack("<4sHI", GOCT_MAGIC, GOCT_VERSION, len(header_json))
    out = bytearray(prefix)
    out.extend(header_json)
    out.extend(albedo_webp)
    if normal_webp:
        out.extend(normal_webp)
    return bytes(out)


def parse_goct_header(blob: bytes) -> Dict[str, Any]:
    """Validate and parse a GOCT container header."""
    if len(blob) < 10 or blob[:4] != GOCT_MAGIC:
        raise ValueError("Invalid GOCT magic header.")
    version, header_len = struct.unpack("<HI", blob[4:10])
    if version != GOCT_VERSION:
        raise ValueError(f"Unsupported GOCT version {version}.")
    if header_len <= 0 or 10 + header_len > len(blob):
        raise ValueError("Corrupt GOCT header length.")
    header = json.loads(blob[10 : 10 + header_len].decode("utf-8"))
    payload_start = 10 + header_len
    albedo_end = payload_start + int(header["albedoOffset"]) + int(header["albedoBytes"])
    if albedo_end > len(blob):
        raise ValueError("GOCT albedo slice out of bounds.")
    if header.get("hasNormals"):
        normal_end = payload_start + int(header["normalOffset"]) + int(header["normalBytes"])
        if normal_end > len(blob):
            raise ValueError("GOCT normal slice out of bounds.")
    return header


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".goct_", dir=str(path.parent))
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


def generate_impostor_preview(
    source_glb: Union[bytes, Path, str],
    *,
    quality: str = "fast",
    preview_id: str = "preview",
    revision: int = 0,
    edit_state: Optional[Dict[str, Any]] = None,
    include_normals: bool = True,
    cache_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    Bake (or return SHA-256 cached) GOCT octahedral impostor atlas from a source GLB.
    quality='fast' -> 8x8 (64 views), quality='studio' -> 10x10 (100 views).
    """
    profile_key = "studio" if quality == "studio" else "fast"
    profile = QUALITY_PROFILES[profile_key]
    grid_size = profile["grid_size"]
    albedo_cell = profile["albedo_cell_px"]
    normal_cell = profile["normal_cell_px"]
    max_bytes = profile["max_bytes"]

    if isinstance(source_glb, (str, Path)):
        source_bytes = Path(source_glb).read_bytes()
    else:
        source_bytes = bytes(source_glb)
    if not source_bytes:
        raise ValueError("Source GLB is empty.")

    safe_id = str(preview_id or "preview").strip()[:128] or "preview"
    safe_rev = max(0, int(revision))
    sanitized_edit = sanitize_preview_edit_state(edit_state)
    src_sha256 = hashlib.sha256(source_bytes).hexdigest()

    target_cache_dir = Path(cache_dir) if cache_dir is not None else DEFAULT_IMPOSTOR_CACHE_DIR
    stem = f"{src_sha256}_{grid_size}_{albedo_cell}_n{1 if include_normals else 0}"
    goct_path = target_cache_dir / f"{stem}.goct"
    meta_path = target_cache_dir / f"{stem}.json"

    if goct_path.is_file() and meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            cached_bytes = goct_path.read_bytes()
            cached_sha = hashlib.sha256(cached_bytes).hexdigest()
            if (
                1 <= len(cached_bytes) <= max_bytes
                and meta.get("sha256") == cached_sha
                and meta.get("sourceSha256") == src_sha256
            ):
                return {
                    "id": safe_id,
                    "revision": safe_rev,
                    "sha256": cached_sha,
                    "size": len(cached_bytes),
                    "triangles": int(meta.get("triangles", 0)),
                    "format": "octa_atlas_v1",
                    "gridSize": int(meta.get("gridSize", grid_size)),
                    "cellPx": int(meta.get("cellPx", albedo_cell)),
                    "hasNormals": bool(meta.get("hasNormals", include_normals)),
                    "editState": sanitized_edit,
                    "path": str(goct_path),
                    "bytes": cached_bytes,
                    "sourceSha256": src_sha256,
                    "cached": True,
                }
        except Exception:
            pass

    loaded = trimesh.load(io.BytesIO(source_bytes), file_type="glb")
    parts, center, radius, orig_tris = _extract_mesh_parts(loaded)

    try:
        albedo_img, normal_img = _bake_moderngl(parts, grid_size, albedo_cell, normal_cell)
    except Exception:
        albedo_img, normal_img = _bake_software_fallback(parts, grid_size, albedo_cell, normal_cell)

    aq = profile["albedo_webp_q"]
    nq = profile["normal_webp_q"]
    packed: Optional[bytes] = None
    for step_q in (0, 12, 24, 34):
        albedo_webp = _encode_webp(albedo_img, max(38, aq - step_q))
        normal_webp = _encode_webp(normal_img, max(35, nq - step_q)) if include_normals else None
        candidate = _pack_goct(
            grid_size=grid_size,
            cell_px=albedo_cell,
            normal_cell_px=normal_cell,
            albedo_webp=albedo_webp,
            normal_webp=normal_webp,
            orig_triangles=orig_tris,
            center=center,
            radius=radius,
        )
        packed = candidate
        if len(candidate) <= max_bytes:
            break

    if packed is None or len(packed) > max_bytes:
        raise ValueError("Generated octahedral impostor exceeds mobile byte budget.")

    out_sha = hashlib.sha256(packed).hexdigest()
    meta_record = {
        "sha256": out_sha,
        "sourceSha256": src_sha256,
        "size": len(packed),
        "triangles": int(orig_tris),
        "format": "octa_atlas_v1",
        "gridSize": int(grid_size),
        "cellPx": int(albedo_cell),
        "hasNormals": bool(include_normals),
    }
    _atomic_write(goct_path, packed)
    _atomic_write(meta_path, json.dumps(meta_record, indent=2).encode("utf-8"))

    return {
        "id": safe_id,
        "revision": safe_rev,
        "sha256": out_sha,
        "size": len(packed),
        "triangles": int(orig_tris),
        "format": "octa_atlas_v1",
        "gridSize": int(grid_size),
        "cellPx": int(albedo_cell),
        "hasNormals": bool(include_normals),
        "editState": sanitized_edit,
        "path": str(goct_path),
        "bytes": packed,
        "sourceSha256": src_sha256,
        "cached": False,
    }
