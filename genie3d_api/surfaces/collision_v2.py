"""Collision-aware local backtracking of unsupported geometric fairing."""
import json
from pathlib import Path
import numpy as np
from .features_v2 import orientation_safe_target
from .validity_v2 import audit_mesh
from .validity_v2 import audit
from copy import deepcopy


def affected_faces(audit):
    ids=set(audit['self_intersecting_faces'])
    for key in ('coplanar_overlap_pairs','shared_edge_foldover_pairs'):
        for a,b in audit[key]:ids.add(a);ids.add(b)
    return sorted(ids)


def safe_fairing(source,target,output_dir,*,check_cancel=lambda:None):
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    baseline=audit_mesh(source,root/'source',check_cancel=check_cancel)
    if not baseline['no_detected_defects']:raise ValueError('Analysis proxy is not collision-free; fairing cannot certify a correction')
    current=target.copy();history=[];reduced=set();pairs=source.face_adjacency;original=np.asarray(source.vertices)
    for step in range(13):
        check_cancel();result=audit_mesh(current,root/f'step-{step}',check_cancel=check_cancel)
        ids=affected_faces(result);history.append(dict(step=step,intersecting_faces=len(ids),degenerate_faces=result['degenerate_face_count']))
        if result['no_detected_defects']:
            report=dict(status='passed',iterations=history,reduced_vertices=len(reduced),source_topology_preserved=True,
                policy='Only unsupported fairing is damped; no source face removal, welding or hole filling')
            (root/'report.json').write_text(json.dumps(report,indent=2));return current,report
        if result['degenerate_face_count'] or not ids:break
        region=np.zeros(len(source.faces),bool);region[ids]=True
        touching=region[pairs].any(axis=1);region[pairs[touching].ravel()]=True
        vertices=np.unique(source.faces[region]);reduced.update(vertices.tolist())
        delta=np.asarray(current.vertices)-original
        delta[vertices]*=.5 if step<8 else 0.
        points,_=orientation_safe_target(source,original+delta,check_cancel=check_cancel)
        current.vertices=points
    (root/'report.json').write_text(json.dumps(dict(status='failed',iterations=history),indent=2))
    raise ValueError('Geometric fairing cannot avoid new intersections within the bounded local correction pass')


def safe_fit_step(current,proposed,basis,output_dir,*,check_cancel=lambda:None):
    """Commit only a collision-free limit surface; cage geometry is not the test."""
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    points=np.asarray(current['points']);delta=np.asarray(proposed['points'])-points
    scales=np.ones(len(points));history=[];r=basis['resolution'];samples=(r+1)**2
    candidate=deepcopy(proposed)
    for step in range(10):
        check_cancel();candidate['points']=(points+delta*scales[:,None]).tolist()
        result=audit(candidate,basis,root/f'step-{step}',check_cancel=check_cancel)
        bad=affected_faces(result);history.append(dict(step=step,intersecting_faces=len(bad),degenerate_faces=result['degenerate_face_count']))
        if result['no_detected_defects']:
            return candidate,dict(status='accepted-step',checks=history,reduced_controls=int((scales<1).sum()),frozen_controls=int((scales==0).sum()),minimum_scale=float(scales.min()))
        if not bad:scales*=.5;continue
        # Dense triangle ordering is canonical per control face, also after
        # topological seam stitching. Roll back every supporting stencil control,
        # including neighbors whose influence extends into the collided region.
        controls=[]
        for face in np.unique(np.asarray(bad)//(2*r*r)):
            lo=int(basis['offsets'][face*samples]);hi=int(basis['offsets'][(face+1)*samples]);controls.extend(basis['indices'][lo:hi])
        ids=np.unique(controls)
        if step<6:scales[ids]*=.5
        else:
            # A thin region may admit no representable nonzero update. Hold its
            # complete stencil support at the last valid shape, then re-audit
            # the entire mixed surface so safe detail updates elsewhere survive.
            scales[ids]=0.
    return deepcopy(current),dict(status='rolled-back-step',checks=history,reduced_controls=int((scales<1).sum()),
        reason='No collision-free candidate within bounded line search; retain last validated limit surface')
