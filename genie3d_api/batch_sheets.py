"""Bounded sheet layout analysis. No model imports until an explicit request."""
from __future__ import annotations

import io
import math

VERSION = 'sheet-regions-v1'
MAX_BYTES = 32 * 1024 * 1024
MAX_PIXELS = 32_000_000


def open_sheet(data: bytes):
    from PIL import Image, ImageOps
    if len(data) > MAX_BYTES:
        raise ValueError('Each sheet must be at most 32 MiB.')
    try:
        image = Image.open(io.BytesIO(data))
    except Image.DecompressionBombError as error:
        raise ValueError('Use images of at most 32 megapixels.') from error
    if image.format not in ('PNG', 'JPEG', 'WEBP') or image.width * image.height > MAX_PIXELS:
        image.close()
        raise ValueError('Use PNG, JPEG or WebP images of at most 32 megapixels.')
    try:
        return ImageOps.exif_transpose(image).convert('RGBA')
    finally:
        image.close()


def studio_mask(image):
    """Layout-only fallback; never represents a reviewed extraction mask."""
    import cv2
    import numpy as np
    pixels = np.asarray(image)
    if pixels.shape[2] == 4 and pixels[:, :, 3].min() < 240:
        return (pixels[:, :, 3] > 24).astype('uint8') * 255
    lab = cv2.cvtColor(pixels[:, :, :3], cv2.COLOR_RGB2LAB).astype('float32')
    border = np.concatenate([lab[:5].reshape(-1, 3), lab[-5:].reshape(-1, 3),
                             lab[:, :5].reshape(-1, 3), lab[:, -5:].reshape(-1, 3)])
    return (np.linalg.norm(lab - np.median(border, axis=0), axis=2) > 30).astype('uint8') * 255


def regions_from_mask(mask, original_size):
    """Find substantial separated figures, ignoring small caption components.

    Close small gaps within a figure, then retain substantial two-dimensional
    components. Padding recovers thin appendages and is clipped at neighbors.
    Ambiguous/touching figures remain editable rather than inventing a split.
    """
    import cv2
    import numpy as np
    h, w = mask.shape
    kernel = max(3, round(min(h, w) * .009)) | 1
    joined = cv2.morphologyEx((mask > 24).astype('uint8'), cv2.MORPH_CLOSE,
                             np.ones((kernel, kernel), dtype='uint8'))
    _, _, stats, _ = cv2.connectedComponentsWithStats(joined, 8)
    candidates = [tuple(map(int, row)) for row in stats[1:]
                  if row[4] >= h*w*.003 and row[2] >= w*.035 and row[3] >= h*.065
                  and row[4] < h*w*.92]
    if not candidates:
        return []
    biggest = max(row[4] for row in candidates)
    candidates = [row for row in candidates if row[4] >= biggest*.12]
    # Row assignment tolerates different poses/heights without column-major order.
    rows = []
    for box in sorted(candidates, key=lambda b: b[1] + b[3]/2):
        center = box[1] + box[3]/2
        row = next((r for r in rows if abs(center - r[0]) < min(box[3], r[1])*.5), None)
        if row is None:
            rows.append([center, box[3], [box]])
        else:
            row[2].append(box)
    ordered = [b for row in rows for b in sorted(row[2], key=lambda b: b[0])]
    if len(ordered) > 100:
        raise ValueError('More than 100 regions found. Divide this sheet into smaller images.')
    ow, oh = original_size
    result = []
    for x, y, bw, bh, _ in ordered:
        px, py = max(4, bw*.06), max(4, bh*.06)
        x0, y0, x1, y1 = max(0, x-px), max(0, y-py), min(w, x+bw+px), min(h, y+bh+py)
        for nx, ny, nw, nh, _ in ordered:
            if nx == x and ny == y:
                continue
            if min(y+bh, ny+nh) > max(y, ny):
                if nx >= x+bw: x1 = min(x1, (x+bw+nx)/2)
                if nx+nw <= x: x0 = max(x0, (nx+nw+x)/2)
            if min(x+bw, nx+nw) > max(x, nx):
                if ny >= y+bh: y1 = min(y1, (y+bh+ny)/2)
                if ny+nh <= y: y0 = max(y0, (ny+nh+y)/2)
        result.append([math.floor(x0*ow/w), math.floor(y0*oh/h),
                       math.ceil(x1*ow/w), math.ceil(y1*oh/h)])
    return result


def detect_sheet(data: bytes, *, neural=True):
    import numpy as np
    with open_sheet(data) as original:
        size = original.size
        image = original.copy()
    from PIL import Image
    with Image.open(io.BytesIO(data)) as encoded:
        orientation = encoded.getexif().get(274, 1)
    image.thumbnail((1280, 1280))
    warnings = []
    try:
        if neural and np.asarray(image)[:, :, 3].min() == 255:
            from genie3d_api.segmentation.engine_registry import get_engine, purge_all_segmentation_vram
            try:
                mask = get_engine('birefnet_general').predict_mask(image.convert('RGB'))
            finally:
                purge_all_segmentation_vram(force_all=True)
        else:
            mask = studio_mask(image)
        regions = regions_from_mask(mask, size)
        if not regions:
            warnings.append('No clear subjects found. Add a region or keep this as one image.')
        return {'width': size[0], 'height': size[1], 'regions': regions,
                'version': VERSION, 'warnings': warnings, 'orientation': orientation}
    finally:
        image.close()


def validate_bounds(bounds, size):
    if (not isinstance(bounds, list) or len(bounds) != 4
            or any(type(n) is not int for n in bounds)):
        raise ValueError('Region bounds must contain four integer pixel coordinates.')
    x0, y0, x1, y1 = bounds
    if not (0 <= x0 < x1 <= size[0] and 0 <= y0 < y1 <= size[1]):
        raise ValueError('Region must lie inside the oriented source image.')
    return bounds
