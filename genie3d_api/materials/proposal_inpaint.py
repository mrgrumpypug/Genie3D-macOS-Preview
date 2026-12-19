"""Compiled geometry-neighbor continuation for native paint's unobserved gaps.

Matches the upstream vertex traversal without Python lists/arrays per vertex.
This only repairs the generated proposal; it never changes trusted observations.
"""
import numpy as np
from numba import njit


@njit(cache=True)
def continue_vertices(texture, mask, positions, uv, faces, uv_faces):
    h, w, channels = texture.shape
    n = len(positions)
    known = np.zeros(n, np.uint8)
    colors = np.zeros((n, channels), np.float32)
    uncolored = np.empty(faces.size, np.int64)
    count = 0
    degree = np.zeros(n, np.int64)
    for fi in range(len(faces)):
        for k in range(3):
            vertex, uv_index = faces[fi, k], uv_faces[fi, k]
            x = min(w-1, max(0, int(round(uv[uv_index, 0]*(w-1)))))
            y = min(h-1, max(0, int(round((1-uv[uv_index, 1])*(h-1)))))
            if mask[y, x] > 0:
                known[vertex] = 1
                colors[vertex] = texture[y, x]
            else:
                uncolored[count] = vertex
                count += 1
            degree[vertex] += 1
    starts = np.zeros(n+1, np.int64)
    starts[1:] = np.cumsum(degree)
    cursor = starts[:-1].copy()
    neighbors = np.empty(faces.size, np.int64)
    for fi in range(len(faces)):
        for k in range(3):
            vertex = faces[fi, k]
            neighbors[cursor[vertex]] = faces[fi, (k+1)%3]
            cursor[vertex] += 1
    remaining, smooth = 0, 2
    while smooth > 0:
        missing = 0
        for index in range(count):
            vertex = uncolored[index]
            value, weight_sum = np.zeros(channels, np.float32), 0.
            for ni in range(starts[vertex], starts[vertex+1]):
                other = neighbors[ni]
                if known[other]:
                    distance = np.sqrt(((positions[vertex]-positions[other])**2).sum())
                    weight = 1/max(distance, 1e-4)**2
                    value += colors[other]*weight
                    weight_sum += weight
            if weight_sum > 0:
                colors[vertex] = value/weight_sum
                known[vertex] = 1
            else:
                missing += 1
        smooth += -1 if remaining == missing else 1
        remaining = missing
    result, filled = texture.copy(), mask.copy()
    for fi in range(len(faces)):
        for k in range(3):
            vertex, uv_index = faces[fi, k], uv_faces[fi, k]
            if known[vertex]:
                x = min(w-1, max(0, int(round(uv[uv_index, 0]*(w-1)))))
                y = min(h-1, max(0, int(round((1-uv[uv_index, 1])*(h-1)))))
                result[y, x] = colors[vertex]
                filled[y, x] = 255
    return result, filled


def inpaint(render, texture, mask):
    import cv2
    source = texture.detach().cpu().numpy().astype(np.float32)
    positions, faces, uv, uv_faces = render.get_mesh()
    result, filled = continue_vertices(source, mask, positions, uv, faces, uv_faces)
    from .observations import _raster
    h, w = mask.shape
    projected = np.column_stack([uv[:, 0]*(w-1), (1-uv[:, 1])*(h-1)])
    _, ids, _ = _raster(projected, np.ones(len(uv)), uv_faces, h, w)
    occupied = ids >= 0
    # Empty atlas outside charts is padding, not a missing surface. Inpainting
    # that entire domain wastes minutes and can transport unrelated chart colors.
    holes = ((filled == 0)&occupied).astype(np.uint8)*255
    result = cv2.inpaint(np.clip(result*255, 0, 255).astype(np.uint8), holes, 3, cv2.INPAINT_NS)
    from scipy.ndimage import distance_transform_edt
    distance, nearest = distance_transform_edt(~occupied, return_indices=True)
    padding = (~occupied)&(distance <= 4)
    result[padding] = result[nearest[0][padding], nearest[1][padding]]
    return result
