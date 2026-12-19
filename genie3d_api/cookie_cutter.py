"""Bounded CPU vectorisation of clean black-on-white cookie drawings."""
import io
import cv2
import numpy as np
from PIL import Image, ImageOps
from genie3d_api.cookie_cutter_fairing import fit_detail_chain

MAX_IMAGE_BYTES = 20 * 1024 * 1024


def read_image(payload: bytes) -> Image.Image:
    if not payload or len(payload) > MAX_IMAGE_BYTES:
        raise ValueError("Choose an image smaller than 20 MB.")
    with Image.open(io.BytesIO(payload)) as source:
        if min(source.size) < 2 or source.width * source.height > 36_000_000:
            raise ValueError("Choose an image between 2 pixels and 36 megapixels.")
        image = ImageOps.exif_transpose(source).convert("RGBA")
        image.thumbnail((768, 768))
        white = Image.new("RGBA", image.size, "white")
        white.alpha_composite(image)
        result = white.convert("RGB")
        alpha = image.getchannel('A')
        if alpha.getextrema()[0] < 250:
            # Retain the true silhouette independently of black interior ink.
            result.info['_cutter_alpha'] = alpha.tobytes()
        return result


def thin(mask):
    """Zhang–Suen thinning; bounded image, no optional OpenCV contrib dependency."""
    a = np.pad(mask.astype(np.uint8), 1)
    for _ in range(384):
        changed = False
        for step in (0, 1):
            p = [a[:-2, 1:-1], a[:-2, 2:], a[1:-1, 2:], a[2:, 2:],
                 a[2:, 1:-1], a[2:, :-2], a[1:-1, :-2], a[:-2, :-2]]
            neighbours = sum(p)
            transitions = sum(((p[i] == 0) & (p[(i + 1) % 8] == 1)).astype(np.uint8) for i in range(8))
            if step == 0:
                guards = (p[0] * p[2] * p[4] == 0) & (p[2] * p[4] * p[6] == 0)
            else:
                guards = (p[0] * p[2] * p[6] == 0) & (p[0] * p[4] * p[6] == 0)
            remove = (a[1:-1, 1:-1] == 1) & (neighbours >= 2) & (neighbours <= 6) & (transitions == 1) & guards
            if remove.any():
                a[1:-1, 1:-1][remove] = 0
                changed = True
        if not changed:
            break
    return a[1:-1, 1:-1]


def is_clean_drawing(image: Image.Image) -> bool:
    """Conservative flat-ink/flat-colour detection, without a model or redraw."""
    rgb = np.asarray(image.convert('RGB')).astype(np.int16)
    grey = cv2.cvtColor(rgb.astype(np.uint8), cv2.COLOR_RGB2GRAY)
    foreground = rgb.min(2) < 235
    fraction = float(foreground.mean())
    if not .01 < fraction < .85 or float((grey > 245).mean()) < .15:
        return False
    pixels = rgb[foreground]
    bins = pixels // 16
    codes = bins[:, 0] * 256 + bins[:, 1] * 16 + bins[:, 2]
    counts = np.bincount(codes, minlength=4096)
    flat_palette = np.sort(counts)[-12:].sum() / len(pixels)
    gradient = np.maximum(np.abs(np.diff(rgb, axis=0, prepend=rgb[:1])).max(2),
                          np.abs(np.diff(rgb, axis=1, prepend=rgb[:, :1])).max(2))
    flat_pixels = float((gradient[foreground] < 8).mean())
    ink = (grey < 100) & ((rgb.max(2) - rgb.min(2)) < 32)
    return bool(flat_palette > .80 and flat_pixels > .65 and float(ink.mean()) > .003)


def clean_chain(chain, loop):
    """Remove raster stair steps before simplification; keep junction endpoints."""
    points = np.asarray(chain[:-1] if loop else chain, np.float32)
    if len(points) > 4:
        for _ in range(2):
            padded = np.pad(points, ((2, 2), (0, 0)), mode='wrap' if loop else 'edge')
            smooth = sum(padded[i:i + len(points)] * weight for i, weight in enumerate((1, 4, 6, 4, 1))) / 16
            if not loop:
                smooth[0], smooth[-1] = points[0], points[-1]
            points = smooth
    return cv2.approxPolyDP(points, 1.0, loop).reshape(-1, 2)


def sharp_corners(points, closed):
    corners = []
    for i in range(len(points)):
        if not closed and i in (0, len(points) - 1):
            continue
        incoming = np.asarray(points[i]) - points[i - 1]
        outgoing = np.asarray(points[(i + 1) % len(points)]) - points[i]
        lengths = np.linalg.norm(incoming) * np.linalg.norm(outgoing)
        if lengths > 1 and float(np.dot(incoming, outgoing) / lengths) < .35:
            corners.append(i)
    return corners


def trace_drawing(image: Image.Image, threshold: int = 160, minimum_length: int = 8):
    if not 40 <= threshold <= 220 or not 3 <= minimum_length <= 40:
        raise ValueError("Invalid drawing threshold or minimum detail length.")
    image = image.copy()
    image.thumbnail((768, 768))
    rgb = np.asarray(image.convert("RGB"))
    grey = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    ink = (grey < threshold).astype(np.uint8)
    # A blue shirt or yellow beak is a filled region, not a thick black line.
    # Preserve neutral antialiased ink while excluding saturated colour fills.
    chroma = rgb.max(2).astype(np.int16) - rgb.min(2)
    if float((chroma > 40).mean()) > .015:
        ink &= (chroma < 32).astype(np.uint8)
    # Close only one-pixel raster gaps. This is not semantic photo edge detection.
    alpha = image.info.get('_cutter_alpha')
    silhouette = (rgb.min(2) < 245).astype(np.uint8)
    if isinstance(alpha, bytes) and len(alpha) == image.width * image.height:
        silhouette = (np.frombuffer(alpha, dtype=np.uint8).reshape(grey.shape) > 128).astype(np.uint8)
    closed = cv2.morphologyEx(silhouette, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        raise ValueError("No drawing found. Use clean black lines on a white background.")
    outer = max(contours, key=cv2.contourArea)
    area = cv2.contourArea(outer)
    if area < 100 or area > ink.size * .94:
        raise ValueError("No closed outer silhouette found. Use a drawing with white margins.")
    filled = np.zeros_like(ink)
    cv2.drawContours(filled, [outer], -1, 1, cv2.FILLED)
    # Exclude the perimeter from the detail layer, so it is never stamped twice.
    distance = cv2.distanceTransform(filled, cv2.DIST_L2, 5)
    ink_distance = cv2.distanceTransform(ink, cv2.DIST_L2, 5)
    skeleton = thin(ink) & (distance > np.maximum(3, 2 * ink_distance + 1)).astype(np.uint8)
    ys, xs = np.where(skeleton)
    nodes = set(zip(xs.tolist(), ys.tolist()))

    def neighbours(p):
        x, y = p
        result = []
        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
            q = (x + dx, y + dy)
            # Prefer orthogonal neighbours; avoid diagonal triangles at junctions.
            if q in nodes and not (dx and dy and ((x + dx, y) in nodes or (x, y + dy) in nodes)):
                result.append(q)
        return result

    # Remove short terminal skeleton spurs, then recompute degree so the main
    # line is not split at a junction that no longer exists. Keep isolated lines
    # and loops; only a short branch ending at a surviving junction is pruned.
    for _ in range(3):
        graph = {p: neighbours(p) for p in nodes}
        remove = set()
        for start in sorted(p for p in nodes if len(graph[p]) == 1):
            chain, previous, current, length = [start], start, graph[start][0], 0.0
            while True:
                length += float(np.hypot(current[0] - previous[0], current[1] - previous[1]))
                if len(graph[current]) != 2 or length >= min(6, minimum_length / 2):
                    break
                chain.append(current)
                previous, current = current, next(p for p in graph[current] if p != previous)
            if len(graph[current]) >= 3 and length < min(6, minimum_length / 2):
                remove.update(chain)
        if not remove:
            break
        nodes.difference_update(remove)
    graph = {p: neighbours(p) for p in nodes}
    visited = set()
    paths = []
    starts = sorted(nodes, key=lambda p: (len(graph[p]) == 2, p[1], p[0]))
    for start in starts:
        for nxt in graph[start]:
            edge = frozenset((start, nxt))
            if edge in visited:
                continue
            chain = [start]
            previous, current = start, nxt
            visited.add(edge)
            while True:
                chain.append(current)
                if current == start or len(graph[current]) != 2:
                    break
                target = next(p for p in graph[current] if p != previous)
                edge = frozenset((current, target))
                if edge in visited:
                    break
                visited.add(edge)
                previous, current = current, target
            length = sum(np.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(chain, chain[1:]))
            if length < minimum_length:
                continue
            loop = chain[0] == chain[-1]
            simplified = fit_detail_chain(chain, loop)
            if len(simplified) >= (3 if loop else 2):
                paths.append({"points": simplified.tolist(), "closed": loop, "length": length})
    x, y, w, h = cv2.boundingRect(outer)
    scale = 840 / max(w - 1, h - 1)

    def normalise(points):
        return [[round(500 + (float(px) - x - (w - 1) / 2) * scale, 3),
                 round(500 + (float(py) - y - (h - 1) / 2) * scale, 3)] for px, py in points]

    outer_chain = outer.reshape(-1, 2).tolist()
    outline = clean_chain(outer_chain + [outer_chain[0]], True)
    paths.sort(key=lambda p: -p["length"])
    kept, count = [], 0
    for path in paths[:160]:
        if count + len(path["points"]) > 3000:
            break
        count += len(path["points"])
        kept.append({"points": normalise(path["points"]), "closed": path["closed"],
                     "corners": sharp_corners(path["points"], path["closed"])})
    if not kept:
        raise ValueError("No interior lines found. Choose Simple cutter for just the outline, or use Draw detail to add a stamp line.")
    return {"points": normalise(outline), "corner_points": sharp_corners(outline, True), "paths": kept,
            "discarded": len(paths) - len(kept), "threshold": threshold}
