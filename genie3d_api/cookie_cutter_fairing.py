"""Bounded centerline fairing for traced impression strokes, in source pixels."""
import cv2
import numpy as np

ERROR_PIXELS = 1.5
ANCHOR_SPACING = 8.0


def resample(points, closed, spacing):
    path = np.vstack((points, points[0])) if closed else points
    distances = np.r_[0., np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    length = distances[-1]
    count = max(3 if closed else 2, min(512, int(np.ceil(length / spacing)) + (not closed)))
    positions = np.linspace(0, length, count, endpoint=not closed)
    return np.column_stack([np.interp(positions, distances, path[:, axis]) for axis in (0, 1)])


def line_error(points):
    a, b = points[0], points[-1]
    direction = b - a
    length = float(np.dot(direction, direction))
    if length < 1e-8:
        return float('inf')
    t = np.clip((points - a) @ direction / length, 0, 1)
    return float(np.linalg.norm(points - (a + t[:, None] * direction), axis=1).max())


def ellipse_fit(points, closed):
    if len(points) < 12:
        return None
    (x, y), axes, angle = cv2.fitEllipse(points.astype(np.float32))
    radii = np.asarray(axes) / 2
    if radii.min() < 2 or radii.max() / radii.min() > 6:
        return None
    theta = np.deg2rad(angle)
    rotation = np.array([[np.cos(theta), -np.sin(theta)], [np.sin(theta), np.cos(theta)]])
    local = (points - [x, y]) @ rotation
    phases = np.unwrap(np.arctan2(local[:, 1] / radii[1], local[:, 0] / radii[0]))
    fitted = np.column_stack((np.cos(phases), np.sin(phases))) * radii
    error = np.linalg.norm(fitted - local, axis=1)
    if error.max() > ERROR_PIXELS or np.sqrt(np.mean(error ** 2)) > .65:
        return None
    # Keep winding and the loop's start location. Uniform phase samples avoid
    # sparse, uneven anchors that turn a smooth button into a lumpy polygon.
    sweep = 2 * np.pi if closed else abs(phases[-1] - phases[0])
    if not closed and not 1.5 * np.pi < sweep < 2.1 * np.pi:
        return None
    count = max(12, min(96, int(np.ceil(sweep * radii.max() / ANCHOR_SPACING))))
    direction = 1 if phases[-1] > phases[0] else -1
    phase = phases[0] + direction * np.linspace(0, sweep, count, endpoint=not closed)
    result = (np.column_stack((np.cos(phase), np.sin(phase))) * radii) @ rotation.T + [x, y]
    if not closed:
        result[0], result[-1] = points[0], points[-1]
    return result


def fair_segment(points, closed=False):
    if not closed and line_error(points) <= ERROR_PIXELS:
        return points[[0, -1]].copy()
    ellipse = ellipse_fit(points, closed)
    if ellipse is not None:
        return ellipse
    sampled = resample(points, closed, 2.)
    n = len(sampled)
    if n < 5:
        return sampled
    # Minimise displacement plus bending energy on equally spaced samples.
    # Endpoint constraints are eliminated exactly, not imposed with a large
    # approximate weight; disconnected strokes are never joined here.
    difference = np.zeros((n if closed else n - 2, n))
    for row in range(len(difference)):
        difference[row, row] = 1
        difference[row, (row + 1) % n] = -2
        difference[row, (row + 2) % n] = 1
    bending = difference.T @ difference
    free = np.arange(n) if closed else np.arange(1, n - 1)
    fixed = np.array([], dtype=int) if closed else np.array([0, n - 1])
    result = sampled.copy()
    for strength in (1., 4., 16., 64.):
        matrix = np.eye(n) + strength * bending
        rhs = sampled[free] - matrix[np.ix_(free, fixed)] @ sampled[fixed]
        candidate = sampled.copy()
        candidate[free] = np.linalg.solve(matrix[np.ix_(free, free)], rhs)
        if np.linalg.norm(candidate - sampled, axis=1).max() > ERROR_PIXELS:
            break
        result = candidate
    return resample(result, closed, ANCHOR_SPACING)


def _fit_detail_chain(chain, closed):
    points = np.asarray(chain[:-1] if closed else chain, dtype=np.float64)
    if len(points) < 3:
        return points.astype(np.float32)
    ellipse = ellipse_fit(points, closed)
    if ellipse is not None:
        return ellipse.astype(np.float32)
    # Find deliberate large turns on a coarse, noise-tolerant polyline first.
    coarse = cv2.approxPolyDP(points.astype(np.float32), ERROR_PIXELS, closed).reshape(-1, 2)
    corners = []
    for i in range(len(coarse)):
        if not closed and i in (0, len(coarse) - 1):
            continue
        before, after = coarse[i] - coarse[i - 1], coarse[(i + 1) % len(coarse)] - coarse[i]
        lengths = np.linalg.norm(before) * np.linalg.norm(after)
        if lengths > 1 and np.dot(before, after) / lengths < .35:
            corners.append(int(np.argmin(np.linalg.norm(points - coarse[i], axis=1))))
    corners = sorted(set(corners))
    if not corners:
        return fair_segment(points, closed).astype(np.float32)
    if closed:
        start = corners[0]
        points = np.roll(points, -start, axis=0)
        corners = sorted((index - start) % len(points) for index in corners)
        points = np.vstack((points, points[0]))
        stops = corners + [len(points) - 1]
    else:
        stops = sorted({0, len(points) - 1, *corners})
    fitted = []
    for start, end in zip(stops, stops[1:]):
        segment = fair_segment(points[start:end + 1])
        fitted.extend(segment[:-1])
    if not closed:
        fitted.append(points[-1])
    return np.asarray(fitted, dtype=np.float32)


def distance_to_path(points, path, closed):
    """Maximum geometric deviation, with bounded temporary allocation."""
    edges = np.roll(path, -1, axis=0) if closed else path[1:]
    starts = path if closed else path[:-1]
    directions = edges - starts
    lengths = np.maximum(np.sum(directions ** 2, axis=1), 1e-12)
    maximum = 0.
    for offset in range(0, len(points), 128):
        delta = points[offset:offset + 128, None, :] - starts[None, :, :]
        t = np.clip(np.sum(delta * directions, axis=2) / lengths, 0, 1)
        distances = np.linalg.norm(delta - t[:, :, None] * directions, axis=2).min(axis=1)
        maximum = max(maximum, float(distances.max()))
    return maximum


def fit_detail_chain(chain, closed):
    points = np.asarray(chain[:-1] if closed else chain, dtype=np.float64)
    fitted = _fit_detail_chain(chain, closed)
    # Also check between samples and in both directions. Long/pathological
    # traces may hit the resampling cap; preserve their old bounded trace when
    # the fair curve cannot be represented within two source pixels.
    if len(fitted) >= 2 and (distance_to_path(points, fitted, closed) > 2.
                            or distance_to_path(fitted, points, closed) > 2.):
        return cv2.approxPolyDP(points.astype(np.float32), 1., closed).reshape(-1, 2)
    return fitted
