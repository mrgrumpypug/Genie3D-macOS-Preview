"""Independent photographic camera checks, without changing cameras or geometry."""
import numpy as np
from genie3d_api.fusion_evidence import project
from genie3d_api.fusion_photo_detail import foreground_features,triangulate_verified


def camera_frame_change(old_extrinsic,new_extrinsic):
    """Rigid world transform preserving a surface's conditioning-camera pixels/z."""
    cameras=[]
    for extrinsic in (old_extrinsic,new_extrinsic):
        extrinsic=np.asarray(extrinsic,float)
        if extrinsic.shape not in ((3,4),(4,4)) or not np.isfinite(extrinsic).all():
            raise ValueError('Expected a finite world-to-camera matrix')
        camera=np.eye(4);camera[:3]=extrinsic[:3]
        if extrinsic.shape==(4,4) and not np.allclose(extrinsic[3],[0,0,0,1]):
            raise ValueError('Invalid homogeneous camera row')
        rotation=camera[:3,:3]
        if not np.allclose(rotation@rotation.T,np.eye(3),rtol=0,atol=1e-5) or not np.isclose(np.linalg.det(rotation),1,rtol=0,atol=1e-5):
            raise ValueError('Camera rotation must be proper orthonormal')
        cameras.append(camera)
    return np.linalg.inv(cameras[1])@cameras[0]


def predicted_fundamental(k_a,k_b,e_a,e_b):
    rotation=e_b[:3,:3]@e_a[:3,:3].T
    translation=e_b[:3,3]-rotation@e_a[:3,3]
    x,y,z=translation
    cross=np.array([[0,-z,y],[z,0,-x],[-y,x,0]])
    result=np.linalg.inv(k_b).T@cross@rotation@np.linalg.inv(k_a)
    norm=np.linalg.norm(result)
    return result/norm if norm>1e-12 else None


def epipolar_pixels(xa,xb,fundamental):
    a=np.c_[xa,np.ones(len(xa))];b=np.c_[xb,np.ones(len(xb))]
    left=a@fundamental.T;right=b@fundamental
    numerator=np.abs(np.sum(b*left,axis=1))
    denominator=np.sqrt(np.sum(left[:,:2]**2,axis=1)+np.sum(right[:,:2]**2,axis=1))
    return np.divide(numerator,denominator,out=np.full(len(a),np.inf),where=denominator>1e-12)


def depth_camera_points(xy,k_work,k_depth,depth,mask):
    """Backproject sampled depth without conflating the two pixel frames."""
    from scipy.ndimage import map_coordinates
    rays=np.c_[xy,np.ones(len(xy))]@np.linalg.inv(k_work).T
    uv=rays@k_depth.T;uv=uv[:,:2]/uv[:,2:3]
    h,w=depth.shape
    inside=np.isfinite(uv).all(1)&(uv[:,0]>=0)&(uv[:,0]<=w-1)&(uv[:,1]>=0)&(uv[:,1]<=h-1)
    coordinates=np.nan_to_num(uv[:,::-1].T,nan=-1,posinf=-1,neginf=-1)
    sampled=map_coordinates(depth,coordinates,order=1,mode='constant',cval=0)
    selected=map_coordinates(mask.astype(np.uint8),coordinates,order=0,mode='constant',cval=0)>0
    valid=inside&selected&np.isfinite(sampled)&(sampled>0)
    return rays*sampled[:,None],valid


def depth_pose_proposal(xa,xb,ka,kb,ea,eb,depth_a,mask_a,depth_b,mask_b,depth_ka,depth_kb):
    """Diagnostic PnP hypothesis, never an automatically applicable correction.

    The source camera fixes the gauge. Source predicted depths supply scale,
    so held-out image agreement alone cannot certify reconstructed depth.
    """
    import cv2
    points,valid=depth_camera_points(xa,ka,depth_ka,depth_a,mask_a)
    ids=np.flatnonzero(valid)
    result=dict(status='insufficient_tracks',accepted=False,live_promoted=False,
                valid_depth_tracks=len(ids),limitation='Source depth supplies an uncalibrated scale; pairwise pose is not global calibration.')
    if len(ids)<48:return result
    # Interleave spatially ordered points so both sets span the photographed region.
    ordered=ids[np.lexsort((xa[ids,0],xa[ids,1]))]
    held=ordered[::4];train=np.delete(ordered,np.arange(0,len(ordered),4))
    singular=np.linalg.svd(points[train]-points[train].mean(0),compute_uv=False)
    rank_ratio=float(singular[-1]/max(singular[0],1e-12))
    relative=eb[:3,:3]@ea[:3,:3].T
    translation=eb[:3,3]-relative@ea[:3,3]
    initial=np.c_[relative,translation]
    before,z_before=project(points[held],kb,initial)
    before_error=np.linalg.norm(before-xb[held],axis=1)
    success,rvec,tvec,inliers=cv2.solvePnPRansac(points[train],xb[train],kb,None,
        iterationsCount=2000,reprojectionError=2.,confidence=.999,flags=cv2.SOLVEPNP_EPNP)
    result.update(training_tracks=len(train),held_out_tracks=len(held),source_depth_rank_ratio=rank_ratio,
                  before_held_out_pixels_percentiles=np.percentile(before_error,[50,95]).tolist())
    if not success or inliers is None or len(inliers)<24:
        result['status']='pose_not_supported';return result
    selected=train[inliers.ravel()]
    rvec,tvec=cv2.solvePnPRefineLM(points[selected],xb[selected],kb,None,rvec,tvec)
    rotation,_=cv2.Rodrigues(rvec);proposal=np.c_[rotation,tvec.ravel()]
    after,z_after=project(points[held],kb,proposal)
    after_error=np.linalg.norm(after-xb[held],axis=1)
    target_points,target_valid=depth_camera_points(xb[held],kb,depth_kb,depth_b,mask_b)
    target_z=target_points[:,2]
    depth_relative=np.abs(z_after-target_z)/np.maximum(target_z,1e-12)
    observed=target_valid&(z_after>0)
    held_supported=(after_error<=2.)&(z_after>0)
    world=np.eye(4);world[:3]=proposal
    source=np.eye(4);source[:3]=ea[:3]
    image_pass=held_supported.mean()>=.8 and np.percentile(after_error,95)<=2.
    depth_pass=observed.sum()>=12 and np.mean(depth_relative[observed]<=.1)>=.8
    # A planar/repeated patch cannot establish a whole-object correction.
    nonplanar=rank_ratio>=.01
    result.update(status='diagnostic_pose_supported' if image_pass and depth_pass and nonplanar else 'pose_requires_more_evidence',
        training_inliers=len(selected),held_out_supported=int(held_supported.sum()),
        after_held_out_pixels_percentiles=np.percentile(after_error,[50,95]).tolist(),
        held_out_target_depth_relative_percentiles=np.percentile(depth_relative[observed],[50,95]).tolist() if observed.any() else None,
        image_hold_out_pass=bool(image_pass),target_depth_pass=bool(depth_pass),nonplanar=bool(nonplanar),
        proposed_world_to_camera=(world@source).tolist())
    return result


def affine_mutual_matches(pa,da,pb,db):
    """Multiple affine descriptors at one pixel are one photographic track."""
    import cv2
    matcher=cv2.BFMatcher()
    def directed(d1,d2,positions):
        result={}
        for group in matcher.knnMatch(d1,d2,k=min(8,len(d2))):
            if len(group)<2:continue
            first=group[0]
            second=next((m for m in group[1:] if np.linalg.norm(positions[m.trainIdx]-positions[first.trainIdx])>=3.),None)
            if second is not None and first.distance<.72*second.distance:result[first.queryIdx]=first
        return result
    forward=directed(da,db,pb);reverse=directed(db,da,pa)
    matches=[m for m in forward.values() if m.trainIdx in reverse and
             np.linalg.norm(pa[reverse[m.trainIdx].trainIdx]-pa[m.queryIdx])<3.]
    occupied_a={};occupied_b={};unique=[]
    def nearby(point,occupied):
        cell=tuple(np.floor(point/3).astype(int))
        close=any(np.linalg.norm(point-other)<3. for dx in (-1,0,1) for dy in (-1,0,1)
                  for other in occupied.get((cell[0]+dx,cell[1]+dy),[]))
        return cell,close
    for m in sorted(matches,key=lambda m:m.distance):
        ca,near_a=nearby(pa[m.queryIdx],occupied_a);cb,near_b=nearby(pb[m.trainIdx],occupied_b)
        if near_a or near_b:continue
        unique.append(m);occupied_a.setdefault(ca,[]).append(pa[m.queryIdx]);occupied_b.setdefault(cb,[]).append(pb[m.trainIdx])
    return unique


def image_pose_proposal(xa,xb,ka,kb,ea,depth_a,mask_a,depth_b,mask_b,depth_ka,depth_kb):
    """Estimate image-only pose, then independently check held-out depths.

    A pair cannot resolve a global scene, planar ambiguity or physical scale.
    Returned matrices are diagnostic hypotheses and never change evidence.
    """
    import cv2
    result=dict(status='insufficient_tracks',accepted=False,live_promoted=False,
                limitation='Pairwise essential geometry; scale from predicted source depth, planar ambiguity requires additional views.')
    if len(xa)<48:return result
    order=np.lexsort((xa[:,0],xa[:,1]));held=order[::4];train=np.delete(order,np.arange(0,len(order),4))
    na=np.c_[xa,np.ones(len(xa))]@np.linalg.inv(ka).T;nb=np.c_[xb,np.ones(len(xb))]@np.linalg.inv(kb).T
    na=na[:,:2]/na[:,2:3];nb=nb[:,:2]/nb[:,2:3]
    focal=max(ka[0,0],ka[1,1],kb[0,0],kb[1,1])
    essential,mask=cv2.findEssentialMat(na[train],nb[train],np.eye(3),method=cv2.RANSAC,
                                      prob=.999,threshold=1./focal)
    if essential is None or essential.shape!=(3,3) or mask is None:
        result['status']='image_pose_not_supported';return result
    count,rotation,translation,positive=cv2.recoverPose(essential,na[train],nb[train],np.eye(3),mask=mask)
    result.update(training_tracks=len(train),held_out_tracks=len(held),training_positive_inliers=int(count))
    if count<24:result['status']='image_pose_not_supported';return result
    # Refine only training inliers. RANSAC's minimal hypothesis can stop within
    # its pixel tolerance even for exact data; held-out points never enter this fit.
    from scipy.optimize import least_squares
    fit=train[positive.ravel()>0]
    rvec,_=cv2.Rodrigues(rotation);direction=translation.ravel()/np.linalg.norm(translation)
    _,_,basis=np.linalg.svd(direction[None,:]);tangents=basis[1:].T
    def parameters(value):
        r,_=cv2.Rodrigues(value[:3]);t=direction+tangents@value[3:]
        return r,t/np.linalg.norm(t)
    ha=np.c_[xa[fit],np.ones(len(fit))];hb=np.c_[xb[fit],np.ones(len(fit))]
    ika=np.linalg.inv(ka);ikb=np.linalg.inv(kb)
    def residual(value):
        r,t=parameters(value);x,y,z=t
        cross=np.array([[0,-z,y],[z,0,-x],[-y,x,0]])
        f=ikb.T@cross@r@ika
        left=ha@f.T;right=hb@f
        denominator=np.sqrt(np.sum(left[:,:2]**2,axis=1)+np.sum(right[:,:2]**2,axis=1))
        return np.sum(hb*left,axis=1)/np.maximum(denominator,1e-12)
    optimized=least_squares(residual,np.r_[rvec.ravel(),0.,0.],loss='soft_l1',f_scale=.5,max_nfev=150)
    rotation,translation=parameters(optimized.x)
    homography,homography_mask=cv2.findHomography(xa[train],xb[train],cv2.USAC_MAGSAC,1.)
    planar_fraction=float(homography_mask.mean()) if homography_mask is not None else 0.
    unit=np.c_[rotation,translation.ravel()]
    source=np.c_[np.eye(3),np.zeros(3)]
    points,valid,error=triangulate_verified(xa,xb,ka,kb,source,unit)
    observed_a,valid_a=depth_camera_points(xa,ka,depth_ka,depth_a,mask_a)
    observed_b,valid_b=depth_camera_points(xb,kb,depth_kb,depth_b,mask_b)
    scale_ids=train[(positive.ravel()>0)&valid[train]&valid_a[train]]
    if len(scale_ids)<24:result['status']='scale_not_supported';return result
    scale=float(np.median(observed_a[scale_ids,2]/points[scale_ids,2]))
    points*=scale;unit[:,3]*=scale
    _,za=project(points,ka,source);_,zb=project(points,kb,unit)
    held_valid=valid[held]&valid_a[held]&valid_b[held]
    relative_a=np.abs(za[held]-observed_a[held,2])/np.maximum(observed_a[held,2],1e-12)
    relative_b=np.abs(zb[held]-observed_b[held,2])/np.maximum(observed_b[held,2],1e-12)
    depth_relative=np.maximum(relative_a,relative_b)
    image_pass=np.mean(valid[held])>=.8 and np.percentile(error[held],95)<=2.
    depth_pass=held_valid.sum()>=12 and np.mean(depth_relative[held_valid]<=.1)>=.8
    world=np.eye(4);world[:3]=unit;reference=np.eye(4);reference[:3]=ea[:3]
    result.update(status='diagnostic_image_pose_supported' if image_pass and depth_pass and planar_fraction<.85 else 'image_pose_requires_more_evidence',
        relative_pose_source_frame=unit.tolist(),proposed_world_to_camera=(world@reference).tolist(),source_depth_scale=scale,
        training_homography_fraction=planar_fraction,planar_ambiguity=bool(planar_fraction>=.85),
        held_out_image_pixels_percentiles=np.percentile(error[held],[50,95]).tolist(),
        held_out_valid_geometry=int(valid[held].sum()),held_out_depth_tracks=int(held_valid.sum()),
        held_out_depth_relative_percentiles=np.percentile(depth_relative[held_valid],[50,95]).tolist() if held_valid.any() else None,
        image_hold_out_pass=bool(image_pass),held_out_depth_pass=bool(depth_pass))
    return result


def audit_cameras(image_paths,evidence,directory,maximum_dimension=1024,check_cancel=lambda:None,log=lambda m:None,*,affine=False):
    import cv2
    import json
    from pathlib import Path
    from PIL import Image,ImageOps
    directory=Path(directory);directory.mkdir(parents=True,exist_ok=True)
    if evidence.pixel_transforms is None:raise ValueError('Original-pixel camera transforms are required')
    h,w=evidence.depth.shape[1:];features=[];feature_counts=[]
    for i,path in enumerate(image_paths):
        check_cancel();log(f'Checking foreground correspondences {i+1}/{len(image_paths)}')
        with Image.open(path) as image:
            original=ImageOps.exif_transpose(image).convert('L');ow,oh=original.size
            scale=min(1.,maximum_dimension/max(ow,oh));sw,sh=round(ow*scale),round(oh*scale)
            gray=np.array(original.resize((sw,sh)))
        resize=np.diag([sw/ow,sh/oh,1.]);mapping=resize@np.linalg.inv(evidence.pixel_transforms[i])
        k=mapping@evidence.intrinsics[i]
        mask=cv2.warpPerspective(evidence.masks[i].astype(np.uint8)*255,mapping,(sw,sh),flags=cv2.INTER_NEAREST)
        xy,descriptors=foreground_features(gray,mask,5000 if affine else 2500,affine=affine)
        features.append((xy,descriptors,k));feature_counts.append(len(xy))
    matcher=cv2.BFMatcher();pairs=[]
    for a in range(len(features)):
        for b in range(a+1,len(features)):
            check_cancel()
            if evidence.source_ids[a]==evidence.source_ids[b] or (evidence.prior_assisted and (evidence.prior_assisted[a] or evidence.prior_assisted[b])):continue
            pa,da,ka=features[a];pb,db,kb=features[b]
            if da is None or db is None or min(len(da),len(db))<2:continue
            reverse={m.queryIdx:m.trainIdx for group in matcher.knnMatch(db,da,k=2) if len(group)==2
                     for m,n in [group] if m.distance<.72*n.distance}
            matches=[m for group in matcher.knnMatch(da,db,k=2) if len(group)==2
                     for m,n in [group] if m.distance<.72*n.distance and reverse.get(m.trainIdx)==m.queryIdx]
            if affine:matches=affine_mutual_matches(pa,da,pb,db)
            xa=np.array([pa[m.queryIdx] for m in matches]).reshape(-1,2)
            xb=np.array([pb[m.trainIdx] for m in matches]).reshape(-1,2)
            independent=np.zeros(len(matches),bool);estimated=None
            if len(matches)>=8:
                estimated,inliers=cv2.findFundamentalMat(xa,xb,cv2.USAC_MAGSAC,1.,.999,10000)
                if inliers is not None and estimated is not None and estimated.shape==(3,3):independent=inliers.ravel().astype(bool)
            predicted=predicted_fundamental(ka,kb,evidence.extrinsics[a],evidence.extrinsics[b])
            points,valid,error=triangulate_verified(xa,xb,ka,kb,evidence.extrinsics[a],evidence.extrinsics[b])
            valid&=independent
            depth_consistent=valid.copy()
            for photo in (a,b):
                uv,z=project(points,evidence.intrinsics[photo],evidence.extrinsics[photo])
                xy=np.rint(np.nan_to_num(uv,nan=-1,posinf=-1,neginf=-1)).astype(int)
                inside=(xy[:,0]>=0)&(xy[:,0]<w)&(xy[:,1]>=0)&(xy[:,1]<h)
                ids=np.flatnonzero(inside&valid)
                d=evidence.depth[photo,xy[ids,1],xy[ids,0]]
                agrees=np.zeros(len(points),bool)
                agrees[ids]=evidence.masks[photo,xy[ids,1],xy[ids,0]]&(d>0)&(abs(z[ids]-d)<=.1*d)
                depth_consistent&=agrees
            residual=epipolar_pixels(xa[independent],xb[independent],predicted) if predicted is not None else np.empty(0)
            record=dict(source_indices=[a,b],matches=len(matches),independent_inliers=int(independent.sum()),
                camera_verified_points=int(valid.sum()),depth_consistent_points=int(depth_consistent.sum()),
                predicted_epipolar_pixels_percentiles=np.percentile(residual,[50,95]).tolist() if len(residual) else None,
                median_camera_reprojection_pixels=float(np.median(error[independent])) if independent.any() else None)
            record['depth_pose_proposal']=depth_pose_proposal(xa,xb,ka,kb,evidence.extrinsics[a],evidence.extrinsics[b],
                evidence.depth[a],evidence.masks[a],evidence.depth[b],evidence.masks[b],evidence.intrinsics[a],evidence.intrinsics[b])
            record['image_pose_proposal']=image_pose_proposal(xa,xb,ka,kb,evidence.extrinsics[a],
                evidence.depth[a],evidence.masks[a],evidence.depth[b],evidence.masks[b],evidence.intrinsics[a],evidence.intrinsics[b])
            pairs.append(record)
            np.savez_compressed(directory/f'camera-pair-{a}-{b}.npz',xy_a=xa,xy_b=xb,independent_inliers=independent,
                k_a=ka,k_b=kb,extrinsic_a=evidence.extrinsics[a],extrinsic_b=evidence.extrinsics[b],
                triangulated_points=points,triangulation_valid=valid,depth_consistent=depth_consistent)
    report=dict(status='camera_audit_only',accepted=False,live_promoted=False,maximum_dimension=maximum_dimension,
        feature_method='affine_sift_tilt2' if affine else 'sift',
        feature_counts=feature_counts,pairs=pairs,physical_scale='uncalibrated',
        limitation='Sparse image correspondences; planar/repeated/reflected features can remain ambiguous. Cameras were not changed.')
    (directory/'camera-audit.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    return report
