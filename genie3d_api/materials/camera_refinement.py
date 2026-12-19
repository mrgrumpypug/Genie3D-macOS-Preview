"""Bounded material-only corrections of an existing photographic camera."""
import numpy as np

from .observations import MaterialCamera, render_buffers


def refine_material_camera(mesh, camera, alpha, *, check_cancel=lambda: None):
    """Retain the calibrated viewpoint; refine framing without changing geometry.

    Silhouette agreement is reported separately from depth/interior agreement.
    No global front/back search or automatic acceptance of a different view occurs.
    """
    import cv2
    from scipy.optimize import minimize
    from scipy.spatial.transform import Rotation

    camera.validate()
    if alpha.shape != (camera.height, camera.width):
        raise ValueError('Material camera and foreground dimensions disagree')
    extent = float(np.max(mesh.extents))
    base = camera.world_to_camera.copy()
    center_depth = float((np.append(mesh.bounds.mean(axis=0), 1) @ base.T)[2])
    distance = max(center_depth, extent)
    bounds = [(-8, 8)]*3 + [(-.08, .08), (-.08, .08), (-.12, .12), (-.10, .10)]

    def make(values, width, height):
        result = camera.resized(width, height)
        rotation = Rotation.from_rotvec(np.deg2rad(values[:3])).as_matrix()
        # Rotate around the object center, rather than swinging the view away.
        center = np.asarray(mesh.bounds).mean(axis=0)
        old_center = base[:3, :3] @ center + base[:3, 3]
        result.world_to_camera[:3, :3] = rotation @ base[:3, :3]
        result.world_to_camera[:3, 3] = old_center - result.world_to_camera[:3, :3] @ center
        result.world_to_camera[:3, 3] += np.asarray(values[3:6])*distance
        result.intrinsics[0, 0] *= np.exp(values[6])
        result.intrinsics[1, 1] *= np.exp(values[6])
        return result

    calls = 0
    def measure(values, size, score=False):
        nonlocal calls
        check_cancel()
        scale = size / max(camera.width, camera.height)
        width, height = max(8, round(camera.width*scale)), max(8, round(camera.height*scale))
        target = cv2.resize((alpha >= 254).astype(np.uint8), (width, height), interpolation=cv2.INTER_NEAREST).astype(bool)
        rendered = render_buffers(mesh, make(values, width, height))[0] > 0
        iou = np.count_nonzero(target & rendered)/max(1, np.count_nonzero(target | rendered))
        calls += 1
        if not score:
            return iou
        if not rendered.any() or not target.any():
            return 2.
        outside = cv2.distanceTransform((~target).astype(np.uint8), cv2.DIST_L2, 3)[rendered].mean()
        missing = cv2.distanceTransform((~rendered).astype(np.uint8), cv2.DIST_L2, 3)[target].mean()
        # Weak prior keeps almost-equivalent solutions near their calibrated pose.
        prior = .002*np.mean((values / np.asarray([8, 8, 8, .08, .08, .12, .1]))**2)
        return 1-iou + float(outside+missing)/max(width, height) + prior

    start = np.zeros(7)
    before = measure(start, 224)
    if before >= .97:
        return camera, {'before_iou': before, 'after_iou': before, 'accepted': False,
                        'evaluations': calls, 'correction': start.tolist(), 'interior_alignment': 'not_established'}
    result = minimize(lambda values: measure(values, 112, True), start, method='Powell', bounds=bounds,
                      options={'maxfev': 230, 'xtol': .001, 'ftol': .0005})
    after = measure(result.x, 224)
    native_before = measure(start, max(camera.width, camera.height))
    native_after = measure(result.x, max(camera.width, camera.height))
    accepted = bool(after >= .85 and after >= before+.025
                    and native_after >= .85 and native_after >= native_before+.025)
    report = {'before_iou': before, 'after_iou': after, 'accepted': accepted,
              'native_before_iou': native_before, 'native_after_iou': native_after,
              'evaluations': calls, 'correction': result.x.tolist(), 'interior_alignment': 'not_established'}
    return (make(result.x, camera.width, camera.height).validate() if accepted else camera), report


def refine_fusion_sources(mesh, sources, *, check_cancel=lambda: None, log=lambda _m: None):
    """Return independent camera copies; keep saved Fusion geometry/cameras immutable."""
    import hashlib
    import json
    from PIL import Image

    result, reports, cache = [], [], {}
    for index, source in enumerate(sources):
        check_cancel()
        camera = MaterialCamera.from_dict(source['camera'])
        with Image.open(source['image']) as image:
            alpha = np.asarray(image.getchannel('A'))
        # Source IDs differ between duplicate uploads; equal masks/poses need one fit.
        # The source_id is deliberately excluded from reuse identity below.
        identity = camera.to_dict(); identity.pop('source_id', None)
        key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()+alpha.tobytes()).hexdigest()
        log(f'[Materials] Checking photographic camera {index+1}/{len(sources)} against the retained surface.')
        if key in cache:
            fitted, evidence = cache[key]
            fitted = MaterialCamera.from_dict(fitted.to_dict())
            fitted.source_id = camera.source_id
            evidence = dict(evidence, reused_fit=True)
        else:
            fitted, evidence = refine_material_camera(mesh, camera, alpha, check_cancel=check_cancel)
            cache[key] = (fitted, evidence)
        result.append(dict(source, camera=fitted.to_dict()))
        reports.append(dict(evidence, source_id=camera.source_id))
        log(f'[Materials] Photo {index+1} silhouette: {evidence["before_iou"]:.3f} -> '
            f'{evidence["after_iou"]:.3f}; correction {"accepted" if evidence["accepted"] else "retained original"}.')
    return result, reports
