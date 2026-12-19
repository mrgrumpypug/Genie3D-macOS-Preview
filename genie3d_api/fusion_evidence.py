"""CPU evidence contracts and calibrated geometry. OpenCV cameras, z-depth.

Confidence is model output, support is agreement between distinct photographs.
Neither is a probability of geometric correctness.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import numpy as np
try:
    from numba import njit
except ImportError:
    def njit(**kwargs):
        return lambda fn: fn

ENGINE_REVISION = "fusion-evidence-v1"


def file_identity(path):
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGBA")
        return hashlib.sha256(str(im.size).encode() + im.tobytes()).hexdigest()


def cache_identity(source_ids, settings, revisions):
    return hashlib.sha256(json.dumps({"sources": sorted(source_ids), "settings": settings,
        "revisions": revisions, "engine": ENGINE_REVISION}, sort_keys=True).encode()).hexdigest()


@dataclass
class EvidenceBundle:
    depth: np.ndarray
    intrinsics: np.ndarray
    extrinsics: np.ndarray
    confidence: np.ndarray
    masks: np.ndarray
    source_ids: list[str]
    pixel_transforms: np.ndarray | None = None
    support: np.ndarray | None = None
    conflict: np.ndarray | None = None
    prior_assisted: list[bool] = field(default_factory=list)

    def validate(self):
        n, h, w = self.depth.shape
        if not n or min(h, w) < 2 or len(self.source_ids) != n:
            raise ValueError("Invalid evidence dimensions or source identities")
        if self.confidence.shape != self.depth.shape or self.masks.shape != self.depth.shape:
            raise ValueError("Depth, confidence and mask dimensions differ")
        if self.intrinsics.shape != (n, 3, 3) or self.extrinsics.shape not in ((n, 3, 4), (n, 4, 4)):
            raise ValueError("Invalid camera dimensions")
        if self.prior_assisted and len(self.prior_assisted) != n:
            raise ValueError("Prior-assistance flags must match the camera count")
        if self.pixel_transforms is not None and (self.pixel_transforms.shape != (n, 3, 3) or
            not np.isfinite(self.pixel_transforms).all() or np.any(np.abs(np.linalg.det(self.pixel_transforms)) < 1e-12)):
            raise ValueError("Invalid image-to-model pixel transforms")
        for k, e in zip(self.intrinsics, self.extrinsics):
            r = e[:3, :3]
            if not np.isfinite(k).all() or not np.isfinite(e).all() or min(k[0, 0], k[1, 1]) <= 0:
                raise ValueError("Invalid camera calibration")
            if not np.allclose(k[2], [0, 0, 1]) or abs(np.linalg.det(k)) < 1e-12:
                raise ValueError("Expected a nonsingular pinhole intrinsic matrix")
            if not np.allclose(r @ r.T, np.eye(3), atol=2e-3) or not np.isclose(np.linalg.det(r), 1, atol=2e-3):
                raise ValueError("Camera rotation must be proper orthonormal")
        return self

    def save(self, path):
        arrays = {name: getattr(self, name) for name in
                  ("depth", "intrinsics", "extrinsics", "confidence", "masks", "pixel_transforms", "support", "conflict")
                  if getattr(self, name) is not None}
        arrays["source_ids"] = np.asarray(self.source_ids)
        arrays["prior_assisted"] = np.asarray(self.prior_assisted or [False] * len(self.depth))
        np.savez_compressed(path, **arrays)

    @classmethod
    def load(cls, path):
        with np.load(path, allow_pickle=False) as data:
            fields = {k: data[k] for k in data.files if k in cls.__dataclass_fields__}
        fields["source_ids"] = list(fields["source_ids"])
        fields["prior_assisted"] = list(fields.get("prior_assisted", []))
        return cls(**fields).validate()


@dataclass
class ShapePrior:
    path: str
    source_id: str
    seed: int
    model_revision: str
    mask_id: str | None = None
    transform: list | None = None


@dataclass
class ReconstructionResult:
    reconstruction_id: str
    mesh_path: str
    pipeline: str = ENGINE_REVISION
    mode: str = "evidence-guided"
    experimental: bool = True
    quality: dict = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    texture_path: str | None = None
    printable_path: str | None = None


def backproject(depth, k, e):
    yy, xx = np.indices(depth.shape)
    rays = np.stack((xx, yy, np.ones_like(xx)), axis=-1) @ np.linalg.inv(k).T
    cam = rays*depth[..., None]
    return (cam - e[:3, 3]) @ e[:3, :3]


def project(points, k, e):
    cam = points @ e[:3, :3].T + e[:3, 3]
    z = cam[:, 2]
    safe = np.where(z > 1e-8, z, 1)
    uv = (cam@k.T)[:, :2]/safe[:, None]
    return uv, z


def normal_depth_step(delta_z, normals_world, rotation):
    """Solve z(p + t*n) = observed z; a facing normal has negative camera z."""
    nz = (normals_world @ rotation.T)[:, 2]
    return np.divide(delta_z, nz, out=np.zeros_like(delta_z), where=np.abs(nz) >= 0.25)


def compute_support(evidence, relative_tolerance=0.03):
    evidence.validate()
    n, h, w = evidence.depth.shape
    support = np.zeros((n, h, w), np.uint8)
    conflict = np.zeros_like(support)
    seen = set()
    for i in range(n):
        points = backproject(evidence.depth[i], evidence.intrinsics[i], evidence.extrinsics[i]).reshape(-1, 3)
        valid_source = (evidence.masks[i] & np.isfinite(evidence.depth[i]) & (evidence.depth[i] > 0)).ravel()
        seen.clear()
        seen.add(evidence.source_ids[i])
        for j in range(n):
            if evidence.source_ids[j] in seen:
                continue
            seen.add(evidence.source_ids[j])
            if evidence.prior_assisted and (evidence.prior_assisted[i] or evidence.prior_assisted[j]):
                continue
            uv, z = project(points, evidence.intrinsics[j], evidence.extrinsics[j])
            uv = np.rint(np.nan_to_num(uv, nan=-1, posinf=-1, neginf=-1)).astype(np.int64)
            valid = valid_source & (z > 0) & (uv[:, 0] >= 0) & (uv[:, 0] < w) & (uv[:, 1] >= 0) & (uv[:, 1] < h)
            idx = np.flatnonzero(valid)
            x, y = uv[idx].T
            d = evidence.depth[j, y, x]
            ok = evidence.masks[j, y, x] & np.isfinite(d) & (d > 0)
            tolerance = relative_tolerance * np.maximum(d, 1e-6)
            # Points behind the other surface are occluded, not contradictory.
            agrees = ok & (np.abs(z[idx]-d) <= tolerance)
            conflicts = ok & (z[idx] < d-tolerance)
            support[i].ravel()[idx[agrees]] += 1
            conflict[i].ravel()[idx[conflicts]] += 1
    evidence.support, evidence.conflict = support, conflict
    return evidence


def refinement_accepted(before, after, noise=1e-4):
    """Every previously supported view must pass; aggregate improvements cannot hide regressions."""
    old = {v["source_id"]: v for v in before["views"] if v.get("supported", True)}
    new = {v["source_id"]: v for v in after["views"]}
    if not old or any(key not in new for key in old):
        return False
    for key, a in old.items():
        b = new[key]
        if b["silhouette_iou"] < a["silhouette_iou"] - 0.01:
            return False
        if b["depth_residual"] > a["depth_residual"] * 1.02 + 1e-8:
            return False
    return (after["coverage"] > before["coverage"] + noise or
            after["objective"] < before["objective"] - noise)


@njit(cache=True)
def _raster_depth(uv, z, faces, h, w):
    depth = np.zeros((h, w), np.float32)
    for face in faces:
        ia, ib, ic = face
        if min(z[ia], z[ib], z[ic]) <= 1e-6:
            continue
        a, b, c = uv[ia], uv[ib], uv[ic]
        if not (np.isfinite(a).all() and np.isfinite(b).all() and np.isfinite(c).all()):
            continue
        x0 = max(0, int(np.floor(min(a[0], b[0], c[0]))))
        x1 = min(w-1, int(np.ceil(max(a[0], b[0], c[0]))))
        y0 = max(0, int(np.floor(min(a[1], b[1], c[1]))))
        y1 = min(h-1, int(np.ceil(max(a[1], b[1], c[1]))))
        den = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(den) < 1e-10:
            continue
        for y in range(y0, y1+1):
            for x in range(x0, x1+1):
                wa = ((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/den
                wb = ((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/den
                wc = 1-wa-wb
                if min(wa, wb, wc) < -1e-6:
                    continue
                inv = wa/z[ia]+wb/z[ib]+wc/z[ic]
                if inv > 0:
                    d = 1/inv
                    if depth[y, x] == 0 or d < depth[y, x]:
                        depth[y, x] = d
    return depth


def render_depth(mesh, k, e, shape):
    """Deterministic CPU triangle z-buffer, perspective-correct depth; no model or GL context."""
    h, w = shape
    uv, z = project(np.asarray(mesh.vertices), k, e)
    return _raster_depth(uv, z, np.asarray(mesh.faces), h, w)


def render_depth_reference(mesh, k, e, shape):
    """NumPy reference implementation for rasterizer parity tests."""
    h, w = shape
    depth = np.full((h, w), np.inf, np.float32)
    uv, z = project(np.asarray(mesh.vertices), k, e)
    for face in np.asarray(mesh.faces):
        zz, p = z[face], uv[face]
        if np.any(zz <= 1e-6) or not np.isfinite(p).all():
            continue
        lo = np.maximum(np.floor(p.min(axis=0)).astype(int), 0)
        hi = np.minimum(np.ceil(p.max(axis=0)).astype(int), [w-1, h-1])
        if np.any(lo > hi):
            continue
        a, b, c = p
        den = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(den) < 1e-10:
            continue
        yy, xx = np.mgrid[lo[1]:hi[1]+1, lo[0]:hi[0]+1]
        wa = ((b[1]-c[1])*(xx-c[0])+(c[0]-b[0])*(yy-c[1]))/den
        wb = ((c[1]-a[1])*(xx-c[0])+(a[0]-c[0])*(yy-c[1]))/den
        wc = 1-wa-wb
        inside = (wa >= -1e-6) & (wb >= -1e-6) & (wc >= -1e-6)
        inv = wa/zz[0]+wb/zz[1]+wc/zz[2]
        d = np.divide(1, inv, out=np.full_like(inv, np.inf), where=inside & (inv > 0))
        target = depth[lo[1]:hi[1]+1, lo[0]:hi[0]+1]
        np.minimum(target, d, out=target)
    return np.where(np.isfinite(depth), depth, 0)


def evaluate_mesh(mesh, evidence, resolution=96):
    from PIL import Image
    views = []
    seen = set()
    for i, sid in enumerate(evidence.source_ids):
        if sid in seen:
            continue
        seen.add(sid)
        h, w = evidence.depth[i].shape
        k = evidence.intrinsics[i].copy()
        k[0] *= resolution/w
        k[1] *= resolution/h
        rendered = render_depth(mesh, k, evidence.extrinsics[i], (resolution, resolution))
        mask = np.asarray(Image.fromarray(evidence.masks[i]).resize((resolution, resolution), Image.Resampling.NEAREST))
        observed = np.asarray(Image.fromarray(evidence.depth[i]).resize((resolution, resolution), Image.Resampling.NEAREST))
        hit = rendered > 0
        both = hit & mask & np.isfinite(observed) & (observed > 0)
        iou = np.count_nonzero(hit & mask)/max(1, np.count_nonzero(hit | mask))
        residual = float(np.median(np.abs(rendered[both]-observed[both])/observed[both])) if both.any() else 1.0
        supported = bool(evidence.support is not None and np.any(evidence.support[i] > 0))
        views.append(dict(source_id=sid, silhouette_iou=float(iou), depth_residual=residual, supported=supported))
    labels = surface_labels(mesh, evidence)
    areas = np.asarray(mesh.area_faces)
    total_area = max(float(areas.sum()), 1e-20)
    fractions = {name: float(np.sum(areas*np.mean(labels[mesh.faces] == value, axis=1))/total_area)
                 for name, value in (("inferred", 0), ("observed", 1), ("conflicting", 2))}
    return {"views": views, "coverage": fractions["observed"], "coverage_by_region": fractions,
            "coverage_kind": "triangle-area-weighted vertex support; not a correctness probability",
            "objective": float(np.mean([1-v["silhouette_iou"]+v["depth_residual"] for v in views]))}


def surface_labels(mesh, evidence):
    vertices = np.asarray(mesh.vertices)
    normals = np.asarray(mesh.vertex_normals)
    count = np.zeros(len(vertices), np.uint8)
    conflict = np.zeros(len(vertices), bool)
    h, w = evidence.depth.shape[1:]
    seen = set()
    for i, sid in enumerate(evidence.source_ids):
        if sid in seen or (evidence.prior_assisted and evidence.prior_assisted[i]):
            continue
        seen.add(sid)
        uv, z = project(vertices, evidence.intrinsics[i], evidence.extrinsics[i])
        xy = np.rint(uv).astype(int)
        facing = (normals@evidence.extrinsics[i, :3, :3].T)[:, 2] < -.25
        valid = facing & (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
        ids = np.flatnonzero(valid)
        x, y = xy[ids].T
        d = evidence.depth[i, y, x]
        observed = evidence.masks[i, y, x] & np.isfinite(d) & (d > 0)
        tol = np.maximum(d*.03, 1e-6)
        count[ids[observed & (np.abs(z[ids]-d) <= tol)]] += 1
        conflict[ids[observed & (z[ids] < d-tol)]] = True
    return np.where(conflict, 2, np.where(count >= 2, 1, 0)).astype(np.uint8)
