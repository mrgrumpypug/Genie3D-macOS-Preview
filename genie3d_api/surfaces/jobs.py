"""Surface-only work shares normal hardware admission, cancellation and status."""
import json
from pathlib import Path
import threading


class SurfaceJob:
    def __init__(self,identity,directory,settings):
        self.job_id=identity;self.directory=Path(directory);self.settings=settings
        self.logs=[];self.progress=0.;self.error=None;self.output_path=None
        self.status='QUEUED';self.surface_report=None;self.material_report=None;self.reconstruction=None
        self.done=threading.Event();self.cancelled=threading.Event()
    def log(self,message):self.logs.append(str(message))
    def request_cancel(self):self.cancelled.set()
    def check_cancel(self):
        if self.cancelled.is_set():raise RuntimeError('Surface finish cancelled')
    def run(self):
        from genie3d_api import gen_runner
        from .document import load_mesh
        from .finish import finish_mesh
        try:
            self.status='RUNNING';self.check_cancel()
            gen_runner.release_generation_models()
            source=load_mesh((self.directory/'input.glb').read_bytes())
            self.progress=.1
            result,self.surface_report=finish_mesh(source,self.directory/'work',self.settings,
                log=self.log,check_cancel=self.check_cancel)
            self.check_cancel()
            target=self.directory.parent/f'{self.job_id}.glb'
            temporary=self.directory/'result.tmp.glb'
            result.export(temporary);temporary.replace(target)
            self.output_path=str(target);self.progress=1.;self.status='COMPLETED'
        except Exception as error:
            self.error=str(error);self.status='CANCELLED' if self.cancelled.is_set() else 'FAILED'
        finally:
            try:
                (self.directory/'job.json').write_text(json.dumps({'status':self.status,'error':self.error,
                    'surface_report':self.surface_report}),encoding='utf-8')
            finally:gen_runner.release_hardware_lock(self.job_id);self.done.set()


def submit(identity,directory,settings):
    from genie3d_api import gen_runner
    with gen_runner._hardware_state_lock:
        if not gen_runner.acquire_hardware_lock(identity):raise RuntimeError('Another generation is using the hardware')
        try:
            job=SurfaceJob(identity,directory,settings)
            with gen_runner._jobs_lock:gen_runner._jobs[identity]=job
            thread=threading.Thread(target=job.run,name=f'surface-{identity}',daemon=True)
            gen_runner._active_worker_thread=thread;thread.start();return job
        except Exception:gen_runner.release_hardware_lock(identity);raise
