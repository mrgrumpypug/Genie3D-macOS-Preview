"""Prior-assisted camera hypotheses. Never count recovered poses as independent support."""
import numpy as np
from PIL import Image
from scipy.optimize import minimize
from scipy.spatial.transform import Rotation
from genie3d_api.fusion_evidence import render_depth, EvidenceBundle, compute_support


def recover_weak_cameras(prior, evidence, check_cancel=lambda: None):
    recovered = EvidenceBundle(**{k: (v.copy() if hasattr(v, "copy") else v)
        for k, v in evidence.__dict__.items()})
    recovered.prior_assisted = list(evidence.prior_assisted or [False]*len(evidence.depth))
    center = prior.bounds.mean(0)
    radius = float(np.linalg.norm(prior.extents))
    reports = []
    for i in range(len(evidence.depth)):
        if evidence.support[i].any():
            continue
        check_cancel()
        h, w = evidence.depth[i].shape
        mask = np.asarray(Image.fromarray(evidence.masks[i]).resize((48, 48), Image.Resampling.NEAREST))
        k = evidence.intrinsics[i].copy()
        k[0] *= 48/w
        k[1] *= 48/h
        def score(e, intrinsic=k):
            silhouette = render_depth(prior, intrinsic, e, (48, 48)) > 0
            return 1-np.count_nonzero(silhouette & mask)/max(1, np.count_nonzero(silhouette | mask))
        original = score(evidence.extrinsics[i])
        best = (original, evidence.extrinsics[i].copy())
        for elevation in (-20, 15, 45):
            for angle in np.linspace(0, 2*np.pi, 24, endpoint=False):
                check_cancel()
                el = np.deg2rad(elevation)
                position = center+radius*1.6*np.array([np.sin(angle)*np.cos(el), np.sin(el), np.cos(angle)*np.cos(el)])
                forward = center-position
                forward /= np.linalg.norm(forward)
                right = np.cross(forward, [0, 1, 0])
                right /= max(np.linalg.norm(right), 1e-9)
                rotation = np.stack([right, np.cross(forward, right), forward])
                e = np.column_stack([rotation, -rotation@position])
                value = score(e)
                if value < best[0]:
                    best = value, e
        initial = np.r_[Rotation.from_matrix(best[1][:3, :3]).as_rotvec(), best[1][:3, 3], 0.]
        def unpack(params):
            e = np.column_stack([Rotation.from_rotvec(params[:3]).as_matrix(), params[3:6]])
            intrinsic = k.copy()
            intrinsic[0, 0] *= np.exp(params[6])
            intrinsic[1, 1] *= np.exp(params[6])
            return e, intrinsic
        def objective(params):
            check_cancel()
            e, intrinsic = unpack(params)
            return score(e, intrinsic)
        bounds = [(x-.3, x+.3) for x in initial[:3]]+[(x-radius*.2, x+radius*.2) for x in initial[3:6]]+[(-.25, .25)]
        optimum = minimize(objective, initial, method="Powell", bounds=bounds, options={"maxiter": 8, "maxfev": 200})
        e, intrinsic = unpack(optimum.x)
        accepted = optimum.fun < original-.01 and optimum.fun <= .2
        if accepted:
            recovered.extrinsics[i] = e if recovered.extrinsics.shape[1] == 3 else np.vstack([e, [0, 0, 0, 1]])
            intrinsic[0] *= w/48
            intrinsic[1] *= h/48
            recovered.intrinsics[i] = intrinsic
            recovered.prior_assisted[i] = True
        reports.append(dict(source_id=evidence.source_ids[i], before_iou=1-original,
                            proposal_iou=float(1-optimum.fun), accepted=bool(accepted), prior_assisted=bool(accepted)))
    return compute_support(recovered), reports
