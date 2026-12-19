"""Bounded editable cutter documents; print validation belongs to the geometry worker."""
import json
import math

ROLES = {"original", "image", "drawing"}


def validate_cutter_document(document):
    def require(condition):
        if not condition:
            raise ValueError("Invalid or unsupported cookie cutter project")

    def number(value):
        return type(value) in (int, float) and math.isfinite(value)

    def points(value, limit):
        require(isinstance(value, list) and len(value) <= limit)
        require(all(isinstance(p, list) and len(p) == 2 and all(number(v) and 0 <= v <= 1000 for v in p) for p in value))

    require(isinstance(document, dict) and document.get("schema_version") == 1)
    require(len(json.dumps(document, allow_nan=False)) <= 4_000_000)
    design = document.get("design")
    require(isinstance(design, dict) and design.get("version") == 1)
    require(isinstance(design.get("name"), str) and len(design["name"]) <= 80)
    points(design.get("points"), 512)
    settings = design.get("settings")
    require(isinstance(settings, dict))
    require(all(key in settings and (settings[key] is None or number(settings[key])) for key in ("size", "height", "wall", "edge", "rim")))
    require("curvature" not in design or (number(design["curvature"]) and 0 <= design["curvature"] <= 1))

    def corners(value, length):
        require(isinstance(value, list) and len(value) <= length and len(set(value)) == len(value))
        require(all(type(v) is int and 0 <= v < length for v in value))

    corners(design.get("cornerPoints", []), len(design["points"]))
    details = design.get("details")
    if details is not None:
        require(isinstance(details, dict) and details.get("mode") in ("outline", "combined", "stamp"))
        require(all(number(details.get(key)) for key in ("width", "setback", "relief")))
        paths = details.get("paths")
        require(isinstance(paths, list) and len(paths) <= 160)
        total = 0
        for path in paths:
            require(isinstance(path, dict) and type(path.get("closed")) is bool)
            points(path.get("points"), 3000)
            total += len(path["points"])
            corners(path.get("corners", []), len(path["points"]))
        require(total <= 3000)
    require(isinstance(document.get("sourceName"), str) and len(document["sourceName"]) <= 1024)
    require(isinstance(document.get("prompt"), str) and len(document["prompt"]) <= 20_000)
    editor = document.get("editor")
    require(isinstance(editor, dict) and editor.get("mode") in ("auto", "alpha", "dark", "light"))
    require(all(number(editor.get(key)) for key in ("threshold", "tolerance", "detailThreshold", "minimumLength")))
    require(all(type(editor.get(key)) is bool for key in ("editDetails", "preview")))
    if editor.get("raw") is not None:
        points(editor["raw"], 100_000)
    images = document.get("images")
    require(isinstance(images, list) and len(images) <= 3)
    seen = set()
    for image in images:
        require(isinstance(image, dict) and image.get("role") in ROLES)
        role = image["role"]
        require(role not in seen and image.get("path") == f"cutter/{role}.png")
        seen.add(role)
    return document
