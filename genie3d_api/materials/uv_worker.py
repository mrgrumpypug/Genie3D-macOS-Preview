"""Disposable CPU UV unwrap; native xatlas cannot poll Python cancellation.

Only the coordinator owns the worker. Timeout/cancel reaps that worker through
the existing isolated-worker Windows job, leaving the application's job alone.
"""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import time

import numpy as np


def unwrap(*, input_path, output_path, log, check_cancel, chart_face_budget=None, resolution=0, **_):
    import xatlas

    with np.load(input_path, allow_pickle=False) as data:
        vertices = data['vertices']
        faces = data['faces']
    check_cancel()
    log(f"[Local PBR] xatlas started: {len(vertices)} vertices, {len(faces)} faces.")
    if chart_face_budget is None:
        mapping, out_faces, uv = xatlas.parametrize(vertices, faces)
    else:
        # Dense smooth surfaces otherwise grow enormous LSCM charts. Bound chart
        # area (not geometry density), preserving every original triangle.
        area = 0.
        for offset in range(0, len(faces), 32768):
            triangle = vertices[faces[offset:offset+32768]]
            area += float(np.linalg.norm(np.cross(triangle[:, 1]-triangle[:, 0],
                                                 triangle[:, 2]-triangle[:, 0]), axis=1).sum()/2)
        chart = xatlas.ChartOptions()
        chart.max_chart_area = area/max(1, np.ceil(len(faces)/chart_face_budget))
        pack = xatlas.PackOptions()
        pack.resolution, pack.padding = resolution, 2
        atlas = xatlas.Atlas()
        log('[Materials] Building bounded-area UV charts; all source triangles retained.')
        atlas.add_mesh(vertices, faces)
        atlas.generate(chart_options=chart, pack_options=pack)
        mapping, out_faces, uv = atlas[0]
    check_cancel()
    np.savez(output_path, mapping=mapping, faces=out_faces, uv=uv)
    return {'vertices': len(mapping), 'faces': len(out_faces)}


def parameterize(vertices, faces, *, log=lambda _m: None,
                 check_cancel=lambda: None, timeout_s=120.0, chart_face_budget=None, resolution=0):
    """Bound native unwrap time without reducing geometry or changing quality."""
    from genie3d_api.isolated_worker import run_isolated

    if not np.isfinite(timeout_s) or timeout_s <= 0:
        raise ValueError('UV unwrap timeout must be finite and positive')
    check_cancel()
    started = time.monotonic()
    last_message = started

    def poll():
        nonlocal last_message
        check_cancel()
        now = time.monotonic()
        if now - last_message >= 5:
            log(f"[Local PBR] UV unwrap still running ({now - started:.0f}s; limit {timeout_s:g}s).")
            last_message = now

    with tempfile.TemporaryDirectory(prefix='genie-pbr-uv-') as directory:
        root = Path(directory)
        input_path, output_path = root / 'input.npz', root / 'uv.npz'
        np.savez(input_path, vertices=np.asarray(vertices, dtype=np.float32),
                 faces=np.asarray(faces, dtype=np.uint32))
        log(f"[Local PBR] UV unwrap: {len(faces)} faces; {timeout_s:g}s limit, cancellable worker.")
        try:
            run_isolated('genie3d_api.materials.uv_worker:unwrap',
                         kwargs={'input_path': str(input_path), 'output_path': str(output_path),
                                 'chart_face_budget': chart_face_budget, 'resolution': resolution},
                         work_dir=root, timeout_s=timeout_s, log=log, check_cancel=poll,
                         python_executable=sys.executable)
        except RuntimeError as error:
            if str(error) == 'Isolated model job timed out.':
                raise RuntimeError(f'UV unwrap timed out after {timeout_s:g}s; optional local PBR skipped') from error
            raise
        check_cancel()
        with np.load(output_path, allow_pickle=False) as result:
            mapping, out_faces, uv = (result[key].copy() for key in ('mapping', 'faces', 'uv'))
        # Native output must preserve input triangles exactly through its seam map.
        if (mapping.ndim != 1 or not np.issubdtype(mapping.dtype, np.integer)
                or np.any(mapping < 0) or np.any(mapping >= len(vertices))
                or out_faces.shape != np.shape(faces)
                or not np.issubdtype(out_faces.dtype, np.integer)
                or np.any(out_faces < 0) or np.any(out_faces >= len(mapping))
                or uv.shape != (len(mapping), 2) or not np.all(np.isfinite(uv))
                or np.any(uv < 0) or np.any(uv > 1)
                or not np.array_equal(mapping[out_faces], faces)):
            raise ValueError('UV unwrap returned invalid or changed geometry')
        log(f"[Local PBR] UV unwrap complete in {time.monotonic() - started:.1f}s.")
        return mapping, out_faces, uv
