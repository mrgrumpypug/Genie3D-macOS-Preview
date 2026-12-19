"""Material-only jobs use the same reservation, status, cancellation and download contract."""
from __future__ import annotations

import json
from pathlib import Path
import threading


class MaterialJob:
    def __init__(self, job_id, directory, action, options):
        self.job_id, self.directory = job_id, Path(directory)
        self.action, self.options = action, options
        self.logs, self.progress = [], 0.
        self.error, self.output_path, self.material_report, self.reconstruction = None, None, None, None
        self.status = 'QUEUED'
        self.done, self.cancelled = threading.Event(), threading.Event()

    def request_cancel(self):
        self.cancelled.set()

    def check_cancel(self):
        if self.cancelled.is_set():
            raise RuntimeError('Material operation cancelled')

    def log(self, message):
        self.logs.append(str(message))

    def run(self):
        from genie3d_api import gen_runner
        import trimesh
        from .reconstruction import load_surface, reconstruct, revise
        try:
            self.status = 'RUNNING'
            self.check_cancel()
            mesh = load_surface(trimesh.load(self.directory / 'input.glb', process=False))
            if self.action == 'reconstruct':
                gen_runner.release_generation_models()
                from genie3d_api.segmentation import purge_all_segmentation_vram
                purge_all_segmentation_vram()
                options = dict(self.options)
                source_job = options.pop('source_job', '')
                use_fusion_sources = options.pop('use_fusion_sources', False)
                if use_fusion_sources:
                    from .fusion_observations import fusion_source_state, prepare_fusion_observations
                    state_path = fusion_source_state(mesh, self.directory.parent, source_job)
                    options['calibrated_sources'] = prepare_fusion_observations(state_path,
                        self.directory / 'observations')
                    self.log(f'Reusing {len(options["calibrated_sources"])} saved Fusion views; geometry is unchanged.')
                recovered_normals = False
                if source_job:
                    from .reconstruction import recover_checkpoint_normals
                    checkpoint = self.directory.parent / f'{source_job}-materials' / 'before-materials.glb'
                    if checkpoint.is_file():
                        recovered_normals = recover_checkpoint_normals(mesh, checkpoint)
                        if recovered_normals:
                            self.log('Original pre-material surface matched; smooth normals recovered.')
                result, report = reconstruct(mesh, self.directory / 'reference.png', self.directory,
                    log=self.log, check_cancel=self.check_cancel,
                    progress=lambda v: setattr(self, 'progress', min(.97, v)), **options)
                report['checkpoint_normals_recovered'] = recovered_normals
                if use_fusion_sources:
                    report['fusion_source_job'] = source_job
            else:
                from PIL import Image
                import numpy as np
                mask = self.directory / 'regions.png'
                result, metadata = revise(mesh, self.options['changes'],
                    reference_regions=np.asarray(Image.open(mask)) if mask.exists() else None,
                    surface_strokes=self.options.get('surface_strokes'),
                    rebuild_topology=bool(self.options.get('rebuild_topology', False)))
                report = {'quality': metadata['quality'], 'revision': metadata['revision'],
                          'version': metadata['version'],
                          'topology_rebuilt': bool(metadata.get('topology_rebuilt', False))}
            self.check_cancel()
            destination = self.directory.parent / f'{self.job_id}.glb'
            temporary = self.directory / 'result.tmp.glb'
            result.export(temporary)
            self.check_cancel()
            temporary.replace(destination)
            self.material_report = {'semantic_materials': {'applied': True, 'execution_mode': 'reference_reconstruction',
                'quality': report['quality'], 'diagnostics': report}}
            self.output_path = str(destination)
            self.progress, self.status = 1., 'COMPLETED'
            self.log('Material proposal ready for review.')
        except Exception as error:
            self.error = str(error)
            self.status = 'CANCELLED' if self.cancelled.is_set() else 'FAILED'
            self.log(self.error)
        finally:
            try:
                (self.directory / 'job.json').write_text(json.dumps({'job_id': self.job_id, 'status': self.status,
                    'error': self.error, 'material_report': self.material_report}, indent=2), encoding='utf-8')
            finally:
                gen_runner.release_hardware_lock(self.job_id)
                self.done.set()


def submit(job_id, directory, action, options):
    from genie3d_api import gen_runner
    if action == 'reconstruct':
        from .supermat_runtime import inspect_installation
        if inspect_installation() is None:
            raise RuntimeError('Pinned SuperMat reconstruction backend is not installed')
    # Registration and ownership changes share the generation module's lock.
    with gen_runner._hardware_state_lock:
        if not gen_runner.acquire_hardware_lock(job_id):
            raise RuntimeError('Another generation is already using the hardware')
        try:
            job = MaterialJob(job_id, directory, action, options)
            with gen_runner._jobs_lock:
                gen_runner._jobs[job_id] = job
            worker = threading.Thread(target=job.run, name=f'materials-{job_id}', daemon=True)
            gen_runner._active_worker_thread = worker
            worker.start()
            return job
        except Exception:
            gen_runner.release_hardware_lock(job_id)
            raise
