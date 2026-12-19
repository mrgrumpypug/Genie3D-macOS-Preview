"""CPU correspondence evidence at original-photo detail scale.

Uses supplied camera estimates and rejects weak geometry rather than turning
photographic contrast into relief. Every derived patch keeps its source pair.
"""
from pathlib import Path
import json
import numpy as np
import trimesh
from scipy.spatial import Delaunay, QhullError
from genie3d_api.fusion_evidence import project


def foreground_features(gray,mask,maximum=2500,*,affine=False):
    """Spend the feature budget on foreground; preserve full-frame pixels.

    OpenCV SIFT applies nfeatures before its mask filter. A textured background
    can therefore exhaust a nominal foreground budget. Detect uncapped inside
    the bounded foreground ROI, filter by mask, then cap descriptor work.
    """
    import cv2
    if gray.ndim!=2 or mask.shape!=gray.shape:raise ValueError('Feature image/mask dimensions disagree')
    yy,xx=np.nonzero(mask)
    if not len(xx):return np.empty((0,2)),None
    x0,x1=max(0,int(xx.min())-8),min(gray.shape[1],int(xx.max())+9)
    y0,y1=max(0,int(yy.min())-8),min(gray.shape[0],int(yy.max())+9)
    crop=gray[y0:y1,x0:x1];selection=mask[y0:y1,x0:x1].astype(np.uint8)
    detector=cv2.SIFT_create(nfeatures=0)
    if affine:detector=cv2.AffineFeature_create(detector,2,0)
    points=detector.detect(crop,selection)
    points=sorted(points,key=lambda p:(-p.response,p.pt[1],p.pt[0]))[:maximum]
    if not points:return np.empty((0,2)),None
    # AffineFeature.compute concatenates descriptors by class_id/view without
    # reordering supplied keypoints. Keep those two outputs aligned explicitly.
    if affine:points.sort(key=lambda p:p.class_id)
    points,descriptors=detector.compute(crop,points)
    xy=np.array([p.pt for p in points],float).reshape(-1,2)
    xy+=np.array([x0,y0])
    return xy,descriptors


def triangulate_verified(xy_a, xy_b, k_a, k_b, e_a, e_b, max_error=2., min_angle=2.):
    import cv2
    if len(xy_a) == 0:
        return np.empty((0, 3)), np.zeros(0, bool), np.zeros(0)
    homogeneous = cv2.triangulatePoints(k_a @ e_a[:3], k_b @ e_b[:3],
                                       np.asarray(xy_a).T, np.asarray(xy_b).T).T
    divisor = homogeneous[:, 3:4]
    points = np.divide(homogeneous[:, :3], divisor, out=np.full((len(divisor),3), np.nan), where=abs(divisor)>1e-12)
    ua, za = project(points,k_a,e_a)
    ub, zb = project(points,k_b,e_b)
    ca, cb = -e_a[:3,:3].T @ e_a[:3,3], -e_b[:3,:3].T @ e_b[:3,3]
    ra, rb = points-ca, points-cb
    angle = np.degrees(np.arccos(np.clip(np.sum(ra*rb,axis=1)/
        np.maximum(np.linalg.norm(ra,axis=1)*np.linalg.norm(rb,axis=1),1e-12),-1,1)))
    error = np.maximum(np.linalg.norm(ua-xy_a,axis=1),np.linalg.norm(ub-xy_b,axis=1))
    valid = np.isfinite(points).all(1) & (za>0) & (zb>0) & (error<=max_error) & (angle>=min_angle)
    return points,valid,error


def photo_detail_evidence(image_paths, evidence, output_dir, check_cancel=lambda: None):
    import cv2
    from PIL import Image, ImageOps
    directory=Path(output_dir)
    h,w=evidence.depth.shape[1:]
    if evidence.pixel_transforms is None:
        return [], None, {'status':'unavailable','reason':'Original-pixel camera transforms missing'}
    features,quality=[],[]
    for i,path in enumerate(image_paths):
        check_cancel()
        with Image.open(path) as image:
            original=ImageOps.exif_transpose(image).convert('L')
            ow,oh=original.size
            scale=min(1.,2048/max(ow,oh))
            sw,sh=max(2,round(ow*scale)),max(2,round(oh*scale))
            gray=np.array(original.resize((sw,sh)))
        resize=np.diag([sw/ow,sh/oh,1.])
        original_k=np.linalg.inv(evidence.pixel_transforms[i]) @ evidence.intrinsics[i]
        k=resize @ original_k
        original_to_work=resize @ np.linalg.inv(evidence.pixel_transforms[i])
        mask=cv2.warpPerspective(evidence.masks[i].astype(np.uint8)*255,original_to_work,(sw,sh),flags=cv2.INTER_NEAREST)
        points,descriptors=foreground_features(gray,mask)
        lap=np.abs(cv2.Laplacian(gray.astype(np.float32)/255.,cv2.CV_32F))
        local=cv2.blur(lap,(9,9))
        q=np.clip(local/.025,.15,1.)
        # Original evidence coordinates remain explicit; no geometry from this map.
        q=cv2.warpPerspective(q,np.linalg.inv(original_to_work),(w,h),flags=cv2.INTER_LINEAR)
        quality.append(q)
        features.append((points,descriptors,k,original_to_work))
    patches,pairs=[],[]
    detail_views=set()
    matcher=cv2.BFMatcher()
    for a in range(len(features)):
        for b in range(a+1,len(features)):
            check_cancel()
            if evidence.source_ids[a]==evidence.source_ids[b]: continue
            if evidence.prior_assisted and (evidence.prior_assisted[a] or evidence.prior_assisted[b]): continue
            pa,da,ka,ta=features[a]
            pb,db,kb,tb=features[b]
            if da is None or db is None or min(len(da),len(db))<12: continue
            forward=matcher.knnMatch(da,db,k=2)
            backward=matcher.knnMatch(db,da,k=2)
            reverse={m.queryIdx:m.trainIdx for pair in backward if len(pair)==2 for m,n in [pair] if m.distance<.72*n.distance}
            matches=[m for pair in forward if len(pair)==2 for m,n in [pair]
                     if m.distance<.72*n.distance and reverse.get(m.trainIdx)==m.queryIdx]
            xa=np.array([pa[m.queryIdx] for m in matches]).reshape(-1,2)
            xb=np.array([pb[m.trainIdx] for m in matches]).reshape(-1,2)
            points,valid,error=triangulate_verified(xa,xb,ka,kb,evidence.extrinsics[a],evidence.extrinsics[b])
            # Coarse camera/depth disagreement signals misplaced detail; never force it.
            for i in (a,b):
                uv,z=project(points,evidence.intrinsics[i],evidence.extrinsics[i])
                xy=np.rint(np.nan_to_num(uv,nan=-1,posinf=-1,neginf=-1)).astype(int)
                inside=(xy[:,0]>=0)&(xy[:,0]<w)&(xy[:,1]>=0)&(xy[:,1]<h)
                ix=np.flatnonzero(inside & valid)
                depth=evidence.depth[i,xy[ix,1],xy[ix,0]]
                consistent=np.zeros(len(points),bool)
                consistent[ix]=evidence.masks[i,xy[ix,1],xy[ix,0]] & (depth>0) & (np.abs(z[ix]-depth)<.1*depth)
                valid &= consistent
            accepted=points[valid]
            info=dict(source_indices=[a,b],matches=len(matches),verified_points=int(valid.sum()),
                      median_reprojection_pixels=float(np.median(error[valid])) if valid.any() else None,
                      status='insufficient_geometry',coordinate_frame='DA3 world; calibrated original-photo pixels')
            pairs.append(info)
            if len(accepted)<24: continue
            coverage=[]
            for xy,k in ((xa[valid],ka),(xb[valid],kb)):
                area=float(cv2.contourArea(cv2.convexHull(xy.astype(np.float32))))
                coverage.append(area/max(4*k[0,2]*k[1,2],1))
            info['matched_coverage_fraction']=coverage
            if coverage[0]>.1 and coverage[0]>4*max(coverage[1],1e-6): detail_views.add(a)
            if coverage[1]>.1 and coverage[1]>4*max(coverage[0],1e-6): detail_views.add(b)
            try: faces=Delaunay(xa[valid]).simplices
            except QhullError: continue
            uv_edges=xa[valid][faces][:,[1,2,0]]-xa[valid][faces]
            lengths=np.linalg.norm(uv_edges,axis=2)
            limit=max(6.,float(np.median(lengths))*2.5)
            xyz=accepted[faces]
            world_edges=np.linalg.norm(xyz[:,[1,2,0]]-xyz,axis=2)
            faces=faces[(lengths.max(1)<limit)&(world_edges.max(1)<max(float(np.median(world_edges))*3,1e-9))]
            if len(faces)<16: continue
            patch=trimesh.Trimesh(accepted,faces,process=False)
            camera=-evidence.extrinsics[a,:3,:3].T@evidence.extrinsics[a,:3,3]
            reverse=np.sum(patch.face_normals*(camera-patch.triangles_center),axis=1)<0
            patch.faces[reverse]=patch.faces[reverse,::-1]
            patch.remove_unreferenced_vertices()
            name=f'detail-{a}-{b}.glb'
            patch.export(directory/name)
            info.update(status='registered_sparse_surface',path=name,faces=len(patch.faces),
                        limitation='Sparse feature triangulation; dense close-up stereo remains required for fine relief.')
            patches.append((patch,(a,b)))
    report=dict(status='complete',pairs=pairs,patch_count=len(patches),
                detail_view_indices=sorted(detail_views),
                matching_max_dimension=2048,confidence_note='Verified correspondence geometry, not a probability of accuracy')
    (directory/'photo-detail.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    np.savez_compressed(directory/'photo-quality.npz',quality=np.stack(quality))
    return patches,np.stack(quality),report
