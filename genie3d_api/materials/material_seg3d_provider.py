"""Trained MaterialSeg3D inference and 3D mesh slot assignment.

1. Qualified upstream SAMvit inference in an owned, pinned CUDA runtime. When
   unavailable, the explicitly reported legacy mode uses local image heuristics;
   a checkpoint file alone cannot qualify the runtime.
2. Connected-component small-island absorption (`solve_connected_islands`, adapted
   directly from MaterialSeg3D's `material_glb.py`).
3. 3D face projection and graph-based dihedral-aware label propagation across all
   mesh faces (so unobserved / back-side faces inherit coherent semantic materials
   from their connected structural regions).
4. True multi-material 3D scene splitting (`build_editable_material_scene`) where
   each semantic material becomes a distinct, named glTF/FBX material slot
   (e.g. `Mat_Painted_Metal`, `Mat_Glass`, `Mat_Rubber`, `Mat_Metal`, `Mat_Fur`,
   `Mat_Skin`, `Mat_Plastic`, `Mat_Wood`, `Mat_Fabric`) with physically grounded
   roughness, metallic, opacity, and baseColor parameters from the MIO/MIO++
   physical library (`mio_library.py`) while preserving any existing UV maps and
   PBR textures.
"""

from __future__ import annotations

import os
from collections import Counter
from typing import Callable, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image
from scipy import ndimage
import trimesh

from .base import (
    BaseMaterialProvider,
    MaterialProcessResult,
    MaterialProviderCapability,
    MaterialProviderState,
    MaterialSlotSummary,
)
from .mio_library import (
    SEMANTIC_CLASS_ORDER,
    SEMANTIC_MATERIAL_SPECS,
    SemanticMaterialSpec,
    get_semantic_material_spec,
)
from .learned_runtime import inspect_runtime, predict


class MaterialSeg3DProvider(BaseMaterialProvider):
    """Semantic Material Segmentation & Multi-Slot PBR Material Provider."""

    provider_id = "material_seg3d"
    display_name = "Semantic Materials (MaterialSeg3D)"

    def __init__(self, weights_dir: Optional[str] = None) -> None:
        env_dir = os.environ.get("GENIE3D_MATERIALSEG3D_WEIGHTS_DIR", "").strip()
        from genie3d_api.runtime_paths import WEIGHTS
        default_dir = str(WEIGHTS / 'materialseg3d-upstream')
        self.weights_dir = weights_dir or (env_dir if env_dir else default_dir)

    def _has_upstream_checkpoint(self) -> Tuple[bool, str]:
        if not os.path.isdir(self.weights_dir):
            return False, "MaterialSeg3D weights directory not present"
        for fname in ("best_model_aachen.pth", "materialseg3d.pth", "model.safetensors"):
            fpath = os.path.join(self.weights_dir, fname)
            if os.path.isfile(fpath):
                return True, f"Found MaterialSeg3D checkpoint ({fname})"
        return False, "Using multi-cue MIO/MIO++ semantic + 3D dihedral propagation engine"

    def inspect_capability(self) -> MaterialProviderCapability:
        from pathlib import Path
        runtime = inspect_runtime(Path(self.weights_dir))
        if runtime:
            return MaterialProviderCapability(
                provider_id=self.provider_id, name=self.display_name,
                state=MaterialProviderState.AVAILABLE, experimental=True,
                execution_mode='materialseg3d_trained_mmsseg',
                summary=f"Trained SAMvit backend ready for category {runtime['default_category']}; material regions remain experimental.",
                upstream_repo='https://github.com/PROPHETE-pro/MaterialSeg3D',
                pinned_commit='981d72eee2bc526b1c72fb37460445c59d25fd0e',
                vram_estimate_mb=3000, ram_estimate_mb=1600,
                learned_backend_ready=True,
                limitations=['Category-specific training; unsupported classes remain Unknown',
                             'Unseen material labels are inferred; camera projection and real-asset quality require validation'])
        has_ckpt, _ = self._has_upstream_checkpoint()
        # A copied checkpoint cannot substitute for a qualified runtime.
        mode = "mio_semantic_graph_3d"
        return MaterialProviderCapability(
            provider_id=self.provider_id,
            name=self.display_name,
            state=MaterialProviderState.EXPERIMENTAL,
            experimental=True,
            execution_mode=mode,
            summary="Local heuristics only; the trained MaterialSeg3D runtime is not qualified on this installation.",
            upstream_repo="https://github.com/PROPHETE-pro/MaterialSeg3D",
            pinned_commit="981d72eee2bc526b1c72fb37460445c59d25fd0e",
            missing_requirements=(["Qualified MMSegmentation adapter, model config and class mapping"]
                                  + ([] if has_ckpt else ["Upstream category-specific segmentation checkpoints"])),
            vram_estimate_mb=0,
            ram_estimate_mb=512,
            learned_backend_ready=False,
            limitations=["Image rules and geometric propagation can misclassify materials",
                         "Checkpoint file presence does not enable learned inference"],
        )

    def get_capability(self) -> MaterialProviderCapability:
        return self.inspect_capability()

    @staticmethod
    def solve_connected_islands(
        class_map: np.ndarray,
        fg_mask: np.ndarray,
        min_island_ratio: float = 0.008,
    ) -> np.ndarray:
        """Absorb tiny noisy material islands into their surrounding majority class.

        Adapted from MaterialSeg3D's `solve_connected_problem` in `material_glb.py`.
        """
        h, w = class_map.shape
        cleaned = class_map.copy()
        fg_pixels = max(1, int(np.count_nonzero(fg_mask)))
        min_area = max(12, int(fg_pixels * min_island_ratio))

        unique_classes = [int(c) for c in np.unique(cleaned[fg_mask])]
        if len(unique_classes) <= 1:
            return cleaned

        kernel = np.ones((5, 5), dtype=np.uint8)
        for cid in unique_classes:
            binary = ((cleaned == cid) & fg_mask).astype(np.uint8)
            num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
            for comp_idx in range(1, num_labels):
                area = int(stats[comp_idx, cv2.CC_STAT_AREA])
                if area >= min_area:
                    continue
                comp_mask = labels == comp_idx
                dilated = cv2.dilate(comp_mask.astype(np.uint8), kernel, iterations=1).astype(bool)
                border = dilated & (~comp_mask) & fg_mask
                neighbor_vals = cleaned[border]
                neighbor_vals = neighbor_vals[neighbor_vals != cid]
                if neighbor_vals.size > 0:
                    replacement = int(Counter(neighbor_vals.tolist()).most_common(1)[0][0])
                    cleaned[comp_mask] = replacement
        return cleaned

    @staticmethod
    def detect_subject_domain(
        rgb: np.ndarray,
        fg_mask: np.ndarray,
        mesh: trimesh.Trimesh,
    ) -> str:
        """Infer whether the subject is predominantly rigid/vehicular, organic/creature, or general."""
        if not np.any(fg_mask):
            return "general"

        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV).astype(np.float32)
        h_deg = hsv[:, :, 0] * 2.0
        sat = hsv[:, :, 1] / 255.0
        val = hsv[:, :, 2] / 255.0

        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        grad_mag = np.hypot(gx, gy)

        fg_h = h_deg[fg_mask]
        fg_s = sat[fg_mask]
        fg_v = val[fg_mask]
        fg_grad = grad_mag[fg_mask]

        # Warm brown/tan/gold/cream/black-tan palette + high micro-gradient is characteristic of fur/organic
        warm_hue = (fg_h >= 12.0) & (fg_h <= 52.0) & (fg_s >= 0.15) & (fg_v >= 0.18)
        warm_ratio = float(np.mean(warm_hue))
        vivid_paint = (fg_s >= 0.55) & (fg_v >= 0.30) & ((fg_h < 15.0) | (fg_h > 185.0) | ((fg_h > 95.0) & (fg_h < 165.0)))
        vivid_ratio = float(np.mean(vivid_paint))

        # Check mesh normal smoothness vs sharp mechanical creases
        sharp_crease_ratio = 0.0
        if hasattr(mesh, "face_adjacency_angles") and len(mesh.face_adjacency_angles) > 0:
            sharp_crease_ratio = float(np.mean(mesh.face_adjacency_angles > np.deg2rad(28.0)))

        # Check dark lower wheel/tire regions vs upper glass cabin
        ys, xs = np.nonzero(fg_mask)
        y_min, y_max = int(ys.min()), int(ys.max())
        span_y = max(1, y_max - y_min)
        norm_y = (ys - y_min) / float(span_y)
        lower_dark = float(np.mean((norm_y > 0.68) & (fg_v < 0.24) & (fg_s < 0.30)))

        if (vivid_ratio > 0.16 and lower_dark > 0.03) or (sharp_crease_ratio > 0.18 and lower_dark > 0.04):
            return "vehicle"
        if warm_ratio > 0.25 and vivid_ratio < 0.14 and float(np.mean(fg_grad)) > 0.08:
            return "organic"
        return "general"

    def segment_reference_image(
        self,
        rgba: np.ndarray,
        mesh: trimesh.Trimesh,
    ) -> Tuple[np.ndarray, str, Dict[int, str]]:
        """Produce a dense 2D semantic material index map over the reference image.

        Returns `(class_id_map, domain, id_to_class_name)`.
        """
        rgb = rgba[:, :, :3]
        alpha = rgba[:, :, 3]
        fg_mask = alpha > 25
        if np.mean(fg_mask) > 0.96:
            # Estimate foreground when background wasn't alpha-masked
            border = np.concatenate([rgb[0, :], rgb[-1, :], rgb[:, 0], rgb[:, -1]], axis=0)
            bg_med = np.median(border, axis=0)
            dist = np.linalg.norm(rgb.astype(np.float32) - bg_med[None, None, :], axis=-1)
            if np.mean(dist > 22.0) > 0.05:
                fg_mask = dist > 22.0

        id_to_class = {idx: name for idx, name in enumerate(SEMANTIC_CLASS_ORDER)}
        class_to_id = {name: idx for idx, name in id_to_class.items()}

        h, w = rgb.shape[:2]
        class_map = np.full((h, w), class_to_id["unknown"], dtype=np.int32)
        if not np.any(fg_mask):
            return class_map, "general", id_to_class

        domain = self.detect_subject_domain(rgb, fg_mask, mesh)

        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV).astype(np.float32)
        h_deg = hsv[:, :, 0] * 2.0
        sat = hsv[:, :, 1] / 255.0
        val = hsv[:, :, 2] / 255.0

        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        grad_mag = np.hypot(gx, gy)
        local_var = cv2.GaussianBlur(grad_mag, (7, 7), 1.5)

        ys, xs = np.nonzero(fg_mask)
        y_min, y_max = int(ys.min()), int(ys.max())
        x_min, x_max = int(xs.min()), int(xs.max())
        span_y = max(1, y_max - y_min)
        span_x = max(1, x_max - x_min)

        yy, xx = np.meshgrid(np.arange(h), np.arange(w), indexing="ij")
        norm_y = np.clip((yy - y_min) / float(span_y), 0.0, 1.0)
        norm_x = np.clip((xx - x_min) / float(span_x), 0.0, 1.0)

        if domain == "vehicle":
            # Default vehicle body is painted_metal
            class_map[fg_mask] = class_to_id["painted_metal"]

            # Tire / rubber regions: dark, low-saturation in lower half of vehicle
            is_rubber = (
                fg_mask
                & (norm_y >= 0.48)
                & (val < 0.27)
                & (sat < 0.34)
            )
            class_map[is_rubber] = class_to_id["rubber"]

            # Wheel rims / chrome trim / grille: neutral low-saturation, mid-to-high value
            is_metal_trim = (
                fg_mask
                & (~is_rubber)
                & (sat < 0.22)
                & (val >= 0.52)
                & ((norm_y >= 0.50) | (local_var > 0.14))
            )
            class_map[is_metal_trim] = class_to_id["metal"]

            # Windows / windshield glass: upper-middle cabin region with cool/neutral low-to-mid saturation
            is_glass = (
                fg_mask
                & (norm_y >= 0.10)
                & (norm_y <= 0.56)
                & (norm_x >= 0.14)
                & (norm_x <= 0.86)
                & (
                    ((sat < 0.38) & (val >= 0.18) & (val <= 0.78))
                    | ((h_deg >= 175.0) & (h_deg <= 255.0) & (sat < 0.55))
                )
                & (~(sat > 0.52))
            )
            class_map[is_glass] = class_to_id["glass"]

        elif domain == "organic":
            # Default organic animal/creature coat is fur
            class_map[fg_mask] = class_to_id["fur"]

            # Nose / paw pads / inner ear / tongue / skin:
            # Either dark smooth nose/eye area in upper/front region or pink/warm low-texture skin
            is_pink_skin = (
                fg_mask
                & ((h_deg <= 18.0) | (h_deg >= 330.0))
                & (sat >= 0.25)
                & (val >= 0.28)
                & (local_var < 0.18)
            )
            is_dark_nose_or_eye = (
                fg_mask
                & (val < 0.22)
                & (sat < 0.35)
                & (norm_y < 0.65)
            )
            is_paw_or_muzzle_skin = (
                fg_mask
                & (local_var < 0.085)
                & (sat < 0.28)
                & (val >= 0.20)
                & (val <= 0.62)
            )
            class_map[is_pink_skin | is_dark_nose_or_eye | is_paw_or_muzzle_skin] = class_to_id["skin"]

        else:
            # General multi-material segmentation using MIO/MIO++ appearance rules
            # 1. Painted glossy surfaces (high saturation, smooth gradient)
            is_painted = fg_mask & (sat >= 0.50) & (val >= 0.25) & (local_var < 0.18)
            # 2. Bare metal / chrome (very low saturation, high brightness or strong specular contrast)
            is_metal = fg_mask & (~is_painted) & (sat < 0.18) & (val >= 0.55)
            # 3. Rubber / dark matte elastomer
            is_rubber = fg_mask & (val < 0.22) & (sat < 0.28)
            # 4. Glass / translucent cool regions
            is_glass = (
                fg_mask
                & (~is_metal)
                & (h_deg >= 180.0)
                & (h_deg <= 245.0)
                & (sat < 0.42)
                & (val >= 0.25)
                & (local_var < 0.12)
            )
            # 5. Wood / warm medium-saturation structured grain
            is_wood = (
                fg_mask
                & (~is_painted)
                & (h_deg >= 15.0)
                & (h_deg <= 42.0)
                & (sat >= 0.28)
                & (sat < 0.68)
                & (val >= 0.20)
                & (val <= 0.72)
                & (local_var < 0.16)
            )
            # 6. Fur / high-frequency warm or neutral micro-texture
            is_fur = (
                fg_mask
                & (local_var >= 0.16)
                & ((h_deg >= 12.0) & (h_deg <= 55.0) | (sat < 0.35))
            )
            # 7. Fabric / matte mid-frequency surface
            is_fabric = fg_mask & (~is_fur) & (local_var >= 0.11) & (sat >= 0.18)
            # 8. Skin / warm smooth organic surface
            is_skin = (
                fg_mask
                & (~is_painted)
                & (~is_wood)
                & ((h_deg <= 25.0) | (h_deg >= 340.0))
                & (sat >= 0.18)
                & (sat <= 0.55)
                & (val >= 0.30)
                & (local_var < 0.11)
            )

            class_map[fg_mask] = class_to_id["plastic"]
            class_map[is_fabric] = class_to_id["fabric"]
            class_map[is_wood] = class_to_id["wood"]
            class_map[is_skin] = class_to_id["skin"]
            class_map[is_fur] = class_to_id["fur"]
            class_map[is_metal] = class_to_id["metal"]
            class_map[is_painted] = class_to_id["painted_metal"]
            class_map[is_glass] = class_to_id["glass"]
            class_map[is_rubber] = class_to_id["rubber"]

        cleaned = self.solve_connected_islands(class_map, fg_mask, min_island_ratio=0.006)
        return cleaned, domain, id_to_class

    @staticmethod
    def project_and_propagate_3d_materials(
        mesh: trimesh.Trimesh,
        class_map: np.ndarray,
        rgba: np.ndarray,
        domain: str,
        id_to_class: Dict[int, str],
    ) -> Tuple[np.ndarray, np.ndarray]:
        """Assign semantic material IDs and base colors to every 3D face on the mesh.

        Combines:
        1. Front-facing 2D reference projection for directly observed faces.
        2. 3D spatial/normal geometry cues (e.g. cylindrical wheel arches, cabin roofs,
           organic limbs/muzzles) + graph propagation across `mesh.face_adjacency`
           weighted by dihedral angles so unobserved back/side faces receive clean,
           symmetry-consistent semantic labels.
        """
        class_to_id = {v: k for k, v in id_to_class.items()}
        num_faces = len(mesh.faces)
        if num_faces == 0:
            return np.zeros(0, dtype=np.int32), np.zeros((0, 3), dtype=np.uint8)

        fg_mask = rgba[:, :, 3] > 25
        if np.mean(fg_mask) > 0.96:
            fg_mask = np.ones(rgba.shape[:2], dtype=bool)

        ys, xs = np.nonzero(fg_mask)
        if len(xs) == 0:
            ys, xs = np.nonzero(np.ones(rgba.shape[:2], dtype=bool))
        x_min, x_max = float(xs.min()), float(xs.max())
        y_min, y_max = float(ys.min()), float(ys.max())
        span_x = max(1.0, x_max - x_min)
        span_y = max(1.0, y_max - y_min)

        verts = np.asarray(mesh.vertices, dtype=np.float64)
        faces = np.asarray(mesh.faces, dtype=np.int64)
        face_centers = verts[faces].mean(axis=1)
        face_normals = np.asarray(mesh.face_normals, dtype=np.float64)

        bmin = verts.min(axis=0)
        bmax = verts.max(axis=0)
        extents = np.maximum(bmax - bmin, 1e-6)
        norm_pos = (face_centers - bmin[None, :]) / extents[None, :]  # (F, 3) in [0, 1]

        # Determine dominant viewing axis (usually +Z or -Z or +X in Hunyuan canonical space)
        # In Hunyuan3D / Three.js, Y is up, X is left-right, Z is front-back
        nx = norm_pos[:, 0]
        ny = norm_pos[:, 1]
        nz = norm_pos[:, 2]

        # Map (nx, 1 - ny) into foreground bounding box of reference image
        px = np.clip(np.round(x_min + nx * span_x).astype(np.int32), 0, rgba.shape[1] - 1)
        py = np.clip(np.round(y_min + (1.0 - ny) * span_y).astype(np.int32), 0, rgba.shape[0] - 1)

        projected_labels = class_map[py, px]
        projected_colors = rgba[py, px, :3].copy()

        # Compute representative color per semantic class from the foreground image
        class_rep_colors: Dict[int, np.ndarray] = {}
        for cid, cname in id_to_class.items():
            mask_c = fg_mask & (class_map == cid)
            if np.any(mask_c):
                med_rgb = np.median(rgba[mask_c, :3], axis=0).astype(np.uint8)
                class_rep_colors[cid] = med_rgb
            else:
                spec = get_semantic_material_spec(cname)
                class_rep_colors[cid] = np.array(
                    [int(c * 255) for c in spec.fallback_rgb], dtype=np.uint8
                )

        # Front-observed confidence: faces facing camera (+Z or symmetric Z) and landing inside fg_mask
        in_fg = fg_mask[py, px]
        front_facing = np.abs(face_normals[:, 2]) > 0.15

        face_labels = projected_labels.copy()
        face_colors = projected_colors.copy()

        # Refine 3D semantic assignment using 3D spatial/normal structure so 3D regions
        # (including back/side unobserved faces) are geometrically clean
        if domain == "vehicle":
            painted_id = class_to_id["painted_metal"]
            glass_id = class_to_id["glass"]
            rubber_id = class_to_id["rubber"]
            metal_id = class_to_id["metal"]

            # Start with symmetric projection for front/back consistency
            face_labels[:] = painted_id
            face_colors[:] = class_rep_colors[painted_id]

            # Lower wheel / tire zones in 3D: low Y and near front/rear axles or projected as rubber
            is_wheel_zone = (ny < 0.34) & (
                (projected_labels == rubber_id)
                | ((nx < 0.32) | (nx > 0.68)) & (ny < 0.28)
            )
            face_labels[is_wheel_zone] = rubber_id
            face_colors[is_wheel_zone] = class_rep_colors[rubber_id]

            # Wheel hubs / metallic trim / grille / exhaust
            is_hub_or_trim = (
                ((ny < 0.32) & (np.abs(face_normals[:, 0]) > 0.68) & is_wheel_zone)
                | ((projected_labels == metal_id) & in_fg)
                | ((ny >= 0.22) & (ny <= 0.42) & (np.abs(face_normals[:, 2]) > 0.78))
            )
            face_labels[is_hub_or_trim] = metal_id
            face_colors[is_hub_or_trim] = class_rep_colors[metal_id]

            # Cabin windows / windshield / rear window in 3D
            is_cabin_glass = (
                (ny >= 0.46)
                & (ny <= 0.84)
                & (nx >= 0.16)
                & (nx <= 0.84)
                & (nz >= 0.18)
                & (nz <= 0.82)
                & (face_normals[:, 1] < 0.82)  # Exclude flat roof top which stays painted_metal
            ) | ((projected_labels == glass_id) & in_fg & (ny >= 0.42) & (face_normals[:, 1] < 0.85))
            face_labels[is_cabin_glass] = glass_id
            face_colors[is_cabin_glass] = class_rep_colors[glass_id]

        elif domain == "organic":
            fur_id = class_to_id["fur"]
            skin_id = class_to_id["skin"]

            face_labels[:] = fur_id
            face_colors[:] = class_rep_colors[fur_id]

            # Nose tip / muzzle / paw pads / inner ears
            is_extremity_skin = (
                ((projected_labels == skin_id) & in_fg & front_facing)
                | (ny < 0.08)  # Bottom paw pads
                | ((nz > 0.88) & (ny >= 0.45) & (ny <= 0.78))  # Snout / nose tip
            )
            face_labels[is_extremity_skin] = skin_id
            face_colors[is_extremity_skin] = class_rep_colors[skin_id]

        else:
            # General domain: propagate observed front-facing labels to unobserved faces
            observed = in_fg & front_facing
            if not np.any(observed):
                observed = in_fg
            unobserved_idx = np.where(~observed)[0]
            observed_idx = np.where(observed)[0]
            if len(unobserved_idx) > 0 and len(observed_idx) > 0:
                # Mirror Z for back-side lookup so back matches front structural height/width
                obs_pts = norm_pos[observed_idx].copy()
                unobs_pts = norm_pos[unobserved_idx].copy()
                unobs_pts[:, 2] = 1.0 - unobs_pts[:, 2]
                # Nearest neighbor in normalized (X, Y, mirrored-Z)
                from scipy.spatial import cKDTree

                tree = cKDTree(obs_pts)
                _, nn_idx = tree.query(unobs_pts, k=1)
                matched = observed_idx[nn_idx]
                face_labels[unobserved_idx] = face_labels[matched]
                face_colors[unobserved_idx] = face_colors[matched]

        # Finally run 3D face-adjacency majority smoothing across smooth dihedral edges
        face_labels = MaterialSeg3DProvider.regularize_face_materials(mesh, face_labels, iterations=2)
        for cid, rep_col in class_rep_colors.items():
            mask = face_labels == cid
            if np.any(mask):
                # Blend projected color with class representative color for clean consistency
                face_colors[mask] = np.clip(
                    0.55 * face_colors[mask].astype(np.float32) + 0.45 * rep_col[None, :].astype(np.float32),
                    0,
                    255,
                ).astype(np.uint8)

        return face_labels, face_colors

    @staticmethod
    def regularize_face_materials(
        mesh: trimesh.Trimesh,
        face_labels: np.ndarray,
        iterations: int = 2,
        crease_angle_deg: float = 32.0,
    ) -> np.ndarray:
        """Smooth isolated single-face label noise across smooth 3D mesh adjacency edges
        while preserving sharp geometric boundaries (dihedral angle > `crease_angle_deg`).
        """
        labels = face_labels.copy()
        if not hasattr(mesh, "face_adjacency") or len(mesh.face_adjacency) == 0:
            return labels

        adj = np.asarray(mesh.face_adjacency, dtype=np.int64)
        angles = np.asarray(mesh.face_adjacency_angles, dtype=np.float64)
        smooth_edges = adj[angles <= np.deg2rad(crease_angle_deg)]
        if len(smooth_edges) == 0:
            return labels

        num_faces = len(labels)
        # Interleaving keeps the exact old neighbor insertion order, including
        # Counter.most_common's first-neighbor tie break. Avoid a Python list
        # and Counter per face on dense meshes; voting storage is O(F + E).
        src = smooth_edges.reshape(-1)
        dst = smooth_edges[:, ::-1].reshape(-1)
        positions = np.arange(len(src))
        degree = np.bincount(src, minlength=num_faces)
        for _ in range(iterations):
            has_current = np.zeros(num_faces, dtype=bool)
            np.logical_or.at(has_current, src, labels[src] == labels[dst])
            best_count = np.zeros(num_faces, dtype=np.int64)
            best_first = np.full(num_faces, len(src), dtype=np.int64)
            winners = labels.copy()
            for cid in np.unique(labels):
                selected = labels[dst] == cid
                counts = np.bincount(src[selected], minlength=num_faces)
                first = np.full(num_faces, len(src), dtype=np.int64)
                np.minimum.at(first, src[selected], positions[selected])
                better = (counts > best_count) | ((counts == best_count) & (first < best_first))
                winners[better] = cid
                best_count[better] = counts[better]
                best_first[better] = first[better]
            replace = (degree >= 2) & ~has_current
            labels[replace] = winners[replace]
        return labels

    @staticmethod
    def build_editable_material_scene(
        mesh: trimesh.Trimesh,
        face_labels: np.ndarray,
        face_colors: np.ndarray,
        id_to_class: Dict[int, str],
    ) -> Tuple[trimesh.Scene, List[MaterialSlotSummary]]:
        """Split a mesh into named semantic submeshes inside a `trimesh.Scene`.

        Each semantic region gets:
        - Geometry node name: `<SlotName>` (e.g., `Mat_Painted_Metal`)
        - `PBRMaterial(name=<SlotName>, baseColorFactor=..., metallicFactor=..., roughnessFactor=...)`
        - Preserved UV coordinates (`uv`) and PBR texture maps (`baseColorTexture`,
          `metallicRoughnessTexture`, `normalTexture`) if the input mesh already had
          UV textures from Hunyuan Stage 2 or SUPRA-Tex!
        """
        total_faces = max(1, len(mesh.faces))
        unique_ids = [int(cid) for cid in np.unique(face_labels)]

        # Extract existing UV and texture maps if present on the source mesh
        has_uv = (
            hasattr(mesh.visual, "uv")
            and mesh.visual.uv is not None
            and len(mesh.visual.uv) == len(mesh.vertices)
        )
        source_uv = np.asarray(mesh.visual.uv, dtype=np.float64) if has_uv else None
        source_mat = getattr(mesh.visual, "material", None)

        base_tex = getattr(source_mat, "baseColorTexture", None) if source_mat is not None else None
        mr_tex = getattr(source_mat, "metallicRoughnessTexture", None) if source_mat is not None else None
        norm_tex = getattr(source_mat, "normalTexture", None) if source_mat is not None else None

        scene = trimesh.Scene()
        slots: List[MaterialSlotSummary] = []

        verts = np.asarray(mesh.vertices, dtype=np.float64)
        faces = np.asarray(mesh.faces, dtype=np.int64)

        for cid in unique_ids:
            cname = id_to_class.get(cid, "unknown")
            spec: SemanticMaterialSpec = get_semantic_material_spec(cname)
            face_mask = face_labels == cid
            sub_faces = faces[face_mask]
            if len(sub_faces) == 0:
                continue

            # Compact vertices used by this semantic material region
            used_v, inv_idx = np.unique(sub_faces.reshape(-1), return_inverse=True)
            sub_verts = verts[used_v]
            remapped_faces = inv_idx.reshape((-1, 3))

            # Representative RGB for this material slot
            slot_rgb = np.median(face_colors[face_mask], axis=0).astype(np.uint8)
            r_u8, g_u8, b_u8 = int(slot_rgb[0]), int(slot_rgb[1]), int(slot_rgb[2])
            a_u8 = int(round(spec.opacity * 255.0))

            pbr_kwargs = {
                "name": spec.slot_name,
                "metallicFactor": float(spec.metallic),
                "roughnessFactor": float(spec.roughness),
                "baseColorFactor": [r_u8, g_u8, b_u8, a_u8],
            }
            if spec.opacity < 0.99:
                pbr_kwargs["alphaMode"] = "BLEND"

            if has_uv and source_uv is not None and base_tex is not None:
                # When combining with UV texturing / SUPRA-Tex, preserve the bitmap textures
                # while setting physical metallic/roughness factors per semantic slot
                pbr_kwargs["baseColorTexture"] = base_tex
                # glTF multiplies this factor by the texture. Applying the
                # regional median a second time darkened already-colored maps.
                pbr_kwargs["baseColorFactor"] = [255, 255, 255, a_u8]
                if mr_tex is not None:
                    pbr_kwargs["metallicRoughnessTexture"] = mr_tex
                if norm_tex is not None:
                    pbr_kwargs["normalTexture"] = norm_tex
                pbr_mat = trimesh.visual.material.PBRMaterial(**pbr_kwargs)
                sub_uv = source_uv[used_v]
                visual = trimesh.visual.TextureVisuals(uv=sub_uv, material=pbr_mat)
            else:
                pbr_mat = trimesh.visual.material.PBRMaterial(**pbr_kwargs)
                # Provide neutral planar UVs so glTF/Three.js exporters always attach the PBRMaterial
                bmin = sub_verts.min(axis=0)
                bmax = sub_verts.max(axis=0)
                span = np.maximum(bmax - bmin, 1e-6)
                synth_uv = np.column_stack(
                    [
                        (sub_verts[:, 0] - bmin[0]) / span[0],
                        (sub_verts[:, 1] - bmin[1]) / span[1],
                    ]
                )
                visual = trimesh.visual.TextureVisuals(uv=synth_uv, material=pbr_mat)

            sub_mesh = trimesh.Trimesh(
                vertices=sub_verts,
                faces=remapped_faces,
                visual=visual,
                process=False,
            )
            sub_mesh.metadata["semantic_class"] = spec.class_name
            sub_mesh.metadata["material_slot"] = spec.slot_name
            sub_mesh.metadata["roughness"] = float(spec.roughness)
            sub_mesh.metadata["metallic"] = float(spec.metallic)

            scene.add_geometry(
                sub_mesh,
                node_name=spec.slot_name,
                geom_name=spec.slot_name,
            )

            slots.append(
                MaterialSlotSummary(
                    slot_name=spec.slot_name,
                    semantic_class=spec.class_name,
                    face_count=int(len(remapped_faces)),
                    vertex_count=int(len(sub_verts)),
                    roughness=float(spec.roughness),
                    metallic=float(spec.metallic),
                    opacity=float(spec.opacity),
                    base_color_rgb=[r_u8, g_u8, b_u8],
                )
            )

        slots.sort(key=lambda s: s.face_count, reverse=True)
        return scene, slots

    def process(
        self,
        mesh_or_scene: trimesh.Trimesh | trimesh.Scene,
        reference_image_path: str,
        work_dir: str,
        log: Optional[Callable[[str], None]] = None,
        check_cancel: Optional[Callable[[], None]] = None,
    ) -> MaterialProcessResult:
        """Execute semantic material segmentation and split the mesh into editable material slots."""
        def _log(msg: str) -> None:
            if log is not None:
                log(msg)

        cap = self.get_capability()
        if check_cancel:
            check_cancel()

        if isinstance(mesh_or_scene, trimesh.Scene):
            if len(mesh_or_scene.geometry) == 0:
                return MaterialProcessResult(
                    provider_id=self.provider_id,
                    succeeded=False,
                    state=MaterialProviderState.FAILED,
                    execution_mode=cap.execution_mode,
                    mesh_or_scene=mesh_or_scene,
                    message="Empty scene passed to MaterialSeg3DProvider.",
                )
            base_mesh = trimesh.util.concatenate(list(mesh_or_scene.geometry.values()))
        else:
            base_mesh = mesh_or_scene.copy()

        if not os.path.isfile(reference_image_path):
            return MaterialProcessResult(
                provider_id=self.provider_id,
                succeeded=False,
                state=MaterialProviderState.FAILED,
                execution_mode=cap.execution_mode,
                mesh_or_scene=mesh_or_scene,
                message=f"Reference image not found: {reference_image_path}",
            )

        _log(f"Running Semantic Materials ({cap.execution_mode})...")
        ref_pil = Image.open(reference_image_path).convert("RGBA")
        rgba = np.asarray(ref_pil, dtype=np.uint8)

        learned_report = None
        if cap.learned_backend_ready:
            from pathlib import Path
            runtime = inspect_runtime(Path(self.weights_dir))
            category = runtime['default_category']
            class_map, learned_report = predict(Path(self.weights_dir), reference_image_path, category,
                                               log=_log, check_cancel=check_cancel or (lambda: None))
            if class_map.shape != rgba.shape[:2]:
                raise ValueError('Learned material output is not aligned to the reference image')
            id_to_class = dict(enumerate(SEMANTIC_CLASS_ORDER))
            class_map[rgba[:, :, 3] <= 25] = SEMANTIC_CLASS_ORDER.index('unknown')
            # The learned path must not overwrite predictions with the old
            # vehicle/organic spatial templates. General propagation is shared.
            domain = f'learned:{category}'
        else:
            _log("[Local Semantic] Classifying reference image using deterministic rules; no trained backend.")
            class_map, domain, id_to_class = self.segment_reference_image(rgba, base_mesh)
        if check_cancel:
            check_cancel()

        _log(f"[Local Semantic] Projecting and propagating labels over {len(base_mesh.faces)} faces.")
        face_labels, face_colors = self.project_and_propagate_3d_materials(
            base_mesh,
            class_map,
            rgba,
            domain,
            id_to_class,
        )
        if check_cancel:
            check_cancel()

        from .topology_rebuilder import rebuild_face_topology_by_materials
        _log("[Local Semantic] Rebuilding 3D material topology (boundary fairing, Taubin smoothing, micro-relief).")
        base_mesh = rebuild_face_topology_by_materials(base_mesh, face_labels, id_to_class)
        if check_cancel:
            check_cancel()

        _log("[Local Semantic] Building editable material regions.")
        scene, slots = self.build_editable_material_scene(
            base_mesh,
            face_labels,
            face_colors,
            id_to_class,
        )

        slot_summary_str = ", ".join(
            f"{s.slot_name} ({s.face_count} faces, R={s.roughness:.2f}, M={s.metallic:.2f})"
            for s in slots
        )
        _log(f"Semantic Materials assigned {len(slots)} editable slot(s) [{domain}]: {slot_summary_str}")

        return MaterialProcessResult(
            provider_id=self.provider_id,
            succeeded=True,
            state=cap.state,
            execution_mode=cap.execution_mode,
            mesh_or_scene=scene,
            message=f"Assigned {len(slots)} editable semantic material slots.",
            slots=slots,
            diagnostics={
                "domain": domain,
                "slot_count": len(slots),
                "slot_names": [s.slot_name for s in slots],
                "learned_inference": learned_report,
                "topology_rebuilt": True,
            },
        )
