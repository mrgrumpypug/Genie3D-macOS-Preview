"""Calibrated image observations. Camera coordinates are x-right/y-down/z-forward.

No bounding-box projection or symmetric-back observation is permitted here.
The CPU z-buffer is shared by fitting, baking and repeatable render diagnostics.
"""
from __future__ import annotations

from dataclasses import dataclass
import numpy as np
from numba import njit


@dataclass
class MaterialCamera:
    intrinsics: np.ndarray
    world_to_camera: np.ndarray
    width: int
    height: int
    source_id: str = 'reference'
    provenance: str = 'calibrated'

    def validate(self):
        k, e = np.asarray(self.intrinsics), np.asarray(self.world_to_camera)
        if (k.shape != (3, 3) or e.shape != (4, 4) or not np.isfinite(k).all()
                or not np.isfinite(e).all() or k[0, 0] <= 0 or k[1, 1] <= 0
                or self.width < 2 or self.height < 2
                or not np.allclose(k[2], [0, 0, 1])
                or not np.allclose(e[3], [0, 0, 0, 1])
                or not np.allclose(e[:3, :3] @ e[:3, :3].T, np.eye(3), atol=2e-3)
                or not np.isclose(np.linalg.det(e[:3, :3]), 1, atol=2e-3)):
            raise ValueError('Invalid material camera')
        return self

    @property
    def center(self):
        e = self.world_to_camera
        return -e[:3, :3].T @ e[:3, 3]

    def project(self, points):
        cam = np.asarray(points) @ self.world_to_camera[:3, :3].T + self.world_to_camera[:3, 3]
        z = cam[:, 2]
        return (cam @ self.intrinsics.T)[:, :2] / np.maximum(z[:, None], 1e-12), z

    def resized(self, width, height):
        # Pixel-center convention is retained across all crop/resize operations.
        sx, sy = width / self.width, height / self.height
        transform = np.array([[sx, 0, (sx-1)/2], [0, sy, (sy-1)/2], [0, 0, 1]])
        return MaterialCamera(transform @ self.intrinsics, self.world_to_camera.copy(),
                              width, height, self.source_id, self.provenance)

    def to_dict(self):
        self.validate()
        return {'intrinsics': np.asarray(self.intrinsics).tolist(),
                'world_to_camera': np.asarray(self.world_to_camera).tolist(),
                'width': self.width, 'height': self.height, 'source_id': self.source_id,
                'provenance': self.provenance, 'convention': 'x-right_y-down_z-forward'}

    @classmethod
    def from_dict(cls, data):
        if data.get('convention', 'x-right_y-down_z-forward') != 'x-right_y-down_z-forward':
            raise ValueError('Unsupported camera coordinate convention')
        return cls(np.asarray(data['intrinsics'], dtype=np.float64),
                   np.asarray(data['world_to_camera'], dtype=np.float64),
                   int(data['width']), int(data['height']), data.get('source_id', 'reference'),
                   data.get('provenance', 'supplied')).validate()


def look_at_camera(center, target, width, height, *, fov=35., source_id='reference'):
    center, target = np.asarray(center, float), np.asarray(target, float)
    forward = target - center
    forward /= np.linalg.norm(forward)
    up = np.array([0., 1., 0.])
    if abs(forward @ up) > .99:
        up = np.array([0., 0., 1.])
    right = np.cross(forward, up)
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    rotation = np.stack([right, down, forward])
    e = np.eye(4)
    e[:3, :3], e[:3, 3] = rotation, -rotation @ center
    f = width / (2 * np.tan(np.deg2rad(fov) / 2))
    k = np.array([[f, 0, (width-1)/2], [0, f, (height-1)/2], [0, 0, 1.]])
    return MaterialCamera(k, e, width, height, source_id).validate()


@njit(cache=True)
def _raster(uv, z, faces, h, w):
    depth = np.zeros((h, w), np.float32)
    face_ids = np.full((h, w), -1, np.int32)
    bary = np.zeros((h, w, 3), np.float32)
    for fi in range(len(faces)):
        ia, ib, ic = faces[fi]
        if min(z[ia], z[ib], z[ic]) <= 1e-6:
            continue
        a, b, c = uv[ia], uv[ib], uv[ic]
        x0, x1 = max(0, int(np.floor(min(a[0], b[0], c[0])))), min(w-1, int(np.ceil(max(a[0], b[0], c[0]))))
        y0, y1 = max(0, int(np.floor(min(a[1], b[1], c[1])))), min(h-1, int(np.ceil(max(a[1], b[1], c[1]))))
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
                if inv <= 0:
                    continue
                d = 1/inv
                if depth[y, x] == 0 or d < depth[y, x]:
                    depth[y, x], face_ids[y, x] = d, fi
                    bary[y, x, 0], bary[y, x, 1], bary[y, x, 2] = wa/z[ia]*d, wb/z[ib]*d, wc/z[ic]*d
    return depth, face_ids, bary


def render_buffers(mesh, camera):
    camera.validate()
    uv, z = camera.project(np.asarray(mesh.vertices))
    if not np.isfinite(uv).all():
        raise ValueError('Non-finite projected geometry')
    return _raster(uv, z, np.asarray(mesh.faces), camera.height, camera.width)


def render_preview(mesh, camera, albedo=None, uv=None):
    """Neutral diffuse diagnostic; unlit texture is available with shade=False elsewhere."""
    _, ids, bary = render_buffers(mesh, camera)
    valid = ids >= 0
    image = np.full((camera.height, camera.width, 4), [18, 19, 26, 255], np.uint8)
    faces = np.asarray(mesh.faces)[ids[valid]]
    normal = (np.asarray(mesh.vertex_normals)[faces] * bary[valid, :, None]).sum(axis=1)
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-8)
    light = camera.world_to_camera[:3, :3].T @ np.array([-.4, -.6, -.8])
    light /= np.linalg.norm(light)
    shade = .35 + .65*np.maximum(normal @ light, 0)
    colors = np.full((len(faces), 3), .72)
    if albedo is not None and uv is not None:
        sample = (np.asarray(uv)[faces]*bary[valid, :, None]).sum(axis=1)
        x = np.clip(np.rint(sample[:, 0]*(albedo.shape[1]-1)).astype(int), 0, albedo.shape[1]-1)
        y = np.clip(np.rint((1-sample[:, 1])*(albedo.shape[0]-1)).astype(int), 0, albedo.shape[0]-1)
        colors = (np.asarray(albedo)[y, x, :3]/255.)**2.2
    image[valid, :3] = np.clip((colors*shade[:, None])**(1/2.2)*255, 0, 255).astype(np.uint8)
    return image


def fit_reference_camera(mesh, rgba, *, check_cancel=lambda: None, log=lambda _m: None):
    """Fit a rigid camera and image framing; never deform geometry to fit an image.

    Silhouette fitting alone cannot disambiguate symmetric front/back or interior
    features. Return the fitting evidence and leave the camera editable.
    """
    import cv2
    from scipy.optimize import minimize
    height, width = rgba.shape[:2]
    target = rgba[..., 3] > 127
    if target.sum() < 16 or target.mean() > .98:
        raise ValueError('Camera fitting requires a foreground alpha mask')
    scale = 112/max(width, height)
    small_w, small_h = max(8, round(width*scale)), max(8, round(height*scale))
    target = cv2.resize(target.astype(np.uint8), (small_w, small_h), interpolation=cv2.INTER_NEAREST).astype(bool)
    if target.sum() < 4:
        raise ValueError('Reference foreground is too small for camera fitting')
    distance_field = cv2.distanceTransform((~target).astype(np.uint8), cv2.DIST_L2, 3)
    center = np.asarray(mesh.bounds).mean(axis=0)
    extent = float(np.max(mesh.extents))
    ys, xs = np.nonzero(target)
    target_size = np.array([xs.max()-xs.min()+1, ys.max()-ys.min()+1])
    target_center = np.array([xs.mean(), ys.mean()])
    def make(values):
        az, el, distance, dx, dy, roll, fov = values
        distance *= np.tan(np.deg2rad(35)/2)/np.tan(np.deg2rad(fov)/2)
        az, el = np.deg2rad([az, el])
        position = center + distance*np.array([np.sin(az)*np.cos(el), np.sin(el), np.cos(az)*np.cos(el)])
        camera = look_at_camera(position, center, small_w, small_h, fov=fov)
        angle = np.deg2rad(roll)
        rotation = np.array([[np.cos(angle), -np.sin(angle), 0],
                             [np.sin(angle), np.cos(angle), 0], [0, 0, 1]])
        camera.world_to_camera[:3] = rotation @ camera.world_to_camera[:3]
        camera.intrinsics[0, 2] += dx*small_w
        camera.intrinsics[1, 2] += dy*small_h
        return camera
    calls = 0
    def score(values):
        nonlocal calls
        check_cancel()
        depth, _, _ = render_buffers(mesh, make(values))
        mask = depth > 0
        union = np.count_nonzero(mask | target)
        iou = np.count_nonzero(mask & target)/max(union, 1)
        outside = float(distance_field[mask].mean())/max(small_w, small_h) if mask.any() else 1.
        calls += 1
        if calls % 40 == 0:
            log(f'[Materials] Camera fit: {calls} evaluations; current silhouette IoU {iou:.3f}.')
        # Symmetric distance gives framing/angle searches a useful slope even
        # when the rendered and target silhouettes only partly overlap.
        missing = (cv2.distanceTransform((~mask).astype(np.uint8), cv2.DIST_L2, 3)[target].mean()
                   if mask.any() else max(small_w, small_h))
        return 1-iou + outside + float(missing)/max(small_w, small_h)
    bounds = [(-180, 180), (-60, 60), (extent*.8, extent*16), (-.45, .45), (-.45, .45), (-25, 25), (15, 60)]
    candidates = []
    for az in (0, 45, -45, 90, -90, 135, -135, 179):
        for el in (0, 15):
            values = np.array([az, el, extent*4, 0., 0., 0., 35.])
            # Fit framing separately for every orientation. A long object must
            # not win by turning sideways just to compensate for a bad scale.
            for _ in range(3):
                check_cancel()
                camera = make(values)
                pixel, z = camera.project(np.asarray(mesh.vertices))
                size = np.ptp(pixel[z > 0], axis=0)
                ratio = float(np.max(size/target_size))
                values[2] = np.clip(values[2]*ratio, *bounds[2])
            depth, _, _ = render_buffers(mesh, make(values))
            y, x = np.nonzero(depth > 0)
            if len(x):
                values[3:5] = np.clip((target_center-[x.mean(), y.mean()])/[small_w, small_h], -.45, .45)
            candidates.append(values)
    # Stable preference for canonical front under a truly ambiguous silhouette;
    # refine several orientations because one local Powell run can get trapped.
    ranked = sorted(((score(v), index, v) for index, v in enumerate(candidates)), key=lambda item: item[:2])
    best = ranked[0][2]
    best_score = ranked[0][0]
    starts = [entry[2] for entry in ranked[:3]]
    for start in starts:
        # A local angular interval prevents Powell's line search from jumping
        # from a promising front view to another silhouette basin.
        local_bounds = list(bounds)
        local_bounds[0] = (max(-180, start[0]-35), min(180, start[0]+35))
        local_bounds[1] = (max(-60, start[1]-30), min(60, start[1]+30))
        result = minimize(score, start, method='Powell', bounds=local_bounds,
                          options={'maxfev': 240, 'xtol': .002, 'ftol': .0003})
        value = score(result.x)
        if value < best_score:
            best, best_score = result.x, value
    # Coarse rasters miss thin mirrors/wheels and can reward pixel-grid errors.
    # Refine the winning basin at twice the resolution before the full-size gate.
    scale = 224/max(width, height)
    small_w, small_h = max(8, round(width*scale)), max(8, round(height*scale))
    target = cv2.resize((rgba[..., 3] > 127).astype(np.uint8), (small_w, small_h),
                        interpolation=cv2.INTER_NEAREST).astype(bool)
    distance_field = cv2.distanceTransform((~target).astype(np.uint8), cv2.DIST_L2, 3)
    best_score = score(best)
    local_bounds = [(max(lo, value-span), min(hi, value+span))
                    for (lo, hi), value, span in zip(bounds, best, [12, 12, best[2]*.2, .07, .07, 8, 15])]
    result = minimize(score, best, method='Powell', bounds=local_bounds,
                      options={'maxfev': 360, 'xtol': .0005, 'ftol': .00005})
    if score(result.x) < best_score:
        best = result.x
    camera = make(best).resized(width, height)
    camera.provenance = 'silhouette_fit'
    depth, _, _ = render_buffers(mesh, camera)
    silhouette = depth > 0
    foreground = rgba[..., 3] > 127
    iou = float(np.count_nonzero(silhouette & foreground)/max(np.count_nonzero(silhouette | foreground), 1))
    report = {'silhouette_iou': iou, 'evaluations': calls,
              'interior_alignment': 'requires_visual_review',
              'accepted': iou >= .9, 'parameters': np.asarray(best).tolist()}
    log(f'[Materials] Camera fit silhouette IoU {iou:.3f}; interior alignment needs review.')
    return camera, report
