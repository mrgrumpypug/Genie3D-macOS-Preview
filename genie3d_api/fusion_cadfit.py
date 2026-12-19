"""Optional mesh-only CADFit adapter. Import only in its isolated experiment runtime."""
from __future__ import annotations
import hashlib
import json
import os
import shutil
from pathlib import Path
import sys
import time


def _compatible_source(source, destination, upstream):
    """Keep the pinned checkout intact; record explicit compatibility edits.

    Windows lacks SIGALRM. There the parent isolated worker supplies the total
    process-tree deadline; per-operation POSIX deadlines are unavailable.
    """
    destination.mkdir()
    changes = {}
    for name in upstream['files']:
        shutil.copy2(source/name, destination/name)
        if name not in ('greedy_search.py', 'extract_sketches.py', 'extract_planar_contours.py', 'cadquery_ops.py'):
            continue
        path = destination/name
        code = path.read_text(encoding='utf-8')
        if name == 'greedy_search.py':
            code = code.replace('signal.signal(signal.SIGALRM, timeout_handler)',
                'signal.signal(signal.SIGALRM, timeout_handler) if hasattr(signal, "SIGALRM") else None')
            for seconds in (0, 30, 300):
                code = code.replace(f'signal.alarm({seconds})',
                    f'signal.alarm({seconds}) if hasattr(signal, "SIGALRM") else None')
            old = '    with mp.Pool(max(1, num_workers)) as pool:\n        results = pool.map(_evaluate_operation_worker, eval_args)'
            new = '''    if num_workers == 1:
        results = []
        for arguments in eval_args:
            result = _evaluate_operation_worker(arguments)
            results.append(result)
            if result is not None and result.get('iou', 0) >= 0.995:
                print('Bounded regional fit reached IoU >= 0.995; retaining this proposal for detail review.')
                break
    else:
        with mp.Pool(max(1, num_workers)) as pool:
            results = pool.map(_evaluate_operation_worker, eval_args)'''
            if old not in code:
                raise ValueError('Pinned CADFit evaluation loop changed; compatibility patch needs review')
            code = code.replace(old,new)
        elif name == 'extract_sketches.py':
            # Current trimesh entities require their parent path's vertices.
            code = code.replace('ent.discrete()', 'ent.discrete(planar.vertices)')
        elif name == 'extract_planar_contours.py':
            # This upstream stage ignores CADFIT_INNER_WORKERS and defaults to
            # thirty processes, exhausting laptop RAM before fitting begins.
            code = code.replace("'--num-workers', type=int, default=30",
                                "'--num-workers', type=int, default=1")
        else:
            # Generated Python must quote Windows paths as literals, including
            # backslashes and apostrophes. This does not change geometry fitting.
            code = code.replace("'{output_stl_path}'", "{output_stl_path!r}")
            code = code.replace("print('Successfully revolved and exported to {output_stl_path}')",
                "print({('Successfully revolved and exported to ' + output_stl_path)!r})")
            code = code.replace("print('Successfully exported 1 solid to {output_stl_path}')",
                "print({('Successfully exported 1 solid to ' + output_stl_path)!r})")
        path.write_text(code, encoding='utf-8')
        changes[name] = dict(upstream_sha256=upstream['files'][name],
                            patched_sha256=hashlib.sha256(path.read_bytes()).hexdigest())
    (destination/'COMPATIBILITY.json').write_text(json.dumps(changes, indent=2), encoding='utf-8')
    return changes


def prepare_resume(previous_dir, destination, report):
    """Copy validated fitting intermediates; never mutate a previous experiment."""
    previous, destination=Path(previous_dir).resolve(),Path(destination)
    saved=json.loads((previous/'experiment.json').read_text(encoding='utf-8'))
    for key in ('input_sha256','upstream_revision','seed','normalization'):
        if saved.get(key)!=report.get(key):
            raise ValueError('CADFit resume mismatch: '+key)
    # Fitting/export compatibility may change; extraction/analysis must match.
    saved_patches=saved.get('compatibility_patches',{})
    current_patches=report.get('compatibility_patches',{})
    for name in set(saved_patches)|set(current_patches):
        if name not in ('cadquery_ops.py','greedy_search.py') and saved_patches.get(name)!=current_patches.get(name):
            raise ValueError('CADFit resume analysis compatibility mismatch: '+name)
    if saved.get('filter_sketches') is not False:
        raise ValueError('CADFit resume requires the same unfiltered mesh-only analysis')
    source=previous/'cadfit/input'
    required=['loops_split.json','loops_split_revolve.json',
        'translation_analysis/translation_analysis_summary.json',
        'revolve_analysis/revolve_analysis_summary.json']
    for name in required:
        path=source/name
        if not path.is_file(): raise ValueError('Missing CADFit resume artifact: '+name)
        json.loads(path.read_text(encoding='utf-8'))
    names=['loops_split.json','loops_split_revolve.json']
    for stage in ('translation_analysis','revolve_analysis'):
        names.extend(str(p.relative_to(source)) for p in sorted((source/stage).glob('*.json')))
    if (source/'decimated_input.stl').is_file(): names.append('decimated_input.stl')
    else:
        # No decimation means the preserved STL must still match the current export.
        if (previous/'input.stl').read_bytes()!=(destination.parents[1]/'input.stl').read_bytes():
            raise ValueError('CADFit resume input STL changed')
    hashes={}
    destination.mkdir(parents=True,exist_ok=True)
    for name in names:
        path=source/name
        if not path.resolve().is_relative_to(source.resolve()): raise ValueError('CADFit resume path escapes stage directory')
        target=destination/name
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(path,target)
        hashes[name]=hashlib.sha256(target.read_bytes()).hexdigest()
    return dict(stage='greedy fitting',files=hashes,source_experiment=previous.name,
                note='Revision/input/parameters checked; copied stage hashes recorded for this immutable retry.')


def fit_mesh(mesh_path, source_dir, output_dir, *, seed=0, workers=1, resume_from=None, validate_output=False,
             log=lambda m: None, progress=lambda v: None, check_cancel=lambda: None):
    root, source = Path(output_dir).resolve(), Path(source_dir).resolve()
    root.mkdir(parents=True, exist_ok=False)
    os.chdir(root)  # Keep upstream scratch exports inside this immutable experiment.
    cache = root/'cache'
    cache.mkdir()
    for key, value in {'MPLBACKEND': 'Agg', 'MPLCONFIGDIR': str(cache), 'XDG_CACHE_HOME': str(cache),
                       'CADFIT_INNER_WORKERS': str(max(1, min(int(workers), 2))), 'CADFIT_SEED': str(seed),
                       'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1', 'MKL_NUM_THREADS': '1',
                       'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1', 'CUDA_VISIBLE_DEVICES': ''}.items():
        os.environ[key] = value
    import numpy as np
    import trimesh
    from scipy.spatial import cKDTree
    from genie3d_api.fusion_resources import ResourceMonitor
    upstream = json.loads((source/'UPSTREAM.json').read_text())
    for name, expected in upstream['files'].items():
        if hashlib.sha256((source/name).read_bytes()).hexdigest() != expected:
            raise ValueError('CADFit source differs from the recorded revision: '+name)
    compatible = root/'compatible-source'
    patches = _compatible_source(source, compatible, upstream)
    mesh = trimesh.load(mesh_path, force='mesh', process=False)
    if not mesh.is_watertight or not mesh.is_volume:
        raise ValueError('CADFit input must be a validated oriented watertight mesh; original preserved.')
    mesh.export(root/'input-reference.glb')
    mesh.export(root/'input.stl')
    center, scale = mesh.bounds.mean(0), float(max(mesh.extents))/2
    report = dict(status='running', upstream_revision=upstream['revision'], seed=seed,
                  mesh_only=True, workers=int(workers), filter_sketches=False, max_iterations=1, compatibility_patches=patches,
                  windows_timeout='Parent process-tree deadline only; no per-operation SIGALRM',
                  input_sha256=hashlib.sha256(Path(mesh_path).read_bytes()).hexdigest(),
                  input_vertices=len(mesh.vertices), input_faces=len(mesh.faces),
                  normalization=dict(center=center.tolist(), scale=scale),
                  note='Original mesh preserved. Upstream may create a separate 30000-face fitting proxy; no external smoothing applied.')
    def save():
        (root/'experiment.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    save()
    started = time.perf_counter()
    monitor = ResourceMonitor().start()
    try:
        check_cancel()
        sys.path.insert(0, str(compatible))
        # Upstream imports matplotlib/expat before the CAD kernel for Windows DLL compatibility.
        import run_pipeline
        if resume_from:
            folder=root/'cadfit/input'
            report['resume']=prepare_resume(resume_from,folder,report)
            save()
            proxy=folder/'decimated_input.stl'
            if proxy.is_file():
                run_pipeline._decimate_input_if_needed=lambda *_args,**_kwargs: str(proxy)
            def resume_analysis(stl_path, output_folder, normalize=True, **_kwargs):
                check_cancel()
                log('Resuming CADFit greedy fitting from validated translation/revolve artifacts')
                command=[sys.executable,str(compatible/'greedy_search.py'),str(folder/'loops_split.json'),
                    str(folder/'loops_split_revolve.json'),stl_path,str(folder/'translation_analysis'),
                    str(folder/'revolve_analysis'),'--output-folder',output_folder,'--num-workers','1']
                if normalize: command.append('--normalize')
                return run_pipeline.run_command(command,'Resumed greedy fitting',timeout=600)
            run_pipeline.run_analysis_steps=resume_analysis
        log(f'CADFit mesh-only optimization; {workers} CPU worker(s), no model inference')
        run_pipeline.process_single_stl(str(root/'input.stl'), folder_name=str(root/'cadfit'),
            max_iterations=1, keep_history=True, filter_sketches=False, apply_fillet_chamfer=False)
        check_cancel()
        folder = root/'cadfit/input'
        stl = folder/'best_greedy_parallel_iterative.stl'
        program = folder/'best_greedy_parallel_iterative.py'
        metrics = folder/'final_iou.json'
        # Upstream can return without raising when a subprocess fails.
        if not all(p.is_file() for p in (stl, program, metrics)):
            raise RuntimeError('CADFit returned without all final STL/program/IoU artifacts; see preserved stage log.')
        result = trimesh.load(stl, force='mesh')
        result.apply_scale(scale)
        result.apply_translation(center)
        result.export(root/'cadfit-restored.glb')
        a, _ = trimesh.sample.sample_surface(mesh, 20000, seed=seed)
        b, _ = trimesh.sample.sample_surface(result, 20000, seed=seed)
        ab = cKDTree(b).query(a)[0]
        ba = cKDTree(a).query(b)[0]
        edge_counts = np.bincount(result.edges_unique_inverse)
        report.update(status='completed_pending_geometry_review', upstream_metrics=json.loads(metrics.read_text()),
            restored_watertight=bool(result.is_watertight), restored_volume=bool(result.is_volume),
            boundary_edges=int(np.count_nonzero(edge_counts == 1)), nonmanifold_edges=int(np.count_nonzero(edge_counts > 2)),
            normalized_sampled_chamfer=float((ab.mean()+ba.mean())/(4*scale)),
            normalized_sampled_p95=float(max(np.percentile(ab, 95), np.percentile(ba, 95))/(2*scale)),
            distance_method='symmetric nearest sampled surface points, 20000 each; approximation, not exact surface distance',
            automatically_accepted=False)
        if validate_output:
            from genie3d_api.cadfit_finish import validate_fit
            report['geometry_validation'] = validate_fit(mesh, result, check_cancel=check_cancel)
        progress(1.)
    except BaseException as error:
        report.update(status='failed', error_type=type(error).__name__, error=str(error))
        raise
    finally:
        report['seconds'] = round(time.perf_counter()-started, 3)
        report['resources'] = monitor.finish()
        save()
    return report
