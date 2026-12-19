"""Application integration: immutable source, isolated work, explicit acceptance."""
import json
from pathlib import Path

from .reconstruction import options
from .runtime import require_runtime


def finish_mesh(mesh, output_dir, settings=None, *, log=lambda _:None,check_cancel=lambda:None,evidence=None):
    import psutil
    import trimesh
    from genie3d_api.isolated_worker import run_isolated
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    original=root/'original.glb';mesh.export(original)
    report={'version':1,'requested':True,'executed':False,'accepted':False,'status':'rejected'}
    def guard():
        check_cancel()
    try:
        runtime=require_runtime();settings=options(settings);guard()
        report=run_isolated('genie3d_api.surfaces.reconstruction:rebuild',args=[str(original),str(root/'fit'),settings],
            python_executable=str(runtime['python']),timeout_s=600,log=log,check_cancel=guard,work_dir=root)
        guard()
        if report['accepted']:
            from .document import load_mesh
            result=load_mesh((root/'fit/proposal.glb').read_bytes())
            if evidence is not None:
                from genie3d_api.fusion_evidence import evaluate_mesh
                before=evaluate_mesh(mesh,evidence,resolution=128)
                after=evaluate_mesh(result,evidence,resolution=128)
                report['photographic_before'],report['photographic_after']=before,after
                if any(b['silhouette_iou']<a['silhouette_iou']-.005 or b['depth_residual']>a['depth_residual']*1.03+.001
                       for a,b in zip(before['views'],after['views'])):
                    report.update(accepted=False,status='rejected',reason='Surface finish worsened supported photographic evidence')
                    return mesh,report
            log('Surface finish: rebuilt surface and editable controls passed geometry checks')
            return result,report
        log('Surface finish: original retained — '+report.get('reason','proposal rejected'))
        return mesh,report
    except Exception as error:
        check_cancel()
        report.update(accepted=False,status='rejected',reason=str(error))
        log('Surface finish: original retained — '+str(error))
        return mesh,report
    finally:
        (root/'finish.json').write_text(json.dumps(report,indent=2),encoding='utf-8')


def validate_request(enabled,cadfit,settings=None):
    if enabled and cadfit:raise ValueError('Choose Surface finish or legacy CADFit, not both')
    normalized=options(settings)
    if enabled:require_runtime()
    return normalized
