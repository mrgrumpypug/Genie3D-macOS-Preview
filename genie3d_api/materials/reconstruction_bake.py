"""Bounded, visibility-tested material baking onto an unchanged surface."""
from __future__ import annotations

from dataclasses import dataclass
import numpy as np

from .observations import MaterialCamera, _raster, render_buffers


@dataclass
class SurfaceObservation:
    camera: MaterialCamera
    albedo: np.ndarray
    orm: np.ndarray
    alpha: np.ndarray
    observed: bool = True
    source_depth: np.ndarray | None = None

    def validate(self):
        self.camera.validate()
        shape = (self.camera.height, self.camera.width)
        if (self.albedo.shape != (*shape, 3) or self.orm.shape != (*shape, 3)
                or self.alpha.shape != shape or not np.isfinite(self.albedo).all()
                or not np.isfinite(self.orm).all() or not np.isfinite(self.alpha).all()
                or (self.source_depth is not None and self.source_depth.shape != shape)):
            raise ValueError('Material observation and camera dimensions disagree')


def sample_texture(texture, uv):
    """Bilinear atlas sampling; used for generated proposals, never as observation proof."""
    h, w = texture.shape[:2]
    x = np.clip(uv[:, 0]*(w-1), 0, w-1)
    y = np.clip((1-uv[:, 1])*(h-1), 0, h-1)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    x1, y1 = np.minimum(x0+1, w-1), np.minimum(y0+1, h-1)
    wx, wy = (x-x0)[:, None], (y-y0)[:, None]
    return ((texture[y0, x0]*(1-wx)+texture[y0, x1]*wx)*(1-wy)
            +(texture[y1, x0]*(1-wx)+texture[y1, x1]*wx)*wy)


def render_proposal(mesh, camera):
    """Unlit proposal image with exact camera and original alpha, for estimation."""
    _, ids, bary = render_buffers(mesh, camera)
    valid = ids >= 0
    uv = getattr(mesh.visual, 'uv', None)
    material = getattr(mesh.visual, 'material', None)
    texture = getattr(material, 'baseColorTexture', None)
    if texture is None:
        texture = getattr(material, 'image', None)
    if uv is None or texture is None:
        raise ValueError('Generated proposal has no usable appearance')
    samples = (np.asarray(uv)[mesh.faces[ids[valid]]] * bary[valid, :, None]).sum(axis=1)
    image = np.zeros((camera.height, camera.width, 4), np.uint8)
    image[valid, :3] = np.clip(sample_texture(np.asarray(texture.convert('RGB')), samples), 0, 255).astype(np.uint8)
    image[valid, 3] = 255
    return image


def bake(mesh, uv, observations, resolution, *, chunk_size=32768,
         check_cancel=lambda: None, log=lambda _m: None, generated_fallback=None):
    import cv2
    if resolution < 16 or chunk_size < 1 or not observations:
        raise ValueError('Invalid material bake configuration')
    vertices, faces = np.asarray(mesh.vertices), np.asarray(mesh.faces)
    if np.shape(uv) != (len(vertices), 2) or not np.isfinite(uv).all():
        raise ValueError('Invalid material UVs')
    projected_uv = np.column_stack([uv[:, 0]*(resolution-1), (1-uv[:, 1])*(resolution-1)])
    _, ids, bary = _raster(projected_uv, np.ones(len(vertices)), faces, resolution, resolution)
    occupied = ids >= 0
    # Texture-space region detail is independent of triangle boundaries.
    output = np.full((resolution, resolution, 3), 160, np.uint8)
    orm_out = np.full_like(output, [255, 180, 0])
    coverage = np.zeros((resolution, resolution), np.uint8)  # 0 empty, 1 inferred, 2 observed
    prepared = []
    view_reports = []
    for observation in observations:
        check_cancel()
        observation.validate()
        depth, _, _ = render_buffers(mesh, observation.camera)
        trusted = cv2.erode((observation.alpha >= 254).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
        # Reject bilinear footprints crossing a foreground or geometric depth edge.
        max_depth = cv2.dilate(depth, np.ones((3, 3), np.uint8))
        min_depth = cv2.erode(np.where(depth > 0, depth, np.finfo(np.float32).max), np.ones((3, 3), np.uint8))
        trusted &= (depth > 0) & ((max_depth-min_depth) < np.maximum(depth*.03, 1e-6))
        before_depth = int(trusted.sum())
        depth_fit = None
        if observation.source_depth is not None:
            source = observation.source_depth
            valid = trusted & np.isfinite(source) & (source > 0)
            if valid.sum() > 32:
                # Robust scale/offset depth fit is a rejection cue, never geometry correction.
                values = np.flatnonzero(valid)[::max(1, int(valid.sum()/10000))]
                a = np.column_stack([source.ravel()[values], np.ones(len(values))])
                fit = np.linalg.lstsq(a, depth.ravel()[values], rcond=None)[0]
                depth_fit = fit.tolist()
                if fit[0] > 0:
                    residual = np.abs(source*fit[0]+fit[1]-depth)
                    trusted &= valid & (residual < depth*.03)
        prepared.append((observation, depth, trusted))
        view_reports.append({'source_id': observation.camera.source_id, 'observed': observation.observed,
            'silhouette_iou': float(np.count_nonzero((depth > 0) & (observation.alpha >= 254)) /
                max(1, np.count_nonzero((depth > 0) | (observation.alpha >= 254)))),
            'pixels_before_depth_check': before_depth, 'trusted_pixels': int(trusted.sum()),
            'source_depth_fit': depth_fit, 'contributing_texels': 0})
    indices = np.flatnonzero(occupied)
    normal = np.asarray(mesh.face_normals)
    for offset in range(0, len(indices), chunk_size):
        check_cancel()
        subset = indices[offset:offset+chunk_size]
        fi, bc = ids.ravel()[subset], bary.reshape(-1, 3)[subset]
        points = (vertices[faces[fi]]*bc[:, :, None]).sum(axis=1)
        observed_sum = np.zeros((len(subset), 6), np.float32)
        inferred_sum = np.zeros_like(observed_sum)
        observed_weight, inferred_weight = np.zeros(len(subset)), np.zeros(len(subset))
        for view_index, (observation, depth, trusted) in enumerate(prepared):
            camera = observation.camera
            pixel, z = camera.project(points)
            x, y = np.rint(pixel).astype(np.int64).T
            inside = (z > 0) & (x >= 0) & (y >= 0) & (x < camera.width) & (y < camera.height)
            chosen = np.flatnonzero(inside)
            direction = camera.center-points
            direction /= np.maximum(np.linalg.norm(direction, axis=1, keepdims=True), 1e-8)
            facing = np.einsum('ij,ij->i', normal[fi], direction)
            # Positive facing is mandatory. Back faces never become observations.
            tolerance = z[chosen]*.003 + np.max(mesh.extents)/max(camera.width, camera.height)
            good = (trusted[y[chosen], x[chosen]] & (facing[chosen] > .08)
                    & (np.abs(z[chosen]-depth[y[chosen], x[chosen]]) <= tolerance))
            chosen = chosen[good]
            if not len(chosen):
                continue
            view_reports[view_index]['contributing_texels'] += len(chosen)
            values = np.column_stack([observation.albedo[y[chosen], x[chosen]],
                                       observation.orm[y[chosen], x[chosen]]]).astype(np.float32)
            # Fuse albedo in linear space; data maps remain linear channels.
            values[:, :3] = (values[:, :3]/255.)**2.2
            weight = facing[chosen]**4
            sums, weights = (observed_sum, observed_weight) if observation.observed else (inferred_sum, inferred_weight)
            sums[chosen] += values*weight[:, None]
            weights[chosen] += weight
        observed = observed_weight > 0
        generated = (~observed) & (inferred_weight > 0)
        selected = observed | generated
        values = np.zeros_like(observed_sum)
        values[observed] = observed_sum[observed]/observed_weight[observed, None]
        values[generated] = inferred_sum[generated]/inferred_weight[generated, None]
        output.reshape(-1, 3)[subset[selected]] = np.clip(values[selected, :3]**(1/2.2)*255, 0, 255).astype(np.uint8)
        orm_out.reshape(-1, 3)[subset[selected]] = np.clip(values[selected, 3:], 0, 255).astype(np.uint8)
        coverage.ravel()[subset[observed]], coverage.ravel()[subset[generated]] = 2, 1
        if offset % (chunk_size*8) == 0:
            log(f'[Materials] Baking surface texels: {min(offset+chunk_size, len(indices))}/{len(indices)}.')
    if generated_fallback is not None:
        from scipy.spatial import cKDTree
        fallback = np.asarray(generated_fallback)
        if fallback.shape != output.shape or fallback.dtype != np.uint8:
            raise ValueError('Generated fallback must match the output atlas')
        missing = np.flatnonzero(occupied&(coverage == 0))
        # The fresh generated atlas supplies color only where no calibrated
        # observation was admitted. Physical properties continue from inferred
        # neighbors on the surface, never mirrored front observations.
        known = np.flatnonzero(occupied&(coverage == 1))[::8]
        if len(missing) and len(known):
            def surface_points(subset):
                return (vertices[faces[ids.ravel()[subset]]]*bary.reshape(-1, 3)[subset, :, None]).sum(axis=1)
            tree = cKDTree(surface_points(known))
            for offset in range(0, len(missing), chunk_size):
                check_cancel()
                subset = missing[offset:offset+chunk_size]
                _, nearest = tree.query(surface_points(subset), k=1)
                output.reshape(-1, 3)[subset] = fallback.reshape(-1, 3)[subset]
                orm_out.reshape(-1, 3)[subset] = orm_out.reshape(-1, 3)[known[nearest]]
                coverage.ravel()[subset] = 1
    # Fill only tiny unobserved atlas gaps, with provenance retained as inferred.
    # Geometry-distance continuation is deliberately not used to copy front markings to back.
    filled = coverage > 0
    if filled.any():
        from scipy.ndimage import distance_transform_edt
        distance, nearest = distance_transform_edt(~filled, return_indices=True)
        pad = (~filled) & (distance <= 4)
        output[pad] = output[nearest[0][pad], nearest[1][pad]]
        orm_out[pad] = orm_out[nearest[0][pad], nearest[1][pad]]
        coverage[pad & occupied] = 1
    report = {'occupied_texels': int(occupied.sum()), 'views': view_reports,
              'observed_fraction': float(np.mean(coverage[occupied] == 2)) if occupied.any() else 0.,
              'inferred_fraction': float(np.mean(coverage[occupied] == 1)) if occupied.any() else 0.,
              'uncovered_fraction': float(np.mean(coverage[occupied] == 0)) if occupied.any() else 1.}
    return output, orm_out, coverage, occupied, report
