"""Bounded geometric target recovery before feature-constrained quad layout.

Robust regional primitives and local quadratic fits; not semantic part recognition.
"""
from __future__ import annotations
import numpy as np
from scipy.sparse import coo_matrix
from scipy.optimize import least_squares


def neighborhoods(mesh,maximum=48):
    """Three bounded edge rings avoid nearby disconnected sheets and overfit noise."""
    count=len(mesh.vertices);edges=mesh.edges_unique
    rows=np.concatenate([edges[:,0],edges[:,1]]);cols=np.concatenate([edges[:,1],edges[:,0]])
    adjacency=coo_matrix((np.ones(len(rows)),(rows,cols)),shape=(count,count)).tocsr()
    degree=np.asarray(adjacency.sum(axis=1)).ravel()
    # Bound sparse products before allocation, including pathological high-fan
    # inputs whose three-ring walk count could otherwise exhaust RAM at once.
    if degree.max()>128 or float(degree@(adjacency@degree))>20000000:
        raise ValueError('Local recovery neighborhood exceeds the bounded sparse-work budget')
    second=adjacency@adjacency
    rings=(adjacency+second+second@adjacency).tocsr();rings.setdiag(1);rings.eliminate_zeros()
    ids=np.empty((count,maximum),dtype=np.int32);valid=np.zeros((count,maximum),bool)
    p=np.asarray(mesh.vertices)
    for i in range(count):
        neighbors=rings.indices[rings.indptr[i]:rings.indptr[i+1]]
        if len(neighbors)>maximum:neighbors=neighbors[np.argsort(np.linalg.norm(p[neighbors]-p[i],axis=1),kind='stable')[:maximum]]
        ids[i]=i;ids[i,:len(neighbors)]=neighbors;valid[i,:len(neighbors)]=True
    return ids,valid


def quadratic_target(mesh,*,correction_fraction=.02,normal_band_degrees=None,check_cancel=lambda:None):
    """Fit local quadratic height surfaces with robust residuals, not Laplacian blur."""
    if not 0<correction_fraction<=.05:raise ValueError('Invalid correction envelope')
    if normal_band_degrees is not None and not 5<=normal_band_degrees<=60:raise ValueError('Invalid feature normal band')
    p=np.asarray(mesh.vertices);extent=float(max(mesh.extents));ids,valid=neighborhoods(mesh)
    target=p.copy();normals=np.asarray(mesh.vertex_normals).copy();roughness=np.zeros(len(p));clipped=0
    for start in range(0,len(p),512):
        check_cancel();end=min(start+512,len(p));mask=valid[start:end];delta=p[ids[start:end]]-p[start:end,None,:]
        center=(delta*mask[...,None]).sum(axis=1)/mask.sum(axis=1)[:,None]
        q=(delta-center[:,None,:])*mask[...,None];cov=np.einsum('bni,bnj->bij',q,q)/mask.sum(axis=1)[:,None,None]
        _,axes=np.linalg.eigh(cov);normal=axes[:,:,0]
        sign=np.where(np.einsum('bi,bi->b',normal,normals[start:end])<0,-1.,1.);normal*=sign[:,None]
        x=np.einsum('bni,bi->bn',delta,axes[:,:,1]);y=np.einsum('bni,bi->bn',delta,axes[:,:,2]);z=np.einsum('bni,bi->bn',delta,normal)
        radius=np.maximum(np.sqrt((x*x+y*y).max(axis=1)),extent*1e-8);x/=radius[:,None];y/=radius[:,None]
        design=np.stack([np.ones_like(x),x,y,x*x,x*y,y*y],axis=-1)
        base=mask.astype(float)
        if normal_band_degrees is not None:
            # Normal disagreement is evidence of a crease or a narrow relief.
            # Keep the center's side of that feature in its local quadric; an
            # across-feature fit otherwise treats the eye/lip itself as noise.
            dot=np.einsum('bi,bni->bn',mesh.vertex_normals[start:end],mesh.vertex_normals[ids[start:end]])
            bandwidth=1-np.cos(np.radians(normal_band_degrees))
            base*=np.exp(-((1-np.clip(dot,-1,1))/bandwidth)**2)
        weights=base.copy();coeff=None
        for _ in range(3):
            lhs=np.einsum('bni,bn,bnj->bij',design,weights,design)
            rhs=np.einsum('bni,bn,bn->bi',design,weights,z)
            lhs+=np.eye(6)[None,:,:]*1e-6
            coeff=np.linalg.solve(lhs,rhs[...,None])[...,0]
            residual=z-np.einsum('bni,bi->bn',design,coeff)
            sigma=np.maximum(np.median(np.abs(residual),axis=1)*1.4826,extent*1e-6)
            weights=base/(1+(residual/(2.5*sigma[:,None]))**2)
        offset=coeff[:,0];limit=extent*correction_fraction
        clipped+=int(np.count_nonzero(np.abs(offset)>limit));offset=np.clip(offset,-limit,limit)
        # Small boundary neighborhoods have insufficient evidence for a quadric.
        offset[mask.sum(axis=1)<8]=0
        target[start:end]+=offset[:,None]*normal;normals[start:end]=normal;roughness[start:end]=sigma
    return target,normals,roughness,{'quadratic_samples':len(p),'clipped_corrections':clipped,'correction_fraction':correction_fraction,'normal_band_degrees':normal_band_degrees}


def curved_plane_support(supported,extent,threshold):
    center=np.median(supported,axis=0)
    _,_,axes=np.linalg.svd(supported-center,full_matrices=False)
    xy=(supported-center)@axes[:2].T;xy/=np.maximum(np.ptp(xy,axis=0),extent*1e-8)
    x,y=xy.T;design=np.column_stack([np.ones(len(x)),x,y,x*x,x*y,y*y]);height=(supported-center)@axes[-1]
    train=np.arange(len(x))%2==0;coeff=np.linalg.lstsq(design[train],height[train],rcond=None)[0]
    plane_error=np.mean(height[~train]**2);quad_error=np.mean((height[~train]-design[~train]@coeff)**2)
    return plane_error>0 and quad_error<plane_error*.6 and np.ptp(design@coeff)>threshold


def orientation_safe_target(mesh,proposed,*,check_cancel=lambda:None):
    """Backtrack unsupported fairing where it flips cells or creates edge folds.

    This preserves the input embedding locally; it does not certify absence of
    nonlocal self-intersections. Fitted analytic regions use separate evidence.
    """
    points=np.asarray(mesh.vertices);faces=np.asarray(mesh.faces);pairs=mesh.face_adjacency
    delta=np.asarray(proposed)-points
    if delta.shape!=points.shape or not np.isfinite(delta).all():raise ValueError('Invalid proposed geometric target')
    original=np.cross(points[faces[:,1]]-points[faces[:,0]],points[faces[:,2]]-points[faces[:,0]])
    areas=np.linalg.norm(original,axis=1)
    if (areas<=0).any():raise ValueError('Cannot preserve a degenerate source embedding')
    normals=original/areas[:,None]
    base=np.einsum('ij,ij->i',normals[pairs[:,0]],normals[pairs[:,1]])
    floor=np.minimum(-.98,base);scale=np.ones(len(points));initial=None
    for step in range(33):
        check_cancel();current=points+delta*scale[:,None]
        cross=np.cross(current[faces[:,1]]-current[faces[:,0]],current[faces[:,2]]-current[faces[:,0]])
        length=np.maximum(np.linalg.norm(cross,axis=1),1e-30);normal=cross/length[:,None]
        bad=np.einsum('ij,ij->i',cross,original)<areas*areas*.05
        dot=np.einsum('ij,ij->i',normal[pairs[:,0]],normal[pairs[:,1]])
        folds=dot<floor-1e-12;bad[pairs[folds].ravel()]=True
        if initial is None:initial=int(bad.sum())
        if not bad.any():
            return current,dict(initial_unsafe_faces=initial,backtracking_steps=step,reduced_vertices=int((scale<1).sum()),
                pinned_vertices=int((scale==0).sum()),minimum_step_scale=float(scale.min()),
                input_fold_edges=int((base<-.99).sum()),output_fold_edges=int((dot<-.99).sum()),
                policy='Unsupported freeform corrections backtrack; no cell reversal or newly sharpened near180degree fold')
        ids=np.unique(faces[bad])
        if step<24:scale[ids]*=.5
        else:scale[ids]=0.
    raise ValueError('Cannot regularize this target without changing its local embedding')


def plane_candidates(points,normals,extent,*,seed=0,maximum=8,tolerance=None):
    """Seeded proposals with held-out normal support; ambiguous regions stay freeform."""
    rng=np.random.default_rng(seed);count=len(points)
    indices=np.linspace(0,count-1,min(count,12000),dtype=int);sample=points[indices];n=normals[indices]
    threshold=tolerance or extent*.003;available=np.ones(len(sample),bool);result=[]
    for number in range(maximum):
        eligible=np.flatnonzero(available)
        if len(eligible)<max(40,len(sample)*.04):break
        best=None;best_count=0
        for _ in range(96):
            chosen=rng.choice(eligible,3,replace=False);a,b,c=sample[chosen]
            normal=np.cross(b-a,c-a);length=np.linalg.norm(normal)
            if length<extent**2*1e-8:continue
            normal/=length
            # Three-point proposals alone can miss a smaller planar cap: all
            # three noisy points must land in it simultaneously. Also propose
            # a plane from one oriented point/normal, then use the same held-out
            # model selection and robust support refit below. No object labels
            # or known-truth dimensions enter this proposal.
            for proposal in (normal,n[chosen[0]]):
                length=np.linalg.norm(proposal)
                if length<1e-12:continue
                proposal=proposal/length;offset=-proposal@a
                supported=(np.abs(sample@proposal+offset)<threshold)&(np.abs(n@proposal)>.94)&available
                if supported.sum()>best_count:best=supported;best_count=int(supported.sum())
        if best is None or best_count<max(40,len(sample)*.04):break
        supported=sample[best];center=np.median(supported,axis=0)
        _,_,axes=np.linalg.svd(supported-center,full_matrices=False);normal=axes[-1];offset=-normal@center
        # A curved cap can resemble a plane within a wide noise band. Compare
        # a local quadratic model on held-out support before calling it planar.
        if curved_plane_support(supported,extent,threshold):
            available[best]=False;continue
        full=(np.abs(points@normal+offset)<threshold*1.5)&(np.abs(normals@normal)>.9)
        # Refit all normal-supported points to remove the RANSAC-band bias.
        for _ in range(3):
            q=points[full];center=q.mean(axis=0);_,_,axes=np.linalg.svd(q-center,full_matrices=False)
            normal=axes[-1];offset=-normal@center
            full=(np.abs(points@normal+offset)<threshold*1.5)&(np.abs(normals@normal)>.9)
        residual=np.abs(points[full]@normal+offset)
        if len(residual)<40:break
        # RANSAC truncates its initial residual band. Recheck the expanded,
        # refitted support so a narrow strip on a curved cap cannot bypass the
        # held-out curvature test and flatten an otherwise organic surface.
        if curved_plane_support(points[full],extent,threshold):
            available[best]=False;continue
        result.append(dict(id=f'plane-{number}',kind='plane',normal=normal.tolist(),offset=float(offset),
            support=np.flatnonzero(full).tolist(),p95=float(np.quantile(residual,.95)),confidence='geometric support; not semantic panel identity'))
        available[best]=False
    return result


def cylinder_candidates(points,normals,extent,*,seed=0,tolerance=None):
    """Normal-derived axes and robust circular cross sections; wide angular support required."""
    rng=np.random.default_rng(seed);indices=np.linspace(0,len(points)-1,min(len(points),12000),dtype=int)
    p=points[indices];n=normals[indices];center=np.median(p,axis=0)
    _,_,position_axes=np.linalg.svd(p-center,full_matrices=False)
    _,normal_axes=np.linalg.eigh(n.T@n)
    axes=[*position_axes,*normal_axes.T];candidates=[];threshold=tolerance or extent*.004
    for axis in axes:
        helper=np.eye(3)[np.argmin(np.abs(axis))];x=np.cross(axis,helper);x/=np.linalg.norm(x);y=np.cross(axis,x)
        uv=np.column_stack([(p-center)@x,(p-center)@y]);side=np.abs(n@axis)<.65
        if side.sum()<max(50,len(p)*.15):continue
        q=uv[side];a=np.column_stack([2*q,np.ones(len(q))]);solution=np.linalg.lstsq(a,np.sum(q*q,axis=1),rcond=None)[0]
        initial=np.r_[solution[:2],np.median(np.linalg.norm(q-solution[:2],axis=1))]
        # Multiple robust starts make outlying freeform regions less influential.
        starts=[initial]
        radial_distances=np.linalg.norm(q-initial[:2],axis=1)
        starts.extend(np.r_[initial[:2],np.quantile(radial_distances,quantile)] for quantile in (.1,.3,.7,.9))
        for _ in range(8):
            chosen=q[rng.choice(len(q),min(30,len(q)),replace=False)]
            trial=np.linalg.lstsq(np.column_stack([2*chosen,np.ones(len(chosen))]),np.sum(chosen*chosen,axis=1),rcond=None)[0]
            starts.append(np.r_[trial[:2],np.median(np.linalg.norm(chosen-trial[:2],axis=1))])
        for start in starts:
            # A radius mode can describe a second coaxial boss/flange. Let it
            # compete on its own support rather than collapse into the majority.
            eligible=np.abs(np.linalg.norm(q-start[:2],axis=1)-start[2])<max(threshold*3,start[2]*.12)
            fit_q=q[eligible] if eligible.sum()>=50 else q
            fit=least_squares(lambda v:np.linalg.norm(fit_q-v[:2],axis=1)-v[2],start,loss='soft_l1',f_scale=threshold,max_nfev=50)
            c=fit.x[:2];radius=float(fit.x[2])
            if not extent*.02<radius<extent*2:continue
            radial=uv-c;length=np.linalg.norm(radial,axis=1);direction=(radial[:,0,None]*x+radial[:,1,None]*y)/np.maximum(length[:,None],1e-20)
            support=side&(np.abs(length-radius)<threshold)&(np.abs(np.einsum('ij,ij->i',direction,n))>.75)
            if support.sum()<max(50,len(p)*.08):continue
            angles=np.mod(np.arctan2(radial[support,1],radial[support,0]),2*np.pi);angles.sort()
            coverage=2*np.pi-np.diff(np.r_[angles,angles[0]+2*np.pi]).max()
            height=np.ptp(p[support]@axis)
            if coverage<np.pi*1.5 or height<max(radius*.1,extent*.03):continue
            low,high=np.quantile(p[support]@axis,[.02,.98])
            domain=side&((p@axis)>=low)&((p@axis)<=high)
            if (support&domain).sum()/max(1,domain.sum())<.8:continue
            # Require a surface strip, not a sparse winding intersection band.
            angular=np.mod(np.arctan2(radial[:,1],radial[:,0]),2*np.pi)
            a_bin=np.minimum((angular/(2*np.pi)*12).astype(int),11)
            h_bin=np.clip(((p@axis-low)/max(high-low,extent*1e-8)*4).astype(int),0,3)
            cells=set((a_bin[support&domain]*4+h_bin[support&domain]).tolist())
            if len(cells)<36:continue
            axial_support=p[support]@axis;az=(axial_support-axial_support.mean())/max(height,extent*1e-8)
            radii=length[support];matrix=np.column_stack([np.ones(len(az)),az,az*az]);train=np.arange(len(az))%2==0
            coeff=np.linalg.lstsq(matrix[train],radii[train],rcond=None)[0]
            flat_error=np.mean((radii[~train]-radius)**2);curved_error=np.mean((radii[~train]-matrix[~train]@coeff)**2)
            if flat_error>0 and curved_error<flat_error*.6 and np.ptp(matrix@coeff)>threshold:continue
            origin=center+x*c[0]+y*c[1]
            full_delta=points-origin;axial=full_delta@axis;rad=full_delta-axial[:,None]*axis
            full_r=np.linalg.norm(rad,axis=1)
            full=(np.abs(full_r-radius)<threshold*1.5)&(np.abs(normals@axis)<.75)&(axial>=low-center@axis-extent*.02)&(axial<=high-center@axis+extent*.02)
            candidates.append(dict(kind='cylinder',center=origin.tolist(),axis=axis.tolist(),radius=radius,
                low=float(np.quantile(axial[full],.01)),high=float(np.quantile(axial[full],.99)),
                support=np.flatnonzero(full).tolist(),angular_coverage_degrees=float(np.degrees(coverage)),
                confidence='normal/radial/2Dstrip support; not semantic wheel identity'))
    chosen=[]
    for candidate in sorted(candidates,key=lambda f:-len(f['support'])):
        support=set(candidate['support'])
        if any(len(support&set(other['support']))>.5*min(len(support),len(other['support'])) for other in chosen):continue
        candidate['id']=f'cylinder-{len(chosen)}';chosen.append(candidate)
        if len(chosen)==4:break
    return chosen


def recover_target(mesh,*,correction_fraction=.02,seed=0,freeform_strength=1.,normal_band_degrees=None,check_cancel=lambda:None):
    if not 0<=freeform_strength<=1:raise ValueError('Invalid freeform strength')
    points=np.asarray(mesh.vertices);extent=float(max(mesh.extents))
    target,normals,sigma,report=quadratic_target(mesh,correction_fraction=correction_fraction,normal_band_degrees=normal_band_degrees,check_cancel=check_cancel)
    target=points+(target-points)*freeform_strength
    # Fit dimensions to raw positions with stable local normals, so preliminary
    # fairing cannot erase a cap/rim before its primitive constraints are found.
    tolerance=float(np.clip(np.median(sigma)*2.5,extent*.003,extent*.015))
    raw_normals=np.asarray(mesh.vertex_normals)
    # Local PCA across both sides of a thin flange can pick the wrong normal.
    # Primitive support uses oriented area-weighted mesh normals; PCA remains
    # the local quadratic-fit frame, not an unquestionable feature classifier.
    feature_normals=raw_normals
    planes=plane_candidates(points,feature_normals,extent,seed=seed,tolerance=tolerance)
    cylinders=cylinder_candidates(points,feature_normals,extent,seed=seed,tolerance=tolerance)
    # A tangent planar band loses to a cylinder that explains the same points
    # over a full angular/axial strip. Actual end-cap planes remain independent.
    planes=[p for p in planes if not any(abs(np.dot(p['normal'],c['axis']))<.5 and
        len(set(p['support'])&set(c['support']))>.6*len(p['support']) for c in cylinders)]
    features=planes+cylinders
    assignments=[[] for _ in range(len(points))]
    for feature in features:
        for i in feature['support']:assignments[i].append(feature)
    # Recover corners/rims supported by two fitted features even where their
    # averaged source normal is neither incident surface normal.
    near=[[] for _ in range(len(points))]
    mesh_edges=mesh.edges_unique
    # A crease normal mixes its incident surfaces. Use the estimated residual
    # scale to collect candidate intersections, bounded by the unchanged total
    # correction envelope; the joint projection below still must fit that cap.
    intersection_band=min(extent*correction_fraction,tolerance*1.5)
    for feature in features:
        # Extend support through two actual mesh-edge rings, reaching crease
        # vertices without treating a bounding box as a geometric part domain.
        inside=np.zeros(len(points),bool);inside[feature['support']]=True
        for _ in range(2):
            joined=inside[mesh_edges].any(axis=1);inside[mesh_edges[joined].reshape(-1)]=True
        if feature['kind']=='plane':distance=np.abs(points@feature['normal']+feature['offset'])
        else:
            axis=np.asarray(feature['axis']);delta=points-feature['center'];radial=delta-(delta@axis)[:,None]*axis
            distance=np.abs(np.linalg.norm(radial,axis=1)-feature['radius'])
        for i in np.flatnonzero(inside&(distance<intersection_band)):near[i].append(feature)
    for i,items in enumerate(near):
        if len(items)>=2:
            assignments[i]=list({f['id']:f for f in [*assignments[i],*items]}.values())
    for i,items in enumerate(assignments):
        if i%2048==0:check_cancel()
        if not items:continue
        # Minimize movement from measured evidence on analytic regions. Starting
        # from a cross-crease MLS estimate would retain its tangential drift even
        # after the normal primitive constraint is restored.
        value=points[i].copy();planes=[f for f in items if f['kind']=='plane'];cylinders=[f for f in items if f['kind']=='cylinder']
        for _ in range(3):
            for f in cylinders:
                center=np.asarray(f['center']);axis=np.asarray(f['axis']);delta=value-center;axial=delta@axis;radial=delta-axial*axis
                length=np.linalg.norm(radial)
                if length>1e-12:value=center+axial*axis+radial*f['radius']/length
            if planes:
                a=np.asarray([f['normal'] for f in planes]);b=-np.asarray([f['offset'] for f in planes])
                value+=np.linalg.lstsq(a,b-a@value,rcond=None)[0]
        if np.linalg.norm(value-points[i])<=extent*correction_fraction:target[i]=value
    if not features:
        target,report['embedding_guard']=orientation_safe_target(mesh,target,check_cancel=check_cancel)
    result=mesh.copy();result.vertices=target
    curves=[]
    for cylinder in [f for f in features if f['kind']=='cylinder']:
        axis=np.asarray(cylinder['axis']);center=np.asarray(cylinder['center'])
        for plane in [f for f in features if f['kind']=='plane']:
            normal=np.asarray(plane['normal']);denominator=normal@axis
            if abs(denominator)<.99:continue
            distance=-(normal@center+plane['offset'])/denominator
            if cylinder['low']-extent*.05<=distance<=cylinder['high']+extent*.05:
                curves.append(dict(id=f'circle-{len(curves)}',kind='circle',center=(center+distance*axis).tolist(),
                    normal=axis.tolist(),radius=cylinder['radius'],parents=[cylinder['id'],plane['id']]))
    report.update(features=features,seed=seed,freeform_strength=freeform_strength,median_local_residual=float(np.median(sigma)),intersection_candidate_band=intersection_band,
                  curves=curves,
                  max_displacement_fraction=float(np.linalg.norm(target-points,axis=1).max()/extent),
                  warning='Geometric target proposal; feature support is not semantic intent and requires downstream validation')
    return result,report
