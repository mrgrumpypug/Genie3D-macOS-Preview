"""Optional, bounded CADFit finishing; originals and rejected proposals survive."""
from pathlib import Path
import json
import math

ROOT = Path(__file__).resolve().parents[1]


def validate_fit(original, fitted, *, check_cancel=lambda: None):
    """Conservative topology/scale gate plus sampled exact surface distances.

    Sampling is a regression guard, not a guarantee of photographic fidelity.
    It deliberately includes vertices as well as surface samples for small details.
    """
    import numpy as np
    import trimesh
    if not fitted.is_volume or not fitted.is_watertight or not np.isfinite(fitted.vertices).all():
        raise ValueError('Fitted mesh is not a finite oriented closed volume')
    if len(original.split(only_watertight=False)) != len(fitted.split(only_watertight=False)):
        raise ValueError('Fitting changed the number of connected components')
    if original.euler_number != fitted.euler_number:
        raise ValueError('Fitting changed mesh holes or handles')
    scale = float(max(original.extents))
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError('Invalid original mesh scale')
    if np.max(np.abs(original.bounds - fitted.bounds)) > .005 * scale:
        raise ValueError('Fitting changed the bounding shape')
    volume_change = abs(fitted.volume / original.volume - 1)
    if volume_change > .02:
        raise ValueError('Fitting changed volume by more than 2%')
    distances = []
    for source, target in ((original, fitted), (fitted, original)):
        samples, _ = trimesh.sample.sample_surface(source, 8192, seed=0)
        indices = np.linspace(0, len(source.vertices)-1, min(8192, len(source.vertices)), dtype=int)
        points = np.vstack([samples, source.vertices[indices]])
        for start in range(0, len(points), 512):
            check_cancel()
            _, distance, _ = trimesh.proximity.closest_point(target, points[start:start+512])
            distances.extend(distance / scale)
    p95, maximum = float(np.percentile(distances, 95)), float(np.max(distances))
    if not np.isfinite(distances).all() or p95 > .002 or maximum > .005:
        raise ValueError('Fitting exceeded the detail-preservation distance limit')
    return dict(sampled_surface_p95=p95, sampled_surface_max=maximum, volume_change=volume_change,
                method='bidirectional sampled point-to-triangle distances including sampled vertices')


def finish_mesh(mesh, output_dir, *, log=lambda m: None, check_cancel=lambda: None, evidence=None):
    """Fit in a disposable CPU process, accepting only a bounded valid proposal."""
    import psutil
    import trimesh
    from genie3d_api.isolated_worker import run_isolated
    root = Path(output_dir).resolve()
    root.mkdir(parents=True, exist_ok=False)
    original = root / 'original.glb'
    mesh.export(original)
    report = dict(status='rejected', original='original.glb', accepted=False,
        requested=True, executed=False, worker_dispatch_attempted=False, execution='not_started')
    def guard():
        check_cancel()
    try:
        check_cancel()
        source = ROOT / 'output/experiments/cadfit-source'
        runtime = ROOT / 'output/experiments/cadfit-runtime/Scripts/python.exe'
        if not runtime.is_file() or not (source / 'UPSTREAM.json').is_file():
            raise RuntimeError('Local CADFit runtime/source unavailable; original retained')
        if not mesh.is_volume or not mesh.is_watertight:
            raise ValueError('CADFit requires an oriented closed mesh; original retained')
        guard()
        log('CADFit: fitting geometric structure before texturing (up to 10 minutes)')
        report.update(worker_dispatch_attempted=True, executed=None, execution='dispatched_completion_unconfirmed')
        fit = run_isolated('genie3d_api.fusion_cadfit:fit_mesh',
            args=[str(original), str(source), str(root / 'fit')], kwargs={'workers': 1, 'validate_output': True},
            python_executable=str(runtime), timeout_s=600, log=log, check_cancel=guard,
            work_dir=root)
        report.update(executed=True, execution='completed')
        guard()
        proposal = trimesh.load(root / 'fit/cadfit-restored.glb', force='mesh', process=False)
        # Exact proximity uses rtree in the CAD runtime, not the model runtime.
        report['geometry'] = fit['geometry_validation']
        if evidence is not None:
            from genie3d_api.fusion_evidence import evaluate_mesh, refinement_accepted
            before = evaluate_mesh(mesh, evidence, resolution=256)
            guard()
            after = evaluate_mesh(proposal, evidence, resolution=256)
            report['photographic_before'], report['photographic_after'] = before, after
            if not refinement_accepted(before, after):
                raise ValueError('CADFit did not improve supported photographic evidence')
        report.update(status='accepted', accepted=True, fit_status=fit.get('status'))
        log('CADFit: fitted surface passed geometry checks')
        return proposal, report
    except Exception as error:
        # Cancellation must propagate after the worker tree has been cleaned up.
        check_cancel()
        report['reason'] = str(error)
        log('CADFit: original retained — ' + str(error))
        return mesh, report
    finally:
        (root / 'finish.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
