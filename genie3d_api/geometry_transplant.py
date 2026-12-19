import numpy as np
import trimesh
from scipy.fft import dctn, idctn
from scipy.ndimage import gaussian_filter
from typing import Tuple, Literal

# ==============================================================================
# 1. ROBUST INTEGRATION ENGINE (NORMALIZED)
# ==============================================================================

class SurfaceIntegrator:
    """
    Computes zero-centered, normalized metric heightfields from normal maps.
    All outputs are strictly normalized to [-1.0, 1.0] to prevent mesh explosions.
    """
    def __init__(self, normal_map: np.ndarray, max_pq: float = 4.0, eps: float = 1e-4):
        assert normal_map.ndim == 3 and normal_map.shape[2] == 3, "Normals must be (H, W, 3)"
        
        # Ensure normals are unit length
        norm = np.linalg.norm(normal_map, axis=2, keepdims=True)
        norm[norm == 0] = 1.0
        n = normal_map / norm

        nx = n[:, :, 0]
        ny = n[:, :, 1]
        nz = np.clip(n[:, :, 2], eps, 1.0)

        # Gradients: p = dZ/dx, q = dZ/dy
        self.p = np.clip(-nx / nz, -max_pq, max_pq)
        self.q = np.clip(-ny / nz, -max_pq, max_pq)
        self.h, self.w = self.p.shape

    def _normalize_heightfield(self, Z: np.ndarray) -> np.ndarray:
        """Centers heightfield and scales it strictly to [-1.0, 1.0]."""
        Z_clean = np.nan_to_num(Z, nan=0.0, posinf=0.0, neginf=0.0)
        # Detrend linear tilt
        Z_centered = Z_clean - np.median(Z_clean)
        # Peak-to-peak robust normalization
        p2p = np.percentile(Z_centered, 99.5) - np.percentile(Z_centered, 0.5)
        if p2p > 1e-6:
            Z_norm = (Z_centered / (p2p * 0.5))
        else:
            Z_norm = np.zeros_like(Z_centered)
        return np.clip(Z_norm, -1.0, 1.0)

    def solve_frankot_chellappa(self) -> np.ndarray:
        return self.solve_wei_klette(lam=0.0, mu=0.0)

    def solve_wei_klette(self, lam: float = 0.5, mu: float = 0.5) -> np.ndarray:
        u = np.fft.fftfreq(self.h)[:, None] * (2.0 * np.pi)
        v = np.fft.fftfreq(self.w)[None, :] * (2.0 * np.pi)

        P = np.fft.fft2(self.p)
        Q = np.fft.fft2(self.q)

        u2_v2 = u**2 + v**2
        denom = (1.0 + lam) * u2_v2 + mu * (u2_v2**2)
        denom[0, 0] = 1.0

        # FIX: P is dZ/dx (needs X-frequency v), Q is dZ/dy (needs Y-frequency u)
        Z_F = (-1j * v * P - 1j * u * Q) / denom
        Z_F[0, 0] = 0.0

        Z = np.real(np.fft.ifft2(Z_F))
        return self._normalize_heightfield(Z)

    def solve_poisson_dct(self) -> np.ndarray:
        dp_dx = np.zeros_like(self.p)
        dq_dy = np.zeros_like(self.q)

        dp_dx[:, 1:-1] = (self.p[:, 2:] - self.p[:, :-2]) * 0.5
        dp_dx[:, 0] = self.p[:, 1] - self.p[:, 0]
        dp_dx[:, -1] = self.p[:, -1] - self.p[:, -2]

        dq_dy[1:-1, :] = (self.q[2:, :] - self.q[:-2, :]) * 0.5
        dq_dy[0, :] = self.q[1, :] - self.q[0, :]
        dq_dy[-1, :] = self.q[-1, :] - self.q[-2, :]

        divergence = dp_dx + dq_dy

        y = np.arange(self.h)[:, None]
        x = np.arange(self.w)[None, :]
        denom = 2.0 * (np.cos(np.pi * y / self.h) - 1.0) + 2.0 * (np.cos(np.pi * x / self.w) - 1.0)
        denom[0, 0] = 1.0

        div_dct = dctn(divergence, type=2, norm='ortho')
        Z_dct = div_dct / denom
        Z_dct[0, 0] = 0.0

        Z = idctn(Z_dct, type=2, norm='ortho')
        return self._normalize_heightfield(Z)


# ==============================================================================
# 2. BULLETPROOF MESH DISPLACEMENT (NO MESH SHREDDING)
# ==============================================================================

class MeshTransplantEngine:
    def __init__(self, base_mesh: trimesh.Trimesh):
        self.mesh = base_mesh.copy()

    def apply_transplant(
        self,
        heightfield: np.ndarray,
        crop_box_normalized: Tuple[float, float, float, float],
        max_displacement: float = 0.025,
        feather_radius: int = 35,
        subdivide_iterations: int = 0
    ) -> trimesh.Trimesh:
        """
        crop_box_normalized: (xmin, ymin, xmax, ymax) in [0, 1] of the original full image.
        max_displacement: Maximum physical offset. If < 0, it is auto-calculated.
        feather_radius: Boundary blend falloff in pixels.
        subdivide_iterations: Number of times to subdivide the mesh (can use high RAM).
        """
        h_map, w_map = heightfield.shape

        # Step 1: Subdivide cleanly across the entire mesh to maintain manifold topology
        for _ in range(subdivide_iterations):
            self.mesh = self.mesh.subdivide()

        verts = self.mesh.vertices.copy()
        normals = self.mesh.vertex_normals

        # Step 2: Auto-compute front orthographic projection from mesh bounding box
        # Hunyuan3D models are typically centered, front facing down +Z or -Z
        bounds_min = self.mesh.bounds[0]
        bounds_max = self.mesh.bounds[1]
        mesh_width = bounds_max[0] - bounds_min[0]
        mesh_height = bounds_max[1] - bounds_min[1]
        
        if max_displacement < 0.0:
            max_displacement = mesh_width * 0.035
            print(f"[MeshTransplantEngine] Auto-calculated max_displacement: {max_displacement:.4f}")

        # Normalized screen UV coordinates [0.0, 1.0] across front view
        # X: Left -> Right, Y: Top -> Bottom
        u_screen = (verts[:, 0] - bounds_min[0]) / mesh_width
        v_screen = (bounds_max[1] - verts[:, 1]) / mesh_height

        # Step 3: Strict Front-Facing & Depth Masking
        # Only select vertices facing forward (+Z in Three.js/OpenGL or camera axis)
        facing_front = normals[:, 2] > 0.2
        # Front half of the mesh volume only (ignores back of skull/backpack)
        z_midpoint = (bounds_min[2] + bounds_max[2]) * 0.5
        front_half = verts[:, 2] >= z_midpoint

        # Step 4: Map Screen UVs into Heightfield Pixel Coordinates using Image Bounding Box
        xmin, ymin, xmax, ymax = crop_box_normalized
        # The 3D mesh precisely bounds the object, so u_screen [0,1] maps to the object's footprint [xmin, xmax] in the image
        u_image = xmin + u_screen * (xmax - xmin)
        v_image = ymin + v_screen * (ymax - ymin)

        target_mask = facing_front & front_half

        if not np.any(target_mask):
            print("Warning: No front-facing vertices found.")
            return self.mesh

        px = np.clip((u_image[target_mask] * (w_map - 1)).astype(int), 0, w_map - 1)
        py = np.clip((v_image[target_mask] * (h_map - 1)).astype(int), 0, h_map - 1)

        # Step 5: High-Pass Filter the Heightfield (Extract Carved Details)
        # We only want micro-geometry (wrinkles, eyes), not the macro head shape!
        Z_low = gaussian_filter(heightfield, sigma=15)
        Z_detail = heightfield - Z_low
        # Re-normalize details to [-1, 1] so max_displacement works predictably
        p2p = np.percentile(Z_detail, 99.9) - np.percentile(Z_detail, 0.1)
        if p2p > 1e-6:
            Z_detail = Z_detail / (p2p * 0.5)
        Z_detail = np.clip(Z_detail, -1.0, 1.0)

        # Step 6: Create Smooth 2D Feather Mask
        feather = np.ones((h_map, w_map), dtype=np.float32)
        feather[:feather_radius, :] = 0.0
        feather[-feather_radius:, :] = 0.0
        feather[:, :feather_radius] = 0.0
        feather[:, -feather_radius:] = 0.0
        weights = gaussian_filter(feather, sigma=feather_radius * 0.4)

        sampled_h = Z_detail[py, px]
        sampled_w = weights[py, px]

        # Step 7: Displace Along Vertex Normals
        # Moving along normals carves the details into the surface correctly
        vertex_normals = normals[target_mask]
        total_offsets = (sampled_h * sampled_w * max_displacement)[:, None] * vertex_normals

        verts[target_mask] += total_offsets
        self.mesh.vertices = verts
        self.mesh.fix_normals()

        return self.mesh
